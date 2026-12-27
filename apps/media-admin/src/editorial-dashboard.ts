import { threadsArticleState } from './threads';
import {
  ArticleStatus, AuthorRuleSchema, HttpError, ImagePolicy,
  PublicationPolicy, domainBlockedSql, domainBoundarySql, normalisedHostnameSql,
  publisherAdmissionSql, publisherDomainsSql, requirePublisherDomainAllowed, blockedPublisherHosts, sha256,
  BLUESKY_IN_PROGRESS_SQL, BLUESKY_RECONCILIATION_REQUIRED_SQL, blueskyPublicationStatusLabel,
  canonicalizeUrl, canonicalUrlHash, json,
  indexSyndicationHashes, loadSource, localCopyPermissionsMatch,
  imageDomainCheckTargets, isOperatorSelectedImage, normaliseArticleAuthorForStorage, permitsImageMetadata, publisherHttpsUrl,
  isPublicSubstackArticleUrl, isSubstackInboxUrl, isSubstackPublisherDomain, publicImageUrl, storedRemotePreviewUrl,
  operatorSelectedImageUrl, operatorSelectedImageProvenance,
  readBoundedImageResponse, readRemotePreviewImage, RemotePreviewImageError,
  sourcePresentationPlaceholderPath,
  localImageObjectKey, validateLocalImageBytes, z,
  reconcileHomepageLatestSix, reconcileHomepageLatestSixStatement,
  SourceSchema, reviewHeadlineClass,
  type Status,
} from '@uk-aq-media/core';
import { directPublishState, facebookEligibility, publicationHoldReason } from './direct-publish-eligibility';
import {
  admissionApprovalSql, admissionDetails, admissionOpenSql, articleAdmission, loadAdmission, loadArticleAcquisition, publisherAdmissionEvidence,
  recordAdmission, recheckPublisherAdmission,
  configuredCawsIndex, configuredDsawspIndex, configuredNcasRouteKeys,
  configuredGlobalActionPlanIndex, GLOBAL_ACTION_PLAN_SOURCE_KEY,
  configuredNewsIndexRoute, NEWS_INDEX_SOURCE_KEYS, newsIndexSourceMatches,
  configuredGuardianRouteKeys, configuredPublisherRssRouteKeys, hostnamePublisherLabel,
  metadataEditProtectedSql, metadataWorkSourceEligible, seedArticleMetadataWork, selectMetadataRepair, storedGuardianRssRoutes,
  normaliseMetadataText, normalisePublisherHeadline, publisherPublicationDate, publisherRssMetadata, resolvePublisherMetadata,
  boundedImageDiagnosticJson, classifyImageDiagnostic, safeDiagnosticHostname, safeD1Failure,
  withPublisherRetryGate, ScanError,
  verifiedPublisherName, type PublisherMetadata,
} from '@uk-aq-media/discovery';

import { mutateSourceDomainBlock, previewInitialDomainCleanup, executeInitialDomainCleanup }
  from './source-domain-blocks';

const MAX_BODY_BYTES = 16 * 1024;
const MAX_LIMIT = 50;

const ArticleSort = z.enum([
  'published_desc', 'published_asc', 'approved_desc', 'approved_asc',
  'discovered_desc', 'updated_desc',
]);
const SourceType = z.enum(['publisher', 'government']);
const PermissionBasis = z.string().trim().min(1).max(1000);
export const SourceMutation = z.object({
  publication_policy: PublicationPolicy.optional(),
  enabled: z.boolean().optional(),
  image_policy: ImagePolicy.optional(),
  permission_basis: PermissionBasis.optional(),
  confirm_local_copy_permitted: z.boolean().optional(),
}).strict().superRefine((value, context) => {
  if (value.publication_policy === undefined && value.enabled === undefined &&
      value.image_policy === undefined) {
    context.addIssue({ code: 'custom', message: 'source_mutation_required' });
  }
  if (value.image_policy === undefined &&
      (value.permission_basis !== undefined || value.confirm_local_copy_permitted !== undefined)) {
    context.addIssue({ code: 'custom', message: 'image_policy_required_for_permission_evidence' });
  }
});
export const ArticleImagePolicyBody = z.object({
  image_policy: ImagePolicy,
  permission_basis: PermissionBasis.optional(),
  confirm_local_copy_permitted: z.boolean().optional(),
}).strict();
const AddSourceBody = z.object({
  source_key: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(100),
  name: z.string().min(1).max(200),
  canonical_domain: z.string().regex(/^[a-z0-9.-]+$/).max(253),
  source_type: SourceType,
}).strict();
const AuthorRuleMutation = z.object({
  display_name: z.string().min(1).max(200).optional(),
  profile_url: z.url().max(2048).optional(),
  profile_rss_url: z.url().max(2048).nullable().optional(),
  profile_rss_route_key: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(100).nullable().optional(),
  inclusion_policy: z.enum(['normal', 'always_include']).optional(),
  publication_policy: z.enum(['inherit_source', 'pending', 'auto_approve']).optional(),
  enabled: z.boolean().optional(),
  byline_aliases: z.array(z.string().min(1).max(200)).min(1).max(10).optional(),
}).strict().refine(value => Object.keys(value).length > 0);
const AddAuthorRuleBody = z.object({
  author_key: z.string().regex(/^[a-z0-9]+:[a-z0-9]+(?:-[a-z0-9]+)*$/).max(150),
  source_key: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(100),
  display_name: z.string().min(1).max(200),
  profile_url: z.url().max(2048),
  profile_rss_url: z.url().max(2048).nullable(),
  profile_rss_route_key: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(100).nullable(),
  inclusion_policy: z.enum(['normal', 'always_include']),
  publication_policy: z.enum(['inherit_source', 'pending', 'auto_approve']),
  enabled: z.boolean(),
  byline_aliases: z.array(z.string().min(1).max(200)).min(1).max(10),
}).strict();
const LookupBody = z.object({ url: z.url().max(2048) }).strict();
const PublicationNameBody = z.object({ name: z.string().min(1).max(200) }).strict();
const IdentityCorrectionPreviewBody = z.object({ url: z.url().max(2048) }).strict();
const IdentityCorrectionApplyBody = z.object({ same_article_confirmed: z.literal(true),
  publication_name_confirmed: z.literal(true).optional() }).strict();
const ArticleOriginalTitleBody = z.object({ title: z.string(), expected_title: z.string() }).strict();
const ArticleAuthorBody = z.object({ author: z.string().max(500).nullable() }).strict();
const DATE_ONLY_PUBLISHED_AT = /^(\d{4})-(\d{2})-(\d{2})$/;
const DateOnlyPublishedAt = z.string().regex(DATE_ONLY_PUBLISHED_AT).refine(value => {
  const match = DATE_ONLY_PUBLISHED_AT.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth[month - 1]!;
});
const StoredPublishedAt = z.union([DateOnlyPublishedAt, z.iso.datetime({ offset: true })]);
const ArticlePublishedAtBody = z.object({ published_at: StoredPublishedAt.nullable() }).strict();
const ManualArticleBody = z.object({
  initial_status: z.enum(['pending', 'approved']),
  url: z.url().max(2048),
  title: z.string().min(1).max(1000),
  publisher: z.string().trim().min(1).max(200),
  confirm_publication_name: z.literal(true).optional(),
  author: z.string().max(500).nullable().optional(),
  published_at: StoredPublishedAt.nullable().optional(),
  preview_image_url: z.url().max(2048).nullable().optional(),
  publisher_display_title: z.string().trim().min(5).max(1000).nullable().optional(),
}).strict();
const MetadataRepairSelection = z.object({
  ids: z.array(z.number().int().positive()).min(1).max(32),
  scope: z.enum(['date', 'image', 'date_and_image']),
}).strict();
const HeadlineProposal = z.object({
  current: z.string().max(1000), proposed: z.string().min(1).max(1000),
}).strict();
const OperatorImageIdentity = z.object({
  publisher_image_url: z.url().max(2048),
  confirm_article_image_and_rights: z.literal(true),
}).strict();
const MetadataPreviewBody = z.object({ operator_image_identity: OperatorImageIdentity.optional(),
  expected_revision: z.number().int().nonnegative().optional(),
  render_image: z.boolean().default(false) }).strict();
const ImageSelectionUpload = z.object({
  selection_type: z.enum(['publisher_upload', 'independent_upload']),
  confirm_article_image_and_rights: z.literal(true),
  source_image_url: z.string().max(2048).nullable().optional(),
  rights_basis: z.string().trim().min(1).max(1000).optional(),
  origin_type: z.enum(['owned', 'licensed']).optional(),
  origin_reference: z.string().trim().max(1000).optional(),
  credit_required: z.boolean().optional(),
  credit: z.string().trim().max(500).optional(),
  modified: z.boolean(),
  public_website_use: z.boolean().optional(),
}).strict().superRefine((value, context) => {
  if (value.selection_type === 'independent_upload') {
    if (!value.rights_basis) context.addIssue({ code: 'custom', message: 'independent_image_rights_basis_required' });
    if (value.origin_type === 'licensed' && !value.origin_reference) context.addIssue({ code: 'custom', message: 'independent_image_origin_reference_required' });
    if (!value.origin_type) context.addIssue({ code: 'custom', message: 'independent_image_origin_required' });
    if (typeof value.credit_required !== 'boolean') context.addIssue({ code: 'custom', message: 'independent_image_credit_decision_required' });
    if (value.credit_required && !value.credit) {
      context.addIssue({ code: 'custom', message: 'independent_image_credit_required' });
    }
  }
  if (value.selection_type === 'publisher_upload' && !value.source_image_url && !value.origin_reference)
    context.addIssue({ code: 'custom', message: 'publisher_image_origin_reference_required' });
  if (value.selection_type === 'publisher_upload' &&
      (value.rights_basis !== undefined || value.origin_type !== undefined ||
        value.credit_required !== undefined || value.credit !== undefined ||
        value.public_website_use !== undefined)) {
    context.addIssue({ code: 'custom', message: 'publisher_image_rights_use_policy_evidence' });
  }
});
export const MetadataApplyBody = z.object({
  expected_current_image_url: z.string().max(2048).nullable(),
  expected_proposed_image_url: z.url().max(2048).nullable(),
  replace_existing_image: z.boolean(),
  apply_publisher_display_title: z.boolean().default(true),
  expected_publisher_display_title: z.string().min(5).max(1000).optional(),
  expected_current_published_at: StoredPublishedAt.nullable().optional(),
  expected_proposed_published_at: StoredPublishedAt.nullable().optional(),
  expected_revision: z.number().int().nonnegative().optional(),
  exact_headline: HeadlineProposal.optional(),
  verified_headline: HeadlineProposal.optional(),
  publication: z.object({ current: z.string().max(200), proposed: z.string().max(200) }).strict().optional(),
  author: z.object({ current: z.null(), proposed: z.string().min(1).max(500) }).strict().optional(),
  apply_publisher_published_at: z.boolean().default(false),
  operator_image_identity: OperatorImageIdentity.optional(),
  confirm_image_clear: z.boolean().default(false),
  restore_automatic_selection: z.boolean().default(false),
}).strict().superRefine((value, context) => {
  if ((value.exact_headline || value.verified_headline || value.publication || value.author ||
      value.expected_proposed_image_url || value.expected_publisher_display_title || value.operator_image_identity ||
      value.confirm_image_clear || value.restore_automatic_selection) &&
      value.expected_revision === undefined) {
    context.addIssue({ code: 'custom', message: 'metadata_revision_required' });
  }
  if (value.exact_headline && value.verified_headline) {
    context.addIssue({ code: 'custom', message: 'multiple_headline_proposals' });
  }
  if (value.apply_publisher_published_at &&
      (value.expected_current_published_at !== null ||
       !value.expected_proposed_published_at)) {
    context.addIssue({ code: 'custom', message: 'invalid_published_at_apply' });
  }
  if (value.operator_image_identity && (!value.expected_proposed_image_url || value.exact_headline ||
      value.verified_headline || value.publication || value.author || value.apply_publisher_display_title ||
      value.apply_publisher_published_at || value.confirm_image_clear || value.restore_automatic_selection)) {
    context.addIssue({ code: 'custom', message: 'invalid_operator_image_identity_apply' });
  }
  const imageOnlyFields = value.exact_headline || value.verified_headline || value.publication || value.author ||
    value.apply_publisher_published_at || value.expected_publisher_display_title || value.operator_image_identity ||
    value.expected_current_published_at !== undefined || value.expected_proposed_published_at !== undefined;
  if ((value.confirm_image_clear || value.restore_automatic_selection) &&
      (value.confirm_image_clear && value.restore_automatic_selection || imageOnlyFields ||
       value.expected_proposed_image_url !== null || value.replace_existing_image || value.apply_publisher_display_title ||
       value.expected_revision === undefined)) {
    context.addIssue({ code: 'custom', message: 'invalid_manual_image_operation' });
  }
});

type SourceRow = {
  source_key: string; name: string; canonical_domain: string; source_type: 'publisher' | 'government';
  enabled: number; publication_policy: 'manual' | 'auto_approve'; review_level: 'standard' | 'enhanced';
  priority: number; discovery_method: 'rss' | 'sitemap' | 'deferred'; discovery_config_json: string;
  content_fetch_policy: 'discovery_metadata_only' | 'article_head_allowed' | 'article_body_allowed';
  ai_content_policy: string;
  image_policy: 'remote_preview' | 'blocked' | 'local_copy_permitted';
  search_index_policy: 'metadata_only' | 'feed_body_text';
  created_at: string; updated_at: string;
};

type PermissionEvidence = { permission_basis: string; recorded_at: string };

export function validateImagePolicyEvidence(imagePolicy: z.infer<typeof ImagePolicy>,
  permissionBasis: string | undefined, confirmed: boolean | undefined): string | null {
  const basis = permissionBasis?.trim() || null;
  if (imagePolicy === 'local_copy_permitted') {
    if (!basis) throw new HttpError(400, 'local_copy_permission_basis_required');
    if (confirmed !== true) throw new HttpError(400, 'local_copy_confirmation_required');
  }
  return basis;
}

export function validateArticleImagePolicyEvidence(imagePolicy: z.infer<typeof ImagePolicy>,
  permissionBasis: string | undefined, confirmed: boolean | undefined): string | null {
  const basis = permissionBasis?.trim() || null;
  if (imagePolicy === 'local_copy_permitted' && confirmed !== true) {
    throw new HttpError(400, 'local_copy_confirmation_required');
  }
  return basis;
}

function permissionEvidence(createdAt: unknown, metadataJson: unknown): PermissionEvidence | null {
  if (typeof createdAt !== 'string' || typeof metadataJson !== 'string') return null;
  try {
    const metadata = JSON.parse(metadataJson) as Record<string, unknown>;
    const basis = typeof metadata.permission_basis === 'string'
      ? metadata.permission_basis.trim() : '';
    if (metadata.operation !== 'image_policy' ||
        metadata.new_image_policy !== 'local_copy_permitted' ||
        basis.length < 1 || basis.length > 1000) return null;
    return { permission_basis: basis, recorded_at: createdAt };
  } catch { return null; }
}

export function sourceImagePolicyDisplay(sourceKey: string,
  imagePolicy: SourceRow['image_policy']): string {
  if (sourceKey.startsWith('discovered-publisher-') && imagePolicy === 'remote_preview') {
    return 'remote preview permitted / GDELT-discovered source';
  }
  if (imagePolicy === 'remote_preview') return 'remote preview permitted';
  if (imagePolicy === 'blocked') return 'preview images blocked';
  return 'local image copy permitted';
}

function presentSource(row: Record<string, unknown>): Record<string, unknown> {
  const { local_copy_permission_event_json: evidenceJson,
    local_copy_permission_recorded_at: evidenceRecordedAt, ...source } = row;
  const evidence = row.image_policy === 'local_copy_permitted'
    ? permissionEvidence(evidenceRecordedAt, evidenceJson) : null;
  return {
    ...source,
    image_policy_display: sourceImagePolicyDisplay(
      String(row.source_key), row.image_policy as SourceRow['image_policy']),
    local_copy_permission_evidence: evidence,
  };
}



export type MetadataProvider = 'article_head' | 'publisher_rss';

export function metadataProviderFor(sourceKey: string): MetadataProvider {
  return sourceKey === 'openaq' || sourceKey === 'the-guardian' ? 'publisher_rss' : 'article_head';
}

function limitFrom(search: URLSearchParams, fallback = 20): number {
  const raw = Number(search.get('limit') ?? fallback);
  if (!Number.isSafeInteger(raw) || raw < 1 || raw > MAX_LIMIT) {
    throw new HttpError(400, 'invalid_limit');
  }
  return raw;
}

async function readJson(request: Request): Promise<unknown> {
  if (request.headers.get('Content-Type')?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') {
    throw new HttpError(415, 'json_content_type_required');
  }
  const declared = Number(request.headers.get('Content-Length') ?? 0);
  if (declared > MAX_BODY_BYTES) throw new HttpError(413, 'request_body_too_large');
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.byteLength > MAX_BODY_BYTES) throw new HttpError(413, 'request_body_too_large');
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes)); }
  catch { throw new HttpError(400, 'invalid_json'); }
}

function requireIdempotencyKey(request: Request): string {
  const key = request.headers.get('Idempotency-Key');
  if (!key || !/^[A-Za-z0-9_-]{16,100}$/.test(key)) {
    throw new HttpError(400, 'idempotency_key_required');
  }
  return key;
}

export function normaliseManualPublishedAt(value: string | null): string | null {
  if (value === null) return null;
  const stored = StoredPublishedAt.safeParse(value);
  if (!stored.success) throw new HttpError(400, 'invalid_article_published_at_body');
  return DATE_ONLY_PUBLISHED_AT.test(stored.data) ? stored.data : new Date(stored.data).toISOString();
}

function csvValues(search: URLSearchParams, key: string, max = 20): string[] {
  const values = search.getAll(key).flatMap(value => value.split(','))
    .map(value => value.trim()).filter(Boolean);
  const unique = [...new Set(values)];
  if (unique.length > max) throw new HttpError(400, `too_many_${key}`);
  return unique;
}

function placeholders(values: unknown[]): string {
  return values.map(() => '?').join(', ');
}

function encodeCursor(value: string, id: number): string {
  return btoa(JSON.stringify([value, id])).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function decodeCursor(raw: string | null): [string, number] | null {
  if (!raw) return null;
  try {
    const padded = raw.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - raw.length % 4) % 4);
    const value = JSON.parse(atob(padded)) as unknown;
    if (!Array.isArray(value) || value.length !== 2 || typeof value[0] !== 'string' ||
        !Number.isSafeInteger(value[1]) || Number(value[1]) < 1) throw new Error();
    return [value[0], Number(value[1])];
  } catch { throw new HttpError(400, 'invalid_cursor'); }
}

function encodeRunCursor(startedAt: string, id: string): string {
  return btoa(JSON.stringify([startedAt, id])).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function decodeRunCursor(raw: string | null): [string, string] | null {
  if (!raw) return null;
  try {
    const padded = raw.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - raw.length % 4) % 4);
    const value = JSON.parse(atob(padded)) as unknown;
    if (!Array.isArray(value) || value.length !== 2 || typeof value[0] !== 'string' ||
        typeof value[1] !== 'string' || !value[0] || !value[1] || value[1].length > 200) throw new Error();
    return [value[0], value[1]];
  } catch { throw new HttpError(400, 'invalid_cursor'); }
}

function cleanText(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const result = value.replace(/&(#(?:x[0-9a-f]+|\d+)|[a-z]+);/gi, (_all, key: string) => {
    const named: Record<string, string> = { amp: '&', apos: "'", gt: '>', lt: '<', nbsp: ' ', quot: '"' };
    if (!key.startsWith('#')) return named[key.toLowerCase()] ?? ' ';
    const hex = key[1]?.toLowerCase() === 'x';
    const point = Number.parseInt(key.slice(hex ? 2 : 1), hex ? 16 : 10);
    try { return Number.isSafeInteger(point) ? String.fromCodePoint(point) : ' '; } catch { return ' '; }
  }).replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return result ? result.slice(0, max) : null;
}

function normaliseArticleAuthor(value: string | null): string | null {
  if (value === null) return null;
  if (/[\r\n\u2028\u2029]/u.test(value) || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new HttpError(400, 'invalid_article_author');
  }
  const author = value.trim();
  if ([...author].length > 500) throw new HttpError(400, 'invalid_article_author');
  return author || null;
}

function safeHostname(raw: string): string {
  let url: URL;
  try { url = new URL(raw); } catch { throw new HttpError(400, 'invalid_article_url'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) {
    throw new HttpError(400, 'invalid_article_url');
  }
  const host = url.hostname.toLowerCase().replace(/^www\./, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') ||
      host.endsWith('.internal') || /^\d+(?:\.\d+){3}$/.test(host) || host.includes(':')) {
    throw new HttpError(400, 'unsafe_article_host');
  }
  return host;
}

export function metadataFromOpenAqRss(canonicalUrl: string, publisher: string,
  articles: Parameters<typeof publisherRssMetadata>[2], checkedAt: string): PublisherMetadata | null {
  return publisherRssMetadata(canonicalUrl, publisher, articles, checkedAt);
}

export function requireOpenAqRssMetadata(canonicalUrl: string, publisher: string,
  articles: Parameters<typeof publisherRssMetadata>[2], checkedAt: string): PublisherMetadata {
  const metadata = metadataFromOpenAqRss(canonicalUrl, publisher, articles, checkedAt);
  if (!metadata) throw new HttpError(409, 'metadata_rss_article_not_found');
  return metadata;
}

async function fetchMetadata(db: D1Database, articleId: number | null,
  article: Parameters<typeof resolvePublisherMetadata>[2],
  source: Pick<SourceRow, 'source_key' | 'name' | 'canonical_domain' | 'image_policy' | 'content_fetch_policy'>,
  existing?: Parameters<typeof resolvePublisherMetadata>[4],
  observeAllowedUrl?: (url: string) => void): Promise<PublisherMetadata> {
  try {
    return await withPublisherRetryGate(db, source.canonical_domain,
      () => resolvePublisherMetadata(db, articleId, article, source, existing, observeAllowedUrl));
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw articleHeadHttpError(error);
  }
}

export function articleHeadHttpError(error: unknown): HttpError {
  const detail = error instanceof Error ? error.message : '';
  const retry = error instanceof ScanError ? error.details.retry : undefined;
  const code = /^(?:article_head_[a-z_0-9]+|listing_(?:http_\d{3}|unavailable|domain_blocked|image_domain_blocked)|invalid_article_head_url|metadata_rss_unavailable|publisher_retry_cooldown)$/.test(detail)
    ? detail : 'metadata_unavailable';
  const status = code === 'publisher_retry_cooldown' || /_http_429$/.test(code) ? 429
    : code === 'article_head_not_permitted' ? 409
    : code === 'invalid_article_head_url' ? 400
    : code === 'article_head_too_large' ? 413
    : code === 'article_head_timeout' ? 504
    : code === 'article_head_not_html' ? 415
    : 502;
  return new HttpError(status, code, retry ? {
    delay_seconds: retry.delaySeconds, not_before: retry.notBefore,
    ...(retry.publisherNotBefore ? { publisher_not_before: retry.publisherNotBefore } : {}),
    reason: retry.reason,
  } : undefined);
}

export function metadataImageChange(currentImage: unknown, expectedProposal: string | null,
  fetchedProposal: string | null, replaceExisting: boolean, alreadyProtected = false,
  explicitManualConfirmation = false): boolean {
  // A null proposal, or declining an existing-image replacement, makes this title-only;
  // do not couple that operation to unrelated image metadata drift.
  if (expectedProposal === null) return false;
  if (currentImage !== null && !replaceExisting && !explicitManualConfirmation) return false;
  if (fetchedProposal !== expectedProposal) {
    throw new HttpError(409, 'metadata_proposal_changed');
  }
  if (fetchedProposal === currentImage) return !alreadyProtected;
  if (currentImage !== null && !replaceExisting) return false;
  return fetchedProposal !== currentImage;
}

export function normalisePublisherPublishedAt(value: string | null): string | null {
  return publisherPublicationDate(value);
}

export function metadataPublishedAtProposal(currentPublishedAt: unknown,
  publisherPublishedAt: string | null): { current: null; proposed: string } | null {
  return currentPublishedAt === null && publisherPublishedAt
    ? { current: null, proposed: publisherPublishedAt }
    : null;
}

export function metadataPublishedAtChange(currentPublishedAt: unknown,
  expectedCurrent: string | null | undefined, expectedProposal: string | null | undefined,
  fetchedProposal: string | null, apply: boolean): boolean {
  if (!apply) return false;
  if (expectedCurrent !== null || currentPublishedAt !== null) {
    throw new HttpError(409, 'metadata_current_published_at_changed');
  }
  if (expectedProposal === null || fetchedProposal !== expectedProposal) {
    throw new HttpError(409, 'metadata_published_at_proposal_changed');
  }
  return true;
}

async function sourceForUrl(db: D1Database, rawUrl: string): Promise<{
  source: SourceRow | null; domain: string; canonicalUrl: string; hash: string;
}> {
  const domain = safeHostname(rawUrl);
  const substackPublicationHost = isSubstackPublisherDomain(domain) && domain !== 'substack.com';

  // Only load sources whose configured domain can own this hostname. Explicit
  // configured sources win same-domain ties over GDELT/manual definitions, while
  // publisherHttpsUrl remains the final source/domain authority (including the
  // existing Independent legacy-domain alias).
  const { results } = await db.prepare(`SELECT * FROM media_sources
    WHERE retired_at IS NULL
      AND (? = lower(canonical_domain)
        OR ? LIKE '%.' || lower(canonical_domain)
        OR source_key IN ('the-independent', 'bbc-news'))
      AND (? = 0 OR lower(canonical_domain) = ?)
    ORDER BY length(canonical_domain) DESC,
      CASE WHEN source_key LIKE 'manual-%' THEN 2
        WHEN source_key LIKE 'discovered-publisher-%' THEN 1 ELSE 0 END,
      source_key`)
    .bind(domain, domain, Number(substackPublicationHost), domain).all<SourceRow>();
  const dedicated = results.find(candidate => NEWS_INDEX_SOURCE_KEYS.includes(candidate.source_key) &&
    newsIndexSourceMatches(rawUrl, candidate));
  const source = dedicated ?? results.find(candidate => {
    if (!publisherHttpsUrl(rawUrl, candidate) || !newsIndexSourceMatches(rawUrl, candidate)) return false;
    // gov.uk is a shared namespace, not publisher ownership of every council
    // or public body on its own subdomain. Keep those sources independent.
    const candidateDomain = candidate.canonical_domain.toLowerCase().replace(/^www\./, '');
    return candidateDomain !== 'gov.uk' || domain === 'gov.uk';
  }) ?? null;
  let canonicalUrl: string;
  try { canonicalUrl = canonicalizeUrl(rawUrl, source ?? domain); }
  catch { throw new HttpError(400, 'invalid_article_url'); }
  return { source, domain, canonicalUrl, hash: await canonicalUrlHash(canonicalUrl) };
}

function genericSubstackPublisherName(value: unknown): boolean {
  return typeof value === 'string' && /^(?:substack|substack\.com)$/i.test(value.trim());
}

function verifiedSubstackUrl(url: string, source: Pick<SourceRow, 'source_key' | 'canonical_domain'>): boolean {
  return isSubstackPublisherDomain(source) && source.canonical_domain.toLowerCase() !== 'substack.com' &&
    isPublicSubstackArticleUrl(url, source);
}

function verifiedSubstackPublicArticle(metadata: PublisherMetadata | null | undefined): boolean {
  return metadata?.public_article === true && !metadata.publisher_restriction &&
    (!metadata.identity_diagnostic || metadata.identity_diagnostic === 'metadata_identity_slash_verified');
}

async function articleByCanonicalOrAliasHash(db: D1Database, hash: string): Promise<{ id: number } | null> {
  return db.prepare(`SELECT id FROM media_articles WHERE canonical_url_hash = ?
    UNION ALL
    SELECT article_id AS id FROM media_article_identity_aliases WHERE canonical_url_hash = ?
    LIMIT 1`).bind(hash, hash).first<{ id: number }>();
}

function conservativeManualSource(domain: string, name: string, sourceKey: string): SourceRow {
  const now = new Date().toISOString();
  return { source_key: sourceKey, name, canonical_domain: domain, source_type: 'publisher', enabled: 0,
    publication_policy: 'manual', review_level: 'enhanced', priority: 50,
    discovery_method: 'deferred', discovery_config_json: '{"retain_excerpt":false}',
    content_fetch_policy: 'article_head_allowed', ai_content_policy: 'disabled',
    image_policy: 'remote_preview', search_index_policy: 'metadata_only',
    created_at: now, updated_at: now };
}

// Secondary, page-sized lookup. A diagnostic outage must leave the editorial list usable.
async function addReviewEvidence(db: D1Database, rows: Record<string, unknown>[]) {
  const pending = rows.filter(row => row.status === 'pending');
  if (!pending.length) return;
  const evidence = new Map<number, Record<string, unknown>>();
  let failed = false;
  try {
    const result = await db.prepare(`SELECT e.article_id, e.classification, e.status, e.version,
        e.air, e.quality, e.pollution, e.health, e.method, e.word_count, e.checked_at, e.failure_code,
        a.title, a.source_key FROM media_article_relevance_evidence e
        JOIN media_articles a ON a.id = e.article_id
        WHERE a.status = 'pending' AND e.article_id IN (${placeholders(pending)})`)
      .bind(...pending.map(row => row.id)).all<Record<string, unknown>>();
    for (const entry of result.results) evidence.set(Number(entry.article_id), entry);
  } catch { failed = true; }
  for (const row of pending) {
    const classification = reviewHeadlineClass(String(row.title));
    const entry = evidence.get(Number(row.id));
    const current = entry && entry.title === row.title && entry.source_key === row.source_key &&
      entry.classification === classification ? entry : undefined;
    row.relevance_evidence = {
      classification, version: current?.version ?? 1,
      status: current?.status ?? (failed ? 'unavailable' : 'not_checked'),
      air: current?.air ?? null, quality: current?.quality ?? null,
      pollution: current?.pollution ?? null, health: current?.health ?? null,
      method: current?.method ?? null, word_count: current?.word_count ?? null,
      checked_at: current?.checked_at ?? null, failure_code: current?.failure_code ?? null,
    };
  }
}

async function articleDetail(db: D1Database, id: number, env?: MediaAdminEnv): Promise<Response> {
  const article = await db.prepare(`SELECT a.*, s.name AS source_name,
      EXISTS(SELECT 1 FROM media_dashboard_image_eligible_articles ready WHERE ready.article_id=a.id) AS dashboard_image_eligible,
      EXISTS(SELECT 1 FROM media_legacy_image_domain_blocked_articles blocked WHERE blocked.article_id=a.id) AS legacy_image_domain_blocked,
      EXISTS(SELECT 1 FROM media_bluesky_thumbnail_eligible_articles ready WHERE ready.article_id=a.id) AS bluesky_image_eligible,
      (a.status IN ('pending', 'rejected', 'hidden') AND ${admissionApprovalSql('a.id')}) AS can_approve,
      s.canonical_domain, s.publication_policy AS source_publication_policy,
      s.content_fetch_policy AS source_content_fetch_policy,
      s.ai_content_policy AS source_ai_content_policy,
      s.image_policy AS source_image_policy,
      s.retired_at AS source_retired_at,
      ${metadataEditProtectedSql('a.id', 'image')} AS publisher_image_protected,
      li.source_image_url AS local_image_source_url,
      li.content_sha256 AS local_image_content_sha256,
      li.content_type AS local_image_content_type,
      li.byte_size AS local_image_byte_size,
      li.acquisition_method AS local_image_acquisition_method,
      li.stored_at AS local_image_stored_at,
      selected.selection_type AS selected_image_type, selected.stored_selection_type AS selected_image_original_type,
      selected.source_image_url AS selected_image_source_url,
      selected.content_sha256 AS selected_image_content_sha256,
      selected.content_type AS selected_image_content_type,
      selected.byte_size AS selected_image_byte_size,
      selected.rights_json AS selected_image_rights_json,
      selected.provenance_json AS selected_image_provenance_json,
      selected.selected_at AS selected_image_selected_at,
      work.image_diagnostic_json, work.image_diagnostic_checked_at
    FROM media_articles a JOIN media_sources s ON s.source_key = a.source_key
    LEFT JOIN media_article_metadata_work work ON work.article_id = a.id
    LEFT JOIN media_article_local_images li ON li.article_id = a.id
    LEFT JOIN media_article_current_image_selections selected ON selected.article_id = a.id
    WHERE a.id = ?`).bind(id).first<Record<string, unknown>>();
  if (!article) throw new HttpError(404, 'article_not_found');
  const [events, evidence, bluesky, blueskyCount, facebook, facebookCount,
    localCopyPermissionEvent, possibleDuplicate, admissionHold, publisherImageEvent] = await Promise.all([
    db.prepare(`SELECT id, event_type, actor_type, from_status, to_status, revision,
      created_at, metadata_json FROM media_article_events WHERE article_id = ?
      ORDER BY id DESC LIMIT 25`).bind(id).all(),
    db.prepare(`SELECT provider_key, route_key, matched_author_keys_json,
      always_include_applied, author_auto_approval_applied, first_seen_at, last_seen_at,
      observation_count FROM media_article_discovery_evidence WHERE article_id = ?
      ORDER BY last_seen_at DESC LIMIT 25`).bind(id).all(),
    db.prepare(`SELECT id, publication_reason, status, post_uri, posted_at, last_error_code,
      attempt_count, last_attempted_at, next_attempt_at, created_at
      FROM media_bluesky_publications WHERE article_id = ?
      ORDER BY id DESC LIMIT 25`).bind(id).all(),
    db.prepare(`SELECT count(*) AS publication_count,
      count(*) FILTER (WHERE status = 'posted') AS post_count,
      count(*) FILTER (WHERE ${BLUESKY_IN_PROGRESS_SQL}) AS in_progress_count,
      count(*) FILTER (WHERE ${BLUESKY_RECONCILIATION_REQUIRED_SQL}) AS reconciliation_required_count
      FROM media_bluesky_publications WHERE article_id = ?`)
      .bind(id).first<{ publication_count: number; post_count: number;
        in_progress_count: number; reconciliation_required_count: number }>(),
    db.prepare(`SELECT id, publication_reason, status, attempt_count, facebook_post_id,
      facebook_permalink_url, last_error_code, next_attempt_at, remote_request_started_at,
      unknown_at, reconciled_at, reconciliation_method, created_at, last_attempted_at,
      posted_at, updated_at FROM media_facebook_publications WHERE article_id = ?
      ORDER BY id DESC LIMIT 25`).bind(id).all(),
    db.prepare(`SELECT count(*) AS publication_count,
      count(*) FILTER (WHERE status = 'posted') AS post_count,
      count(*) FILTER (WHERE status IN ('queued', 'posting')) AS in_progress_count,
      count(*) FILTER (WHERE status = 'unknown_remote_state') AS unknown_remote_count
      FROM media_facebook_publications WHERE article_id = ?`)
      .bind(id).first<{ publication_count: number; post_count: number;
        in_progress_count: number; unknown_remote_count: number }>(),
    db.prepare(`SELECT created_at, metadata_json FROM media_article_events
      WHERE article_id = ? AND event_type = 'edited'
        AND json_extract(metadata_json, '$.operation') = 'image_policy'
      ORDER BY id DESC LIMIT 1`).bind(id)
      .first<{ created_at: string; metadata_json: string }>(),
    db.prepare(`SELECT possible_duplicate.candidate_article_id, possible_duplicate.reason_code,
      possible_duplicate.hold_created_at, possible_duplicate.resolved_at,
      possible_duplicate.resolution,
      candidate.title AS candidate_title,
      candidate.canonical_url AS candidate_canonical_url,
      candidate.status AS candidate_status,
      candidate.published_at AS candidate_published_at,
      candidate.author AS candidate_author
      FROM media_article_possible_duplicates possible_duplicate
      JOIN media_articles candidate
        ON candidate.id = possible_duplicate.candidate_article_id
      WHERE possible_duplicate.article_id = ?`).bind(id).first<Record<string, unknown>>(),
    articleAdmission(db, id),
    db.prepare(`SELECT id, created_at, metadata_json FROM media_article_events
      WHERE article_id = ? AND event_type = 'edited' AND actor_type = 'admin'
        AND (event_key GLOB 'admin:image:*' OR (event_key GLOB 'admin:metadata:*' AND (
          json_extract(metadata_json, '$.manual_fields.image') = 1 OR
          json_extract(metadata_json, '$.image_provenance.acquisition') IN
            ('operator_confirmed_publisher_url', 'protected_clear', 'automatic_selection_restored') OR
          (json_type(metadata_json, '$.after.image') = 'null' AND
            json_type(metadata_json, '$.before.image') = 'text'))))
      ORDER BY id DESC LIMIT 1`).bind(id).first<{ id: number; created_at: string; metadata_json: string }>(),
  ]);
  const blueskyPublications: Array<Record<string, unknown>> = bluesky.results.map(row => ({ ...row,
    status_label: blueskyPublicationStatusLabel(String(row.status), row.last_error_code),
    post_url: typeof row.post_uri === 'string' && row.post_uri.startsWith('at://')
      ? `https://bsky.app/profile/ukaq.co.uk/post/${row.post_uri.split('/').at(-1)}` : null }));
  const retainedLocalImage = !article.selected_image_type && article.image_policy === 'local_copy_permitted' &&
    article.source_image_policy === 'local_copy_permitted' &&
    article.local_image_source_url === article.og_image_url &&
    typeof article.local_image_content_sha256 === 'string';
  const thumbnailEligible = Boolean(article.bluesky_image_eligible);
  const manualPostReason = article.status === 'pending' ? 'pending_approved'
    : article.status === 'rejected' ? 'rejected_repost'
    : article.status === 'hidden' ? 'unhidden_repost' : null;
  const facebookCheck = article.status === 'approved'
    ? await facebookEligibility(db, [{ id, title: String(article.title),
      publisher: String(article.publisher), canonical_url: String(article.canonical_url) }])
    : null;
  const blueskyHistory = { hasInProgress: (blueskyCount?.in_progress_count ?? 0) > 0,
    hasUnknownRemoteState: (blueskyCount?.reconciliation_required_count ?? 0) > 0,
    postCount: blueskyCount?.post_count ?? 0 };
  const thumbnailError = thumbnailEligible ? null : 'thumbnail_missing';
  const blueskyDirect = directPublishState('bluesky', article.status as Status, blueskyHistory, thumbnailError);
  const manualPostUnavailableReason = manualPostReason
    ? publicationHoldReason('bluesky', blueskyHistory) ?? thumbnailError : null;
  const facebookDirect = directPublishState('facebook', article.status as Status,
    { hasInProgress: (facebookCount?.in_progress_count ?? 0) > 0,
      hasUnknownRemoteState: (facebookCount?.unknown_remote_count ?? 0) > 0,
      postCount: facebookCount?.post_count ?? 0 },
    facebookCheck?.failures[0]?.error ?? null);
  const presentationImage = Boolean(article.dashboard_image_eligible);
  const articleResponse = { ...article };
  let imageAcquisition: string | null = null;
  let imageSelectedAt: string | null = null;
  let imageValidation: string | null = null;
  let imageIdentityConfirmed = false;
  let imageProtectionAction: string | null = null;
  if (publisherImageEvent) {
    try {
      const audit = JSON.parse(publisherImageEvent.metadata_json) as Record<string, unknown>;
      const provenance = audit.image_provenance;
      if (provenance && typeof provenance === 'object' && !Array.isArray(provenance)) {
        const acquisition = (provenance as Record<string, unknown>).acquisition;
        if (typeof acquisition === 'string' && ['operator_confirmed_publisher_url', 'protected_clear',
          'automatic_selection_restored'].includes(acquisition)) {
          imageAcquisition = acquisition;
          const record = provenance as Record<string, unknown>;
          if (acquisition === 'operator_confirmed_publisher_url') {
            imageIdentityConfirmed = record.confirmed_article_image_and_rights === true;
            imageValidation = record.validation === 'retrieved_and_validated'
              ? 'retrieved_and_validated' : 'validation_not_recorded';
          }
          if (acquisition === 'protected_clear' || acquisition === 'automatic_selection_restored') {
            imageProtectionAction = acquisition;
          }
          if (acquisition === 'protected_clear') imageValidation = 'not_selected';
        }
      }
      imageSelectedAt = publisherImageEvent.created_at;
    } catch { /* Legacy event metadata is advisory only. */ }
  }
  if (imageAcquisition === 'automatic_selection_restored' && article.og_image_url !== null) {
    imageProtectionAction = 'automatic_selection_restored';
    imageAcquisition = null;
    imageValidation = 'publisher_metadata_observed';
  }
  if (article.selected_image_type) {
    imageAcquisition = typeof article.selected_image_type === 'string'
      ? article.selected_image_type : imageAcquisition;
    imageSelectedAt = typeof article.selected_image_selected_at === 'string'
      ? article.selected_image_selected_at : imageSelectedAt;
    imageValidation = article.selected_image_type === 'domain_blocked' ? 'blocked_image_domain'
      : article.selected_image_type === 'identity_invalidated' ? 'identity_revalidation_required'
      : article.selected_image_type === 'protected_clear'
      ? 'not_selected' : 'retrieved_and_validated';
    if (article.selected_image_type === 'protected_clear') imageProtectionAction = 'protected_clear';
  }
  const currentImageHost = typeof article.og_image_url === 'string'
    ? safeDiagnosticHostname((() => { try { return new URL(article.og_image_url as string).hostname; } catch { return null; } })())
    : null;
  const guardian = article.source_key === 'the-guardian' ? await loadSource(db, 'the-guardian') : null;
  const guardianRoutes = guardian?.enabled ? configuredGuardianRouteKeys(guardian) : [];
  const guardianRssRouteKeys = guardianRoutes.length ? await storedGuardianRssRoutes(db, id, guardianRoutes) : [];
  if (env) await addReviewEvidence(db, [articleResponse]);
  for (const key of ['local_image_source_url', 'local_image_content_sha256',
    'local_image_content_type', 'local_image_byte_size', 'local_image_acquisition_method',
    'local_image_stored_at', 'selected_image_type', 'selected_image_original_type', 'selected_image_source_url', 'selected_image_content_sha256',
    'selected_image_content_type', 'selected_image_byte_size', 'selected_image_rights_json',
    'selected_image_provenance_json', 'selected_image_selected_at',
    'image_diagnostic_json', 'image_diagnostic_checked_at']) delete articleResponse[key];
  let selectedImageRights: Record<string, unknown> | null = null;
  let selectedImageProvenance: Record<string, unknown> | null = null;
  try { selectedImageRights = article.selected_image_rights_json
    ? JSON.parse(String(article.selected_image_rights_json)) as Record<string, unknown> : null; }
  catch { selectedImageRights = null; }
  try { selectedImageProvenance = article.selected_image_provenance_json
    ? JSON.parse(String(article.selected_image_provenance_json)) as Record<string, unknown> : null; }
  catch { selectedImageProvenance = null; }
  return json({ article: { ...articleResponse, admission_hold: admissionHold,
    image_failure: article.dashboard_image_eligible ? null
      : recordedImageFailure(article.image_diagnostic_json, article.image_diagnostic_checked_at),
    can_approve: Boolean(article.can_approve) && !admissionHold, local_image: {
      exists: retainedLocalImage,
      content_type: retainedLocalImage ? article.local_image_content_type : null,
      byte_size: retainedLocalImage ? article.local_image_byte_size : null,
      stored_at: retainedLocalImage ? article.local_image_stored_at : null,
      acquisition_method: retainedLocalImage ? article.local_image_acquisition_method : null,
    }, local_copy_permission_evidence: article.image_policy === 'local_copy_permitted'
      ? permissionEvidence(localCopyPermissionEvent?.created_at,
        localCopyPermissionEvent?.metadata_json) : null,
    publisher_image_selection: {
      acquisition: imageAcquisition ?? (article.og_image_url ? 'publisher_metadata' : 'unselected'),
      selected_at: imageSelectedAt,
      current_host: currentImageHost,
      protected: Boolean(article.publisher_image_protected),
      identity_confirmed: imageIdentityConfirmed,
      protection_action: imageProtectionAction,
      validation: imageValidation ?? (article.og_image_url ? 'publisher_metadata_observed' : 'not_selected'),
    },
    image_selection: article.selected_image_type ? {
      type: article.selected_image_type,
      original_type: article.selected_image_original_type,
      source_image_url: article.selected_image_source_url,
      content_type: article.selected_image_content_type,
      byte_size: article.selected_image_byte_size,
      content_sha256: article.selected_image_content_sha256,
      rights: selectedImageRights,
      provenance: selectedImageProvenance,
      selected_at: article.selected_image_selected_at,
    } : null,
    admin_preview_image_path: presentationImage ? `/admin/articles/${id}/image` : null,
    admin_preview_image_version: presentationImage ? adminImageVersion(article.revision, article.updated_at) : null },
    possible_duplicate: possibleDuplicate ? {
      active: possibleDuplicate.resolved_at === null,
      candidate_article_id: possibleDuplicate.candidate_article_id,
      reason_code: possibleDuplicate.reason_code,
      hold_created_at: possibleDuplicate.hold_created_at,
      resolved_at: possibleDuplicate.resolved_at,
      resolution: possibleDuplicate.resolution,
      candidate: {
        id: possibleDuplicate.candidate_article_id,
        title: possibleDuplicate.candidate_title,
        canonical_url: possibleDuplicate.candidate_canonical_url,
        status: possibleDuplicate.candidate_status,
        published_at: possibleDuplicate.candidate_published_at,
        author: possibleDuplicate.candidate_author,
      },
    } : null,
    ...(env ? { threads: await threadsArticleState(env, id, article.status as Status, {
      title: String(article.title), publisher: String(article.publisher), canonical_url: String(article.canonical_url) }) } : {}),
    events: events.results,
    discovery_evidence: evidence.results,
    guardian_rss_route_keys: guardianRssRouteKeys,
    bluesky: { post_count: blueskyCount?.post_count ?? 0,
      publication_count: blueskyCount?.publication_count ?? 0,
      reconciliation_required_count: blueskyCount?.reconciliation_required_count ?? 0,
      latest_status: blueskyPublications[0]?.status ?? null,
      ...blueskyDirect,
      latest_status_label: blueskyPublications[0]?.status_label ?? null,
      manual_post_available: manualPostReason !== null && manualPostUnavailableReason === null,
      manual_post_reason: manualPostReason,
      manual_post_unavailable_reason: manualPostUnavailableReason,
      thumbnail_eligible: thumbnailEligible, publications: blueskyPublications },
    facebook: { post_count: facebookCount?.post_count ?? 0,
      publication_count: facebookCount?.publication_count ?? 0,
      latest_status: facebook.results[0]?.status ?? null,
      ...facebookDirect,
      manual_post_reason: manualPostReason,
      publications: facebook.results } });
}

async function refreshArticleSyndication(db: D1Database, id: number): Promise<void> {
  try {
    const row = await db.prepare('SELECT canonical_url_hash FROM media_articles WHERE id = ?')
      .bind(id).first<{ canonical_url_hash: string }>();
    if (row) await indexSyndicationHashes(db, [row.canonical_url_hash]);
  } catch {
    console.warn(JSON.stringify({ event: 'syndication_metadata_refresh_failed', article_id: id }));
  }
}

async function setArticleOriginalTitle(request: Request, db: D1Database, id: number): Promise<Response> {
  if (!Number.isSafeInteger(id)) throw new HttpError(400, 'invalid_article_id');
  const eventKey = `admin:original-title:${requireIdempotencyKey(request)}`;
  const requestedRevision = requiredArticleRevision(request);
  const parsed = ArticleOriginalTitleBody.safeParse(await readJson(request));
  if (!parsed.success) throw new HttpError(400, 'invalid_article_original_title_body');
  const title = parsed.data.title.trim();
  const expectedTitle = parsed.data.expected_title;
  if (!title || title.length > 1000 || /[\p{Cc}\u2028\u2029]/u.test(parsed.data.title)) {
    throw new HttpError(400, 'invalid_article_original_title');
  }

  type OriginalTitleEvent = { article_id: number; event_type: string; to_status: string;
    revision: number; created_at: string; metadata_json: string };
  const readEvent = () => db.prepare(`SELECT article_id, event_type, to_status, revision,
      created_at, metadata_json FROM media_article_events WHERE event_key = ?`)
    .bind(eventKey).first<OriginalTitleEvent>();
  const eventResponse = (event: OriginalTitleEvent, replayed: boolean): Response => {
    let metadata: Record<string, unknown>;
    try { metadata = JSON.parse(event.metadata_json) as Record<string, unknown>; }
    catch { throw new HttpError(409, 'idempotency_key_conflict'); }
    if (event.article_id !== id || event.event_type !== 'edited' || metadata?.field !== 'title' ||
        metadata.requested_revision !== requestedRevision || metadata.before !== expectedTitle ||
        metadata.after !== title) {
      throw new HttpError(409, 'idempotency_key_conflict');
    }
    return json({ article: { id, status: event.to_status, title, revision: event.revision,
      updated_at: event.created_at }, replayed, changed: true });
  };
  const replay = await readEvent();
  if (replay) {
    await refreshArticleSyndication(db, id);
    return eventResponse(replay, true);
  }

  const current = await db.prepare(`SELECT id, status, title, revision, updated_at
    FROM media_articles WHERE id = ?`).bind(id).first<{
      id: number; status: string; title: string; revision: number; updated_at: string;
    }>();
  if (!current) throw new HttpError(404, 'article_not_found');
  if (current.revision !== requestedRevision || current.title !== expectedTitle) {
    const raced = await readEvent();
    if (raced) return eventResponse(raced, true);
    throw new HttpError(409, 'article_revision_changed');
  }
  if (current.title === title) return json({ article: current, replayed: false, changed: false });

  const now = new Date().toISOString();
  const nextRevision = current.revision + 1;
  const metadata = JSON.stringify({ field: 'title', requested_revision: requestedRevision,
    before: current.title, after: title });
  const [updated] = await db.batch([
    db.prepare(`UPDATE media_articles SET title = ?, mutation_key = ?, revision = ?, updated_at = ?
      WHERE id = ? AND revision = ? AND title = ?
        AND NOT EXISTS (SELECT 1 FROM media_article_events WHERE event_key = ?)`)
      .bind(title, eventKey, nextRevision, now, id, requestedRevision, expectedTitle, eventKey),
    db.prepare(`INSERT INTO media_article_events
      (article_id, event_key, event_type, actor_type, from_status, to_status, revision,
       created_at, metadata_json)
      SELECT id, ?, 'edited', 'admin', status, status, revision, ?, ?
      FROM media_articles WHERE id = ? AND revision = ? AND mutation_key = ?
        AND NOT EXISTS (SELECT 1 FROM media_article_events WHERE event_key = ?)`)
      .bind(eventKey, now, metadata, id, nextRevision, eventKey, eventKey),
    reconcileHomepageLatestSixStatement(db),
  ]);
  const event = await readEvent();
  if (!event) throw new HttpError(409, 'article_revision_changed');
  await refreshArticleSyndication(db, id);
  return eventResponse(event, updated?.meta.changes === 0);
}

async function setArticleAuthor(request: Request, db: D1Database, id: number): Promise<Response> {
  const eventKey = `admin:author:${requireIdempotencyKey(request)}`;
  const parsed = ArticleAuthorBody.safeParse(await readJson(request));
  if (!parsed.success) throw new HttpError(400, 'invalid_article_author_body');
  const requestedAuthor = normaliseArticleAuthor(parsed.data.author);
  const replay = await db.prepare(`SELECT article_id, event_type, to_status, revision, metadata_json
    FROM media_article_events WHERE event_key = ?`).bind(eventKey).first<{
      article_id: number; event_type: string; to_status: string; revision: number;
      metadata_json: string;
    }>();
  if (replay) {
    let metadata: Record<string, unknown>;
    try { metadata = JSON.parse(replay.metadata_json) as Record<string, unknown>; }
    catch { throw new HttpError(409, 'idempotency_key_conflict'); }
    const recordedRequest = Object.hasOwn(metadata, 'requested_author')
      ? metadata.requested_author : metadata.after;
    if (replay.article_id !== id || replay.event_type !== 'edited' ||
        metadata.field !== 'author' ||
        (typeof recordedRequest !== 'string' && recordedRequest !== null) ||
        (typeof metadata.after !== 'string' && metadata.after !== null) ||
        recordedRequest !== requestedAuthor) {
      throw new HttpError(409, 'idempotency_key_conflict');
    }
    return json({ article: { id, status: replay.to_status, author: metadata.after,
      revision: replay.revision },
      replayed: true, changed: true });
  }
  const current = await db.prepare(`SELECT id, status, publisher, author, revision
    FROM media_articles WHERE id = ?`).bind(id).first<{
      id: number; status: string; publisher: string; author: string | null; revision: number;
    }>();
  if (!current) throw new HttpError(404, 'article_not_found');
  const author = normaliseArticleAuthorForStorage(requestedAuthor, current.publisher);
  if (current.author === author) {
    return json({ article: { id: current.id, status: current.status, author: current.author,
      revision: current.revision }, replayed: false, changed: false });
  }
  const now = new Date().toISOString();
  const nextRevision = current.revision + 1;
  const metadata = JSON.stringify({ field: 'author', requested_author: requestedAuthor,
    before: current.author, after: author });
  await db.batch([
    db.prepare(`UPDATE media_articles SET author = ?, mutation_key = ?, revision = ?, updated_at = ?
      WHERE id = ? AND revision = ? AND author IS ?`)
      .bind(author, eventKey, nextRevision, now, id, current.revision, current.author),
    db.prepare(`INSERT INTO media_article_events
      (article_id, event_key, event_type, actor_type, from_status, to_status, revision,
       created_at, metadata_json)
      SELECT id, ?, 'edited', 'admin', status, status, revision, ?, ?
      FROM media_articles WHERE id = ? AND revision = ? AND mutation_key = ?`)
      .bind(eventKey, now, metadata, id, nextRevision, eventKey),
  ]);
  const event = await db.prepare(`SELECT article_id, to_status, revision
    FROM media_article_events WHERE event_key = ?`).bind(eventKey).first<{
      article_id: number; to_status: string; revision: number;
    }>();
  if (!event || event.article_id !== id) throw new HttpError(409, 'article_changed');
  return json({ article: { id, status: event.to_status, author, revision: event.revision },
    replayed: false, changed: true });
}

async function setArticlePublicationName(request: Request, db: D1Database, id: number): Promise<Response> {
  const eventKey = `admin:publication-name:${requireIdempotencyKey(request)}`;
  const requestedRevision = requiredArticleRevision(request);
  const parsed = PublicationNameBody.safeParse(await readJson(request));
  if (!parsed.success) throw new HttpError(400, 'invalid_article_publication_name_body');
  const name = parsed.data.name.trim();
  if (!name || [...name].length > 200 || /[\r\n\u2028\u2029\u0000-\u001f\u007f]/u.test(name)) {
    throw new HttpError(400, 'invalid_article_publication_name');
  }
  const readEvent = () => db.prepare(`SELECT article_id, event_type, to_status, revision,
      created_at, metadata_json FROM media_article_events WHERE event_key = ?`)
    .bind(eventKey).first<{ article_id: number; event_type: string; to_status: string;
      revision: number; created_at: string; metadata_json: string }>();
  const replay = await readEvent();
  if (replay) {
    let audit: Record<string, unknown>;
    try { audit = JSON.parse(replay.metadata_json) as Record<string, unknown>; }
    catch { throw new HttpError(409, 'idempotency_key_conflict'); }
    if (replay.article_id !== id || replay.event_type !== 'edited' || audit.field !== 'publisher' ||
        audit.requested_revision !== requestedRevision || audit.after !== name) {
      throw new HttpError(409, 'idempotency_key_conflict');
    }
    return articleDetail(db, id);
  }
  const current = await db.prepare(`SELECT id, status, publisher, publisher_name_manual,
      publisher_attribution_source, revision
    FROM media_articles WHERE id = ?`).bind(id).first<{
      id: number; status: string; publisher: string; publisher_name_manual: number;
      publisher_attribution_source: string; revision: number;
    }>();
  if (!current) throw new HttpError(404, 'article_not_found');
  if (current.revision !== requestedRevision) throw new HttpError(409, 'article_revision_changed');
  if (current.publisher === name && current.publisher_name_manual === 1) return articleDetail(db, id);

  const now = new Date().toISOString();
  const nextRevision = current.revision + 1;
  const audit = JSON.stringify({ field: 'publisher', requested_revision: requestedRevision,
    before: current.publisher, after: name, manual: true });
  await db.batch([
    db.prepare(`UPDATE media_articles SET publisher = ?, publisher_name_manual = 1,
      publisher_attribution_source = 'operator_confirmed',
      mutation_key = ?, revision = ?, updated_at = ?
      WHERE id = ? AND revision = ? AND publisher IS ? AND publisher_name_manual = ?
        AND NOT EXISTS (SELECT 1 FROM media_article_events WHERE event_key = ?)`)
      .bind(name, eventKey, nextRevision, now, id, requestedRevision,
        current.publisher, current.publisher_name_manual, eventKey),
    db.prepare(`INSERT INTO media_article_events
      (article_id, event_key, event_type, actor_type, from_status, to_status, revision,
       created_at, metadata_json)
      SELECT id, ?, 'edited', 'admin', status, status, revision, ?, ?
      FROM media_articles WHERE id = ? AND revision = ? AND mutation_key = ?
        AND NOT EXISTS (SELECT 1 FROM media_article_events WHERE event_key = ?)`)
      .bind(eventKey, now, audit, id, nextRevision, eventKey, eventKey),
    reconcileHomepageLatestSixStatement(db),
  ]);
  const event = await readEvent();
  if (!event || event.article_id !== id) throw new HttpError(409, 'article_revision_changed');
  return articleDetail(db, id);
}

type IdentityAliasProposal = { hash: string; url: string; type: 'superseded_canonical' | 'submitted_url' };
type IdentityCorrectionSnapshot = {
  article_id: number;
  requested_revision: number;
  old_source_key: string;
  old_canonical_url: string;
  old_canonical_url_hash: string;
  old_original_url: string;
  old_publisher: string;
  old_publisher_name_manual: number;
  image_policy: string;
  target_source_key: string;
  target_domain: string;
  target_image_policy: SourceRow['image_policy'];
  target_content_fetch_policy: SourceRow['content_fetch_policy'];
  target_ai_content_policy: string;
  target_search_index_policy: SourceRow['search_index_policy'];
  target_canonical_url: string;
  target_canonical_url_hash: string;
  target_source_name: string;
  target_publisher: string;
  target_headline: string;
  target_source_enabled: number;
  target_discovery_method: string;
  target_publication_policy: string;
  preserve_manual_publisher: boolean;
  target_publisher_manual: boolean;
  target_publication_attribution_source: 'public_article_metadata' | 'operator_confirmed';
  publication_name_confirmation_required: boolean;
  create_source: boolean;
  requested_url: string;
  aliases: IdentityAliasProposal[];
};

function substackDisplayName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const name = cleanText(value, 200);
  return name && !hostnamePublisherLabel(name) && !genericSubstackPublisherName(name) ? name : null;
}

async function correctionConflict(db: D1Database, hash: string, articleId: number) {
  return db.prepare(`SELECT id, title, canonical_url, status FROM media_articles
    WHERE canonical_url_hash = ? AND id <> ?
    UNION ALL
    SELECT a.id, a.title, a.canonical_url, a.status FROM media_article_identity_aliases alias
    JOIN media_articles a ON a.id = alias.article_id
    WHERE alias.canonical_url_hash = ? AND a.id <> ?
    LIMIT 1`).bind(hash, articleId, hash, articleId)
    .first<{ id: number; title: string; canonical_url: string; status: string }>();
}

async function previewArticleIdentityCorrection(request: Request, db: D1Database,
  articleId: number): Promise<Response> {
  const requestKey = `admin:identity-preview:${requireIdempotencyKey(request)}`;
  const requestedRevision = requiredArticleRevision(request);
  const parsed = IdentityCorrectionPreviewBody.safeParse(await readJson(request));
  if (!parsed.success) throw new HttpError(400, 'invalid_identity_correction_preview_body');
  const replay = await db.prepare(`SELECT id, article_id, requested_revision, proposed_json,
      before_json, evidence_json, status, expires_at
    FROM media_article_identity_correction_previews WHERE request_key = ?`)
    .bind(requestKey).first<Record<string, unknown>>();
  if (replay) {
    const proposed = JSON.parse(String(replay.proposed_json)) as IdentityCorrectionSnapshot;
    if (Number(replay.article_id) !== articleId || Number(replay.requested_revision) !== requestedRevision ||
        proposed.requested_url !== parsed.data.url) throw new HttpError(409, 'idempotency_key_conflict');
    if (replay.status !== 'previewed' || Date.parse(String(replay.expires_at)) <= Date.now()) {
      throw new HttpError(409, 'identity_correction_preview_expired');
    }
    return json({ identity_correction: { id: replay.id,
      before: JSON.parse(String(replay.before_json)), after: proposed,
      evidence: JSON.parse(String(replay.evidence_json)), expires_at: replay.expires_at,
      requested_revision: requestedRevision, confirmation_required: true } });
  }

  const current = await db.prepare(`SELECT a.id, a.source_key, a.canonical_url, a.canonical_url_hash,
      a.title,
      a.original_url, a.publisher, a.publisher_name_manual, a.publisher_attribution_source,
      a.image_policy, a.revision,
      a.status, a.published_at, a.author, a.og_image_url, a.display_title,
      s.name AS source_name, s.canonical_domain, s.image_policy AS source_image_policy,
      s.content_fetch_policy AS source_content_fetch_policy, s.ai_content_policy AS source_ai_content_policy,
      s.search_index_policy AS source_search_index_policy, s.enabled AS source_enabled,
      s.discovery_method AS source_discovery_method, s.publication_policy AS source_publication_policy,
      s.retired_at AS source_retired_at
    FROM media_articles a JOIN media_sources s ON s.source_key = a.source_key WHERE a.id = ?`)
    .bind(articleId).first<Record<string, unknown>>();
  if (!current) throw new HttpError(404, 'article_not_found');
  if (Number(current.revision) !== requestedRevision) throw new HttpError(409, 'article_revision_changed');
  const oldSource = { source_key: String(current.source_key), canonical_domain: String(current.canonical_domain) };
  if (!isSubstackPublisherDomain(oldSource) ||
      !(isSubstackInboxUrl(current.canonical_url, oldSource) || isSubstackInboxUrl(current.original_url, oldSource))) {
    throw new HttpError(409, 'identity_correction_not_legacy_substack');
  }

  const identity = await sourceForUrl(db, parsed.data.url);
  const sourceKey = identity.source?.source_key ??
    `manual-${(await canonicalUrlHash(identity.domain)).slice(0, 12)}`;
  const source = identity.source ?? conservativeManualSource(identity.domain, identity.domain, sourceKey);
  if (!verifiedSubstackUrl(identity.canonicalUrl, source)) {
    throw new HttpError(409, 'substack_public_article_url_required');
  }
  await requirePublisherDomainAllowed(db, String(current.canonical_url));
  await requirePublisherDomainAllowed(db, String(current.original_url));
  if (current.image_policy === 'local_copy_permitted' && source.image_policy !== 'local_copy_permitted' ||
      current.image_policy === 'remote_preview' && source.image_policy === 'blocked') {
    throw new HttpError(409, 'identity_correction_source_image_policy_conflict');
  }
  if (current.source_content_fetch_policy === 'article_body_allowed' &&
      source.content_fetch_policy !== 'article_body_allowed' ||
      current.source_ai_content_policy === 'article_body_allowed' &&
      source.ai_content_policy !== 'article_body_allowed' ||
      current.source_search_index_policy === 'feed_body_text' &&
      source.search_index_policy !== 'feed_body_text') {
    throw new HttpError(409, 'identity_correction_source_permissions_conflict');
  }
  await requirePublisherDomainAllowed(db, identity.canonicalUrl);
  await requirePublisherDomainAllowed(db, parsed.data.url);
  const conflict = await correctionConflict(db, identity.hash, articleId);
  if (conflict) return json({ error: 'identity_correction_duplicate',
    identity_correction: { before: { source_key: current.source_key, source_name: current.source_name,
      canonical_url: current.canonical_url, publisher: current.publisher },
      after: { source_key: source.source_key, source_name: source.name,
        canonical_url: identity.canonicalUrl, publisher: null } },
    conflict: { ...conflict, action: 'open_existing_article' } }, 409);
  const candidateConflict = await db.prepare(`SELECT promoted_article_id FROM media_gdelt_candidates
    WHERE canonical_url_hash = ? AND promoted_article_id IS NOT NULL AND promoted_article_id <> ? LIMIT 1`)
    .bind(identity.hash, articleId).first<{ promoted_article_id: number }>();
  if (candidateConflict) return json({ error: 'identity_correction_duplicate',
    conflict: { article_id: candidateConflict.promoted_article_id, action: 'review_existing_identity' } }, 409);
  const work = await db.prepare(`SELECT lease_token, reconcile_pending FROM media_article_metadata_work
    WHERE article_id = ?`).bind(articleId)
    .first<{ lease_token: string | null; reconcile_pending: number }>();
  if (work?.lease_token || work?.reconcile_pending) {
    throw new HttpError(409, 'identity_correction_metadata_work_in_progress');
  }
  const admission = await db.prepare(`SELECT canonical_url_hash FROM media_publisher_admission_deferrals
    WHERE canonical_url_hash IN (?, ?) LIMIT 1`).bind(current.canonical_url_hash, identity.hash)
    .first<{ canonical_url_hash: string }>();
  if (admission) throw new HttpError(409, 'identity_correction_admission_state');

  let metadata: PublisherMetadata;
  try {
    metadata = await fetchMetadata(db, articleId,
      { canonical_url: identity.canonicalUrl, original_url: identity.canonicalUrl }, source,
      { title: String(current.title ?? ''), author: current.author as string | null,
        published_at: current.published_at as string | null,
        image_url: current.og_image_url as string | null,
        display_title: current.display_title as string | null, fresh: true, verifyAccess: true,
        revalidate: true, needAuthor: false, needDate: false, needImage: false });
  } catch {
    throw new HttpError(409, 'identity_correction_public_article_unverified');
  }
  const proposedHeadline = cleanText(metadata.explicit_headline, 1000);
  if (!verifiedSubstackPublicArticle(metadata) || !proposedHeadline) {
    throw new HttpError(409, 'identity_correction_public_article_unverified');
  }

  const manualPublisher = Number(current.publisher_name_manual) === 1
    ? substackDisplayName(current.publisher) : null;
  const extractedPublisher = metadata.publisher_attribution_source === 'public_article_metadata'
    ? substackDisplayName(metadata.publisher) : null;
  const configuredPublisher = metadata.publisher_attribution_source === 'configured_source'
    ? substackDisplayName(metadata.publisher) : identity.source ? substackDisplayName(identity.source.name) : null;
  const publisher = manualPublisher ?? extractedPublisher ?? configuredPublisher;
  if (!publisher) throw new HttpError(409, 'identity_correction_publication_name_unverified');
  const publicationNameConfirmationRequired = !manualPublisher && !extractedPublisher && Boolean(configuredPublisher);
  const existingKey = await db.prepare(`SELECT source_key, canonical_domain, retired_at FROM media_sources
    WHERE source_key = ?`).bind(sourceKey).first<{
      source_key: string; canonical_domain: string; retired_at: string | null;
    }>();
  if (!identity.source && existingKey && (existingKey.canonical_domain !== identity.domain || existingKey.retired_at)) {
    throw new HttpError(409, 'identity_correction_source_key_conflict');
  }

  const aliases = new Map<string, IdentityAliasProposal>();
  for (const [url, type] of [[String(current.canonical_url), 'superseded_canonical'],
    [String(current.original_url), 'submitted_url']] as const) {
    try {
      if (!isSubstackPublisherDomain(safeHostname(url))) continue;
      const hash = url === String(current.canonical_url)
        ? String(current.canonical_url_hash)
        : await canonicalUrlHash(canonicalizeUrl(url, safeHostname(url)));
      if (hash !== identity.hash) aliases.set(hash, { hash, url, type });
    } catch { /* Preserve only safe HTTPS Substack URLs as aliases. */ }
  }
  for (const alias of aliases.values()) {
    const collision = await correctionConflict(db, alias.hash, articleId);
    if (collision) return json({ error: 'identity_correction_duplicate',
      identity_correction: { before: { source_key: current.source_key, source_name: current.source_name,
        canonical_url: current.canonical_url, publisher: current.publisher },
        after: { source_key: source.source_key, source_name: source.name,
          canonical_url: identity.canonicalUrl, publisher: null } },
      conflict: { ...collision, alias_url: alias.url, action: 'open_existing_article' } }, 409);
  }
  const aliasCandidateConflict = await db.prepare(`SELECT canonical_url_hash, promoted_article_id
    FROM media_gdelt_candidates WHERE canonical_url_hash IN
      (SELECT json_extract(value, '$.hash') FROM json_each(?))
      AND promoted_article_id IS NOT NULL AND promoted_article_id <> ? LIMIT 1`)
    .bind(JSON.stringify([...aliases.values()]), articleId)
    .first<{ canonical_url_hash: string; promoted_article_id: number }>();
  if (aliasCandidateConflict) return json({ error: 'identity_correction_duplicate',
    identity_correction: { before: { id: articleId, source_key: current.source_key,
      source_name: current.source_name, title: current.title,
      canonical_url: current.canonical_url, publisher: current.publisher },
      after: { source_key: source.source_key, source_name: source.name,
        canonical_url: identity.canonicalUrl, publisher } },
    conflict: { article_id: aliasCandidateConflict.promoted_article_id,
      canonical_url_hash: aliasCandidateConflict.canonical_url_hash, action: 'review_existing_identity' } }, 409);
  if (!aliases.size) throw new HttpError(409, 'identity_correction_provenance_unavailable');

  const now = new Date().toISOString();
  const expiresAt = new Date(Date.now() + 20 * 60 * 1000).toISOString();
  const correctionId = crypto.randomUUID();
  const before = { id: articleId, revision: requestedRevision, source_key: current.source_key,
    source_name: current.source_name, canonical_url: current.canonical_url,
    canonical_domain: current.canonical_domain,
    canonical_url_hash: current.canonical_url_hash, original_url: current.original_url,
    source_enabled: current.source_enabled, source_discovery_method: current.source_discovery_method,
    source_publication_policy: current.source_publication_policy,
    source_image_policy: current.source_image_policy,
    source_content_fetch_policy: current.source_content_fetch_policy,
    source_ai_content_policy: current.source_ai_content_policy,
    source_search_index_policy: current.source_search_index_policy,
    source_retired_at: current.source_retired_at,
    title: current.title, publisher: current.publisher,
    publisher_attribution_source: current.publisher_attribution_source,
    status: current.status, image_policy: current.image_policy };
  const proposed: IdentityCorrectionSnapshot = { article_id: articleId,
    requested_revision: requestedRevision, old_source_key: String(current.source_key),
    old_canonical_url: String(current.canonical_url),
    old_canonical_url_hash: String(current.canonical_url_hash),
    old_original_url: String(current.original_url), old_publisher: String(current.publisher),
    old_publisher_name_manual: Number(current.publisher_name_manual), image_policy: String(current.image_policy),
    target_source_key: sourceKey, target_domain: identity.domain,
    target_image_policy: source.image_policy, target_content_fetch_policy: source.content_fetch_policy,
    target_ai_content_policy: source.ai_content_policy,
    target_search_index_policy: source.search_index_policy,
    target_canonical_url: identity.canonicalUrl, target_canonical_url_hash: identity.hash,
    target_source_name: identity.source?.name ?? publisher, target_publisher: publisher,
    target_headline: proposedHeadline,
    target_source_enabled: Number(identity.source?.enabled ?? 0),
    target_discovery_method: String(identity.source?.discovery_method ?? 'deferred'),
    target_publication_policy: String(identity.source?.publication_policy ?? 'manual'),
    preserve_manual_publisher: Boolean(manualPublisher),
    target_publisher_manual: Boolean(manualPublisher) || publicationNameConfirmationRequired,
    target_publication_attribution_source: manualPublisher || publicationNameConfirmationRequired
      ? 'operator_confirmed' : 'public_article_metadata',
    publication_name_confirmation_required: publicationNameConfirmationRequired,
    create_source: identity.source === null, requested_url: parsed.data.url,
    aliases: [...aliases.values()] };
  const evidence = { method: 'shared_bounded_publisher_metadata', public_article_verified: true,
    identity_diagnostic: metadata.identity_diagnostic ?? null,
    access_identity_verified: metadata.access_identity_verified === true,
    proposed_headline: proposedHeadline,
    same_article_corroboration_required: true,
    headline_match_is_not_identity_proof: true,
    publication_name: publisher,
    publication_name_source: manualPublisher ? 'operator_confirmed_existing_name'
      : extractedPublisher ? 'verified_public_article_metadata'
        : configuredPublisher ? 'configured_publication_source' : 'unavailable',
    publication_name_confirmation_required: publicationNameConfirmationRequired,
    publication_name_manual_preserved: Boolean(manualPublisher), checked_at: metadata.checked_at };
  await db.prepare(`INSERT INTO media_article_identity_correction_previews
    (id, article_id, request_key, requested_revision, before_json, proposed_json,
      evidence_json, status, created_at, expires_at)
    SELECT ?, ?, ?, ?, ?, ?, ?, 'previewed', ?, ?
    WHERE EXISTS (SELECT 1 FROM media_articles WHERE id = ? AND revision = ?
      AND source_key = ? AND canonical_url = ? AND canonical_url_hash = ?)
      AND NOT EXISTS (SELECT 1 FROM media_article_events WHERE event_key = ?)`)
    .bind(correctionId, articleId, requestKey, requestedRevision, JSON.stringify(before),
      JSON.stringify(proposed), JSON.stringify(evidence), now, expiresAt, articleId,
      requestedRevision, current.source_key, current.canonical_url, current.canonical_url_hash,
      requestKey).run();
  const saved = await db.prepare(`SELECT id, article_id, requested_revision, before_json,
      proposed_json, evidence_json, status, expires_at FROM media_article_identity_correction_previews
    WHERE request_key = ?`).bind(requestKey).first<Record<string, unknown>>();
  if (!saved) throw new HttpError(409, 'article_revision_changed');
  return json({ identity_correction: { id: saved.id,
    before: JSON.parse(String(saved.before_json)), after: JSON.parse(String(saved.proposed_json)),
    evidence: JSON.parse(String(saved.evidence_json)), expires_at: saved.expires_at,
    requested_revision: saved.requested_revision, confirmation_required: true } });
}

async function applyArticleIdentityCorrection(request: Request, db: D1Database,
  articleId: number, correctionId: string): Promise<Response> {
  const requestKey = `admin:identity-correction:${requireIdempotencyKey(request)}`;
  const requestedRevision = requiredArticleRevision(request);
  const parsed = IdentityCorrectionApplyBody.safeParse(await readJson(request));
  if (!parsed.success) throw new HttpError(400, 'invalid_identity_correction_apply_body');
  const eventKey = requestKey;
  const replay = await db.prepare(`SELECT article_id, event_type, metadata_json FROM media_article_events
    WHERE event_key = ?`).bind(eventKey).first<{ article_id: number; event_type: string; metadata_json: string }>();
  if (replay) {
    let audit: Record<string, unknown>;
    try { audit = JSON.parse(replay.metadata_json) as Record<string, unknown>; }
    catch { throw new HttpError(409, 'idempotency_key_conflict'); }
    if (replay.article_id !== articleId || replay.event_type !== 'edited' ||
        audit.operation !== 'identity_correction' || audit.correction_id !== correctionId ||
        audit.requested_revision !== requestedRevision ||
        audit.same_article_confirmed !== parsed.data.same_article_confirmed ||
        audit.publication_name_confirmed !== (parsed.data.publication_name_confirmed === true)) {
      throw new HttpError(409, 'idempotency_key_conflict');
    }
    await refreshArticleSyndication(db, articleId);
    return articleDetail(db, articleId);
  }
  const action = await db.prepare(`SELECT * FROM media_article_identity_correction_previews
    WHERE id = ? AND article_id = ?`).bind(correctionId, articleId)
    .first<Record<string, unknown>>();
  if (!action) throw new HttpError(404, 'identity_correction_preview_not_found');
  if (action.status !== 'previewed' || Date.parse(String(action.expires_at)) <= Date.now()) {
    if (action.status === 'previewed') await db.prepare(`UPDATE media_article_identity_correction_previews
      SET status = 'expired' WHERE id = ? AND status = 'previewed'`).bind(correctionId).run();
    throw new HttpError(409, 'identity_correction_preview_expired');
  }
  if (Number(action.requested_revision) !== requestedRevision) {
    throw new HttpError(409, 'article_revision_changed');
  }
  let correctionEvidence: Record<string, unknown>;
  try { correctionEvidence = JSON.parse(String(action.evidence_json)) as Record<string, unknown>; }
  catch { throw new HttpError(409, 'identity_correction_preview_invalid'); }
  if (correctionEvidence.public_article_verified !== true ||
      correctionEvidence.same_article_corroboration_required !== true ||
      correctionEvidence.headline_match_is_not_identity_proof !== true) {
    throw new HttpError(409, 'identity_correction_preview_invalid');
  }
  const before = JSON.parse(String(action.before_json)) as Record<string, unknown>;
  const proposed = JSON.parse(String(action.proposed_json)) as IdentityCorrectionSnapshot;
  const current = await db.prepare(`SELECT a.id, a.revision, a.source_key, a.canonical_url,
      a.canonical_url_hash, a.original_url, a.publisher, a.publisher_name_manual,
      a.publisher_attribution_source,
      a.status, a.image_policy, s.name AS source_name, s.canonical_domain AS source_domain,
      s.image_policy AS source_image_policy, s.content_fetch_policy AS source_content_fetch_policy,
      s.ai_content_policy AS source_ai_content_policy, s.search_index_policy AS source_search_index_policy,
      s.enabled AS source_enabled, s.discovery_method AS source_discovery_method,
      s.publication_policy AS source_publication_policy, s.retired_at AS source_retired_at
    FROM media_articles a JOIN media_sources s ON s.source_key = a.source_key WHERE a.id = ?`)
    .bind(articleId).first<Record<string, unknown>>();
  if (!current) throw new HttpError(404, 'article_not_found');
  if (Number(current.revision) !== requestedRevision || current.source_key !== before.source_key ||
      current.canonical_url !== before.canonical_url || current.canonical_url_hash !== before.canonical_url_hash ||
      current.original_url !== before.original_url || current.publisher !== before.publisher ||
      current.publisher_attribution_source !== before.publisher_attribution_source ||
      Number(current.publisher_name_manual) !== proposed.old_publisher_name_manual ||
      current.image_policy !== proposed.image_policy || current.source_name !== before.source_name ||
      current.source_domain !== before.canonical_domain || current.source_image_policy !== before.source_image_policy ||
      current.source_content_fetch_policy !== before.source_content_fetch_policy ||
      current.source_ai_content_policy !== before.source_ai_content_policy ||
      current.source_search_index_policy !== before.source_search_index_policy ||
      Number(current.source_enabled) !== Number(before.source_enabled) ||
      current.source_discovery_method !== before.source_discovery_method ||
      current.source_publication_policy !== before.source_publication_policy ||
      current.source_retired_at !== before.source_retired_at) throw new HttpError(409, 'article_revision_changed');
  const currentSource = await loadSource(db, String(current.source_key));
  if (!currentSource || !isSubstackPublisherDomain(currentSource) ||
      !(isSubstackInboxUrl(current.canonical_url, currentSource) || isSubstackInboxUrl(current.original_url, currentSource))) {
    throw new HttpError(409, 'identity_correction_not_legacy_substack');
  }
  await requirePublisherDomainAllowed(db, String(current.canonical_url));
  await requirePublisherDomainAllowed(db, String(current.original_url));
  await requirePublisherDomainAllowed(db, proposed.target_canonical_url);
  await requirePublisherDomainAllowed(db, proposed.requested_url);
  if (!parsed.data.same_article_confirmed) throw new HttpError(409, 'identity_correction_same_article_confirmation_required');
  if (proposed.publication_name_confirmation_required && parsed.data.publication_name_confirmed !== true) {
    throw new HttpError(409, 'identity_correction_publication_name_confirmation_required');
  }

  const conflict = await correctionConflict(db, proposed.target_canonical_url_hash, articleId);
  if (conflict) return json({ error: 'identity_correction_duplicate',
    identity_correction: { before, after: proposed },
    conflict: { ...conflict, action: 'open_existing_article' } }, 409);
  for (const alias of proposed.aliases) {
    const aliasConflict = await correctionConflict(db, alias.hash, articleId);
    if (aliasConflict) return json({ error: 'identity_correction_duplicate',
      identity_correction: { before, after: proposed },
      conflict: { ...aliasConflict, alias_url: alias.url, action: 'open_existing_article' } }, 409);
  }
  const candidateConflict = await db.prepare(`SELECT promoted_article_id FROM media_gdelt_candidates
    WHERE canonical_url_hash = ? AND promoted_article_id IS NOT NULL AND promoted_article_id <> ? LIMIT 1`)
    .bind(proposed.target_canonical_url_hash, articleId).first<{ promoted_article_id: number }>();
  if (candidateConflict) return json({ error: 'identity_correction_duplicate',
    conflict: { article_id: candidateConflict.promoted_article_id, action: 'review_existing_identity' } }, 409);
  const aliasCandidateConflict = await db.prepare(`SELECT canonical_url_hash, promoted_article_id
    FROM media_gdelt_candidates WHERE canonical_url_hash IN
      (SELECT json_extract(value, '$.hash') FROM json_each(?))
      AND promoted_article_id IS NOT NULL AND promoted_article_id <> ? LIMIT 1`)
    .bind(JSON.stringify(proposed.aliases), articleId)
    .first<{ canonical_url_hash: string; promoted_article_id: number }>();
  if (aliasCandidateConflict) return json({ error: 'identity_correction_duplicate',
    identity_correction: { before, after: proposed },
    conflict: { article_id: aliasCandidateConflict.promoted_article_id,
      canonical_url_hash: aliasCandidateConflict.canonical_url_hash, action: 'review_existing_identity' } }, 409);
  const work = await db.prepare(`SELECT lease_token, reconcile_pending FROM media_article_metadata_work
    WHERE article_id = ?`).bind(articleId)
    .first<{ lease_token: string | null; reconcile_pending: number }>();
  if (work?.lease_token || work?.reconcile_pending) {
    throw new HttpError(409, 'identity_correction_metadata_work_in_progress');
  }
  const admission = await db.prepare(`SELECT canonical_url_hash FROM media_publisher_admission_deferrals
    WHERE canonical_url_hash IN (?, ?) OR canonical_url_hash IN
      (SELECT json_extract(value, '$.hash') FROM json_each(?)) LIMIT 1`)
    .bind(current.canonical_url_hash, proposed.target_canonical_url_hash, JSON.stringify(proposed.aliases))
    .first<{ canonical_url_hash: string }>();
  if (admission) throw new HttpError(409, 'identity_correction_admission_state');
  const targetSource = await db.prepare(`SELECT source_key, canonical_domain, retired_at,
      enabled, discovery_method, publication_policy, image_policy, content_fetch_policy,
      ai_content_policy, search_index_policy
    FROM media_sources WHERE source_key = ?`)
    .bind(proposed.target_source_key).first<{ source_key: string; canonical_domain: string;
      retired_at: string | null; enabled: number; discovery_method: string; publication_policy: string;
      image_policy: string; content_fetch_policy: string; ai_content_policy: string;
      search_index_policy: string }>();
  if (targetSource && (targetSource.retired_at || targetSource.canonical_domain !== proposed.target_domain ||
      targetSource.image_policy !== proposed.target_image_policy ||
      targetSource.content_fetch_policy !== proposed.target_content_fetch_policy ||
      targetSource.ai_content_policy !== proposed.target_ai_content_policy ||
      targetSource.search_index_policy !== proposed.target_search_index_policy ||
      targetSource.enabled !== proposed.target_source_enabled ||
      targetSource.discovery_method !== proposed.target_discovery_method ||
      targetSource.publication_policy !== proposed.target_publication_policy ||
      !(targetSource.enabled === 1 || targetSource.discovery_method === 'deferred' &&
        targetSource.publication_policy === 'manual'))) {
    throw new HttpError(409, 'identity_correction_source_policy_conflict');
  }
  if (proposed.create_source && targetSource) throw new HttpError(409, 'identity_correction_source_changed');
  if (!proposed.create_source && !targetSource) throw new HttpError(409, 'identity_correction_source_changed');

  const now = new Date().toISOString();
  const aliasesJson = JSON.stringify(proposed.aliases);
  const audit = JSON.stringify({ operation: 'identity_correction', correction_id: correctionId,
    requested_revision: requestedRevision,
    same_article_confirmed: parsed.data.same_article_confirmed,
    publication_name_confirmed: parsed.data.publication_name_confirmed === true,
    publication_name_attribution_source: proposed.target_publication_attribution_source,
    before: { source_key: current.source_key, canonical_url: current.canonical_url,
      canonical_url_hash: current.canonical_url_hash, original_url: current.original_url,
      publisher: current.publisher, publisher_attribution_source: current.publisher_attribution_source },
    after: { source_key: proposed.target_source_key, canonical_url: proposed.target_canonical_url,
      canonical_url_hash: proposed.target_canonical_url_hash,
      original_url: proposed.target_canonical_url, publisher: proposed.target_publisher,
      publisher_attribution_source: proposed.target_publication_attribution_source },
    preserved_aliases: proposed.aliases.map(alias => ({ url: alias.url, type: alias.type })),
    before_image_selection: await imageSelectionAudit(db, articleId),
    before_publisher_image: await db.prepare(`SELECT og_image_url, image_platform_provenance FROM media_articles WHERE id=?`).bind(articleId).first(),
    after_image_selection: { mode: 'protected_clear', reason: 'identity_revalidation_required' } });
  const correctionGuardSql = `EXISTS (SELECT 1 FROM media_articles a
    JOIN media_sources old_source ON old_source.source_key = a.source_key
    WHERE a.id = ? AND a.revision = ? AND a.source_key = ? AND a.canonical_url = ?
      AND a.canonical_url_hash = ? AND a.original_url = ? AND a.publisher IS ?
      AND a.publisher_name_manual = ? AND a.publisher_attribution_source = ? AND a.image_policy = ?
      AND old_source.name = ? AND old_source.canonical_domain = ?
      AND old_source.image_policy = ? AND old_source.content_fetch_policy = ?
      AND old_source.ai_content_policy = ? AND old_source.search_index_policy = ?
      AND old_source.enabled = ? AND old_source.discovery_method = ?
      AND old_source.publication_policy = ? AND old_source.retired_at IS ?
      AND NOT EXISTS (SELECT 1 FROM media_article_metadata_work w
        WHERE w.article_id = a.id AND (w.lease_token IS NOT NULL OR w.reconcile_pending = 1))
      AND NOT EXISTS (SELECT 1 FROM media_publisher_admission_deferrals d
        WHERE d.canonical_url_hash IN (?, ?) OR d.canonical_url_hash IN
          (SELECT json_extract(value, '$.hash') FROM json_each(?)))
      AND NOT EXISTS (SELECT 1 FROM media_articles other
        WHERE other.canonical_url_hash = ? AND other.id <> a.id)
      AND NOT EXISTS (SELECT 1 FROM media_article_identity_aliases other_alias
        WHERE other_alias.canonical_url_hash = ? AND other_alias.article_id <> a.id)
      AND NOT EXISTS (SELECT 1 FROM json_each(?) proposed_alias
        JOIN media_articles other ON other.canonical_url_hash = json_extract(proposed_alias.value, '$.hash')
        WHERE other.id <> a.id)
      AND NOT EXISTS (SELECT 1 FROM json_each(?) proposed_alias
        JOIN media_article_identity_aliases other_alias
          ON other_alias.canonical_url_hash = json_extract(proposed_alias.value, '$.hash')
        WHERE other_alias.article_id <> a.id)
      AND NOT EXISTS (SELECT 1 FROM media_gdelt_candidates c
        WHERE c.promoted_article_id IS NOT NULL AND c.promoted_article_id <> a.id
          AND (c.canonical_url_hash = ? OR c.canonical_url_hash IN
            (SELECT json_extract(value, '$.hash') FROM json_each(?))))
      AND EXISTS (SELECT 1 FROM media_article_identity_correction_previews p
        WHERE p.id = ? AND p.article_id = a.id AND p.status = 'previewed'
          AND p.requested_revision = ? AND p.expires_at > ?
          AND json_extract(p.evidence_json, '$.public_article_verified') = 1
          AND json_extract(p.evidence_json, '$.same_article_corroboration_required') = 1
          AND json_extract(p.evidence_json, '$.headline_match_is_not_identity_proof') = 1)
      AND NOT EXISTS (SELECT 1 FROM media_article_events e WHERE e.event_key = ?)
      AND ${publisherAdmissionSql([proposed.old_canonical_url, proposed.old_original_url,
        proposed.target_canonical_url, proposed.requested_url])})`;
  const correctionGuardBindings = [articleId, requestedRevision, proposed.old_source_key,
    proposed.old_canonical_url, proposed.old_canonical_url_hash, proposed.old_original_url,
    proposed.old_publisher, proposed.old_publisher_name_manual, before.publisher_attribution_source,
    proposed.image_policy,
    before.source_name, before.canonical_domain, before.source_image_policy,
    before.source_content_fetch_policy, before.source_ai_content_policy, before.source_search_index_policy,
    before.source_enabled, before.source_discovery_method,
    before.source_publication_policy, before.source_retired_at,
    proposed.old_canonical_url_hash, proposed.target_canonical_url_hash, aliasesJson,
    proposed.target_canonical_url_hash, proposed.target_canonical_url_hash, aliasesJson, aliasesJson,
    proposed.target_canonical_url_hash, aliasesJson, correctionId, requestedRevision, now, eventKey];
  const statements: D1PreparedStatement[] = [];
  if (proposed.create_source) {
    statements.push(db.prepare(`INSERT INTO media_sources
      (source_key, name, canonical_domain, source_type, enabled, publication_policy,
       review_level, priority, discovery_method, discovery_config_json,
       content_fetch_policy, ai_content_policy, image_policy, search_index_policy,
       created_at, updated_at)
      SELECT ?, ?, ?, 'publisher', 0, 'manual', 'enhanced', 50, 'deferred',
        '{"retain_excerpt":false}', ?, ?, ?, ?, ?, ?
      WHERE NOT EXISTS (SELECT 1 FROM media_sources WHERE source_key = ?)
        AND ${correctionGuardSql}
      `).bind(proposed.target_source_key, proposed.target_source_name, proposed.target_domain,
        proposed.target_content_fetch_policy, proposed.target_ai_content_policy,
        proposed.target_image_policy, proposed.target_search_index_policy, now, now,
        proposed.target_source_key, ...correctionGuardBindings));
  }
  statements.push(db.prepare(`UPDATE media_articles SET source_key = ?, canonical_url = ?,
      canonical_url_hash = ?, original_url = ?,
      publisher = CASE WHEN ? = 1 THEN publisher ELSE ? END,
      publisher_attribution_source = ?,
      publisher_name_manual = ?,
      identity_manual = 1, mutation_key = ?, revision = revision + 1, updated_at = ?
    WHERE ${correctionGuardSql}
      AND EXISTS (SELECT 1 FROM media_sources s WHERE s.source_key = ?
        AND s.retired_at IS NULL AND s.canonical_domain = ? AND s.image_policy = ?
        AND s.content_fetch_policy = ? AND s.ai_content_policy = ?
        AND s.search_index_policy = ? AND s.enabled = ?
        AND s.discovery_method = ? AND s.publication_policy = ?
        AND (s.enabled = 1 OR (s.discovery_method = 'deferred' AND s.publication_policy = 'manual')))`)
    .bind(proposed.target_source_key, proposed.target_canonical_url, proposed.target_canonical_url_hash,
      proposed.target_canonical_url, Number(proposed.preserve_manual_publisher),
      proposed.target_publisher, proposed.target_publication_attribution_source,
      Number(proposed.target_publisher_manual), eventKey, now,
      ...correctionGuardBindings,
      proposed.target_source_key, proposed.target_domain, proposed.target_image_policy,
      proposed.target_content_fetch_policy, proposed.target_ai_content_policy,
      proposed.target_search_index_policy, proposed.target_source_enabled,
      proposed.target_discovery_method, proposed.target_publication_policy));
  statements.push(db.prepare(`INSERT INTO media_article_identity_aliases
      (canonical_url_hash, alias_url, article_id, correction_id, alias_type, verified_at)
    SELECT json_extract(alias.value, '$.hash'), json_extract(alias.value, '$.url'), ?, ?,
      json_extract(alias.value, '$.type'), ?
    FROM json_each(?) alias WHERE changes() = 1`)
    .bind(articleId, correctionId, now, aliasesJson));
  statements.push(db.prepare(`INSERT INTO media_article_events
      (article_id, event_key, event_type, actor_type, from_status, to_status, revision,
       created_at, metadata_json)
    SELECT id, ?, 'edited', 'admin', status, status, revision, ?, ?
    FROM media_articles WHERE id = ? AND revision = ? AND mutation_key = ?
      AND NOT EXISTS (SELECT 1 FROM media_article_events WHERE event_key = ?)
      AND EXISTS (SELECT 1 FROM media_article_identity_aliases WHERE correction_id = ? AND article_id = ?)`)
    .bind(eventKey, now, audit, articleId, requestedRevision + 1, eventKey, eventKey, correctionId, articleId));
  statements.push(db.prepare(`UPDATE media_article_identity_correction_previews
    SET status = 'applied', applied_at = ? WHERE id = ? AND status = 'previewed'
      AND EXISTS (SELECT 1 FROM media_article_events WHERE event_key = ? AND article_id = ?)`)
    .bind(now, correctionId, eventKey, articleId));
  statements.push(reconcileHomepageLatestSixStatement(db));
  await db.batch(statements);
  const event = await db.prepare(`SELECT article_id FROM media_article_events WHERE event_key = ?`)
    .bind(eventKey).first<{ article_id: number }>();
  if (!event || event.article_id !== articleId) {
    const latest = await db.prepare(`SELECT revision, canonical_url FROM media_articles WHERE id = ?`)
      .bind(articleId).first<{ revision: number; canonical_url: string }>();
    if (latest?.canonical_url !== proposed.target_canonical_url || latest.revision !== requestedRevision + 1) {
      throw new HttpError(409, 'identity_correction_conflict');
    }
    throw new HttpError(409, 'identity_correction_audit_conflict');
  }
  await refreshArticleSyndication(db, articleId);
  return articleDetail(db, articleId);
}

async function setArticlePublishedAt(request: Request, db: D1Database, id: number): Promise<Response> {
  const eventKey = `admin:published-at:${requireIdempotencyKey(request)}`;
  const parsed = ArticlePublishedAtBody.safeParse(await readJson(request));
  if (!parsed.success) throw new HttpError(400, 'invalid_article_published_at_body');
  const publishedAt = normaliseManualPublishedAt(parsed.data.published_at);
  const replay = await db.prepare(`SELECT article_id, event_type, to_status, revision, metadata_json
    FROM media_article_events WHERE event_key = ?`).bind(eventKey).first<{
      article_id: number; event_type: string; to_status: string; revision: number;
      metadata_json: string;
    }>();
  if (replay) {
    let metadata: Record<string, unknown>;
    try { metadata = JSON.parse(replay.metadata_json) as Record<string, unknown>; }
    catch { throw new HttpError(409, 'idempotency_key_conflict'); }
    if (replay.article_id !== id || replay.event_type !== 'edited' ||
        metadata.field !== 'published_at' ||
        (typeof metadata.requested_published_at !== 'string' &&
          metadata.requested_published_at !== null) ||
        (typeof metadata.after !== 'string' && metadata.after !== null) ||
        metadata.requested_published_at !== publishedAt) {
      throw new HttpError(409, 'idempotency_key_conflict');
    }
    await refreshArticleSyndication(db, id);
    return json({ article: { id, status: replay.to_status, published_at: metadata.after,
      revision: replay.revision }, replayed: true, changed: true });
  }
  const current = await db.prepare(`SELECT id, status, published_at, revision
    FROM media_articles WHERE id = ?`).bind(id).first<{
      id: number; status: string; published_at: string | null; revision: number;
    }>();
  if (!current) throw new HttpError(404, 'article_not_found');
  if (current.published_at === publishedAt) {
    return json({ article: { id: current.id, status: current.status,
      published_at: current.published_at, revision: current.revision },
      replayed: false, changed: false });
  }
  const now = new Date().toISOString();
  const nextRevision = current.revision + 1;
  const metadata = JSON.stringify({ field: 'published_at', requested_published_at: publishedAt,
    before: current.published_at, after: publishedAt });
  await db.batch([
    db.prepare(`UPDATE media_articles SET published_at = ?, mutation_key = ?, revision = ?, updated_at = ?
      WHERE id = ? AND revision = ? AND published_at IS ?`)
      .bind(publishedAt, eventKey, nextRevision, now, id, current.revision, current.published_at),
    db.prepare(`INSERT INTO media_article_events
      (article_id, event_key, event_type, actor_type, from_status, to_status, revision,
       created_at, metadata_json)
      SELECT id, ?, 'edited', 'admin', status, status, revision, ?, ?
      FROM media_articles WHERE id = ? AND revision = ? AND mutation_key = ?`)
      .bind(eventKey, now, metadata, id, nextRevision, eventKey),
  ]);
  const event = await db.prepare(`SELECT article_id, to_status, revision
    FROM media_article_events WHERE event_key = ?`).bind(eventKey).first<{
      article_id: number; to_status: string; revision: number;
    }>();
  if (!event || event.article_id !== id) throw new HttpError(409, 'article_changed');
  await refreshArticleSyndication(db, id);
  await reconcileHomepageLatestSix(db);
  return json({ article: { id, status: event.to_status, published_at: publishedAt,
    revision: event.revision }, replayed: false, changed: true });
}

/** Why the last image check found no usable image, or null when no reason was recorded. */
function recordedImageFailure(raw: unknown, checkedAt: unknown): { code: string; checked_at: string | null } | null {
  if (typeof raw !== 'string') return null;
  try {
    const diagnostic = classifyImageDiagnostic(JSON.parse(raw) as { code: unknown });
    return diagnostic ? { code: diagnostic.code, checked_at: typeof checkedAt === 'string' ? checkedAt : null } : null;
  } catch { return null; }
}

async function listArticles(db: D1Database, search: URLSearchParams): Promise<Response> {
  const limit = limitFrom(search);
  const parsedSort = ArticleSort.safeParse(search.get('sort') ?? 'published_desc');
  if (!parsedSort.success) throw new HttpError(400, 'invalid_sort');
  const sort = parsedSort.data;
  const sortSpec: Record<z.infer<typeof ArticleSort>, { expression: string; direction: 'ASC' | 'DESC' }> = {
    published_desc: { expression: 'a.feed_sort_at', direction: 'DESC' },
    published_asc: { expression: 'a.feed_sort_at', direction: 'ASC' },
    approved_desc: { expression: "coalesce(a.approved_at, '')", direction: 'DESC' },
    approved_asc: { expression: "coalesce(a.approved_at, '')", direction: 'ASC' },
    discovered_desc: { expression: 'a.discovered_at', direction: 'DESC' },
    updated_desc: { expression: 'a.updated_at', direction: 'DESC' },
  };
  const spec = sortSpec[sort];
  const where: string[] = [];
  const binds: unknown[] = [];
  const statuses = csvValues(search, 'status').map(value => {
    const parsed = ArticleStatus.safeParse(value);
    if (!parsed.success) throw new HttpError(400, 'invalid_status');
    return parsed.data;
  });
  if (statuses.length) { where.push(`a.status IN (${placeholders(statuses)})`); binds.push(...statuses); }
  const sources = csvValues(search, 'source');
  if (sources.length) { where.push(`a.source_key IN (${placeholders(sources)})`); binds.push(...sources); }
  const authors = csvValues(search, 'author', 50);
  if (authors.length) { where.push(`a.author IN (${placeholders(authors)})`); binds.push(...authors); }
  const hasImage = search.get('has_image');
  if (hasImage !== null) {
    if (!['yes', 'no'].includes(hasImage)) throw new HttpError(400, 'invalid_has_image');
    where.push(`${hasImage === 'no' ? 'NOT ' : ''}EXISTS (SELECT 1 FROM media_dashboard_image_eligible_articles ready WHERE ready.article_id=a.id)`);
  }
  const titleStates = csvValues(search, 'title_state');
  if (titleStates.length) {
    const clauses = titleStates.map(state => {
      if (state === 'original') return "(a.display_title IS NULL AND coalesce(a.ai_title_suggestion_state, '') NOT IN ('pending', 'rejected'))";
      if (state === 'publisher') return "a.display_title_origin = 'publisher' AND a.display_title IS NOT NULL AND coalesce(a.ai_title_suggestion_state, '') NOT IN ('pending', 'rejected')";
      if (state === 'human') return "a.display_title_origin = 'human'";
      if (state === 'ai') return "a.display_title_origin = 'ai'";
      if (state === 'pending_ai') return "a.display_title_origin IS NOT 'human' AND a.display_title_origin IS NOT 'ai' AND a.ai_title_suggestion_state = 'pending'";
      if (state === 'rejected_ai') return "a.display_title_origin IS NOT 'human' AND a.display_title_origin IS NOT 'ai' AND a.ai_title_suggestion_state = 'rejected'";
      throw new HttpError(400, 'invalid_title_state');
    });
    where.push(`(${clauses.join(' OR ')})`);
  }
  const query = cleanText(search.get('q'), 200);
  if (query) {
    where.push("(instr(lower(a.title), lower(?)) OR instr(lower(a.display_title), lower(?)) OR instr(lower(a.canonical_url), lower(?)) OR instr(lower(a.author), lower(?)))");
    binds.push(query, query, query, query);
  }
  const grouping = search.get('group_syndicated');
  if (grouping !== null && !['0', '1'].includes(grouping)) {
    throw new HttpError(400, 'invalid_syndication_grouping');
  }
  const grouped = grouping === '1';
  if (grouped && (statuses.length !== 1 || statuses[0] !== 'pending')) {
    throw new HttpError(400, 'syndication_grouping_requires_pending_only');
  }
  const memberGroup = search.get('syndication_group_id');
  if (memberGroup !== null && (!/^[1-9]\d{0,14}$/.test(memberGroup) || grouped)) {
    throw new HttpError(400, 'invalid_syndication_group');
  }
  if (memberGroup !== null) {
    where.push('member.group_id = ?');
    binds.push(Number(memberGroup));
  }
  const filter = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const cursor = decodeCursor(search.get('cursor'));
  const comparison = spec.direction === 'DESC' ? '<' : '>';
  const cursorExpression = grouped ? 'cursor_value' : spec.expression;
  const seek = cursor ? `(${cursorExpression} ${comparison} ? OR
    (${cursorExpression} = ? AND ${grouped ? 'id' : 'a.id'} ${comparison} ?))` : '';
  if (cursor) binds.push(cursor[0], cursor[0], cursor[1]);
  const groupedPage = grouped ? `WITH matched AS MATERIALIZED (
    SELECT a.id, ${spec.expression} AS cursor_value,
      CASE WHEN m.publisher_domain <> '' AND (
        m.publisher_domain <> (SELECT peer.publisher_domain FROM media_syndication_metadata peer
          WHERE peer.group_id = m.group_id AND peer.valid = 1 AND peer.publisher_domain > ''
          ORDER BY peer.publisher_domain LIMIT 1)
        OR m.publisher_domain <> (SELECT peer.publisher_domain FROM media_syndication_metadata peer
          WHERE peer.group_id = m.group_id AND peer.valid = 1 ORDER BY peer.publisher_domain DESC LIMIT 1)
      ) THEN m.group_id END AS group_id
    FROM media_articles a
    LEFT JOIN media_syndication_metadata m ON m.article_id = a.id AND m.valid = 1
    ${filter}
  ), ranked AS (
    SELECT id, cursor_value, group_id,
      row_number() OVER (PARTITION BY group_id, CASE WHEN group_id IS NULL THEN id END
        ORDER BY cursor_value ${spec.direction}, id ${spec.direction}) AS rank,
      count(*) OVER (PARTITION BY group_id, CASE WHEN group_id IS NULL THEN id END) AS matches
    FROM matched
  ), page AS MATERIALIZED (
    SELECT id, group_id, matches FROM ranked WHERE rank = 1 ${seek ? `AND ${seek}` : ''}
    ORDER BY cursor_value ${spec.direction}, id ${spec.direction} LIMIT ?
  )` : '';
  const membership = grouped ? `CASE WHEN page.group_id IS NOT NULL THEN (
    SELECT json_object('id', page.group_id, 'matching', page.matches,
      'total', count(*), 'pending', count(*) FILTER (WHERE m.status = 'pending'),
      'approved', count(*) FILTER (WHERE m.status = 'approved'),
      'rejected', count(*) FILTER (WHERE m.status = 'rejected'),
      'hidden', count(*) FILTER (WHERE m.status = 'hidden'),
      'different_reporting', coalesce(sum(m.different_reporting), 0))
    FROM media_syndication_editorial_members m WHERE m.group_id = page.group_id
  ) END AS syndication_group_json,` : memberGroup !== null
    ? 'member.different_reporting AS syndication_different_reporting,' : '';
  const sql = `${groupedPage} SELECT ${membership} a.id, a.source_key, a.canonical_url, a.title, a.display_title,
      a.display_title_origin, a.ai_title_suggestion, a.ai_title_suggestion_state,
      a.ai_title_model, a.ai_title_prompt_version, a.ai_title_generated_at,
      a.ai_title_decided_at, a.publisher, a.author,
      a.published_at, a.discovered_at, a.approved_at, a.updated_at, a.status,
      a.revision, a.approval_method, a.approval_author_rule_key, a.og_image_url,
      EXISTS (SELECT 1 FROM media_dashboard_image_eligible_articles ready WHERE ready.article_id=a.id) AS dashboard_image_eligible,
      EXISTS(SELECT 1 FROM media_legacy_image_domain_blocked_articles blocked WHERE blocked.article_id=a.id) AS legacy_image_domain_blocked,
      selected.selection_type AS selected_image_type,
      selected.content_sha256 AS selected_image_content_sha256,
      (a.status IN ('pending', 'rejected', 'hidden') AND ${admissionApprovalSql('a.id')}) AS can_approve,
      CASE WHEN d.canonical_url_hash IS NOT NULL THEN json_object(
        'canonical_url_hash', d.canonical_url_hash, 'future_at', d.future_at, 'restriction', d.restriction,
        'published_at', d.published_at, 'next_at', d.next_at, 'last_checked_at', d.last_checked_at,
        'last_result', d.last_result, 'outcome', d.outcome, 'attempts', d.attempts,
        'released_at', d.released_at) END AS admission_hold_json,
      a.image_policy, s.image_policy AS source_image_policy,
      CASE WHEN possible_duplicate.article_id IS NOT NULL
          AND possible_duplicate.resolved_at IS NULL
        THEN 1 ELSE 0 END AS possible_duplicate_active,
      possible_duplicate.candidate_article_id AS possible_duplicate_candidate_article_id,
      possible_duplicate.reason_code AS possible_duplicate_reason_code,
      possible_duplicate.hold_created_at AS possible_duplicate_hold_created_at,
      possible_duplicate.resolved_at AS possible_duplicate_resolved_at,
      possible_duplicate.resolution AS possible_duplicate_resolution,
      li.source_image_url AS local_image_source_url,
      li.content_sha256 AS local_image_content_sha256,
      work.image_diagnostic_json, work.image_diagnostic_checked_at,
      (SELECT count(*) FROM media_bluesky_publications bp
        WHERE bp.article_id = a.id AND bp.status = 'posted')
        AS bluesky_post_count,
      (SELECT count(*) FROM media_bluesky_publications bp WHERE bp.article_id = a.id)
        AS bluesky_publication_count,
      (SELECT status FROM media_bluesky_publications bp WHERE bp.article_id = a.id
        ORDER BY bp.id DESC LIMIT 1) AS bluesky_latest_status,
      (SELECT last_error_code FROM media_bluesky_publications bp WHERE bp.article_id = a.id
        ORDER BY bp.id DESC LIMIT 1) AS bluesky_latest_error_code,
      (SELECT count(*) FROM media_facebook_publications fp
        WHERE fp.article_id = a.id AND fp.status = 'posted') AS facebook_post_count,
      (SELECT count(*) FROM media_facebook_publications fp WHERE fp.article_id = a.id)
        AS facebook_publication_count,
      (SELECT status FROM media_facebook_publications fp WHERE fp.article_id = a.id
        ORDER BY fp.id DESC LIMIT 1) AS facebook_latest_status,
      (SELECT count(*) FROM media_threads_publications tp WHERE tp.article_id = a.id AND tp.status = 'posted') AS threads_post_count,
      (SELECT count(*) FROM media_threads_publications tp WHERE tp.article_id = a.id) AS threads_publication_count,
      (SELECT status FROM media_threads_publications tp WHERE tp.article_id = a.id ORDER BY tp.id DESC LIMIT 1) AS threads_latest_status,
      (SELECT last_error_code FROM media_threads_publications tp WHERE tp.article_id = a.id ORDER BY tp.id DESC LIMIT 1) AS threads_latest_error_code,
      ${spec.expression} AS cursor_value
    FROM ${grouped ? 'page JOIN media_articles a ON a.id = page.id' : 'media_articles a'}
    JOIN media_sources s ON s.source_key = a.source_key
    ${memberGroup !== null ? 'JOIN media_syndication_editorial_members member ON member.article_id = a.id' : ''}
    LEFT JOIN media_article_possible_duplicates possible_duplicate
      ON possible_duplicate.article_id = a.id
    LEFT JOIN media_publisher_admission_deferrals d
      ON d.canonical_url_hash = (SELECT candidate.canonical_url_hash
        FROM media_publisher_admission_deferrals candidate
        WHERE candidate.released_at IS NULL AND (candidate.canonical_url_hash = a.canonical_url_hash OR EXISTS (
          SELECT 1 FROM media_article_identity_aliases alias
          WHERE alias.canonical_url_hash = candidate.canonical_url_hash AND alias.article_id = a.id))
        ORDER BY candidate.last_seen_at DESC LIMIT 1)
    LEFT JOIN media_article_local_images li ON li.article_id = a.id
    LEFT JOIN media_article_metadata_work work ON work.article_id = a.id
    LEFT JOIN media_article_current_image_selections selected ON selected.article_id = a.id
    ${grouped ? '' : [filter, seek ? `${filter ? 'AND' : 'WHERE'} ${seek}` : ''].join(' ')}
    ORDER BY ${spec.expression} ${spec.direction}, a.id ${spec.direction} ${grouped ? '' : 'LIMIT ?'}`;
  const { results } = await db.prepare(sql).bind(...binds, limit + 1).all<Record<string, unknown>>();
  const hasMore = results.length > limit;
  const rows: Array<Record<string, unknown>> = results.slice(0, limit).map(row => {
    const { local_image_source_url: localSourceUrl,
      local_image_content_sha256: localContentSha256, admission_hold_json: admissionHold,
      syndication_group_json: groupJson, image_diagnostic_json: imageDiagnostic,
      image_diagnostic_checked_at: imageCheckedAt, ...publicRow } = row;
    return { ...publicRow,
      image_failure: row.dashboard_image_eligible ? null : recordedImageFailure(imageDiagnostic, imageCheckedAt),
      ...(grouped ? { syndication_group: typeof groupJson === 'string' ? JSON.parse(groupJson) : null } : {}),
      can_approve: Boolean(row.can_approve),
      admission_hold: typeof admissionHold === 'string'
        ? admissionDetails(JSON.parse(admissionHold) as Parameters<typeof admissionDetails>[0]) : null,
      bluesky_latest_status_label: row.bluesky_latest_status === null ? null
        : blueskyPublicationStatusLabel(String(row.bluesky_latest_status), row.bluesky_latest_error_code),
      admin_preview_image_path: row.dashboard_image_eligible ? `/admin/articles/${row.id}/image` : null,
      local_image_exists: !row.selected_image_type && row.image_policy === 'local_copy_permitted' &&
        row.source_image_policy === 'local_copy_permitted' &&
        localSourceUrl === row.og_image_url && typeof localContentSha256 === 'string',
      admin_preview_image_version: row.dashboard_image_eligible ? adminImageVersion(row.revision, row.updated_at) : null };
  });
  await addReviewEvidence(db, rows);
  const last = rows.at(-1);
  return json({ articles: rows, page: { limit, has_more: hasMore,
    next_cursor: hasMore && last ? encodeCursor(String(last.cursor_value ?? ''), Number(last.id)) : null,
    sort } });
}

async function listSelectors(db: D1Database): Promise<Response> {
  const [sources, authors] = await Promise.all([
    db.prepare(`SELECT source_key, name FROM media_sources WHERE retired_at IS NULL
      ORDER BY name, source_key LIMIT 100`).all(),
    db.prepare(`SELECT DISTINCT author FROM media_articles WHERE author IS NOT NULL AND trim(author) != ''
      ORDER BY author COLLATE NOCASE LIMIT 250`).all(),
  ]);
  return json({ publications: sources.results, authors: authors.results.map(row => row.author) });
}

async function listRuns(db: D1Database, search: URLSearchParams): Promise<Response> {
  const limit = limitFrom(search);
  const cursor = decodeRunCursor(search.get('cursor'));
  const where: string[] = [];
  const binds: unknown[] = [];
  if (cursor) {
    where.push('(r.started_at < ? OR (r.started_at = ? AND r.id < ?))');
    binds.push(cursor[0], cursor[0], cursor[1]);
  }
  const { results } = await db.prepare(`SELECT r.*, s.name AS source_name
    FROM media_discovery_runs r LEFT JOIN media_sources s ON s.source_key = r.source_key
    ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
    ORDER BY r.started_at DESC, r.id DESC LIMIT ?`).bind(...binds, limit + 1)
    .all<Record<string, unknown>>();
  const hasMore = results.length > limit;
  const rows = results.slice(0, limit);
  const last = rows.at(-1);
  return json({ runs: rows, page: { limit, has_more: hasMore,
    next_cursor: hasMore && last
      ? encodeRunCursor(String(last.started_at), String(last.id)) : null } });
}

async function listSources(db: D1Database, search: URLSearchParams): Promise<Response> {
  const visibility = search.get('visibility') ?? 'non_blocked';
  if (!['non_blocked', 'blocked', 'all'].includes(visibility)) {
    throw new HttpError(400, 'invalid_source_visibility');
  }
  const limit = Number(search.get('limit') ?? 100);
  const offset = Number(search.get('offset') ?? 0);
  const domainOffset = Number(search.get('domain_offset') ?? 0);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 ||
      !Number.isSafeInteger(offset) || offset < 0 ||
      !Number.isSafeInteger(domainOffset) || domainOffset < 0) {
    throw new HttpError(400, 'invalid_source_pagination');
  }
  const host = normalisedHostnameSql('s.canonical_domain');
  const blocked = domainBlockedSql(host);
  const sourceDomains = publisherDomainsSql('s.source_key', 's.canonical_domain');
  const domainHost = normalisedHostnameSql('publisher_domain.value');
  // A partly blocked source belongs in both views: its permitted alternatives
  // remain discoverable, and its blocked domains remain manageable.
  const visibilitySql = visibility === 'all' ? '1' : `EXISTS (
    SELECT 1 FROM json_each(${sourceDomains}) publisher_domain
    WHERE ${visibility === 'blocked' ? '' : 'NOT '}${domainBlockedSql(domainHost)})`;
  const blockField = (field: string, effectiveHost = host): string => `(SELECT domain_block.${field}
    FROM media_source_domain_blocks domain_block WHERE domain_block.blocked = 1
      AND ${domainBoundarySql(effectiveHost, 'domain_block.domain')}
    ORDER BY length(domain_block.domain) DESC LIMIT 1)`;
  const { results } = await db.prepare(`SELECT s.*,
      ${blocked} AS domain_blocked,
      ${blockField('domain')} AS domain_block_domain,
      ${blockField('reason')} AS domain_block_reason,
      ${blockField('updated_at')} AS domain_block_updated_at,
      (SELECT json_group_array(json_object('domain', ${domainHost},
        'blocked', ${domainBlockedSql(domainHost)},
        'block_domain', ${blockField('domain', domainHost)},
        'reason', ${blockField('reason', domainHost)}))
        FROM json_each(${sourceDomains}) publisher_domain) AS publisher_domains_json,
      (SELECT r.status FROM media_discovery_runs r WHERE r.source_key = s.source_key
        ORDER BY r.started_at DESC, r.id DESC LIMIT 1) AS recent_run_status,
      (SELECT r.started_at FROM media_discovery_runs r WHERE r.source_key = s.source_key
        ORDER BY r.started_at DESC, r.id DESC LIMIT 1) AS recent_run_started_at,
      (SELECT e.after_json FROM media_configuration_events e
        WHERE e.entity_type = 'source' AND e.entity_key = s.source_key
          AND json_extract(e.after_json, '$.operation') = 'image_policy'
        ORDER BY e.id DESC LIMIT 1) AS local_copy_permission_event_json,
      (SELECT e.created_at FROM media_configuration_events e
        WHERE e.entity_type = 'source' AND e.entity_key = s.source_key
          AND json_extract(e.after_json, '$.operation') = 'image_policy'
        ORDER BY e.id DESC LIMIT 1) AS local_copy_permission_recorded_at
    FROM media_sources s WHERE s.retired_at IS NULL AND ${visibilitySql}
    ORDER BY s.name, s.source_key LIMIT ? OFFSET ?`).bind(limit + 1, offset)
    .all<Record<string, unknown>>();
  const domains = await db.prepare(`SELECT b.* FROM media_source_domain_blocks b
    WHERE ${visibility === 'all' ? '1' : visibility === 'blocked' ? 'b.blocked = 1' : 'b.blocked = 0'}
      AND NOT EXISTS (SELECT 1 FROM media_sources s, json_each(${sourceDomains}) publisher_domain
        WHERE s.retired_at IS NULL AND ${domainBoundarySql(domainHost, 'b.domain')})
    ORDER BY b.domain LIMIT ? OFFSET ?`).bind(limit + 1, domainOffset)
    .all<Record<string, unknown>>();
  const rules = await db.prepare(`SELECT ar.* FROM media_author_rules ar
    JOIN media_sources s ON s.source_key = ar.source_key WHERE s.retired_at IS NULL
    ORDER BY ar.source_key, ar.display_name, ar.author_key LIMIT 250`)
    .all<Record<string, unknown>>();
  return json({ visibility,
    sources: results.slice(0, limit).map(row => {
      const { publisher_domains_json, ...source } = row;
      const domains = JSON.parse(String(publisher_domains_json)) as Record<string, unknown>[];
      return presentSource({ ...source, domain_blocked: row.domain_blocked === 1,
        publisher_domains: domains.map(domain => ({ ...domain, blocked: domain.blocked === 1 })) });
    }),
    domain_blocks: domains.results.slice(0, limit).map(row => ({ ...row, blocked: row.blocked === 1 })),
    next_offset: offset + Math.min(results.length, limit),
    next_domain_offset: domainOffset + Math.min(domains.results.length, limit),
    has_more: results.length > limit || domains.results.length > limit,
    author_rules: rules.results.map(rule => ({
    ...rule,
    byline_aliases: JSON.parse(String(rule.byline_aliases_json)),
  })) });
}

async function lookupArticle(request: Request, db: D1Database): Promise<Response> {
  const parsed = LookupBody.safeParse(await readJson(request));
  if (!parsed.success) throw new HttpError(400, 'invalid_lookup_body');
  const identity = await sourceForUrl(db, parsed.data.url);
  const existing = await articleByCanonicalOrAliasHash(db, identity.hash);
  if (existing) return articleDetail(db, existing.id);
  const sourceKey = identity.source?.source_key ?? `manual-${(await canonicalUrlHash(identity.domain)).slice(0, 12)}`;
  const source = identity.source ?? conservativeManualSource(identity.domain, identity.domain, sourceKey);
  const substack = isSubstackPublisherDomain(source);
  if (substack && !verifiedSubstackUrl(identity.canonicalUrl, source)) {
    throw new HttpError(409, 'substack_public_article_url_required');
  }
  for (const target of new Set([identity.canonicalUrl, parsed.data.url])) {
    await requirePublisherDomainAllowed(db, target);
  }
  let metadata: PublisherMetadata | null = null;
  let metadataError: string | null = null;
  const article = { canonical_url: identity.canonicalUrl, original_url: parsed.data.url };
  const existingHold = admissionDetails(await loadAdmission(db, identity.hash));
  if (existingHold) return json({ existing: false, can_add: false, can_add_approved: false,
    admission_hold: existingHold });
  // A fresh manual lookup keeps its bounded publisher admission check. The
  // former full enrichment path also selected and synchronously verified image
  // bytes before returning a form whose title/date/author/image fields are
  // optional. Keep the Substack public-article check; other lookups request no
  // optional author/date/image enrichment and leave those fields to the editor.
  const targets: string[] = [];
  let metadataRetry: HttpError['retry'];
  const metadataStarted = performance.now();
  if (!substack) metadataError = 'optional_image_deferred';
  try {
    metadata = await fetchMetadata(db, null, article, source,
      { title: '', author: null, published_at: null, image_url: null,
        verifyAccess: substack, needAuthor: false, needDate: false, needImage: false },
      url => targets.push(url));
  } catch (error) {
    if (error instanceof HttpError && error.message.startsWith('publisher_domain_blocked:')) throw error;
    metadataError = error instanceof HttpError ? error.message : 'metadata_unavailable';
    metadataRetry = error instanceof HttpError ? error.retry : undefined;
  }
  const metadataElapsed = Math.round(performance.now() - metadataStarted);
  const admissionStarted = performance.now();
  if (metadata) {
    const write = recordAdmission(db, source, { ...article, canonical_url_hash: identity.hash,
      title: metadata.title ?? '', published_at: metadata.published_at, publisher: metadata.publisher ?? undefined,
      publisher_restriction: metadata.publisher_restriction, publisher_resolved_urls: targets, categories: [],
    }, 'manual', 'url_lookup', true, new Date().toISOString());
    if (write) await write.run();
    const hold = admissionDetails(await loadAdmission(db, identity.hash));
    if (hold) return json({ existing: false, can_add: false, can_add_approved: false, admission_hold: hold });
  }
  console.info(JSON.stringify({ event: 'media_manual_lookup_stages', metadata_elapsed_ms: metadataElapsed,
    admission_elapsed_ms: Math.round(performance.now() - admissionStarted),
    metadata_available: Boolean(metadata), partial: Boolean(metadata?.partial_failure),
    substack, resolved_target_count: new Set(targets).size }));
  const substackVerified = !substack || verifiedSubstackPublicArticle(metadata);
  const publicationNameVerified = substack && verifiedSubstackPublicArticle(metadata) &&
    metadata?.publisher_attribution_source === 'public_article_metadata';
  const lookupMetadata = publicMetadata(metadata) as Record<string, unknown> | null;
  if (substack && !publicationNameVerified && lookupMetadata) lookupMetadata.publisher = null;
  if (substack && !substackVerified) {
    metadata = null;
    metadataError = 'substack_public_article_unverified';
  }
  const resolvedSourceName = substack && (!identity.source || hostnamePublisherLabel(source.name) ||
    genericSubstackPublisherName(source.name)) ? '' : source.name;
  return json({ existing: false, ...article,
    source: { source_key: source.source_key,
      name: substack && !publicationNameVerified ? '' : resolvedSourceName,
      configured_name_hint: substack && !publicationNameVerified && resolvedSourceName ? resolvedSourceName : null,
      canonical_domain: source.canonical_domain, is_substack_publication: substack,
      publication_name_required: substack && !publicationNameVerified,
      publication_name_verified: publicationNameVerified,
      known: identity.source !== null, will_create_disabled_definition: identity.source === null },
    metadata: metadata ? lookupMetadata : null, metadata_error: metadataError,
    ...(metadataRetry ? { metadata_retry: metadataRetry } : {}),
    can_add: substackVerified, can_add_approved: substackVerified });
}

async function createManualArticle(request: Request, db: D1Database): Promise<Response> {
  const idempotency = requireIdempotencyKey(request);
  const parsed = ManualArticleBody.safeParse(await readJson(request));
  if (!parsed.success) throw new HttpError(400, 'invalid_manual_article_body');
  const identity = await sourceForUrl(db, parsed.data.url);
  const existing = await articleByCanonicalOrAliasHash(db, identity.hash);
  if (existing) return articleDetail(db, existing.id);
  const sourceKey = identity.source?.source_key ?? `manual-${(await canonicalUrlHash(identity.domain)).slice(0, 12)}`;
  const source = identity.source ?? conservativeManualSource(identity.domain, parsed.data.publisher, sourceKey);
  const substack = isSubstackPublisherDomain(source);
  const publisherName = parsed.data.publisher.trim();
  if (substack && !verifiedSubstackUrl(identity.canonicalUrl, source)) {
    throw new HttpError(409, 'substack_public_article_url_required');
  }
  if (substack && (hostnamePublisherLabel(publisherName) || genericSubstackPublisherName(publisherName))) {
    throw new HttpError(400, 'substack_publication_name_required');
  }
  await requirePublisherDomainAllowed(db, identity.canonicalUrl);
  await requirePublisherDomainAllowed(db, parsed.data.url);
  const submittedImage = parsed.data.preview_image_url;
  const preview = submittedImage && permitsImageMetadata(source.image_policy)
    ? publicImageUrl(submittedImage) : null;
  if (submittedImage && !preview) throw new HttpError(400, 'invalid_preview_image_url');
  const targets = [identity.canonicalUrl, parsed.data.url];
  if (preview) {
    for (const target of imageDomainCheckTargets(preview)) {
      await requirePublisherDomainAllowed(db, target);
      targets.push(target);
    }
  }
  const now = new Date().toISOString();
  const eventKey = `admin:add:${idempotency}`;
  const replay = await db.prepare('SELECT article_id FROM media_article_events WHERE event_key = ?')
    .bind(eventKey).first<{ article_id: number }>();
  if (replay) return articleDetail(db, replay.article_id);
  const existingHold = admissionDetails(await loadAdmission(db, identity.hash));
  if (existingHold) return json({ error: 'publisher_admission_held', admission_hold: existingHold }, 409);

  let metadata: PublisherMetadata | null = null;
  if (substack || parsed.data.publisher_display_title) {
    try {
      metadata = await fetchMetadata(db, null, { canonical_url: identity.canonicalUrl, original_url: parsed.data.url },
        source, { title: parsed.data.title, author: parsed.data.author ?? null,
          published_at: parsed.data.published_at ?? null, image_url: preview,
          verifyAccess: substack },
        url => targets.push(url));
    } catch (error) {
      if (error instanceof HttpError && error.message.startsWith('publisher_domain_blocked:')) throw error;
    }
  }
  const deferral = recordAdmission(db, source, { canonical_url: identity.canonicalUrl,
    canonical_url_hash: identity.hash, original_url: parsed.data.url, title: parsed.data.title,
    published_at: normaliseManualPublishedAt(metadata?.published_at ?? parsed.data.published_at ?? null),
    publisher: parsed.data.publisher, categories: [], publisher_resolved_urls: targets,
    publisher_restriction: metadata?.publisher_restriction,
  }, 'manual', 'url_add', Boolean(metadata), now);
  if (deferral) await deferral.run();
  const held = admissionDetails(await loadAdmission(db, identity.hash));
  if (held) return json({ error: 'publisher_admission_held', admission_hold: held }, 409);
  if (substack && !verifiedSubstackPublicArticle(metadata)) {
    throw new HttpError(409, 'substack_public_article_unverified');
  }
  const publicNameMatches = metadata?.publisher_attribution_source === 'public_article_metadata' &&
    cleanText(metadata.publisher, 200) === cleanText(publisherName, 200);
  if (substack && !publicNameMatches && parsed.data.confirm_publication_name !== true) {
    throw new HttpError(409, 'substack_publication_name_confirmation_required');
  }
  const compact = metadata?.compact_title && metadata.compact_title === parsed.data.publisher_display_title
    ? metadata.compact_title : null;
  const statements: D1PreparedStatement[] = [];
  if (!identity.source) {
    statements.push(db.prepare(`INSERT OR IGNORE INTO media_sources
      (source_key, name, canonical_domain, source_type, enabled, publication_policy,
       review_level, priority, discovery_method, discovery_config_json,
       content_fetch_policy, ai_content_policy, image_policy, search_index_policy,
       created_at, updated_at)
      SELECT ?, ?, ?, 'publisher', 0, 'manual', 'enhanced', 50, 'deferred',
        '{"retain_excerpt":false}', 'article_head_allowed', 'disabled', 'remote_preview',
        'metadata_only', ?, ?
      WHERE ${publisherAdmissionSql([identity.canonicalUrl, parsed.data.url])}`)
      .bind(sourceKey, parsed.data.publisher, identity.domain, now, now));
  }
  const approved = parsed.data.initial_status === 'approved';
  const publisher = cleanText(publisherName, 200);
  const author = normaliseArticleAuthorForStorage(cleanText(parsed.data.author, 500),
    publisher ?? '');
  statements.push(db.prepare(`INSERT INTO media_articles
    (source_key, canonical_url, canonical_url_hash, original_url, title, publisher,
     publisher_attribution_source, author,
     published_at, discovered_at, last_seen_at, status, review_level, approval_method,
     approval_author_rule_key, og_image_url, image_policy, display_title, display_title_origin, approved_at, revision,
     mutation_key, created_at, updated_at, publisher_name_manual, identity_manual)
    SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?
    WHERE ${publisherAdmissionSql(targets)}
      AND EXISTS (SELECT 1 FROM media_sources s WHERE s.source_key = ? AND s.retired_at IS NULL
        AND s.image_policy = ? AND s.canonical_domain = ?)
      AND ${admissionOpenSql('?')}`)
    .bind(sourceKey, identity.canonicalUrl, identity.hash, parsed.data.url,
      cleanText(parsed.data.title, 1000), publisher,
      substack ? publicNameMatches ? 'public_article_metadata' : 'operator_confirmed' : 'unknown', author,
      normaliseManualPublishedAt(parsed.data.published_at ?? null), now, now,
      parsed.data.initial_status, source.review_level, approved ? 'manual' : null,
      preview, source.image_policy, compact, compact ? 'publisher' : null,
      approved ? now : null, eventKey, now, now, Number(substack && !publicNameMatches),
      Number(substack), sourceKey, source.image_policy, source.canonical_domain, identity.hash));
  if (metadataWorkSourceEligible({ ...source, enabled: source.enabled === 1 }, source.image_policy)) {
    statements.push(seedArticleMetadataWork(db, [{ hash: identity.hash, status: 'pending',
      mutationKey: eventKey }], now));
  }
  try { await db.batch(statements); }
  catch (error) {
    const duplicate = await articleByCanonicalOrAliasHash(db, identity.hash);
    if (duplicate) return articleDetail(db, duplicate.id);
    console.error(JSON.stringify({ event: 'manual_article_create_persistence_failed', ...safeD1Failure(error) }));
    throw error;
  }
  const created = await db.prepare('SELECT id FROM media_articles WHERE canonical_url_hash = ?')
    .bind(identity.hash).first<{ id: number }>();
  if (!created) {
    const hold = admissionDetails(await loadAdmission(db, identity.hash));
    if (hold) return json({ error: 'publisher_admission_held', admission_hold: hold }, 409);
    await requirePublisherDomainAllowed(db, identity.canonicalUrl);
    throw new HttpError(500, 'manual_article_create_failed');
  }
  await refreshArticleSyndication(db, created.id);
  await reconcileHomepageLatestSix(db);
  return articleDetail(db, created.id);
}

type MetadataArticle = SourceRow & {
  image_platform_provenance: string | null;
  id: number; canonical_url: string; canonical_url_hash: string; original_url: string;
  title: string; publisher: string; author: string | null; display_title: string | null;
  article_image_policy: SourceRow['image_policy']; og_image_url: string | null;
  publisher_name_manual: number;
  topics_json: string;
  published_at: string | null; status: string; revision: number;
  protected_title: number; protected_author: number; protected_date: number; protected_image: number;
};

async function articleForMetadata(db: D1Database, id: number): Promise<MetadataArticle> {
  const row = await db.prepare(`SELECT a.id, a.canonical_url, a.canonical_url_hash, a.original_url,
      a.title, a.publisher, a.publisher_name_manual, a.author, a.display_title, a.og_image_url, a.image_platform_provenance, a.published_at, a.topics_json,
      a.status, a.revision, a.image_policy AS article_image_policy,
      ${metadataEditProtectedSql('a.id', 'original-title')} AS protected_title,
      ${metadataEditProtectedSql('a.id', 'author')} AS protected_author,
      ${metadataEditProtectedSql('a.id', 'published-at')} AS protected_date,
      ${metadataEditProtectedSql('a.id', 'image')} AS protected_image, s.*
    FROM media_articles a JOIN media_sources s ON s.source_key = a.source_key
    WHERE a.id = ? AND s.retired_at IS NULL`).bind(id).first<MetadataArticle>();
  if (!row) throw new HttpError(404, 'article_not_found');
  await requirePublisherDomainAllowed(db, row.canonical_url);
  await requirePublisherDomainAllowed(db, row.original_url);
  return row;
}

async function metadataImageDiagnostics(db: D1Database): Promise<Response> {
  const since = new Date(Date.now() - 7 * 24 * 60 * 60_000).toISOString();
  const { results } = await db.prepare(`SELECT s.canonical_domain AS source_domain,
      json_extract(w.image_diagnostic_json, '$.code') AS code,
      json_extract(w.image_diagnostic_json, '$.request_host') AS request_host,
      json_extract(w.image_diagnostic_json, '$.rejected_host') AS rejected_host,
      json_extract(w.image_diagnostic_json, '$.extraction_method') AS extraction_method,
      json_extract(w.image_diagnostic_json, '$.upstream_status') AS upstream_status,
      count(*) AS occurrences, max(COALESCE(w.image_diagnostic_checked_at, w.checked_at)) AS last_checked_at
    FROM media_article_metadata_work w JOIN media_articles a ON a.id = w.article_id
    JOIN media_sources s ON s.source_key = a.source_key
    WHERE w.image_diagnostic_json IS NOT NULL
      AND COALESCE(w.image_diagnostic_checked_at, w.checked_at) >= ?
    GROUP BY s.canonical_domain, code, request_host, rejected_host, extraction_method, upstream_status
    ORDER BY occurrences DESC, last_checked_at DESC LIMIT 20`).bind(since)
    .all<Record<string, unknown>>();
  const diagnostics = results.flatMap(row => {
    const sourceDomain = safeDiagnosticHostname(row.source_domain);
    const diagnostic = classifyImageDiagnostic({ code: row.code, requestHost: row.request_host,
      rejectedHost: row.rejected_host, extractionMethod: row.extraction_method,
      upstreamStatus: row.upstream_status });
    if (!sourceDomain || !diagnostic) return [];
    return [{ source_domain: sourceDomain, ...diagnostic,
      occurrences: Number(row.occurrences) || 0,
      last_checked_at: typeof row.last_checked_at === 'string' ? row.last_checked_at : null }];
  });
  return json({ diagnostics, window_days: 7, limit: 20 });
}

function proposal<T>(current: T, proposed: T | null | undefined): { current: T; proposed: T } | null {
  return proposed !== null && proposed !== undefined && current !== proposed ? { current, proposed } : null;
}

async function metadataProposals(db: D1Database, row: MetadataArticle, targets: string[]) {
  let metadata: PublisherMetadata;
  try {
    if (!permitsImageMetadata(row.image_policy, row.article_image_policy)) {
      throw new HttpError(409, 'metadata_image_policy_not_permitted');
    }
    metadata = await fetchMetadata(db, row.id, row, row, undefined, url => targets.push(url));
    const observed = publisherAdmissionEvidence(metadata, true, metadata.checked_at);
    const acquisition = observed.deferred ? await loadArticleAcquisition(db, row.id) : null;
    if (acquisition) {
      const write = recordAdmission(db, row, { ...row, title: metadata.title ?? row.title,
        published_at: observed.date ?? row.published_at, categories: JSON.parse(row.topics_json) as string[],
        publisher_restriction: observed.restriction, publisher_resolved_urls: targets,
      }, acquisition.provider_key, acquisition.route_key, true, metadata.checked_at,
      { provider_key: 'admin_metadata', route_key: 'metadata_reload' });
      if (write) await write.run();
    }
  } catch (error) {
    if (!(error instanceof HttpError) || !/^(?:article_head_[a-z_0-9]+|metadata_(?:rss_[a-z_]+|unavailable|image_policy_not_permitted)|invalid_article_head_url)$/
      .test(error.message)) throw error;
    // Known configured publication attribution can support a text-only repair
    // even when there is no permitted publisher HTML route.
    metadata = { publisher: verifiedPublisherName(row), title: null, compact_title: null,
      author: null, published_at: null, image_url: null, image_error: error.message,
      checked_at: new Date().toISOString(),
      ...(error.retry ? { retry: { delaySeconds: error.retry.delay_seconds,
        notBefore: error.retry.not_before,
        ...(error.retry.publisher_not_before ? { publisherNotBefore: error.retry.publisher_not_before } : {}),
        reason: error.retry.reason } } : {}) };
  }
  const image = row.protected_image ? null : proposal(row.og_image_url, metadata.image_url);
  const currentHeadline = normaliseMetadataText(row.title);
  const verifiedHeadline = metadata.verified_headline;
  const exactHeadline = normalisePublisherHeadline(row.title, metadata.publisher,
    verifiedHeadline ?? metadata.explicit_headline);
  const observedHeadline = metadata.provider_headlines?.find(value => value === currentHeadline ||
    normalisePublisherHeadline(value, metadata.publisher) === currentHeadline);
  const possibleBranding = /(?:\|| [–—-] |: )\s*\S/.test(observedHeadline ?? '');
  const verifiedLabourHomePlaceholder = row.canonical_domain === 'labourhome.co.uk' && currentHeadline === 'Labour Home' &&
    metadata.access_identity_verified && metadata.public_article;
  const verifiedCorrection = !row.protected_title && verifiedHeadline && verifiedHeadline !== currentHeadline &&
    verifiedHeadline !== exactHeadline && (observedHeadline || verifiedLabourHomePlaceholder) &&
    (metadata.verified_headline_publisher || !possibleBranding)
    ? proposal(row.title, verifiedHeadline) : null;
  const changes = {
    image: image ? { ...image, expected_proposed_image_url: image.proposed,
      replacement_required: row.og_image_url !== null } : null,
    publisher_display_title: row.display_title === null ? proposal(null as string | null,
      metadata.compact_title) : null,
    published_at: row.protected_date ? null : metadataPublishedAtProposal(row.published_at, metadata.published_at),
    exact_headline: row.protected_title || exactHeadline === currentHeadline ||
      verifiedHeadline && verifiedHeadline !== exactHeadline ? null : proposal(row.title, exactHeadline),
    verified_headline: verifiedCorrection,
    publication: row.publisher_name_manual !== 1 && (!row.publisher.trim() || hostnamePublisherLabel(row.publisher) ||
      isSubstackPublisherDomain(row) && genericSubstackPublisherName(row.publisher))
      ? proposal(row.publisher, metadata.publisher) : null,
    author: row.protected_author || row.author !== null ? null
      : proposal(null as string | null, metadata.author),
  };
  return { metadata, changes };
}

async function operatorImageIdentityMetadata(db: D1Database, row: MetadataArticle,
  input: z.infer<typeof OperatorImageIdentity>, targets: string[]): Promise<{
    metadata: PublisherMetadata; previewBytes?: Uint8Array; previewContentType?: string;
  }> {
  const raw = input.publisher_image_url;
  if (!permitsImageMetadata(row.image_policy, row.article_image_policy)) {
    throw new HttpError(409, 'metadata_image_policy_not_permitted');
  }
  const remotePreview = row.image_policy === 'remote_preview' && row.article_image_policy === 'remote_preview';
  if (!remotePreview && !localCopyPermissionsMatch({ ...row, source_image_policy: row.image_policy })) {
    throw new HttpError(409, 'local_copy_not_permitted');
  }
  // Explicit confirmation is attached to this article and exact URL only.
  const url = operatorSelectedImageUrl(raw);
  if (!url) throw new HttpError(400, 'invalid_preview_image_url');
  const articleHost = new URL(row.canonical_url).hostname;
  if ([articleHost, `www.${articleHost}`].includes(new URL(url).hostname) &&
      canonicalizeUrl(url, row) === row.canonical_url) {
    throw new HttpError(400, 'publisher_image_is_article_url');
  }
  for (const target of imageDomainCheckTargets(url)) {
    await requirePublisherDomainAllowed(db, target);
    targets.push(target);
  }
  const provenance = operatorSelectedImageProvenance(url, row);
  let previewBytes: Uint8Array | undefined;
  let previewContentType: string | undefined;
  let imageRequestHost = new URL(url).hostname;
  const candidateSource = { ...row, og_image_url: url, image_platform_provenance: provenance };
  const retrieved = await readRemotePreviewImage(url, candidateSource,
    target => requirePublisherDomainAllowed(db, target), true);
  previewBytes = retrieved.bytes;
  previewContentType = retrieved.contentType;
  imageRequestHost = retrieved.hosts.at(-1) ?? imageRequestHost;
  const metadata: PublisherMetadata = { publisher: null, title: null, compact_title: null,
    author: null, published_at: null, image_url: url, image_platform_provenance: provenance,
    image_error: null, checked_at: new Date().toISOString(),
    image_request_host: imageRequestHost, image_extraction_method: 'manual_remote_image' };
  return { metadata, ...(previewBytes ? { previewBytes } : {}), ...(previewContentType ? { previewContentType } : {}) };
}

async function operatorImagePreviewFailure(db: D1Database, row: MetadataArticle,
  error: unknown, rawUrl: string): Promise<Response> {
  let requestHost: string | null = null;
  try { requestHost = new URL(rawUrl).hostname; } catch { /* Use a hostless safe code. */ }
  const remoteError = error instanceof RemotePreviewImageError ? error : null;
  const code = remoteError?.reasonCode ?? (remoteError?.upstreamStatus ? `image_upstream_http_${remoteError.upstreamStatus}`
    : error instanceof Error ? error.message : null);
  const blockedHost = error instanceof Error && error.message.startsWith('publisher_domain_blocked:')
    ? safeDiagnosticHostname(error.message.slice('publisher_domain_blocked:'.length)) : null;
  const rejectedCandidateHost = code === 'invalid_preview_image_url'
    ? safeDiagnosticHostname(requestHost) : null;
  const diagnostic = classifyImageDiagnostic({ code,
    requestHost: remoteError?.requestHost ?? requestHost,
    rejectedHost: remoteError?.rejectedHost ?? blockedHost ?? rejectedCandidateHost,
    extractionMethod: 'manual_remote_image', upstreamStatus: remoteError?.upstreamStatus });
  if (diagnostic) {
    const checkedAt = new Date().toISOString();
    const stored = await db.prepare(`UPDATE media_article_metadata_work SET
      image_diagnostic_json = ?, image_diagnostic_checked_at = ?
      WHERE article_id = ? AND lease_token IS NULL RETURNING article_id`)
      .bind(boundedImageDiagnosticJson(diagnostic), checkedAt, row.id)
      .first<{ article_id: number }>();
    if (!stored) console.info('media_image_diagnostic_not_stored', {
      article_id: row.id, reason: 'metadata_work_missing_or_leased', code: diagnostic.code,
    });
  }
  const status = error instanceof HttpError ? error.status : 502;
  const publicError = diagnostic?.code ?? (error instanceof HttpError &&
    error.message === 'publisher_retry_cooldown' ? error.message : 'manual_image_validation_failed');
  return json({ error: publicError, image_validation: diagnostic,
    ...(error instanceof HttpError && error.retry ? { retry: error.retry } : {}) }, status);
}

// Retained bytes are content-addressed. A reference check followed by deletion
// cannot exclude an in-flight writer, so leave unreachable bytes for safe cleanup.
async function selectedImageAudit(db: D1Database, id: number) {
  return db.prepare(`SELECT selected.selection_type, selected.identity_valid, selected.content_sha256, selected.rights_json,
    selected.provenance_json FROM media_article_image_selections selected WHERE article_id = ?`)
    .bind(id).first<{ selection_type: string; content_sha256: string | null; rights_json: string | null; provenance_json: string }>();
}
async function imageSelectionAudit(db: D1Database, id: number) {
  return await selectedImageAudit(db, id) ?? db.prepare(`SELECT
    CASE WHEN li.object_key IS NOT NULL AND li.source_image_url=a.og_image_url THEN 'legacy_retained'
      WHEN a.og_image_url IS NOT NULL THEN 'publisher_metadata' ELSE 'unselected' END AS selection_type,
    a.og_image_url, a.image_platform_provenance, li.content_sha256, a.image_policy,
    s.image_policy AS source_image_policy
    FROM media_articles a JOIN media_sources s ON s.source_key=a.source_key
    LEFT JOIN media_article_local_images li ON li.article_id=a.id WHERE a.id=?`).bind(id).first();
}

function alreadySelectedPublisherUrl(row: MetadataArticle, selection: Record<string, unknown> | null): boolean {
  return Boolean(row.protected_image) && (!selection || !['publisher_upload','independent_upload',
    'protected_clear','legacy_retained'].includes(String(selection.selection_type)));
}

function hasReplacementSelection(selection: Record<string, unknown> | null): boolean {
  return Boolean(selection && ['publisher_upload','independent_upload','protected_clear','legacy_retained']
    .includes(String(selection.selection_type)));
}

async function applyManualPublisherImageSelection(db: D1Database, id: number, row: MetadataArticle,
  body: z.infer<typeof MetadataApplyBody>, metadata: PublisherMetadata, eventKey: string,
  requestJson: string, targets: string[],
  replay: () => Promise<{ syndicationChanged: boolean } | null>): Promise<Response> {
  const previous = await selectedImageAudit(db, id);
  const beforeSelection = previous ?? await imageSelectionAudit(db, id);
  if (hasReplacementSelection(beforeSelection) && !body.replace_existing_image) {
    throw new HttpError(409, 'image_replacement_confirmation_required');
  }
  if (!metadataImageChange(row.og_image_url, body.expected_proposed_image_url,
      metadata.image_url, body.replace_existing_image, alreadySelectedPublisherUrl(row, beforeSelection), true)) {
    return json({ changed: false, reason: 'publisher_image_already_selected' });
  }
  const now = new Date().toISOString();
  const after = { title: row.title, publisher: row.publisher, author: row.author,
    image: metadata.image_url, published_at: row.published_at, display_title: row.display_title };
  const audit = JSON.stringify({ field: 'publisher_image', request: requestJson,
    image_provenance: { acquisition: 'operator_confirmed_publisher_url',
      selected_host: safeDiagnosticHostname(new URL(metadata.image_url!).hostname),
      confirmed_article_image_and_rights: true, validation: 'retrieved_and_validated' },
    before: { title: row.title, publisher: row.publisher, author: row.author,
      image: row.og_image_url, published_at: row.published_at, display_title: row.display_title },
    after, before_selection: beforeSelection, after_selection: { mode: 'manual_publisher_url',
      provenance: metadata.image_platform_provenance } });
  const results = await db.batch([
    db.prepare(`UPDATE media_articles SET og_image_url = ?, image_platform_provenance = ?,
      preview_metadata_checked_at = ?, revision = revision + 1, mutation_key = ?, updated_at = ?
      WHERE id = ? AND revision = ? AND source_key = ? AND image_policy = ?
        AND og_image_url IS ? AND EXISTS (SELECT 1 FROM media_sources s
          WHERE s.source_key = media_articles.source_key AND s.retired_at IS NULL
            AND s.image_policy = ? AND s.name = ? AND s.canonical_domain = ?
            AND s.updated_at = ?)
        AND NOT EXISTS (SELECT 1 FROM media_article_events WHERE event_key = ?)
        AND ${admissionOpenSql('media_articles.canonical_url_hash')} AND ${publisherAdmissionSql(targets)}`)
      .bind(metadata.image_url, metadata.image_platform_provenance ?? null, now, eventKey, now,
        id, row.revision, row.source_key, row.article_image_policy, row.og_image_url,
        row.image_policy, row.name, row.canonical_domain, row.updated_at, eventKey),
    db.prepare(`DELETE FROM media_article_image_selections WHERE article_id = ?
      AND EXISTS (SELECT 1 FROM media_articles WHERE id = ? AND mutation_key = ? AND revision = ?) `)
      .bind(id, id, eventKey, row.revision + 1),
    db.prepare(`DELETE FROM media_article_local_images WHERE article_id = ?
      AND EXISTS (SELECT 1 FROM media_articles WHERE id = ? AND mutation_key = ? AND revision = ?)`)
      .bind(id, id, eventKey, row.revision + 1),
    db.prepare(`INSERT INTO media_article_events (article_id, event_key, event_type, actor_type,
      from_status, to_status, revision, created_at, metadata_json)
      SELECT id, ?, 'edited', 'admin', status, status, revision, ?, ? FROM media_articles
      WHERE id = ? AND mutation_key = ? AND revision = ?
        AND NOT EXISTS (SELECT 1 FROM media_article_events WHERE event_key = ?)`)
      .bind(eventKey, now, audit, id, eventKey, row.revision + 1, eventKey),
    db.prepare(`UPDATE media_article_metadata_work SET image_diagnostic_json = NULL,
      image_diagnostic_checked_at = NULL
      WHERE article_id = ? AND EXISTS (SELECT 1 FROM media_articles
        WHERE id = ? AND mutation_key = ? AND revision = ?)`)
      .bind(id, id, eventKey, row.revision + 1),
    reconcileHomepageLatestSixStatement(db),
  ]);
  if (!results[0]?.meta.changes) {
    if (await replay()) return articleDetail(db, id);
    throw new HttpError(409, 'metadata_article_changed');
  }
  return articleDetail(db, id);
}

async function applyManualPublisherImageState(db: D1Database, id: number, row: MetadataArticle,
  body: z.infer<typeof MetadataApplyBody>, eventKey: string, requestJson: string,
  replay: () => Promise<{ syndicationChanged: boolean } | null>): Promise<Response> {
  const restore = body.restore_automatic_selection;
  const policyAllowsRestore = (row.image_policy === 'remote_preview' && row.article_image_policy === 'remote_preview') ||
    (row.image_policy === 'local_copy_permitted' && row.article_image_policy === 'local_copy_permitted');
  if (row.source_key === 'the-guardian' && !row.protected_image) {
    throw new HttpError(409, 'manual_remote_image_not_permitted');
  }
  if (restore && !row.protected_image) {
    return json({ changed: false, reason: 'automatic_selection_already_restored' });
  }
  const currentImageSelection = await db.prepare(`SELECT selection_type
    FROM media_article_image_selections WHERE article_id = ?`).bind(id)
    .first<{ selection_type: string }>();
  if (!restore && !row.og_image_url && row.protected_image &&
      currentImageSelection?.selection_type !== 'publisher_upload' &&
      currentImageSelection?.selection_type !== 'independent_upload') {
    return json({ changed: false, reason: 'publisher_image_already_clear' });
  }
  const now = new Date().toISOString();
  const previous = await imageSelectionAudit(db, id);
  const afterImage = null;
  const acquisition = restore ? 'automatic_selection_restored' : 'protected_clear';
  const audit = JSON.stringify({ field: 'publisher_image', request: requestJson,
    image_provenance: { acquisition, confirmed_article_image_and_rights: !restore },
    before: { title: row.title, publisher: row.publisher, author: row.author,
      image: row.og_image_url, published_at: row.published_at, display_title: row.display_title },
    after: { title: row.title, publisher: row.publisher, author: row.author,
      image: afterImage, published_at: row.published_at, display_title: row.display_title },
    before_selection: previous, after_selection: { mode: acquisition } });
  const workGuard = restore ? `AND NOT EXISTS (SELECT 1 FROM media_article_metadata_work w
    WHERE w.article_id = media_articles.id AND (w.lease_token IS NOT NULL OR w.reconcile_pending = 1))` : '';
  const statements = [
    db.prepare(`UPDATE media_articles SET og_image_url = NULL, image_platform_provenance = NULL,
      preview_metadata_checked_at = NULL, revision = revision + 1, mutation_key = ?, updated_at = ?
      WHERE id = ? AND revision = ? AND source_key = ? AND image_policy = ?
        AND og_image_url IS ? AND ${admissionOpenSql('media_articles.canonical_url_hash')}
        AND EXISTS (SELECT 1 FROM media_sources s WHERE s.source_key = media_articles.source_key
          AND s.retired_at IS NULL AND s.image_policy = ? AND s.name = ?
          AND s.canonical_domain = ? AND s.updated_at = ?)
        AND NOT EXISTS (SELECT 1 FROM media_article_events WHERE event_key = ?)
        AND ${publisherAdmissionSql([row.canonical_url, row.original_url])} ${workGuard}`)
      .bind(eventKey, now, id, row.revision, row.source_key, row.article_image_policy, row.og_image_url,
        row.image_policy, row.name, row.canonical_domain, row.updated_at, eventKey),
    db.prepare(`INSERT INTO media_article_events (article_id, event_key, event_type, actor_type,
      from_status, to_status, revision, created_at, metadata_json)
      SELECT id, ?, 'edited', 'admin', status, status, revision, ?, ? FROM media_articles
      WHERE id = ? AND mutation_key = ? AND revision = ?
        AND NOT EXISTS (SELECT 1 FROM media_article_events WHERE event_key = ?)`)
      .bind(eventKey, now, audit, id, eventKey, row.revision + 1, eventKey),
  ];
  if (restore) {
    statements.push(db.prepare(`DELETE FROM media_article_image_selections WHERE article_id = ?
      AND EXISTS (SELECT 1 FROM media_articles WHERE id = ? AND mutation_key = ? AND revision = ?)`)
      .bind(id, id, eventKey, row.revision + 1));
    statements.push(db.prepare(`DELETE FROM media_article_local_images WHERE article_id = ?
      AND EXISTS (SELECT 1 FROM media_articles WHERE id = ? AND mutation_key = ? AND revision = ?)`)
      .bind(id, id, eventKey, row.revision + 1));
  } else {
    statements.push(db.prepare(`INSERT INTO media_article_image_selections
      (article_id, selection_type, object_key, source_image_url, content_sha256, content_type,
       byte_size, rights_json, provenance_json, selected_at, updated_at)
      SELECT id, 'protected_clear', NULL, NULL, NULL, NULL, NULL, NULL, ?, ?, ?
      FROM media_articles WHERE id = ? AND mutation_key = ? AND revision = ?
      ON CONFLICT(article_id) DO UPDATE SET selection_type = excluded.selection_type,
        object_key = NULL, source_image_url = NULL, content_sha256 = NULL, content_type = NULL,
        byte_size = NULL, rights_json = NULL, provenance_json = excluded.provenance_json,
        selected_at = excluded.selected_at, updated_at = excluded.updated_at`)
      .bind(JSON.stringify({ acquisition: 'protected_clear', article: row.canonical_url,
        confirmed_article_image_and_rights: true }), now, now, id, eventKey, row.revision + 1));
  }
  if (restore && policyAllowsRestore && row.source_key !== 'the-guardian') {
    statements.push(db.prepare(`INSERT INTO media_article_metadata_work
      (article_id, status, attempts, next_at, normalise_new_title, repair_scope, image_diagnostic_json,
        image_diagnostic_checked_at)
      SELECT id, 'pending', 0, ?, 0, 'image', NULL, NULL FROM media_articles
      WHERE id = ? AND mutation_key = ? AND revision = ?
      ON CONFLICT(article_id) DO UPDATE SET status = 'pending', attempts = 0, next_at = excluded.next_at,
        normalise_new_title = 0, repair_scope = 'image', checked_at = NULL,
        image_diagnostic_json = NULL, image_diagnostic_checked_at = NULL
      WHERE media_article_metadata_work.lease_token IS NULL
        AND media_article_metadata_work.reconcile_pending = 0`)
      .bind(now, id, eventKey, row.revision + 1));
  } else {
    statements.push(db.prepare(`UPDATE media_article_metadata_work SET image_diagnostic_json = NULL,
      image_diagnostic_checked_at = NULL
      WHERE article_id = ? AND EXISTS (SELECT 1 FROM media_articles
        WHERE id = ? AND mutation_key = ? AND revision = ?)`)
      .bind(id, id, eventKey, row.revision + 1));
  }
  statements.push(reconcileHomepageLatestSixStatement(db));
  const results = await db.batch(statements);
  if (!results[0]?.meta.changes) {
    if (await replay()) return articleDetail(db, id);
    const existingWork = restore ? await db.prepare(`SELECT lease_token, reconcile_pending
      FROM media_article_metadata_work WHERE article_id = ?`).bind(id)
      .first<{ lease_token: string | null; reconcile_pending: number }>() : null;
    if (existingWork?.lease_token || existingWork?.reconcile_pending) {
      throw new HttpError(409, 'metadata_work_in_progress');
    }
    throw new HttpError(409, 'metadata_article_changed');
  }
  return articleDetail(db, id);
}

function publicMetadata(metadata: PublisherMetadata | null) {
  if (!metadata) return null;
  const { image_platform_provenance: _provenance, ...fields } = metadata;
  return fields;
}

async function previewMetadata(request: Request, db: D1Database, id: number): Promise<Response> {
  const input = MetadataPreviewBody.safeParse(request.body ? await readJson(request) : {});
  if (!input.success) throw new HttpError(400, 'invalid_metadata_preview_body');
  const row = await articleForMetadata(db, id);
  if (input.data.operator_image_identity && input.data.expected_revision === undefined) throw new HttpError(400, 'metadata_revision_required');
  if (input.data.operator_image_identity && input.data.expected_revision !== row.revision) {
    throw new HttpError(409, 'article_revision_changed');
  }
  const hold = await articleAdmission(db, id);
  if (hold && (row.status === 'pending' || input.data.operator_image_identity)) return json({ article: { id, status: row.status, revision: row.revision },
    admission_hold: hold, changes: {}, has_useful_change: false });
  let candidate: Awaited<ReturnType<typeof operatorImageIdentityMetadata>> | null = null;
  if (input.data.operator_image_identity) {
    try { candidate = await operatorImageIdentityMetadata(db, row, input.data.operator_image_identity, []); }
    catch (error) { return operatorImagePreviewFailure(db, row, error, input.data.operator_image_identity.publisher_image_url); }
    const current = await db.prepare(`SELECT a.revision, s.updated_at AS source_updated_at, s.retired_at
      FROM media_articles a JOIN media_sources s ON s.source_key=a.source_key WHERE a.id=?`)
      .bind(id).first<{ revision: number; source_updated_at: string; retired_at: string | null }>();
    if (current?.revision !== row.revision || current.source_updated_at !== row.updated_at || current.retired_at) {
      throw new HttpError(409, 'article_revision_changed');
    }
    if (await articleAdmission(db, id)) throw new HttpError(409, 'publisher_admission_held');
    if (input.data.render_image) {
      if (!candidate.previewBytes || !candidate.previewContentType) {
        return json({ error: 'manual_remote_image_preview_not_available' }, 409);
      }
      const headers = new Headers({ 'Content-Type': candidate.previewContentType,
        'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; sandbox", 'Content-Disposition': 'inline',
        'X-Media-Article-Revision': String(row.revision),
        'X-Media-Image-Validation': 'retrieved_and_validated' });
      const host = safeDiagnosticHostname(candidate.metadata.image_request_host);
      if (host) headers.set('X-Media-Image-Validated-Host', host);
      return new Response(candidate.previewBytes, { status: 200, headers });
    }
  }
  const resolved = candidate
    ? { metadata: candidate.metadata, changes: {} }
    : await metadataProposals(db, row, []);
  const { metadata } = resolved;
  const selectionBefore = input.data.operator_image_identity ? await imageSelectionAudit(db, id) : null;
  const replacementMode = hasReplacementSelection(selectionBefore);
  const sameUrl = row.og_image_url !== null && metadata.image_url === row.og_image_url;
  const sameUrlChange = Boolean(input.data.operator_image_identity && sameUrl &&
    !alreadySelectedPublisherUrl(row, selectionBefore));
  const image = input.data.operator_image_identity
    ? sameUrlChange ? { current: row.og_image_url, proposed: metadata.image_url! }
      : proposal(row.og_image_url, metadata.image_url)
    : null;
  const changes = image ? { image: { ...image, expected_proposed_image_url: image.proposed,
    replacement_required: replacementMode || row.og_image_url !== null && row.og_image_url !== image.proposed,
    confirm_protection: sameUrlChange && !replacementMode,
    selection_mode_change: replacementMode,
    current_selection_mode: selectionBefore?.selection_type ?? 'unselected',
    retained_copy_required_after_save: row.article_image_policy === 'local_copy_permitted' } } : resolved.changes;
  const observedHold = admissionDetails(await loadAdmission(db, row.canonical_url_hash));
  const hasUsefulChange = Object.values(changes).some(Boolean);
  return json({ article: { id, title: row.title, publisher: row.publisher,
    status: row.status, revision: row.revision, og_image_url: row.og_image_url }, metadata: publicMetadata(metadata), changes,
    admission_hold: observedHold,
    publisher_image_protected: Boolean(row.protected_image),
    has_useful_change: hasUsefulChange,
    reason: hasUsefulChange || metadata.image_error || metadata.partial_failure || metadata.identity_diagnostic ||
      metadata.published_at_error ? null : 'metadata_complete_or_unchanged' });
}

async function applyMetadata(request: Request, env: MediaAdminEnv, id: number): Promise<Response> {
  const db = env.MEDIA_DB;
  const requestKey = requireIdempotencyKey(request);
  const parsed = MetadataApplyBody.safeParse(await readJson(request));
  if (!parsed.success) throw new HttpError(400, 'invalid_metadata_apply_body');
  const body = parsed.data;
  const imageAction = Boolean(body.operator_image_identity || body.confirm_image_clear || body.restore_automatic_selection);
  const eventKey = `${imageAction ? 'admin:image' : 'admin:metadata'}:${requestKey}`;
  const legacyMetadataEventKey = `admin:metadata:${requestKey}`;
  const operator = body.operator_image_identity;
  const input = JSON.stringify(body);
  const compatibleBodies: Array<Record<string, unknown>> = [];
  const addedDefaultFields = ['confirm_image_clear', 'restore_automatic_selection'];
  for (let omitted = 0; omitted < 1 << addedDefaultFields.length; omitted++) {
    const omittedFields = new Set(addedDefaultFields.filter((_field, index) => omitted & (1 << index)));
    compatibleBodies.push(Object.fromEntries(Object.entries(body)
      .filter(([field]) => !omittedFields.has(field))));
  }
  const compatibleRequests = new Set(compatibleBodies.map(value => JSON.stringify(value)));
  if (operator) {
    for (const compatibleBody of compatibleBodies) {
      compatibleRequests.add(JSON.stringify({ ...compatibleBody, operator_image_identity: {
        confirm_article_image_and_rights: operator.confirm_article_image_and_rights,
        publisher_image_url: operator.publisher_image_url,
      } }));
    }
  }
  const replay = async () => {
    let event = await db.prepare('SELECT article_id, metadata_json FROM media_article_events WHERE event_key = ?')
      .bind(eventKey).first<{ article_id: number; metadata_json: string }>();
    if (!event && imageAction) {
      const legacy = await db.prepare('SELECT article_id, metadata_json FROM media_article_events WHERE event_key = ?')
        .bind(legacyMetadataEventKey).first<{ article_id: number; metadata_json: string }>();
      if (legacy && JSON.parse(legacy.metadata_json)?.field === 'publisher_image') event = legacy;
    }
    if (!event) return null;
    const audit = JSON.parse(event.metadata_json);
    if ((imageAction && audit.field !== 'publisher_image') || (!imageAction && audit.field === 'publisher_image') ||
        event.article_id !== id || !compatibleRequests.has(audit.request)) {
      throw new HttpError(409, 'idempotency_key_reused');
    }
    return { syndicationChanged: audit.before.title !== audit.after.title ||
      audit.before.published_at !== audit.after.published_at };
  };
  const row = await articleForMetadata(db, id);
  const complete = async (syndicationChanged: boolean) => {
    if (syndicationChanged && !await indexSyndicationHashes(db, [row.canonical_url_hash])) {
      throw new HttpError(503, 'metadata_syndication_refresh_pending');
    }
    return articleDetail(db, id);
  };
  const replayed = await replay();
  if (replayed) return complete(replayed.syndicationChanged);
  if ((imageAction && body.expected_revision === undefined) ||
      (body.expected_revision !== undefined && body.expected_revision !== row.revision)) {
    throw new HttpError(409, 'article_revision_changed');
  }
  if (row.og_image_url !== body.expected_current_image_url) {
    throw new HttpError(409, 'metadata_current_image_changed');
  }
  if (body.publication && row.publisher_name_manual === 1) {
    throw new HttpError(409, 'publication_name_manually_protected');
  }

  const activeHold = await articleAdmission(db, id);
  if (activeHold && (row.status === 'pending' || body.operator_image_identity ||
      body.confirm_image_clear || body.restore_automatic_selection)) {
    return json({ error: 'publisher_admission_held', admission_hold: activeHold }, 409);
  }
  if (body.confirm_image_clear || body.restore_automatic_selection) {
    return applyManualPublisherImageState(db, id, row, body, eventKey, input, replay);
  }
  if (!operator && row.protected_image && body.expected_proposed_image_url !== null) {
    throw new HttpError(409, 'publisher_image_manually_protected');
  }
  const targets = [row.canonical_url, row.original_url];
  let operatorResult: Awaited<ReturnType<typeof operatorImageIdentityMetadata>> | null = null;
  if (body.operator_image_identity) {
    try { operatorResult = await operatorImageIdentityMetadata(db, row, body.operator_image_identity, targets); }
    catch (error) { return operatorImagePreviewFailure(db, row, error, body.operator_image_identity.publisher_image_url); }
  }
  if (operatorResult && ((row.image_policy === 'remote_preview' && row.article_image_policy === 'remote_preview') ||
      (row.image_policy === 'local_copy_permitted' && row.article_image_policy === 'local_copy_permitted'))) {
    return applyManualPublisherImageSelection(db, id, row, body, operatorResult.metadata, eventKey, input,
      targets, replay);
  }
  const { metadata, changes } = operatorResult ? {
    metadata: operatorResult.metadata,
    changes: { verified_headline: null, exact_headline: null, publication: null, author: null, published_at: null },
  } : await metadataProposals(db, row, targets);
  const observedHold = admissionDetails(await loadAdmission(db, row.canonical_url_hash));
  if (observedHold && row.status === 'pending') return json({ error: 'publisher_admission_held', admission_hold: observedHold }, 409);
  const selected = <T>(expected?: { current: T; proposed: T },
    actual?: { current: T; proposed: T } | null): T | undefined => {
    if (!expected) return undefined;
    if (!actual || expected.current !== actual.current || expected.proposed !== actual.proposed) {
      throw new HttpError(409, 'metadata_proposal_changed');
    }
    return actual.proposed;
  };
  const title = selected(body.verified_headline, changes.verified_headline) ??
    selected(body.exact_headline, changes.exact_headline) ?? row.title;
  const publisher = selected(body.publication, changes.publication) ?? row.publisher;
  const author = selected<string | null>(body.author, changes.author) ?? row.author;
  const changeImage = metadataImageChange(row.og_image_url, body.expected_proposed_image_url,
    metadata.image_url, body.replace_existing_image);
  const changeDate = metadataPublishedAtChange(row.published_at, body.expected_current_published_at,
    body.expected_proposed_published_at, changes.published_at?.proposed ?? null,
    body.apply_publisher_published_at);
  const display = body.apply_publisher_display_title && row.display_title === null
    ? metadata.compact_title : null;
  if (body.expected_publisher_display_title && display !== body.expected_publisher_display_title) {
    throw new HttpError(409, 'metadata_proposal_changed');
  }
  if (title === row.title && publisher === row.publisher && author === row.author &&
      !changeImage && !changeDate && !display) {
    return json({ changed: false, reason: 'no_useful_change' });
  }
  const after = { title, publisher, author,
    image: changeImage ? metadata.image_url : row.og_image_url,
    published_at: changeDate ? metadata.published_at : row.published_at,
    display_title: display ?? row.display_title };
  const now = new Date().toISOString();
  const audit = JSON.stringify({ field: 'publisher_metadata', request: input,
    ...(body.operator_image_identity ? { image_provenance: { acquisition: 'operator_confirmed_publisher_url',
      publisher_image_url: metadata.image_url, confirmed_article_image_and_rights: true } } : {}),
    ...(body.verified_headline ? { verified_publisher: metadata.verified_headline_publisher } : {}),
    before: { title: row.title, publisher: row.publisher, author: row.author,
      image: row.og_image_url, published_at: row.published_at, display_title: row.display_title },
    after });
  const [changed] = await db.batch([
    db.prepare(`UPDATE media_articles SET title = ?, publisher = ?,
      publisher_name_manual = CASE WHEN ? THEN 1 ELSE publisher_name_manual END,
      publisher_attribution_source = CASE WHEN ? THEN 'operator_confirmed' ELSE publisher_attribution_source END,
      author = ?, og_image_url = ?,
      image_platform_provenance = ?,
      preview_metadata_checked_at = CASE WHEN ? THEN ? ELSE preview_metadata_checked_at END,
      display_title = ?, display_title_origin = CASE WHEN ? IS NOT NULL THEN 'publisher' ELSE display_title_origin END,
      published_at = ?, revision = revision + 1, mutation_key = ?, updated_at = ?
      WHERE id = ? AND revision = ? AND source_key = ? AND image_policy = ?
        AND title IS ? AND publisher IS ? AND author IS ? AND og_image_url IS ?
        AND display_title IS ? AND published_at IS ? AND publisher_name_manual = ?
        AND EXISTS (SELECT 1 FROM media_sources s WHERE s.source_key = media_articles.source_key
          AND s.retired_at IS NULL AND s.image_policy = ? AND s.name = ? AND s.canonical_domain = ?
          AND s.updated_at = ?)
        AND NOT EXISTS (SELECT 1 FROM media_article_events WHERE event_key = ?)
        AND ${body.operator_image_identity ? admissionOpenSql('media_articles.canonical_url_hash')
          : `(status != 'pending' OR ${admissionOpenSql('media_articles.canonical_url_hash')})`}
        AND ${publisherAdmissionSql(targets)}`)
      .bind(title, publisher, Number(Boolean(body.publication)), Number(Boolean(body.publication)), author, after.image,
        changeImage ? metadata.image_platform_provenance ?? null : row.image_platform_provenance,
        Number(changeImage && !body.operator_image_identity), metadata.checked_at,
        after.display_title, display, after.published_at, eventKey, now, id, row.revision,
        row.source_key, row.article_image_policy, row.title, row.publisher, row.author,
        row.og_image_url, row.display_title, row.published_at, row.publisher_name_manual,
        row.image_policy, row.name, row.canonical_domain, row.updated_at, eventKey),
    db.prepare(`INSERT INTO media_article_events (article_id, event_key, event_type, actor_type,
      from_status, to_status, revision, created_at, metadata_json)
      SELECT id, ?, 'edited', 'admin', status, status, revision, ?, ? FROM media_articles
      WHERE id = ? AND mutation_key = ? AND revision = ?
        AND NOT EXISTS (SELECT 1 FROM media_article_events WHERE event_key = ?)`)
      .bind(eventKey, now, audit, id, eventKey, row.revision + 1, eventKey),
    reconcileHomepageLatestSixStatement(db),
  ]);
  if (!changed?.meta.changes) {
    const raced = await replay();
    if (!raced) throw new HttpError(409, 'metadata_article_changed');
    return complete(raced.syndicationChanged);
  }
  return complete(title !== row.title || changeDate);
}

function requiredArticleRevision(request: Request): number {
  const raw = request.headers.get('If-Match')?.trim() ?? '';
  const unquoted = raw.startsWith('"') && raw.endsWith('"') ? raw.slice(1, -1) : raw;
  if (!/^\d+$/.test(unquoted)) throw new HttpError(428, 'article_revision_required');
  const revision = Number(unquoted);
  if (!Number.isSafeInteger(revision)) throw new HttpError(400, 'invalid_article_revision');
  return revision;
}

async function setArticleImagePolicy(request: Request, db: D1Database,
  id: number): Promise<Response> {
  const eventKey = `admin:image-policy:${requireIdempotencyKey(request)}`;
  const requestedRevision = requiredArticleRevision(request);
  const parsed = ArticleImagePolicyBody.safeParse(await readJson(request));
  if (!parsed.success) throw new HttpError(400, 'invalid_article_image_policy_body');
  const permissionBasis = validateArticleImagePolicyEvidence(parsed.data.image_policy,
    parsed.data.permission_basis, parsed.data.confirm_local_copy_permitted);
  const sourcePermissionConfirmed = parsed.data.image_policy === 'local_copy_permitted' &&
    parsed.data.confirm_local_copy_permitted === true;
  const replay = await db.prepare(`SELECT article_id, event_type, revision, metadata_json
    FROM media_article_events WHERE event_key = ?`).bind(eventKey).first<{
      article_id: number; event_type: string; revision: number; metadata_json: string;
    }>();
  if (replay) {
    let metadata: Record<string, unknown>;
    try { metadata = JSON.parse(replay.metadata_json) as Record<string, unknown>; }
    catch { throw new HttpError(409, 'idempotency_key_conflict'); }
    if (replay.article_id !== id || replay.event_type !== 'edited' ||
        metadata.operation !== 'image_policy' ||
        metadata.requested_revision !== requestedRevision ||
        metadata.new_image_policy !== parsed.data.image_policy ||
        (metadata.permission_basis ?? null) !== permissionBasis ||
        Boolean(metadata.source_permission_confirmed) !== sourcePermissionConfirmed) {
      throw new HttpError(409, 'idempotency_key_conflict');
    }
    return articleDetail(db, id);
  }
  const current = await db.prepare(`SELECT a.id, a.status, a.image_policy, a.revision,
      s.image_policy AS source_image_policy
    FROM media_articles a JOIN media_sources s ON s.source_key = a.source_key
    WHERE a.id = ?`).bind(id).first<{
      id: number; status: string; image_policy: z.infer<typeof ImagePolicy>;
      revision: number; source_image_policy: z.infer<typeof ImagePolicy>;
    }>();
  if (!current) throw new HttpError(404, 'article_not_found');
  if (current.revision !== requestedRevision) {
    throw new HttpError(409, 'article_revision_changed');
  }
  if (parsed.data.image_policy === 'local_copy_permitted' &&
      current.source_image_policy !== 'local_copy_permitted') {
    throw new HttpError(409, 'source_local_copy_not_permitted');
  }
  const changed = current.image_policy !== parsed.data.image_policy;
  if (!changed && current.image_policy !== 'local_copy_permitted') return articleDetail(db, id);
  const now = new Date().toISOString();
  const nextRevision = changed ? current.revision + 1 : current.revision;
  const metadata = JSON.stringify({ operation: 'image_policy',
    requested_revision: requestedRevision, previous_image_policy: current.image_policy,
    new_image_policy: parsed.data.image_policy, permission_basis: permissionBasis,
    source_permission_confirmed: sourcePermissionConfirmed, evidence_only: !changed });
  if (changed) {
    await db.batch([
      db.prepare(`UPDATE media_articles SET image_policy = ?, mutation_key = ?,
          revision = ?, updated_at = ?
        WHERE id = ? AND revision = ? AND image_policy = ?
          AND (? != 'local_copy_permitted' OR EXISTS (
            SELECT 1 FROM media_sources s WHERE s.source_key = media_articles.source_key
              AND s.image_policy = 'local_copy_permitted'))`)
        .bind(parsed.data.image_policy, eventKey, nextRevision, now, id, current.revision,
          current.image_policy, parsed.data.image_policy),
      db.prepare(`INSERT INTO media_article_events
        (article_id, event_key, event_type, actor_type, from_status, to_status, revision,
         created_at, metadata_json)
        SELECT id, ?, 'edited', 'admin', status, status, revision, ?, ?
        FROM media_articles WHERE id = ? AND revision = ? AND mutation_key = ?`)
        .bind(eventKey, now, metadata, id, nextRevision, eventKey),
    ]);
  } else {
    await db.prepare(`INSERT INTO media_article_events
      (article_id, event_key, event_type, actor_type, from_status, to_status, revision,
       created_at, metadata_json)
      SELECT a.id, ?, 'edited', 'admin', a.status, a.status, a.revision, ?, ?
      FROM media_articles a JOIN media_sources s ON s.source_key = a.source_key
      WHERE a.id = ? AND a.revision = ? AND a.image_policy = 'local_copy_permitted'
        AND s.image_policy = 'local_copy_permitted'`)
      .bind(eventKey, now, metadata, id, current.revision).run();
  }
  const event = await db.prepare(`SELECT article_id FROM media_article_events
    WHERE event_key = ?`).bind(eventKey).first<{ article_id: number }>();
  if (!event || event.article_id !== id) throw new HttpError(409, 'article_revision_changed');
  if (changed) await reconcileHomepageLatestSix(db);
  return articleDetail(db, id);
}

function localImageFailure(error: unknown): never {
  const code = error instanceof Error ? error.message : '';
  if (code === 'local_image_stale_write') throw new HttpError(409, code);
  if (code === 'local_copy_not_permitted') throw new HttpError(409, code);
  if (code === 'image_too_large') throw new HttpError(413, code);
  if (['invalid_image_content_type', 'image_signature_mismatch', 'image_empty'].includes(code)) {
    throw new HttpError(415, code);
  }
  throw error;
}

async function uploadLocalImage(request: Request, env: MediaAdminEnv, id: number): Promise<Response> {
  const requestKey = requireIdempotencyKey(request);
  const revision = requiredArticleRevision(request);
  let bytes: Uint8Array;
  try { bytes = await readBoundedImageResponse(request); }
  catch (error) { return localImageFailure(error); }
  let image;
  try { image = await validateLocalImageBytes(bytes, request.headers.get('Content-Type')); }
  catch (error) { return localImageFailure(error); }
  const existingOperation = await env.MEDIA_DB.prepare(`SELECT article_id, operation,
      article_revision, content_sha256 FROM media_article_local_image_operations
    WHERE request_key = ?`).bind(requestKey).first<{
      article_id: number; operation: string; article_revision: number; content_sha256: string | null;
    }>();
  if (existingOperation) {
    if (existingOperation.article_id !== id || existingOperation.operation !== 'upload' ||
        existingOperation.article_revision !== revision ||
        existingOperation.content_sha256 !== image.contentSha256) {
      throw new HttpError(409, 'idempotency_key_conflict');
    }
    return articleDetail(env.MEDIA_DB, id);
  }
  throw new HttpError(409, 'use_article_image_editor');
}

async function removeLocalImage(request: Request, env: MediaAdminEnv, id: number): Promise<Response> {
  const requestKey = requireIdempotencyKey(request);
  const revision = requiredArticleRevision(request);
  const existingOperation = await env.MEDIA_DB.prepare(`SELECT article_id, operation,
      article_revision FROM media_article_local_image_operations WHERE request_key = ?`)
    .bind(requestKey).first<{ article_id: number; operation: string; article_revision: number }>();
  if (existingOperation) {
    if (existingOperation.article_id !== id || existingOperation.operation !== 'remove' ||
        existingOperation.article_revision !== revision) {
      throw new HttpError(409, 'idempotency_key_conflict');
    }
    return articleDetail(env.MEDIA_DB, id);
  }
  throw new HttpError(409, 'use_article_image_editor');
}

async function uploadArticleImageSelection(request: Request, env: MediaAdminEnv,
  id: number): Promise<Response> {
  const db = env.MEDIA_DB;
  const requestKey = requireIdempotencyKey(request);
  const revision = requiredArticleRevision(request);
  const rawSelection = request.headers.get('X-Media-Image-Selection') ?? '';
  if (!rawSelection || rawSelection.length > 4096) throw new HttpError(400, 'invalid_image_selection_metadata');
  let decoded: unknown;
  try { decoded = JSON.parse(rawSelection); }
  catch { throw new HttpError(400, 'invalid_image_selection_metadata'); }
  const parsed = ImageSelectionUpload.safeParse(decoded);
  if (!parsed.success) throw new HttpError(400, parsed.error.issues.some(issue => issue.message === 'independent_image_credit_decision_required')
    ? 'independent_image_credit_decision_required' : 'invalid_image_selection_metadata');
  let bytes: Uint8Array;
  try { bytes = await readBoundedImageResponse(request); }
  catch (error) { return localImageFailure(error); }
  let image;
  try { image = await validateLocalImageBytes(bytes, request.headers.get('Content-Type')); }
  catch (error) { return localImageFailure(error); }

  const requestBody = { ...parsed.data, content_sha256: image.contentSha256 };
  const requestJson = JSON.stringify(requestBody);
  const eventKey = `admin:image-selection:${requestKey}`;
  const replay = await db.prepare(`SELECT article_id, metadata_json FROM media_article_events
    WHERE event_key = ?`).bind(eventKey).first<{ article_id: number; metadata_json: string }>();
  if (replay) {
    let audit: Record<string, unknown>;
    try { audit = JSON.parse(replay.metadata_json) as Record<string, unknown>; }
    catch { throw new HttpError(409, 'idempotency_key_conflict'); }
    if (replay.article_id !== id || audit.field !== 'article_image_selection' ||
        audit.request !== requestJson || audit.expected_revision !== revision) {
      throw new HttpError(409, 'idempotency_key_conflict');
    }
    return articleDetail(db, id);
  }

  const article = await db.prepare(`SELECT a.revision, a.canonical_url, a.original_url,
      a.source_key, a.image_policy AS article_image_policy,
      a.og_image_url, a.image_platform_provenance, s.name AS source_name, s.canonical_domain,
      s.image_policy AS source_image_policy, s.updated_at AS source_updated_at,
      s.retired_at
    FROM media_articles a JOIN media_sources s ON s.source_key = a.source_key
    WHERE a.id = ?`).bind(id).first<{
      revision: number; canonical_url: string; original_url: string; source_key: string;
      article_image_policy: string; og_image_url: string | null; image_platform_provenance: string | null; source_name: string;
      canonical_domain: string; source_image_policy: string; source_updated_at: string;
      retired_at: string | null;
    }>();
  if (!article || article.retired_at) throw new HttpError(404, 'article_not_found');
  if (article.revision !== revision) throw new HttpError(409, 'article_revision_changed');
  if (article.source_key === 'the-guardian') throw new HttpError(409, 'manual_image_not_permitted');
  const hold = await articleAdmission(db, id);
  if (hold) throw new HttpError(409, 'publisher_admission_held');
  await requirePublisherDomainAllowed(db, article.canonical_url);
  await requirePublisherDomainAllowed(db, article.original_url);

  const selection = parsed.data;
  let sourceImageUrl: string | null = null;
  let rightsJson: string | null = null;
  let provenanceJson: string;
  if (selection.selection_type === 'publisher_upload') {
    if (article.article_image_policy !== 'local_copy_permitted' ||
        article.source_image_policy !== 'local_copy_permitted') {
      throw new HttpError(409, 'local_copy_not_permitted');
    }
    if (selection.source_image_url) {
      sourceImageUrl = operatorSelectedImageUrl(selection.source_image_url);
      if (!sourceImageUrl) throw new HttpError(400, 'invalid_local_copy_publisher_image_url');
      const imageHost = new URL(sourceImageUrl).hostname;
      const articleHost = new URL(article.canonical_url).hostname;
      if ([articleHost, `www.${articleHost}`].includes(imageHost) &&
          canonicalizeUrl(sourceImageUrl, article.canonical_domain) === article.canonical_url) {
        throw new HttpError(400, 'publisher_image_is_article_url');
      }
      for (const target of imageDomainCheckTargets(sourceImageUrl)) {
        await requirePublisherDomainAllowed(db, target);
      }
    }
    provenanceJson = JSON.stringify({ acquisition: 'publisher_upload', article: article.canonical_url,
      publisher: article.canonical_domain, source_key: article.source_key, article_host: new URL(article.canonical_url).hostname,
      source_image_host: sourceImageUrl ? new URL(sourceImageUrl).hostname : null,
      source_image_hosts: sourceImageUrl ? imageDomainCheckTargets(sourceImageUrl).map(target => new URL(target).hostname) : [],
      source_image_url: sourceImageUrl,
      origin_reference: selection.origin_reference || null, modified: selection.modified,
      confirmed_article_image_and_rights: true });
  } else {
    if (article.article_image_policy === 'blocked' || article.source_image_policy === 'blocked') {
      throw new HttpError(409, 'image_policy_blocked');
    }
    rightsJson = JSON.stringify({ basis: selection.rights_basis, origin_type: selection.origin_type,
      origin_reference: selection.origin_reference || null,
      credit_required: selection.credit_required, credit: selection.credit || null,
      modified: Boolean(selection.modified),
      permitted_uses: { dashboard: true, public_website: selection.public_website_use === true,
        social: false, email: false } });
    if (rightsJson.length > 2048) throw new HttpError(400, 'independent_image_rights_metadata_too_large');
    provenanceJson = JSON.stringify({ acquisition: 'independent_upload', article: article.canonical_url,
      publisher: article.canonical_domain, source_key: article.source_key, article_host: new URL(article.canonical_url).hostname,
      confirmed_independent_image_rights: true });
  }

  const objectKey = localImageObjectKey(id, image);
  const previous = await imageSelectionAudit(db, id);
  if (!await env.MEDIA_IMAGES.head(objectKey)) {
    await env.MEDIA_IMAGES.put(objectKey, image.bytes, {
      httpMetadata: { contentType: image.contentType },
      customMetadata: { content_sha256: image.contentSha256 },
    });
  }
  const now = new Date().toISOString();
  const imagePolicyGuard = selection.selection_type === 'publisher_upload'
    ? `media_articles.image_policy = 'local_copy_permitted' AND s.image_policy = 'local_copy_permitted'`
    : `media_articles.image_policy != 'blocked' AND s.image_policy != 'blocked'`;
  let results: D1Result[];
  try {
    results = await db.batch([
      db.prepare(`UPDATE media_articles SET revision = revision + 1, mutation_key = ?, updated_at = ?
        WHERE id = ? AND revision = ? AND ${admissionOpenSql('media_articles.canonical_url_hash')}
          AND EXISTS (SELECT 1 FROM media_sources s WHERE s.source_key = media_articles.source_key
            AND s.retired_at IS NULL AND s.name = ? AND s.canonical_domain = ?
            AND s.updated_at = ? AND ${imagePolicyGuard})
          AND ${publisherAdmissionSql([article.canonical_url, article.original_url, ...(sourceImageUrl ? imageDomainCheckTargets(sourceImageUrl) : [])])}
          AND NOT EXISTS (SELECT 1 FROM media_article_events WHERE event_key = ?)`)
        .bind(eventKey, now, id, revision, article.source_name, article.canonical_domain,
          article.source_updated_at, eventKey),
      db.prepare(`INSERT INTO media_article_image_selections
        (article_id, selection_type, object_key, source_image_url, content_sha256,
         content_type, byte_size, rights_json, provenance_json, selected_at, updated_at)
        SELECT id, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? FROM media_articles
        WHERE id = ? AND mutation_key = ? AND revision = ?
        ON CONFLICT(article_id) DO UPDATE SET selection_type = excluded.selection_type, identity_valid=1,
          object_key = excluded.object_key, source_image_url = excluded.source_image_url,
          content_sha256 = excluded.content_sha256, content_type = excluded.content_type,
          byte_size = excluded.byte_size, rights_json = excluded.rights_json,
          provenance_json = excluded.provenance_json, selected_at = excluded.selected_at,
          updated_at = excluded.updated_at`)
        .bind(selection.selection_type, objectKey, sourceImageUrl, image.contentSha256,
          image.contentType, image.bytes.byteLength, rightsJson, provenanceJson, now, now,
          id, eventKey, revision + 1),
      db.prepare(`INSERT INTO media_article_events
        (article_id, event_key, event_type, actor_type, from_status, to_status, revision,
         created_at, metadata_json)
        SELECT id, ?, 'edited', 'admin', status, status, revision, ?, ? FROM media_articles
        WHERE id = ? AND mutation_key = ? AND revision = ?
          AND NOT EXISTS (SELECT 1 FROM media_article_events WHERE event_key = ?)`)
        .bind(eventKey, now, JSON.stringify({ field: 'article_image_selection', request: requestJson,
          expected_revision: revision, before_selection: previous, after_selection: { mode: selection.selection_type,
            content_sha256: image.contentSha256, rights: rightsJson, provenance: provenanceJson } }), id, eventKey, revision + 1, eventKey),
      reconcileHomepageLatestSixStatement(db),
    ]);
  } catch (error) {
    throw error;
  }
  if (!results[0]?.meta.changes) {
    const raced = await db.prepare(`SELECT article_id, metadata_json FROM media_article_events
      WHERE event_key = ?`).bind(eventKey).first<{ article_id: number; metadata_json: string }>();
    if (raced) {
      let audit: Record<string, unknown>;
      try { audit = JSON.parse(raced.metadata_json) as Record<string, unknown>; }
      catch { throw new HttpError(409, 'idempotency_key_conflict'); }
      if (raced.article_id === id && audit.field === 'article_image_selection' &&
          audit.request === requestJson && audit.expected_revision === revision) return articleDetail(db, id);
      throw new HttpError(409, 'idempotency_key_conflict');
    }
    throw new HttpError(409, 'article_revision_changed');
  }
  return articleDetail(db, id);
}

function adminImageVersion(revision: unknown, updatedAt: unknown): string {
  return `selection-v2-${revision}-${updatedAt}`;
}

async function adminImage(request: Request, env: MediaAdminEnv, id: number, context?: ExecutionContext): Promise<Response> {
  const row = await env.MEDIA_DB.prepare(`SELECT a.source_key, a.canonical_url, a.og_image_url, a.image_platform_provenance,
      a.revision, a.updated_at, s.updated_at AS source_updated_at,
      a.image_policy AS article_image_policy, s.image_policy AS source_image_policy,
      s.canonical_domain, s.retired_at, ${admissionOpenSql('a.canonical_url_hash')} AS admission_open,
      EXISTS(SELECT 1 FROM media_dashboard_image_eligible_articles ready WHERE ready.article_id=a.id) AS dashboard_image_eligible,
      li.object_key, li.source_image_url, li.content_type, li.byte_size,
      selected.selection_type AS selected_image_type, selected.object_key AS selected_image_object_key,
      selected.content_type AS selected_image_content_type, selected.byte_size AS selected_image_byte_size,
      selected.rights_json AS selected_image_rights_json
      FROM media_articles a JOIN media_sources s
      ON s.source_key = a.source_key LEFT JOIN media_article_local_images li
      ON li.article_id = a.id LEFT JOIN media_article_current_image_selections selected
      ON selected.article_id = a.id WHERE a.id = ?`).bind(id).first<{
        source_key: string; canonical_url: string; og_image_url: string | null; article_image_policy: string; image_platform_provenance: string | null;
        revision: number; updated_at: string; source_updated_at: string;
        source_image_policy: string; canonical_domain: string; object_key: string | null;
        source_image_url: string | null; content_type: string | null; byte_size: number | null;
        retired_at: string | null; admission_open: number; dashboard_image_eligible: number;
        selected_image_type: 'publisher_upload' | 'independent_upload' | 'protected_clear' | 'identity_invalidated' | 'domain_blocked' | null;
        selected_image_object_key: string | null; selected_image_content_type: string | null;
        selected_image_byte_size: number | null; selected_image_rights_json: string | null;
      }>();
  if (!row) throw new HttpError(404, 'image_not_found');
  if (row.retired_at || !row.admission_open || !row.dashboard_image_eligible) throw new HttpError(404, 'image_not_found');
  const requestedVersion = new URL(request.url).searchParams.get('v');
  const version = adminImageVersion(row.revision, row.updated_at);
  if (requestedVersion !== null && requestedVersion !== version) throw new HttpError(409, 'stale_image_version');
  if (row.selected_image_type) {
    if (row.selected_image_type === 'protected_clear' || row.selected_image_type === 'identity_invalidated' || !row.selected_image_object_key ||
        !row.selected_image_content_type || row.retired_at || !row.admission_open ||
        (row.selected_image_type === 'publisher_upload' &&
          (row.article_image_policy !== 'local_copy_permitted' ||
            row.source_image_policy !== 'local_copy_permitted')) ||
        (row.selected_image_type === 'independent_upload' &&
          (row.article_image_policy === 'blocked' || row.source_image_policy === 'blocked'))) {
      throw new HttpError(404, 'image_not_found');
    }
    if (!row.dashboard_image_eligible) throw new HttpError(404, 'image_not_found');
    const object = await env.MEDIA_IMAGES.get(row.selected_image_object_key);
    if (!object) throw new HttpError(404, 'image_not_found');
    return new Response(object.body, { headers: {
      'Content-Type': row.selected_image_content_type,
      'Content-Length': String(row.selected_image_byte_size ?? object.size),
      'Cache-Control': 'no-store',
      'Content-Security-Policy': "default-src 'none'", 'X-Content-Type-Options': 'nosniff',
    } });
  }
  if (row.article_image_policy === 'local_copy_permitted' &&
      row.source_image_policy === 'local_copy_permitted') {
    if (!row.object_key || row.source_image_url !== row.og_image_url || !row.content_type) {
      throw new HttpError(404, 'image_not_found');
    }
    const object = await env.MEDIA_IMAGES.get(row.object_key);
    if (!object) throw new HttpError(404, 'image_not_found');
    return new Response(object.body, { headers: {
      'Content-Type': row.content_type,
      'Content-Length': String(row.byte_size ?? object.size),
      'Cache-Control': 'no-store',
      'Content-Security-Policy': "default-src 'none'", 'X-Content-Type-Options': 'nosniff',
    } });
  }
  if (row.article_image_policy !== 'remote_preview' ||
      row.source_image_policy !== 'remote_preview') throw new HttpError(404, 'image_not_found');
  const imageUrl = storedRemotePreviewUrl(row);
  if (!imageUrl) {
    const placeholderPath = sourcePresentationPlaceholderPath(row);
    if (!placeholderPath) throw new HttpError(404, 'image_not_found');
    const assetRequest = new Request(new URL(placeholderPath, 'https://media-assets.invalid'));
    const assetResponse = await env.ASSETS.fetch(assetRequest);
    if (!assetResponse.ok) throw new HttpError(404, 'image_not_found');
    const headers = new Headers(assetResponse.headers);
    headers.set('Cache-Control', 'no-store');
    headers.set('Content-Security-Policy', "default-src 'none'");
    headers.set('X-Content-Type-Options', 'nosniff');
    return new Response(assetResponse.body, { status: 200, headers });
  }
  // Only Media may reuse remote bytes, after current D1 eligibility and the
  // stored source/asset validation have been evaluated. Cache checked origin
  // hosts as well, so a later block of a redirect or embedded origin revokes it.
  for (const target of imageDomainCheckTargets(imageUrl)) await requirePublisherDomainAllowed(env.MEDIA_DB, target);
  const cacheUrl = new URL(request.url);
  cacheUrl.search = '';
  cacheUrl.searchParams.set('authority', await sha256(JSON.stringify([version, row.source_updated_at,
    row.source_key, row.canonical_url, imageUrl, row.image_platform_provenance])));
  const cacheKey = new Request(cacheUrl, { method: 'GET' });
  let cached: Response | undefined;
  try { cached = await caches.default.match(cacheKey); } catch { /* Cache is optional. */ }
  const cachedHosts = cached?.headers.get('X-Media-Image-Origins')?.split(',');
  if (cached && cachedHosts?.[0] === new URL(imageUrl).hostname) {
    if ((await blockedPublisherHosts(env.MEDIA_DB, cachedHosts)).size) throw new HttpError(404, 'image_not_found');
    const headers = new Headers(cached.headers);
    headers.delete('X-Media-Image-Origins');
    headers.set('Cache-Control', 'no-store');
    return new Response(cached.body, { status: cached.status, headers });
  }
  const { bytes, contentType, hosts } = await readRemotePreviewImage(imageUrl, row,
    url => requirePublisherDomainAllowed(env.MEDIA_DB, url),
    isOperatorSelectedImage(row));
  const headers = new Headers({ 'Content-Type': contentType, 'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'none'", 'X-Content-Type-Options': 'nosniff' });
  const response = new Response(bytes, { headers });
  const cacheHeaders = new Headers(headers);
  cacheHeaders.set('Cache-Control', 'public, max-age=86400');
  cacheHeaders.set('X-Media-Image-Origins', hosts.join(','));
  try {
    const put = caches.default.put(cacheKey, new Response(response.clone().body, { headers: cacheHeaders })).catch(() => undefined);
    if (context) context.waitUntil(put); else await put;
  } catch { /* Cache is optional. */ }
  return response;
}

function sourceCanEnable(source: SourceRow,
  mutation: z.infer<typeof SourceMutation>): boolean {
  try {
    const config = JSON.parse(source.discovery_config_json) as Record<string, unknown>;
    const parsed = SourceSchema.safeParse({
      source_key: source.source_key, name: source.name,
      canonical_domain: source.canonical_domain, source_type: source.source_type,
      enabled: true, publication_policy: mutation.publication_policy ?? source.publication_policy,
      review_level: source.review_level, priority: source.priority,
      discovery_method: source.discovery_method, discovery_config: config,
      content_fetch_policy: source.content_fetch_policy,
      ai_content_policy: source.ai_content_policy,
      image_policy: mutation.image_policy ?? source.image_policy,
      search_index_policy: source.search_index_policy,
    });
    if (!parsed.success) return false;
    if (parsed.data.discovery_method === 'rss') {
      return parsed.data.source_key === 'air-quality-news'
        ? parsed.data.discovery_config.url === 'https://airqualitynews.com/feed/'
        : parsed.data.source_key === 'the-guardian'
          ? (parsed.data.discovery_config.routes?.length ?? 0) > 0
          : configuredPublisherRssRouteKeys(parsed.data).length > 0;
    }
    if (parsed.data.discovery_method === 'sitemap') {
      if (parsed.data.source_key === 'communities-against-woodsmoke') {
        return configuredCawsIndex(parsed.data);
      }
      if (parsed.data.source_key === 'dsawsp') return configuredDsawspIndex(parsed.data);
      if (parsed.data.source_key === 'ncas') {
        return configuredNcasRouteKeys(parsed.data).length > 0;
      }
      if (parsed.data.source_key === GLOBAL_ACTION_PLAN_SOURCE_KEY) {
        return configuredGlobalActionPlanIndex(parsed.data);
      }
      return configuredNewsIndexRoute(parsed.data) !== null;
    }
    return false;
  } catch { return false; }
}

async function mutateSource(request: Request, db: D1Database, sourceKey: string): Promise<Response> {
  const eventKey = `admin:source:${requireIdempotencyKey(request)}`;
  const parsed = SourceMutation.safeParse(await readJson(request));
  if (!parsed.success) throw new HttpError(400, 'invalid_source_mutation');
  const permissionBasis = parsed.data.image_policy === undefined ? null
    : validateImagePolicyEvidence(parsed.data.image_policy, parsed.data.permission_basis,
      parsed.data.confirm_local_copy_permitted);
  const existing = await db.prepare(`SELECT * FROM media_sources
    WHERE source_key = ? AND retired_at IS NULL`)
    .bind(sourceKey).first<SourceRow>();
  if (!existing) throw new HttpError(404, 'source_not_found');
  if (parsed.data.enabled === true && !Boolean(existing.enabled) &&
      !sourceCanEnable(existing, parsed.data)) {
    throw new HttpError(409, 'unsupported_source_adapter');
  }
  const replay = await db.prepare(`SELECT entity_key, after_json
    FROM media_configuration_events WHERE event_key = ?`).bind(eventKey)
    .first<{ entity_key: string; after_json: string }>();
  if (replay) {
    let recorded: Record<string, unknown>;
    try { recorded = JSON.parse(replay.after_json) as Record<string, unknown>; }
    catch { throw new HttpError(409, 'idempotency_key_conflict'); }
    if (replay.entity_key !== sourceKey ||
        (parsed.data.publication_policy !== undefined &&
          recorded.publication_policy !== parsed.data.publication_policy) ||
        (parsed.data.enabled !== undefined && recorded.enabled !== parsed.data.enabled) ||
        (parsed.data.image_policy !== undefined &&
          (recorded.operation !== 'image_policy' ||
           recorded.new_image_policy !== parsed.data.image_policy ||
           (recorded.permission_basis ?? null) !== permissionBasis))) {
      throw new HttpError(409, 'idempotency_key_conflict');
    }
  } else {
    const nextPublicationPolicy = parsed.data.publication_policy ?? existing.publication_policy;
    const nextEnabled = parsed.data.enabled === undefined ? existing.enabled : Number(parsed.data.enabled);
    const nextImagePolicy = parsed.data.image_policy ?? existing.image_policy;
    const imagePolicyChanged = nextImagePolicy !== existing.image_policy;
    const before: Record<string, unknown> = {
      publication_policy: existing.publication_policy,
      enabled: Boolean(existing.enabled),
      image_policy: existing.image_policy,
    };
    const after: Record<string, unknown> = {
      publication_policy: nextPublicationPolicy,
      enabled: Boolean(nextEnabled),
      image_policy: nextImagePolicy,
    };
    if (parsed.data.image_policy !== undefined) {
      Object.assign(after, { operation: 'image_policy',
        previous_image_policy: existing.image_policy,
        new_image_policy: nextImagePolicy, permission_basis: permissionBasis });
    }
    const now = new Date().toISOString();
    await db.batch([
      db.prepare(`UPDATE media_sources SET publication_policy = ?, enabled = ?,
          image_policy = ?, updated_at = ?
        WHERE source_key = ? AND retired_at IS NULL`)
        .bind(nextPublicationPolicy, nextEnabled, nextImagePolicy, now, sourceKey),
      db.prepare(`INSERT INTO media_configuration_events
        (event_key, entity_type, entity_key, action, actor_type, before_json, after_json, created_at)
        VALUES (?, 'source', ?, 'updated', 'admin', ?, ?, ?)`)
        .bind(eventKey, sourceKey, JSON.stringify(before), JSON.stringify(after), now),
    ]);
    if (imagePolicyChanged) await reconcileHomepageLatestSix(db);
  }
  const source = await db.prepare(`SELECT s.*,
      (SELECT e.after_json FROM media_configuration_events e
        WHERE e.entity_type = 'source' AND e.entity_key = s.source_key
          AND json_extract(e.after_json, '$.operation') = 'image_policy'
        ORDER BY e.id DESC LIMIT 1) AS local_copy_permission_event_json,
      (SELECT e.created_at FROM media_configuration_events e
        WHERE e.entity_type = 'source' AND e.entity_key = s.source_key
          AND json_extract(e.after_json, '$.operation') = 'image_policy'
        ORDER BY e.id DESC LIMIT 1) AS local_copy_permission_recorded_at
    FROM media_sources s WHERE s.source_key = ? AND s.retired_at IS NULL`)
    .bind(sourceKey).first();
  return json({ source: source ? presentSource(source) : source, replayed: Boolean(replay) });
}

async function addSource(request: Request, db: D1Database): Promise<Response> {
  const eventKey = `admin:source:${requireIdempotencyKey(request)}`;
  const parsed = AddSourceBody.safeParse(await readJson(request));
  if (!parsed.success) throw new HttpError(400, 'invalid_source_definition');
  const host = safeHostname(`https://${parsed.data.canonical_domain}/`);
  if (host !== parsed.data.canonical_domain.replace(/^www\./, '')) throw new HttpError(400, 'invalid_canonical_domain');
  const now = new Date().toISOString();
  const replay = await db.prepare('SELECT entity_key FROM media_configuration_events WHERE event_key = ?')
    .bind(eventKey).first<{ entity_key: string }>();
  if (!replay) {
    await db.batch([
      db.prepare(`INSERT INTO media_sources
        (source_key, name, canonical_domain, source_type, enabled, publication_policy,
         review_level, priority, discovery_method, discovery_config_json,
        content_fetch_policy, ai_content_policy, image_policy, search_index_policy,
        created_at, updated_at)
        VALUES (?, ?, ?, ?, 0, 'manual', 'standard', 50, 'deferred',
          '{"retain_excerpt":false}', 'discovery_metadata_only', 'disabled',
          CASE WHEN ? = 'publisher' THEN 'remote_preview' ELSE 'blocked' END,
          'metadata_only', ?, ?)`)
        .bind(parsed.data.source_key, cleanText(parsed.data.name, 200), host,
          parsed.data.source_type, parsed.data.source_type, now, now),
      db.prepare(`INSERT INTO media_configuration_events
        (event_key, entity_type, entity_key, action, actor_type, before_json, after_json, created_at)
        VALUES (?, 'source', ?, 'created', 'admin', NULL, ?, ?)`)
        .bind(eventKey, parsed.data.source_key, JSON.stringify({ ...parsed.data,
          canonical_domain: host, enabled: false, publication_policy: 'manual',
          review_level: 'standard', discovery_method: 'deferred',
          content_fetch_policy: 'discovery_metadata_only', ai_content_policy: 'disabled',
          image_policy: parsed.data.source_type === 'publisher' ? 'remote_preview' : 'blocked',
          search_index_policy: 'metadata_only' }), now),
    ]);
  }
  const source = await db.prepare('SELECT * FROM media_sources WHERE source_key = ?')
    .bind(replay?.entity_key ?? parsed.data.source_key).first();
  return json({ source: source ? presentSource(source) : source,
    replayed: Boolean(replay) }, replay ? 200 : 201);
}

async function mutateAuthorRule(request: Request, db: D1Database, authorKey: string): Promise<Response> {
  const eventKey = `admin:author-rule:${requireIdempotencyKey(request)}`;
  const parsed = AuthorRuleMutation.safeParse(await readJson(request));
  if (!parsed.success) throw new HttpError(400, 'invalid_author_rule_mutation');
  const existing = await db.prepare('SELECT * FROM media_author_rules WHERE author_key = ?')
    .bind(authorKey).first<Record<string, unknown>>();
  if (!existing) throw new HttpError(404, 'author_rule_not_found');
  const next = {
    display_name: parsed.data.display_name ?? existing.display_name,
    profile_url: parsed.data.profile_url ?? existing.profile_url,
    profile_rss_url: parsed.data.profile_rss_url === undefined ? existing.profile_rss_url : parsed.data.profile_rss_url,
    profile_rss_route_key: parsed.data.profile_rss_route_key === undefined ? existing.profile_rss_route_key : parsed.data.profile_rss_route_key,
    inclusion_policy: parsed.data.inclusion_policy ?? existing.inclusion_policy,
    publication_policy: parsed.data.publication_policy ?? existing.publication_policy,
    enabled: parsed.data.enabled === undefined ? Boolean(existing.enabled) : parsed.data.enabled,
    byline_aliases: parsed.data.byline_aliases ?? JSON.parse(String(existing.byline_aliases_json)),
  };
  const validated = AuthorRuleSchema.safeParse({ author_key: authorKey, source_key: existing.source_key, ...next });
  if (!validated.success) throw new HttpError(400, 'invalid_author_rule_mutation');
  const source = await loadSource(db, String(existing.source_key));
  if (!source || source.source_key !== 'the-guardian') throw new HttpError(409, 'unsupported_author_rule_adapter');
  if (!publisherHttpsUrl(next.profile_url as string, source.canonical_domain) ||
      (next.profile_rss_url && !publisherHttpsUrl(next.profile_rss_url as string, source.canonical_domain))) {
    throw new HttpError(400, 'off_source_author_profile');
  }
  const replay = await db.prepare('SELECT event_key FROM media_configuration_events WHERE event_key = ?')
    .bind(eventKey).first();
  if (!replay) {
    const now = new Date().toISOString();
    await db.batch([
      db.prepare(`UPDATE media_author_rules SET display_name = ?, profile_url = ?,
        profile_rss_url = ?, profile_rss_route_key = ?, inclusion_policy = ?,
        publication_policy = ?, enabled = ?, byline_aliases_json = ?, updated_at = ?
        WHERE author_key = ?`).bind(next.display_name, next.profile_url, next.profile_rss_url,
          next.profile_rss_route_key, next.inclusion_policy, next.publication_policy,
          Number(next.enabled), JSON.stringify(next.byline_aliases), now, authorKey),
      db.prepare(`INSERT INTO media_configuration_events
        (event_key, entity_type, entity_key, action, actor_type, before_json, after_json, created_at)
        VALUES (?, 'author_rule', ?, 'updated', 'admin', ?, ?, ?)`)
        .bind(eventKey, authorKey, JSON.stringify(existing), JSON.stringify(validated.data), now),
    ]);
  }
  const rule = await db.prepare('SELECT * FROM media_author_rules WHERE author_key = ?')
    .bind(authorKey).first();
  return json({ author_rule: rule, replayed: Boolean(replay) });
}

async function addAuthorRule(request: Request, db: D1Database): Promise<Response> {
  const eventKey = `admin:author-rule:${requireIdempotencyKey(request)}`;
  const parsed = AddAuthorRuleBody.safeParse(await readJson(request));
  if (!parsed.success) throw new HttpError(400, 'invalid_author_rule_definition');
  const source = await loadSource(db, parsed.data.source_key);
  if (!source || source.source_key !== 'the-guardian' ||
      !publisherHttpsUrl(parsed.data.profile_url, source.canonical_domain) ||
      (parsed.data.profile_rss_url && !publisherHttpsUrl(parsed.data.profile_rss_url, source.canonical_domain))) {
    throw new HttpError(409, 'unsupported_author_rule_adapter');
  }
  if (!parsed.data.author_key.startsWith(`${source.source_key.replace('the-', '')}:`)) {
    throw new HttpError(400, 'author_key_source_mismatch');
  }
  const now = new Date().toISOString();
  const replay = await db.prepare('SELECT entity_key FROM media_configuration_events WHERE event_key = ?')
    .bind(eventKey).first<{ entity_key: string }>();
  if (!replay) {
    await db.batch([
      db.prepare(`INSERT INTO media_author_rules
        (author_key, source_key, display_name, profile_url, profile_rss_url,
         profile_rss_route_key, inclusion_policy, publication_policy, enabled,
         byline_aliases_json, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .bind(parsed.data.author_key, parsed.data.source_key, parsed.data.display_name,
          parsed.data.profile_url, parsed.data.profile_rss_url ?? null,
          parsed.data.profile_rss_route_key ?? null, parsed.data.inclusion_policy,
          parsed.data.publication_policy, Number(parsed.data.enabled),
          JSON.stringify(parsed.data.byline_aliases), now, now),
      db.prepare(`INSERT INTO media_configuration_events
        (event_key, entity_type, entity_key, action, actor_type, before_json, after_json, created_at)
        VALUES (?, 'author_rule', ?, 'created', 'admin', NULL, ?, ?)`)
        .bind(eventKey, parsed.data.author_key, JSON.stringify(parsed.data), now),
    ]);
  }
  const rule = await db.prepare('SELECT * FROM media_author_rules WHERE author_key = ?')
    .bind(replay?.entity_key ?? parsed.data.author_key).first();
  return json({ author_rule: rule, replayed: Boolean(replay) }, replay ? 200 : 201);
}

export async function handleEditorialDashboard(request: Request, env: MediaAdminEnv,
  url: URL, context?: ExecutionContext): Promise<Response | null> {
  if (url.pathname === '/admin/articles/selectors') {
    if (request.method !== 'GET') return json({ error: 'method_not_allowed' }, 405);
    return listSelectors(env.MEDIA_DB);
  }
  const recheck = /^\/admin\/articles\/admission\/([a-f0-9]{64})\/recheck$/.exec(url.pathname);
  if (recheck) {
    if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
    const hash = recheck[1]!;
    const row = await loadAdmission(env.MEDIA_DB, hash);
    if (!row) throw new HttpError(404, 'publisher_admission_not_found');
    const result = await recheckPublisherAdmission(env.MEDIA_DB, row.canonical_url_hash, { operator: true });
    const updated = await loadAdmission(env.MEDIA_DB, row.canonical_url_hash) ?? row;
    return json({ admission_hold: admissionDetails(updated), released: Boolean(updated.released_at),
      recheck: result,
      article_id: updated.held_article_id });
  }
  if (url.pathname === '/admin/articles/lookup') {
    if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
    return lookupArticle(request, env.MEDIA_DB);
  }
  if (url.pathname === '/admin/runs') {
    if (request.method !== 'GET') return json({ error: 'method_not_allowed' }, 405);
    return listRuns(env.MEDIA_DB, url.searchParams);
  }
  if (url.pathname === '/admin/source-domain-blocks') {
    if (request.method !== 'PUT') return json({ error: 'method_not_allowed' }, 405);
    return mutateSourceDomainBlock(env.MEDIA_DB, requireIdempotencyKey(request), await readJson(request));
  }
  if (url.pathname === '/admin/source-domain-blocks/initial-cleanup/preview') {
    if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
    return previewInitialDomainCleanup(env.MEDIA_DB, requireIdempotencyKey(request), await readJson(request));
  }
  if (url.pathname === '/admin/source-domain-blocks/initial-cleanup') {
    if (request.method === 'POST') return executeInitialDomainCleanup(env.MEDIA_DB,
      requireIdempotencyKey(request), await readJson(request));
    return json({ error: 'method_not_allowed' }, 405);
  }
  if (url.pathname === '/admin/sources') {
    if (request.method === 'GET') return listSources(env.MEDIA_DB, url.searchParams);
    if (request.method === 'POST') return addSource(request, env.MEDIA_DB);
    return json({ error: 'method_not_allowed' }, 405);
  }
  const sourceMatch = /^\/admin\/sources\/([a-z0-9]+(?:-[a-z0-9]+)*)$/.exec(url.pathname);
  if (sourceMatch) {
    if (request.method !== 'PUT') return json({ error: 'method_not_allowed' }, 405);
    return mutateSource(request, env.MEDIA_DB, sourceMatch[1]!);
  }
  if (url.pathname === '/admin/author-rules') {
    if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
    return addAuthorRule(request, env.MEDIA_DB);
  }
  const authorMatch = /^\/admin\/author-rules\/([a-z0-9]+:[a-z0-9]+(?:-[a-z0-9]+)*)$/.exec(url.pathname);
  if (authorMatch) {
    if (request.method !== 'PUT') return json({ error: 'method_not_allowed' }, 405);
    return mutateAuthorRule(request, env.MEDIA_DB, authorMatch[1]!);
  }
  if (url.pathname === '/admin/articles') {
    if (request.method === 'GET') return listArticles(env.MEDIA_DB, url.searchParams);
    if (request.method === 'POST') return createManualArticle(request, env.MEDIA_DB);
    return json({ error: 'method_not_allowed' }, 405);
  }
  if (url.pathname === '/admin/articles/metadata-diagnostics') {
    if (request.method !== 'GET') return json({ error: 'method_not_allowed' }, 405);
    return metadataImageDiagnostics(env.MEDIA_DB);
  }
  const articleMatch = /^\/admin\/articles\/([1-9]\d*)$/.exec(url.pathname);
  if (articleMatch) {
    if (request.method !== 'GET') return json({ error: 'method_not_allowed' }, 405);
    return articleDetail(env.MEDIA_DB, Number(articleMatch[1]), env);
  }
  const articleOriginalTitleMatch = /^\/admin\/articles\/([1-9]\d*)\/original-title$/.exec(url.pathname);
  if (articleOriginalTitleMatch) {
    if (request.method !== 'PUT') return json({ error: 'method_not_allowed' }, 405);
    return setArticleOriginalTitle(request, env.MEDIA_DB, Number(articleOriginalTitleMatch[1]));
  }
  const articleAuthorMatch = /^\/admin\/articles\/([1-9]\d*)\/author$/.exec(url.pathname);
  if (articleAuthorMatch) {
    if (request.method !== 'PUT') return json({ error: 'method_not_allowed' }, 405);
    return setArticleAuthor(request, env.MEDIA_DB, Number(articleAuthorMatch[1]));
  }
  const articlePublicationNameMatch = /^\/admin\/articles\/([1-9]\d*)\/publication-name$/.exec(url.pathname);
  if (articlePublicationNameMatch) {
    if (request.method !== 'PUT') return json({ error: 'method_not_allowed' }, 405);
    return setArticlePublicationName(request, env.MEDIA_DB, Number(articlePublicationNameMatch[1]));
  }
  const identityPreviewMatch = /^\/admin\/articles\/([1-9]\d*)\/identity-correction\/preview$/.exec(url.pathname);
  if (identityPreviewMatch) {
    if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
    return previewArticleIdentityCorrection(request, env.MEDIA_DB, Number(identityPreviewMatch[1]));
  }
  const identityApplyMatch = /^\/admin\/articles\/([1-9]\d*)\/identity-correction\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/apply$/i
    .exec(url.pathname);
  if (identityApplyMatch) {
    if (request.method !== 'PUT') return json({ error: 'method_not_allowed' }, 405);
    return applyArticleIdentityCorrection(request, env.MEDIA_DB, Number(identityApplyMatch[1]),
      identityApplyMatch[2]!);
  }
  const articlePublishedAtMatch = /^\/admin\/articles\/([1-9]\d*)\/published-at$/.exec(url.pathname);
  if (articlePublishedAtMatch) {
    if (request.method !== 'PUT') return json({ error: 'method_not_allowed' }, 405);
    return setArticlePublishedAt(request, env.MEDIA_DB, Number(articlePublishedAtMatch[1]));
  }
  const articleImagePolicyMatch = /^\/admin\/articles\/([1-9]\d*)\/image-policy$/.exec(url.pathname);
  if (articleImagePolicyMatch) {
    if (request.method !== 'PUT') return json({ error: 'method_not_allowed' }, 405);
    return setArticleImagePolicy(request, env.MEDIA_DB, Number(articleImagePolicyMatch[1]));
  }
  const imageMatch = /^\/admin\/articles\/([1-9]\d*)\/image$/.exec(url.pathname);
  if (imageMatch) {
    if (request.method !== 'GET') return json({ error: 'method_not_allowed' }, 405);
    return adminImage(request, env, Number(imageMatch[1]), context);
  }
  const localImageMatch = /^\/admin\/articles\/([1-9]\d*)\/local-image$/.exec(url.pathname);
  if (localImageMatch) {
    const id = Number(localImageMatch[1]);
    if (request.method === 'PUT') return uploadLocalImage(request, env, id);
    if (request.method === 'DELETE') return removeLocalImage(request, env, id);
    return json({ error: 'method_not_allowed' }, 405);
  }
  const imageSelectionUploadMatch = /^\/admin\/articles\/([1-9]\d*)\/image-selection\/upload$/.exec(url.pathname);
  if (imageSelectionUploadMatch) {
    if (request.method !== 'PUT') return json({ error: 'method_not_allowed' }, 405);
    return uploadArticleImageSelection(request, env, Number(imageSelectionUploadMatch[1]));
  }
  if (url.pathname === '/admin/articles/metadata-repair') {
    const queue = request.method === 'PUT';
    if (!queue && request.method !== 'GET') return json({ error: 'method_not_allowed' }, 405);
    const input = MetadataRepairSelection.safeParse(queue ? await readJson(request) : {
      ids: url.searchParams.get('ids')?.split(',').map(Number),
      scope: url.searchParams.get('scope'),
    });
    if (!input.success) throw new HttpError(400, 'invalid_metadata_repair_selection');
    const ids = [...new Set(input.data.ids)];
    const articles = await selectMetadataRepair(env.MEDIA_DB, ids, input.data.scope, queue);
    return json({ queued: queue, scope: input.data.scope, articles });
  }
  const metadataMatch = /^\/admin\/articles\/([1-9]\d*)\/metadata\/(preview|apply)$/.exec(url.pathname);
  if (metadataMatch) {
    const id = Number(metadataMatch[1]);
    if (metadataMatch[2] === 'preview' && request.method === 'POST') return previewMetadata(request, env.MEDIA_DB, id);
    if (metadataMatch[2] === 'apply' && request.method === 'PUT') return applyMetadata(request, env, id);
    return json({ error: 'method_not_allowed' }, 405);
  }
  return null;
}
