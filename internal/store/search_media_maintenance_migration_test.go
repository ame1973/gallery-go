package store

import (
	"io/fs"
	"testing"
	"testing/fstest"

	"gallerygo/migrations"
)

func beforeSearchMediaMaintenance(t *testing.T) fstest.MapFS {
	t.Helper()
	files := fstest.MapFS{}
	names, err := fs.Glob(migrations.Files, "*.sql")
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range names {
		if name >= "0036_" {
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

func TestSearchMediaMaintenanceMigrationPreservesIndexAndHistory(t *testing.T) {
	db := testDB(t)
	if err := Migrate(t.Context(), db, beforeSearchMediaMaintenance(t)); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`INSERT INTO libraries(id,name,created_at) VALUES('l','Library',0);
 INSERT INTO albums(id,library_id,source_name,created_at,updated_at) VALUES('a','l','Album',0,0);
 INSERT INTO media(id,album_id,kind,file_name,created_at,updated_at) VALUES('m1','a','image','one.png',0,0);
 INSERT INTO search_media_documents(media_id,media_version,normalized,postings) VALUES('m1',1,'one.png','u6f');
 UPDATE search_media_backfill SET after_media_id='m1' WHERE id=1;
 INSERT INTO change_log(actor_scope,kind,resource_id,operation,version,payload_json,created_at) VALUES('system','media','m1','upsert',1,'{}',0);
 INSERT INTO outbox_events(id,change_seq,created_at) SELECT 'maintenance-migration',seq,0 FROM change_log WHERE resource_id='m1'`); err != nil {
		t.Fatal(err)
	}
	if err := Migrate(t.Context(), db, migrations.Files); err != nil {
		t.Fatal(err)
	}
	if err := VerifySchema(t.Context(), db, migrations.Files); err != nil {
		t.Fatal(err)
	}
	var pointer, media, dirty, documents, hits, history, outbox, ledger int
	var cursor string
	if err := db.QueryRow(`SELECT
 (SELECT COUNT(*) FROM search_media_maintenance WHERE id=1 AND job_id IS NULL),
 (SELECT COUNT(*) FROM media),(SELECT COUNT(*) FROM search_media_dirty),
 (SELECT COUNT(*) FROM search_media_documents WHERE media_id='m1' AND normalized='one.png'),
 (SELECT COUNT(*) FROM search_media_fts WHERE search_media_fts MATCH 'u6f'),
 (SELECT COUNT(*) FROM change_log WHERE resource_id='m1'),
 (SELECT COUNT(*) FROM outbox_events WHERE id='maintenance-migration'),
 (SELECT COUNT(*) FROM schema_migrations WHERE version='0036_search_media_maintenance.sql'),
 (SELECT after_media_id FROM search_media_backfill WHERE id=1)`).Scan(&pointer, &media, &dirty, &documents, &hits, &history, &outbox, &ledger, &cursor); err != nil || pointer != 1 || media != 1 || dirty != 1 || documents != 1 || hits != 1 || history != 1 || outbox != 1 || ledger != 1 || cursor != "m1" {
		t.Fatal("migration changed index/history or invented a job", pointer, media, dirty, documents, hits, history, outbox, ledger, cursor, err)
	}
	var jobs int
	if err := db.QueryRow(`SELECT COUNT(*) FROM jobs`).Scan(&jobs); err != nil || jobs != 0 {
		t.Fatal("migration started work", jobs, err)
	}
}

func TestSearchMediaMaintenanceMigrationFailureRollsBackAndRetries(t *testing.T) {
	db := testDB(t)
	previous := beforeSearchMediaMaintenance(t)
	if err := Migrate(t.Context(), db, previous); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`CREATE TABLE search_media_maintenance(fixture TEXT)`); err != nil {
		t.Fatal(err)
	}
	if err := Migrate(t.Context(), db, migrations.Files); err == nil {
		t.Fatal("migration ignored a conflicting table")
	}
	var ledger int
	if err := db.QueryRow(`SELECT COUNT(*) FROM schema_migrations WHERE version='0036_search_media_maintenance.sql'`).Scan(&ledger); err != nil || ledger != 0 {
		t.Fatal("failed migration was recorded", ledger, err)
	}
	if err := VerifySchema(t.Context(), db, previous); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`DROP TABLE search_media_maintenance`); err != nil {
		t.Fatal(err)
	}
	if err := Migrate(t.Context(), db, migrations.Files); err != nil {
		t.Fatal("migration did not retry after fixture repair", err)
	}
}
