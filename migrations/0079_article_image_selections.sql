-- Article-scoped operator-selected retained image assets. Publisher OG metadata
-- remains in media_articles. A row also records an intentional protected clear.
CREATE TABLE media_article_image_selections (
  article_id INTEGER PRIMARY KEY REFERENCES media_articles(id) ON DELETE CASCADE,
  identity_valid INTEGER NOT NULL DEFAULT 1 CHECK (identity_valid IN (0,1)),
  selection_type TEXT NOT NULL CHECK (selection_type IN (
    'publisher_upload', 'independent_upload', 'protected_clear'
  )),
  object_key TEXT UNIQUE,
  source_image_url TEXT CHECK (source_image_url IS NULL OR length(source_image_url) <= 2048),
  content_sha256 TEXT,
  content_type TEXT CHECK (content_type IS NULL OR
    content_type IN ('image/jpeg', 'image/png', 'image/webp')),
  byte_size INTEGER CHECK (byte_size IS NULL OR byte_size BETWEEN 1 AND 5242880),
  rights_json TEXT CHECK (rights_json IS NULL OR
    (json_valid(rights_json) AND length(rights_json) <= 2048)),
  provenance_json TEXT NOT NULL CHECK (json_valid(provenance_json) AND length(provenance_json) <= 4096),
  selected_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (
    (selection_type = 'protected_clear' AND object_key IS NULL AND source_image_url IS NULL
      AND content_sha256 IS NULL AND content_type IS NULL AND byte_size IS NULL AND rights_json IS NULL)
    OR
    (selection_type <> 'protected_clear' AND object_key IS NOT NULL AND
      content_sha256 IS NOT NULL AND length(content_sha256) = 64 AND
      content_type IS NOT NULL AND byte_size IS NOT NULL)
  ),
  CHECK ((selection_type = 'independent_upload') = (rights_json IS NOT NULL)),
  CHECK (selection_type <> 'independent_upload' OR coalesce(
    json_type(rights_json, '$.permitted_uses.dashboard') = 'true' AND
    json_type(rights_json, '$.permitted_uses.public_website') IN ('true','false') AND
    json_type(rights_json, '$.permitted_uses.social') = 'false' AND
    json_type(rights_json, '$.permitted_uses.email') = 'false' AND
    json_type(rights_json, '$.credit_required') IN ('true','false'), 0))
);

CREATE INDEX media_article_image_selections_type
  ON media_article_image_selections(selection_type, article_id);

-- Explicit choices supersede retained legacy pointers. Preserve physical objects
-- because a concurrent or in-flight writer may reselect the same content key.
CREATE TRIGGER media_image_selection_supersede_legacy_insert
AFTER INSERT ON media_article_image_selections BEGIN
  DELETE FROM media_article_local_images WHERE article_id = NEW.article_id;
END;
CREATE TRIGGER media_image_selection_supersede_legacy_update
AFTER UPDATE ON media_article_image_selections BEGIN
  DELETE FROM media_article_local_images WHERE article_id = NEW.article_id;
END;

-- Selection and publisher identity change in the same D1 transaction. The
-- identity correction event records the previous selection and rights.
CREATE TRIGGER media_image_selection_identity_changed
AFTER UPDATE OF canonical_url, source_key ON media_articles
WHEN OLD.canonical_url IS NOT NEW.canonical_url OR OLD.source_key IS NOT NEW.source_key
BEGIN
  UPDATE media_articles SET og_image_url = NULL, image_platform_provenance = NULL,
    preview_metadata_checked_at = NULL WHERE id = NEW.id;
  DELETE FROM media_article_local_images WHERE article_id = NEW.id;
  INSERT INTO media_article_image_selections
    (article_id, selection_type, provenance_json, selected_at, updated_at)
  VALUES (NEW.id, 'protected_clear',
    json_object('acquisition','identity_revalidation_required','article',NEW.canonical_url,
      'source_key',NEW.source_key), NEW.updated_at, NEW.updated_at)
  ON CONFLICT(article_id) DO UPDATE SET identity_valid=0,
    updated_at=excluded.updated_at;
  -- Retain an uploaded selection's historical bytes identity and rights.
  -- The effective selection view will deny delivery until revalidated.
END;

-- A publisher/source identity change must not transfer uploaded rights,
-- even if a source configuration update changes its canonical domain.
CREATE VIEW media_article_current_image_selections AS
SELECT selected.article_id, selected.selection_type AS stored_selection_type,
  CASE WHEN selected.selection_type='protected_clear' THEN 'protected_clear'
    WHEN EXISTS (SELECT 1 FROM media_source_domain_blocks blocked
      WHERE blocked.blocked=1 AND EXISTS (
          SELECT 1 FROM json_each(json_array(s.canonical_domain,
            lower(substr(substr(a.original_url,instr(a.original_url,'://')+3),1,
              instr(replace(substr(a.original_url,instr(a.original_url,'://')+3),'?','/') || '/','/')-1)),
            json_extract(selected.provenance_json,'$.article_host'),
            json_extract(selected.provenance_json,'$.source_image_host'))) host
        WHERE lower(host.value)=blocked.domain
          OR substr(lower(host.value),-length(blocked.domain)-1)='.' || blocked.domain)
      OR blocked.blocked=1 AND EXISTS (
        SELECT 1 FROM json_each(selected.provenance_json,'$.source_image_hosts') host
        WHERE lower(host.value)=blocked.domain
          OR substr(lower(host.value),-length(blocked.domain)-1)='.' || blocked.domain))
      THEN 'domain_blocked'
    WHEN (selected.identity_valid=1 AND json_extract(selected.provenance_json,'$.article')=a.canonical_url
      AND json_extract(selected.provenance_json,'$.source_key')=a.source_key
      AND json_extract(selected.provenance_json,'$.publisher')=s.canonical_domain)
    THEN selected.selection_type ELSE 'identity_invalidated' END AS selection_type,
  selected.object_key, selected.source_image_url, selected.content_sha256,
  selected.content_type, selected.byte_size, selected.rights_json,
  selected.provenance_json, selected.selected_at, selected.updated_at
FROM media_article_image_selections selected
JOIN media_articles a ON a.id=selected.article_id
JOIN media_sources s ON s.source_key=a.source_key;

CREATE VIEW media_legacy_image_domain_blocked_articles AS
WITH candidate AS (
 SELECT a.id, a.og_image_url, s.canonical_domain,
   lower(substr(substr(a.canonical_url,instr(a.canonical_url,'://')+3),1,instr(replace(substr(a.canonical_url,instr(a.canonical_url,'://')+3),'?','/') || '/','/')-1)) AS article_host,
   lower(substr(substr(a.original_url,instr(a.original_url,'://')+3),1,instr(replace(substr(a.original_url,instr(a.original_url,'://')+3),'?','/') || '/','/')-1)) AS original_host,
   lower(substr(substr(a.og_image_url,instr(a.og_image_url,'://')+3),1,instr(replace(substr(a.og_image_url,instr(a.og_image_url,'://')+3),'?','/') || '/','/')-1)) AS image_host
 FROM media_articles a JOIN media_sources s ON s.source_key=a.source_key
), origins AS (
 SELECT candidate.*, CASE
   WHEN image_host='substackcdn.com' THEN 'substack-post-media.s3.amazonaws.com'
   WHEN image_host IN ('i0.wp.com','i1.wp.com','i2.wp.com','i3.wp.com')
     THEN lower(substr(substr(og_image_url,instr(og_image_url,'://')+3+length(image_host)+1),1,
       instr(substr(og_image_url,instr(og_image_url,'://')+3+length(image_host)+1) || '/','/')-1))
   END AS embedded_host
 FROM candidate
)
SELECT id AS article_id FROM origins
WHERE EXISTS (SELECT 1 FROM media_source_domain_blocks blocked
 WHERE blocked.blocked=1 AND EXISTS (
   SELECT 1 FROM json_each(json_array(canonical_domain,article_host,original_host,image_host,embedded_host)) host
   WHERE lower(host.value)=blocked.domain OR
     substr(lower(host.value),-length(blocked.domain)-1)='.' || blocked.domain));

CREATE VIEW media_dashboard_image_eligible_articles AS
SELECT a.id AS article_id
FROM media_articles a JOIN media_sources s ON s.source_key = a.source_key
LEFT JOIN media_article_current_image_selections selected ON selected.article_id = a.id
LEFT JOIN media_article_local_images li ON li.article_id = a.id
WHERE s.retired_at IS NULL
AND NOT EXISTS (SELECT 1 FROM media_publisher_admission_deferrals d
  WHERE d.released_at IS NULL AND (d.canonical_url_hash=a.canonical_url_hash
    OR d.canonical_url_hash=(SELECT current_article.canonical_url_hash
      FROM media_article_identity_aliases alias JOIN media_articles current_article ON current_article.id=alias.article_id
      WHERE alias.canonical_url_hash=a.canonical_url_hash)
    OR d.canonical_url_hash IN (SELECT canonical_url_hash FROM media_article_identity_aliases WHERE article_id=a.id)))
AND CASE
  WHEN selected.selection_type='publisher_upload' THEN
    a.image_policy='local_copy_permitted' AND s.image_policy='local_copy_permitted'
  WHEN selected.selection_type='independent_upload' THEN
    a.image_policy<>'blocked' AND s.image_policy<>'blocked'
    AND json_type(selected.rights_json,'$.permitted_uses.dashboard')='true'
  WHEN selected.selection_type IS NOT NULL THEN 0
  WHEN EXISTS (SELECT 1 FROM media_legacy_image_domain_blocked_articles blocked WHERE blocked.article_id=a.id) THEN 0
  WHEN a.image_policy='remote_preview' AND s.image_policy='remote_preview' THEN
    a.og_image_url IS NOT NULL OR a.source_key='communities-against-woodsmoke'
  WHEN a.image_policy='local_copy_permitted' AND s.image_policy='local_copy_permitted' THEN
    a.og_image_url IS NOT NULL AND li.source_image_url=a.og_image_url
  ELSE 0 END;

DROP VIEW media_bluesky_thumbnail_eligible_articles;
CREATE VIEW media_bluesky_thumbnail_eligible_articles AS
SELECT a.id AS article_id
FROM media_articles a JOIN media_sources s ON s.source_key=a.source_key
LEFT JOIN media_article_current_image_selections selected ON selected.article_id=a.id
WHERE s.retired_at IS NULL AND NOT EXISTS (SELECT 1 FROM media_publisher_admission_deferrals d
    WHERE d.released_at IS NULL AND (d.canonical_url_hash=a.canonical_url_hash
      OR d.canonical_url_hash=(SELECT current_article.canonical_url_hash
        FROM media_article_identity_aliases alias JOIN media_articles current_article ON current_article.id=alias.article_id
        WHERE alias.canonical_url_hash=a.canonical_url_hash)
      OR d.canonical_url_hash IN (SELECT canonical_url_hash FROM media_article_identity_aliases WHERE article_id=a.id)))
  AND CASE
  WHEN selected.selection_type='publisher_upload' THEN
    a.image_policy='local_copy_permitted' AND s.image_policy='local_copy_permitted'
  WHEN selected.selection_type IS NOT NULL THEN 0
  WHEN EXISTS (SELECT 1 FROM media_legacy_image_domain_blocked_articles blocked WHERE blocked.article_id=a.id) THEN 0
  ELSE a.og_image_url IS NOT NULL AND (
    (a.image_policy='remote_preview' AND s.image_policy='remote_preview') OR
    (a.image_policy='local_copy_permitted' AND s.image_policy='local_copy_permitted'))
  END;

INSERT INTO media_article_image_selections
  (article_id, selection_type, provenance_json, selected_at, updated_at)
SELECT a.id, 'protected_clear',
  json_object('acquisition','historical_protected_clear','article',a.canonical_url,
    'source_key',a.source_key,'event_id',e.id), e.created_at, e.created_at
FROM media_articles a JOIN media_article_events e ON e.id=(
  SELECT max(edit.id) FROM media_article_events edit
  WHERE edit.article_id=a.id AND edit.event_type='edited' AND edit.actor_type='admin'
  AND (edit.event_key GLOB 'admin:image:*' OR (edit.event_key GLOB 'admin:metadata:*' AND (
    json_extract(edit.metadata_json,'$.manual_fields.image')=1 OR
    json_extract(edit.metadata_json,'$.image_provenance.acquisition') IN
      ('operator_confirmed_publisher_url','protected_clear','automatic_selection_restored') OR
    (json_type(edit.metadata_json,'$.after.image')='null' AND json_type(edit.metadata_json,'$.before.image')='text'))))
)
WHERE a.og_image_url IS NULL
  AND coalesce(json_extract(e.metadata_json,'$.image_provenance.acquisition'),'') <> 'automatic_selection_restored'
  AND NOT EXISTS (SELECT 1 FROM media_article_image_selections selected WHERE selected.article_id=a.id);
UPDATE media_public_feed_state SET syndication_dirty=1 WHERE scope='homepage_latest_6';

-- Existing generation authority repairs the snapshot only when these inputs
-- change, so a cached homepage cannot keep advertising revoked image eligibility.
CREATE TRIGGER media_image_domain_block_insert AFTER INSERT ON media_source_domain_blocks
WHEN NEW.blocked=1 BEGIN
  UPDATE media_public_feed_state SET syndication_dirty=1 WHERE scope='homepage_latest_6';
END;
CREATE TRIGGER media_image_domain_block_update AFTER UPDATE OF blocked ON media_source_domain_blocks
WHEN OLD.blocked IS NOT NEW.blocked BEGIN
  UPDATE media_public_feed_state SET syndication_dirty=1 WHERE scope='homepage_latest_6';
END;
CREATE TRIGGER media_image_source_identity_update AFTER UPDATE OF canonical_domain, retired_at, image_policy ON media_sources
WHEN OLD.canonical_domain IS NOT NEW.canonical_domain OR OLD.retired_at IS NOT NEW.retired_at
  OR OLD.image_policy IS NOT NEW.image_policy BEGIN
  UPDATE media_public_feed_state SET syndication_dirty=1 WHERE scope='homepage_latest_6';
END;
CREATE TRIGGER media_image_admission_insert AFTER INSERT ON media_publisher_admission_deferrals
WHEN NEW.released_at IS NULL BEGIN
  UPDATE media_public_feed_state SET syndication_dirty=1 WHERE scope='homepage_latest_6';
END;
CREATE TRIGGER media_image_admission_update AFTER UPDATE OF released_at ON media_publisher_admission_deferrals
WHEN (OLD.released_at IS NULL) <> (NEW.released_at IS NULL) BEGIN
  UPDATE media_public_feed_state SET syndication_dirty=1 WHERE scope='homepage_latest_6';
END;

CREATE TRIGGER media_image_source_domain_revalidate
AFTER UPDATE OF canonical_domain ON media_sources
WHEN OLD.canonical_domain IS NOT NEW.canonical_domain
BEGIN
  INSERT INTO media_article_events
    (article_id,event_key,event_type,actor_type,from_status,to_status,revision,created_at,metadata_json)
  SELECT a.id,'image-source-identity:' || a.id || ':' || (a.revision+1),
    'edited','discovery',a.status,a.status,a.revision+1,NEW.updated_at,
    json_object('operation','image_source_identity_changed','old_domain',OLD.canonical_domain,
      'new_domain',NEW.canonical_domain,'before_selection',selected.selection_type,
      'before_content_sha256',coalesce(selected.content_sha256,li.content_sha256),
      'before_rights',selected.rights_json,'before_provenance',coalesce(selected.provenance_json,a.image_platform_provenance),
      'after_selection','identity_revalidation_required')
  FROM media_articles a
  LEFT JOIN media_article_image_selections selected ON selected.article_id=a.id
  LEFT JOIN media_article_local_images li ON li.article_id=a.id
  WHERE a.source_key=NEW.source_key AND (
    selected.selection_type IN ('publisher_upload','independent_upload')
    OR li.article_id IS NOT NULL
    OR CASE WHEN json_valid(a.image_platform_provenance) THEN json_type(a.image_platform_provenance,'$.operatorExactImage')='object' ELSE 0 END);
  UPDATE media_articles SET revision=revision+1,updated_at=NEW.updated_at
  WHERE source_key=NEW.source_key AND EXISTS (
    SELECT 1 FROM media_article_events e WHERE e.event_key='image-source-identity:' || media_articles.id || ':' || (media_articles.revision+1));
  UPDATE media_article_image_selections SET identity_valid=0,updated_at=NEW.updated_at
  WHERE selection_type IN ('publisher_upload','independent_upload') AND article_id IN (
    SELECT id FROM media_articles WHERE source_key=NEW.source_key);
  INSERT INTO media_article_image_selections
    (article_id,selection_type,provenance_json,selected_at,updated_at)
  SELECT a.id,'protected_clear',json_object('acquisition','identity_revalidation_required',
    'article',a.canonical_url,'source_key',a.source_key,'old_domain',OLD.canonical_domain),
    NEW.updated_at,NEW.updated_at
  FROM media_articles a WHERE a.source_key=NEW.source_key AND (
    EXISTS (SELECT 1 FROM media_article_local_images li WHERE li.article_id=a.id)
    OR CASE WHEN json_valid(a.image_platform_provenance) THEN json_type(a.image_platform_provenance,'$.operatorExactImage')='object' ELSE 0 END)
    AND NOT EXISTS (SELECT 1 FROM media_article_image_selections selected WHERE selected.article_id=a.id);
END;
