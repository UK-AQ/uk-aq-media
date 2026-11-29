-- Canonical publisher observations and their bounded recheck lifecycle.
CREATE TABLE media_publisher_admission_deferrals (
  canonical_url_hash TEXT PRIMARY KEY,
  canonical_url TEXT NOT NULL,
  original_url TEXT NOT NULL,
  source_key TEXT NOT NULL,
  publisher TEXT NOT NULL,
  provider_key TEXT NOT NULL,
  route_key TEXT NOT NULL,
  headline TEXT NOT NULL,
  published_at TEXT,
  future_at TEXT,
  restriction INTEGER NOT NULL CHECK (restriction BETWEEN 0 AND 3),
  provenance_json TEXT NOT NULL DEFAULT '[]',
  categories_json TEXT NOT NULL DEFAULT '[]',
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  next_at TEXT,
  retry_anchor_at TEXT,
  last_checked_at TEXT,
  last_result TEXT,
  listing_signature TEXT,
  outcome TEXT NOT NULL DEFAULT 'deferred',
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  lease_token TEXT,
  lease_until TEXT,
  dispatch_until TEXT,
  released_at TEXT,
  released_article_date TEXT,
  released_article_title TEXT,
  held_article_id INTEGER REFERENCES media_articles(id) ON DELETE SET NULL,
  reconcile_pending INTEGER NOT NULL DEFAULT 0 CHECK (reconcile_pending IN (0, 1))
);

CREATE INDEX media_publisher_admission_due
  ON media_publisher_admission_deferrals(next_at, canonical_url_hash)
  WHERE next_at IS NOT NULL;
CREATE INDEX media_publisher_admission_active
  ON media_publisher_admission_deferrals(canonical_url_hash)
  WHERE released_at IS NULL;
CREATE INDEX media_publisher_admission_outcome
  ON media_publisher_admission_deferrals(outcome, last_checked_at);
CREATE INDEX media_publisher_admission_failures
  ON media_publisher_admission_deferrals(last_checked_at)
  WHERE last_result IN ('failed', 'verification_unavailable');

-- Populate the known case by canonical identity and publisher evidence.
INSERT INTO media_publisher_admission_deferrals
  (canonical_url_hash, canonical_url, original_url, source_key, publisher,
   provider_key, route_key, headline, published_at, future_at, restriction,
   categories_json, first_seen_at, last_seen_at, next_at, retry_anchor_at, held_article_id, outcome)
SELECT canonical_url_hash, canonical_url, original_url, source_key, publisher,
  'publisher_web_index', 'clean-air-fund-resources', title, published_at,
  CASE WHEN published_at GLOB '????-??-??' AND date(published_at) = published_at
       AND published_at > date('now') THEN published_at || 'T00:00:00.000Z' END , 2,
  topics_json, discovered_at, last_seen_at,
  CASE WHEN status <> 'pending' THEN NULL
       WHEN published_at GLOB '????-??-??' AND date(published_at) = published_at
        AND published_at > date('now') THEN published_at || 'T00:00:00.000Z'
       ELSE strftime('%Y-%m-%dT%H:%M:%fZ', 'now') END ,
  CASE WHEN published_at GLOB '????-??-??' AND date(published_at) = published_at
       AND published_at > date('now') THEN published_at || 'T00:00:00.000Z'
       ELSE strftime('%Y-%m-%dT%H:%M:%fZ', 'now') END ,
  id, CASE WHEN status = 'approved' THEN 'approved_anomaly' ELSE 'deferred' END
FROM media_articles
WHERE source_key = 'clean-air-fund'
  AND canonical_url = 'https://cleanairfund.org/resource/three-entry-points-for-donors-new-to-clean-air/'
  AND lower(ltrim(title)) LIKE 'protected:%'
  AND status IN ('pending', 'approved');

-- Check stored positive evidence as well as durable holds. This protects old
-- articles and concurrent editorial edits without backfilling the archive.
CREATE VIEW media_publisher_admission_blocked_articles AS
SELECT a.id FROM media_articles a
LEFT JOIN media_publisher_admission_deferrals d ON d.canonical_url_hash = a.canonical_url_hash
WHERE (d.canonical_url_hash IS NOT NULL AND d.released_at IS NULL)
  OR ((d.released_at IS NULL OR a.title IS NOT d.released_article_title)
    AND lower(ltrim(a.title)) GLOB 'protected:*' AND length(trim(substr(ltrim(a.title), 11))) > 0)
  OR ((d.released_at IS NULL OR a.published_at IS NOT d.released_article_date) AND (
    (a.published_at GLOB '????-??-??' AND date(a.published_at, '+0 days') = a.published_at
      AND a.published_at > date('now'))
    OR (a.published_at GLOB '????-??-??T*Z' AND julianday(a.published_at) > julianday('now'))
  ));

-- An approval writer that misses a concurrent observation cannot create
-- approval events or publication intents for an active hold.
CREATE TRIGGER media_publisher_admission_approval_guard
  BEFORE UPDATE OF status ON media_articles
  WHEN NEW.status = 'approved' AND OLD.status <> 'approved' AND EXISTS (
    SELECT 1 FROM media_publisher_admission_blocked_articles WHERE id = OLD.id
  )
BEGIN
  SELECT RAISE(ABORT, 'publisher_admission_held');
END;
