import { domainBlockedSql, isSubstackInboxUrl, publisherAdmissionSql, publisherHostnameSql,
  publisherHttpsUrl, type DiscoveredArticle, type Source } from '@uk-aq-media/core';
import { publisherAdmissionEvidence, type PublisherRestriction } from './admission-evidence';

export const ADMISSION_TABLE = 'media_publisher_admission_deferrals';

export type AdmissionRow = {
  canonical_url_hash: string; canonical_url: string; original_url: string;
  source_key: string; publisher: string; provider_key: string; route_key: string;
  headline: string; published_at: string | null; future_at: string | null;
  restriction: PublisherRestriction; categories_json: string;
  first_seen_at: string; last_seen_at: string; next_at: string | null;
  retry_anchor_at: string | null; last_checked_at: string | null; outcome: string; attempts: number;
  released_at: string | null; released_article_date: string | null; released_article_title: string | null;
  last_result: string | null; held_article_id: number | null;
  lease_token: string | null; lease_until: string | null; reconcile_pending: number;
};

export function admissionOpenSql(hash: string): string {
  // Bind the caller's expression once, before entering the admission/alias scope.
  // This also prevents an unqualified outer column from binding to an inner table.
  return `NOT EXISTS (SELECT 1 FROM (SELECT ${hash} AS hash) requested
    JOIN ${ADMISSION_TABLE} admission ON admission.released_at IS NULL
    AND (admission.canonical_url_hash = requested.hash
      OR admission.canonical_url_hash = (SELECT article.canonical_url_hash
        FROM media_article_identity_aliases alias
        JOIN media_articles article ON article.id = alias.article_id
        WHERE alias.canonical_url_hash = requested.hash)
      OR admission.canonical_url_hash IN (SELECT alias.canonical_url_hash
        FROM media_article_identity_aliases alias
        JOIN media_articles article ON article.id = alias.article_id
        WHERE article.canonical_url_hash = requested.hash)))`;
}

export function admissionApprovalSql(articleId: string): string {
  return `NOT EXISTS (SELECT 1 FROM media_publisher_admission_blocked_articles b WHERE b.id = ${articleId})`;
}

export async function loadAdmission(db: D1Database, hash: string): Promise<AdmissionRow | null> {
  return db.prepare(`SELECT * FROM ${ADMISSION_TABLE} WHERE canonical_url_hash = ? OR canonical_url_hash = (
    SELECT article.canonical_url_hash FROM media_article_identity_aliases alias
    JOIN media_articles article ON article.id = alias.article_id WHERE alias.canonical_url_hash = ?)
    ORDER BY CASE WHEN canonical_url_hash = ? THEN 0 ELSE 1 END LIMIT 1`)
    .bind(hash, hash, hash).first<AdmissionRow>();
}

type AdmissionSummary = Pick<AdmissionRow, 'canonical_url_hash' | 'future_at' | 'restriction' |
  'published_at' | 'next_at' | 'last_checked_at' | 'last_result' | 'outcome' | 'released_at' | 'attempts'>;

export function admissionDetails(row: AdmissionSummary | null) {
  if (!row || row.released_at) return null;
  return { canonical_url_hash: row.canonical_url_hash,
    reasons: [...(row.future_at ? ['future_publication'] : []),
      ...(row.restriction ? ['publisher_restriction'] : [])],
    restriction_evidence: [null, 'provider_headline', 'publisher_headline', 'password_required'][row.restriction],
    published_at: row.published_at, next_recheck_at: row.next_at,
    last_checked_at: row.last_checked_at, outcome: row.outcome, last_result: row.last_result,
    automatic_retries_exhausted: row.outcome === 'exhausted',
    manual_recheck_available: row.outcome !== 'approved_anomaly',
    attempts: row.attempts,
  };
}

export type AdmissionArticle = Pick<DiscoveredArticle, 'canonical_url' | 'canonical_url_hash' |
  'original_url' | 'title' | 'published_at' | 'publisher_restriction' | 'publisher_resolved_urls' |
  'publisher' | 'categories'>;

type ArticleAcquisition = Pick<AdmissionRow, 'provider_key' | 'route_key'>;

function articleAcquisitionSql(article: string): string {
  return `CASE WHEN ${article}.identity_manual = 1 THEN json_object('provider_key', 'manual', 'route_key', 'identity_correction')
  WHEN EXISTS (
    SELECT 1 FROM media_article_events ev WHERE ev.article_id = ${article}.id
      AND ev.event_key GLOB 'admin:add:*' AND ev.from_status IS NULL
  ) THEN json_object('provider_key', 'manual', 'route_key', 'url_add')
  ELSE coalesce((SELECT json_object('provider_key', e.provider_key, 'route_key', e.route_key)
    FROM media_article_discovery_evidence e
    WHERE e.article_id = ${article}.id AND e.source_key = ${article}.source_key
      AND e.provider_key IN ('publisher_rss', 'publisher_web_index', 'gdelt')
    ORDER BY e.first_seen_at, e.provider_key, e.route_key LIMIT 1),
    json_object('provider_key', 'existing', 'route_key', 'existing')) END`;
}

export async function loadArticleAcquisition(db: D1Database, id: number): Promise<ArticleAcquisition | null> {
  const value = await db.prepare(`SELECT ${articleAcquisitionSql('a')} AS acquisition
    FROM media_articles a WHERE a.id = ?`).bind(id).first<string>('acquisition');
  return value === null ? null : JSON.parse(value) as ArticleAcquisition;
}

export function recordAdmission(db: D1Database, source: Pick<Source, 'source_key' | 'name'> & Partial<Pick<Source, 'canonical_domain'>>,
  article: AdmissionArticle, provider: string, route: string, firstParty: boolean,
  now: string, observation?: ArticleAcquisition): D1PreparedStatement | null {
  const allowedSource = { source_key: source.source_key,
    canonical_domain: source.canonical_domain ?? new URL(article.canonical_url).hostname };
  const inboxSubmitted = isSubstackInboxUrl(article.original_url, 'substack.com') ||
    isSubstackInboxUrl(article.canonical_url, 'substack.com');
  const submittedUrlAllowed = publisherHttpsUrl(article.original_url, allowedSource) ||
    inboxSubmitted && publisherHttpsUrl(article.canonical_url, allowedSource);
  if (!submittedUrlAllowed) return null;
  const inboxCanonical = isSubstackInboxUrl(article.canonical_url, 'substack.com');
  const safeSubmittedOriginal = isSubstackInboxUrl(article.original_url, 'substack.com')
    ? article.canonical_url : article.original_url;
  const trustedListingEvidence = firstParty && !inboxSubmitted;
  const evidence = publisherAdmissionEvidence(article, trustedListingEvidence, now);
  if (!evidence.deferred) return null;
  const d = ADMISSION_TABLE;
  const stronger = 'excluded.restriction > ' + d + '.restriction';
  // Metadata observations add evidence without replacing established acquisition authority.
  const betterProvenance = observation
    ? `${d}.provider_key IN ('existing', 'admin_metadata') AND excluded.provider_key <> 'existing'`
    : `excluded.provider_key LIKE 'publisher_%' OR ${d}.provider_key NOT LIKE 'publisher_%'`;
  const provenance: Array<Record<string, unknown>> = [{ source_key: source.source_key, provider_key: provider, route_key: route,
    submitted_canonical_url: article.canonical_url, submitted_url: article.original_url,
    acquisition_target: inboxSubmitted ? null : article.original_url,
    first_party_evidence: trustedListingEvidence }];
  if (observation) provenance.push({ source_key: source.source_key, ...observation });
  const newEvidence = `(${d}.released_at IS NOT NULL OR ${stronger}
    OR (? = 1 AND (excluded.published_at IS NOT NULL AND excluded.published_at IS NOT ${d}.published_at
      OR excluded.restriction >= ${d}.restriction AND excluded.headline IS NOT ${d}.headline)))`;
  const resolvedTargets = (article.publisher_resolved_urls ?? []).filter(url =>
    !isSubstackInboxUrl(url, 'substack.com'));
  const admissionTargets = inboxSubmitted ? resolvedTargets :
    [article.canonical_url, article.original_url, ...resolvedTargets];
  const allowedTargetsSql = admissionTargets.length ? publisherAdmissionSql(admissionTargets) : '1';
  const aliasOnlyForInbox = inboxCanonical
    ? `AND EXISTS (SELECT 1 FROM media_article_identity_aliases alias
        WHERE alias.canonical_url_hash = ?)` : '';
  return db.prepare(`INSERT INTO ${d}
    (canonical_url_hash, canonical_url, original_url, source_key, publisher, provider_key, route_key,
      headline, published_at, future_at, restriction, provenance_json, categories_json,
      first_seen_at, last_seen_at, next_at, retry_anchor_at, held_article_id, outcome)
    SELECT identity.hash, identity.canonical_url, identity.original_url,
      identity.source_key, identity.publisher, ?, ?, ?, ?, ?, ?, ?, ?,
      coalesce(a.discovered_at, ?), ?, CASE WHEN a.status = 'approved' THEN NULL ELSE ? END, ?, a.id,
      CASE WHEN a.status = 'approved' THEN 'approved_anomaly' ELSE 'deferred' END
    FROM (SELECT coalesce(owner.canonical_url_hash, ?) AS hash,
        coalesce(owner.canonical_url, ?) AS canonical_url,
      coalesce(owner.original_url, ?) AS original_url,
        coalesce(owner.source_key, ?) AS source_key,
        coalesce(owner.publisher, ?) AS publisher
      FROM (SELECT 1) seed
      LEFT JOIN media_article_identity_aliases alias ON alias.canonical_url_hash = ?
      LEFT JOIN media_articles owner ON owner.id = alias.article_id) identity
    LEFT JOIN media_articles a ON a.canonical_url_hash = identity.hash
    WHERE ${allowedTargetsSql}
      AND NOT ${domainBlockedSql(publisherHostnameSql('identity.canonical_url'))}
      AND NOT ${domainBlockedSql(publisherHostnameSql('identity.original_url'))}
      ${aliasOnlyForInbox}
    ON CONFLICT(canonical_url_hash) DO UPDATE SET
      last_seen_at = max(${d}.last_seen_at, excluded.last_seen_at),
      original_url = CASE WHEN ${betterProvenance} THEN excluded.original_url ELSE ${d}.original_url END,
      source_key = CASE WHEN ${betterProvenance} THEN excluded.source_key ELSE ${d}.source_key END,
      publisher = CASE WHEN ${betterProvenance} THEN excluded.publisher ELSE ${d}.publisher END,
      provider_key = CASE WHEN ${betterProvenance} THEN excluded.provider_key ELSE ${d}.provider_key END,
      route_key = CASE WHEN ${betterProvenance} THEN excluded.route_key ELSE ${d}.route_key END,
      categories_json = CASE WHEN ${betterProvenance} THEN excluded.categories_json ELSE ${d}.categories_json END,
      provenance_json = (SELECT json_group_array(value) FROM (
        SELECT value FROM json_each(excluded.provenance_json)
        UNION SELECT value FROM json_each(${d}.provenance_json) LIMIT 24)),
      headline = CASE WHEN ${stronger} OR (? = 1 AND excluded.restriction >= ${d}.restriction)
        THEN excluded.headline ELSE ${d}.headline END,
      published_at = CASE WHEN ? = 1 THEN coalesce(excluded.published_at, ${d}.published_at)
        ELSE coalesce(${d}.published_at, excluded.published_at) END,
      future_at = CASE WHEN ? = 1 AND excluded.published_at IS NOT NULL THEN excluded.future_at
        ELSE coalesce(${d}.future_at, excluded.future_at) END,
      restriction = max(${d}.restriction, excluded.restriction),
      held_article_id = coalesce(excluded.held_article_id, ${d}.held_article_id),
      attempts = CASE WHEN ${newEvidence} THEN 0 ELSE ${d}.attempts END,
      lease_token = CASE WHEN ${newEvidence} THEN NULL ELSE ${d}.lease_token END,
      lease_until = CASE WHEN ${newEvidence} THEN NULL ELSE ${d}.lease_until END,
      dispatch_until = CASE WHEN ${newEvidence} THEN NULL ELSE ${d}.dispatch_until END,
      listing_signature = CASE WHEN ${newEvidence} THEN NULL ELSE ${d}.listing_signature END,
      next_at = CASE WHEN excluded.outcome = 'approved_anomaly' THEN NULL
        WHEN ${newEvidence} THEN CASE WHEN excluded.published_at IS NULL
          THEN max(coalesce(${d}.future_at, excluded.next_at), excluded.next_at) ELSE excluded.next_at END
        ELSE ${d}.next_at END,
      retry_anchor_at = CASE WHEN ${newEvidence} THEN
        CASE WHEN excluded.published_at IS NULL THEN max(coalesce(${d}.future_at, excluded.retry_anchor_at),
          excluded.retry_anchor_at) ELSE excluded.retry_anchor_at END ELSE ${d}.retry_anchor_at END,
      outcome = CASE WHEN excluded.outcome = 'approved_anomaly' THEN excluded.outcome
        WHEN ${newEvidence} THEN 'deferred' ELSE ${d}.outcome END,
      last_result = CASE WHEN ${d}.released_at IS NOT NULL THEN NULL ELSE ${d}.last_result END,
      last_checked_at = CASE WHEN ${d}.released_at IS NOT NULL THEN NULL ELSE ${d}.last_checked_at END,
      released_at = NULL
    WHERE excluded.last_seen_at >= ${d}.last_seen_at
      AND NOT (${d}.released_at IS NOT NULL AND ? = 0 AND excluded.restriction = 1)
      AND NOT (${d}.released_at IS NOT NULL AND excluded.headline = ${d}.headline
        AND excluded.published_at IS ${d}.published_at AND excluded.restriction < 3)`)
    .bind(provider, route, article.title, evidence.date, evidence.futureAt, evidence.restriction,
      JSON.stringify(provenance),
      JSON.stringify(article.categories), now, now, evidence.futureAt ?? now, evidence.futureAt ?? now,
      article.canonical_url_hash, article.canonical_url, safeSubmittedOriginal,
      source.source_key, article.publisher ?? source.name, article.canonical_url_hash,
      ...(inboxCanonical ? [article.canonical_url_hash] : []),
      ...Array.from({ length: 12 }, () => Number(trustedListingEvidence)));
}

// A bounded lookup also protects older Pending rows encountered by the
// operator without crawling or rewriting the historical corpus.
export async function articleAdmissions(db: D1Database, ids: number[]) {
  const bindings = JSON.stringify(ids);
  const loadStored = () => db.prepare(`SELECT d.*, a.id AS article_id FROM ${ADMISSION_TABLE} d
    JOIN media_articles a ON a.canonical_url_hash = d.canonical_url_hash OR EXISTS (
      SELECT 1 FROM media_article_identity_aliases alias
      WHERE alias.canonical_url_hash = d.canonical_url_hash AND alias.article_id = a.id)
    WHERE a.id IN (SELECT value FROM json_each(?))`).bind(bindings).all<AdmissionRow & { article_id: number }>();
  const [{ results: articles }, { results: holds }] = await Promise.all([
    db.prepare(`SELECT a.id, a.status, a.canonical_url, a.canonical_url_hash,
      a.original_url, a.title, a.published_at, a.publisher, a.source_key, a.topics_json, s.canonical_domain,
      ${articleAcquisitionSql('a')} AS acquisition
      FROM media_articles a JOIN media_sources s USING (source_key)
      WHERE a.id IN (SELECT value FROM json_each(?))`).bind(bindings)
      .all<AdmissionArticle & { id: number; status: string; source_key: string; topics_json: string;
        acquisition: string; canonical_domain: string }>(),
    loadStored(),
  ]);
  const stored = new Map(holds.map(hold => [hold.article_id, hold]));
  const now = new Date().toISOString();
  const statements: D1PreparedStatement[] = [];
  const fallback = new Map<number, NonNullable<ReturnType<typeof admissionDetails>>>();
  for (const article of articles) {
    const hold = stored.get(article.id);
    if (hold && (!hold.released_at || hold.released_article_title === article.title &&
      hold.released_article_date === article.published_at)) continue;
    const acquisition = JSON.parse(article.acquisition) as ArticleAcquisition;
    const firstParty = acquisition.provider_key.startsWith('publisher_');
    const evidence = publisherAdmissionEvidence({
      title: hold?.released_at && hold.released_article_title === article.title ? null : article.title,
      published_at: hold?.released_at && hold.released_article_date === article.published_at ? null : article.published_at,
    }, firstParty, now);
    if (!evidence.deferred) continue;
    const write = recordAdmission(db, { source_key: article.source_key, name: article.publisher ?? '',
      canonical_domain: article.canonical_domain }, { ...article, publisher_restriction: evidence.restriction,
      published_at: evidence.date, categories: JSON.parse(article.topics_json) as string[] },
      acquisition.provider_key, acquisition.route_key, firstParty, now);
    if (write) statements.push(write);
    fallback.set(article.id, {
      canonical_url_hash: article.canonical_url_hash,
      reasons: [...(evidence.futureAt ? ['future_publication'] : []),
        ...(evidence.restriction ? ['publisher_restriction'] : [])],
      restriction_evidence: !evidence.restriction ? null : firstParty ? 'publisher_headline' : 'provider_headline',
      published_at: evidence.date, next_recheck_at: null, last_checked_at: null,
      outcome: article.status === 'approved' ? 'approved_anomaly' : 'source_ineligible',
      last_result: null, automatic_retries_exhausted: false, manual_recheck_available: false, attempts: 0,
    });
  }
  if (statements.length) {
    await db.batch(statements);
    for (const row of (await loadStored()).results) stored.set(row.article_id, row);
  }
  return new Map(articles.map(article => [article.id,
    admissionDetails(stored.get(article.id) ?? null) ?? fallback.get(article.id) ?? null]));
}

export async function articleAdmission(db: D1Database, id: number) {
  return (await articleAdmissions(db, [id])).get(id) ?? null;
}

export async function admissionDiagnostics(db: D1Database) {
  const now = new Date();
  const since = new Date(now.getTime() - 7 * 86_400_000).toISOString();
  const count = (where: string, ...bindings: string[]) => db.prepare(`SELECT count(*) AS n
    FROM (SELECT 1 FROM ${ADMISSION_TABLE} WHERE ${where} LIMIT 1001)`).bind(...bindings).first<number>('n');
  const [deferred, due, released, exhausted, failed, approvedAnomalies, anomalyRows] = await Promise.all([
    count("released_at IS NULL AND outcome <> 'approved_anomaly'"),
    count('released_at IS NULL AND next_at <= ?', now.toISOString()),
    count("outcome = 'released' AND last_checked_at >= ?", since),
    count("outcome = 'exhausted'"),
    count(`last_result IN ('failed', 'verification_unavailable', 'retrieval_failed', 'identity_unverified',
      'public_content_unverified', 'headline_unverified', 'publication_date_conflict', 'publication_date_unverified')
      AND last_checked_at >= ?`, since),
    count("outcome = 'approved_anomaly'"),
    db.prepare(`SELECT held_article_id AS article_id
      FROM ${ADMISSION_TABLE} WHERE outcome = 'approved_anomaly' AND held_article_id IS NOT NULL
      ORDER BY last_checked_at DESC LIMIT 20`).all<{ article_id: number }>(),
  ]);
  return { deferred, due, released_last_7_days: released, exhausted,
    failed_last_7_days: failed, approved_anomalies: approvedAnomalies, approved_review: anomalyRows.results, count_cap: 1001 };
}
