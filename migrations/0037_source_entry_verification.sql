-- Older scans did not establish both the reserved-tree boundary and single-link
-- evidence. Retain all rows, but require a fresh scan before exposing the media.
ALTER TABLE source_entries ADD COLUMN source_verified INTEGER NOT NULL DEFAULT 0 CHECK(source_verified IN (0,1));
ALTER TABLE inventory_files ADD COLUMN single_link INTEGER NOT NULL DEFAULT 0 CHECK(single_link IN (0,1));
