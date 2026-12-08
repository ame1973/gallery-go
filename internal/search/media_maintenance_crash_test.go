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

	"gallerygo/internal/jobs"
	"gallerygo/internal/store"
	"gallerygo/migrations"
)

func maintenanceCrashPolicy() jobs.Policy {
	policy := jobs.DefaultPolicy()
	policy.Lease = 8 * time.Second
	policy.Heartbeat = time.Second
	return policy
}

func TestMediaMaintenanceSIGKILLRollsBackAndReclaims(t *testing.T) {
	if os.Getenv("GALLERYGO_MAINTENANCE_CRASH_CHILD") == "1" {
		mediaMaintenanceCrashChild(t)
		return
	}
	db := mediaIndexDB(t)
	for i := 0; i < 40; i++ {
		if _, err := db.Exec(`INSERT INTO media(id,album_id,kind,file_name,created_at,updated_at) VALUES(?,'a','image',?,0,0)`, fmt.Sprintf("extra-%02d", i), fmt.Sprintf("photo-%02d.png", i)); err != nil {
			t.Fatal(err)
		}
	}
	queue, err := jobs.New(db, maintenanceCrashPolicy())
	if err != nil {
		t.Fatal(err)
	}
	maintenance := NewMediaMaintenance(db, queue, nil)
	requireScheduled(t, maintenance, true)
	lease := claimMaintenance(t, queue)
	if done, err := maintenance.processBatch(t.Context(), lease); err != nil || done {
		t.Fatal("first committed batch", done, err)
	}
	before, err := queue.Get(t.Context(), lease.Job.ID)
	if err != nil {
		t.Fatal(err)
	}
	var dirtyBefore, docsBefore, changesBefore, outboxBefore int
	if err := db.QueryRow(`SELECT (SELECT COUNT(*) FROM search_media_dirty),(SELECT COUNT(*) FROM search_media_documents),(SELECT COUNT(*) FROM change_log),(SELECT COUNT(*) FROM outbox_events)`).Scan(&dirtyBefore, &docsBefore, &changesBefore, &outboxBefore); err != nil || dirtyBefore != 27 || docsBefore != 16 {
		t.Fatal("first batch fixture", dirtyBefore, docsBefore, err)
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
	marker, err := os.OpenFile(filepath.Join(filepath.Dir(path), ".search-maintenance-crash-test"), os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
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
	command := exec.Command(os.Args[0], "-test.run=^TestMediaMaintenanceSIGKILLRollsBackAndReclaims$", "-test.timeout=1m")
	command.Env = append(os.Environ(), "GALLERYGO_MAINTENANCE_CRASH_CHILD=1", "GALLERYGO_MAINTENANCE_CRASH_DB="+path, "GALLERYGO_MAINTENANCE_CRASH_NONCE="+nonce)
	command.Stdin = bytes.NewBufferString(lease.Job.ID + "\n" + lease.Owner + "\n")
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
	type result struct {
		line string
		err  error
	}
	ready := make(chan result, 1)
	go func() {
		line, err := bufio.NewReader(stdout).ReadString('\n')
		ready <- result{line, err}
	}()
	select {
	case item := <-ready:
		if item.err != nil || item.line != "search-maintenance-uncommitted\n" {
			_ = command.Process.Kill()
			_ = command.Wait()
			t.Fatalf("child did not reach its checkpoint: %q %v stderr=%s", item.line, item.err, stderr.String())
		}
	case <-time.After(20 * time.Second):
		t.Fatal("child did not reach its checkpoint")
	}
	if err := command.Process.Kill(); err != nil {
		t.Fatal("kill owned child", err)
	}
	err = command.Wait()
	var exit *exec.ExitError
	if !errors.As(err, &exit) {
		t.Fatal("expected abrupt owned-child termination", err)
	}
	status, ok := exit.Sys().(syscall.WaitStatus)
	if !ok || !status.Signaled() || status.Signal() != syscall.SIGKILL {
		t.Fatal("owned child was not killed", err)
	}
	reopened, err := store.Open(t.Context(), path)
	if err != nil {
		t.Fatal(err)
	}
	defer reopened.Close()
	if err := store.VerifySchema(t.Context(), reopened, migrations.Files); err != nil {
		t.Fatal(err)
	}
	queue, err = jobs.New(reopened, maintenanceCrashPolicy())
	if err != nil {
		t.Fatal(err)
	}
	maintenance = NewMediaMaintenance(reopened, queue, nil)
	after, err := queue.Get(t.Context(), lease.Job.ID)
	if err != nil || after.Status != "running" || after.Counts != before.Counts {
		t.Fatal("uncommitted progress survived SIGKILL", before.Counts, after, err)
	}
	var dirty, docs, changes, outbox int
	if err := reopened.QueryRow(`SELECT (SELECT COUNT(*) FROM search_media_dirty),(SELECT COUNT(*) FROM search_media_documents),(SELECT COUNT(*) FROM change_log),(SELECT COUNT(*) FROM outbox_events)`).Scan(&dirty, &docs, &changes, &outbox); err != nil || dirty != dirtyBefore || docs != docsBefore || changes != changesBefore || outbox != outboxBefore {
		t.Fatal("uncommitted batch survived SIGKILL", dirty, docs, changes, outbox, err)
	}
	timeout := time.NewTimer(25 * time.Second)
	defer timeout.Stop()
	ticker := time.NewTicker(150 * time.Millisecond)
	defer ticker.Stop()
	var successor jobs.Lease
	for {
		successor, err = queue.Claim(t.Context(), "successor-worker", []string{MediaMaintenanceKind})
		if err == nil {
			break
		}
		if !errors.Is(err, jobs.ErrNoWork) && !store.IsBusy(err) {
			t.Fatal("reclaim", err)
		}
		select {
		case <-timeout.C:
			t.Fatal("expired lease was not reclaimed", err)
		case <-ticker.C:
		}
	}
	if successor.Job.Attempts != 2 || successor.Owner == lease.Owner {
		t.Fatal("recovery did not fence the killed attempt", successor.Job.Attempts)
	}
	if err := maintenance.Process(t.Context(), lease); !errors.Is(err, jobs.ErrLeaseLost) {
		t.Fatal("old owner could resume", err)
	}
	if err := maintenance.Process(t.Context(), successor); err != nil {
		t.Fatal("successor failed", err)
	}
	final, err := queue.Get(t.Context(), lease.Job.ID)
	if err != nil || final.Status != "succeeded" || final.Done != 86 || final.Succeeded != 86 || final.Total != 86 {
		t.Fatal("recovered counts", final, err)
	}
	var attempts int
	if err := reopened.QueryRow(`SELECT (SELECT COUNT(*) FROM search_media_dirty),(SELECT COUNT(*) FROM search_media_documents),(SELECT COUNT(*) FROM job_attempts WHERE job_id=?)`, lease.Job.ID).Scan(&dirty, &docs, &attempts); err != nil || dirty != 0 || docs != 43 || attempts != 2 {
		t.Fatal("recovery lost markers or duplicated documents", dirty, docs, attempts, err)
	}
}

func mediaMaintenanceCrashChild(t *testing.T) {
	t.Helper()
	path, nonce := os.Getenv("GALLERYGO_MAINTENANCE_CRASH_DB"), os.Getenv("GALLERYGO_MAINTENANCE_CRASH_NONCE")
	if path == "" || nonce == "" {
		t.Fatal("missing isolated crash-test identity")
	}
	marker, err := os.ReadFile(filepath.Join(filepath.Dir(path), ".search-maintenance-crash-test"))
	if err != nil || string(marker) != nonce {
		t.Fatal("missing isolated crash-test marker")
	}
	var id, owner string
	if _, err := fmt.Fscan(os.Stdin, &id, &owner); err != nil || id == "" || owner == "" {
		t.Fatal("missing owned lease")
	}
	db, err := store.Open(context.Background(), path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if err := store.VerifySchema(t.Context(), db, migrations.Files); err != nil {
		t.Fatal(err)
	}
	queue, err := jobs.New(db, maintenanceCrashPolicy())
	if err != nil {
		t.Fatal(err)
	}
	job, err := queue.Get(t.Context(), id)
	if err != nil {
		t.Fatal(err)
	}
	lease := jobs.Lease{Job: job, Owner: owner}
	maintenance := NewMediaMaintenance(db, queue, nil)
	tx, err := db.BeginTx(t.Context(), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	if done, err := maintenance.processBatchTx(t.Context(), tx, lease); err != nil || done {
		t.Fatal("child batch did not reach its uncommitted checkpoint", done, err)
	}
	if _, err := fmt.Fprintln(os.Stdout, "search-maintenance-uncommitted"); err != nil {
		t.Fatal(err)
	}
	select {
	case <-time.After(time.Minute):
		t.Fatal("parent did not terminate the owned child")
	case <-t.Context().Done():
		t.Fatal(t.Context().Err())
	}
}
