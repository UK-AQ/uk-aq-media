-- Require the complete original catalogue or the complete already-expanded catalogue.
-- A configuration conflict aborts the migration before any source update.
CREATE TABLE media_guardian_rss_routes_0073_guard (
  validated INTEGER NOT NULL CONSTRAINT guardian_rss_route_config_mismatch CHECK (validated = 1)
);

WITH expected_routes(route_key, url_path, added) AS (
  VALUES
    ('gary-fuller', '/profile/gary-fuller/rss', 0),
    ('damian-carrington', '/profile/damiancarrington/rss', 0),
    ('fiona-harvey', '/profile/fiona-harvey/rss', 0),
    ('guardian-air-pollution', '/environment/air-pollution/rss', 0),
    ('guardian-environment', '/environment/rss', 0),
    ('guardian-pollution', '/environment/pollution/rss', 0),
    ('guardian-uk', '/uk/rss', 0),
    ('guardian-world', '/world/rss', 0),
    ('guardian-climate-crisis', '/environment/climate-crisis/rss', 0),
    ('guardian-science', '/science/rss', 0),
    ('guardian-technology', '/technology/rss', 0),
    ('guardian-heathrow-third-runway', '/environment/heathrow-third-runway/rss', 1),
    ('guardian-heathrow-airport', '/uk-news/heathrow-airport/rss', 1),
    ('gwyntopham', '/profile/gwyntopham/rss', 1)
)
INSERT INTO media_guardian_rss_routes_0073_guard (validated)
SELECT EXISTS (
  SELECT 1 FROM media_sources AS source
  WHERE source.source_key = 'the-guardian'
    AND source.canonical_domain = 'theguardian.com'
    AND source.source_type = 'publisher'
    AND source.discovery_method = 'rss'
    AND source.publication_policy = 'manual' AND source.review_level = 'standard'
    AND source.content_fetch_policy = 'discovery_metadata_only'
    AND source.ai_content_policy = 'metadata_only' AND source.image_policy = 'remote_preview'
    AND json_type(source.discovery_config_json, '$.retain_excerpt') = 'false'
    AND json_type(source.discovery_config_json, '$.routes') = 'array'
    AND json_array_length(source.discovery_config_json, '$.routes') IN (11, 14)
    AND (json_type(source.discovery_config_json, '$.max_items') IS NULL
      OR (json_type(source.discovery_config_json, '$.max_items') = 'integer'
        AND json_extract(source.discovery_config_json, '$.max_items') BETWEEN 1 AND 20))
    AND (
      SELECT count(*) = count(DISTINCT key) FROM json_each(source.discovery_config_json)
      WHERE key IN ('routes', 'retain_excerpt', 'max_items')
    )
    AND NOT EXISTS (
      SELECT 1 FROM json_each(source.discovery_config_json)
      WHERE key NOT IN ('routes', 'retain_excerpt', 'max_items')
    )
    AND (
      SELECT count(DISTINCT expected.route_key)
      FROM json_each(source.discovery_config_json, '$.routes') AS actual
      JOIN expected_routes AS expected ON expected.route_key = json_extract(actual.value, '$.route_key')
      WHERE actual.type = 'object'
        AND json_extract(actual.value, '$.url') = 'https://www.theguardian.com' || expected.url_path
        AND json_type(actual.value, '$.max_items') = 'integer'
        AND json_extract(actual.value, '$.max_items') BETWEEN 1 AND 10
        AND (SELECT count(*) FROM json_each(actual.value)) = 3
        AND (expected.added = 0 OR (
          json_array_length(source.discovery_config_json, '$.routes') = 14
          AND json_extract(actual.value, '$.max_items') = 10))
    ) = json_array_length(source.discovery_config_json, '$.routes')
);

-- Append in place so route order, existing caps and unrelated configuration are preserved.
UPDATE media_sources
SET discovery_config_json = json_insert(discovery_config_json,
    '$.routes[#]', json_object('route_key', 'guardian-heathrow-third-runway',
      'url', 'https://www.theguardian.com/environment/heathrow-third-runway/rss', 'max_items', 10),
    '$.routes[#]', json_object('route_key', 'guardian-heathrow-airport',
      'url', 'https://www.theguardian.com/uk-news/heathrow-airport/rss', 'max_items', 10),
    '$.routes[#]', json_object('route_key', 'gwyntopham',
      'url', 'https://www.theguardian.com/profile/gwyntopham/rss', 'max_items', 10)),
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE source_key = 'the-guardian'
  AND json_array_length(discovery_config_json, '$.routes') = 11;

DROP TABLE media_guardian_rss_routes_0073_guard;
