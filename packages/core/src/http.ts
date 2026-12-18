export class HttpError extends Error {
  constructor(public readonly status: number, message: string,
    public readonly retry?: { delay_seconds: number; not_before: string;
      publisher_not_before?: string; reason: 'retry_after' | 'backoff' }) { super(message); }
}
export function json(value: unknown, status = 200, cache = 'no-store'): Response {
  return Response.json(value, { status, headers: {
    'Cache-Control': cache, 'X-Content-Type-Options': 'nosniff',
  } });
}
export function boundedLimit(url: URL, defaultLimit = 20, maximum = 50): number {
  const raw = url.searchParams.get('limit');
  if (raw === null) return defaultLimit;
  if (!/^\d{1,6}$/.test(raw) || Number(raw) < 1) throw new HttpError(400, 'invalid_limit');
  return Math.min(Number(raw), maximum);
}
export function httpFailure(error: unknown): Response {
  if (error instanceof HttpError) return json({ error: error.message,
    ...(error.retry ? { retry: error.retry } : {}) }, error.status);
  console.error(JSON.stringify({ event: 'media_request_failed' }));
  return json({ error: 'temporarily_unavailable' }, 503);
}
export async function secretMatches(actual: string | null | undefined,
  expected: string | null | undefined): Promise<boolean> {
  if (!actual || !expected || actual.length > 4096) return false;
  const encoder = new TextEncoder();
  const [actualDigest, expectedDigest] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(actual)),
    crypto.subtle.digest('SHA-256', encoder.encode(expected)),
  ]);
  return crypto.subtle.timingSafeEqual(actualDigest, expectedDigest);
}
export async function bearerMatches(request: Request, secret: string | undefined): Promise<boolean> {
  const header = request.headers.get('Authorization');
  if (!header || header.length > 4096 || !header.startsWith('Bearer ')) return false;
  return secretMatches(header.slice(7), secret);
}
