import { ADMISSION_TABLE, admissionApprovalSql, admissionOpenSql, loadArticleAcquisition, recordAdmission } from './admission-state';
import { publisherAdmissionEvidence } from './admission-evidence';
import {
  domainBlockedSql, indexSyndicationHashes, isAolPublisherDomain, isSubstackPublisherDomain,
  loadSource, permitsImageMetadata, publisherAdmissionSql, publisherHostnameSql,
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
import { boundedImageDiagnosticJson, classifyImageDiagnostic, type ImageDiagnostic } from './image-diagnostics';
import { ScanError, MAX_FEED_RETRY_SECONDS, type ScanRetry } from './rss';
import { acquirePublisherRetryGate, releasePublisherRetryGate } from './publisher-retry-gate';
import { recoverIqairNewsroomImage } from './iqair-newsroom-image';

export type MetadataOutcome = 'complete' | 'partial' | 'unavailable' | 'disallowed' | 'transient';
type WorkSeed = {
  hash: string;
  status: 'pending' | MetadataOutcome;
  fresh?: boolean;
  force?: boolean;
  mutationKey?: string;
  imageDiagnostic?: ImageDiagnostic | null;
  imageDiagnosticCheckedAt?: string;
};

export const metadataEditProtectedSql = (articleId: string,
  field: 'original-title' | 'author' | 'published-at' | 'image'): string => {
  if (field === 'image') {
    const imageDecision = `(event_key GLOB 'admin:image:*' OR (event_key GLOB 'admin:metadata:*' AND (
      json_extract(metadata_json, '$.manual_fields.image') = 1 OR
      json_extract(metadata_json, '$.image_provenance.acquisition') IN
        ('operator_confirmed_publisher_url', 'protected_clear', 'automatic_selection_restored') OR
      (json_type(metadata_json, '$.after.image') = 'null' AND
        json_type(metadata_json, '$.before.image') = 'text'))))`;
    return `(EXISTS (
      SELECT 1 FROM media_article_events edit
      WHERE edit.article_id = ${articleId} AND edit.event_type = 'edited' AND edit.actor_type = 'admin'
        AND edit.id = (SELECT max(image_event.id) FROM media_article_events image_event
          WHERE image_event.article_id = ${articleId} AND image_event.event_type = 'edited'
            AND image_event.actor_type = 'admin' AND ${imageDecision.replaceAll('event_key', 'image_event.event_key')
              .replaceAll('metadata_json', 'image_event.metadata_json')})
        AND COALESCE(json_extract(edit.metadata_json, '$.image_provenance.acquisition'), '')
          != 'automatic_selection_restored'
    ) OR EXISTS (
      SELECT 1 FROM media_article_image_selections selected_image
      WHERE selected_image.article_id = ${articleId}
        AND selected_image.selection_type IN ('publisher_upload', 'independent_upload', 'protected_clear')
    ))`;
  }
  return `EXISTS (
    SELECT 1 FROM media_article_events edit
    WHERE edit.article_id = ${articleId} AND edit.event_type = 'edited'
      AND edit.actor_type = 'admin' AND (edit.event_key GLOB 'admin:${field}:*'
        ${field === 'original-title' ? `OR (edit.event_key GLOB 'admin:metadata:*'
          AND json_extract(edit.metadata_json, '$.before.title') IS NOT
            json_extract(edit.metadata_json, '$.after.title'))` : ''}
        OR (edit.event_key GLOB 'admin:metadata:*'
          AND json_extract(edit.metadata_json, '$.manual_fields."${field}"') = 1))
  )`;
};

const RETRY_MINUTES = [15, 120, 720];
const MAX_WORK_ATTEMPTS = RETRY_MINUTES.length + 1;
const DEFAULT_DISPATCH_LIMIT = 16;
const MAX_DISPATCH_LIMIT = 32;

function metadataWorkSourcePolicySql(articleAlias: string, sourceAlias: string, workAlias?: string): string {
  const rssException = workAlias
    ? `(${workAlias}.repair_scope IS NULL AND ${sourceAlias}.source_key IN ('the-guardian', 'openaq'))`
    : `${sourceAlias}.source_key IN ('the-guardian', 'openaq')`;
  const publisherDomainAllowed = `lower(${sourceAlias}.canonical_domain) NOT IN
    ('aol.com', 'www.aol.com', 'aol.co.uk', 'www.aol.co.uk')`;
  const imagePolicyAllowed = `(${sourceAlias}.image_policy = 'remote_preview' OR
    (${sourceAlias}.image_policy = 'local_copy_permitted' AND ${articleAlias}.image_policy = ${sourceAlias}.image_policy))`;
  return `((${imagePolicyAllowed} AND ${publisherDomainAllowed} AND
    ${sourceAlias}.source_key NOT IN ('aol', 'global-action-plan', 'the-guardian', 'openaq')) OR
    (${rssException} AND ${publisherDomainAllowed} AND ${sourceAlias}.image_policy = 'remote_preview'))`;
}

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
    WHERE a.status IN ('approved', 'pending') AND s.retired_at IS NULL AND (s.enabled = 1 OR
      (s.discovery_method = 'deferred' AND s.publication_policy = 'manual'))
      AND s.source_key NOT IN ('the-guardian', 'openaq', 'global-action-plan', 'aol')
      AND lower(s.canonical_domain) NOT IN ('aol.com', 'www.aol.com', 'aol.co.uk', 'www.aol.co.uk')
      AND NOT (lower(a.canonical_url) GLOB 'https://substack.com/inbox/post/[0-9]*' OR
        lower(a.canonical_url) GLOB 'https://*.substack.com/inbox/post/[0-9]*' OR
        lower(a.original_url) GLOB 'https://substack.com/inbox/post/[0-9]*' OR
        lower(a.original_url) GLOB 'https://*.substack.com/inbox/post/[0-9]*')
      AND a.image_policy = s.image_policy AND s.image_policy IN ('remote_preview', 'local_copy_permitted')
      AND (${missing}) AND ${admissionOpenSql('a.canonical_url_hash')}
      AND NOT ${domainBlockedSql(publisherHostnameSql('a.canonical_url'))}
      AND NOT ${domainBlockedSql(publisherHostnameSql('a.original_url'))}
      AND (w.article_id IS NULL OR (w.status IN ('partial', 'unavailable', 'disallowed', 'transient', 'complete') AND w.next_at IS NULL
        AND w.lease_token IS NULL AND w.reconcile_pending = 0 AND
        (w.repair_scope IS NULL OR (? = 'image' AND w.repair_scope = 'image'))))`;
}

export async function selectMetadataRepair(db: D1Database, ids: number[], scope: MetadataRepairScope, queue: boolean) {
  const details = (await db.prepare(`SELECT selected.value AS requested_id, a.id, a.source_key, a.status,
      (a.published_at IS NULL AND NOT ${metadataEditProtectedSql('a.id', 'published-at')}) AS eligible_date,
      (a.og_image_url IS NULL AND NOT ${metadataEditProtectedSql('a.id', 'image')}) AS eligible_image,
      ${metadataEditProtectedSql('a.id', 'image')} AS image_protected,
      a.og_image_url, a.canonical_url, a.original_url, a.image_policy AS article_image_policy, s.canonical_domain,
      s.retired_at, s.enabled, s.discovery_method,
      s.publication_policy, s.content_fetch_policy, s.image_policy AS source_image_policy,
      w.status AS previous_outcome, w.repair_scope AS previous_repair_scope,
      w.next_at, w.lease_token, w.reconcile_pending,
      ${admissionOpenSql('a.canonical_url_hash')} AS admission_open,
      (${domainBlockedSql(publisherHostnameSql('a.canonical_url'))} OR
        ${domainBlockedSql(publisherHostnameSql('a.original_url'))}) AS publisher_blocked
    FROM json_each(?) selected
    LEFT JOIN media_articles a ON a.id = selected.value
    LEFT JOIN media_sources s ON s.source_key = a.source_key
    LEFT JOIN media_article_metadata_work w ON w.article_id = a.id
    ORDER BY selected.key`).bind(JSON.stringify(ids)).all<Record<string, unknown>>()).results;
  const candidates = repairCandidates(scope);
  const eligibleIds = new Set((await db.prepare(`SELECT a.id ${candidates}`)
    .bind(JSON.stringify(ids), scope).all<{ id: number }>()).results.map(row => row.id));
  const selectedMissing = (row: Record<string, unknown>) => scope === 'date'
    ? Boolean(row.eligible_date) : scope === 'image' ? Boolean(row.eligible_image)
      : Boolean(row.eligible_date || row.eligible_image);
  const classified = details.map(row => {
    const id = Number(row.requested_id);
    let state: 'eligible' | 'queued' | 'already_pending' | 'recovered' | 'unavailable' = 'unavailable';
    let reason: string | null = null;
    if (row.id == null) reason = 'article_not_found';
    else if (!['approved', 'pending'].includes(String(row.status))) reason = 'article_status_not_eligible';
    else if (scope === 'image' && row.previous_outcome === 'complete' &&
      row.previous_repair_scope === 'image' && row.og_image_url && row.image_protected === 0) state = 'recovered';
    else if (row.retired_at != null) reason = 'source_retired';
    else if (!row.enabled && !(row.discovery_method === 'deferred' && row.publication_policy === 'manual')) reason = 'source_not_active';
    else if (['the-guardian', 'openaq', 'global-action-plan', 'aol'].includes(String(row.source_key)) ||
      isAolPublisherDomain(String(row.canonical_domain))) reason = 'publisher_metadata_not_permitted';
    else if ([row.canonical_url, row.original_url].some(value =>
      /^https:\/\/(?:[a-z0-9-]+\.)*substack\.com\/inbox\/post\/[1-9]\d*\/?$/i.test(String(value)))) {
      reason = 'private_article_route';
    }
    else if (row.source_image_policy !== row.article_image_policy ||
      !['remote_preview', 'local_copy_permitted'].includes(String(row.source_image_policy))) reason = 'image_policy_not_permitted';
    else if (scope === 'image' && row.image_protected === 1) reason = 'image_protected';
    else if (scope === 'image' && row.og_image_url) reason = 'image_already_present';
    else if (scope === 'date_and_image' && !row.eligible_date && row.image_protected === 1) reason = 'image_protected';
    else if (scope === 'date_and_image' && !row.eligible_date && row.og_image_url) reason = 'image_already_present';
    else if (row.admission_open !== 1) reason = 'publisher_admission_required';
    else if (row.publisher_blocked === 1) reason = 'publisher_domain_blocked';
    else if (row.reconcile_pending === 1 || row.lease_token != null) { state = 'already_pending'; reason = 'work_in_progress'; }
    else if (row.previous_outcome === 'pending' || row.next_at != null) { state = 'already_pending'; reason = 'work_already_pending'; }
    else if (!selectedMissing(row)) reason = scope === 'date' ? 'date_already_present_or_protected' : 'image_already_present_or_protected';
    else if (eligibleIds.has(id)) { state = 'eligible'; }
    else reason = 'work_not_repairable';
    return { id, source_key: row.source_key ?? null, article_status: row.status ?? null,
      eligible_date: Boolean(row.eligible_date), eligible_image: Boolean(row.eligible_image),
      previous_outcome: row.previous_outcome ?? null, state, reason };
  });
  if (!queue) return classified;
  const eligible = classified.filter(row => row.state === 'eligible').map(row => row.id);
  if (!eligible.length) return classified;
  const now = new Date().toISOString();
  const queued = new Set((await db.prepare(`INSERT INTO media_article_metadata_work
    (article_id, status, attempts, next_at, normalise_new_title, repair_scope)
    SELECT a.id, 'pending', 0, ?, 0, ? ${candidates}
    ON CONFLICT(article_id) DO UPDATE SET status = 'pending', attempts = 0, next_at = excluded.next_at,
      normalise_new_title = 0, checked_at = NULL, repair_scope = excluded.repair_scope
    RETURNING article_id`).bind(now, scope, JSON.stringify(eligible), scope).all<{ article_id: number }>())
    .results.map(row => row.article_id));
  return classified.map(row => row.state === 'eligible'
    ? queued.has(row.id) ? { ...row, state: 'queued' as const, reason: null }
      : { ...row, state: 'unavailable' as const, reason: 'eligibility_changed' }
    : row);
}

const LEASE_MS = 5 * 60_000;

function nextRetry(attempt: number, now: number, retry?: ScanRetry): string | null {
  const delay = RETRY_MINUTES[attempt - 1];
  if (delay === undefined) return null;
  if (retry) {
    const notBefore = Date.parse(retry.notBefore);
    if (Number.isFinite(notBefore)) {
      return new Date(Math.min(Math.max(now, notBefore), now + MAX_FEED_RETRY_SECONDS * 1000)).toISOString();
    }
  }
  return new Date(now + delay * 60_000).toISOString();
}

function storedImageDiagnostic(raw: string | null): ImageDiagnostic | null {
  if (!raw || raw.length > 512) return null;
  try {
    const value = JSON.parse(raw) as Partial<ImageDiagnostic>;
    return classifyImageDiagnostic({ code: value.code, requestHost: value.request_host,
      rejectedHost: value.rejected_host, extractionMethod: value.extraction_method,
      upstreamStatus: value.upstream_status });
  } catch { return null; }
}

function errorImageDiagnostic(error: unknown, defaultMethod: ImageDiagnostic['extraction_method']): ImageDiagnostic | null {
  const code = error instanceof Error ? error.message : null;
  const details = error instanceof ScanError ? error.details : undefined;
  const listing = typeof code === 'string' && /^(?:listing|news_index)_/.test(code);
  const method = typeof code === 'string' && code.startsWith('image_upstream_') ? 'remote_image_fetch'
    : listing ? 'first_party_listing'
    : typeof code === 'string' && code.startsWith('feed_') ? 'publisher_rss' : defaultMethod;
  const status = typeof code === 'string' ? /_(\d{3})$/.exec(code)?.[1] : undefined;
  return classifyImageDiagnostic({ code,
    requestHost: details?.request_host,
    rejectedHost: details?.rejected_host,
    extractionMethod: method,
    upstreamStatus: status ? Number(status) : undefined,
  });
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
    (article_id, status, attempts, next_at, normalise_new_title, checked_at,
      image_diagnostic_json, image_diagnostic_checked_at)
    SELECT a.id, json_extract(seed.value, '$.status'),
      CASE json_extract(seed.value, '$.status') WHEN 'pending' THEN 0 ELSE 1 END,
      CASE json_extract(seed.value, '$.status') WHEN 'pending' THEN ?
        WHEN 'transient' THEN ? ELSE NULL END,
      CASE WHEN json_extract(seed.value, '$.fresh') = 1 AND a.created_at = ? THEN 1 ELSE 0 END,
      CASE json_extract(seed.value, '$.status') WHEN 'pending' THEN NULL ELSE ? END,
      CASE WHEN a.og_image_url IS NULL AND NOT ${metadataEditProtectedSql('a.id', 'image')}
        THEN json_extract(seed.value, '$.imageDiagnostic') END,
      CASE WHEN a.og_image_url IS NULL AND NOT ${metadataEditProtectedSql('a.id', 'image')}
        THEN json_extract(seed.value, '$.imageDiagnosticCheckedAt') END
    FROM json_each(?) seed JOIN media_articles a ON a.canonical_url_hash = json_extract(seed.value, '$.hash')
    WHERE (a.author IS NULL OR a.published_at IS NULL OR a.og_image_url IS NULL
      OR json_extract(seed.value, '$.force') = 1 OR json_extract(seed.value, '$.fresh') = 1)
      AND EXISTS (SELECT 1 FROM media_sources source_policy WHERE source_policy.source_key = a.source_key
        AND (${metadataWorkSourcePolicySql('a', 'source_policy')}))
      AND (json_extract(seed.value, '$.mutationKey') IS NULL
        OR a.mutation_key = json_extract(seed.value, '$.mutationKey'))
      AND (? = 0 OR EXISTS (SELECT 1 FROM media_article_discovery_evidence e
        WHERE e.article_id = a.id AND e.provider_key = 'gdelt'))
    ON CONFLICT(article_id) DO UPDATE SET status = 'pending', attempts = 0, next_at = excluded.next_at,
      normalise_new_title = excluded.normalise_new_title, checked_at = NULL
    WHERE media_article_metadata_work.status = 'complete'
      AND media_article_metadata_work.reconcile_pending = 0
      AND media_article_metadata_work.lease_token IS NULL
      AND EXISTS (SELECT 1 FROM media_articles article
        JOIN media_sources source ON source.source_key = article.source_key
        WHERE article.id = excluded.article_id
          AND article.publisher_attribution_source = 'unknown'
          AND article.publisher_name_manual = 0
          AND source.canonical_domain <> 'substack.com'
          AND lower(source.canonical_domain) LIKE '%.substack.com'
          AND article.canonical_url LIKE 'https://%/p/%')`)
    .bind(now, nextRetry(1, Date.parse(now)), now, now, JSON.stringify(rows.map(row => ({ ...row,
      imageDiagnostic: boundedImageDiagnosticJson(row.imageDiagnostic) }))), Number(publishedByGdelt));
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
  'source_key' | 'canonical_domain' | 'enabled' | 'discovery_method' | 'publication_policy' | 'image_policy' |
  'content_fetch_policy'>,
  articlePolicy: string): boolean {
  if (isAolPublisherDomain(source) || !permitsImageMetadata(source.image_policy, articlePolicy)) return false;
  const enabledOrDeferred = source.enabled || source.discovery_method === 'deferred' &&
    source.publication_policy === 'manual';
  if (source.source_key === 'the-guardian') return source.enabled && source.image_policy === 'remote_preview';
  return enabledOrDeferred && (permitsPublisherHtml(source) || source.source_key === 'openaq');
}

export async function scheduleArticleMetadata(db: D1Database, queue: Queue<unknown>,
  configuredLimit?: string | number): Promise<void> {
  const limit = metadataDispatchLimit(configuredLimit);
  const at = new Date().toISOString();
  const exhaustedDiagnostic = boundedImageDiagnosticJson(classifyImageDiagnostic({
    code: 'metadata_work_retry_exhausted', extractionMethod: 'article_head',
  }));
  const exhausted = (await db.prepare(`UPDATE media_article_metadata_work
    SET status = 'unavailable', checked_at = ?, next_at = NULL, lease_token = NULL,
      image_diagnostic_json = COALESCE(NULLIF(image_diagnostic_json, ''), ?),
      image_diagnostic_checked_at = CASE WHEN NULLIF(image_diagnostic_json, '') IS NULL THEN ?
        ELSE image_diagnostic_checked_at END
    WHERE status IN ('pending', 'transient') AND attempts >= ? AND next_at <= ? AND reconcile_pending = 0
    RETURNING article_id, repair_scope, status`).bind(at, exhaustedDiagnostic, at, MAX_WORK_ATTEMPTS, at)
    .all<{ article_id: number; repair_scope: MetadataRepairScope | null; status: string }>()).results;
  for (const row of exhausted) console.warn('publisher_metadata_work_retry_exhausted', {
    article_id: row.article_id, scope: row.repair_scope, attempts: MAX_WORK_ATTEMPTS,
    status: row.status, reason: 'metadata_work_retry_exhausted', network_request: 'unknown',
  });
  await db.prepare(`UPDATE media_article_metadata_work SET next_at = (
      SELECT CASE WHEN COALESCE(gate.next_allowed_at, '') > COALESCE(gate.lease_until, '')
        THEN gate.next_allowed_at ELSE gate.lease_until END
      FROM media_articles a JOIN media_sources s ON s.source_key = a.source_key
      JOIN media_publisher_retry_gates gate
        ON gate.canonical_domain = CASE WHEN lower(substr(s.canonical_domain, 1, 4)) = 'www.'
          THEN lower(substr(s.canonical_domain, 5)) ELSE lower(s.canonical_domain) END
      WHERE a.id = media_article_metadata_work.article_id AND
        ((gate.next_allowed_at IS NOT NULL AND gate.next_allowed_at > ?) OR
         (gate.lease_token IS NOT NULL AND gate.lease_until > ?)) LIMIT 1)
    WHERE next_at <= ? AND reconcile_pending = 0 AND lease_token IS NULL AND EXISTS (
      SELECT 1 FROM media_articles a WHERE a.id = media_article_metadata_work.article_id
        AND ${admissionOpenSql('a.canonical_url_hash')}) AND EXISTS (
      SELECT 1 FROM media_articles a JOIN media_sources s ON s.source_key = a.source_key
      JOIN media_publisher_retry_gates gate
        ON gate.canonical_domain = CASE WHEN lower(substr(s.canonical_domain, 1, 4)) = 'www.'
          THEN lower(substr(s.canonical_domain, 5)) ELSE lower(s.canonical_domain) END
      WHERE a.id = media_article_metadata_work.article_id AND
        ((gate.next_allowed_at IS NOT NULL AND gate.next_allowed_at > ?) OR
         (gate.lease_token IS NOT NULL AND gate.lease_until > ?)))`)
    .bind(at, at, at, at, at).run();
  const { results } = await db.prepare(`SELECT article_id FROM media_article_metadata_work
    WHERE next_at <= ? AND (reconcile_pending = 1 OR EXISTS (
      SELECT 1 FROM media_articles a WHERE a.id = media_article_metadata_work.article_id
        AND ${admissionOpenSql('a.canonical_url_hash')}))
      AND (reconcile_pending = 1 OR EXISTS (
        SELECT 1 FROM media_articles a JOIN media_sources s ON s.source_key = a.source_key
        WHERE a.id = media_article_metadata_work.article_id
          AND ${metadataWorkSourcePolicySql('a', 's', 'media_article_metadata_work')}))
      AND (media_article_metadata_work.reconcile_pending = 1 OR NOT EXISTS (
        SELECT 1 FROM media_articles a JOIN media_sources s ON s.source_key = a.source_key
        JOIN media_publisher_retry_gates gate
          ON gate.canonical_domain = CASE WHEN lower(substr(s.canonical_domain, 1, 4)) = 'www.'
            THEN lower(substr(s.canonical_domain, 5)) ELSE lower(s.canonical_domain) END
        WHERE a.id = media_article_metadata_work.article_id AND
          ((gate.next_allowed_at IS NOT NULL AND gate.next_allowed_at > ?) OR
           (gate.lease_token IS NOT NULL AND gate.lease_until > ?))))
    ORDER BY next_at, article_id LIMIT ?`)
    .bind(at, at, at, limit)
    .all<{ article_id: number }>();
  if (results.length) await queue.sendBatch(results.map(row => ({
    body: { type: 'article_enrich', article_id: row.article_id },
  })));
}

type Article = {
  id: number; revision: number; source_key: string; canonical_url: string; canonical_url_hash: string;
  original_url: string; image_policy: string; title: string; publisher: string; author: string | null;
  publisher_attribution_source: string;
  publisher_name_manual: number;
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
    WHERE article_id = ? AND next_at <= ? AND (reconcile_pending = 1 OR attempts < ?)
      AND (reconcile_pending = 1 OR EXISTS (
      SELECT 1 FROM media_articles a WHERE a.id = media_article_metadata_work.article_id
        AND ${admissionOpenSql('a.canonical_url_hash')}))
      AND (reconcile_pending = 1 OR EXISTS (
        SELECT 1 FROM media_articles a JOIN media_sources s ON s.source_key = a.source_key
        WHERE a.id = media_article_metadata_work.article_id
          AND ${metadataWorkSourcePolicySql('a', 's', 'media_article_metadata_work')}))
    RETURNING status, attempts, normalise_new_title, reconcile_pending, checked_at, repair_scope,
      image_diagnostic_json`)
    .bind(token, new Date(now + LEASE_MS).toISOString(), articleId, at, MAX_WORK_ATTEMPTS)
    .first<{ status: MetadataOutcome | 'pending'; attempts: number; normalise_new_title: number;
      reconcile_pending: number; checked_at: string | null; repair_scope: MetadataRepairScope | null;
      image_diagnostic_json: string | null }>();
  if (!claimed) return;

  const finish = async (status: MetadataOutcome, recheckAt: string | null = null,
    diagnostic?: ImageDiagnostic | null) => {
    if (diagnostic === undefined) {
      await db.prepare(`UPDATE media_article_metadata_work SET status = ?, checked_at = ?,
        next_at = ?, lease_token = NULL WHERE article_id = ? AND lease_token = ?`)
        .bind(status, at, recheckAt, articleId, token).run();
      return;
    }
    await db.prepare(`UPDATE media_article_metadata_work SET status = ?, checked_at = ?,
      next_at = ?, lease_token = NULL, image_diagnostic_json = ?, image_diagnostic_checked_at = ?
      WHERE article_id = ? AND lease_token = ?`)
      .bind(status, at, recheckAt, boundedImageDiagnosticJson(diagnostic), diagnostic ? at : null,
        articleId, token).run();
  };
  const row = await db.prepare(`SELECT a.id, a.revision, a.source_key, a.canonical_url,
    a.canonical_url_hash, a.original_url, a.image_policy, a.title, a.publisher,
    a.publisher_name_manual, a.publisher_attribution_source, a.author,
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
    if (claimed.repair_scope) console.info('publisher_metadata_repair_reconciliation', {
      article_id: articleId, scope: claimed.repair_scope, network_request: false,
    });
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
  if (guardian && (row.og_image_url || row.protection_image)) { await finish('complete', null, null); return; }
  const needsPublisher = !repair && row.publisher_name_manual !== 1 &&
    (hostnamePublisherLabel(row.publisher) || !row.publisher.trim() ||
      isSubstackPublisherDomain(source) && row.publisher_attribution_source === 'unknown');
  const needsAuthor = !repair && !row.author && !row.protection_author;
  const needsDate = repair !== 'image' && !row.published_at && !row.protection_date;
  const needsImage = repair !== 'date' && !row.og_image_url && !row.protection_image;
  if (!allowNewTitle && !needsPublisher && !needsAuthor && !needsDate && !needsImage) {
    await finish('complete', null, null);
    return;
  }
  const gate = await acquirePublisherRetryGate(db, source.canonical_domain, token, now);
  if (!gate.acquired) {
    await db.prepare(`UPDATE media_article_metadata_work SET
      attempts = MAX(attempts - CASE WHEN reconcile_pending = 0 THEN 1 ELSE 0 END, 0),
      next_at = ?, lease_token = NULL WHERE article_id = ? AND lease_token = ?`)
      .bind(gate.nextAt, articleId, token).run();
    if (repair) console.info('publisher_metadata_repair_deferred', { article_id: articleId, scope: repair,
      reason: 'publisher_retry_cooldown', network_request: false, next_at: gate.nextAt });
    return;
  }
  let metadata: PublisherMetadata;
  let guardianRoute: GuardianRouteKey | null = null;
  let publisherRetryAt: string | null = null;
  const previousImageDiagnostic = storedImageDiagnostic(claimed.image_diagnostic_json);
  const listingOnlyRetry = needsImage && source.canonical_domain === 'iqair.com' &&
    previousImageDiagnostic?.category === 'publisher_http_429' &&
    previousImageDiagnostic.upstream_status === 429 &&
    ['article_head', 'first_party_listing'].includes(previousImageDiagnostic.extraction_method ?? '');
  if (repair) console.info('publisher_metadata_repair_route_selected', { article_id: articleId, scope: repair,
    network_request: false, route: listingOnlyRetry ? 'iqair_newsroom_listing' : 'publisher_metadata' });
  try {
    // Recheck both stored URLs and every publisher-visible request target.
    const original = await db.prepare(`SELECT ${publisherAdmissionSql(targets)} AS allowed`)
      .first<{ allowed: number }>();
    if (!original?.allowed) { await finish('disallowed'); return; }
    if (guardian) {
      const configured = configuredGuardianRouteKeys(source);
      if (!configured.length) {
        console.info('guardian_metadata_work', { article_id: articleId, reason: 'guardian_route_config_mismatch' });
        await finish('disallowed', null, classifyImageDiagnostic({ code: 'guardian_route_config_mismatch',
          requestHost: new URL(GUARDIAN_RSS_HOST).hostname, extractionMethod: 'guardian_rss' }));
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
        await finish(retry ? 'transient' : 'unavailable', retry ? nextRetry(claimed.attempts, now) : null,
          classifyImageDiagnostic({ code: lookup.reason, requestHost: new URL(GUARDIAN_RSS_HOST).hostname,
            extractionMethod: 'guardian_rss' }));
        return;
      }
      guardianRoute = lookup.route_key;
      metadata = { publisher: null, title: null, author: null, published_at: null, compact_title: null,
        image_url: lookup.proposed.url, image_error: null, checked_at: at };
    } else if (listingOnlyRetry) {
      const listing = await recoverIqairNewsroomImage(row.canonical_url, source,
        async url => {
          await requirePublisherDomainAllowed(db, url);
          targets.push(url);
        });
      metadata = { publisher: null, title: null, compact_title: null, author: null, published_at: null,
        image_url: listing?.image_url ?? null,
        image_error: listing?.image_error ?? 'preview_image_metadata_missing',
        image_request_host: listing?.image_request_host ?? 'www.iqair.com',
        image_rejected_host: listing?.image_rejected_host ?? undefined, image_extraction_method: 'first_party_listing',
        checked_at: at };
    } else {
      metadata = await resolvePublisherMetadata(db, row.id, row, source, {
        title: row.title, author: row.author, published_at: row.published_at,
        image_url: row.og_image_url, display_title: row.display_title, fresh: allowNewTitle,
        revalidate: Boolean(row.publisher_released || repair),
        needAuthor: needsAuthor, needImage: needsImage, needDate: needsDate,
      }, url => targets.push(url));
      if (metadata.retry) publisherRetryAt = metadata.retry.publisherNotBefore ?? metadata.retry.notBefore;
    }
  } catch (error) {
    const status = publisherMetadataFailure(error);
    const retry = error instanceof ScanError ? error.details.retry : undefined;
    const retryAt = status === 'transient' ? nextRetry(claimed.attempts, now, retry) : null;
    if (status === 'transient' && retry) publisherRetryAt = retry.publisherNotBefore ?? retry.notBefore;
    if (repair) console.info('publisher_metadata_repair', { article_id: articleId, scope: repair, outcome: status });
    await finish(status, retryAt, needsImage ? errorImageDiagnostic(error,
      listingOnlyRetry ? 'first_party_listing' : 'article_head') : undefined);
    return;
  } finally {
    await releasePublisherRetryGate(db, source.canonical_domain, token, publisherRetryAt);
  }

  const observed = publisherAdmissionEvidence({ published_at: metadata.published_at,
    publisher_restriction: metadata.publisher_restriction }, true, at);
  if (observed.deferred) {
    const deferral = repair ? null : record(metadata.title ?? row.title, observed.date ?? row.published_at, metadata);
    if (repair) console.info('publisher_metadata_repair', { article_id: articleId, scope: repair,
      outcome: observed.restriction ? 'publisher_restriction' : 'future_publication_date' });
    if (deferral) await deferral.run();
    const deferredImage = repair === 'image' && needsImage ? classifyImageDiagnostic({
      code: observed.restriction ? 'publisher_restriction_deferred' : 'future_publication_date_deferred',
      requestHost: metadata.image_request_host ?? new URL(row.canonical_url).hostname,
      extractionMethod: metadata.image_extraction_method ?? 'article_head',
    }) : undefined;
    await finish('partial', null, deferredImage);
    return;
  }
  const rawTitle = row.gdelt_title;
  const matchesPromotion = rawTitle && (normaliseMetadataText(rawTitle) === row.title ||
    normalisePublisherHeadline(rawTitle, metadata.publisher) === row.title);
  // This flag is set only when the article was first inserted. Use its bounded
  // enrichment to finish acquisition of a verified first-party headline.
  const title = !listingOnlyRetry && allowNewTitle
    ? verifiedPublisherHeadline(matchesPromotion ? rawTitle : row.title,
      metadata.publisher, metadata.explicit_headline, metadata.verified_headline) : row.title;
  const publisher = !listingOnlyRetry && needsPublisher && metadata.publisher ? metadata.publisher : row.publisher;
  const publisherAttribution = row.publisher_name_manual === 1 ? 'operator_confirmed' :
    isSubstackPublisherDomain(source) ? metadata.publisher_attribution_source ?? 'unavailable' :
      row.publisher_attribution_source;
  const author = !listingOnlyRetry && needsAuthor ? metadata.author : row.author;
  const publishedAt = !listingOnlyRetry && needsDate ? metadata.published_at : row.published_at;
  const image = needsImage ? metadata.image_url : row.og_image_url;
  const compact = row.display_title ?? (manual || repair || listingOnlyRetry ? null : metadata.compact_title);
  if (repair || needsDate && !publishedAt || needsImage && !image) {
    console.info('publisher_metadata_fields', { article_id: articleId, scope: repair ?? 'enrichment',
      ...(needsDate && { date: publishedAt ? 'observed' : metadata.published_at_error ?? 'publication_date_missing' }),
      ...(needsImage && { image: image ? 'observed' : metadata.image_error ?? 'preview_image_metadata_missing' }) });
  }
  const outcome = repair === 'image' && image ? 'complete'
    : observedMetadataOutcome({ author, published_at: publishedAt, preview_url: image }, metadata);
  const retryAt = outcome === 'transient' ? nextRetry(claimed.attempts, now, metadata.retry) : null;
  const imageDiagnostic = needsImage ? classifyImageDiagnostic({
    code: image ? null : metadata.image_error ?? 'preview_image_metadata_missing',
    requestHost: metadata.image_request_host ?? new URL(row.canonical_url).hostname,
    rejectedHost: metadata.image_rejected_host,
    extractionMethod: metadata.image_extraction_method ?? 'article_head',
    upstreamStatus: metadata.image_upstream_status,
  }) : null;
  if (title === row.title && publisher === row.publisher &&
      publisherAttribution === row.publisher_attribution_source && author === row.author &&
      publishedAt === row.published_at && image === row.og_image_url && compact === row.display_title) {
    await finish(outcome, retryAt, needsImage ? imageDiagnostic : undefined);
    return;
  }
  const statements = [
    db.prepare(`UPDATE media_articles SET title = ?, publisher = ?, publisher_attribution_source = ?, author = ?, published_at = ?,
      image_platform_provenance = CASE WHEN og_image_url IS NULL AND ? IS NOT NULL THEN NULL
        ELSE image_platform_provenance END,
      og_image_url = ?, display_title = ?, display_title_origin = CASE
        WHEN display_title IS NULL AND ? IS NOT NULL THEN 'publisher' ELSE display_title_origin END,
      preview_metadata_checked_at = CASE WHEN og_image_url IS NULL AND ? IS NOT NULL THEN ?
        ELSE preview_metadata_checked_at END,
      updated_at = ?, revision = revision + 1
      WHERE id = ? AND revision = ? AND source_key = ? AND image_policy = ?
        AND title IS ? AND publisher IS ? AND author IS ? AND published_at IS ?
        AND og_image_url IS ? AND display_title IS ? AND publisher_name_manual = ?
        AND publisher_attribution_source IS ?
        AND EXISTS (SELECT 1 FROM media_sources s WHERE s.source_key = media_articles.source_key
          AND s.retired_at IS NULL AND s.image_policy = ? AND s.name = ?
          AND s.canonical_domain = ? AND s.updated_at = ?)
        AND EXISTS (SELECT 1 FROM media_article_metadata_work w WHERE w.article_id = media_articles.id
          AND w.lease_token = ?)
        AND ${publisherAdmissionSql(targets)} AND ${admissionOpenSql('media_articles.canonical_url_hash')}
        RETURNING id`)
      .bind(title, publisher, publisherAttribution, author, publishedAt, image,
        image, compact, compact, image, at, at,
        row.id, row.revision, row.source_key, row.image_policy, row.title, row.publisher,
        row.author, row.published_at, row.og_image_url, row.display_title, row.publisher_name_manual,
        row.publisher_attribution_source,
        source.image_policy,
        source.name, source.canonical_domain, row.source_updated_at, token),
    db.prepare(`UPDATE media_article_metadata_work SET status = ?, reconcile_pending = 1, checked_at = ?,
      image_diagnostic_json = CASE WHEN ? THEN ? ELSE image_diagnostic_json END,
      image_diagnostic_checked_at = CASE WHEN ? THEN ? ELSE image_diagnostic_checked_at END
      WHERE article_id = ? AND lease_token = ? AND changes() = 1`)
      .bind(outcome, at, Number(needsImage), boundedImageDiagnosticJson(imageDiagnostic),
        Number(needsImage), imageDiagnostic ? at : null, row.id, token),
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
