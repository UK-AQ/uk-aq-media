import { ADMISSION_TABLE, admissionApprovalSql, admissionOpenSql, loadArticleAcquisition, recordAdmission } from './admission-state';
import { publisherAdmissionEvidence } from './admission-evidence';
import {
  domainBlockedSql, indexSyndicationHashes, loadSource, permitsImageMetadata, publisherAdmissionSql, publisherHostnameSql,
  reconcileHomepageLatestSix, requirePublisherDomainAllowed, type DiscoveredArticle, type Source,
} from '@uk-aq-media/core';
import { normaliseMetadataText } from './article-head-metadata';
import {
  hostnamePublisherLabel, normalisePublisherHeadline, permitsPublisherHtml,
  publisherMetadataFailure, resolvePublisherMetadata, type PublisherMetadata,
  verifiedPublisherHeadline,
} from './publisher-metadata';
import { configuredGuardianRouteKeys, GUARDIAN_RSS_HOST, recoverGuardianRssImage,
  storedGuardianRssRoutes, type GuardianRouteKey } from './guardian';

export type MetadataOutcome = 'complete' | 'partial' | 'unavailable' | 'disallowed' | 'transient';
type WorkSeed = {
  hash: string;
  status: 'pending' | MetadataOutcome;
  fresh?: boolean;
  force?: boolean;
  mutationKey?: string;
};

export const metadataEditProtectedSql = (articleId: string,
  field: 'original-title' | 'author' | 'published-at' | 'image'): string => `EXISTS (
    SELECT 1 FROM media_article_events edit
    WHERE edit.article_id = ${articleId} AND edit.event_type = 'edited'
      AND edit.actor_type = 'admin' AND (edit.event_key GLOB 'admin:${field}:*'
        ${field === 'original-title' ? `OR (edit.event_key GLOB 'admin:metadata:*'
          AND json_extract(edit.metadata_json, '$.before.title') IS NOT
            json_extract(edit.metadata_json, '$.after.title'))` : ''}
        ${field === 'image' ? `OR (edit.event_key GLOB 'admin:metadata:*'
          AND json_type(edit.metadata_json, '$.after.image') = 'null'
          AND json_type(edit.metadata_json, '$.before.image') = 'text')` : ''})
  )`;

const RETRY_MINUTES = [15, 120, 720];
const DEFAULT_DISPATCH_LIMIT = 16;
const MAX_DISPATCH_LIMIT = 32;

export function metadataDispatchLimit(configured: string | number | undefined): number {
  if (configured === undefined || configured === '') return DEFAULT_DISPATCH_LIMIT;
  const value = Number(configured);
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_DISPATCH_LIMIT) {
    throw new Error('invalid_media_metadata_dispatch_limit');
  }
  return value;
}
export type MetadataRepairScope = 'date' | 'image' | 'date_and_image';

function repairCandidates(scope: MetadataRepairScope): string {
  const missingDate = `a.published_at IS NULL AND NOT ${metadataEditProtectedSql('a.id', 'published-at')}`;
  const missingImage = `a.og_image_url IS NULL AND NOT ${metadataEditProtectedSql('a.id', 'image')}`;
  const missing = scope === 'date' ? missingDate : scope === 'image' ? missingImage : `(${missingDate}) OR (${missingImage})`;
  return `FROM json_each(?) selected JOIN media_articles a ON a.id = selected.value
    JOIN media_sources s ON s.source_key = a.source_key
    LEFT JOIN media_article_metadata_work w ON w.article_id = a.id
    WHERE s.retired_at IS NULL AND (s.enabled = 1 OR
      (s.discovery_method = 'deferred' AND s.publication_policy = 'manual'))
      AND s.source_key NOT IN ('the-guardian', 'openaq', 'global-action-plan')
      AND a.image_policy = s.image_policy AND s.image_policy IN ('remote_preview', 'local_copy_permitted')
      AND (${missing}) AND ${admissionOpenSql('a.canonical_url_hash')}
      AND NOT ${domainBlockedSql(publisherHostnameSql('a.canonical_url'))}
      AND NOT ${domainBlockedSql(publisherHostnameSql('a.original_url'))}
      AND (w.article_id IS NULL OR (w.status IN ('partial', 'unavailable') AND w.next_at IS NULL
        AND w.lease_token IS NULL AND w.reconcile_pending = 0 AND w.repair_scope IS NULL))`;
}

export async function selectMetadataRepair(db: D1Database, ids: number[], scope: MetadataRepairScope, queue: boolean) {
  const candidates = repairCandidates(scope);
  if (!queue) return (await db.prepare(`SELECT a.id, a.source_key, a.status,
    (a.published_at IS NULL AND NOT ${metadataEditProtectedSql('a.id', 'published-at')}) AS eligible_date,
    (a.og_image_url IS NULL AND NOT ${metadataEditProtectedSql('a.id', 'image')}) AS eligible_image,
    w.status AS previous_outcome ${candidates} ORDER BY a.id`)
    .bind(JSON.stringify(ids)).all()).results;
  const now = new Date().toISOString();
  return (await db.prepare(`INSERT INTO media_article_metadata_work
    (article_id, status, attempts, next_at, normalise_new_title, repair_scope)
    SELECT a.id, 'pending', 0, ?, 0, ? ${candidates}
    ON CONFLICT(article_id) DO UPDATE SET status = 'pending', attempts = 0, next_at = excluded.next_at,
      normalise_new_title = 0, repair_scope = excluded.repair_scope
    RETURNING article_id`).bind(now, scope, JSON.stringify(ids)).all()).results;
}

const LEASE_MS = 5 * 60_000;

function nextRetry(attempt: number, now: number): string | null {
  const delay = RETRY_MINUTES[attempt - 1];
  return delay === undefined ? null : new Date(now + delay * 60_000).toISOString();
}

export function observedMetadataOutcome(existing: Pick<DiscoveredArticle, 'author' | 'published_at' | 'preview_url'>,
  metadata: PublisherMetadata): MetadataOutcome {
  if (existing.author && existing.published_at && existing.preview_url) return 'complete';
  if (metadata.partial_failure) return 'transient';
  return existing.author || existing.published_at || existing.preview_url || metadata.explicit_headline ? 'partial' : 'unavailable';
}

export function seedArticleMetadataWork(db: D1Database, rows: WorkSeed[], now: string,
  publishedByGdelt = false): D1PreparedStatement {
  return db.prepare(`INSERT INTO media_article_metadata_work
    (article_id, status, attempts, next_at, normalise_new_title, checked_at)
    SELECT a.id, json_extract(seed.value, '$.status'),
      CASE json_extract(seed.value, '$.status') WHEN 'pending' THEN 0 ELSE 1 END,
      CASE json_extract(seed.value, '$.status') WHEN 'pending' THEN ?
        WHEN 'transient' THEN ? ELSE NULL END,
      CASE WHEN json_extract(seed.value, '$.fresh') = 1 AND a.created_at = ? THEN 1 ELSE 0 END,
      CASE json_extract(seed.value, '$.status') WHEN 'pending' THEN NULL ELSE ? END
    FROM json_each(?) seed JOIN media_articles a ON a.canonical_url_hash = json_extract(seed.value, '$.hash')
    WHERE (a.author IS NULL OR a.published_at IS NULL OR a.og_image_url IS NULL
      OR json_extract(seed.value, '$.force') = 1 OR json_extract(seed.value, '$.fresh') = 1)
      AND (json_extract(seed.value, '$.mutationKey') IS NULL
        OR a.mutation_key = json_extract(seed.value, '$.mutationKey'))
      AND (? = 0 OR EXISTS (SELECT 1 FROM media_article_discovery_evidence e
        WHERE e.article_id = a.id AND e.provider_key = 'gdelt'))
    ON CONFLICT(article_id) DO NOTHING`)
    .bind(now, nextRetry(1, Date.parse(now)), now, now, JSON.stringify(rows), Number(publishedByGdelt));
}

export function resumeReleasedArticleMetadataWork(db: D1Database, articleId: number, hash: string, token: string,
  now: string): D1PreparedStatement {
  return db.prepare(`INSERT INTO media_article_metadata_work (article_id, status, attempts, next_at, normalise_new_title)
    SELECT ?, 'pending', 0, ?, 0 FROM ${ADMISSION_TABLE}
    WHERE canonical_url_hash = ? AND lease_token = ? AND released_at IS NOT NULL
    ON CONFLICT(article_id) DO UPDATE SET status = 'pending', attempts = 0, next_at = excluded.next_at,
      normalise_new_title = 0, checked_at = NULL
    WHERE media_article_metadata_work.reconcile_pending = 0 AND media_article_metadata_work.lease_token IS NULL
      AND media_article_metadata_work.next_at IS NULL`).bind(articleId, now, hash, token);
}

export function metadataWorkSourceEligible(source: Pick<Source,
  'source_key' | 'enabled' | 'discovery_method' | 'publication_policy' | 'image_policy'>,
  articlePolicy: string): boolean {
  if (!permitsImageMetadata(source.image_policy, articlePolicy)) return false;
  const enabledOrDeferred = source.enabled || source.discovery_method === 'deferred' &&
    source.publication_policy === 'manual';
  if (source.source_key === 'the-guardian') return source.enabled && source.image_policy === 'remote_preview';
  return enabledOrDeferred && (permitsPublisherHtml(source) || source.source_key === 'openaq');
}

export async function scheduleArticleMetadata(db: D1Database, queue: Queue<unknown>,
  configuredLimit?: string | number): Promise<void> {
  const limit = metadataDispatchLimit(configuredLimit);
  const { results } = await db.prepare(`SELECT article_id FROM media_article_metadata_work
    WHERE next_at <= ? AND (reconcile_pending = 1 OR EXISTS (
      SELECT 1 FROM media_articles a WHERE a.id = media_article_metadata_work.article_id
        AND ${admissionOpenSql('a.canonical_url_hash')})) ORDER BY next_at, article_id LIMIT ?`)
    .bind(new Date().toISOString(), limit).all<{ article_id: number }>();
  if (results.length) await queue.sendBatch(results.map(row => ({
    body: { type: 'article_enrich', article_id: row.article_id },
  })));
}

type Article = {
  id: number; revision: number; source_key: string; canonical_url: string; canonical_url_hash: string;
  original_url: string; image_policy: string; title: string; publisher: string; author: string | null;
  published_at: string | null; og_image_url: string | null; display_title: string | null;
  protection_title: number; protection_author: number; protection_date: number; protection_image: number;
  gdelt_title: string | null; topics_json: string; source_updated_at: string | null;
  admission_open: number; publisher_released: number;
};

async function finishReconciliation(db: D1Database, row: Article, token: string,
  nextAt: string | null): Promise<void> {
  if (!await indexSyndicationHashes(db, [row.canonical_url_hash])) throw new Error('metadata_syndication_failed');
  await reconcileHomepageLatestSix(db);
  await db.prepare(`UPDATE media_article_metadata_work SET
    lease_token = NULL, next_at = ?, reconcile_pending = 0
    WHERE article_id = ? AND lease_token = ? AND reconcile_pending = 1`)
    .bind(nextAt, row.id, token).run();
}

export async function enrichPersistedArticle(db: D1Database, articleId: number): Promise<void> {
  const token = crypto.randomUUID();
  const now = Date.now();
  const at = new Date(now).toISOString();
  const claimed = await db.prepare(`UPDATE media_article_metadata_work
    SET lease_token = ?, next_at = ?,
      attempts = attempts + (reconcile_pending = 0)
    WHERE article_id = ? AND next_at <= ? AND (reconcile_pending = 1 OR EXISTS (
      SELECT 1 FROM media_articles a WHERE a.id = media_article_metadata_work.article_id
        AND ${admissionOpenSql('a.canonical_url_hash')}))
    RETURNING status, attempts, normalise_new_title, reconcile_pending, checked_at, repair_scope`)
    .bind(token, new Date(now + LEASE_MS).toISOString(), articleId, at)
    .first<{ status: MetadataOutcome | 'pending'; attempts: number; normalise_new_title: number;
      reconcile_pending: number; checked_at: string | null; repair_scope: MetadataRepairScope | null }>();
  if (!claimed) return;

  const finish = async (status: MetadataOutcome, recheckAt: string | null = null) => {
    await db.prepare(`UPDATE media_article_metadata_work SET status = ?, checked_at = ?,
      next_at = ?, lease_token = NULL WHERE article_id = ? AND lease_token = ?`)
      .bind(status, at, recheckAt, articleId, token).run();
  };
  const row = await db.prepare(`SELECT a.id, a.revision, a.source_key, a.canonical_url,
    a.canonical_url_hash, a.original_url, a.image_policy, a.title, a.publisher, a.author,
    a.published_at, a.og_image_url, a.display_title, a.topics_json,
    ${metadataEditProtectedSql('a.id', 'original-title')} AS protection_title,
    ${metadataEditProtectedSql('a.id', 'author')} AS protection_author,
    ${metadataEditProtectedSql('a.id', 'published-at')} AS protection_date,
    ${metadataEditProtectedSql('a.id', 'image')} AS protection_image,
    ${admissionApprovalSql('a.id')} AS admission_open,
    EXISTS (SELECT 1 FROM ${ADMISSION_TABLE} d
      WHERE d.canonical_url_hash = a.canonical_url_hash AND d.released_at IS NOT NULL) AS publisher_released,
    (SELECT s.updated_at FROM media_sources s WHERE s.source_key = a.source_key) AS source_updated_at,
    CASE WHEN ? THEN (SELECT c.title FROM media_gdelt_candidates c
      WHERE c.canonical_url_hash = a.canonical_url_hash) END AS gdelt_title
    FROM media_articles a WHERE a.id = ?`).bind(claimed.normalise_new_title, articleId).first<Article>();
  if (!row) return;
  if (claimed.reconcile_pending) {
    const retryAt = claimed.status === 'transient' && claimed.checked_at
      ? nextRetry(claimed.attempts, Date.parse(claimed.checked_at)) : null;
    await finishReconciliation(db, row, token, retryAt);
    return;
  }

  const source = await loadSource(db, row.source_key);
  const acquisition = await loadArticleAcquisition(db, articleId);
  const provider = acquisition?.provider_key ?? 'existing';
  const record = (title: string, publishedAt: string | null, metadata?: PublisherMetadata) =>
    recordAdmission(db, { source_key: row.source_key, name: row.publisher, canonical_domain: source?.canonical_domain }, {
      ...row, title, published_at: publishedAt, publisher_restriction: metadata?.publisher_restriction,
      categories: JSON.parse(row.topics_json) as string[], publisher_resolved_urls: targets,
    }, provider, acquisition?.route_key ?? 'existing',
    Boolean(metadata) || provider.startsWith('publisher_'), at,
    { provider_key: 'metadata_work', route_key: 'article_enrich' });
  const targets = [row.canonical_url, row.original_url];
  const preflight = row.admission_open || claimed.repair_scope ? null : record(row.title, row.published_at);
  if (preflight) { await preflight.run(); await finish('partial'); return; }
  if (!source || !metadataWorkSourceEligible(source, row.image_policy)) {
    await finish('disallowed');
    return;
  }
  const repair = claimed.repair_scope;
  if (repair && (!row.admission_open || !permitsPublisherHtml(source))) {
    await finish('disallowed');
    return;
  }
  const guardian = source.source_key === 'the-guardian';
  const manual = provider === 'manual';
  const allowNewTitle = !guardian && !manual && Boolean(claimed.normalise_new_title && !row.protection_title);
  if (guardian && row.og_image_url) { await finish('complete'); return; }
  const needsPublisher = !repair && (hostnamePublisherLabel(row.publisher) || !row.publisher.trim());
  const needsAuthor = !repair && !row.author && !row.protection_author;
  const needsDate = repair !== 'image' && !row.published_at && !row.protection_date;
  const needsImage = repair !== 'date' && !row.og_image_url && !row.protection_image;
  if (!allowNewTitle && !needsPublisher && !needsAuthor && !needsDate && !needsImage) {
    await finish('complete');
    return;
  }
  let metadata: PublisherMetadata;
  let guardianRoute: GuardianRouteKey | null = null;
  try {
    // Recheck both stored URLs and every publisher-visible request target.
    const original = await db.prepare(`SELECT ${publisherAdmissionSql(targets)} AS allowed`)
      .first<{ allowed: number }>();
    if (!original?.allowed) { await finish('disallowed'); return; }
    if (guardian) {
      const configured = configuredGuardianRouteKeys(source);
      if (!configured.length) {
        console.info('guardian_metadata_work', { article_id: articleId, reason: 'guardian_route_config_mismatch' });
        await finish('disallowed');
        return;
      }
      await requirePublisherDomainAllowed(db, GUARDIAN_RSS_HOST);
      targets.push(GUARDIAN_RSS_HOST);
      const preferred = (await storedGuardianRssRoutes(db, row.id, configured))[0] ?? null;
      const lookup = await recoverGuardianRssImage(source, row.canonical_url, null, preferred);
      if (!lookup.proposed || !lookup.route_key) {
        console.info('guardian_metadata_work', { article_id: articleId, reason: lookup.reason,
          routes_checked: lookup.routes_checked.length, routes_unavailable: lookup.routes_unavailable.length });
        const retry = lookup.reason === 'guardian_rss_recovery_incomplete';
        await finish(retry ? 'transient' : 'unavailable', retry ? nextRetry(claimed.attempts, now) : null);
        return;
      }
      guardianRoute = lookup.route_key;
      metadata = { publisher: null, title: null, author: null, published_at: null, compact_title: null,
        image_url: lookup.proposed.url, image_error: null, checked_at: at };
    } else {
      metadata = await resolvePublisherMetadata(db, row.id, row, source, {
        title: row.title, author: row.author, published_at: row.published_at,
        image_url: row.og_image_url, display_title: row.display_title, fresh: allowNewTitle,
        revalidate: Boolean(row.publisher_released || repair),
        needAuthor: needsAuthor, needImage: needsImage, needDate: needsDate,
      }, url => targets.push(url));
    }
  } catch (error) {
    const status = publisherMetadataFailure(error);
    if (repair) console.info('publisher_metadata_repair', { article_id: articleId, scope: repair, outcome: status });
    await finish(status, status === 'transient' ? nextRetry(claimed.attempts, now) : null);
    return;
  }

  const observed = publisherAdmissionEvidence({ published_at: metadata.published_at,
    publisher_restriction: metadata.publisher_restriction }, true, at);
  if (observed.deferred) {
    const deferral = repair ? null : record(metadata.title ?? row.title, observed.date ?? row.published_at, metadata);
    if (repair) console.info('publisher_metadata_repair', { article_id: articleId, scope: repair,
      outcome: observed.restriction ? 'publisher_restriction' : 'future_publication_date' });
    if (deferral) await deferral.run();
    await finish('partial');
    return;
  }
  const rawTitle = row.gdelt_title;
  const matchesPromotion = rawTitle && (normaliseMetadataText(rawTitle) === row.title ||
    normalisePublisherHeadline(rawTitle, metadata.publisher) === row.title);
  // This flag is set only when the article was first inserted. Use its bounded
  // enrichment to finish acquisition of a verified first-party headline.
  const title = allowNewTitle
    ? verifiedPublisherHeadline(matchesPromotion ? rawTitle : row.title,
      metadata.publisher, metadata.explicit_headline, metadata.verified_headline) : row.title;
  const publisher = needsPublisher && metadata.publisher ? metadata.publisher : row.publisher;
  const author = needsAuthor ? metadata.author : row.author;
  const publishedAt = needsDate ? metadata.published_at : row.published_at;
  const image = needsImage ? metadata.image_url : row.og_image_url;
  const compact = row.display_title ?? (manual || repair ? null : metadata.compact_title);
  if (repair || needsDate && !publishedAt || needsImage && !image) {
    console.info('publisher_metadata_fields', { article_id: articleId, scope: repair ?? 'enrichment',
      ...(needsDate && { date: publishedAt ? 'observed' : metadata.published_at_error ?? 'publication_date_missing' }),
      ...(needsImage && { image: image ? 'observed' : metadata.image_error ?? 'preview_image_metadata_missing' }) });
  }
  const outcome = observedMetadataOutcome({ author, published_at: publishedAt, preview_url: image }, metadata);
  const retryAt = outcome === 'transient' ? nextRetry(claimed.attempts, now) : null;
  if (title === row.title && publisher === row.publisher && author === row.author &&
      publishedAt === row.published_at && image === row.og_image_url && compact === row.display_title) {
    await finish(outcome, retryAt);
    return;
  }
  const statements = [
    db.prepare(`UPDATE media_articles SET title = ?, publisher = ?, author = ?, published_at = ?,
      image_platform_provenance = CASE WHEN og_image_url IS NULL AND ? IS NOT NULL THEN ?
        ELSE image_platform_provenance END,
      og_image_url = ?, display_title = ?, display_title_origin = CASE
        WHEN display_title IS NULL AND ? IS NOT NULL THEN 'publisher' ELSE display_title_origin END,
      preview_metadata_checked_at = CASE WHEN og_image_url IS NULL AND ? IS NOT NULL THEN ?
        ELSE preview_metadata_checked_at END,
      updated_at = ?, revision = revision + 1
      WHERE id = ? AND revision = ? AND source_key = ? AND image_policy = ?
        AND title IS ? AND publisher IS ? AND author IS ? AND published_at IS ?
        AND og_image_url IS ? AND display_title IS ?
        AND EXISTS (SELECT 1 FROM media_sources s WHERE s.source_key = media_articles.source_key
          AND s.retired_at IS NULL AND s.image_policy = ? AND s.name = ?
          AND s.canonical_domain = ? AND s.updated_at = ?)
        AND EXISTS (SELECT 1 FROM media_article_metadata_work w WHERE w.article_id = media_articles.id
          AND w.lease_token = ?)
        AND ${publisherAdmissionSql(targets)} AND ${admissionOpenSql('media_articles.canonical_url_hash')}
        RETURNING id`)
      .bind(title, publisher, author, publishedAt, image, metadata.image_platform_provenance ?? null,
        image, compact, compact, image, at, at,
        row.id, row.revision, row.source_key, row.image_policy, row.title, row.publisher,
        row.author, row.published_at, row.og_image_url, row.display_title, source.image_policy,
        source.name, source.canonical_domain, row.source_updated_at, token),
    db.prepare(`UPDATE media_article_metadata_work SET status = ?, reconcile_pending = 1, checked_at = ?
      WHERE article_id = ? AND lease_token = ? AND changes() = 1`)
      .bind(outcome, at, row.id, token),
  ];
  if (guardianRoute) {
    statements.push(db.prepare(`INSERT INTO media_article_events (article_id, event_key, event_type, actor_type,
      from_status, to_status, revision, created_at, metadata_json)
      SELECT a.id, ?, 'edited', 'discovery', a.status, a.status, a.revision, ?, ?
      FROM media_articles a JOIN media_article_metadata_work w ON w.article_id = a.id
      WHERE a.id = ? AND a.revision = ? AND w.lease_token = ? AND changes() = 1`)
      .bind(`discovery:guardian-image:${token}`, at, JSON.stringify({ field: 'guardian_rss_image',
        provider_key: 'publisher_rss', route_key: guardianRoute, before: row.og_image_url, after: image }),
      row.id, row.revision + 1, token));
  }
  const [changed] = await db.batch(statements);
  if (changed?.results.length) {
    await finishReconciliation(db, row, token, retryAt);
  } else {
    // A concurrent metadata or permission edit won. Re-evaluate on a later lease.
    await finish('transient', nextRetry(claimed.attempts, now));
  }
}
