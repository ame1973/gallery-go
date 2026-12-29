-- A live original and two valid hashes do not establish how an old cached
-- image was produced. Keep the row and its immutable key, even across rescans.
ALTER TABLE media_variants ADD COLUMN cache_review_required INTEGER NOT NULL DEFAULT 0
    CHECK (cache_review_required IN (0,1));

-- Include case and parameter variations of image MIME types. Do not withhold
-- the source-local records issued by the isolated still publisher.
UPDATE media_variants SET cache_review_required=1
WHERE storage_path NOT GLOB '.gallerygo/variants/*' AND lower(mime) GLOB '*image/*';
