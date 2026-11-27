package store

import (
	"io/fs"
	"testing"
	"testing/fstest"

	"gallerygo/migrations"
)

func beforeSearchMedia(t *testing.T) fstest.MapFS {
	t.Helper()
	files := fstest.MapFS{}
	names, err := fs.Glob(migrations.Files, "*.sql")
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range names {
		if name >= "0033_" {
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

func TestSearchMediaMigrationPreservesExistingDataWithoutClaimingBackfill(t *testing.T) {
	db := testDB(t)
	previous := beforeSearchMedia(t)
	if err := Migrate(t.Context(), db, previous); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`INSERT INTO libraries(id,name,created_at) VALUES('l','Library',0);
 INSERT INTO albums(id,library_id,source_name,created_at,updated_at) VALUES('a','l','Album',0,0);
 INSERT INTO media(id,album_id,kind,file_name,created_at,updated_at) VALUES('m','a','image','Original 台.png',0,0);
 INSERT INTO change_log(actor_scope,kind,resource_id,operation,version,payload_json,created_at) VALUES('system','media','m','upsert',1,'{"history":"intact"}',0);
 INSERT INTO outbox_events(id,change_seq,created_at) SELECT 'history',seq,0 FROM change_log WHERE resource_id='m'`); err != nil {
		t.Fatal(err)
	}
	if err := Migrate(t.Context(), db, migrations.Files); err != nil {
		t.Fatal(err)
	}
	if err := VerifySchema(t.Context(), db, migrations.Files); err != nil {
		t.Fatal(err)
	}
	var media, history, outbox, docs, ledger, violations int
	var profile string
	if err := db.QueryRow(`SELECT
 (SELECT COUNT(*) FROM media WHERE id='m' AND file_name='Original 台.png' AND version=1),
 (SELECT COUNT(*) FROM change_log WHERE resource_id='m' AND payload_json='{"history":"intact"}'),
 (SELECT COUNT(*) FROM outbox_events WHERE id='history'),
 (SELECT COUNT(*) FROM search_media_documents),
 (SELECT COUNT(*) FROM schema_migrations WHERE version='0033_search_media_documents.sql'),
 (SELECT COUNT(*) FROM pragma_foreign_key_check),
 (SELECT postings_version FROM search_media_index_metadata WHERE id=1)`).Scan(&media, &history, &outbox, &docs, &ledger, &violations, &profile); err != nil || media != 1 || history != 1 || outbox != 1 || docs != 0 || ledger != 1 || violations != 0 || profile != "gallerygo-search-v2-u15-literal-bigram-v1" {
		t.Fatal("migration changed existing data or fabricated a backfill", media, history, outbox, docs, ledger, violations, profile, err)
	}
}

func TestSearchMediaMigrationConflictRollsBackAndRetries(t *testing.T) {
	db := testDB(t)
	previous := beforeSearchMedia(t)
	if err := Migrate(t.Context(), db, previous); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`CREATE TABLE search_media_fts(existing TEXT); INSERT INTO search_media_fts VALUES('owned fixture')`); err != nil {
		t.Fatal(err)
	}
	if err := Migrate(t.Context(), db, migrations.Files); err == nil {
		t.Fatal("conflicting FTS table was silently overwritten")
	}
	var ledger, partial int
	var existing string
	if err := db.QueryRow(`SELECT
 (SELECT COUNT(*) FROM schema_migrations WHERE version='0033_search_media_documents.sql'),
 (SELECT COUNT(*) FROM sqlite_schema WHERE name IN('search_media_index_metadata','search_media_documents')),
 (SELECT existing FROM search_media_fts)`).Scan(&ledger, &partial, &existing); err != nil || ledger != 0 || partial != 0 || existing != "owned fixture" {
		t.Fatal("failed migration left partial data", ledger, partial, existing, err)
	}
	if err := VerifySchema(t.Context(), db, previous); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`DROP TABLE search_media_fts`); err != nil {
		t.Fatal(err)
	}
	if err := Migrate(t.Context(), db, migrations.Files); err != nil {
		t.Fatal("migration did not retry after fixture repair", err)
	}
}
