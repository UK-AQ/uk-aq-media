ALTER TABLE media_article_metadata_work ADD COLUMN image_diagnostic_json TEXT
  CHECK (image_diagnostic_json IS NULL OR
    (json_valid(image_diagnostic_json) AND length(image_diagnostic_json) <= 512));
ALTER TABLE media_article_metadata_work ADD COLUMN image_diagnostic_checked_at TEXT;

CREATE TABLE media_publisher_retry_gates (
  canonical_domain TEXT PRIMARY KEY,
  next_allowed_at TEXT,
  lease_token TEXT,
  lease_until TEXT,
  CHECK ((lease_token IS NULL) = (lease_until IS NULL))
);
