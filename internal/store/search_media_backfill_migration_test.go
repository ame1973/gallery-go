package store

import (
	"database/sql"
	"io/fs"
	"testing"
	"testing/fstest"

	"gallerygo/migrations"
)

func beforeSearchMediaBackfill(t *testing.T) fstest.MapFS {
	t.Helper()
	files := fstest.MapFS{}
	names, err := fs.Glob(migrations.Files, "*.sql")
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range names {
		if name >= "0035_" {
			continue
		}
		data, err := fs.ReadFile(migrations.Files, name)
		if err != nil {
			t.Fatal(err)
		}
		files[name] = &fstest.MapFile{Data: data}
	}
	return files
}

func TestSearchMediaBackfillMigrationPreservesDataAndStartsIncomplete(t *testing.T) {
	db := testDB(t)
	if err := Migrate(t.Context(), db, beforeSearchMediaBackfill(t)); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`INSERT INTO libraries(id,name,created_at) VALUES('l','Library',0);
 INSERT INTO albums(id,library_id,source_name,created_at,updated_at) VALUES('a','l','Album',0,0);
 INSERT INTO media(id,album_id,kind,file_name,created_at,updated_at) VALUES('m1','a','image','one.png',0,0),('m2','a','image','two.png',0,0);
 INSERT INTO search_media_documents(media_id,media_version,normalized,postings) VALUES('m1',1,'one.png','u6f');
 INSERT INTO change_log(actor_scope,kind,resource_id,operation,version,payload_json,created_at) VALUES('system','media','m1','upsert',1,'{"history":"intact"}',0);
 INSERT INTO outbox_events(id,change_seq,created_at) SELECT 'backfill-history',seq,0 FROM change_log WHERE resource_id='m1'`); err != nil {
		t.Fatal(err)
	}
	if err := Migrate(t.Context(), db, migrations.Files); err != nil {
		t.Fatal(err)
	}
	if err := VerifySchema(t.Context(), db, migrations.Files); err != nil {
		t.Fatal(err)
	}
	var cursor sql.NullString
	var complete bool
	var profile string
	var media, dirty, documents, hits, history, outbox, ledger int
	if err := db.QueryRow(`SELECT after_media_id,scan_complete,postings_version,
 (SELECT COUNT(*) FROM media),(SELECT COUNT(*) FROM search_media_dirty),
 (SELECT COUNT(*) FROM search_media_documents WHERE media_id='m1' AND normalized='one.png'),
 (SELECT COUNT(*) FROM search_media_fts WHERE search_media_fts MATCH 'u6f'),
 (SELECT COUNT(*) FROM change_log WHERE resource_id='m1' AND payload_json='{"history":"intact"}'),
 (SELECT COUNT(*) FROM outbox_events WHERE id='backfill-history'),
 (SELECT COUNT(*) FROM schema_migrations WHERE version='0035_search_media_backfill.sql') FROM search_media_backfill WHERE id=1`).Scan(&cursor, &complete, &profile, &media, &dirty, &documents, &hits, &history, &outbox, &ledger); err != nil || cursor.Valid || complete || profile != "gallerygo-search-v2-u15-literal-bigram-v1" || media != 2 || dirty != 2 || documents != 1 || hits != 1 || history != 1 || outbox != 1 || ledger != 1 {
		t.Fatal("migration changed data or invented completed work", cursor, complete, profile, media, dirty, documents, hits, history, outbox, ledger, err)
	}
}

func TestSearchMediaBackfillMigrationMissingProfileRollsBackAndRetries(t *testing.T) {
	db := testDB(t)
	previous := beforeSearchMediaBackfill(t)
	if err := Migrate(t.Context(), db, previous); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`DELETE FROM search_media_index_metadata WHERE id=1`); err != nil {
		t.Fatal(err)
	}
	if err := Migrate(t.Context(), db, migrations.Files); err == nil {
		t.Fatal("migration accepted a missing postings profile")
	}
	var ledger, partial int
	if err := db.QueryRow(`SELECT (SELECT COUNT(*) FROM schema_migrations WHERE version='0035_search_media_backfill.sql'),(SELECT COUNT(*) FROM sqlite_schema WHERE name='search_media_backfill')`).Scan(&ledger, &partial); err != nil || ledger != 0 || partial != 0 {
		t.Fatal("failed migration left partial state", ledger, partial, err)
	}
	if err := VerifySchema(t.Context(), db, previous); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`INSERT INTO search_media_index_metadata(id,postings_version) VALUES(1,'gallerygo-search-v2-u15-literal-bigram-v1')`); err != nil {
		t.Fatal(err)
	}
	if err := Migrate(t.Context(), db, migrations.Files); err != nil {
		t.Fatal("migration did not retry after fixture repair", err)
	}
}
