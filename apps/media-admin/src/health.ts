import { SourceSchema, loadAuthorRules, type Source } from '@uk-aq-media/core';
import {
  AQN_FEED, scheduledGuardianRouteKeys,
  configuredCawsIndex, CAWS_INDEX_ROUTE_KEY, configuredDsawspIndex,
  DSAWSP_INDEX_ROUTE_KEY, configuredNcasRouteKeys,
  configuredGlobalActionPlanIndex, GLOBAL_ACTION_PLAN_INDEX_ROUTE_KEY, GLOBAL_ACTION_PLAN_SOURCE_KEY,
  CLEAN_AIR_FUND_INDEX_ROUTE_KEY, CLEAN_AIR_FUND_RESOURCES_ROUTE_KEY,
  configuredCleanAirFundIndex, configuredCleanAirFundResources, PUBLISHER_RSS_ROUTES,
  configuredNewsIndexRoute, NEWS_INDEX_SOURCE_KEYS,
  isDeterministicPublisherRssFailure, isPublisherRssWork, isTransientPublisherRssFailure,
  lastClaimedOpenAqPollSlot, nextOpenAqPollSlot, openAqPollPhase, openAqPollSlot, openAqPollWindowIsOpen,
  NORMAL_DISCOVERY_INTERVAL_MS, OPENAQ_POLL_INTERVAL_MS, OPENAQ_ROUTE_KEY, OPENAQ_SOURCE_KEY,
  publisherRssCooldowns,
  validatePublisherRssConfiguration, type PublisherRssConfigurationDiagnostic,
} from '@uk-aq-media/discovery';

const PUBLISHER_RSS_SOURCE_KEYS = new Set<string>(PUBLISHER_RSS_ROUTES.map(route => route.source_key));
// Mirror the explicit source allow-list in media-discovery's scheduler.
// This endpoint is read-only and must never enqueue scans or alter publications.
const DIRECT_SOURCE_KEYS = new Set<string>([
  'air-quality-news', 'the-guardian', 'clean-air-fund',
  'dsawsp', 'communities-against-woodsmoke', 'ncas', GLOBAL_ACTION_PLAN_SOURCE_KEY,
  ...PUBLISHER_RSS_SOURCE_KEYS,
  ...NEWS_INDEX_SOURCE_KEYS,
]);
const DISCOVERY_TOLERANCE_MS = 3 * 60 * 60 * 1000;
const STALE_AFTER_MS = NORMAL_DISCOVERY_INTERVAL_MS + DISCOVERY_TOLERANCE_MS;
const LOG_WINDOW_MS = 45 * 24 * 60 * 60 * 1000;
type SourceRow = { source_key: string; enabled: number; discovery_config_json: string; [key: string]: unknown };
type RunStat = {
  source_key: string; route_key: string; last_attempt_at: string | null;
  last_success_at: string | null; last_failed_at: string | null;
  latest_status: string | null; latest_error_code: string | null;
  last_failed_error_code: string | null; previous_failed_error_code: string | null;
  failures_in_window: number;
};
type HealthRoute = Omit<RunStat, 'previous_failed_error_code'> & {
  status: 'healthy' | 'warning' | 'critical'; reason: string | null;
};
type SocialRow = {
  channel: string; article_id: number; status: string; publication_reason: string;
  last_error_code: string | null; updated_at: string;
};

function ageMs(date: string | null, now: number): number {
  if (!date) return Number.POSITIVE_INFINITY;
  const parsed = Date.parse(date);
  return Number.isFinite(parsed) ? Math.max(0, now - parsed) : Number.POSITIVE_INFINITY;
}

function configuredRoutes(source: Source, guardianAuto: string[]): string[] {
  if (source.source_key === 'air-quality-news') {
    return source.discovery_method === 'rss' &&
      source.discovery_config.url === AQN_FEED && source.canonical_domain === 'airqualitynews.com'
      ? [''] : [];
  }
  if (source.source_key === 'the-guardian') return guardianAuto;
  if (source.source_key === 'clean-air-fund') {
    const routes: string[] = [];
    if (configuredCleanAirFundIndex(source)) routes.push(CLEAN_AIR_FUND_INDEX_ROUTE_KEY);
    if (configuredCleanAirFundResources(source)) routes.push(CLEAN_AIR_FUND_RESOURCES_ROUTE_KEY);
    return routes;
  }
  if (source.source_key === 'dsawsp') {
    return configuredDsawspIndex(source) ? [DSAWSP_INDEX_ROUTE_KEY] : [];
  }
  if (source.source_key === 'communities-against-woodsmoke') {
    return configuredCawsIndex(source) ? [CAWS_INDEX_ROUTE_KEY] : [];
  }
  if (source.source_key === 'ncas') return configuredNcasRouteKeys(source);
  if (source.source_key === GLOBAL_ACTION_PLAN_SOURCE_KEY) {
    return configuredGlobalActionPlanIndex(source) ? [GLOBAL_ACTION_PLAN_INDEX_ROUTE_KEY] : [];
  }
  const newsIndexRoute = configuredNewsIndexRoute(source);
  return newsIndexRoute ? [newsIndexRoute] : [];
}

function sourceConfiguration(raw: SourceRow, guardianRules: Awaited<ReturnType<typeof loadAuthorRules>>): {
  routeKeys: string[];
  diagnostics?: PublisherRssConfigurationDiagnostic[];
  openAqDiscoveryConfig?: unknown;
} {
  const { discovery_config_json, enabled, ...fields } = raw;
  const isPublisherRss = PUBLISHER_RSS_SOURCE_KEYS.has(fields.source_key);
  let discoveryConfig: unknown;
  try { discoveryConfig = JSON.parse(discovery_config_json); }
  catch {
    return isPublisherRss
      ? { routeKeys: [], diagnostics: [{ code: 'invalid_discovery_config_json' }] }
      : { routeKeys: [] };
  }
  const input = { ...fields, enabled: enabled === 1, discovery_config: discoveryConfig };
  if (isPublisherRss) {
    const { routes, diagnostics } = validatePublisherRssConfiguration(input);
    return { routeKeys: routes.map(route => route.route_key), diagnostics,
      ...(fields.source_key === OPENAQ_SOURCE_KEY && routes.some(route => route.route_key === OPENAQ_ROUTE_KEY)
        ? { openAqDiscoveryConfig: discoveryConfig } : {}) };
  }
  const candidate = SourceSchema.safeParse(input);
  if (!candidate.success) return { routeKeys: [] };
  const source = candidate.data;
  return { routeKeys: configuredRoutes(source, source.source_key === 'the-guardian'
    ? scheduledGuardianRouteKeys(source, guardianRules) : []) };
}

function healthForRoute(stat: RunStat | undefined, now: number, staleAfter: number,
  publisherRss: boolean): HealthRoute & { overdue: boolean; last_failure_kind: string | null } {
  const { previous_failed_error_code, ...source } = stat || {
    source_key: '', route_key: '', last_attempt_at: null, last_success_at: null,
    last_failed_at: null, latest_status: null, latest_error_code: null, failures_in_window: 0,
    last_failed_error_code: null, previous_failed_error_code: null,
  };
  const overdue = ageMs(source.last_success_at, now) > staleAfter;
  const attemptAge = ageMs(source.last_attempt_at, now);
  const lastFailureKind = publisherRss && isDeterministicPublisherRssFailure(source.last_failed_error_code)
    ? 'deterministic_validation' : publisherRss && isTransientPublisherRssFailure(source.last_failed_error_code)
      ? 'transient' : source.last_failed_error_code ? 'other' : null;
  let status: HealthRoute['status'] = 'healthy';
  let reason: string | null = null;
  if (!source.last_attempt_at) {
    status = 'critical'; reason = 'no_discovery_runs';
  } else if (lastFailureKind === 'deterministic_validation' &&
      isDeterministicPublisherRssFailure(previous_failed_error_code)) {
    status = overdue ? 'critical' : 'warning'; reason = 'repeated_validation_failure';
  } else if (overdue) {
    status = 'critical';
    reason = publisherRss ? 'discovery_overdue'
      : source.latest_status === 'failed' ? 'repeated_discovery_failure' : 'no_recent_success';
  } else if (source.latest_status === 'failed') {
    status = 'warning';
    reason = lastFailureKind === 'transient' ? 'latest_transient_failure'
      : lastFailureKind === 'deterministic_validation' ? 'latest_validation_failure' : 'latest_run_failed';
  } else if (source.latest_status === 'running' && attemptAge > 20 * 60 * 1000) {
    status = 'warning'; reason = 'stalled_run';
  } else if (source.latest_status === 'skipped') {
    status = 'warning'; reason = 'latest_run_skipped';
  }
  return { ...source, status, reason, overdue, last_failure_kind: lastFailureKind };
}

export async function readMediaHealth(db: D1Database): Promise<unknown> {
  const generatedAt = new Date().toISOString();
  const now = Date.now();
  const start = new Date(now - LOG_WINDOW_MS).toISOString();
  const [sourceData, blueskyData, facebookData, guardianRules, cooldowns] = await Promise.all([
    db.prepare('SELECT source_key, name, canonical_domain, source_type, enabled, ' +
      'publication_policy, review_level, priority, discovery_method, discovery_config_json, ' +
      'content_fetch_policy, ai_content_policy, image_policy, search_index_policy ' +
      'FROM media_sources WHERE enabled = 1 AND retired_at IS NULL')
      .all<SourceRow>(),
    // Resolved or deliberately withdrawn automatic attempts remain in the
    // publication history, but must not count as current operational warnings.
    db.prepare("SELECT 'bluesky' AS channel, p.article_id, p.status, p.publication_reason, " +
      'p.last_error_code, p.updated_at FROM media_bluesky_publications p ' +
      'JOIN media_articles a ON a.id = p.article_id ' +
      "WHERE p.publication_reason = 'auto_approved' AND p.status != 'posted' " +
      "AND NOT (p.status = 'blocked' AND (" +
      "p.last_error_code = 'operator_cancelled' " +
      "OR a.status IN ('hidden', 'rejected') " +
      'OR EXISTS (SELECT 1 FROM media_bluesky_publications posted ' +
      'WHERE posted.article_id = p.article_id AND posted.status = \'posted\' ' +
      'AND posted.post_uri IS NOT NULL))) ' +
      'ORDER BY p.updated_at DESC LIMIT 30').all<SocialRow>(),
    db.prepare("SELECT 'facebook' AS channel, p.article_id, p.status, p.publication_reason, " +
      'p.last_error_code, p.updated_at FROM media_facebook_publications p ' +
      'JOIN media_articles a ON a.id = p.article_id ' +
      "WHERE p.publication_reason = 'auto_approved' AND p.status != 'posted' " +
      "AND NOT (p.status = 'blocked' AND coalesce(p.last_error_code, '') = 'article_not_approved' " +
      "AND a.status IN ('hidden', 'rejected')) " +
      'ORDER BY p.updated_at DESC LIMIT 30').all<SocialRow>(),
    loadAuthorRules(db, 'the-guardian'),
    publisherRssCooldowns(db, now),
  ]);
  const configuredSources = sourceData.results.filter(raw => DIRECT_SOURCE_KEYS.has(raw.source_key))
    .map(raw => {
      const isAuto = raw.publication_policy === 'auto_approve' ||
        raw.source_key === 'the-guardian' &&
          guardianRules.some(rule => rule.publication_policy === 'auto_approve');
      return { raw, isAuto, ...sourceConfiguration(raw, guardianRules) };
    });
  // Only these routes contribute to the response. Keep invalid configurations
  // below even when there is no valid route to query. One JSON binding avoids
  // multiplying D1 statements or bind parameters as configured routes expand.
  const expectedRoutes = configuredSources.flatMap(({ raw, routeKeys }) =>
    routeKeys.map(route => [raw.source_key, route === '' ? null : route]));
  const openAqSource = configuredSources.find(source => source.raw.source_key === OPENAQ_SOURCE_KEY);
  const openAqPhase = openAqPollPhase(openAqSource?.openAqDiscoveryConfig);
  const [claimedOpenAqSlot, runData] = await Promise.all([
    openAqPhase.error ? null : lastClaimedOpenAqPollSlot(db),
    expectedRoutes.length ? db.prepare(`
    WITH expected AS (
      SELECT DISTINCT json_extract(value, '$[0]') AS source_key,
        json_extract(value, '$[1]') AS raw_route_key
      FROM json_each(?)
    ), stats AS (
      SELECT e.source_key, e.raw_route_key,
        max(r.started_at) AS last_attempt_at,
        max(CASE WHEN r.status = 'succeeded' THEN r.started_at END) AS last_success_at,
        max(CASE WHEN r.status = 'failed' THEN r.started_at END) AS last_failed_at,
        sum(CASE WHEN r.status = 'failed' THEN 1 ELSE 0 END) AS failures_in_window
      FROM expected e
      LEFT JOIN media_discovery_runs r ON r.source_key = e.source_key
        AND r.discovery_route_key IS e.raw_route_key AND r.started_at >= ?
      GROUP BY e.source_key, e.raw_route_key
    )
    SELECT s.source_key, coalesce(s.raw_route_key, '') AS route_key,
      s.last_attempt_at, s.last_success_at, s.last_failed_at,
      latest.status AS latest_status, latest.error_code AS latest_error_code,
      failed.error_code AS last_failed_error_code,
      (SELECT r.error_code FROM media_discovery_runs r
        WHERE r.source_key = s.source_key AND r.discovery_route_key IS s.raw_route_key
          AND r.status = 'failed' AND r.started_at > coalesce(s.last_success_at, ?)
          AND (r.started_at, r.id) < (failed.started_at, failed.id)
        ORDER BY r.started_at DESC, r.id DESC LIMIT 1) AS previous_failed_error_code,
      s.failures_in_window
    FROM stats s
    LEFT JOIN media_discovery_runs latest ON latest.id = (
      SELECT r.id FROM media_discovery_runs r
      WHERE r.source_key = s.source_key AND r.discovery_route_key IS s.raw_route_key
        AND r.started_at = s.last_attempt_at
      ORDER BY r.id DESC LIMIT 1
    )
    LEFT JOIN media_discovery_runs failed ON failed.id = (
      SELECT r.id FROM media_discovery_runs r
      WHERE r.source_key = s.source_key AND r.discovery_route_key IS s.raw_route_key
        AND r.started_at = s.last_failed_at AND r.status = 'failed'
      ORDER BY r.id DESC LIMIT 1
    )`).bind(JSON.stringify(expectedRoutes), start, start).all<RunStat>() : null,
  ]);
  // Raw NULL route keys are the schema's representation of the AQN default
  // route; normalise only the output so the existing source/route/time index
  // can serve both the aggregate and deterministic latest-id lookup.
  const stats = new Map(runData?.results.map(r => [r.source_key + ':' + r.route_key, r]));
  const sources = configuredSources.map(({ raw, isAuto, routeKeys, diagnostics }) => {
    const routes = routeKeys.map(route_key => {
      const openAq = raw.source_key === OPENAQ_SOURCE_KEY && route_key === OPENAQ_ROUTE_KEY;
      const interval = openAq ? OPENAQ_POLL_INTERVAL_MS : NORMAL_DISCOVERY_INTERVAL_MS;
      const staleAfter = interval + DISCOVERY_TOLERANCE_MS;
      const cooldown = cooldowns.get(raw.source_key);
      const result = healthForRoute(stats.get(raw.source_key + ':' + route_key), now,
        staleAfter, isPublisherRssWork(raw.source_key, route_key));
      const base = { ...result, source_key: raw.source_key, route_key,
        normal_poll_interval_minutes: interval / 60_000,
        overdue_after_minutes: staleAfter / 60_000, cooldown_until: cooldown ?? null };
      if (!openAq) {
        const earliest = cooldown ? Date.parse(cooldown) : now;
        return { ...base, schedule_state: cooldown ? 'cooldown' : 'scheduled',
          next_eligible_scan_at: new Date(Math.ceil(earliest / interval) * interval).toISOString() };
      }
      if (openAqPhase.error) return { ...base, status: 'critical', reason: openAqPhase.error,
        schedule_state: 'invalid_configuration', next_eligible_scan_at: null };
      const slot = openAqPollSlot(openAqPhase.hour, now);
      const inWindow = openAqPollWindowIsOpen(slot, now);
      const scheduleState = cooldown ? 'cooldown' : !inWindow ? 'not_due'
        : claimedOpenAqSlot !== null && claimedOpenAqSlot >= slot ? 'slot_claimed' : 'eligible';
      const next = nextOpenAqPollSlot(openAqPhase.hour, now, claimedOpenAqSlot, cooldown);
      return { ...base, schedule_state: scheduleState,
        poll_phase_utc: openAqPhase.phase,
        next_eligible_scan_at: new Date(next).toISOString() };
    });
    const invalidConfig = !routeKeys.length;
    return {
      source_key: raw.source_key, name: raw.name,
      publication_policy: raw.publication_policy === 'auto_approve' || raw.publication_policy === 'manual'
        ? raw.publication_policy : null,
      auto_approval: isAuto, status: invalidConfig || routes.some(r => r.status === 'critical')
        ? 'critical' : routes.some(r => r.status === 'warning') ? 'warning' : 'healthy',
      reason: invalidConfig ? 'not_scheduled_configuration_mismatch' : null,
      ...(diagnostics?.length ? { configuration_diagnostics: diagnostics } : {}),
      routes,
    };
  });
  const social = [...blueskyData.results, ...facebookData.results]
    .map(row => ({
      ...row, severity: row.status === 'failed' || row.status === 'unknown_remote_state'
        ? 'critical' : row.status === 'blocked' ? 'warning' :
          ageMs(row.updated_at, now) > STALE_AFTER_MS ? 'warning' : 'healthy',
    })).filter(row => row.severity !== 'healthy');
  return { generated_at: generatedAt, stale_after_minutes: STALE_AFTER_MS / 60000,
    sources, social };
}
