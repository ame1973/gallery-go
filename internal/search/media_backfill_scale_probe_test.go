//go:build search_backfill_load

package search

import (
	"context"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"gallerygo/internal/store"
	"gallerygo/internal/testbudget"
	"gallerygo/migrations"
)

// This checks marker scheduling only, not a worker, indexed search or ACL.
func TestMediaBackfill100KProbe(t *testing.T) {
	testbudget.RequireLarge(t)
	db, err := store.Open(t.Context(), filepath.Join(t.TempDir(), "backfill-load.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if err := store.Migrate(t.Context(), db, migrations.Files); err != nil {
		t.Fatal(err)
	}
	if _, err := db.ExecContext(t.Context(), `INSERT INTO libraries(id,name,created_at) VALUES('l','Library',0);
 INSERT INTO albums(id,library_id,source_name,created_at,updated_at) VALUES('a','l','Album',0,0);
 WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<100000)
 INSERT INTO media(id,album_id,kind,file_name,created_at,updated_at) SELECT printf('m-%06d',x),'a','image',printf('photo-%06d.png',x),0,0 FROM n;
 DELETE FROM search_media_dirty`); err != nil {
		t.Fatal("100k fixture setup", err)
	}
	rows, err := db.QueryContext(t.Context(), `EXPLAIN QUERY PLAN SELECT CASE WHEN typeof(id)='text' AND length(CAST(id AS BLOB))<=? THEN id END FROM media WHERE id>? ORDER BY id LIMIT ?`, maxMediaIDBytes, "m-050000", maxMediaBackfillBatch)
	if err != nil {
		t.Fatal(err)
	}
	var indexed bool
	for rows.Next() {
		var id, parent, unused int
		var detail string
		if err := rows.Scan(&id, &parent, &unused, &detail); err != nil {
			rows.Close()
			t.Fatal(err)
		}
		if strings.Contains(detail, "USE TEMP B-TREE") {
			rows.Close()
			t.Fatal("backfill cursor introduced a temporary sort", detail)
		}
		indexed = indexed || strings.Contains(detail, "SEARCH media USING COVERING INDEX")
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		t.Fatal(err)
	}
	rows.Close()
	if !indexed {
		t.Fatal("backfill cursor did not use an indexed seek")
	}

	started := time.Now()
	var visited, enqueued, batches int
	var maximum time.Duration
	for {
		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
		batchStart := time.Now()
		tx, err := db.BeginTx(ctx, nil)
		if err != nil {
			cancel()
			t.Fatal("100k backfill begin", err)
		}
		batch, err := EnqueueMediaBackfillTx(ctx, tx, maxMediaBackfillBatch)
		if err != nil {
			tx.Rollback()
			cancel()
			t.Fatal("100k backfill batch", err)
		}
		if err := tx.Commit(); err != nil {
			cancel()
			t.Fatal("100k backfill commit", err)
		}
		cancel()
		elapsed := time.Since(batchStart)
		if elapsed > maximum {
			maximum = elapsed
		}
		if batch.Visited > maxMediaBackfillBatch || batch.Enqueued > batch.Visited {
			t.Fatal("batch exceeded its bound", batch)
		}
		visited += batch.Visited
		enqueued += batch.Enqueued
		batches++
		if batches == 1 {
			if _, err := db.ExecContext(t.Context(), `INSERT INTO media(id,album_id,kind,file_name,created_at,updated_at) VALUES('!fresh','a','image','new.png',0,0);
 UPDATE media SET id='!moved' WHERE id='m-100000'`); err != nil {
				t.Fatal("insert and identity move behind cursor", err)
			}
		}
		if batch.ScanComplete {
			break
		}
	}
	var mediaCount, dirtyCount, missing, documents int
	if err := db.QueryRowContext(t.Context(), `SELECT (SELECT COUNT(*) FROM media),(SELECT COUNT(*) FROM search_media_dirty),(SELECT COUNT(*) FROM media m LEFT JOIN search_media_dirty d ON d.media_id=m.id WHERE d.event_id IS NULL),(SELECT COUNT(*) FROM search_media_documents)`).Scan(&mediaCount, &dirtyCount, &missing, &documents); err != nil || mediaCount != 100001 || dirtyCount != 100001 || missing != 0 || documents != 0 || visited != 99999 || enqueued != 99999 {
		t.Fatal("100k backfill lost work or claimed an index", mediaCount, dirtyCount, missing, documents, visited, enqueued, err)
	}
	t.Logf("100k backfill scheduling: elapsed=%s batches=%d max-batch=%s visited=%d enqueued=%d; setup excluded", time.Since(started), batches, maximum, visited, enqueued)
}
