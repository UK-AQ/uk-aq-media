// Operator-only D1 configuration. Uses the same account, database and token as Media deployment.
const [mode, phase, ...extra] = process.argv.slice(2);
const validPhase = value => value === '00' || value === '02' || value === '04';
if (extra.length || !(mode === 'read' && phase === undefined || mode === 'set' && validPhase(phase))) {
  throw new Error('Usage: node scripts/configure-openaq-poll-phase.mjs read|set <00|02|04> (read takes no value)');
}

await import('./verify-media-d1.mjs');
const { CLOUDFLARE_ACCOUNT_ID: account, UK_AQ_MEDIA_CFLARE_D1DB_ID: database,
  CLOUDFLARE_API_TOKEN: token } = process.env;
const queryUrl = 'https://api.cloudflare.com/client/v4/accounts/' +
  account + '/d1/database/' + database + '/query';

// Verify the exact route and reject duplicate route keys, including duplicates
// with a different feed URL. Use the array position from D1 to preserve other routes.
const target = `WITH matching_route AS (
  SELECT route.fullkey || '.poll_phase_utc' AS phase_path,
    json_extract(s.discovery_config_json, route.fullkey || '.url') AS url,
    json_extract(s.discovery_config_json, route.fullkey || '.max_items') AS max_items
  FROM media_sources s, json_each(s.discovery_config_json, '$.routes') route
  WHERE s.source_key = 'openaq' AND s.retired_at IS NULL
    AND s.source_type = 'publisher' AND s.discovery_method = 'rss'
    AND s.canonical_domain = 'openaq.medium.com'
    AND json_type(s.discovery_config_json, '$.routes') = 'array' AND route.type = 'object'
    AND json_extract(s.discovery_config_json, route.fullkey || '.route_key') = 'openaq-medium'
), verified_route AS (
  SELECT phase_path, url, max_items FROM matching_route
  WHERE url = 'https://openaq.medium.com/feed' AND max_items = 20
    AND (SELECT count(*) FROM matching_route) = 1
)`;

const readSql = `${target}
SELECT s.source_key, 'openaq-medium' AS route_key, route.url, route.max_items,
  json_extract(s.discovery_config_json, route.phase_path) AS poll_phase_utc,
  json_type(s.discovery_config_json, route.phase_path) AS phase_type
FROM media_sources s, verified_route route WHERE s.source_key = 'openaq'`;

const updateSql = `${target}
UPDATE media_sources
SET discovery_config_json = json_set(discovery_config_json,
  (SELECT phase_path FROM verified_route), ?1)
WHERE source_key = 'openaq' AND EXISTS (SELECT 1 FROM verified_route)
  AND json_extract(discovery_config_json, (SELECT phase_path FROM verified_route)) IS NOT ?1`;

async function query(sql, params = []) {
  let response;
  let body;
  try {
    response = await fetch(queryUrl, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sql, params }),
      signal: AbortSignal.timeout(15000),
    });
    body = await response.json();
  } catch {
    throw new Error('Unable to confirm the D1 query result. Run read to check the stored phase.');
  }
  const result = body?.result?.[0];
  if (!response.ok || body?.success !== true || result?.success !== true || !Array.isArray(result.results)) {
    throw new Error('D1 query failed (HTTP ' + response.status + ').');
  }
  return result.results;
}

async function readPhase() {
  const rows = await query(readSql);
  if (rows.length !== 1) throw new Error('Expected one active OpenAQ publisher with the exact RSS route.');
  return rows[0];
}

let current = await readPhase();
if (mode === 'set') {
  await query(updateSql, [phase]);
  current = await readPhase();
  if (current.phase_type !== 'text' || current.poll_phase_utc !== phase) {
    throw new Error('OpenAQ polling phase read-back did not match the requested value.');
  }
}
const { phase_type, poll_phase_utc, ...route } = current;
const phaseState = phase_type === 'text' && validPhase(poll_phase_utc) ? 'valid'
  : phase_type === null ? 'missing' : 'invalid';
console.log(JSON.stringify({ account_id: account, database_id: database, ...route,
  poll_phase_utc: phaseState === 'valid' ? poll_phase_utc : null, phase_state: phaseState }));
