import { PUBLISHER_RSS_ROUTES } from './publisher-rss';
import { readPublisherRetryCooldowns } from './publisher-retry-gate';
import { MAX_FEED_RETRY_SECONDS, ScanError, type ScanRetry } from './rss';

export function isPublisherRssWork(sourceKey: string, routeKey?: string): boolean {
  return PUBLISHER_RSS_ROUTES.some(route =>
    route.source_key === sourceKey && route.route_key === routeKey);
}

export function isDeterministicPublisherRssFailure(code: string | null): boolean {
  return code !== null && ['feed_too_large', 'feed_redirect_rejected',
    'feed_redirect_chain_rejected', 'invalid_rss', 'missing_rss_channel',
    'no_valid_feed_entries'].includes(code);
}

export function isTransientPublisherRssFailure(code: string | null): boolean {
  return code !== null && ['feed_http_429', 'feed_http_522', 'feed_timeout',
    'feed_fetch_failed'].includes(code);
}

/** Keep the three existing retries, with no extra messages or in-Worker sleeps. */
export function publisherRssRetry(sourceKey: string, routeKey: string | undefined,
  error: unknown, attempt: number, now = Date.now()): ScanRetry | undefined {
  if (!isPublisherRssWork(sourceKey, routeKey) || !(error instanceof ScanError) ||
      !error.details.feed || !isTransientPublisherRssFailure(error.code)) return undefined;
  const throttled = error.code === 'feed_http_429';
  const hint = throttled ? error.details.feed.retry_after.delay_seconds : null;
  // No hint: 429 waits 15/30/60 minutes; transient origin/network failures 10/20/40.
  // A short valid hint still waits at least the existing five minutes.
  const exponent = Math.min(2, Math.max(0, Math.floor(attempt) - 1));
  const delaySeconds = Math.min(MAX_FEED_RETRY_SECONDS,
    hint === null ? (throttled ? 900 : 600) * 2 ** exponent : Math.max(300, hint));
  const notBefore = new Date(now + delaySeconds * 1000).toISOString();
  const publisherNotBefore = error.details.feed.retry_after.publisher_not_before ??
    (throttled ? notBefore : undefined);
  return { delaySeconds, notBefore: new Date(now + delaySeconds * 1000).toISOString(),
    ...(publisherNotBefore ? { publisherNotBefore } : {}),
    reason: hint === null ? 'backoff' : 'retry_after' };
}

/** One read per scheduling pass; cooldowns are shared by a publisher's RSS routes. */
export async function publisherRssCooldowns(db: D1Database, now = Date.now()): Promise<Map<string, string>> {
  const keys = [...new Set(PUBLISHER_RSS_ROUTES.map(route => route.source_key))];
  const [{ results }, sources] = await Promise.all([
    db.prepare(`SELECT source_key, max(retry_not_before) AS retry_not_before
    FROM media_discovery_runs WHERE source_key IN (${keys.map(() => '?').join(',')})
      AND retry_not_before > ? GROUP BY source_key`)
    .bind(...keys, new Date(now).toISOString())
    .all<{ source_key: string; retry_not_before: string }>(),
    db.prepare(`SELECT source_key, canonical_domain FROM media_sources
      WHERE source_key IN (${keys.map(() => '?').join(',')})`).bind(...keys)
      .all<{ source_key: string; canonical_domain: string }>(),
  ]);
  const cooldowns = new Map(results.map(row => [row.source_key, row.retry_not_before]));
  const publisherCooldowns = await readPublisherRetryCooldowns(db,
    sources.results.map(row => row.canonical_domain), now);
  for (const source of sources.results) {
    const gated = publisherCooldowns.get(source.canonical_domain.trim().toLowerCase().replace(/^www\./, ''));
    const current = cooldowns.get(source.source_key);
    if (gated && (!current || Date.parse(gated) > Date.parse(current))) cooldowns.set(source.source_key, gated);
  }
  return cooldowns;
}

export type PublisherRssDeliveryGate =
  | { kind: 'superseded'; run_id: string }
  | { kind: 'cooldown'; run_id: string; delaySeconds: number; notBefore: string };

/** Recheck at consumption: work may already have been queued before a 429 arrived. */
export async function publisherRssDeliveryGate(db: D1Database, sourceKey: string,
  routeKey: string | undefined, queuedAt: Date): Promise<PublisherRssDeliveryGate | null> {
  if (!isPublisherRssWork(sourceKey, routeKey)) return null;
  // Only supersede work when the SAME route was fetched successfully after it was enqueued.
  // The earlier failed attempt remains failed; no new successful run is invented.
  const success = await db.prepare(`SELECT id FROM media_discovery_runs
    WHERE source_key = ? AND discovery_route_key = ? AND status = 'succeeded'
      AND started_at >= ? ORDER BY started_at DESC, id DESC LIMIT 1`)
    .bind(sourceKey, routeKey, queuedAt.toISOString()).first<{ id: string }>();
  if (success) return { kind: 'superseded', run_id: success.id };
  const now = Date.now();
  const cooldown = await db.prepare(`SELECT id, retry_not_before FROM media_discovery_runs
    WHERE source_key = ? AND retry_not_before > ?
    ORDER BY retry_not_before DESC LIMIT 1`).bind(sourceKey, new Date(now).toISOString())
    .first<{ id: string; retry_not_before: string }>();
  const source = await db.prepare(`SELECT canonical_domain FROM media_sources WHERE source_key = ?`)
    .bind(sourceKey).first<{ canonical_domain: string }>();
  const publisherCooldown = source?.canonical_domain
    ? (await readPublisherRetryCooldowns(db, [source.canonical_domain], now))
      .get(source.canonical_domain.trim().toLowerCase().replace(/^www\./, '')) ?? null : null;
  const notBefore = [cooldown?.retry_not_before, publisherCooldown]
    .filter((value): value is string => Boolean(value)).sort((a, b) => Date.parse(b) - Date.parse(a))[0];
  return notBefore ? { kind: 'cooldown', run_id: cooldown?.id ?? 'publisher_retry_gate', notBefore,
    delaySeconds: Math.min(MAX_FEED_RETRY_SECONDS,
      Math.max(1, Math.ceil((Date.parse(notBefore) - now) / 1000))) } : null;
}
