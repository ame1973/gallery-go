package store

import (
	"io/fs"
	"testing"
	"testing/fstest"

	"gallerygo/migrations"
)

func beforeSearchMediaDirty(t *testing.T) fstest.MapFS {
	t.Helper()
	files := fstest.MapFS{}
	names, err := fs.Glob(migrations.Files, "*.sql")
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range names {
		if name >= "0034_" {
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

func TestSearchMediaDirtyMigrationPreservesDataWithoutBackfill(t *testing.T) {
	db := testDB(t)
	if err := Migrate(t.Context(), db, beforeSearchMediaDirty(t)); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`INSERT INTO libraries(id,name,created_at) VALUES('l','Library',0);
 INSERT INTO albums(id,library_id,source_name,created_at,updated_at) VALUES('a','l','Album',0,0);
 INSERT INTO media(id,album_id,kind,file_name,created_at,updated_at) VALUES
 ('old','a','image','Old.png',0,0),('indexed','a','image','Kept.png',0,0);
 INSERT INTO search_media_documents(media_id,media_version,normalized,postings) VALUES('indexed',1,'kept','u6b');
 INSERT INTO change_log(actor_scope,kind,resource_id,operation,version,payload_json,created_at) VALUES('system','media','old','upsert',1,'{"history":"intact"}',0);
 INSERT INTO outbox_events(id,change_seq,created_at) SELECT 'history-dirty',seq,0 FROM change_log WHERE resource_id='old'`); err != nil {
		t.Fatal(err)
	}
	if err := Migrate(t.Context(), db, migrations.Files); err != nil {
		t.Fatal(err)
	}
	if err := VerifySchema(t.Context(), db, migrations.Files); err != nil {
		t.Fatal(err)
	}
	var media, documents, hits, history, outbox, dirty, ledger, violations int
	if err := db.QueryRow(`SELECT
 (SELECT COUNT(*) FROM media WHERE id IN('old','indexed')),
 (SELECT COUNT(*) FROM search_media_documents WHERE media_id='indexed' AND normalized='kept'),
 (SELECT COUNT(*) FROM search_media_fts WHERE search_media_fts MATCH 'u6b'),
 (SELECT COUNT(*) FROM change_log WHERE resource_id='old' AND payload_json='{"history":"intact"}'),
 (SELECT COUNT(*) FROM outbox_events WHERE id='history-dirty'),
 (SELECT COUNT(*) FROM search_media_dirty),
 (SELECT COUNT(*) FROM schema_migrations WHERE version='0034_search_media_dirty.sql'),
 (SELECT COUNT(*) FROM pragma_foreign_key_check)`).Scan(&media, &documents, &hits, &history, &outbox, &dirty, &ledger, &violations); err != nil || media != 2 || documents != 1 || hits != 1 || history != 1 || outbox != 1 || dirty != 0 || ledger != 1 || violations != 0 {
		t.Fatal("migration changed existing data or fabricated backfill", media, documents, hits, history, outbox, dirty, ledger, violations, err)
	}
	if _, err := db.Exec(`UPDATE media SET file_name='changed.png' WHERE id='old';
 INSERT INTO media(id,album_id,kind,file_name,created_at,updated_at) VALUES('new','a','image','new.png',0,0)`); err != nil {
		t.Fatal(err)
	}
	if err := db.QueryRow(`SELECT COUNT(*) FROM search_media_dirty WHERE media_id IN('old','new')`).Scan(&dirty); err != nil || dirty != 2 {
		t.Fatal("post-migration changes were not marked", dirty, err)
	}
}

func TestSearchMediaDirtyMigrationRejectsUntrackableLegacyIdentity(t *testing.T) {
	db := testDB(t)
	if err := Migrate(t.Context(), db, beforeSearchMediaDirty(t)); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`INSERT INTO libraries(id,name,created_at) VALUES('l','Library',0);
 INSERT INTO albums(id,library_id,source_name,created_at,updated_at) VALUES('a','l','Album',0,0);
 INSERT INTO media(id,album_id,kind,file_name,created_at,updated_at) VALUES(NULL,'a','image','legacy.png',0,0)`); err != nil {
		t.Fatal(err)
	}
	if err := Migrate(t.Context(), db, migrations.Files); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`UPDATE OR IGNORE media SET file_name='untracked.png' WHERE id IS NULL`); err == nil {
		t.Fatal("tracked update with a null legacy identity was accepted")
	}
	var name string
	if err := db.QueryRow(`SELECT file_name FROM media WHERE id IS NULL`).Scan(&name); err != nil || name != "legacy.png" {
		t.Fatal("rejected legacy update changed media", name, err)
	}
	if _, err := db.Exec(`UPDATE media SET id='repaired' WHERE id IS NULL`); err != nil {
		t.Fatal("valid identity repair failed", err)
	}
	var dirty int
	if err := db.QueryRow(`SELECT COUNT(*) FROM search_media_dirty WHERE media_id='repaired'`).Scan(&dirty); err != nil || dirty != 1 {
		t.Fatal("identity repair did not create a marker", dirty, err)
	}
}

func TestSearchMediaDirtyMigrationConflictRollsBackAndRetries(t *testing.T) {
	db := testDB(t)
	previous := beforeSearchMediaDirty(t)
	if err := Migrate(t.Context(), db, previous); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`CREATE TRIGGER search_media_dirty_update AFTER UPDATE ON media BEGIN SELECT 1; END`); err != nil {
		t.Fatal(err)
	}
	if err := Migrate(t.Context(), db, migrations.Files); err == nil {
		t.Fatal("conflicting trigger was silently overwritten")
	}
	var ledger, partial, fixture int
	if err := db.QueryRow(`SELECT
 (SELECT COUNT(*) FROM schema_migrations WHERE version='0034_search_media_dirty.sql'),
 (SELECT COUNT(*) FROM sqlite_schema WHERE name IN('search_media_dirty','search_media_dirty_valid_insert','search_media_dirty_valid_update','search_media_dirty_insert')),
 (SELECT COUNT(*) FROM sqlite_schema WHERE type='trigger' AND name='search_media_dirty_update')`).Scan(&ledger, &partial, &fixture); err != nil || ledger != 0 || partial != 0 || fixture != 1 {
		t.Fatal("failed migration left partial schema", ledger, partial, fixture, err)
	}
	if err := VerifySchema(t.Context(), db, previous); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`DROP TRIGGER search_media_dirty_update`); err != nil {
		t.Fatal(err)
	}
	if err := Migrate(t.Context(), db, migrations.Files); err != nil {
		t.Fatal("migration did not retry after fixture repair", err)
	}
}
