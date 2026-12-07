package search

import (
	"bufio"
	"bytes"
	"context"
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

func TestMediaIndexCrashBeforeCommit(t *testing.T) {
	if os.Getenv("GALLERYGO_SEARCH_INDEX_CRASH_CHILD") == "1" {
		mediaIndexCrashChild(t)
		return
	}
	db := mediaIndexDB(t)
	originalDirtyEvent := dirtyEvent(t, db, "m1")
	tx := beginMediaIndex(t, db, false)
	if err := IndexMediaTx(t.Context(), tx, "m1"); err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	var sequence int
	var name, path string
	if err := db.QueryRow(`PRAGMA database_list`).Scan(&sequence, &name, &path); err != nil || name != "main" || path == "" {
		t.Fatal("temporary database identity", sequence, name, path, err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	nonce := store.NewID()
	marker, err := os.OpenFile(filepath.Join(filepath.Dir(path), ".search-media-crash-test"), os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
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
	command := exec.Command(os.Args[0], "-test.run=^TestMediaIndexCrashBeforeCommit$", "-test.timeout=1m")
	command.Env = append(os.Environ(), "GALLERYGO_SEARCH_INDEX_CRASH_CHILD=1", "GALLERYGO_SEARCH_INDEX_CRASH_DB="+path, "GALLERYGO_SEARCH_INDEX_CRASH_NONCE="+nonce)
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
		if result.err != nil || result.line != "search-media-uncommitted\n" {
			_ = command.Process.Kill()
			_ = command.Wait()
			t.Fatalf("child did not reach the uncommitted checkpoint: %q %v stderr=%s", result.line, result.err, stderr.String())
		}
	case <-time.After(20 * time.Second):
		t.Fatal("child did not reach the uncommitted checkpoint")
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
	t.Cleanup(func() { reopened.Close() })
	if err := store.VerifySchema(t.Context(), reopened, migrations.Files); err != nil {
		t.Fatal(err)
	}
	expectMediaIndexHits(t, reopened, "台", "m1")
	expectMediaIndexHits(t, reopened, "新")
	if got := dirtyEvent(t, reopened, "m1"); got != originalDirtyEvent {
		t.Fatal("uncommitted marker survived restart", originalDirtyEvent, got)
	}
	var filename string
	var version int64
	var changes, outbox int
	if err := reopened.QueryRow(`SELECT file_name,version,
 (SELECT COUNT(*) FROM change_log WHERE resource_id='m1'),
 (SELECT COUNT(*) FROM outbox_events WHERE id='crash-index') FROM media WHERE id='m1'`).Scan(&filename, &version, &changes, &outbox); err != nil || filename != "Blue 台.png" || version != 1 || changes != 0 || outbox != 0 {
		t.Fatal("uncommitted child work survived restart", filename, version, changes, outbox, err)
	}
	tx = beginMediaIndex(t, reopened, false)
	if _, err := tx.ExecContext(t.Context(), `UPDATE media SET file_name='Crash 新.png',version=version+1 WHERE id='m1'`); err != nil {
		t.Fatal(err)
	}
	if err := IndexMediaTx(t.Context(), tx, "m1"); err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	expectMediaIndexHits(t, reopened, "台")
	expectMediaIndexHits(t, reopened, "新", "m1")
	if got := dirtyEvent(t, reopened, "m1"); got <= originalDirtyEvent {
		t.Fatal("successful retry did not create a newer marker", originalDirtyEvent, got)
	}
	if _, err := reopened.ExecContext(t.Context(), `INSERT INTO search_media_fts(search_media_fts) VALUES('integrity-check')`); err != nil {
		t.Fatal("contentless FTS after restart", err)
	}
}

func mediaIndexCrashChild(t *testing.T) {
	t.Helper()
	path, nonce := os.Getenv("GALLERYGO_SEARCH_INDEX_CRASH_DB"), os.Getenv("GALLERYGO_SEARCH_INDEX_CRASH_NONCE")
	if path == "" || nonce == "" {
		t.Fatal("missing isolated crash-test identity")
	}
	marker, err := os.ReadFile(filepath.Join(filepath.Dir(path), ".search-media-crash-test"))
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
	if _, err := tx.ExecContext(t.Context(), `UPDATE media SET file_name='Crash 新.png',version=version+1 WHERE id='m1'`); err != nil {
		t.Fatal(err)
	}
	if _, err := tx.ExecContext(t.Context(), `INSERT INTO change_log(actor_scope,kind,resource_id,operation,version,payload_json,created_at) VALUES('system','media','m1','upsert',2,'{}',0)`); err != nil {
		t.Fatal(err)
	}
	if _, err := tx.ExecContext(t.Context(), `INSERT INTO outbox_events(id,change_seq,created_at) SELECT 'crash-index',seq,0 FROM change_log WHERE resource_id='m1'`); err != nil {
		t.Fatal(err)
	}
	if err := IndexMediaTx(t.Context(), tx, "m1"); err != nil {
		t.Fatal(err)
	}
	if _, err := fmt.Fprintln(os.Stdout, "search-media-uncommitted"); err != nil {
		t.Fatal(err)
	}
	// The parent kills this owned child while its writer transaction is open.
	time.Sleep(time.Minute)
	t.Fatal("parent did not terminate the owned child")
}
