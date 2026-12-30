-- NULL retains the distinction between legacy manifests and recorded TOC coverage.
ALTER TABLE media_gdelt_files ADD COLUMN toc_coverage_json TEXT
  CHECK (toc_coverage_json IS NULL OR json_valid(toc_coverage_json));
