import { ScanError, scanRetryFromHttpResponse } from './rss';

const TIMEOUT_MS = 15_000;
const MAX_REDIRECTS = 2;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

export async function fetchPublisherIndex(indexUrl: string, fetcher: typeof fetch,
  options: { maxBytes: number; errorPrefix: string; permittedUrl: (url: string) => string | null }): Promise<{ html: string; url: string }> {
  const failure = (code: string, retry?: ReturnType<typeof scanRetryFromHttpResponse>, requestHost?: string) =>
    new ScanError(options.errorPrefix + code, {
      ...(retry ? { retry } : {}), ...(requestHost ? { request_host: requestHost } : {}),
    });
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    let requestUrl = indexUrl;
    let redirects = 0;
    let response: Response;
    for (;;) {
      try {
        response = await fetcher(requestUrl, { redirect: 'manual', signal: controller.signal,
          headers: { Accept: 'text/html,application/xhtml+xml',
            'User-Agent': 'UK-AQ-Media/0.1 (+https://github.com/UK-AQ/uk-aq-media)' } });
      } catch (error) {
        if (error instanceof ScanError) throw error;
        throw failure(controller.signal.aborted ? 'timeout' : 'fetch_failed');
      }
      if (!REDIRECTS.has(response.status)) break;
      const location = response.headers.get('Location')?.trim();
      await response.body?.cancel();
      if (!location || redirects >= MAX_REDIRECTS) {
        throw failure('redirect_rejected');
      }
      let next: string | null = null;
      try { next = options.permittedUrl(new URL(location, requestUrl).href); }
      catch { /* reject */ }
      if (!next) throw failure('redirect_rejected');
      requestUrl = next;
      redirects++;
    }
    if (!options.permittedUrl(requestUrl)) {
      await response.body?.cancel();
      throw failure('route_scope_lost');
    }
    if (!response.ok || !response.body) {
      const retry = scanRetryFromHttpResponse(response);
      const requestHost = new URL(requestUrl).hostname;
      await response.body?.cancel();
      throw failure(`http_${response.status}`, retry, requestHost);
    }
    const contentType = response.headers.get('Content-Type')?.split(';', 1)[0]?.trim().toLowerCase();
    if (contentType !== 'text/html' && contentType !== 'application/xhtml+xml') {
      await response.body.cancel();
      throw failure('not_html');
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });
    let bytes = 0;
    let html = '';
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return { html: html + decoder.decode(), url: requestUrl };
        bytes += value.byteLength;
        if (bytes > options.maxBytes) throw failure('html_too_large');
        html += decoder.decode(value, { stream: true });
      }
    } finally {
      try { await reader.cancel('bounded publisher index read finished'); }
      catch { /* best effort */ }
    }
  } catch (error) {
    if (error instanceof ScanError) throw error;
    throw failure(controller.signal.aborted ? 'timeout' : 'read_failed');
  } finally { clearTimeout(timeout); }
}
