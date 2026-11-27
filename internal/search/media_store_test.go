package search

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"gallerygo/internal/store"
	"gallerygo/migrations"
)

type searchDBReader interface {
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
}

func mediaIndexDB(t *testing.T) *sql.DB {
	t.Helper()
	db, err := store.Open(t.Context(), filepath.Join(t.TempDir(), "search-media.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	if err := store.Migrate(t.Context(), db, migrations.Files); err != nil {
		t.Fatal(err)
	}
	if _, err := db.ExecContext(t.Context(), `INSERT INTO libraries(id,name,created_at) VALUES('l','Library',0);
 INSERT INTO albums(id,library_id,source_name,created_at,updated_at) VALUES('a','l','Album',0,0);
 INSERT INTO media(id,album_id,kind,file_name,created_at,updated_at) VALUES
 ('m1','a','image','Blue 台.png',0,0),('m2','a','image','ababa',0,0),('m3','a','image','Third.png',0,0)`); err != nil {
		t.Fatal(err)
	}
	return db
}

func mediaIndexHits(t *testing.T, db searchDBReader, query string) []string {
	t.Helper()
	plan, err := CompileLiteralCandidates(query)
	if err != nil {
		t.Fatal(err)
	}
	rows, err := db.QueryContext(t.Context(), `SELECT d.media_id,d.normalized FROM search_media_fts
 JOIN search_media_documents d ON d.doc_id=search_media_fts.rowid
 WHERE search_media_fts MATCH ? ORDER BY d.media_id`, plan.MatchExpression())
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	hits := []string{}
	for rows.Next() {
		var id, normalized string
		if err := rows.Scan(&id, &normalized); err != nil {
			t.Fatal(err)
		}
		match, err := plan.ContainsNormalized(normalized)
		if err != nil {
			t.Fatal(err)
		}
		if match {
			hits = append(hits, id)
		}
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	return hits
}

func expectMediaIndexHits(t *testing.T, db searchDBReader, query string, want ...string) {
	t.Helper()
	got := mediaIndexHits(t, db, query)
	if !reflect.DeepEqual(got, append([]string{}, want...)) {
		t.Fatalf("query %q: got %v want %v", query, got, want)
	}
}

func beginMediaIndex(t *testing.T, db *sql.DB, readOnly bool) *sql.Tx {
	t.Helper()
	tx, err := db.BeginTx(t.Context(), &sql.TxOptions{ReadOnly: readOnly})
	if err != nil {
		t.Fatal(err)
	}
	return tx
}

func TestMediaIndexAtomicWritesRollbackAndSnapshot(t *testing.T) {
	db := mediaIndexDB(t)
	if err := IndexMediaTx(t.Context(), nil, "m1"); err == nil {
		t.Fatal("nil transaction was accepted")
	}
	tx := beginMediaIndex(t, db, false)
	if err := IndexMediaTx(t.Context(), tx, "missing"); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("missing media: %v", err)
	}
	if err := IndexMediaTx(t.Context(), tx, "m1"); err != nil {
		t.Fatal(err)
	}
	expectMediaIndexHits(t, tx, "台", "m1")
	expectMediaIndexHits(t, db, "台")
	if err := tx.Rollback(); err != nil {
		t.Fatal(err)
	}
	expectMediaIndexHits(t, db, "台")

	tx = beginMediaIndex(t, db, false)
	if err := IndexMediaTx(t.Context(), tx, "m1"); err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	var originalID, originalVersion int64
	if err := db.QueryRow(`SELECT doc_id,media_version FROM search_media_documents WHERE media_id='m1'`).Scan(&originalID, &originalVersion); err != nil || originalID <= 0 || originalVersion != 1 {
		t.Fatal("initial projected identity", originalID, originalVersion, err)
	}

	tx = beginMediaIndex(t, db, false)
	if _, err := tx.ExecContext(t.Context(), `UPDATE media SET file_name='Green 北.png',version=version+1 WHERE id='m1'`); err != nil {
		t.Fatal(err)
	}
	if _, err := tx.ExecContext(t.Context(), `INSERT INTO change_log(actor_scope,kind,resource_id,operation,version,payload_json,created_at) VALUES('system','media','m1','upsert',2,'{}',0)`); err != nil {
		t.Fatal(err)
	}
	if _, err := tx.ExecContext(t.Context(), `INSERT INTO outbox_events(id,change_seq,created_at) SELECT 'index-rollback',seq,0 FROM change_log WHERE resource_id='m1'`); err != nil {
		t.Fatal(err)
	}
	if err := IndexMediaTx(t.Context(), tx, "m1"); err != nil {
		t.Fatal(err)
	}
	expectMediaIndexHits(t, tx, "北", "m1")
	if _, err := tx.ExecContext(t.Context(), `INSERT INTO table_that_does_not_exist VALUES(1)`); err == nil {
		t.Fatal("late failure did not fail")
	}
	if err := tx.Rollback(); err != nil {
		t.Fatal(err)
	}
	expectMediaIndexHits(t, db, "台", "m1")
	expectMediaIndexHits(t, db, "北")
	var oldName string
	var count int
	if err := db.QueryRow(`SELECT file_name,(SELECT COUNT(*) FROM outbox_events WHERE id='index-rollback') FROM media WHERE id='m1'`).Scan(&oldName, &count); err != nil || oldName != "Blue 台.png" || count != 0 {
		t.Fatal("late failure left business or outbox changes", oldName, count, err)
	}

	before := beginMediaIndex(t, db, true)
	defer before.Rollback()
	expectMediaIndexHits(t, before, "台", "m1")
	tx = beginMediaIndex(t, db, false)
	if _, err := tx.ExecContext(t.Context(), `UPDATE media SET file_name='Green 北.png',version=version+1 WHERE id='m1'`); err != nil {
		t.Fatal(err)
	}
	if err := IndexMediaTx(t.Context(), tx, "m1"); err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	expectMediaIndexHits(t, before, "台", "m1")
	expectMediaIndexHits(t, before, "北")
	if err := before.Rollback(); err != nil {
		t.Fatal(err)
	}
	expectMediaIndexHits(t, db, "台")
	expectMediaIndexHits(t, db, "北", "m1")
	var currentID, currentVersion int64
	if err := db.QueryRow(`SELECT doc_id,media_version FROM search_media_documents WHERE media_id='m1'`).Scan(&currentID, &currentVersion); err != nil || currentID != originalID || currentVersion != 2 {
		t.Fatal("update changed identity or missed the source version", currentID, currentVersion, err)
	}
}

func TestMediaIndexCascadeReplaceAndStaleness(t *testing.T) {
	db := mediaIndexDB(t)
	tx := beginMediaIndex(t, db, false)
	if err := IndexMediaTx(t.Context(), tx, "m1"); err != nil {
		t.Fatal(err)
	}
	if err := IndexMediaTx(t.Context(), tx, "m2"); err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	var firstID, secondID int64
	if err := db.QueryRow(`SELECT doc_id FROM search_media_documents WHERE media_id='m1'`).Scan(&firstID); err != nil {
		t.Fatal(err)
	}
	if err := db.QueryRow(`SELECT doc_id FROM search_media_documents WHERE media_id='m2'`).Scan(&secondID); err != nil {
		t.Fatal(err)
	}
	for _, query := range []string{
		`INSERT OR REPLACE INTO search_media_documents(media_id,media_version,normalized,postings) VALUES('m1',1,'rogue','u72')`,
		`UPDATE search_media_documents SET doc_id=doc_id+100 WHERE media_id='m1'`,
		`UPDATE search_media_documents SET media_id='m3' WHERE media_id='m1'`,
	} {
		if _, err := db.ExecContext(t.Context(), query); err == nil {
			t.Fatalf("identity or replace guard accepted %s", query)
		}
	}
	if _, err := db.ExecContext(t.Context(), `INSERT OR REPLACE INTO search_media_documents(doc_id,media_id,media_version,normalized,postings) VALUES(?,'m3',1,'rogue','u72')`, firstID); err == nil {
		t.Fatal("REPLACE with a conflicting document ID was accepted")
	}
	expectMediaIndexHits(t, db, "台", "m1")

	// Without calling the writer, a source update makes the stored projection stale.
	var oldPostings string
	if err := db.QueryRow(`SELECT postings FROM search_media_documents WHERE media_id='m2'`).Scan(&oldPostings); err != nil {
		t.Fatal(err)
	}
	if _, err := db.ExecContext(t.Context(), `UPDATE media SET file_name='ababab',version=version+1 WHERE id='m2'`); err != nil {
		t.Fatal(err)
	}
	var sourceVersion, projectedVersion int64
	if err := db.QueryRow(`SELECT m.version,d.media_version FROM media m JOIN search_media_documents d ON d.media_id=m.id WHERE m.id='m2'`).Scan(&sourceVersion, &projectedVersion); err != nil || sourceVersion != 2 || projectedVersion != 1 {
		t.Fatal("stale projection not detected", sourceVersion, projectedVersion, err)
	}
	if _, err := db.ExecContext(t.Context(), `UPDATE search_media_documents SET normalized='forged' WHERE media_id='m2'`); err == nil {
		t.Fatal("updating a stale projection without its current version succeeded")
	}
	expectMediaIndexHits(t, db, "ababab")
	tx = beginMediaIndex(t, db, false)
	if err := IndexMediaTx(t.Context(), tx, "m2"); err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	expectMediaIndexHits(t, db, "ababab", "m2")
	var updatedID int64
	var updatedPostings, updatedNormalized string
	if err := db.QueryRow(`SELECT doc_id,postings,normalized FROM search_media_documents WHERE media_id='m2'`).Scan(&updatedID, &updatedPostings, &updatedNormalized); err != nil || updatedID != secondID || updatedPostings != oldPostings || updatedNormalized != "ababab" {
		t.Fatal("stable identity or same-postings update failed", updatedID, secondID, updatedNormalized, err)
	}

	tx = beginMediaIndex(t, db, false)
	if _, err := tx.ExecContext(t.Context(), `DELETE FROM media WHERE id='m1'`); err != nil {
		t.Fatal(err)
	}
	expectMediaIndexHits(t, tx, "台")
	if err := tx.Rollback(); err != nil {
		t.Fatal(err)
	}
	expectMediaIndexHits(t, db, "台", "m1")
	if _, err := db.ExecContext(t.Context(), `DELETE FROM media WHERE id='m1'`); err != nil {
		t.Fatal(err)
	}
	expectMediaIndexHits(t, db, "台")
	tx = beginMediaIndex(t, db, false)
	if err := IndexMediaTx(t.Context(), tx, "m3"); err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	var thirdID int64
	if err := db.QueryRow(`SELECT doc_id FROM search_media_documents WHERE media_id='m3'`).Scan(&thirdID); err != nil || thirdID <= secondID || thirdID <= firstID {
		t.Fatal("automatic document ID reused", firstID, secondID, thirdID, err)
	}
	if _, err := db.ExecContext(t.Context(), `INSERT INTO search_media_fts(search_media_fts) VALUES('integrity-check')`); err != nil {
		t.Fatal("contentless FTS integrity", err)
	}
}

func TestMediaIndexConcurrentWritersUseCurrentVersion(t *testing.T) {
	db := mediaIndexDB(t)
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	const writers = 12
	results := make(chan error, writers)
	for index := range writers {
		go func() {
			tx, err := db.BeginTx(ctx, nil)
			if err != nil {
				results <- err
				return
			}
			defer tx.Rollback()
			_, err = tx.ExecContext(ctx, `UPDATE media SET file_name=?,version=version+1 WHERE id='m1'`, fmt.Sprintf("frame-%02d.png", index))
			if err == nil {
				err = IndexMediaTx(ctx, tx, "m1")
			}
			if err == nil {
				err = tx.Commit()
			}
			results <- err
		}()
	}
	var firstErr error
	for range writers {
		if err := <-results; err != nil && firstErr == nil {
			firstErr = err
		}
	}
	if firstErr != nil {
		t.Fatal("concurrent index writer", firstErr)
	}
	var currentName, normalized string
	var sourceVersion, projectedVersion int64
	if err := db.QueryRow(`SELECT m.file_name,m.version,d.normalized,d.media_version FROM media m JOIN search_media_documents d ON d.media_id=m.id WHERE m.id='m1'`).Scan(&currentName, &sourceVersion, &normalized, &projectedVersion); err != nil || sourceVersion != writers+1 || projectedVersion != sourceVersion {
		t.Fatal("final versions diverged", sourceVersion, projectedVersion, err)
	}
	want, err := Normalize(currentName)
	if err != nil || normalized != want {
		t.Fatal("final indexed text differs from the current source", err)
	}
	for index := range writers {
		query := fmt.Sprintf("frame-%02d.png", index)
		if query == currentName {
			expectMediaIndexHits(t, db, query, "m1")
		} else {
			expectMediaIndexHits(t, db, query)
		}
	}
}

func TestMediaIndexSchemaRejectsMalformedRows(t *testing.T) {
	db := mediaIndexDB(t)
	for _, sample := range []struct {
		name              string
		version           int
		normalized, terms string
	}{
		{"zero version", 0, "valid", "u76"},
		{"stale version", 2, "valid", "u76"},
		{"normalized NUL", 1, "valid\x00bad", "u76"},
		{"postings NUL", 1, "valid", "u76\x00bad"},
		{"oversized normalized", 1, strings.Repeat("a", MaxNormalizedBytes+1), "u61"},
		{"oversized postings", 1, "valid", strings.Repeat("a", MaxLiteralPostingsBytes+1)},
	} {
		t.Run(sample.name, func(t *testing.T) {
			if _, err := db.ExecContext(t.Context(), `INSERT INTO search_media_documents(media_id,media_version,normalized,postings) VALUES('m3',?,?,?)`, sample.version, sample.normalized, sample.terms); err == nil {
				t.Fatal("malformed document accepted")
			}
		})
	}
	for _, query := range []string{
		`INSERT INTO search_media_index_metadata(id,postings_version) VALUES(2,'profile')`,
		`UPDATE search_media_index_metadata SET postings_version='' WHERE id=1`,
	} {
		if _, err := db.ExecContext(t.Context(), query); err == nil {
			t.Fatalf("invalid metadata accepted: %s", query)
		}
	}
	var count int
	if err := db.QueryRow(`SELECT COUNT(*) FROM search_media_documents`).Scan(&count); err != nil || count != 0 {
		t.Fatal("invalid insert changed indexed documents", count, err)
	}
}

func TestMediaIndexFailsClosedOnBadProfileOrInput(t *testing.T) {
	db := mediaIndexDB(t)
	if _, err := db.Exec(`UPDATE search_media_index_metadata SET postings_version='unknown-profile'`); err != nil {
		t.Fatal(err)
	}
	tx := beginMediaIndex(t, db, false)
	if err := IndexMediaTx(t.Context(), tx, "m1"); !errors.Is(err, ErrTextVersion) {
		t.Fatalf("unknown profile accepted: %v", err)
	}
	if err := tx.Rollback(); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`UPDATE search_media_index_metadata SET postings_version=?`, LiteralPostingsVersion); err != nil {
		t.Fatal(err)
	}
	tx = beginMediaIndex(t, db, false)
	if _, err := tx.ExecContext(t.Context(), `DELETE FROM search_media_index_metadata WHERE id=1`); err != nil {
		t.Fatal(err)
	}
	if err := IndexMediaTx(t.Context(), tx, "m2"); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("missing index profile accepted: %v", err)
	}
	if err := tx.Rollback(); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`UPDATE media SET file_name=? WHERE id='m1'`, string([]byte{0xff})); err != nil {
		t.Fatal(err)
	}
	tx = beginMediaIndex(t, db, false)
	if err := IndexMediaTx(t.Context(), tx, "m1"); !errors.Is(err, ErrTextInvalid) {
		t.Fatalf("invalid source filename accepted: %v", err)
	}
	if err := tx.Rollback(); err != nil {
		t.Fatal(err)
	}
	var count int
	if err := db.QueryRow(`SELECT COUNT(*) FROM search_media_documents`).Scan(&count); err != nil || count != 0 {
		t.Fatal("failure created an index document", count, err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	tx = beginMediaIndex(t, db, false)
	defer tx.Rollback()
	if err := IndexMediaTx(ctx, tx, "m2"); !errors.Is(err, context.Canceled) {
		t.Fatalf("cancelled index operation: %v", err)
	}
}
