import { ScanError } from './rss';

export const PUBLISHER_RETRY_GATE_LEASE_MS = 5 * 60_000;
const MAX_COOLDOWN_ROWS_TO_PRUNE = 50;

export function publisherGateDomain(domain: string): string {
  return domain.trim().toLowerCase().replace(/^www\./, '');
}

export async function prunePublisherRetryGates(db: D1Database, now = Date.now()): Promise<void> {
  const at = new Date(now).toISOString();
  await db.prepare(`DELETE FROM media_publisher_retry_gates WHERE canonical_domain IN (
    SELECT canonical_domain FROM media_publisher_retry_gates
    WHERE (next_allowed_at IS NULL OR next_allowed_at <= ?)
      AND (lease_token IS NULL OR lease_until <= ?)
    ORDER BY COALESCE(lease_until, next_allowed_at, '') LIMIT ?
  )`).bind(at, at, MAX_COOLDOWN_ROWS_TO_PRUNE).run();
}

export async function acquirePublisherRetryGate(db: D1Database, domain: string, token: string,
  now = Date.now()): Promise<{ acquired: true } | { acquired: false; nextAt: string }> {
  await prunePublisherRetryGates(db, now);
  const canonicalDomain = publisherGateDomain(domain);
  const at = new Date(now).toISOString();
  const leaseUntil = new Date(now + PUBLISHER_RETRY_GATE_LEASE_MS).toISOString();
  const acquired = await db.prepare(`INSERT INTO media_publisher_retry_gates
    (canonical_domain, next_allowed_at, lease_token, lease_until) VALUES (?, NULL, ?, ?)
    ON CONFLICT(canonical_domain) DO UPDATE SET lease_token = excluded.lease_token,
      lease_until = excluded.lease_until
    WHERE (media_publisher_retry_gates.next_allowed_at IS NULL OR
        media_publisher_retry_gates.next_allowed_at <= ?)
      AND (media_publisher_retry_gates.lease_token IS NULL OR
        media_publisher_retry_gates.lease_until <= ?)
    RETURNING canonical_domain`).bind(canonicalDomain, token, leaseUntil, at, at)
    .first<{ canonical_domain: string }>();
  if (acquired) return { acquired: true };
  const gate = await db.prepare(`SELECT next_allowed_at, lease_until
    FROM media_publisher_retry_gates WHERE canonical_domain = ?`)
    .bind(canonicalDomain).first<{ next_allowed_at: string | null; lease_until: string | null }>();
  const future = [gate?.next_allowed_at, gate?.lease_until]
    .filter((value): value is string => Boolean(value) && Date.parse(value!) > now)
    .map(value => Date.parse(value));
  return { acquired: false, nextAt: future.length
    ? new Date(Math.min(...future)).toISOString() : new Date(now + 60_000).toISOString() };
}

export async function releasePublisherRetryGate(db: D1Database, domain: string, token: string,
  publisherNotBefore: string | null): Promise<void> {
  const canonicalDomain = publisherGateDomain(domain);
  const parsed = publisherNotBefore ? Date.parse(publisherNotBefore) : NaN;
  if (Number.isFinite(parsed) && parsed > Date.now()) {
    await db.prepare(`UPDATE media_publisher_retry_gates SET next_allowed_at =
      CASE WHEN next_allowed_at IS NULL OR next_allowed_at < ? THEN ? ELSE next_allowed_at END,
      lease_token = NULL, lease_until = NULL WHERE canonical_domain = ? AND lease_token = ?`)
      .bind(new Date(parsed).toISOString(), new Date(parsed).toISOString(), canonicalDomain, token).run();
    return;
  }
  const at = new Date().toISOString();
  await db.prepare(`UPDATE media_publisher_retry_gates SET lease_token = NULL, lease_until = NULL
    WHERE canonical_domain = ? AND lease_token = ? AND next_allowed_at > ?`)
    .bind(canonicalDomain, token, at).run();
  await db.prepare(`DELETE FROM media_publisher_retry_gates
    WHERE canonical_domain = ? AND lease_token = ? AND
      (next_allowed_at IS NULL OR next_allowed_at <= ?)`)
    .bind(canonicalDomain, token, at).run();
}

export async function persistPublisherRetryCooldown(db: D1Database, domain: string,
  publisherNotBefore: string, now = Date.now()): Promise<void> {
  const parsed = Date.parse(publisherNotBefore);
  if (!Number.isFinite(parsed) || parsed <= now) return;
  const deadline = new Date(parsed).toISOString();
  await db.prepare(`INSERT INTO media_publisher_retry_gates
    (canonical_domain, next_allowed_at, lease_token, lease_until) VALUES (?, ?, NULL, NULL)
    ON CONFLICT(canonical_domain) DO UPDATE SET next_allowed_at =
      CASE WHEN media_publisher_retry_gates.next_allowed_at IS NULL OR
        media_publisher_retry_gates.next_allowed_at < excluded.next_allowed_at
      THEN excluded.next_allowed_at ELSE media_publisher_retry_gates.next_allowed_at END`)
    .bind(publisherGateDomain(domain), deadline).run();
}

export async function readPublisherRetryCooldowns(db: D1Database, domains: string[], now = Date.now()):
Promise<Map<string, string>> {
  const canonicalDomains = [...new Set(domains.map(publisherGateDomain))];
  if (!canonicalDomains.length) return new Map();
  await prunePublisherRetryGates(db, now);
  const { results } = await db.prepare(`SELECT canonical_domain, next_allowed_at
    FROM media_publisher_retry_gates WHERE canonical_domain IN (${canonicalDomains.map(() => '?').join(',')})
      AND next_allowed_at > ?`).bind(...canonicalDomains, new Date(now).toISOString())
    .all<{ canonical_domain: string; next_allowed_at: string }>();
  return new Map(results.map(row => [row.canonical_domain, row.next_allowed_at]));
}

export async function withPublisherRetryGate<T>(db: D1Database, domain: string,
  operation: () => Promise<T>, now = Date.now()): Promise<T> {
  const token = crypto.randomUUID();
  const gate = await acquirePublisherRetryGate(db, domain, token, now);
  if (!gate.acquired) {
    const delaySeconds = Math.max(1, Math.ceil((Date.parse(gate.nextAt) - now) / 1000));
    throw new ScanError('publisher_retry_cooldown', { retry: {
      delaySeconds, notBefore: gate.nextAt, publisherNotBefore: gate.nextAt, reason: 'retry_after',
    } });
  }
  let publisherNotBefore: string | null = null;
  try {
    const result = await operation();
    if (result !== null && typeof result === 'object' && 'retry' in result) {
      const retry = (result as { retry?: { notBefore?: string; publisherNotBefore?: string } }).retry;
      publisherNotBefore = retry?.publisherNotBefore ?? retry?.notBefore ?? null;
    }
    return result;
  } catch (error) {
    const retry = error instanceof ScanError ? error.details.retry : undefined;
    publisherNotBefore = retry?.publisherNotBefore ?? retry?.notBefore ?? null;
    throw error;
  } finally {
    await releasePublisherRetryGate(db, domain, token, publisherNotBefore);
  }
}
