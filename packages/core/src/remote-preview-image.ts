import {
  imageDomainCheckTargets, inspectPreviewImageUrl, remotePreviewUrl, storedImagePlatformTenants,
  type ImagePlatform, type StoredPreviewIdentity,
} from './canonical-url';
import { HttpError } from './http';
import { validJpegStructure } from './jpeg-structure';
import { detectedImageType, readBoundedImageResponse } from './local-image';

export const REMOTE_PREVIEW_IMAGE_HEADERS = {
  Accept: 'image/*',
  'User-Agent': 'UK-AQ-Media/0.1 (+https://www.ukaq.co.uk)',
};

export type RemotePreviewImageFetchResult =
  | { response: Response; url: string; hosts: string[]; failure: null }
  | { response: null; failure: 'timeout' | 'failed' | 'redirect'; reasonCode?: string;
      requestHost?: string; rejectedHost?: string;
      upstreamStatus?: number };

export class RemotePreviewImageError extends HttpError {
  constructor(status: number, message: string, public readonly requestHost?: string,
    public readonly reasonCode?: string, public readonly upstreamStatus?: number,
    public readonly rejectedHost?: string) {
    super(status, message);
  }
}

async function cancel(response: Response): Promise<void> {
  try { await response.body?.cancel(); } catch { /* best effort */ }
}

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

export async function fetchRemotePreviewImage(imageUrl: string, source: StoredPreviewIdentity,
  signal: AbortSignal, fetcher: typeof fetch = fetch,
  requireAllowedUrl?: (url: string) => Promise<void>): Promise<RemotePreviewImageFetchResult> {
  const stored = storedImagePlatformTenants(source);
  const tenants = imageUrl === source.og_image_url ||
    imageUrl === remotePreviewUrl(source.og_image_url, source, undefined, stored) ? stored : undefined;
  const selected = inspectPreviewImageUrl(imageUrl, source, undefined, tenants);
  if (selected.reason) {
    return { response: null, failure: 'redirect', reasonCode: selected.reason,
      rejectedHost: selected.rejectedHost };
  }
  let candidate = selected;

  const visited = new Set<string>();
  const hosts = new Set<string>();
  const visitedTenants = new Map<ImagePlatform, string>();
  for (let hop = 0; ; hop++) {
    const requestUrl = candidate.url;
    const { platform, tenantId } = candidate;
    const hostname = new URL(requestUrl).hostname;
    const rejected = (reasonCode: string, rejectedHost = hostname) => ({ response: null, failure: 'redirect' as const,
      reasonCode, requestHost: hostname, rejectedHost });
    if (signal.aborted) return { response: null, failure: 'timeout', requestHost: hostname };
    const requestIdentity = new URL(requestUrl).href;
    if (visited.has(requestIdentity)) return rejected('redirect_loop');
    visited.add(requestIdentity);
    if (platform && tenantId) {
      const previous = visitedTenants.get(platform);
      if (previous && previous !== tenantId && tenants?.[platform] !== tenantId) {
        return rejected('preview_image_tenant_conflict');
      }
      visitedTenants.set(platform, tenantId);
    }
    if (requireAllowedUrl) {
      for (const checkUrl of imageDomainCheckTargets(requestUrl)) {
        try { await requireAllowedUrl(checkUrl); }
        catch (error) {
          if (!(error instanceof HttpError) || !error.message.startsWith('publisher_domain_blocked:')) throw error;
          return rejected('image_domain_blocked', new URL(checkUrl).hostname);
        }
      }
    }
    if (signal.aborted) return { response: null, failure: 'timeout', requestHost: hostname };
    let response: Response;
    try {
      response = await fetcher(requestUrl, {
        method: 'GET', redirect: 'manual', signal, headers: REMOTE_PREVIEW_IMAGE_HEADERS,
      });
    } catch {
      return { response: null, failure: signal.aborted ? 'timeout' : 'failed', requestHost: hostname };
    }
    if (response.redirected) {
      await cancel(response);
      return rejected('unexpected_automatic_redirect');
    }
    hosts.add(hostname);
    if (response.status < 300 || response.status >= 400) {
      if (response.status === 429) {
        await cancel(response);
        return { response: null, failure: 'failed', reasonCode: 'publisher_http_429', requestHost: hostname,
          upstreamStatus: 429 };
      }
      return { response, url: requestUrl, hosts: [...hosts], failure: null };
    }

    const location = response.headers.get('Location');
    await cancel(response);
    if (!REDIRECTS.has(response.status) || !location || location.startsWith('//')) {
      return rejected('invalid_redirect_location');
    }
    if (hop === 3) return rejected('redirect_limit');
    if (/^http:/i.test(location)) return rejected('insecure_redirect');
    const destination = inspectPreviewImageUrl(location, source, requestUrl, tenants);
    if (destination.reason) return rejected(destination.reason, destination.rejectedHost ?? hostname);
    candidate = destination;
  }
}

function isManchesterPresspageImage(url: string, source: StoredPreviewIdentity): boolean {
  // remotePreviewUrl supplies the canonical publisher and tenant-path checks.
  const permitted = remotePreviewUrl(url, source);
  return permitted !== null && new URL(permitted).hostname === 'content.presspage.com';
}

function validRemoteImageSignature(bytes: Uint8Array, contentType: string): boolean {
  if (detectedImageType(bytes) === contentType) return true;
  const matches = (offset: number, value: string) =>
    bytes.length >= offset + value.length && [...value].every((char, index) =>
      bytes[offset + index] === char.charCodeAt(0));
  if (contentType === 'image/gif') return bytes.length >= 13 && (matches(0, 'GIF87a') || matches(0, 'GIF89a'));
  if (contentType === 'image/avif' && bytes.length >= 16 && matches(4, 'ftyp')) {
    const length = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0);
    if (length < 16 || length > bytes.length) return false;
    if (matches(8, 'avif') || matches(8, 'avis')) return true;
    for (let offset = 16; offset < length; offset += 4) {
      if (matches(offset, 'avif') || matches(offset, 'avis')) return true;
    }
  }
  if (contentType === 'image/bmp') return bytes.length >= 26 && matches(0, 'BM');
  if (contentType === 'image/tiff') return bytes.length >= 8 &&
    (matches(0, 'II*\0') || matches(0, 'MM\0*'));
  return false;
}

export async function readRemotePreviewImage(imageUrl: string, source: StoredPreviewIdentity,
  requireAllowedUrl: (url: string) => Promise<void>): Promise<{ bytes: Uint8Array; contentType: string; hosts: string[] }> {
  const controller = new AbortController();
  const { signal } = controller;
  const timeout = setTimeout(() => controller.abort(), 10_000);
  try {
    const result = await fetchRemotePreviewImage(imageUrl, source, signal, fetch, requireAllowedUrl);
    const responseHost = result.failure === null
      ? new URL(result.url).hostname
      : result.requestHost;
    if (signal.aborted || result.failure === 'timeout') {
      if (result.response) await cancel(result.response);
      throw new RemotePreviewImageError(504, 'image_upstream_timeout', responseHost);
    }
    if (result.failure !== null) {
      if (result.failure === 'redirect') {
        throw new RemotePreviewImageError(502, 'image_upstream_redirect', responseHost,
          result.reasonCode, undefined, result.rejectedHost);
      }
      throw new RemotePreviewImageError(502, 'image_upstream_failed', responseHost,
        result.reasonCode, result.upstreamStatus);
    }
    const upstream = result.response;
    if (!upstream.ok) {
      await cancel(upstream);
      throw new RemotePreviewImageError(502, 'image_upstream_failed', responseHost,
        undefined, upstream.status);
    }
    const declared = upstream.headers.get('Content-Type')?.split(';', 1)[0]?.trim().toLowerCase() ?? '';
    const manchesterImage = isManchesterPresspageImage(imageUrl, source) &&
      isManchesterPresspageImage(result.url, source) &&
      isManchesterPresspageImage(upstream.url || result.url, source);
    const binaryJpeg = declared === 'application/octet-stream' && manchesterImage && upstream.status === 200;
    if (!binaryJpeg && !declared.startsWith('image/')) {
      await cancel(upstream);
      throw new RemotePreviewImageError(415, 'invalid_image_content_type', responseHost);
    }
    let bytes: Uint8Array;
    try { bytes = await readBoundedImageResponse(upstream); }
    catch (error) {
      if (signal.aborted) throw new RemotePreviewImageError(504, 'image_upstream_timeout', responseHost);
      if (error instanceof Error && error.message === 'image_too_large') {
        throw new RemotePreviewImageError(413, 'image_too_large', responseHost);
      }
      if (error instanceof Error && error.message === 'image_missing_body') {
        throw new RemotePreviewImageError(502, 'image_upstream_missing_body', responseHost);
      }
      throw new RemotePreviewImageError(502, 'image_upstream_failed', responseHost);
    }
    if (signal.aborted) throw new RemotePreviewImageError(504, 'image_upstream_timeout', responseHost);
    const contentType = binaryJpeg ? 'image/jpeg' : declared;
    if (!validRemoteImageSignature(bytes, contentType) ||
        manchesterImage && contentType === 'image/jpeg' && !validJpegStructure(bytes)) {
      throw new RemotePreviewImageError(415, 'invalid_image_bytes', responseHost);
    }
    return { bytes, contentType, hosts: result.hosts };
  } finally { clearTimeout(timeout); }
}
