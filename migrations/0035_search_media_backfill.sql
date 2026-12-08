-- Enumeration is separate from indexing; a finished scan is not a complete index.
CREATE TABLE search_media_backfill (
 id INTEGER PRIMARY KEY CHECK(id=1),
 postings_version TEXT NOT NULL CHECK(typeof(postings_version)='text' AND length(CAST(postings_version AS BLOB)) BETWEEN 1 AND 128),
 after_media_id TEXT CHECK(after_media_id IS NULL OR (typeof(after_media_id)='text' AND length(CAST(after_media_id AS BLOB))<=4096 AND instr(after_media_id,char(0))=0)),
 scan_complete INTEGER NOT NULL DEFAULT 0 CHECK(typeof(scan_complete)='integer' AND scan_complete IN(0,1))
);
INSERT INTO search_media_backfill(id,postings_version) VALUES(1,(SELECT postings_version FROM search_media_index_metadata WHERE id=1));
