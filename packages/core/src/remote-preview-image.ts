import {
  isPublisherTenantImageCdnUrl, remotePreviewUrl, requiresImageDomainCheck, type PublisherDomainIdentity,
} from './canonical-url';
import { HttpError } from './http';
import { validJpegStructure } from './jpeg-structure';
import { detectedImageType, readBoundedImageResponse } from './local-image';

export const REMOTE_PREVIEW_IMAGE_HEADERS = {
  Accept: 'image/*',
  'User-Agent': 'UK-AQ-Media/0.1 (+https://github.com/TEST-uk-aq/uk-aq-media)',
};

export type RemotePreviewImageFetchResult =
  | { response: Response; url: string; failure: null }
  | { response: null; failure: 'timeout' | 'failed' | 'redirect' };

async function cancel(response: Response): Promise<void> {
  try { await response.body?.cancel(); } catch { /* best effort */ }
}

async function requestImage(url: string, signal: AbortSignal,
  fetcher: typeof fetch): Promise<RemotePreviewImageFetchResult> {
  try {
    const response = await fetcher(url, {
      method: 'GET', redirect: 'manual', signal, headers: REMOTE_PREVIEW_IMAGE_HEADERS,
    });
    return { response, url, failure: null };
  } catch {
    return { response: null, failure: signal.aborted ? 'timeout' : 'failed' };
  }
}

function hasExplicitPort(raw: string): boolean {
  const authority = /^[a-z][a-z\d+.-]*:\/\/([^/?#]*)/i.exec(raw)?.[1];
  const hostAndPort = authority?.slice(authority.lastIndexOf('@') + 1);
  return Boolean(hostAndPort && (hostAndPort.startsWith('[')
    ? /^\[[^\]]+\]:\d+$/.test(hostAndPort) : /:\d+$/.test(hostAndPort)));
}

// Follow at most three image redirects only when every hop remains inside the
// source's existing publisher/CDN allow-list. This permits normal same-publisher image
// canonicalisation without weakening the remote-preview boundary.
export async function fetchRemotePreviewImage(imageUrl: string, source: PublisherDomainIdentity,
  signal: AbortSignal, fetcher: typeof fetch = fetch,
  requireAllowedUrl?: (url: string) => Promise<void>): Promise<RemotePreviewImageFetchResult> {
  let requestUrl = remotePreviewUrl(imageUrl, source);
  if (!requestUrl) return { response: null, failure: 'redirect' };

  let checkRedirectDomains = false;
  for (let redirects = 0; redirects <= 3; redirects++) {
    checkRedirectDomains ||= isPublisherTenantImageCdnUrl(requestUrl);
    if (requireAllowedUrl && (checkRedirectDomains || requiresImageDomainCheck(requestUrl))) {
      try { await requireAllowedUrl(requestUrl); }
      catch (error) {
        if (!(error instanceof HttpError) || !error.message.startsWith('publisher_domain_blocked:')) throw error;
        return { response: null, failure: 'redirect' };
      }
    }
    const result = await requestImage(requestUrl, signal, fetcher);
    if (!result.response || result.failure) return result;
    const response = result.response;
    if (response.status < 300 || response.status >= 400) return result;

    const location = response.headers.get('Location');
    if (!location || location.trim() !== location || location.startsWith('//') ||
        hasExplicitPort(location) || redirects === 3) {
      await cancel(response);
      return { response: null, failure: 'redirect' };
    }

    const redirectedUrl = remotePreviewUrl(location, source, requestUrl);
    await cancel(response);
    if (!redirectedUrl) return { response: null, failure: 'redirect' };
    requestUrl = redirectedUrl;
  }

  return { response: null, failure: 'redirect' };
}

function isManchesterPresspageImage(url: string, source: PublisherDomainIdentity): boolean {
  // remotePreviewUrl supplies the canonical publisher and tenant-path checks.
  const permitted = remotePreviewUrl(url, source);
  return permitted !== null && new URL(permitted).hostname === 'content.presspage.com';
}

export async function readRemotePreviewImage(imageUrl: string, source: PublisherDomainIdentity,
  requireAllowedUrl: (url: string) => Promise<void>): Promise<{ bytes: Uint8Array; contentType: string }> {
  const controller = new AbortController();
  const { signal } = controller;
  const timeout = setTimeout(() => controller.abort(), 10_000);
  try {
    const result = await fetchRemotePreviewImage(imageUrl, source, signal, fetch, requireAllowedUrl);
    const upstream = result.response;
    if (signal.aborted || result.failure === 'timeout') {
      if (upstream) await cancel(upstream);
      throw new HttpError(504, 'image_upstream_timeout');
    }
    if (!upstream?.ok) {
      if (upstream) await cancel(upstream);
      throw new HttpError(502, result.failure === 'redirect' ? 'image_upstream_redirect' : 'image_upstream_failed');
    }
    const declared = upstream.headers.get('Content-Type')?.split(';', 1)[0]?.trim().toLowerCase() ?? '';
    const manchesterImage = isManchesterPresspageImage(imageUrl, source) &&
      isManchesterPresspageImage(result.url, source) &&
      isManchesterPresspageImage(upstream.url || result.url, source);
    const binaryJpeg = declared === 'application/octet-stream' && manchesterImage && upstream.status === 200;
    if (!binaryJpeg && !declared.startsWith('image/')) {
      await cancel(upstream);
      throw new HttpError(415, 'invalid_image_content_type');
    }
    let bytes: Uint8Array;
    try { bytes = await readBoundedImageResponse(upstream); }
    catch (error) {
      if (signal.aborted) throw new HttpError(504, 'image_upstream_timeout');
      if (error instanceof Error && error.message === 'image_too_large') throw new HttpError(413, 'image_too_large');
      if (error instanceof Error && error.message === 'image_missing_body') {
        throw new HttpError(502, 'image_upstream_missing_body');
      }
      throw new HttpError(502, 'image_upstream_failed');
    }
    if (signal.aborted) throw new HttpError(504, 'image_upstream_timeout');
    const contentType = binaryJpeg ? 'image/jpeg' : declared;
    if (bytes.byteLength === 0 || manchesterImage && (detectedImageType(bytes) !== contentType ||
        contentType === 'image/jpeg' && !validJpegStructure(bytes))) {
      throw new HttpError(415, 'invalid_image_bytes');
    }
    return { bytes, contentType };
  } finally { clearTimeout(timeout); }
}
