ALTER TABLE media_articles ADD COLUMN image_platform_provenance TEXT;

ALTER TABLE media_article_metadata_work ADD COLUMN repair_scope TEXT
  CHECK (repair_scope IN ('date', 'image', 'date_and_image'));
