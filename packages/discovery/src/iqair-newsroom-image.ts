import {
  canonicalizeUrl, HttpError, inspectPreviewImageUrl, imageDomainCheckTargets, previewImageProvenance,
  publisherHttpsUrl, remotePreviewUrl, type Source,
} from '@uk-aq-media/core';
import { extractFirstPartyListingImages } from './first-party-listing-image';
import { safeDiagnosticHostname } from './image-diagnostics';
import { fetchPublisherIndex } from './publisher-index-http';
import { ScanError } from './rss';

const IQAIR_NEWSROOM_URL = 'https://www.iqair.com/gb/newsroom';
const MAX_BYTES = 256 * 1024;
const LISTING_CACHE_TTL_MS = 60_000;
const LISTING_CACHE_MAX = 64;
type ListingCacheEntry = { expiresAt: number; requestHost: string; images: Map<string, string[] | null> };
const listingCache = new Map<string, ListingCacheEntry>();

function safeCandidateHost(candidate: string): string | null {
  try { return safeDiagnosticHostname(new URL(candidate).hostname); }
  catch { return null; }
}

function cachedListing(key: string, now: number): ListingCacheEntry | null {
  for (const [cacheKey, entry] of listingCache) {
    if (entry.expiresAt <= now) listingCache.delete(cacheKey);
  }
  const entry = listingCache.get(key);
  if (!entry) return null;
  listingCache.delete(key);
  listingCache.set(key, entry);
  return entry;
}

function rememberListing(key: string, requestHost: string, images: Map<string, string[] | null>, now: number): void {
  if (listingCache.has(key)) listingCache.delete(key);
  while (listingCache.size >= LISTING_CACHE_MAX) {
    const oldest = listingCache.keys().next().value;
    if (oldest === undefined) break;
    listingCache.delete(oldest);
  }
  listingCache.set(key, { expiresAt: now + LISTING_CACHE_TTL_MS, requestHost, images });
}

export async function recoverIqairNewsroomImage(articleUrl: string,
  source: Pick<Source, 'source_key' | 'canonical_domain' | 'image_policy'>,
  requireAllowedUrl: (url: string) => Promise<void>): Promise<{
    image_url: string | null; image_platform_provenance: string | null;
    image_error: string | null; image_request_host: string; image_rejected_host?: string | null;
  } | null> {
  if (source.canonical_domain !== 'iqair.com' || source.image_policy !== 'remote_preview') return null;
  let expected: string;
  try { expected = canonicalizeUrl(articleUrl, source); }
  catch { return null; }

  const permittedUrl = (raw: string): string | null => {
    try {
      const allowed = publisherHttpsUrl(raw, source);
      if (!allowed) return null;
      const url = new URL(allowed);
      return ['iqair.com', 'www.iqair.com'].includes(url.hostname) &&
        url.pathname === '/gb/newsroom' && !url.search && !url.hash ? url.href : null;
    } catch { return null; }
  };
  const cacheKey = `${source.source_key}|${IQAIR_NEWSROOM_URL}`;
  try { await requireAllowedUrl(IQAIR_NEWSROOM_URL); }
  catch (error) {
    if (error instanceof HttpError && error.message.startsWith('publisher_domain_blocked:')) {
      throw new ScanError('listing_domain_blocked', { request_host: 'www.iqair.com' });
    }
    throw error;
  }
  let page = cachedListing(cacheKey, Date.now());
  if (!page) {
    try {
      const fetched = await fetchPublisherIndex(IQAIR_NEWSROOM_URL, async (input, init) => {
        const url = String(input);
        await requireAllowedUrl(url);
        return fetch(input, init);
      }, { maxBytes: MAX_BYTES, errorPrefix: 'listing_', permittedUrl });
      page = { expiresAt: Date.now() + LISTING_CACHE_TTL_MS,
        requestHost: new URL(fetched.url).hostname,
        images: extractFirstPartyListingImages(fetched.html, fetched.url, source) };
      rememberListing(cacheKey, page.requestHost, page.images, Date.now());
    } catch (error) {
      if (error instanceof HttpError && error.message.startsWith('publisher_domain_blocked:')) {
        throw new ScanError('listing_domain_blocked', { request_host: 'www.iqair.com' });
      }
      throw error;
    }
  }

  const requestHost = page.requestHost;
  const candidates = page.images.get(expected);
  if (candidates === null) return { image_url: null, image_platform_provenance: null,
    image_error: 'preview_image_metadata_ambiguous', image_request_host: requestHost };
  if (!candidates?.length) return { image_url: null, image_platform_provenance: null,
    image_error: 'preview_image_metadata_missing', image_request_host: requestHost };

  const raw = candidates[0]!;
  let candidate: string;
  try { candidate = new URL(raw, IQAIR_NEWSROOM_URL).href; }
  catch { return { image_url: null, image_platform_provenance: null,
    image_error: 'invalid_preview_image_url', image_request_host: requestHost };
  }
  const inspected = inspectPreviewImageUrl(candidate, source);
  if (!inspected.url) return { image_url: null, image_platform_provenance: null,
    image_error: inspected.reason ?? 'invalid_preview_image_url', image_request_host: requestHost,
    image_rejected_host: safeCandidateHost(candidate) };
  let blockedTarget = inspected.url;
  try {
    for (const target of imageDomainCheckTargets(inspected.url)) {
      blockedTarget = target;
      await requireAllowedUrl(target);
    }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('publisher_domain_blocked:')) {
      throw new ScanError('listing_image_domain_blocked', {
        request_host: requestHost, rejected_host: safeCandidateHost(blockedTarget) ?? undefined,
      });
    }
    throw error;
  }
  return { image_url: remotePreviewUrl(inspected.url, source),
    image_platform_provenance: previewImageProvenance(inspected.url, source, {
      [inspected.platform ?? 'shopify']: inspected.tenantId ?? null,
    }), image_error: null, image_request_host: requestHost };
}
