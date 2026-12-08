package search

import (
	"context"
	"database/sql"
	"testing"
	"time"

	"gallerygo/internal/store"
)

func TestMediaMaintenanceLastBatchAndConcurrentInsertion(t *testing.T) {
	db, queue, maintenance := maintenanceFixture(t)
	requireScheduled(t, maintenance, true)
	lease := claimMaintenance(t, queue)
	var sequence int
	var name, path string
	if err := db.QueryRow(`PRAGMA database_list`).Scan(&sequence, &name, &path); err != nil || name != "main" || path == "" {
		t.Fatal("temporary database identity", sequence, name, path, err)
	}
	second, err := store.Open(t.Context(), path)
	if err != nil {
		t.Fatal(err)
	}
	defer second.Close()
	tx, err := db.BeginTx(t.Context(), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	finished, err := maintenance.processBatchTx(t.Context(), tx, lease)
	if err != nil || !finished {
		t.Fatal("fixture did not reach final publication", finished, err)
	}
	// This second connection proves that the actual final transaction holds the
	// writer. Its busy timeout is changed only on this isolated test connection.
	probe, err := second.Conn(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer probe.Close()
	if _, err := probe.ExecContext(t.Context(), `PRAGMA busy_timeout=0`); err != nil {
		t.Fatal(err)
	}
	if _, err := probe.ExecContext(t.Context(), `BEGIN IMMEDIATE`); !store.IsBusy(err) {
		if err == nil {
			_, _ = probe.ExecContext(t.Context(), `ROLLBACK`)
		}
		t.Fatal("final job transaction did not fence a second writer", err)
	}
	var status string
	var documents int
	if err := second.QueryRow(`SELECT status,(SELECT COUNT(*) FROM search_media_documents) FROM jobs WHERE id=?`, lease.Job.ID).Scan(&status, &documents); err != nil || status != "running" || documents != 0 {
		t.Fatal("uncommitted final work leaked", status, documents, err)
	}
	started := make(chan struct{})
	result := make(chan error, 1)
	go func() {
		close(started)
		_, err := second.ExecContext(t.Context(), `INSERT INTO media(id,album_id,kind,file_name,created_at,updated_at) VALUES('late','a','image','Late 東京.png',0,0)`)
		result <- err
	}()
	<-started
	select {
	case err := <-result:
		t.Fatal("concurrent insertion completed before final commit", err)
	default:
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-result:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("concurrent insertion did not complete")
	}
	var id sql.NullString
	if err := second.QueryRow(`SELECT job_id FROM search_media_maintenance WHERE id=1`).Scan(&id); err != nil || !id.Valid || id.String != lease.Job.ID {
		t.Fatal("completed job pointer changed unexpectedly", id, err)
	}
	dirtyEvent(t, second, "late")
	requireScheduled(t, maintenance, true)
	next := claimMaintenance(t, queue)
	if next.Job.ID == lease.Job.ID {
		t.Fatal("late marker was assigned to a completed job")
	}
	if err := maintenance.Process(context.Background(), next); err != nil {
		t.Fatal(err)
	}
	expectMediaIndexHits(t, db, "東京", "late")
	requireScheduled(t, maintenance, false)
}
