-- Storage only: existing media is not backfilled and no search API reads this index.
CREATE TABLE search_media_index_metadata (
 id INTEGER PRIMARY KEY CHECK(id=1),
 postings_version TEXT NOT NULL CHECK(typeof(postings_version)='text' AND length(CAST(postings_version AS BLOB)) BETWEEN 1 AND 128)
);
INSERT INTO search_media_index_metadata(id,postings_version) VALUES(1,'gallerygo-search-v2-u15-literal-bigram-v1');

CREATE TABLE search_media_documents (
 doc_id INTEGER PRIMARY KEY AUTOINCREMENT CHECK(doc_id>0),
 media_id TEXT NOT NULL UNIQUE REFERENCES media(id) ON DELETE CASCADE,
 media_version INTEGER NOT NULL CHECK(typeof(media_version)='integer' AND media_version>0),
 normalized TEXT NOT NULL CHECK(typeof(normalized)='text' AND length(CAST(normalized AS BLOB))<=65536 AND instr(normalized,char(0))=0),
 postings TEXT NOT NULL CHECK(typeof(postings)='text' AND length(CAST(postings AS BLOB))<=2359296 AND instr(postings,char(0))=0)
);
CREATE VIRTUAL TABLE search_media_fts USING fts5(postings,content='',tokenize='unicode61',detail=none);

-- REPLACE can skip delete triggers; reject conflicts instead of orphaning postings.
CREATE TRIGGER search_media_documents_no_replace BEFORE INSERT ON search_media_documents
WHEN EXISTS(SELECT 1 FROM search_media_documents WHERE media_id=NEW.media_id OR doc_id=NEW.doc_id)
BEGIN SELECT RAISE(ABORT,'duplicate search media document'); END;
CREATE TRIGGER search_media_documents_identity BEFORE UPDATE OF doc_id,media_id ON search_media_documents
WHEN NEW.doc_id!=OLD.doc_id OR NEW.media_id!=OLD.media_id
BEGIN SELECT RAISE(ABORT,'immutable search media identity'); END;
CREATE TRIGGER search_media_documents_source_insert BEFORE INSERT ON search_media_documents
WHEN NOT EXISTS(SELECT 1 FROM media WHERE id=NEW.media_id AND version=NEW.media_version)
BEGIN SELECT RAISE(ABORT,'stale search media version'); END;
CREATE TRIGGER search_media_documents_source_update BEFORE UPDATE ON search_media_documents
WHEN NOT EXISTS(SELECT 1 FROM media WHERE id=NEW.media_id AND version=NEW.media_version)
BEGIN SELECT RAISE(ABORT,'stale search media version'); END;

CREATE TRIGGER search_media_documents_insert AFTER INSERT ON search_media_documents BEGIN
 INSERT INTO search_media_fts(rowid,postings) VALUES(NEW.doc_id,NEW.postings);
END;
CREATE TRIGGER search_media_documents_update AFTER UPDATE OF postings ON search_media_documents
WHEN OLD.postings!=NEW.postings BEGIN
 INSERT INTO search_media_fts(search_media_fts,rowid,postings) VALUES('delete',OLD.doc_id,OLD.postings);
 INSERT INTO search_media_fts(rowid,postings) VALUES(NEW.doc_id,NEW.postings);
END;
CREATE TRIGGER search_media_documents_delete AFTER DELETE ON search_media_documents BEGIN
 INSERT INTO search_media_fts(search_media_fts,rowid,postings) VALUES('delete',OLD.doc_id,OLD.postings);
END;
