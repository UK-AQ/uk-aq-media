-- Derived editorial workflow only. Deployment does not populate metadata, activate
-- prospective rules or change any article status.
CREATE INDEX media_syndication_pending_diagnostics ON media_articles(id)
  WHERE status = 'pending';

CREATE INDEX media_syndication_review_pairs
  ON media_syndication_reviews(group_id, article_id, representative_article_id, epoch);
CREATE INDEX media_syndication_review_resets
  ON media_syndication_events(group_id, revision DESC) WHERE action = 'reset';

-- A different-reporting decision applies to its reviewed pair. Selecting a
-- different public representative does not undo that pair's decision.
CREATE VIEW media_syndication_different_reporting AS
SELECT r.group_id, r.article_id
FROM media_syndication_reviews r
WHERE r.classification = 'not_duplicate'
  AND r.epoch >= coalesce((SELECT e.after_json->>'epoch' FROM media_syndication_events e
    WHERE e.group_id = r.group_id AND e.action = 'reset' ORDER BY e.revision DESC LIMIT 1), 0)
  AND NOT EXISTS (SELECT 1 FROM media_syndication_reviews newer
    WHERE newer.group_id = r.group_id AND newer.epoch > r.epoch AND
      ((newer.article_id = r.article_id AND newer.representative_article_id = r.representative_article_id)
        OR (newer.article_id = r.representative_article_id AND newer.representative_article_id = r.article_id)));

CREATE VIEW media_syndication_editorial_members AS
SELECT m.group_id, m.article_id, m.publisher_domain, m.revision AS metadata_revision,
  a.status, a.revision AS article_revision, a.published_at,
  r.classification,
  EXISTS (SELECT 1 FROM media_syndication_different_reporting different
    WHERE different.group_id = m.group_id AND different.article_id = m.article_id) AS different_reporting
FROM media_syndication_metadata m
JOIN media_articles a ON a.id = m.article_id
JOIN media_syndication_groups g ON g.id = m.group_id
LEFT JOIN media_syndication_reviews r ON r.group_id = g.id AND r.epoch = g.epoch
  AND r.article_id = m.article_id AND r.representative_article_id = g.representative_article_id
WHERE m.valid = 1 AND m.publisher_domain <> '';

CREATE TABLE media_syndication_editorial_actions (
  id TEXT PRIMARY KEY,
  group_id INTEGER NOT NULL REFERENCES media_syndication_groups(id),
  group_revision INTEGER NOT NULL,
  keeper_id INTEGER REFERENCES media_articles(id),
  snapshot_json TEXT NOT NULL CHECK (json_valid(snapshot_json)),
  target_count INTEGER NOT NULL,
  future_rejection INTEGER NOT NULL CHECK (future_rejection IN (0, 1)),
  rationale TEXT NOT NULL,
  actor_type TEXT NOT NULL CHECK (actor_type = 'authenticated_admin'),
  created_at TEXT NOT NULL,
  preview_expires_at TEXT NOT NULL,
  confirmed_at TEXT,
  completed_at TEXT,
  after_id INTEGER NOT NULL DEFAULT 0,
  committed INTEGER NOT NULL DEFAULT 0,
  conflicted INTEGER NOT NULL DEFAULT 0,
  CHECK (keeper_id IS NULL OR future_rejection = 0),
  CHECK (committed + conflicted <= target_count)
);
CREATE INDEX media_syndication_editorial_group ON media_syndication_editorial_actions(group_id, created_at DESC);
CREATE INDEX media_syndication_editorial_confirmed ON media_syndication_editorial_actions(confirmed_at DESC)
  WHERE confirmed_at IS NOT NULL;
CREATE UNIQUE INDEX media_syndication_editorial_in_progress ON media_syndication_editorial_actions(group_id)
  WHERE confirmed_at IS NOT NULL AND completed_at IS NULL;

CREATE TABLE media_syndication_rejection_rules (
  id TEXT PRIMARY KEY,
  group_id INTEGER NOT NULL REFERENCES media_syndication_groups(id),
  title_key TEXT NOT NULL,
  normalisation TEXT NOT NULL,
  reference_json TEXT NOT NULL CHECK (json_valid(reference_json)),
  earliest_published_day REAL,
  latest_published_day REAL,
  action_id TEXT NOT NULL REFERENCES media_syndication_editorial_actions(id),
  previous_rule_id TEXT UNIQUE REFERENCES media_syndication_rejection_rules(id),
  actor_type TEXT NOT NULL CHECK (actor_type = 'authenticated_admin'),
  rationale TEXT NOT NULL,
  activated_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  ended_at TEXT,
  ended_by TEXT CHECK (ended_by = 'authenticated_admin'),
  end_reason TEXT CHECK (end_reason IN ('cancelled', 'renewed')),
  CHECK (activated_at < expires_at)
);
CREATE INDEX media_syndication_live_rules ON media_syndication_rejection_rules(title_key, normalisation, expires_at)
  WHERE ended_at IS NULL;
CREATE INDEX media_syndication_active_rule_windows
  ON media_syndication_rejection_rules(normalisation, expires_at) WHERE ended_at IS NULL;
CREATE INDEX media_syndication_group_rules ON media_syndication_rejection_rules(group_id, activated_at DESC);

-- Preserve the existing event, revision and downstream trigger path. The two
-- additional branches add attribution for explicitly authorised rejections.
DROP TRIGGER media_article_transition;
CREATE TRIGGER media_article_transition AFTER UPDATE OF status ON media_articles
WHEN OLD.status != NEW.status BEGIN
  INSERT INTO media_article_events
    (article_id, event_key, event_type, actor_type, from_status, to_status, revision,
      created_at, metadata_json)
  VALUES (NEW.id, NEW.mutation_key,
    (CASE WHEN NEW.mutation_key GLOB 'author-auto:*' THEN 'auto_approved'
      WHEN NEW.status = 'approved' AND OLD.status = 'hidden' THEN 'unhidden'
      WHEN NEW.status = 'approved' THEN 'approved'
      WHEN NEW.status = 'rejected' THEN 'rejected'
      WHEN NEW.status = 'hidden' THEN 'hidden' ELSE 'edited' END),
    (CASE WHEN NEW.mutation_key GLOB 'author-auto:*'
      OR NEW.mutation_key GLOB 'syndication-rule:*' THEN 'discovery' ELSE 'admin' END),
    OLD.status, NEW.status, NEW.revision, NEW.updated_at,
    (CASE WHEN NEW.mutation_key GLOB 'author-auto:*' THEN json_object(
      'approval_method', NEW.approval_method, 'author_rule_key', NEW.approval_author_rule_key
    ) WHEN NEW.mutation_key GLOB 'blocked-source-initial-cleanup:*' THEN json_object(
      'reason', 'blocked_source_initial_cleanup'
    ) WHEN NEW.mutation_key GLOB 'syndication-editorial:*' THEN json_object(
      'reason', 'syndication_group_rejection', 'action_id', substr(NEW.mutation_key, 23, 36),
      'authorised_by', 'authenticated_admin'
    ) WHEN NEW.mutation_key GLOB 'syndication-rule:*' THEN json_object(
      'reason', 'syndication_prospective_rejection', 'rule_id', substr(NEW.mutation_key, 18, 36),
      'authorised_by', 'authenticated_admin'
    ) ELSE '{}' END));
END;
