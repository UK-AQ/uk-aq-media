import { parse } from 'tldts';
import { publisherAdmissionSql, publisherHostname } from './source-domain-blocks';

export const SYNDICATION_NORMALISATION = 'publisher-title-nfkc-v1';
export const SYNDICATION_INDEX_BATCH = 10;

// Exact metadata equality only. Keep words, negation, numbers and qualifiers;
// neither display titles nor publication dates participate in title matching.
export function normaliseSyndicationTitle(title: string): string | null {
  if (title.length > 2000) return null;
  const key = title.normalize('NFKC').toLowerCase()
    .replace(/[\u2018\u2019\u201b\u02bc]/gu, "'")
    .replace(/[\u201c\u201d\u201f]/gu, '"')
    .replace(/\p{Pd}/gu, '-')
    .replace(/(?<!\p{N})[.,:]|[.,:](?!\p{N})/gu, ' ')
    .replace(/[^\p{L}\p{M}\p{N}'"+%&/<>=?.,:\-\s]/gu, ' ')
    .replace(/\s*([\-'"/])\s*/gu, '$1')
    .replace(/\s+/gu, ' ').trim();
  return [...key].length >= 30 && key.length <= 1000 &&
    (key.match(/[\p{L}\p{N}]+/gu)?.length ?? 0) >= 5 ? key : null;
}

function publisherDomain(url: string): string {
  const host = publisherHostname(url);
  const result = parse(host, { allowPrivateDomains: true, extractHostname: false });
  return result.domain ?? host;
}

async function sha256(value: string): Promise<string> {
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256',
    new TextEncoder().encode(value)))].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

function syndicationTitleKey(normalised: string): Promise<string> {
  return sha256(`${SYNDICATION_NORMALISATION}:${normalised}`);
}

type MetadataArticle = {
  id: number; title: string; canonical_url: string; canonical_url_hash: string;
  published_at: string | null;
};

// Call only with a bounded set of persisted identities. Read stored publisher
// metadata after persistence so direct-publisher precedence over GDELT is honoured.
export async function indexSyndicationArticles(db: D1Database,
  articles: readonly MetadataArticle[]): Promise<void> {
  if (articles.length > SYNDICATION_INDEX_BATCH) throw new Error('syndication_index_batch_too_large');
  const now = new Date().toISOString();
  for (const article of articles) {
    const normalised = normaliseSyndicationTitle(article.title);
    if (!normalised) continue;
    const domain = publisherDomain(article.canonical_url);
    const key = await syndicationTitleKey(normalised);
    const fingerprint = await sha256(JSON.stringify([article.title, article.canonical_url,
      article.canonical_url_hash, article.published_at, domain]));
    await db.batch([
      db.prepare(`INSERT INTO media_syndication_groups
        (title_key, normalised_title, created_at, updated_at)
        VALUES (?, ?, ?, ?) ON CONFLICT(title_key) DO NOTHING`)
        .bind(key, normalised, now, now),
      db.prepare(`INSERT INTO media_syndication_metadata
        (article_id, group_id, publisher_domain, fingerprint, indexed_at)
        SELECT a.id, g.id, ?, ?, ? FROM media_articles a, media_syndication_groups g
        WHERE a.id = ? AND a.title = ? AND a.canonical_url = ?
          AND a.canonical_url_hash = ? AND a.published_at IS ? AND g.title_key = ?
        ON CONFLICT(article_id) DO UPDATE SET group_id = excluded.group_id,
          publisher_domain = excluded.publisher_domain, fingerprint = excluded.fingerprint,
          revision = media_syndication_metadata.revision +
            CASE WHEN media_syndication_metadata.valid = 1 THEN 1 ELSE 0 END,
          valid = 1, indexed_at = excluded.indexed_at
        WHERE media_syndication_metadata.fingerprint <> excluded.fingerprint
          OR media_syndication_metadata.valid = 0`)
        .bind(domain, fingerprint, now, article.id, article.title, article.canonical_url,
          article.canonical_url_hash, article.published_at, key),
    ]);
  }
}

// Best effort derived state must never turn a committed discovery into a retry,
// failed editorial transition, or a new social/email publication decision.
export async function indexSyndicationHashes(db: D1Database, hashes: readonly string[]): Promise<boolean> {
  try {
    for (let start = 0; start < hashes.length; start += SYNDICATION_INDEX_BATCH) {
      const slice = hashes.slice(start, start + SYNDICATION_INDEX_BATCH);
      const { results } = await db.prepare(`SELECT id, title, canonical_url, canonical_url_hash,
        published_at FROM media_articles WHERE canonical_url_hash IN (SELECT value FROM json_each(?))
        ORDER BY id LIMIT ?`).bind(JSON.stringify(slice), SYNDICATION_INDEX_BATCH).all<MetadataArticle>();
      await indexSyndicationArticles(db, results);
      if (!results.length) continue;
      const { results: gaps } = await db.prepare(`SELECT a.title FROM media_articles a
        LEFT JOIN media_syndication_metadata m ON m.article_id = a.id
        WHERE a.id IN (SELECT value FROM json_each(?)) AND m.valid IS NOT 1`)
        .bind(JSON.stringify(results.map(row => row.id))).all<{ title: string }>();
      if (gaps.some(row => normaliseSyndicationTitle(row.title))) {
        throw new Error('syndication_index_concurrent_metadata_change');
      }
    }
    return true;
  } catch {
    console.warn(JSON.stringify({ event: 'syndication_metadata_index_failed',
      candidate_count: hashes.length, first_article_hash: hashes[0] ?? null }));
    return false;
  }
}

// Separately invoked authenticated admin population only. Keyset/high-water
// pagination is finite and safe to resume; deployment never invokes this path.
async function metadataPage(db: D1Database, after: number, through: number, limit: number,
  status: string | null) {
  const { results } = await db.prepare(`SELECT a.id, a.title, a.canonical_url, a.canonical_url_hash,
    a.published_at, m.valid FROM media_articles a
    LEFT JOIN media_syndication_metadata m ON m.article_id = a.id
    WHERE a.id > ? AND a.id <= ? ${status ? 'AND a.status = ?' : ''} ORDER BY a.id LIMIT ?`)
    .bind(after, through, ...(status ? [status] : []), limit)
    .all<MetadataArticle & { valid: number | null }>();
  return { results, next_after: results.at(-1)?.id ?? through, through_id: through,
    complete: results.length < limit || results.at(-1)?.id === through,
    considered: results.length };
}

export async function diagnoseSyndicationMetadata(db: D1Database, after: number, through: number,
  status: string | null) {
  const { results, ...page } = await metadataPage(db, after, through, 50, status);
  const unindexed = results.filter(row => row.valid !== 1);
  const gaps = unindexed.filter(row => normaliseSyndicationTitle(row.title)).map(row => ({
    article_id: row.id, title: row.title, reason: row.valid === null ? 'missing' : 'invalid',
  }));
  return { ...page, gaps, ineligible_unindexed: unindexed.length - gaps.length };
}

export async function populateSyndicationMetadata(db: D1Database, after: number, through: number,
  missingOnly = false, status: string | null = null) {
  const { results, ...page } = await metadataPage(db, after, through, SYNDICATION_INDEX_BATCH, status);
  const eligible = results.filter(row => (!missingOnly || row.valid !== 1) && normaliseSyndicationTitle(row.title));
  await indexSyndicationArticles(db, eligible);
  const { results: repaired } = eligible.length ? await db.prepare(`SELECT article_id, valid
    FROM media_syndication_metadata WHERE article_id IN (SELECT value FROM json_each(?))`)
    .bind(JSON.stringify(eligible.map(row => row.id))).all<{ article_id: number; valid: number }>()
    : { results: [] };
  const valid = new Set(repaired.filter(row => row.valid === 1).map(row => row.article_id));
  return { ...page, indexed: valid.size, unresolved_ids: eligible.filter(row => !valid.has(row.id)).map(row => row.id) };
}

// Trusted SQL expression only. Match both evidence revisions and the current
// preference epoch; never infer suppression transitively or via article status.
export function publicSyndicationVisibilitySql(article: string): string {
  return `NOT EXISTS (SELECT 1 FROM media_syndication_reviews sr
    JOIN media_syndication_groups sg ON sg.id = sr.group_id AND sg.epoch = sr.epoch
      AND sg.representative_article_id = sr.representative_article_id
    JOIN media_syndication_metadata sm ON sm.article_id = sr.article_id
      AND sm.group_id = sg.id AND sm.valid = 1 AND sm.revision = sr.member_metadata_revision
    JOIN media_syndication_metadata rm ON rm.article_id = sr.representative_article_id
      AND rm.group_id = sg.id AND rm.valid = 1 AND rm.revision = sr.representative_metadata_revision
    JOIN media_articles representative ON representative.id = sr.representative_article_id
    JOIN media_sources representative_source ON representative_source.source_key = representative.source_key
    WHERE sr.article_id = ${article}.id AND sr.suppress = 1
      AND sr.classification = 'confirmed_syndicated' AND representative.status = 'approved')`;
}

// Bind the two timestamps after the parameters in the trusted mutation-key
// expression. The database's existing transition guard and event trigger apply.
export function articleRejectionSql(mutationKey: string): string {
  return `status = 'rejected', mutation_key = ${mutationKey},
    revision = revision + 1, updated_at = ?, rejected_at = ?`;
}

export function syndicationDiscoveryKey(token: string, hash: string): string {
  return 'syndication-discovered:' + token + ':' + hash;
}

export function syndicationDifferentReportingSql(group: string): string {
  return `EXISTS (SELECT 1 FROM media_syndication_different_reporting WHERE group_id = ${group})`;
}

export function syndicationStaleReferencesSql(rule: string): string {
  // Reference revisions are audit evidence. Continuity requires the original
  // versioned title, domains and date boundaries to still hold.
  return `(${rule}.normalisation <> '${SYNDICATION_NORMALISATION}'
    OR NOT EXISTS (SELECT 1 FROM media_syndication_groups g
      WHERE g.id = ${rule}.group_id AND g.title_key = ${rule}.title_key)
    OR json_array_length(${rule}.reference_json) = 0
    OR (${rule}.earliest_published_day IS NULL) <> (${rule}.latest_published_day IS NULL)
    OR (${rule}.earliest_published_day IS NOT NULL
      AND ${rule}.earliest_published_day > ${rule}.latest_published_day)
    OR EXISTS (SELECT 1 FROM json_each(${rule}.reference_json) ref
      LEFT JOIN media_syndication_metadata m ON m.article_id = ref.value->>0
        AND m.group_id = ${rule}.group_id AND m.valid = 1
        AND m.publisher_domain = ref.value->>2 AND m.publisher_domain <> ''
      LEFT JOIN media_articles a ON a.id = m.article_id
      WHERE a.id IS NULL OR (${rule}.earliest_published_day IS NOT NULL
        AND a.published_at IS NOT NULL AND (julianday(a.published_at) IS NULL
          OR julianday(a.published_at) NOT BETWEEN
            ${rule}.earliest_published_day - 7 AND ${rule}.latest_published_day + 7))))`;
}

// Append these statements after article persistence and hold checks in the same
// admission transaction. The insertion marker distinguishes a first insert
// from a competing scan's earlier canonical identity.
export async function prospectiveSyndicationStatements(db: D1Database, token: string,
  candidates: readonly { title: string; canonical_url_hash: string; canonical_url: string;
    original_url: string; published_at: string | null; publisher_resolved_urls?: string[] }[]): Promise<D1PreparedStatement[]> {
  if (!candidates.length) return [];
  try {
    const now = new Date().toISOString();
    if (!await db.prepare(`SELECT 1 FROM media_syndication_rejection_rules
      WHERE normalisation = ? AND ended_at IS NULL AND expires_at > ? LIMIT 1`)
      .bind(SYNDICATION_NORMALISATION, now).first()) return [];
    const statements: D1PreparedStatement[] = [];
    for (const article of candidates) {
      const title = normaliseSyndicationTitle(article.title);
      const domain = publisherDomain(article.canonical_url);
      if (!title || !domain) continue;
      const key = await syndicationTitleKey(title);
      // Recheck live rule, exact persisted metadata and admission state inside
      // the write. A cancellation or edit that commits first takes precedence.
      statements.push(db.prepare(`WITH matching AS MATERIALIZED (
        SELECT r.* FROM media_syndication_rejection_rules r
        WHERE r.title_key = ? AND r.normalisation = ? AND r.ended_at IS NULL
          AND r.activated_at < ? AND r.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
        LIMIT 2
      ), rule AS MATERIALIZED (
        SELECT r.id, r.activated_at, r.expires_at FROM matching r
        WHERE (SELECT count(*) FROM matching) = 1
          AND (r.earliest_published_day IS NULL OR ? IS NULL
            OR julianday(?) BETWEEN r.earliest_published_day - 7 AND r.latest_published_day + 7)
          AND EXISTS (SELECT 1 FROM json_each(r.reference_json) ref WHERE ref.value->>2 <> ?)
          AND NOT ${syndicationDifferentReportingSql('r.group_id')}
          AND NOT ${syndicationStaleReferencesSql('r')}
      )
      UPDATE media_articles AS a
      SET ${articleRejectionSql("'syndication-rule:' || (SELECT id FROM rule) || ':' || a.id")}
      WHERE a.canonical_url_hash = ? AND a.title = ? AND a.canonical_url = ?
        AND a.published_at IS ? AND a.mutation_key = ? AND a.revision = 0
        AND a.status = 'pending' AND a.approval_method IS NULL AND a.approved_at IS NULL
        AND a.discovered_at > (SELECT activated_at FROM rule)
        AND a.discovered_at < (SELECT expires_at FROM rule)
        AND EXISTS (SELECT 1 FROM media_sources s WHERE s.source_key = a.source_key
          AND s.publication_policy = 'manual' AND s.retired_at IS NULL)
        AND (trim(coalesce(a.author, '')) <> '' OR NOT EXISTS (
          SELECT 1 FROM media_author_rules ar WHERE ar.source_key = a.source_key
            AND ar.enabled = 1 AND ar.publication_policy = 'auto_approve'))
        AND NOT EXISTS (SELECT 1 FROM media_article_possible_duplicates h
          WHERE h.article_id = a.id AND h.resolved_at IS NULL)
        AND NOT EXISTS (SELECT 1 FROM media_publisher_admission_blocked_articles b WHERE b.id = a.id)
        AND NOT EXISTS (SELECT 1 FROM media_publisher_admission_deferrals d
          WHERE d.canonical_url_hash = a.canonical_url_hash)
        AND NOT EXISTS (SELECT 1 FROM media_gdelt_candidates c
          WHERE c.canonical_url_hash = a.canonical_url_hash AND c.first_seen_at < (SELECT activated_at FROM rule))
        AND ${publisherAdmissionSql([article.canonical_url, article.original_url, ...(article.publisher_resolved_urls ?? [])])}`)
        .bind(key, SYNDICATION_NORMALISATION, now, article.published_at, article.published_at, domain,
          now, now, article.canonical_url_hash, article.title, article.canonical_url,
          article.published_at, syndicationDiscoveryKey(token, article.canonical_url_hash)));
    }
    return statements;
  } catch {
    console.warn(JSON.stringify({ event: 'syndication_prospective_evaluation_failed',
      discovery_token: token, candidate_count: candidates.length }));
    return [];
  }
}
