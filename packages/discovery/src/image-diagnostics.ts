export type ImageDiagnosticCategory =
  | 'unsupported_image_host'
  | 'invalid_image_namespace'
  | 'blocked_image_domain'
  | 'missing_image_metadata'
  | 'publisher_http_429'
  | 'publisher_access_failure'
  | 'ambiguous_image_metadata'
  | 'metadata_repair_deferred'
  | 'image_upstream_fetch_failure'
  | 'invalid_image_content'
  | 'redirect_rejection';

export type ImageExtractionMethod =
  | 'og_image'
  | 'twitter_image'
  | 'json_ld'
  | 'visible_image'
  | 'article_head'
  | 'first_party_listing'
  | 'publisher_rss'
  | 'guardian_rss'
  | 'manual_remote_image'
  | 'remote_image_fetch';

export type ImageDiagnostic = {
  code: string;
  category: ImageDiagnosticCategory;
  request_host: string | null;
  rejected_host: string | null;
  extraction_method: ImageExtractionMethod | null;
  upstream_status: number | null;
};

const SAFE_DNS_HOST = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const METHODS = new Set<ImageExtractionMethod>([
  'og_image', 'twitter_image', 'json_ld', 'visible_image', 'article_head',
  'first_party_listing', 'publisher_rss', 'guardian_rss', 'manual_remote_image', 'remote_image_fetch',
]);

// Stored by checks before 27 December 2026. Rows keep them until their next image check.
const WITHDRAWN_HOST_RULE_CODES = new Set([
  'invalid_preview_image_host', 'unknown_preview_image_host', 'invalid_preview_image_path',
  'image_destination_unverified', 'preview_image_tenant_missing', 'preview_image_tenant_conflict',
  'preview_image_exact_asset_head_incomplete',
]);

export function safeDiagnosticHostname(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const host = value.trim().toLowerCase();
  return host.length > 0 && host.length <= 253 && SAFE_DNS_HOST.test(host) ? host : null;
}

function diagnosticCode(raw: unknown): { code: string; category: ImageDiagnosticCategory } | null {
  if (typeof raw !== 'string' || raw.length > 200) return null;
  const reason = raw;
  if (reason === 'blocked_image_domain' || reason.startsWith('publisher_domain_blocked:') ||
      reason === 'preview_image_domain_blocked' || reason === 'image_domain_blocked' ||
      reason === 'listing_image_domain_blocked') {
    return { code: 'blocked_image_domain', category: 'blocked_image_domain' };
  }
  if (WITHDRAWN_HOST_RULE_CODES.has(reason)) {
    return { code: 'withdrawn_image_host_rule', category: 'unsupported_image_host' };
  }
  const statuses = /^(?:article_head|listing|news_index|feed)_http_(\d{3})$/.exec(reason);
  if (statuses) {
    const status = Number(statuses[1]);
    return status === 429
      ? { code: 'publisher_http_429', category: 'publisher_http_429' }
      : { code: `publisher_http_${status}`, category: 'publisher_access_failure' };
  }
  const imageStatus = /^image_upstream_http_(\d{3})$/.exec(reason);
  if (imageStatus) {
    const status = Number(imageStatus[1]);
    return { code: `image_upstream_http_${status}`, category: 'image_upstream_fetch_failure' };
  }
  const categories: Readonly<Record<string, ImageDiagnosticCategory>> = {
    publisher_http_429: 'publisher_http_429',
    blocked_image_domain: 'blocked_image_domain',
    publisher_http_400: 'publisher_access_failure',
    publisher_http_401: 'publisher_access_failure',
    publisher_http_403: 'publisher_access_failure',
    publisher_http_404: 'publisher_access_failure',
    publisher_http_500: 'publisher_access_failure',
    publisher_http_502: 'publisher_access_failure',
    publisher_http_503: 'publisher_access_failure',
    publisher_http_504: 'publisher_access_failure',
    listing_unavailable: 'publisher_access_failure',
    listing_domain_blocked: 'publisher_access_failure',
    withdrawn_image_host_rule: 'unsupported_image_host',
    fallback_image_unverified: 'unsupported_image_host',
    invalid_preview_image_url: 'invalid_image_namespace',
    invalid_local_copy_publisher_image_url: 'invalid_image_namespace',
    publisher_image_is_article_url: 'invalid_image_namespace',
    preview_image_metadata_missing: 'missing_image_metadata',
    preview_image_metadata_ambiguous: 'ambiguous_image_metadata',
    preview_image_article_unverified: 'ambiguous_image_metadata',
    publisher_restriction_deferred: 'metadata_repair_deferred',
    future_publication_date_deferred: 'metadata_repair_deferred',
    metadata_work_retry_exhausted: 'metadata_repair_deferred',
    metadata_rss_article_not_found: 'missing_image_metadata',
    guardian_rss_recovery_incomplete: 'publisher_access_failure',
    guardian_route_config_mismatch: 'publisher_access_failure',
    guardian_article_not_in_current_rss_window: 'missing_image_metadata',
    guardian_rss_image_missing: 'missing_image_metadata',
    guardian_rss_image_ambiguous: 'missing_image_metadata',
    image_upstream_timeout: 'image_upstream_fetch_failure',
    image_upstream_failed: 'image_upstream_fetch_failure',
    image_upstream_missing_body: 'image_upstream_fetch_failure',
    image_upstream_redirect: 'redirect_rejection',
    redirect_loop: 'redirect_rejection',
    redirect_limit: 'redirect_rejection',
    invalid_redirect_location: 'redirect_rejection',
    insecure_redirect: 'redirect_rejection',
    unexpected_automatic_redirect: 'redirect_rejection',
    publisher_retry_cooldown: 'metadata_repair_deferred',
    article_head_recovery_redirect: 'redirect_rejection',
    listing_redirect_rejected: 'redirect_rejection',
    news_index_redirect_rejected: 'redirect_rejection',
    invalid_image_content_type: 'invalid_image_content',
    invalid_image_bytes: 'invalid_image_content',
    image_too_large: 'invalid_image_content',
    article_head_fetch_failed: 'publisher_access_failure',
    article_head_not_permitted: 'publisher_access_failure',
    article_head_read_failed: 'publisher_access_failure',
    article_head_missing_body: 'publisher_access_failure',
    article_head_incomplete: 'publisher_access_failure',
    article_head_too_large: 'publisher_access_failure',
    invalid_article_head_url: 'publisher_access_failure',
    metadata_rss_unavailable: 'publisher_access_failure',
    metadata_unavailable: 'publisher_access_failure',
    article_head_timeout: 'publisher_access_failure',
    article_head_access_challenge: 'publisher_access_failure',
    article_head_not_html: 'publisher_access_failure',
    article_head_http_401: 'publisher_access_failure',
    article_head_http_403: 'publisher_access_failure',
    article_head_http_404: 'publisher_access_failure',
    article_head_http_500: 'publisher_access_failure',
    article_head_http_502: 'publisher_access_failure',
    article_head_http_503: 'publisher_access_failure',
    article_head_http_504: 'publisher_access_failure',
    listing_http_401: 'publisher_access_failure',
    listing_http_403: 'publisher_access_failure',
    listing_http_404: 'publisher_access_failure',
    listing_http_500: 'publisher_access_failure',
    listing_http_502: 'publisher_access_failure',
    listing_http_503: 'publisher_access_failure',
    listing_http_504: 'publisher_access_failure',
  };
  const category = categories[reason];
  return category ? { code: reason, category } : null;
}

export function classifyImageDiagnostic(input: {
  code: unknown;
  requestHost?: unknown;
  rejectedHost?: unknown;
  extractionMethod?: unknown;
  upstreamStatus?: unknown;
}): ImageDiagnostic | null {
  const classified = diagnosticCode(input.code);
  if (!classified) return null;
  const method = typeof input.extractionMethod === 'string' && METHODS.has(input.extractionMethod as ImageExtractionMethod)
    ? input.extractionMethod as ImageExtractionMethod : null;
  const statusInCode = typeof input.code === 'string' ? /_(\d{3})$/.exec(input.code)?.[1] : undefined;
  const status = Number(input.upstreamStatus ?? statusInCode);
  return {
    ...classified,
    request_host: safeDiagnosticHostname(input.requestHost),
    rejected_host: safeDiagnosticHostname(input.rejectedHost),
    extraction_method: method,
    upstream_status: Number.isInteger(status) && status >= 100 && status <= 599 ? status : null,
  };
}

export function boundedImageDiagnosticJson(
  diagnostic: ImageDiagnostic | null | undefined,
): string | null {
  if (!diagnostic) return null;
  const payload = JSON.stringify(diagnostic);
  return payload.length <= 512 ? payload : JSON.stringify({
    code: diagnostic.code.slice(0, 80), category: diagnostic.category,
    request_host: null, rejected_host: null, extraction_method: diagnostic.extraction_method,
    upstream_status: diagnostic.upstream_status,
  });
}
