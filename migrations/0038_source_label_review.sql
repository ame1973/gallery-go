-- Only pre-upgrade path-derived labels need review. New indexed labels come
-- from the verified scan plan. Keep manual albums and stored preferences intact.
ALTER TABLE albums ADD COLUMN label_pending INTEGER NOT NULL DEFAULT 0 CHECK(label_pending IN (0,1));
ALTER TABLE people ADD COLUMN label_pending INTEGER NOT NULL DEFAULT 0 CHECK(label_pending IN (0,1));
UPDATE albums SET label_pending=1 WHERE source_id IS NOT NULL AND relative_path IS NOT NULL;
UPDATE people SET label_pending=1 WHERE source_id IS NOT NULL AND relative_path IS NOT NULL;
