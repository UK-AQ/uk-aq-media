import { protectedHeadline, type PublisherRestriction } from './admission-evidence';
import { HttpError, isAolPublisherDomain, isSubstackPublisherDomain, loadSource, normaliseArticleAuthorForStorage, permitsImageMetadata,
  requirePublisherDomainAllowed, type DiscoveredArticle, type Source } from '@uk-aq-media/core';
import { fetchArticleHeadMetadata, normaliseMetadataText, normalisePublisherHeadline, publisherPublicationDate,
  type MetadataIdentityDiagnostic } from './article-head-metadata';
import { revalidatePublisherRequest, type PublisherArticleMetadataTarget } from './article-metadata-fetch';
import { configuredPublisherRssRouteKeys, discoverPublisherRss } from './publisher-rss';
import { ScanError } from './rss';
import type { ScanRetry } from './rss';
import { publicationEvidence } from './publisher-publication-date';
import { fetchFamiliesForCleanAirPublishedDate } from './families-for-clean-air-date';
import { recoverIqairNewsroomImage } from './iqair-newsroom-image';

type Publisher = Pick<Source, 'source_key' | 'canonical_domain' | 'name' | 'content_fetch_policy'>;

// Verified publisher attribution is independent of whether the discovery route is configured.
const verifiedPublisherNamesByDomain = new Map([['uk100.org', 'UK100']]);

export function hostnamePublisherLabel(label: string): boolean {
  return /^(?:[a-z\d](?:[a-z\d-]*[a-z\d])?\.)+[a-z]{2,}$/i.test(label.trim());
}

export function verifiedPublisherName(source: Publisher, nativeName?: string | null): string | null {
  const configured = normaliseMetadataText(source.name).slice(0, 200);
  const dynamic = /^(?:discovered-publisher-|manual-)/.test(source.source_key);
  const substack = isSubstackPublisherDomain(source);
  const usableSubstackName = (value: string) => !substack ||
    (!/^(?:substack|substack\.com)$/i.test(value.trim()) &&
      value.toLowerCase() !== source.canonical_domain.toLowerCase() && !hostnamePublisherLabel(value));
  if (configured && !dynamic && usableSubstackName(configured)) return configured;
  const known = verifiedPublisherNamesByDomain.get(source.canonical_domain.toLowerCase());
  if (known && usableSubstackName(known)) return known;
  if (configured && !hostnamePublisherLabel(configured) && usableSubstackName(configured)) return configured;
  const native = nativeName && normaliseMetadataText(nativeName).slice(0, 200);
  return native && !hostnamePublisherLabel(native) && usableSubstackName(native) ? native : null;
}

export { normalisePublisherHeadline };

export function verifiedPublisherHeadline(title: string, publisher: string | null,
  explicitHeadline?: string | null, canonicalHeadline?: string | null): string {
  if (canonicalHeadline) return canonicalHeadline;
  const headline = normaliseMetadataText(title);
  const explicit = explicitHeadline && normaliseMetadataText(explicitHeadline);
  if (!explicit) return headline;
  const normalised = normalisePublisherHeadline(headline, publisher, explicit);
  return explicit === headline || explicit === normalised ? normalised : headline;
}

export function permitsPublisherHtml(source: Pick<Source,
  'source_key' | 'canonical_domain' | 'image_policy' | 'content_fetch_policy'>): boolean {
  return permitsImageMetadata(source.image_policy) &&
    !isAolPublisherDomain(source) &&
    !['the-guardian', 'openaq', 'global-action-plan', 'aol'].includes(source.source_key);
}

export async function resolvePublisherHeadMetadata(article: string | PublisherArticleMetadataTarget,
  source: Publisher & Pick<Source, 'image_policy'>,
  requireAllowedUrl: (url: string) => Promise<void>,
  existing?: { title: string; author: string | null; published_at: string | null;
    image_url: string | null; display_title?: string | null; fresh?: boolean; verifyAccess?: boolean;
    revalidate?: boolean; admissionRecheck?: boolean; needAuthor?: boolean; needDate?: boolean; needImage?: boolean }) {
  const metadata = await fetchArticleHeadMetadata(article, source, requireAllowedUrl, {
    enabled: true, needAuthor: existing?.needAuthor ?? !existing?.author,
    needDate: existing?.needDate ?? !existing?.published_at,
    needImage: existing?.needImage ?? !existing?.image_url, needHeadline: !existing || Boolean(existing.fresh),
    expectedTitle: existing?.title,
    verifyAccess: existing?.verifyAccess ?? isSubstackPublisherDomain(source), allowLocalCopyMetadata: true,
    revalidate: existing?.revalidate,
  });
  const exactSubstackMetadata = !isSubstackPublisherDomain(source) ||
    metadata.publicArticle === true && (!metadata.identityDiagnostic ||
      metadata.identityDiagnostic === 'metadata_identity_slash_verified');
  const nativePublisher = exactSubstackMetadata ? metadata.publisher : null;
  const substack = isSubstackPublisherDomain(source);
  const pagePublisher = substack ? verifiedPublisherName({ ...source, name: '' }, nativePublisher) : null;
  const configuredPublisher = substack ? verifiedPublisherName(source) : null;
  const candidatePublisher = substack ? pagePublisher ?? configuredPublisher
    : verifiedPublisherName(source, nativePublisher);
  const articleAuthor = metadata.author ?? existing?.author ?? null;
  const attributedPublisher = isSubstackPublisherDomain(source) && candidatePublisher && articleAuthor &&
    normaliseMetadataText(candidatePublisher).toLocaleLowerCase('en-GB') ===
      normaliseMetadataText(articleAuthor).toLocaleLowerCase('en-GB') ? null : candidatePublisher;
  const publisher = substack && attributedPublisher === configuredPublisher && !pagePublisher
    ? configuredPublisher : attributedPublisher;
  const headlinePublisher = /^(?:discovered-publisher-|manual-)/.test(source.source_key)
    ? verifiedPublisherName({ ...source, name: '' }, nativePublisher) : publisher;
  const explicitHeadline = metadata.explicitHeadline;
  const acquired = existing?.title || explicitHeadline || metadata.ogTitle ||
    metadata.twitterTitle || metadata.htmlTitle;
  const headline = metadata.restriction ? explicitHeadline ?? metadata.ogTitle ?? metadata.htmlTitle ?? acquired : acquired && verifiedPublisherHeadline(acquired, publisher, explicitHeadline,
    !existing || existing.fresh ? metadata.verifiedHeadline : null);
  const compact = existing?.display_title ? null : [metadata.ogTitle, metadata.twitterTitle]
    .find(candidate => candidate && headline && candidate.length >= 5 &&
      candidate.length < headline.length && normalisePublisherHeadline(candidate, publisher) === candidate &&
      candidate.toLocaleLowerCase('en-GB') !== headline.toLocaleLowerCase('en-GB')) ?? null;
  const author = metadata.author?.slice(0, 500);
  const technicalByline = source.source_key === 'healthy-air-coalition' &&
    author?.toLowerCase() === 'hacadmin';
  return {
    publisher, publisher_attribution_source: substack
      ? pagePublisher && attributedPublisher === pagePublisher ? 'public_article_metadata' as const
        : attributedPublisher ? 'configured_source' as const : null
      : undefined,
    title: headline, explicit_headline: explicitHeadline,
    verified_headline: metadata.verifiedHeadline, verified_headline_publisher: headlinePublisher,
    provider_headlines: [metadata.ogTitle, metadata.twitterTitle, metadata.htmlTitle]
      .filter((value): value is string => Boolean(value)),
    publisher_restriction: metadata.restriction,
    public_article: metadata.publicArticle,
    access_identity_verified: metadata.accessIdentityVerified,
    compact_title: metadata.restriction ? null : compact,
    author: metadata.restriction || technicalByline ? null : normaliseArticleAuthorForStorage(author, publisher ?? source.name),
    published_at: publisherPublicationDate(metadata.publishedAt),
    image_url: metadata.previewUrl, image_error: metadata.previewError,
    image_request_host: metadata.imageRequestHost,
    image_rejected_host: metadata.imageRejectedHost ?? undefined,
    image_extraction_method: 'article_head' as const,
    image_platform_provenance: metadata.previewProvenance,
    published_at_error: metadata.publishedAtConflict ? 'publication_date_conflict'
      : metadata.publishedAt ? null : metadata.publishedAtInvalid ? 'publication_date_invalid'
        : existing?.published_at ? null : 'publication_date_missing',
    checked_at: metadata.checkedAt, partial_failure: metadata.partialFailure,
    recovered: metadata.recovered, published_at_conflict: metadata.publishedAtConflict,
    identity_diagnostic: metadata.identityDiagnostic,
  };
}

export function publisherMetadataFailure(error: unknown): 'disallowed' | 'unavailable' | 'transient' {
  const code = error instanceof Error ? error.message : '';
  if (/(?:not_permitted|publisher_domain_blocked|image_domain_blocked|_http_(?:401|403|451)\b)/.test(code)) return 'disallowed';
  if (/article_head_(?:timeout|fetch_failed|read_failed|missing_body|incomplete|http_(?:408|425|429|5\d\d))$/
    .test(code)) return 'transient';
  return code.startsWith('article_head_') || code === 'metadata_rss_article_not_found'
    ? 'unavailable' : 'transient';
}

export type PublisherMetadata = {
  publisher: string | null;
  publisher_attribution_source?: 'public_article_metadata' | 'configured_source' | null;
  title: string | null;
  compact_title: string | null;
  author: string | null;
  published_at: string | null;
  image_url: string | null;
  image_error: string | null;
  image_platform_provenance?: string | null;
  published_at_error?: string | null;
  checked_at: string;
  explicit_headline?: string | null;
  verified_headline?: string | null;
  verified_headline_publisher?: string | null;
  provider_headlines?: string[];
  partial_failure?: boolean;
  retry?: ScanRetry;
  publisher_restriction?: PublisherRestriction;
  public_article?: boolean;
  access_identity_verified?: boolean;
  first_party_listing?: boolean;
  published_at_conflict?: boolean;
  identity_diagnostic?: MetadataIdentityDiagnostic;
  image_request_host?: string;
  image_rejected_host?: string;
  image_extraction_method?: 'article_head' | 'first_party_listing' | 'publisher_rss' | 'guardian_rss' |
    'manual_remote_image' | 'remote_image_fetch';
  image_upstream_status?: number;
};

export function publisherRssMetadata(canonicalUrl: string, publisher: string,
  articles: ReadonlyArray<Pick<DiscoveredArticle,
    'canonical_url' | 'title' | 'author' | 'published_at' | 'preview_url'>>,
  checkedAt: string): PublisherMetadata | null {
  const item = articles.find(article => article.canonical_url === canonicalUrl);
  if (!item) return null;
  const publishedAt = publisherPublicationDate(item.published_at);
  return {
    publisher, title: normaliseMetadataText(item.title),
    ...(protectedHeadline(item.title) ? { publisher_restriction: 2 as const } : {}),
    explicit_headline: normaliseMetadataText(item.title), compact_title: null,
    author: normaliseArticleAuthorForStorage(item.author, publisher),
    published_at: publishedAt, image_url: item.preview_url,
    ...(!publishedAt && { published_at_error: 'publication_date_missing' }),
    image_error: item.preview_url ? null : 'preview_image_metadata_missing',
    checked_at: checkedAt,
  };
}

export async function resolvePublisherMetadata(db: D1Database, articleId: number | null,
  article: PublisherArticleMetadataTarget, source: Publisher & Pick<Source, 'image_policy'>,
  existing?: Parameters<typeof resolvePublisherHeadMetadata>[3],
  observeAllowedUrl?: (url: string) => void): Promise<PublisherMetadata> {
  const { canonical_url: canonicalUrl } = article;
  const allow = async (url: string) => {
    await requirePublisherDomainAllowed(db, url);
    observeAllowedUrl?.(url);
  };
  const rss = async (routes: string[], key: string): Promise<PublisherMetadata | null> => {
    const configured = await loadSource(db, key);
    if (!configured?.enabled || !permitsImageMetadata(configured.image_policy, source.image_policy)) return null;
    const matches: PublisherMetadata[] = [];
    let failed = false;
    for (const route of routes) {
      try {
        const { articles } = await discoverPublisherRss(configured, route, async (input, init) => {
          await allow(String(input));
          return fetch(input, existing?.revalidate ? revalidatePublisherRequest(init ?? {}) : init);
        }, true);
        const metadata = publisherRssMetadata(canonicalUrl, source.name, articles, new Date().toISOString());
        if (!metadata) continue;
        matches.push(metadata);
        if ((existing?.image_url || metadata.image_url) && (existing?.author || metadata.author) &&
            (existing?.published_at || metadata.published_at)) break;
      } catch (error) {
        if (error instanceof HttpError && error.message.startsWith('publisher_domain_blocked:')) throw error;
        if (error instanceof ScanError && error.details.retry) throw error;
        failed = true;
      }
    }
    const first = matches[0];
    if (!first && failed) throw new ScanError('metadata_rss_unavailable');
    if (!first) return null;
    const image = matches.find(item => item.image_url)?.image_url ?? null;
    const authors = [...new Set(matches.map(item => item.author).filter(Boolean))];
    const publication = publicationEvidence(matches.map(item => item.published_at));
    return { ...first, first_party_listing: true,
      ...(matches.some(item => item.publisher_restriction) ? { publisher_restriction: 2 as const } : {}),
      author: authors.length === 1 ? authors[0] ?? null : null,
      published_at: publisherPublicationDate(publication.publishedAt ?? null),
      published_at_conflict: publication.publishedAtConflict,
      published_at_error: publication.publishedAtConflict ? 'publication_date_conflict'
        : publication.publishedAt ? null : first.published_at_error,
      image_url: image, image_error: image ? null : first.image_error, partial_failure: failed };
  };

  await allow(canonicalUrl);
  if (source.source_key === 'openaq') {
    const result = await rss(['openaq-medium'], 'openaq');
    if (!result) throw new HttpError(409, 'metadata_rss_article_not_found');
    return result;
  }
  if (!permitsPublisherHtml(source)) throw new ScanError('article_head_not_permitted');
  try {
    const head = await resolvePublisherHeadMetadata(article, source, allow, existing);
    const { recovered, published_at_conflict, ...headMetadata } = head;
    const metadata: PublisherMetadata = headMetadata;
    let imageRequestHost = metadata.image_request_host ?? new URL(canonicalUrl).hostname;
    let imageExtractionMethod: PublisherMetadata['image_extraction_method'] = 'article_head';
    if (!metadata.image_url && !metadata.publisher_restriction && source.canonical_domain === 'iqair.com' &&
        source.image_policy === 'remote_preview' && existing?.needImage !== false) {
      try {
        const listing = await recoverIqairNewsroomImage(canonicalUrl, source, allow);
        if (listing) {
          metadata.image_url = listing.image_url;
          metadata.image_error = listing.image_error;
          metadata.image_platform_provenance = listing.image_platform_provenance;
          metadata.image_rejected_host = listing.image_rejected_host ?? undefined;
          imageRequestHost = listing.image_request_host;
          imageExtractionMethod = 'first_party_listing';
        }
      } catch (error) {
        const code = error instanceof ScanError && /^listing_[a-z0-9_]{1,80}$/.test(error.code)
          ? error.code : error instanceof Error && error.message.startsWith('publisher_domain_blocked:')
            ? 'image_domain_blocked' : 'listing_unavailable';
        const status = /_(\d{3})$/.exec(code)?.[1];
        metadata.image_error = code;
        metadata.image_rejected_host = error instanceof ScanError
          ? error.details.rejected_host : undefined;
        metadata.image_upstream_status = status ? Number(status) : undefined;
        metadata.partial_failure = !code.includes('domain_blocked');
        metadata.retry = error instanceof ScanError ? error.details.retry : undefined;
        imageRequestHost = error instanceof ScanError && error.details.request_host
          ? error.details.request_host : 'www.iqair.com';
        imageExtractionMethod = 'first_party_listing';
      }
    }
    if (!existing?.admissionRecheck && !metadata.publisher_restriction && !recovered &&
        source.source_key === 'families-for-clean-air' && !metadata.published_at &&
        (!metadata.identity_diagnostic || metadata.identity_diagnostic === 'metadata_identity_slash_verified') &&
        !published_at_conflict && !existing?.published_at && (existing?.title || metadata.title) &&
        !new URL(canonicalUrl).pathname.startsWith('/news/')) {
      // Legacy root permalinks have a separate verified publisher date route.
      // Current /news articles use that same narrow extractor on the first response.
      try {
        metadata.published_at = await fetchFamiliesForCleanAirPublishedDate({
          canonical_url: canonicalUrl, title: existing?.title || metadata.title!,
        }, source, allow);
      } catch (error) {
        if (error instanceof HttpError) throw error;
        metadata.partial_failure = true;
      }
    }
    return { ...metadata, image_request_host: imageRequestHost,
      image_extraction_method: imageExtractionMethod,
      published_at_conflict,
      published_at_error: metadata.published_at ? null : metadata.published_at_error };
  } catch (error) {
    if (existing?.verifyAccess || source.source_key !== 'sky-news' || !(error instanceof ScanError) ||
        error.code !== 'article_head_http_403') throw error;
    const configured = await loadSource(db, 'sky-news');
    if (!configured?.enabled) throw error;
    const routes = configuredPublisherRssRouteKeys(configured, true);
    const observed = articleId === null ? [] : (await db.prepare(`SELECT route_key
      FROM media_article_discovery_evidence WHERE article_id = ? AND source_key = 'sky-news'
        AND provider_key = 'publisher_rss' ORDER BY last_seen_at DESC LIMIT 4`)
      .bind(articleId).all<{ route_key: string }>()).results.map(row => row.route_key);
    const preferred = [...new Set(observed.filter(route => routes.includes(route)))];
    const result = await rss((preferred.length ? preferred : routes).slice(0, 4), 'sky-news');
    if (!result) throw error;
    return result;
  }
}
