-- Register the verified first pages with manual publication by default.
INSERT INTO media_sources
  (source_key, name, canonical_domain, source_type, enabled, publication_policy,
   review_level, priority, discovery_method, discovery_config_json, content_fetch_policy,
   ai_content_policy, image_policy, search_index_policy)
VALUES
  ('kings-college-london', 'King''s College London', 'kcl.ac.uk', 'publisher',
   1, 'manual', 'standard', 50, 'sitemap',
   '{"routes":[{"route_key":"kings-college-london-news","url":"https://www.kcl.ac.uk/news/search","max_items":20}],"retain_excerpt":false}',
   'discovery_metadata_only', 'disabled', 'remote_preview', 'metadata_only'),
  ('uk100', 'UK100', 'uk100.org', 'publisher',
   1, 'manual', 'standard', 50, 'sitemap',
   '{"routes":[{"route_key":"uk100-press-releases","url":"https://www.uk100.org/latest-updates/press-releases","max_items":20}],"retain_excerpt":false}',
   'discovery_metadata_only', 'disabled', 'remote_preview', 'metadata_only')
ON CONFLICT(source_key) DO NOTHING;

-- Move only existing articles with the verified host and permalink shape,
-- conservative source policies, and no durable admission record. The head-only
-- legacy policy retains the same bounded presentation lookup via remote_preview.
-- Keep source rows and their history available for other content and dependencies.
CREATE VIEW media_0071_news_source_moves AS
WITH publishers(target_key, domain, path_prefix, route_key, listing_url) AS (
  VALUES ('kings-college-london', 'kcl.ac.uk', '/news/',
    'kings-college-london-news', 'https://www.kcl.ac.uk/news/search'),
    ('uk100', 'uk100.org', '/press-releases/',
      'uk100-press-releases', 'https://www.uk100.org/latest-updates/press-releases')
), candidates AS (
  SELECT a.id, a.source_key AS old_key, p.target_key,
    substr(a.canonical_url, length('https://' || p.domain || p.path_prefix) + 1) AS canonical_tail,
    substr(a.original_url, instr(substr(a.original_url, 9), '/') + 8 + length(p.path_prefix)) AS original_tail
  FROM publishers p
  JOIN media_sources target ON target.source_key = p.target_key AND target.canonical_domain = p.domain
  JOIN media_sources legacy ON legacy.canonical_domain IN (p.domain, 'www.' || p.domain)
  JOIN media_articles a ON a.source_key = legacy.source_key
  WHERE target.enabled = 1 AND target.source_type = 'publisher' AND target.retired_at IS NULL
    AND target.discovery_method = 'sitemap' AND target.publication_policy = 'manual'
    AND json_array_length(target.discovery_config_json, '$.routes') = 1
    AND json_extract(target.discovery_config_json, '$.routes[0].route_key') = p.route_key
    AND json_extract(target.discovery_config_json, '$.routes[0].url') = p.listing_url
    AND json_extract(target.discovery_config_json, '$.routes[0].max_items') = 20
    AND target.content_fetch_policy = 'discovery_metadata_only'
    AND target.ai_content_policy = 'disabled' AND target.review_text_scan_policy = 'disabled'
    AND target.image_policy = 'remote_preview' AND target.search_index_policy = 'metadata_only'
    AND legacy.source_type = 'publisher' AND legacy.enabled = 0 AND legacy.retired_at IS NULL
    AND legacy.publication_policy = 'manual' AND legacy.discovery_method = 'deferred'
    AND json(legacy.discovery_config_json) = '{"retain_excerpt":false}'
    AND legacy.content_fetch_policy IN ('discovery_metadata_only', 'article_head_allowed')
    AND legacy.ai_content_policy = 'disabled' AND legacy.review_text_scan_policy = 'disabled'
    AND legacy.image_policy = 'remote_preview' AND legacy.search_index_policy = 'metadata_only'
    AND (legacy.source_key GLOB 'manual-*' OR legacy.source_key GLOB 'discovered-publisher-*')
    AND a.canonical_url GLOB ('https://' || p.domain || p.path_prefix || '*')
    AND (a.original_url GLOB ('https://' || p.domain || p.path_prefix || '*')
      OR a.original_url GLOB ('https://www.' || p.domain || p.path_prefix || '*'))
    AND NOT EXISTS (SELECT 1 FROM media_publisher_admission_deferrals d
      WHERE d.canonical_url_hash = a.canonical_url_hash)
    AND NOT EXISTS (SELECT 1 FROM media_author_rules ar WHERE ar.source_key = legacy.source_key)
    AND NOT EXISTS (SELECT 1 FROM media_source_social_accounts sa WHERE sa.source_key = legacy.source_key)
    AND NOT EXISTS (SELECT 1 FROM media_author_rules ar WHERE ar.source_key = target.source_key)
    AND NOT EXISTS (SELECT 1 FROM media_source_social_accounts sa WHERE sa.source_key = target.source_key)
), slugs AS (
  SELECT id, old_key, target_key,
    substr(canonical_tail, 1, instr(canonical_tail || '?', '?') - 1) AS slug,
    substr(original_tail, 1, instr(original_tail || '?', '?') - 1) AS original_slug
  FROM candidates
)
SELECT id, old_key, target_key
FROM slugs
WHERE slug = original_slug AND slug GLOB '[a-z0-9]*' AND substr(slug, -1) GLOB '[a-z0-9]'
  AND slug NOT GLOB '*--*'
  AND (
    (target_key = 'kings-college-london' AND slug NOT GLOB '*[^a-z0-9.-]*'
      AND slug NOT GLOB '*..*' AND slug NOT GLOB '*.-*' AND slug NOT GLOB '*-.*'
      AND slug NOT IN ('search', 'kings-news', 'contactus', 'spotlight'))
    OR (target_key = 'uk100' AND slug NOT GLOB '*[^a-z0-9-]*')
  );

-- Keep evidence keys aligned with the owner used by admission rechecks.
UPDATE media_article_discovery_evidence AS e
SET source_key = moves.target_key
FROM media_0071_news_source_moves moves
WHERE e.article_id = moves.id AND e.source_key = moves.old_key;

UPDATE media_article_search_terms AS t
SET source_key = moves.target_key
FROM media_0071_news_source_moves moves
WHERE t.article_id = moves.id AND t.source_key = moves.old_key;

UPDATE media_articles AS a
SET source_key = moves.target_key
FROM media_0071_news_source_moves moves
WHERE a.id = moves.id AND a.source_key = moves.old_key;

DROP VIEW media_0071_news_source_moves;
