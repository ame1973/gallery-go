package search

import (
	"context"
	"database/sql"
	"fmt"
	"testing"
	"time"
)

type dirtyReader interface {
	QueryRowContext(context.Context, string, ...any) *sql.Row
}

func dirtyEvent(t *testing.T, reader dirtyReader, mediaID string) int64 {
	t.Helper()
	var event int64
	if err := reader.QueryRowContext(t.Context(), `SELECT event_id FROM search_media_dirty WHERE media_id=?`, mediaID).Scan(&event); err != nil || event < 1 {
		t.Fatalf("dirty event for %s: %d %v", mediaID, event, err)
	}
	return event
}

func expectNoDirtyEvent(t *testing.T, reader dirtyReader, mediaID string) {
	t.Helper()
	var count int
	if err := reader.QueryRowContext(t.Context(), `SELECT COUNT(*) FROM search_media_dirty WHERE media_id=?`, mediaID).Scan(&count); err != nil || count != 0 {
		t.Fatalf("unexpected dirty event for %s: %d %v", mediaID, count, err)
	}
}

func TestMediaDirtyTracksChangesAndRollback(t *testing.T) {
	db := mediaIndexDB(t)
	initial := dirtyEvent(t, db, "m1")
	if _, err := db.ExecContext(t.Context(), `UPDATE media SET file_name=file_name,version=version,width=7 WHERE id='m1'`); err != nil {
		t.Fatal(err)
	}
	if got := dirtyEvent(t, db, "m1"); got != initial {
		t.Fatal("unchanged filename and version replaced the marker", initial, got)
	}
	if _, err := db.ExecContext(t.Context(), `UPDATE media SET file_name='renamed.png' WHERE id='m1'`); err != nil {
		t.Fatal(err)
	}
	renamed := dirtyEvent(t, db, "m1")
	if renamed <= initial {
		t.Fatal("same-version filename change did not replace the marker", initial, renamed)
	}
	if _, err := db.ExecContext(t.Context(), `UPDATE OR IGNORE media SET version=version+1 WHERE id='m1'`); err != nil {
		t.Fatal(err)
	}
	versioned := dirtyEvent(t, db, "m1")
	if versioned <= renamed {
		t.Fatal("outer conflict policy suppressed the version-change marker", renamed, versioned)
	}
	if _, err := db.ExecContext(t.Context(), `INSERT OR IGNORE INTO media(id,album_id,kind,file_name,created_at,updated_at) VALUES('m1','a','image','ignored.png',0,0)`); err != nil {
		t.Fatal(err)
	}
	if got := dirtyEvent(t, db, "m1"); got != versioned {
		t.Fatal("ignored insert changed the marker", versioned, got)
	}

	tx := beginMediaIndex(t, db, false)
	if _, err := tx.ExecContext(t.Context(), `UPDATE media SET file_name='rolled-back.png',version=version+1 WHERE id='m1'`); err != nil {
		t.Fatal(err)
	}
	if got := dirtyEvent(t, tx, "m1"); got <= versioned {
		t.Fatal("transaction did not create a newer marker", versioned, got)
	}
	if _, err := tx.ExecContext(t.Context(), `INSERT INTO change_log(actor_scope,kind,resource_id,operation,version,payload_json,created_at) VALUES('system','media','m1','upsert',3,'{}',0)`); err != nil {
		t.Fatal(err)
	}
	if _, err := tx.ExecContext(t.Context(), `INSERT INTO outbox_events(id,change_seq,created_at) SELECT 'dirty-rollback',seq,0 FROM change_log WHERE resource_id='m1'`); err != nil {
		t.Fatal(err)
	}
	if _, err := tx.ExecContext(t.Context(), `INSERT INTO nonexistent_dirty_fixture VALUES(1)`); err == nil {
		t.Fatal("late fixture error did not occur")
	}
	if err := tx.Rollback(); err != nil {
		t.Fatal(err)
	}
	var name string
	var version int64
	var changes, outbox int
	if err := db.QueryRowContext(t.Context(), `SELECT file_name,version,(SELECT COUNT(*) FROM change_log WHERE resource_id='m1'),(SELECT COUNT(*) FROM outbox_events WHERE id='dirty-rollback') FROM media WHERE id='m1'`).Scan(&name, &version, &changes, &outbox); err != nil || name != "renamed.png" || version != 2 || changes != 0 || outbox != 0 {
		t.Fatal("late failure left partial business or journal changes", name, version, changes, outbox, err)
	}
	if got := dirtyEvent(t, db, "m1"); got != versioned {
		t.Fatal("late failure left a new marker", versioned, got)
	}

	if _, err := db.ExecContext(t.Context(), `CREATE TRIGGER fixture_reject_dirty BEFORE INSERT ON search_media_dirty BEGIN SELECT RAISE(ABORT,'fixture dirty failure'); END`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.ExecContext(t.Context(), `UPDATE OR IGNORE media SET file_name='must-not-commit.png' WHERE id='m1'`); err == nil {
		t.Fatal("dirty-marker failure did not abort the media mutation")
	}
	if err := db.QueryRowContext(t.Context(), `SELECT file_name FROM media WHERE id='m1'`).Scan(&name); err != nil || name != "renamed.png" {
		t.Fatal("dirty-marker failure changed media", name, err)
	}
	if got := dirtyEvent(t, db, "m1"); got != versioned {
		t.Fatal("dirty-marker failure lost the previous marker", versioned, got)
	}
}

func TestMediaDirtyVersionMatchDoesNotProveIndexIsCurrent(t *testing.T) {
	db := mediaIndexDB(t)
	tx := beginMediaIndex(t, db, false)
	if err := IndexMediaTx(t.Context(), tx, "m1"); err != nil {
		t.Fatal(err)
	}
	if _, err := tx.ExecContext(t.Context(), `DELETE FROM search_media_dirty WHERE media_id='m1'`); err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	if _, err := db.ExecContext(t.Context(), `UPDATE media SET file_name='Changed 新.png' WHERE id='m1'`); err != nil {
		t.Fatal(err)
	}
	event := dirtyEvent(t, db, "m1")
	var currentVersion, indexedVersion int64
	if err := db.QueryRowContext(t.Context(), `SELECT m.version,d.media_version FROM media m JOIN search_media_documents d ON d.media_id=m.id WHERE m.id='m1'`).Scan(&currentVersion, &indexedVersion); err != nil || currentVersion != indexedVersion {
		t.Fatal("fixture did not retain equal but stale versions", currentVersion, indexedVersion, err)
	}
	expectMediaIndexHits(t, db, "台", "m1")
	expectMediaIndexHits(t, db, "新")

	maintain := func(tx *sql.Tx) {
		t.Helper()
		if err := IndexMediaTx(t.Context(), tx, "m1"); err != nil {
			t.Fatal(err)
		}
		result, err := tx.ExecContext(t.Context(), `DELETE FROM search_media_dirty WHERE media_id='m1' AND event_id=?`, event)
		if err != nil {
			t.Fatal(err)
		}
		if count, err := result.RowsAffected(); err != nil || count != 1 {
			t.Fatal("fixture did not clear its current marker", count, err)
		}
	}
	tx = beginMediaIndex(t, db, false)
	maintain(tx)
	expectMediaIndexHits(t, tx, "新", "m1")
	expectNoDirtyEvent(t, tx, "m1")
	expectMediaIndexHits(t, db, "台", "m1")
	if got := dirtyEvent(t, db, "m1"); got != event {
		t.Fatal("uncommitted maintenance changed the outside snapshot", event, got)
	}
	if err := tx.Rollback(); err != nil {
		t.Fatal(err)
	}
	expectMediaIndexHits(t, db, "台", "m1")
	if got := dirtyEvent(t, db, "m1"); got != event {
		t.Fatal("rolled-back maintenance lost the marker", event, got)
	}
	tx = beginMediaIndex(t, db, false)
	maintain(tx)
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	expectNoDirtyEvent(t, db, "m1")
	expectMediaIndexHits(t, db, "台")
	expectMediaIndexHits(t, db, "新", "m1")
}

func TestMediaDirtySnapshotMatchesMediaSnapshot(t *testing.T) {
	db := mediaIndexDB(t)
	before := beginMediaIndex(t, db, true)
	defer before.Rollback()
	original := dirtyEvent(t, before, "m1")
	if _, err := db.ExecContext(t.Context(), `UPDATE media SET file_name='snapshot.png',version=version+1 WHERE id='m1'`); err != nil {
		t.Fatal(err)
	}
	var name string
	var version int64
	if err := before.QueryRowContext(t.Context(), `SELECT file_name,version FROM media WHERE id='m1'`).Scan(&name, &version); err != nil || name != "Blue 台.png" || version != 1 {
		t.Fatal("old snapshot changed", name, version, err)
	}
	if got := dirtyEvent(t, before, "m1"); got != original {
		t.Fatal("old snapshot mixed a newer marker", original, got)
	}
	if got := dirtyEvent(t, db, "m1"); got <= original {
		t.Fatal("new snapshot lacks the newer marker", original, got)
	}
	if err := before.Rollback(); err != nil {
		t.Fatal(err)
	}
}

func TestMediaDirtyTokensSurviveClearDeleteAndReplace(t *testing.T) {
	db := mediaIndexDB(t)
	first := dirtyEvent(t, db, "m1")
	if _, err := db.ExecContext(t.Context(), `DELETE FROM search_media_dirty WHERE media_id='m1'`); err != nil {
		t.Fatal(err)
	}
	expectNoDirtyEvent(t, db, "m1")
	if _, err := db.ExecContext(t.Context(), `UPDATE media SET file_name='new-name.png' WHERE id='m1'`); err != nil {
		t.Fatal(err)
	}
	second := dirtyEvent(t, db, "m1")
	if second <= first {
		t.Fatal("a committed marker token was reused after clearing", first, second)
	}
	result, err := db.ExecContext(t.Context(), `DELETE FROM search_media_dirty WHERE media_id='m1' AND event_id=?`, first)
	if err != nil {
		t.Fatal(err)
	}
	if count, err := result.RowsAffected(); err != nil || count != 0 || dirtyEvent(t, db, "m1") != second {
		t.Fatal("stale token cleared a newer marker", count, err)
	}
	tx := beginMediaIndex(t, db, false)
	if err := IndexMediaTx(t.Context(), tx, "m1"); err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	expectMediaIndexHits(t, db, "new-name", "m1")
	if _, err := db.ExecContext(t.Context(), `DELETE FROM media WHERE id='m1'`); err != nil {
		t.Fatal(err)
	}
	expectNoDirtyEvent(t, db, "m1")
	expectMediaIndexHits(t, db, "new-name")
	if _, err := db.ExecContext(t.Context(), `INSERT INTO media(id,album_id,kind,file_name,created_at,updated_at) VALUES('m1','a','image','recreated.png',0,0)`); err != nil {
		t.Fatal(err)
	}
	third := dirtyEvent(t, db, "m1")
	if third <= second {
		t.Fatal("a committed marker token was reused after media recreation", second, third)
	}
	tx = beginMediaIndex(t, db, false)
	if err := IndexMediaTx(t.Context(), tx, "m1"); err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	if _, err := db.ExecContext(t.Context(), `INSERT OR REPLACE INTO media(id,album_id,kind,file_name,created_at,updated_at) VALUES('m1','a','image','replacement.png',0,0)`); err != nil {
		t.Fatal(err)
	}
	fourth := dirtyEvent(t, db, "m1")
	if fourth <= third {
		t.Fatal("replaced media did not receive a fresh marker", third, fourth)
	}
	expectMediaIndexHits(t, db, "recreated")
	var count int
	if err := db.QueryRowContext(t.Context(), `SELECT COUNT(*) FROM search_media_dirty WHERE media_id='m1'`).Scan(&count); err != nil || count != 1 {
		t.Fatal("media has zero or multiple markers", count, err)
	}
}

func TestMediaDirtyIdentityChangesRemainTracked(t *testing.T) {
	db := mediaIndexDB(t)
	original := dirtyEvent(t, db, "m1")
	if _, err := db.ExecContext(t.Context(), `UPDATE OR IGNORE media SET id='renamed-id' WHERE id='m1'`); err != nil {
		t.Fatal(err)
	}
	expectNoDirtyEvent(t, db, "m1")
	changed := dirtyEvent(t, db, "renamed-id")
	if changed <= original {
		t.Fatal("identity change did not create a new marker", original, changed)
	}
	if _, err := db.ExecContext(t.Context(), `UPDATE OR IGNORE media SET id=NULL WHERE id='renamed-id'`); err == nil {
		t.Fatal("nullable identity was accepted")
	}
	if _, err := db.ExecContext(t.Context(), `INSERT OR IGNORE INTO media(id,album_id,kind,file_name,created_at,updated_at) VALUES(NULL,'a','image','null.png',0,0)`); err == nil {
		t.Fatal("nullable inserted identity was accepted")
	}
	if got := dirtyEvent(t, db, "renamed-id"); got != changed {
		t.Fatal("invalid identity mutation changed the marker", changed, got)
	}
}

func TestMediaDirtyTracksUpsertAndIdentityReplace(t *testing.T) {
	db := mediaIndexDB(t)
	first := dirtyEvent(t, db, "m1")
	if _, err := db.ExecContext(t.Context(), `INSERT INTO media(id,album_id,kind,file_name,created_at,updated_at) VALUES('m1','a','image','upserted.png',0,0) ON CONFLICT(id) DO UPDATE SET file_name=excluded.file_name`); err != nil {
		t.Fatal(err)
	}
	updated := dirtyEvent(t, db, "m1")
	if updated <= first {
		t.Fatal("upsert did not mark its same-version rename", first, updated)
	}
	if _, err := db.ExecContext(t.Context(), `INSERT INTO media(id,album_id,kind,file_name,created_at,updated_at) VALUES('m1','a','image','ignored.png',0,0) ON CONFLICT(id) DO NOTHING`); err != nil {
		t.Fatal(err)
	}
	if got := dirtyEvent(t, db, "m1"); got != updated {
		t.Fatal("ignored upsert changed the marker", updated, got)
	}
	other := dirtyEvent(t, db, "m2")
	tx := beginMediaIndex(t, db, false)
	if err := IndexMediaTx(t.Context(), tx, "m1"); err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	if _, err := db.ExecContext(t.Context(), `UPDATE OR REPLACE media SET id='m2' WHERE id='m1'`); err == nil {
		t.Fatal("identity replacement bypassed a document's foreign key")
	}
	if got := dirtyEvent(t, db, "m1"); got != updated {
		t.Fatal("failed identity replacement lost its marker", updated, got)
	}
	if got := dirtyEvent(t, db, "m2"); got != other {
		t.Fatal("failed identity replacement lost the other marker", other, got)
	}
	expectMediaIndexHits(t, db, "upserted", "m1")
	if _, err := db.ExecContext(t.Context(), `DELETE FROM search_media_documents WHERE media_id='m1'`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.ExecContext(t.Context(), `UPDATE OR REPLACE media SET id='m2' WHERE id='m1'`); err != nil {
		t.Fatal(err)
	}
	expectNoDirtyEvent(t, db, "m1")
	replaced := dirtyEvent(t, db, "m2")
	if replaced <= updated || replaced <= other {
		t.Fatal("identity replacement did not mark the surviving media", updated, other, replaced)
	}
	var name string
	if err := db.QueryRowContext(t.Context(), `SELECT file_name FROM media WHERE id='m2'`).Scan(&name); err != nil || name != "upserted.png" {
		t.Fatal("identity replacement retained the wrong media", name, err)
	}
}

func TestMediaDirtyConcurrentWritersLeaveCurrentMarker(t *testing.T) {
	db := mediaIndexDB(t)
	initial := dirtyEvent(t, db, "m1")
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	const writers = 12
	results := make(chan error, writers)
	for index := range writers {
		go func() {
			_, err := db.ExecContext(ctx, `UPDATE media SET file_name=?,version=version+1 WHERE id='m1'`, fmt.Sprintf("concurrent-%02d.png", index))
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
		t.Fatal("concurrent media writer", firstErr)
	}
	var version int64
	if err := db.QueryRowContext(t.Context(), `SELECT version FROM media WHERE id='m1'`).Scan(&version); err != nil || version != writers+1 {
		t.Fatal("media updates were lost", version, err)
	}
	current := dirtyEvent(t, db, "m1")
	if current <= initial {
		t.Fatal("concurrent changes left the original token", initial, current)
	}
	result, err := db.ExecContext(t.Context(), `DELETE FROM search_media_dirty WHERE media_id='m1' AND event_id=?`, initial)
	if err != nil {
		t.Fatal(err)
	}
	if count, err := result.RowsAffected(); err != nil || count != 0 || dirtyEvent(t, db, "m1") != current {
		t.Fatal("stale concurrent token cleared the current marker", count, err)
	}
}
