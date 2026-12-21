-- Explicit publisher attribution protection and verified article identity history.
-- No existing article identity or publication name is rewritten by this migration.
ALTER TABLE media_articles ADD COLUMN publisher_name_manual INTEGER NOT NULL DEFAULT 0
  CHECK (publisher_name_manual IN (0, 1));
ALTER TABLE media_articles ADD COLUMN publisher_attribution_source TEXT NOT NULL DEFAULT 'unknown'
  CHECK (publisher_attribution_source IN
    ('unknown', 'configured_source', 'public_article_metadata', 'operator_confirmed', 'unavailable'));
ALTER TABLE media_articles ADD COLUMN identity_manual INTEGER NOT NULL DEFAULT 0
  CHECK (identity_manual IN (0, 1));

CREATE TABLE media_article_identity_correction_previews (
  id TEXT PRIMARY KEY CHECK (length(id) = 36),
  article_id INTEGER NOT NULL REFERENCES media_articles(id),
  request_key TEXT NOT NULL UNIQUE,
  requested_revision INTEGER NOT NULL CHECK (requested_revision >= 0),
  before_json TEXT NOT NULL CHECK (json_valid(before_json)),
  proposed_json TEXT NOT NULL CHECK (json_valid(proposed_json)),
  evidence_json TEXT NOT NULL CHECK (json_valid(evidence_json)),
  status TEXT NOT NULL DEFAULT 'previewed'
    CHECK (status IN ('previewed', 'applied', 'conflicted', 'expired')),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  applied_at TEXT,
  CHECK ((status = 'applied' AND applied_at IS NOT NULL) OR
    (status <> 'applied' AND applied_at IS NULL))
);
CREATE INDEX media_article_identity_correction_article
  ON media_article_identity_correction_previews(article_id, created_at DESC);

CREATE TABLE media_article_identity_aliases (
  canonical_url_hash TEXT PRIMARY KEY CHECK (length(canonical_url_hash) = 64),
  alias_url TEXT NOT NULL,
  article_id INTEGER NOT NULL REFERENCES media_articles(id),
  correction_id TEXT NOT NULL REFERENCES media_article_identity_correction_previews(id),
  alias_type TEXT NOT NULL CHECK (alias_type IN ('superseded_canonical', 'submitted_url')),
  verified_at TEXT NOT NULL
);
CREATE INDEX media_article_identity_alias_article
  ON media_article_identity_aliases(article_id, verified_at DESC);

CREATE TRIGGER media_article_identity_aliases_no_update
BEFORE UPDATE ON media_article_identity_aliases BEGIN
  SELECT RAISE(ABORT, 'article_identity_aliases_are_immutable');
END;
CREATE TRIGGER media_article_identity_aliases_no_delete
BEFORE DELETE ON media_article_identity_aliases BEGIN
  SELECT RAISE(ABORT, 'article_identity_aliases_are_immutable');
END;
CREATE TRIGGER media_article_identity_alias_primary_conflict
BEFORE INSERT ON media_article_identity_aliases
WHEN EXISTS (SELECT 1 FROM media_articles a
  WHERE a.canonical_url_hash = NEW.canonical_url_hash AND a.id <> NEW.article_id)
BEGIN
  SELECT RAISE(ABORT, 'article_identity_alias_conflict');
END;
CREATE TRIGGER media_article_identity_primary_alias_conflict_insert
BEFORE INSERT ON media_articles
WHEN EXISTS (SELECT 1 FROM media_article_identity_aliases alias
  WHERE alias.canonical_url_hash = NEW.canonical_url_hash)
BEGIN
  SELECT RAISE(ABORT, 'article_identity_alias_conflict');
END;
CREATE TRIGGER media_article_identity_primary_alias_conflict_update
BEFORE UPDATE OF canonical_url_hash ON media_articles
WHEN EXISTS (SELECT 1 FROM media_article_identity_aliases alias
  WHERE alias.canonical_url_hash = NEW.canonical_url_hash AND alias.article_id <> NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'article_identity_alias_conflict');
END;

-- Historical URL admission evidence belongs to the article after an identity
-- correction. Keep approval fencing and editorial hold presentation alias-aware.
DROP TRIGGER media_publisher_admission_approval_guard;
DROP VIEW media_publisher_admission_blocked_articles;
CREATE VIEW media_publisher_admission_blocked_articles AS
SELECT DISTINCT a.id FROM media_articles a
LEFT JOIN media_publisher_admission_deferrals d ON
  (d.canonical_url_hash = a.canonical_url_hash OR EXISTS (
    SELECT 1 FROM media_article_identity_aliases alias
    WHERE alias.canonical_url_hash = d.canonical_url_hash AND alias.article_id = a.id))
WHERE (d.canonical_url_hash IS NOT NULL AND d.released_at IS NULL)
  OR ((d.released_at IS NULL OR a.title IS NOT d.released_article_title)
    AND lower(ltrim(a.title)) GLOB 'protected:*' AND length(trim(substr(ltrim(a.title), 11))) > 0)
  OR ((d.released_at IS NULL OR a.published_at IS NOT d.released_article_date) AND (
    (a.published_at GLOB '????-??-??' AND date(a.published_at, '+0 days') = a.published_at
      AND a.published_at > date('now'))
    OR (a.published_at GLOB '????-??-??T*Z' AND julianday(a.published_at) > julianday('now'))
  ));
CREATE TRIGGER media_publisher_admission_approval_guard
  BEFORE UPDATE OF status ON media_articles
  WHEN NEW.status = 'approved' AND OLD.status <> 'approved' AND EXISTS (
    SELECT 1 FROM media_publisher_admission_blocked_articles WHERE id = OLD.id
  )
BEGIN
  SELECT RAISE(ABORT, 'publisher_admission_held');
END;

-- Re-keying a pending legacy record is identity repair, not a new relevance
-- classification request. Preserve its existing evidence and queued state.
DROP TRIGGER media_relevance_reclassify;
CREATE TRIGGER media_relevance_reclassify AFTER UPDATE OF source_key, title, canonical_url, status ON media_articles
WHEN NEW.status = 'pending' AND (OLD.status <> NEW.status OR OLD.source_key <> NEW.source_key
  OR OLD.title <> NEW.title OR OLD.canonical_url <> NEW.canonical_url)
  AND NOT (NEW.identity_manual = 1 AND OLD.identity_manual = 0
    AND NEW.status = OLD.status AND NEW.title = OLD.title
    AND (NEW.source_key <> OLD.source_key OR NEW.canonical_url <> OLD.canonical_url))
BEGIN
  DELETE FROM media_article_relevance_evidence WHERE article_id = NEW.id;
  INSERT INTO media_article_relevance_evidence (article_id) VALUES (NEW.id);
END;
