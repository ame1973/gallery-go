package search

import (
	"bufio"
	"bytes"
	"context"
	"database/sql"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"testing"
	"time"

	"gallerygo/internal/store"
	"gallerygo/migrations"
)

func TestMediaBackfillCrashBeforeCommit(t *testing.T) {
	if os.Getenv("GALLERYGO_BACKFILL_CRASH_CHILD") == "1" {
		mediaBackfillCrashChild(t)
		return
	}
	db := mediaIndexDB(t)
	if _, err := db.Exec(`DELETE FROM search_media_dirty`); err != nil {
		t.Fatal(err)
	}
	if batch := backfillBatch(t, db, 1); batch.Visited != 1 || batch.Enqueued != 1 || batch.ScanComplete {
		t.Fatal("first batch", batch)
	}
	original := dirtyEvent(t, db, "m1")
	var sequence int
	var name, path string
	if err := db.QueryRow(`PRAGMA database_list`).Scan(&sequence, &name, &path); err != nil || name != "main" || path == "" {
		t.Fatal("temporary database identity", sequence, name, path, err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	nonce := store.NewID()
	marker, err := os.OpenFile(filepath.Join(filepath.Dir(path), ".search-backfill-crash-test"), os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := marker.WriteString(nonce); err != nil {
		marker.Close()
		t.Fatal(err)
	}
	if err := marker.Close(); err != nil {
		t.Fatal(err)
	}
	command := exec.Command(os.Args[0], "-test.run=^TestMediaBackfillCrashBeforeCommit$", "-test.timeout=1m")
	command.Env = append(os.Environ(), "GALLERYGO_BACKFILL_CRASH_CHILD=1", "GALLERYGO_BACKFILL_CRASH_DB="+path, "GALLERYGO_BACKFILL_CRASH_NONCE="+nonce)
	var stderr bytes.Buffer
	command.Stderr = &stderr
	stdout, err := command.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := command.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() {
		if command.ProcessState == nil {
			_ = command.Process.Kill()
			_ = command.Wait()
		}
	}()
	type readyResult struct {
		line string
		err  error
	}
	ready := make(chan readyResult, 1)
	go func() {
		line, err := bufio.NewReader(stdout).ReadString('\n')
		ready <- readyResult{line: line, err: err}
	}()
	select {
	case result := <-ready:
		if result.err != nil || result.line != "search-backfill-uncommitted\n" {
			_ = command.Process.Kill()
			_ = command.Wait()
			t.Fatalf("child did not reach its checkpoint: %q %v stderr=%s", result.line, result.err, stderr.String())
		}
	case <-time.After(20 * time.Second):
		t.Fatal("child did not reach its uncommitted checkpoint")
	}
	if err := command.Process.Kill(); err != nil {
		t.Fatal("kill owned child", err)
	}
	err = command.Wait()
	var exit *exec.ExitError
	if !errors.As(err, &exit) {
		t.Fatal("expected the owned child to terminate abruptly", err)
	}
	status, ok := exit.Sys().(syscall.WaitStatus)
	if !ok || !status.Signaled() || status.Signal() != syscall.SIGKILL {
		t.Fatal("owned child did not terminate through SIGKILL", err)
	}
	reopened, err := store.Open(t.Context(), path)
	if err != nil {
		t.Fatal(err)
	}
	defer reopened.Close()
	if err := store.VerifySchema(t.Context(), reopened, migrations.Files); err != nil {
		t.Fatal(err)
	}
	var cursor sql.NullString
	var complete bool
	var markers, changes, outbox int
	if err := reopened.QueryRow(`SELECT after_media_id,scan_complete,(SELECT COUNT(*) FROM search_media_dirty),(SELECT COUNT(*) FROM change_log WHERE resource_id='crash-backfill'),(SELECT COUNT(*) FROM outbox_events WHERE id='crash-backfill') FROM search_media_backfill WHERE id=1`).Scan(&cursor, &complete, &markers, &changes, &outbox); err != nil || !cursor.Valid || cursor.String != "m1" || complete || markers != 1 || changes != 0 || outbox != 0 {
		t.Fatal("uncommitted batch survived restart", cursor, complete, markers, changes, outbox, err)
	}
	if got := dirtyEvent(t, reopened, "m1"); got != original {
		t.Fatal("previously committed marker changed", original, got)
	}
	expectNoDirtyEvent(t, reopened, "m2")
	if batch := backfillBatch(t, reopened, 1); batch.Visited != 1 || batch.Enqueued != 1 || batch.ScanComplete {
		t.Fatal("restarted batch was not retried", batch)
	}
	dirtyEvent(t, reopened, "m2")
}

func mediaBackfillCrashChild(t *testing.T) {
	t.Helper()
	path, nonce := os.Getenv("GALLERYGO_BACKFILL_CRASH_DB"), os.Getenv("GALLERYGO_BACKFILL_CRASH_NONCE")
	if path == "" || nonce == "" {
		t.Fatal("missing isolated crash-test identity")
	}
	marker, err := os.ReadFile(filepath.Join(filepath.Dir(path), ".search-backfill-crash-test"))
	if err != nil || string(marker) != nonce {
		t.Fatal("missing private crash-test marker")
	}
	db, err := store.Open(context.Background(), path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if err := store.VerifySchema(t.Context(), db, migrations.Files); err != nil {
		t.Fatal(err)
	}
	tx, err := db.BeginTx(t.Context(), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	batch, err := EnqueueMediaBackfillTx(t.Context(), tx, 1)
	if err != nil || batch.Visited != 1 || batch.Enqueued != 1 || batch.ScanComplete {
		t.Fatal("uncommitted child batch", batch, err)
	}
	if _, err := tx.Exec(`INSERT INTO change_log(actor_scope,kind,resource_id,operation,version,payload_json,created_at) VALUES('system','media','crash-backfill','upsert',1,'{}',0)`); err != nil {
		t.Fatal(err)
	}
	if _, err := tx.Exec(`INSERT INTO outbox_events(id,change_seq,created_at) SELECT 'crash-backfill',seq,0 FROM change_log WHERE resource_id='crash-backfill'`); err != nil {
		t.Fatal(err)
	}
	if _, err := fmt.Fprintln(os.Stdout, "search-backfill-uncommitted"); err != nil {
		t.Fatal(err)
	}
	// The parent kills this owned child while its writer transaction is open.
	time.Sleep(time.Minute)
	t.Fatal("parent did not terminate the owned child")
}
