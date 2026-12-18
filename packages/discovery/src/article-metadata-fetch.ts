import {
  canonicalizeUrl, HttpError, isAolPublisherDomain, publisherDomains, publisherHttpsUrl, type Source,
} from '@uk-aq-media/core';
import { ScanError, scanRetryFromHttpResponse } from './rss';

type PublisherDomain = Pick<Source, 'source_key' | 'canonical_domain' | 'content_fetch_policy'>;
export type PublisherArticleMetadataTarget = { canonical_url: string; original_url?: string | null };
type MetadataRoute = 'prohibited_redirect' | 'labour_home_preferred_www';
type ArticleVerification = { identity_verified: boolean; public_article_verified: boolean };
type FetchOptions<T> = {
  requireAllowedUrl?: (url: string) => Promise<void>;
  fetcher?: typeof fetch;
  maxRedirects?: number;
  revalidate?: boolean;
  verifyLabourHomePreferred?: (result: T) => ArticleVerification;
};

const TIMEOUT_MS = 10_000;
const MAX_REDIRECTS = 3;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export function revalidatePublisherRequest(init: RequestInit): RequestInit {
  const headers = new Headers(init.headers);
  headers.set('Cache-Control', 'no-cache');
  return { ...init, headers, cache: 'no-store' };
}

function publisherRequestUrl(raw: string, source: PublisherDomain): string | null {
  const permitted = publisherHttpsUrl(raw, source);
  if (!permitted) return null;
  const url = new URL(permitted);
  url.hash = '';
  return url.href;
}

function equivalentHttpsUrl(raw: string, canonical: string, source: PublisherDomain): string | null {
  const permitted = publisherRequestUrl(raw, source);
  if (!permitted) return null;
  try { return canonicalizeUrl(permitted, source) === canonical ? permitted : null; }
  catch { return null; }
}

function recoveryUrl(requestUrl: string, destination: URL, canonical: string,
  source: PublisherDomain): string | null {
  if (destination.protocol !== 'http:' || destination.username || destination.password || destination.port) {
    return null;
  }
  const requested = new URL(requestUrl);
  if (destination.pathname !== requested.pathname || destination.search !== requested.search ||
      !publisherDomains(source).some(domain => requested.hostname === domain && destination.hostname === `www.${domain}` ||
        requested.hostname === `www.${domain}` && destination.hostname === domain)) return null;
  const https = new URL(destination);
  https.protocol = 'https:';
  return equivalentHttpsUrl(https.href, canonical, source);
}

function redirectRejection(destination: URL, source: PublisherDomain): string {
  if (destination.username || destination.password) return 'credentials';
  if (destination.port) return 'custom_port';
  if (destination.protocol === 'http:') return 'http_scheme';
  if (destination.protocol !== 'https:') return 'unsupported_scheme';
  return publisherDomains(source).some(domain => destination.hostname === domain ||
    destination.hostname.endsWith(`.${domain}`)) ? 'invalid_https_url' : 'off_publisher';
}

function domainBlocked(error: unknown): boolean {
  return error instanceof HttpError && error.message.startsWith('publisher_domain_blocked:');
}

async function cancelBody(response: Response): Promise<void> {
  try { await response.body?.cancel(); } catch { /* best effort */ }
}

export async function fetchPublisherArticleMetadata<T>(target: PublisherArticleMetadataTarget,
  source: PublisherDomain, read: (response: Response, url: string, signal: AbortSignal,
    route: MetadataRoute | undefined, requestedUrl: string, onReadComplete?: () => void) => Promise<T>,
  options: FetchOptions<T> = {}): Promise<T> {
  if (isAolPublisherDomain(source)) {
    throw new ScanError('article_head_not_permitted');
  }
  const canonical = publisherRequestUrl(target.canonical_url, source);
  if (!canonical) throw new ScanError('invalid_article_head_url');
  const original = target.original_url && equivalentHttpsUrl(target.original_url, target.canonical_url, source);
  const { requireAllowedUrl, fetcher = fetch } = options;
  const maxRedirects = Math.min(options.maxRedirects ?? MAX_REDIRECTS, MAX_REDIRECTS);
  const controller = new AbortController();
  const signal = controller.signal;
  const timeout = setTimeout(() => controller.abort(), TIMEOUT_MS);
  let requestUrl = original || canonical;
  let requestedUrl = requestUrl;
  let redirects = 0;
  let recovery: { from_host: string; https_host: string; attempted: boolean;
    code: string; reason: string } | undefined;
  const selected = new URL(requestUrl);
  const labourHome = Boolean(options.verifyLabourHomePreferred) && publisherDomains(source)[0] === 'labourhome.co.uk';
  const labourHomePreferred = labourHome && selected.hostname === 'labourhome.co.uk' && selected.pathname !== '/';
  const startedAt = performance.now();
  let stage: 'domain_admission' | 'headers' | 'body' | 'verification' = 'domain_admission';
  let status: number | undefined;
  let verification: ArticleVerification | undefined;
  const logPreferred = (event: 'selected' | 'attempt' | 'headers' | 'finished',
    outcome?: 'verified' | 'timeout' | 'failed', code?: string): void => {
    console.info('article_metadata_labour_home_preferred', {
      event, from_host: 'labourhome.co.uk', https_host: 'www.labourhome.co.uk',
      stage, http_status: status, elapsed_ms: Math.round(performance.now() - startedAt), outcome, code,
      ...verification,
    });
  };
  const rejectRedirect = (code: string, reason: string): never => {
    console.info('article_metadata_redirect', { code, reason, recovery_attempted: false, recovery_succeeded: false });
    throw new ScanError(code);
  };
  try {
    if (labourHomePreferred) {
      logPreferred('selected');
      if (!equivalentHttpsUrl(requestUrl, target.canonical_url, source)) throw new ScanError('invalid_article_head_url');
      selected.hostname = 'www.labourhome.co.uk';
      const preferred = equivalentHttpsUrl(selected.href, target.canonical_url, source);
      if (!preferred) throw new ScanError('invalid_article_head_url');
      // Apply domain admission to the selected apex before admitting the derived www target.
      await requireAllowedUrl?.(requestUrl);
      requestUrl = preferred;
    }
    for (;;) {
      try { await requireAllowedUrl?.(requestUrl); }
      catch (error) {
        if (domainBlocked(error)) {
          if (!labourHome && redirects === 0 && !recovery && requestUrl !== canonical) {
            requestUrl = canonical;
            requestedUrl = canonical;
            continue;
          }
          if (redirects > 0 && !recovery) console.info('article_metadata_redirect', {
            code: 'publisher_domain_blocked', reason: 'publisher_domain_blocked',
            recovery_attempted: false, recovery_succeeded: false,
          });
        }
        throw error;
      }
      if (signal.aborted) throw new ScanError('article_head_timeout');
      if (recovery) recovery.attempted = true;
      let response: Response;
      try {
        const init = { method: 'GET', redirect: 'manual', signal,
          headers: { Accept: 'text/html,application/xhtml+xml',
            'User-Agent': 'UK-AQ-Media/0.1 (+https://github.com/TEST-uk-aq/uk-aq-media)' } } as const;
        if (labourHomePreferred) {
          stage = 'headers';
          logPreferred('attempt');
        }
        response = await fetcher(requestUrl, options.revalidate ? revalidatePublisherRequest(init) : init);
      } catch {
        throw new ScanError(signal.aborted ? 'article_head_timeout' : 'article_head_fetch_failed');
      }
      if (labourHomePreferred) {
        status = response.status;
        logPreferred('headers');
      }
      if (response.status < 300 || response.status >= 400) {
        if (!response.ok) {
          const retry = scanRetryFromHttpResponse(response);
          const requestHost = new URL(requestUrl).hostname;
          await cancelBody(response);
          throw new ScanError(`article_head_http_${response.status}`, {
            ...(retry ? { retry } : {}), request_host: requestHost,
          });
        }
        const challenge = response.headers.get('cf-mitigated')?.toLowerCase() === 'challenge';
        if (((options.revalidate || labourHomePreferred) && challenge) ||
            (labourHomePreferred && response.headers.has('WWW-Authenticate'))) {
          await cancelBody(response);
          throw new ScanError('article_head_access_challenge');
        }
        const type = response.headers.get('Content-Type')?.split(';', 1)[0]?.trim().toLowerCase();
        if (type !== 'text/html' && type !== 'application/xhtml+xml') {
          await cancelBody(response);
          throw new ScanError('article_head_not_html');
        }
        const route = labourHomePreferred ? 'labour_home_preferred_www' : recovery ? 'prohibited_redirect' : undefined;
        if (labourHomePreferred) stage = 'body';
        const result = await read(response, requestUrl, signal, route, requestedUrl,
          labourHomePreferred ? () => { stage = 'verification'; } : undefined);
        if (labourHomePreferred) {
          if (signal.aborted) throw new ScanError('article_head_timeout');
          verification = options.verifyLabourHomePreferred?.(result);
          if (!verification?.identity_verified || !verification.public_article_verified) {
            throw new ScanError('article_head_preferred_unverified');
          }
          logPreferred('finished', 'verified');
        }
        if (recovery) console.info('article_metadata_redirect', {
          code: recovery.code, reason: recovery.reason,
          from_host: recovery.from_host, https_host: recovery.https_host,
          recovery_attempted: true, recovery_succeeded: true,
        });
        return result;
      }

      await cancelBody(response);
      if (labourHomePreferred) throw new ScanError('article_head_redirect_not_permitted');
      // The alternate is one direct HTTPS request. It never starts another redirect chain.
      if (recovery) throw new ScanError('article_head_recovery_redirect');
      if (!REDIRECT_STATUSES.has(response.status)) {
        rejectRedirect('article_head_redirect_unsupported', 'unsupported_status');
      }
      if (redirects >= maxRedirects) rejectRedirect('article_head_redirect_limit', 'redirect_limit');
      const location = response.headers.get('Location')?.trim();
      if (!location) return rejectRedirect('article_head_redirect_missing_location', 'missing_location');
      let destination: URL;
      try { destination = new URL(location, requestUrl); }
      catch { return rejectRedirect('article_head_redirect_malformed_location', 'malformed_location'); }
      const permitted = publisherRequestUrl(destination.href, source);
      if (permitted) {
        requestUrl = permitted;
        redirects++;
        continue;
      }
      const rejectedRedirect = redirectRejection(destination, source);
      const alternate = recoveryUrl(requestUrl, destination, target.canonical_url, source);
      if (!alternate) return rejectRedirect('article_head_redirect_not_permitted', rejectedRedirect);
      recovery = { code: 'article_head_redirect_not_permitted', reason: rejectedRedirect,
        from_host: new URL(requestUrl).hostname, https_host: new URL(alternate).hostname, attempted: false };
      requestUrl = alternate;
    }
  } catch (error) {
    if (labourHomePreferred) {
      const code = domainBlocked(error) ? 'publisher_domain_blocked'
        : signal.aborted ? 'article_head_timeout'
        : error instanceof ScanError ? error.code : 'article_head_preferred_failed';
      logPreferred('finished', code === 'article_head_timeout' ? 'timeout' : 'failed', code);
      if (code === 'article_head_timeout') throw new ScanError(code);
      throw error;
    }
    if (!recovery) throw error;
    console.info('article_metadata_redirect', {
      code: recovery.code, reason: recovery.reason,
      from_host: recovery.from_host, https_host: recovery.https_host,
      recovery_attempted: recovery.attempted, recovery_succeeded: false,
      recovery_error: error instanceof ScanError ? error.code
        : domainBlocked(error) ? 'publisher_domain_blocked' : 'article_head_recovery_failed',
    });
    throw new ScanError(recovery.code);
  } finally { clearTimeout(timeout); }
}
