package search

import (
	"context"
	"database/sql"
	"errors"
	"io/fs"
	"path/filepath"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"gallerygo/internal/store"
	"gallerygo/migrations"
)

func backfillBatch(t *testing.T, db *sql.DB, limit int) MediaBackfillBatch {
	t.Helper()
	tx := beginMediaIndex(t, db, false)
	defer tx.Rollback()
	result, err := EnqueueMediaBackfillTx(t.Context(), tx, limit)
	if err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	return result
}

func TestMediaBackfillResumesIncludingEmptyIdentity(t *testing.T) {
	db := mediaIndexDB(t)
	if _, err := db.Exec(`INSERT INTO media(id,album_id,kind,file_name,created_at,updated_at) VALUES('','a','image','empty.png',0,0); DELETE FROM search_media_dirty`); err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"", "m1", "m2", "m3"} {
		result := backfillBatch(t, db, 1)
		if result.Visited != 1 || result.Enqueued != 1 || result.ScanComplete {
			t.Fatal("unexpected bounded backfill result", want, result)
		}
		dirtyEvent(t, db, want)
		var cursor sql.NullString
		var complete bool
		if err := db.QueryRow(`SELECT after_media_id,scan_complete FROM search_media_backfill WHERE id=1`).Scan(&cursor, &complete); err != nil || !cursor.Valid || cursor.String != want || complete {
			t.Fatal("cursor did not include the empty ID or resume in order", want, cursor, complete, err)
		}
	}
	result := backfillBatch(t, db, 1)
	if result.Visited != 0 || result.Enqueued != 0 || !result.ScanComplete {
		t.Fatal("end of scan was not recorded", result)
	}
	if again := backfillBatch(t, db, 1); again != result {
		t.Fatal("completed scan was not idempotent", result, again)
	}
	var markers, documents int
	if err := db.QueryRow(`SELECT (SELECT COUNT(*) FROM search_media_dirty),(SELECT COUNT(*) FROM search_media_documents)`).Scan(&markers, &documents); err != nil || markers != 4 || documents != 0 {
		t.Fatal("a completed enumeration was confused with an indexed search", markers, documents, err)
	}
}

func TestMediaBackfillTracksInsertAndIdentityMoveBehindCursor(t *testing.T) {
	db := mediaIndexDB(t)
	if _, err := db.Exec(`DELETE FROM search_media_dirty`); err != nil {
		t.Fatal(err)
	}
	first := backfillBatch(t, db, 2)
	if first.Visited != 2 || first.Enqueued != 2 || first.ScanComplete {
		t.Fatal(first)
	}
	before := dirtyEvent(t, db, "m1")
	if _, err := db.Exec(`INSERT INTO media(id,album_id,kind,file_name,created_at,updated_at) VALUES('m0','a','image','inserted.png',0,0);
 UPDATE media SET id='m1-moved' WHERE id='m3';
 UPDATE media SET file_name='changed.png' WHERE id='m1'`); err != nil {
		t.Fatal(err)
	}
	if dirtyEvent(t, db, "m1") <= before {
		t.Fatal("a change to an already visited media retained its old marker")
	}
	last := backfillBatch(t, db, 2)
	if last.Visited != 0 || last.Enqueued != 0 || !last.ScanComplete {
		t.Fatal("unexpected end of scan after identity move", last)
	}
	for _, id := range []string{"m0", "m1", "m1-moved", "m2"} {
		dirtyEvent(t, db, id)
	}
	var missing int
	if err := db.QueryRow(`SELECT COUNT(*) FROM media m LEFT JOIN search_media_dirty d ON d.media_id=m.id WHERE d.event_id IS NULL`).Scan(&missing); err != nil || missing != 0 {
		t.Fatal("new or moved media behind the cursor was missed", missing, err)
	}
}

func TestMediaBackfillBatchAndProgressShareTransaction(t *testing.T) {
	db := mediaIndexDB(t)
	if _, err := db.Exec(`DELETE FROM search_media_dirty`); err != nil {
		t.Fatal(err)
	}
	tx := beginMediaIndex(t, db, false)
	result, err := EnqueueMediaBackfillTx(t.Context(), tx, 2)
	if err != nil || result.Visited != 2 || result.Enqueued != 2 || result.ScanComplete {
		t.Fatal("uncommitted backfill batch", result, err)
	}
	dirtyEvent(t, tx, "m1")
	dirtyEvent(t, tx, "m2")
	expectNoDirtyEvent(t, db, "m1")
	var cursor sql.NullString
	if err := db.QueryRow(`SELECT after_media_id FROM search_media_backfill WHERE id=1`).Scan(&cursor); err != nil || cursor.Valid {
		t.Fatal("uncommitted progress escaped to another connection", cursor, err)
	}
	if err := tx.Rollback(); err != nil {
		t.Fatal(err)
	}
	expectNoDirtyEvent(t, db, "m1")
	if got := backfillBatch(t, db, 2); got != result {
		t.Fatal("rolled-back batch was not reproducible", result, got)
	}
	dirtyEvent(t, db, "m1")
	dirtyEvent(t, db, "m2")
}

func TestMediaBackfillLateFailureRollsBackProgressAndMarkers(t *testing.T) {
	db := mediaIndexDB(t)
	if _, err := db.Exec(`DELETE FROM search_media_dirty;
 CREATE TRIGGER fixture_fail_backfill BEFORE INSERT ON search_media_dirty WHEN NEW.media_id='m2' BEGIN SELECT RAISE(ABORT,'fixture backfill failure'); END`); err != nil {
		t.Fatal(err)
	}
	tx := beginMediaIndex(t, db, false)
	if _, err := tx.Exec(`INSERT INTO change_log(actor_scope,kind,resource_id,operation,version,payload_json,created_at) VALUES('system','media','fixture-backfill','upsert',1,'{}',0)`); err != nil {
		t.Fatal(err)
	}
	if _, err := tx.Exec(`INSERT INTO outbox_events(id,change_seq,created_at) SELECT 'fixture-backfill',seq,0 FROM change_log WHERE resource_id='fixture-backfill'`); err != nil {
		t.Fatal(err)
	}
	if _, err := EnqueueMediaBackfillTx(t.Context(), tx, 2); err == nil {
		t.Fatal("late marker failure was not returned")
	}
	if err := tx.Rollback(); err != nil {
		t.Fatal(err)
	}
	var cursor sql.NullString
	var complete bool
	var markers, changes, outbox int
	if err := db.QueryRow(`SELECT after_media_id,scan_complete,(SELECT COUNT(*) FROM search_media_dirty),(SELECT COUNT(*) FROM change_log WHERE resource_id='fixture-backfill'),(SELECT COUNT(*) FROM outbox_events WHERE id='fixture-backfill') FROM search_media_backfill WHERE id=1`).Scan(&cursor, &complete, &markers, &changes, &outbox); err != nil || cursor.Valid || complete || markers != 0 || changes != 0 || outbox != 0 {
		t.Fatal("failed batch left partial state", cursor, complete, markers, changes, outbox, err)
	}
	if _, err := db.Exec(`DROP TRIGGER fixture_fail_backfill`); err != nil {
		t.Fatal(err)
	}
	result := backfillBatch(t, db, 2)
	if result.Visited != 2 || result.Enqueued != 2 || result.ScanComplete {
		t.Fatal("retry did not repeat the rolled-back batch", result)
	}
	dirtyEvent(t, db, "m1")
	dirtyEvent(t, db, "m2")
}

func TestMediaBackfillRejectsLegacyNullIdentityUntilRepair(t *testing.T) {
	db, err := store.Open(t.Context(), filepath.Join(t.TempDir(), "legacy-backfill.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	old := fstest.MapFS{}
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
		old[name] = &fstest.MapFile{Data: data}
	}
	if err := store.Migrate(t.Context(), db, old); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`INSERT INTO libraries(id,name,created_at) VALUES('l','Library',0);
 INSERT INTO albums(id,library_id,source_name,created_at,updated_at) VALUES('a','l','Album',0,0);
 INSERT INTO media(id,album_id,kind,file_name,created_at,updated_at) VALUES(NULL,'a','image','null.png',0,0),('','a','image','empty.png',0,0)`); err != nil {
		t.Fatal(err)
	}
	if err := store.Migrate(t.Context(), db, migrations.Files); err != nil {
		t.Fatal(err)
	}
	tx := beginMediaIndex(t, db, false)
	if _, err := EnqueueMediaBackfillTx(t.Context(), tx, 10); !errors.Is(err, ErrInvalidMediaIdentity) {
		t.Fatal("null legacy identity did not fail closed", err)
	}
	if err := tx.Rollback(); err != nil {
		t.Fatal(err)
	}
	var cursor sql.NullString
	var complete bool
	var markers int
	if err := db.QueryRow(`SELECT after_media_id,scan_complete,(SELECT COUNT(*) FROM search_media_dirty) FROM search_media_backfill WHERE id=1`).Scan(&cursor, &complete, &markers); err != nil || cursor.Valid || complete || markers != 0 {
		t.Fatal("invalid identity advanced or marked the scan", cursor, complete, markers, err)
	}
	if _, err := db.Exec(`UPDATE media SET id='repaired' WHERE id IS NULL`); err != nil {
		t.Fatal(err)
	}
	existing := dirtyEvent(t, db, "repaired")
	result := backfillBatch(t, db, 10)
	if result.Visited != 2 || result.Enqueued != 1 || !result.ScanComplete {
		t.Fatal("repaired and empty identities were not processed", result)
	}
	dirtyEvent(t, db, "")
	if got := dirtyEvent(t, db, "repaired"); got != existing {
		t.Fatal("backfill replaced an existing dirty event", existing, got)
	}
}

func TestMediaBackfillValidatesBatchProfileAndCancellation(t *testing.T) {
	db := mediaIndexDB(t)
	if _, err := EnqueueMediaBackfillTx(t.Context(), nil, 1); !errors.Is(err, ErrInvalidBackfillBatch) {
		t.Fatal("nil transaction was accepted", err)
	}
	tx := beginMediaIndex(t, db, false)
	for _, limit := range []int{-1, 0, 129} {
		if _, err := EnqueueMediaBackfillTx(t.Context(), tx, limit); !errors.Is(err, ErrInvalidBackfillBatch) {
			t.Fatal("invalid batch was accepted", limit, err)
		}
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := EnqueueMediaBackfillTx(ctx, tx, 1); !errors.Is(err, context.Canceled) {
		t.Fatal("cancelled backfill was accepted", err)
	}
	if err := tx.Rollback(); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`UPDATE search_media_index_metadata SET postings_version='other-profile' WHERE id=1`); err != nil {
		t.Fatal(err)
	}
	tx = beginMediaIndex(t, db, false)
	if _, err := EnqueueMediaBackfillTx(t.Context(), tx, 1); !errors.Is(err, ErrTextVersion) {
		t.Fatal("changed index profile was accepted", err)
	}
	if err := tx.Rollback(); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`UPDATE search_media_index_metadata SET postings_version=? WHERE id=1`, LiteralPostingsVersion); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`UPDATE search_media_backfill SET postings_version='other-profile' WHERE id=1`); err != nil {
		t.Fatal(err)
	}
	tx = beginMediaIndex(t, db, false)
	if _, err := EnqueueMediaBackfillTx(t.Context(), tx, 1); !errors.Is(err, ErrTextVersion) {
		t.Fatal("changed backfill profile was accepted", err)
	}
	if err := tx.Rollback(); err != nil {
		t.Fatal(err)
	}
	var cursor sql.NullString
	var complete bool
	if err := db.QueryRow(`SELECT after_media_id,scan_complete FROM search_media_backfill WHERE id=1`).Scan(&cursor, &complete); err != nil || cursor.Valid || complete {
		t.Fatal("rejected batch advanced progress", cursor, complete, err)
	}
}

func TestMediaBackfillMissingStateDoesNotReturnCompletion(t *testing.T) {
	for _, statement := range []string{
		`DELETE FROM search_media_index_metadata WHERE id=1`,
		`DELETE FROM search_media_backfill WHERE id=1`,
	} {
		t.Run(statement, func(t *testing.T) {
			db := mediaIndexDB(t)
			if got := backfillBatch(t, db, 128); !got.ScanComplete {
				t.Fatal("fixture did not complete enumeration", got)
			}
			if _, err := db.Exec(statement); err != nil {
				t.Fatal(err)
			}
			tx := beginMediaIndex(t, db, false)
			if _, err := EnqueueMediaBackfillTx(t.Context(), tx, 1); !errors.Is(err, sql.ErrNoRows) {
				t.Fatal("missing profile or progress was treated as complete", err)
			}
			if err := tx.Rollback(); err != nil {
				t.Fatal(err)
			}
		})
	}
}

func TestMediaBackfillRejectsMalformedMediaIdentities(t *testing.T) {
	for _, tc := range []struct {
		name string
		id   any
	}{
		{"nul", "\x00bad"},
		{"invalid-utf8", string([]byte{0x80})},
		{"overlong", strings.Repeat("x", 4097)},
		{"blob", []byte("blob-id")},
	} {
		t.Run(tc.name, func(t *testing.T) {
			db := mediaIndexDB(t)
			if _, err := db.Exec(`INSERT INTO media(id,album_id,kind,file_name,created_at,updated_at) VALUES(?,'a','image','bad.png',0,0)`, tc.id); err != nil {
				t.Fatal(err)
			}
			if _, err := db.Exec(`DELETE FROM search_media_dirty`); err != nil {
				t.Fatal(err)
			}
			tx := beginMediaIndex(t, db, false)
			if _, err := EnqueueMediaBackfillTx(t.Context(), tx, 10); !errors.Is(err, ErrInvalidMediaIdentity) {
				t.Fatal("invalid stored media identity was accepted", err)
			}
			if err := tx.Rollback(); err != nil {
				t.Fatal(err)
			}
			var cursor sql.NullString
			var complete bool
			var markers int
			if err := db.QueryRow(`SELECT after_media_id,scan_complete,(SELECT COUNT(*) FROM search_media_dirty) FROM search_media_backfill WHERE id=1`).Scan(&cursor, &complete, &markers); err != nil || cursor.Valid || complete || markers != 0 {
				t.Fatal("invalid media advanced backfill", cursor, complete, markers, err)
			}
		})
	}
}

func TestMediaBackfillIncludesMaximumLengthIdentity(t *testing.T) {
	db := mediaIndexDB(t)
	id := strings.Repeat("x", 4096)
	if _, err := db.Exec(`INSERT INTO media(id,album_id,kind,file_name,created_at,updated_at) VALUES(?,'a','image','long.png',0,0)`, id); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`DELETE FROM search_media_dirty`); err != nil {
		t.Fatal(err)
	}
	result := backfillBatch(t, db, 128)
	if result.Visited != 4 || result.Enqueued != 4 || !result.ScanComplete {
		t.Fatal("maximum-length identity was not enumerated", result)
	}
	dirtyEvent(t, db, id)
}

func TestMediaBackfillConcurrentBatchesDoNotLoseMedia(t *testing.T) {
	db := mediaIndexDB(t)
	if _, err := db.Exec(`WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<40)
 INSERT INTO media(id,album_id,kind,file_name,created_at,updated_at) SELECT printf('z-%02d',x),'a','image','test.png',0,0 FROM n;
 DELETE FROM search_media_dirty`); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	const workers = 4
	results := make(chan error, workers)
	for range workers {
		go func() {
			for {
				tx, err := db.BeginTx(ctx, nil)
				if err != nil {
					results <- err
					return
				}
				batch, err := EnqueueMediaBackfillTx(ctx, tx, 4)
				if err != nil {
					_ = tx.Rollback()
					results <- err
					return
				}
				if err := tx.Commit(); err != nil {
					results <- err
					return
				}
				if batch.ScanComplete {
					results <- nil
					return
				}
			}
		}()
	}
	var firstErr error
	for range workers {
		if err := <-results; err != nil && firstErr == nil {
			firstErr = err
		}
	}
	if firstErr != nil {
		t.Fatal("concurrent backfill worker", firstErr)
	}
	var mediaCount, markers, missing int
	if err := db.QueryRow(`SELECT (SELECT COUNT(*) FROM media),(SELECT COUNT(*) FROM search_media_dirty),(SELECT COUNT(*) FROM media m LEFT JOIN search_media_dirty d ON d.media_id=m.id WHERE d.event_id IS NULL)`).Scan(&mediaCount, &markers, &missing); err != nil || mediaCount != 43 || markers != 43 || missing != 0 {
		t.Fatal("concurrent batches lost or duplicated work", mediaCount, markers, missing, err)
	}
}
