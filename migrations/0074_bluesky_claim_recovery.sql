ALTER TABLE media_bluesky_publications ADD COLUMN remote_request_started_at TEXT;

-- The old worker did not mark the dispatch boundary or debit an active claim.
-- Preserve every existing key and treat unresolved legacy dispatches as possible.
UPDATE media_bluesky_publications
SET remote_request_started_at = coalesce(last_attempted_at, updated_at),
    attempt_count = attempt_count + CASE WHEN status = 'posting' THEN 1 ELSE 0 END
WHERE record_key IS NOT NULL AND (
  status IN ('queued', 'posting') OR (status = 'blocked' AND last_error_code = 'thumbnail_pending')
);

UPDATE media_bluesky_publications
SET attempt_count = attempt_count + 1
WHERE status = 'posting' AND record_key IS NULL;

CREATE INDEX media_bluesky_unconfirmed_dispatch
  ON media_bluesky_publications(remote_request_started_at)
  WHERE status = 'blocked' AND last_error_code = 'bluesky_reconciliation_required';

-- A parked uncertain delivery must also block new keys through racing admin writes.
DROP TRIGGER media_bluesky_manual_intent_guard;
CREATE TRIGGER media_bluesky_manual_intent_guard BEFORE INSERT ON media_bluesky_publications
WHEN NEW.publication_reason <> 'auto_approved' AND EXISTS (
  SELECT 1 FROM media_bluesky_publications p
  WHERE p.article_id = NEW.article_id AND (
    (p.publication_reason = 'auto_approved' AND (
      p.status IN ('queued', 'posting') OR (p.status = 'blocked' AND p.last_error_code = 'thumbnail_pending')
    )) OR (p.status = 'blocked' AND p.last_error_code = 'bluesky_reconciliation_required')
  )
)
BEGIN
  SELECT RAISE(ABORT, 'bluesky_publication_in_progress');
END;
