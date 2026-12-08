package search

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"
)

func TestIndexDirtyMediaAtomicPublicationAndReplay(t *testing.T) {
	db := mediaIndexDB(t)
	event := dirtyEvent(t, db, "m1")
	tx := beginMediaIndex(t, db, false)
	applied, err := IndexDirtyMediaTx(t.Context(), tx, "m1", event)
	if err != nil || !applied {
		t.Fatal("pending marker was not indexed", applied, err)
	}
	expectMediaIndexHits(t, tx, "台", "m1")
	expectNoDirtyEvent(t, tx, "m1")
	expectMediaIndexHits(t, db, "台")
	if got := dirtyEvent(t, db, "m1"); got != event {
		t.Fatal("uncommitted publication changed the external marker", event, got)
	}
	if err := tx.Rollback(); err != nil {
		t.Fatal(err)
	}
	expectMediaIndexHits(t, db, "台")
	if got := dirtyEvent(t, db, "m1"); got != event {
		t.Fatal("rollback lost the marker", event, got)
	}
	tx = beginMediaIndex(t, db, false)
	applied, err = IndexDirtyMediaTx(t.Context(), tx, "m1", event)
	if err != nil || !applied {
		t.Fatal("rolled-back publication could not retry", applied, err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	expectMediaIndexHits(t, db, "台", "m1")
	expectNoDirtyEvent(t, db, "m1")
	dirtyEvent(t, db, "m2")
	tx = beginMediaIndex(t, db, false)
	applied, err = IndexDirtyMediaTx(t.Context(), tx, "m1", event)
	if err != nil || applied {
		t.Fatal("committed marker replay was not a no-op", applied, err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
}

func TestIndexDirtyMediaRejectsStaleEventAndRecreatedIdentity(t *testing.T) {
	db := mediaIndexDB(t)
	old := dirtyEvent(t, db, "m1")
	if _, err := db.Exec(`UPDATE media SET file_name='Changed 新.png' WHERE id='m1'`); err != nil {
		t.Fatal(err)
	}
	current := dirtyEvent(t, db, "m1")
	if current <= old {
		t.Fatal("fixture did not create a newer marker", old, current)
	}
	tx := beginMediaIndex(t, db, false)
	applied, err := IndexDirtyMediaTx(t.Context(), tx, "m1", old)
	if err != nil || applied {
		t.Fatal("stale event was allowed to publish", applied, err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	if got := dirtyEvent(t, db, "m1"); got != current {
		t.Fatal("stale event removed the current marker", current, got)
	}
	expectMediaIndexHits(t, db, "新")
	if _, err := db.Exec(`DELETE FROM media WHERE id='m1';
 INSERT INTO media(id,album_id,kind,file_name,created_at,updated_at) VALUES('m1','a','image','Recreated 新.png',0,0)`); err != nil {
		t.Fatal(err)
	}
	recreated := dirtyEvent(t, db, "m1")
	if recreated <= current {
		t.Fatal("recreated identity reused its old event", current, recreated)
	}
	tx = beginMediaIndex(t, db, false)
	applied, err = IndexDirtyMediaTx(t.Context(), tx, "m1", current)
	if err != nil || applied {
		t.Fatal("old event applied to the recreated identity", applied, err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	if got := dirtyEvent(t, db, "m1"); got != recreated {
		t.Fatal("old event removed recreated marker", recreated, got)
	}
	tx = beginMediaIndex(t, db, false)
	applied, err = IndexDirtyMediaTx(t.Context(), tx, "m1", recreated)
	if err != nil || !applied {
		t.Fatal("recreated media was not indexed", applied, err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	expectMediaIndexHits(t, db, "recreated", "m1")
	expectNoDirtyEvent(t, db, "m1")
}

func TestIndexDirtyMediaReplacesSameVersionStaleDocument(t *testing.T) {
	db := mediaIndexDB(t)
	old := dirtyEvent(t, db, "m1")
	tx := beginMediaIndex(t, db, false)
	if applied, err := IndexDirtyMediaTx(t.Context(), tx, "m1", old); err != nil || !applied {
		t.Fatal("initial publication failed", applied, err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`UPDATE media SET file_name='Changed 新.png' WHERE id='m1'`); err != nil {
		t.Fatal(err)
	}
	current := dirtyEvent(t, db, "m1")
	if current <= old {
		t.Fatal("same-version rename did not create a new marker", old, current)
	}
	tx = beginMediaIndex(t, db, false)
	if applied, err := IndexDirtyMediaTx(t.Context(), tx, "m1", current); err != nil || !applied {
		t.Fatal("replacement publication failed", applied, err)
	}
	expectMediaIndexHits(t, tx, "台")
	expectMediaIndexHits(t, tx, "新", "m1")
	expectMediaIndexHits(t, db, "台", "m1")
	if err := tx.Rollback(); err != nil {
		t.Fatal(err)
	}
	expectMediaIndexHits(t, db, "台", "m1")
	expectMediaIndexHits(t, db, "新")
	if got := dirtyEvent(t, db, "m1"); got != current {
		t.Fatal("rollback did not retain the new marker", current, got)
	}
	tx = beginMediaIndex(t, db, false)
	if applied, err := IndexDirtyMediaTx(t.Context(), tx, "m1", current); err != nil || !applied {
		t.Fatal("replacement retry failed", applied, err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	expectMediaIndexHits(t, db, "台")
	expectMediaIndexHits(t, db, "新", "m1")
	expectNoDirtyEvent(t, db, "m1")
}

func TestIndexDirtyMediaFailureLeavesMarkerAndDocumentUnchanged(t *testing.T) {
	for _, tc := range []struct {
		name, setup string
	}{
		{"document", `CREATE TRIGGER fail_dirty_document BEFORE INSERT ON search_media_documents BEGIN SELECT RAISE(ABORT,'fixture document failure'); END`},
		{"marker", `CREATE TRIGGER fail_dirty_delete BEFORE DELETE ON search_media_dirty WHEN OLD.media_id='m1' BEGIN SELECT RAISE(ABORT,'fixture marker failure'); END`},
		{"marker-changed", `CREATE TRIGGER change_dirty_marker AFTER INSERT ON search_media_documents WHEN NEW.media_id='m1' BEGIN DELETE FROM search_media_dirty WHERE media_id=NEW.media_id; END`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			db := mediaIndexDB(t)
			event := dirtyEvent(t, db, "m1")
			if _, err := db.Exec(tc.setup); err != nil {
				t.Fatal(err)
			}
			tx := beginMediaIndex(t, db, false)
			if applied, err := IndexDirtyMediaTx(t.Context(), tx, "m1", event); err == nil || applied {
				t.Fatal("fixture failure was reported as successful", applied, err)
			}
			if err := tx.Rollback(); err != nil {
				t.Fatal(err)
			}
			if got := dirtyEvent(t, db, "m1"); got != event {
				t.Fatal("failure changed the pending marker", event, got)
			}
			expectMediaIndexHits(t, db, "台")
			var documents int
			if err := db.QueryRow(`SELECT COUNT(*) FROM search_media_documents`).Scan(&documents); err != nil || documents != 0 {
				t.Fatal("failed publication left a document", documents, err)
			}
		})
	}
}

func TestIndexDirtyMediaValidatesInputProfileAndCancellation(t *testing.T) {
	if _, err := IndexDirtyMediaTx(t.Context(), nil, "m1", 1); err == nil {
		t.Fatal("nil transaction was accepted")
	}
	db := mediaIndexDB(t)
	event := dirtyEvent(t, db, "m1")
	tx := beginMediaIndex(t, db, false)
	for _, id := range []string{"nul\x00id", string([]byte{0x80}), strings.Repeat("x", maxMediaIDBytes+1)} {
		if _, err := IndexDirtyMediaTx(t.Context(), tx, id, event); !errors.Is(err, ErrInvalidMediaIdentity) {
			t.Fatal("invalid identity accepted", err)
		}
	}
	for _, id := range []int64{0, -1} {
		if _, err := IndexDirtyMediaTx(t.Context(), tx, "m1", id); err == nil {
			t.Fatal("invalid event ID accepted", id)
		}
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := IndexDirtyMediaTx(ctx, tx, "m1", event); !errors.Is(err, context.Canceled) {
		t.Fatal("cancelled operation was accepted", err)
	}
	if err := tx.Rollback(); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`UPDATE search_media_index_metadata SET postings_version='other-profile' WHERE id=1`); err != nil {
		t.Fatal(err)
	}
	tx = beginMediaIndex(t, db, false)
	if _, err := IndexDirtyMediaTx(t.Context(), tx, "m1", event); !errors.Is(err, ErrTextVersion) {
		t.Fatal("mismatched postings profile was accepted", err)
	}
	if err := tx.Rollback(); err != nil {
		t.Fatal(err)
	}
	if got := dirtyEvent(t, db, "m1"); got != event {
		t.Fatal("rejected operation changed the marker", event, got)
	}
	expectMediaIndexHits(t, db, "台")
}

func TestIndexDirtyMediaRejectsBlobMarkerIdentity(t *testing.T) {
	db := mediaIndexDB(t)
	blob := []byte("blob-id")
	if _, err := db.Exec(`INSERT INTO media(id,album_id,kind,file_name,created_at,updated_at) VALUES(?,'a','image','blob.png',0,0)`, blob); err != nil {
		t.Fatal(err)
	}
	var event int64
	if err := db.QueryRow(`SELECT event_id FROM search_media_dirty WHERE media_id=?`, blob).Scan(&event); err != nil {
		t.Fatal(err)
	}
	tx := beginMediaIndex(t, db, false)
	if applied, err := IndexDirtyMediaTx(t.Context(), tx, string(blob), event); !errors.Is(err, ErrInvalidMediaIdentity) || applied {
		t.Fatal("BLOB marker identity was silently treated as absent", applied, err)
	}
	if err := tx.Rollback(); err != nil {
		t.Fatal(err)
	}
	var remaining int
	if err := db.QueryRow(`SELECT COUNT(*) FROM search_media_dirty WHERE event_id=? AND media_id=?`, event, blob).Scan(&remaining); err != nil || remaining != 1 {
		t.Fatal("invalid BLOB marker was lost", remaining, err)
	}
}

func TestIndexDirtyMediaRejectsInvalidTextMarkerIdentity(t *testing.T) {
	for _, tc := range []struct {
		name string
		id   any
	}{
		{"invalid-utf8", []byte{0x80}},
		{"nul", []byte("nul\x00id")},
		{"oversize", []byte(strings.Repeat("x", maxMediaIDBytes+1))},
	} {
		t.Run(tc.name, func(t *testing.T) {
			db := mediaIndexDB(t)
			if _, err := db.Exec(`INSERT INTO media(id,album_id,kind,file_name,created_at,updated_at) VALUES(CAST(? AS TEXT),'a','image','invalid.png',0,0)`, tc.id); err != nil {
				t.Fatal(err)
			}
			var event int64
			if err := db.QueryRow(`SELECT MAX(event_id) FROM search_media_dirty`).Scan(&event); err != nil {
				t.Fatal(err)
			}
			tx := beginMediaIndex(t, db, false)
			if applied, err := IndexDirtyMediaTx(t.Context(), tx, "valid", event); !errors.Is(err, ErrInvalidMediaIdentity) || applied {
				t.Fatal("invalid stored marker identity was accepted", applied, err)
			}
			if err := tx.Rollback(); err != nil {
				t.Fatal(err)
			}
			var remaining int
			if err := db.QueryRow(`SELECT COUNT(*) FROM search_media_dirty WHERE event_id=?`, event).Scan(&remaining); err != nil || remaining != 1 {
				t.Fatal("invalid marker was lost", remaining, err)
			}
		})
	}
}

func TestIndexDirtyMediaMismatchedValidMarkerIsNoOp(t *testing.T) {
	db := mediaIndexDB(t)
	event := dirtyEvent(t, db, "m1")
	tx := beginMediaIndex(t, db, false)
	if applied, err := IndexDirtyMediaTx(t.Context(), tx, "m2", event); err != nil || applied {
		t.Fatal("another media marker was applied", applied, err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	if got := dirtyEvent(t, db, "m1"); got != event {
		t.Fatal("mismatched marker changed", event, got)
	}
	expectMediaIndexHits(t, db, "台")
}

func TestIndexDirtyMediaConcurrentConsumersApplyOnlyOnce(t *testing.T) {
	db := mediaIndexDB(t)
	event := dirtyEvent(t, db, "m1")
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	type outcome struct {
		applied bool
		err     error
	}
	start := make(chan struct{})
	results := make(chan outcome, 2)
	for range 2 {
		go func() {
			<-start
			tx, err := db.BeginTx(ctx, nil)
			if err != nil {
				results <- outcome{err: err}
				return
			}
			defer tx.Rollback()
			applied, err := IndexDirtyMediaTx(ctx, tx, "m1", event)
			if err == nil {
				err = tx.Commit()
			}
			results <- outcome{applied, err}
		}()
	}
	close(start)
	first, second := <-results, <-results
	if first.err != nil || second.err != nil || first.applied == second.applied {
		t.Fatal("concurrent consumers did not apply exactly once", first, second)
	}
	expectMediaIndexHits(t, db, "台", "m1")
	expectNoDirtyEvent(t, db, "m1")
	dirtyEvent(t, db, "m2")
}

func TestIndexDirtyMediaHandlesEmptyAndMissingIdentity(t *testing.T) {
	db := mediaIndexDB(t)
	if _, err := db.Exec(`INSERT INTO media(id,album_id,kind,file_name,created_at,updated_at) VALUES('','a','image','empty-name.png',0,0)`); err != nil {
		t.Fatal(err)
	}
	event := dirtyEvent(t, db, "")
	tx := beginMediaIndex(t, db, false)
	applied, err := IndexDirtyMediaTx(t.Context(), tx, "", event)
	if err != nil || !applied {
		t.Fatal("valid empty media identity was skipped", applied, err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	expectMediaIndexHits(t, db, "empty-name", "")
	expectNoDirtyEvent(t, db, "")
	tx = beginMediaIndex(t, db, false)
	applied, err = IndexDirtyMediaTx(t.Context(), tx, "unknown", event)
	if err != nil || applied {
		t.Fatal("unknown marker was not a no-op", applied, err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
}
