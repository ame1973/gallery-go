package search

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"sync"
	"testing"

	"gallerygo/internal/jobs"
)

func maintenanceFixture(t *testing.T) (*sql.DB, *jobs.Queue, *MediaMaintenance) {
	t.Helper()
	db := mediaIndexDB(t)
	queue, err := jobs.New(db, jobs.DefaultPolicy())
	if err != nil {
		t.Fatal(err)
	}
	return db, queue, NewMediaMaintenance(db, queue, nil)
}

func claimMaintenance(t *testing.T, queue *jobs.Queue) jobs.Lease {
	t.Helper()
	lease, err := queue.Claim(t.Context(), "fixture-worker", []string{MediaMaintenanceKind})
	if err != nil {
		t.Fatal(err)
	}
	return lease
}

func requireScheduled(t *testing.T, maintenance *MediaMaintenance, want bool) {
	t.Helper()
	created, err := maintenance.Schedule(t.Context())
	if err != nil || created != want {
		t.Fatalf("schedule created=%v, want=%v, error=%v", created, want, err)
	}
}

func TestMediaMaintenanceBackfillAndSubsequentChanges(t *testing.T) {
	db, queue, maintenance := maintenanceFixture(t)
	requireScheduled(t, maintenance, true)
	requireScheduled(t, maintenance, false)
	lease := claimMaintenance(t, queue)
	if err := maintenance.Process(t.Context(), lease); err != nil {
		t.Fatal(err)
	}
	job, err := queue.Get(t.Context(), lease.Job.ID)
	if err != nil || job.Status != "succeeded" || !job.TotalKnown || job.Total != 6 || job.Done != 6 || job.Succeeded != 6 {
		t.Fatal("backfill and indexing did not record their work units", job, err)
	}
	expectMediaIndexHits(t, db, "台", "m1")
	expectMediaIndexHits(t, db, "third", "m3")
	var complete bool
	var dirty, documents, missingEvents int
	if err := db.QueryRow(`SELECT scan_complete,(SELECT COUNT(*) FROM search_media_dirty),(SELECT COUNT(*) FROM search_media_documents),(SELECT COUNT(*) FROM change_log c LEFT JOIN outbox_events o ON o.change_seq=c.seq WHERE c.kind='job' AND o.id IS NULL) FROM search_media_backfill WHERE id=1`).Scan(&complete, &dirty, &documents, &missingEvents); err != nil || !complete || dirty != 0 || documents != 3 || missingEvents != 0 {
		t.Fatal("backfill/index/journal mismatch", complete, dirty, documents, missingEvents, err)
	}
	requireScheduled(t, maintenance, false)
	if _, err := db.Exec(`UPDATE media SET file_name='Changed 新.png',version=version+1 WHERE id='m1'; DELETE FROM media WHERE id='m2'; INSERT INTO media(id,album_id,kind,file_name,created_at,updated_at) VALUES('!new','a','image','Behind cursor.jpg',0,0)`); err != nil {
		t.Fatal(err)
	}
	requireScheduled(t, maintenance, true)
	next := claimMaintenance(t, queue)
	if next.Job.ID == lease.Job.ID {
		t.Fatal("terminal job was reused")
	}
	if err := maintenance.Process(t.Context(), next); err != nil {
		t.Fatal(err)
	}
	expectMediaIndexHits(t, db, "台")
	expectMediaIndexHits(t, db, "新", "m1")
	expectMediaIndexHits(t, db, "behind", "!new")
	expectMediaIndexHits(t, db, "ababa")
	job, err = queue.Get(t.Context(), next.Job.ID)
	if err != nil || job.Status != "succeeded" || job.Done != 2 || job.Succeeded != 2 {
		t.Fatal("subsequent changes did not complete", job, err)
	}
	requireScheduled(t, maintenance, false)
}

func TestMediaMaintenanceConcurrentDispatch(t *testing.T) {
	db, _, maintenance := maintenanceFixture(t)
	const count = 8
	start := make(chan struct{})
	results := make(chan bool, count)
	failures := make(chan error, count)
	var wg sync.WaitGroup
	for range count {
		wg.Go(func() {
			<-start
			created, err := maintenance.Schedule(t.Context())
			if err != nil {
				failures <- err
				return
			}
			results <- created
		})
	}
	close(start)
	wg.Wait()
	close(results)
	close(failures)
	for err := range failures {
		t.Fatal(err)
	}
	created := 0
	for result := range results {
		if result {
			created++
		}
	}
	var jobCount, auditCount int
	if err := db.QueryRow(`SELECT (SELECT COUNT(*) FROM jobs WHERE kind=?),(SELECT COUNT(*) FROM audit_events WHERE event_type='job_queued' AND resource_type='job')`, MediaMaintenanceKind).Scan(&jobCount, &auditCount); err != nil || created != 1 || jobCount != 1 || auditCount != 1 {
		t.Fatal("concurrent dispatch duplicated work", created, jobCount, auditCount, err)
	}
}

func TestMediaMaintenanceLateJournalFailureRollsBackBatch(t *testing.T) {
	db, queue, maintenance := maintenanceFixture(t)
	requireScheduled(t, maintenance, true)
	lease := claimMaintenance(t, queue)
	if _, err := db.Exec(`CREATE TRIGGER fixture_fail_maintenance_outbox BEFORE INSERT ON outbox_events WHEN (SELECT kind FROM change_log WHERE seq=NEW.change_seq)='job' BEGIN SELECT RAISE(ABORT,'fixture journal failure'); END`); err != nil {
		t.Fatal(err)
	}
	if err := maintenance.Process(t.Context(), lease); err == nil {
		t.Fatal("late journal failure was accepted")
	}
	var cursor sql.NullString
	var complete bool
	var dirty, documents int
	if err := db.QueryRow(`SELECT after_media_id,scan_complete,(SELECT COUNT(*) FROM search_media_dirty),(SELECT COUNT(*) FROM search_media_documents) FROM search_media_backfill WHERE id=1`).Scan(&cursor, &complete, &dirty, &documents); err != nil || cursor.Valid || complete || dirty != 3 || documents != 0 {
		t.Fatal("failed batch left partial work", cursor, complete, dirty, documents, err)
	}
	job, err := queue.Get(t.Context(), lease.Job.ID)
	if err != nil || job.Total != 0 || job.Done != 0 {
		t.Fatal("failed batch changed progress", job, err)
	}
	if _, err := db.Exec(`DROP TRIGGER fixture_fail_maintenance_outbox`); err != nil {
		t.Fatal(err)
	}
	if err := maintenance.Process(t.Context(), lease); err != nil {
		t.Fatal("rollback was not retryable", err)
	}
	expectMediaIndexHits(t, db, "台", "m1")
}

func TestMediaMaintenanceRejectsInvalidInputAndProfile(t *testing.T) {
	for _, tc := range []struct {
		name  string
		setup func(*sql.DB) error
	}{
		{"blob-id", func(db *sql.DB) error {
			_, err := db.Exec(`INSERT INTO media(id,album_id,kind,file_name,created_at,updated_at) VALUES(?,'a','image','blob.png',0,0)`, []byte("bad-id"))
			return err
		}},
		{"invalid-utf8-name", func(db *sql.DB) error {
			_, err := db.Exec(`UPDATE media SET file_name=CAST(? AS TEXT) WHERE id='m1'`, []byte{0xff})
			return err
		}},
		{"long-name", func(db *sql.DB) error {
			_, err := db.Exec(`UPDATE media SET file_name=? WHERE id='m1'`, strings.Repeat("x", MaxInputBytes+1))
			return err
		}},
		{"profile", func(db *sql.DB) error {
			_, err := db.Exec(`UPDATE search_media_index_metadata SET postings_version='different' WHERE id=1`)
			return err
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			db, queue, maintenance := maintenanceFixture(t)
			if err := tc.setup(db); err != nil {
				t.Fatal(err)
			}
			requireScheduled(t, maintenance, true)
			lease := claimMaintenance(t, queue)
			var before int
			if err := db.QueryRow(`SELECT COUNT(*) FROM search_media_dirty`).Scan(&before); err != nil {
				t.Fatal(err)
			}
			var failure *jobs.Failure
			if err := maintenance.Process(t.Context(), lease); !errors.As(err, &failure) || failure.Retryable || failure.Code != "PROCESSING_FAILED" {
				t.Fatal("invalid input did not fail safely", err)
			}
			var dirty, documents int
			if err := db.QueryRow(`SELECT (SELECT COUNT(*) FROM search_media_dirty),(SELECT COUNT(*) FROM search_media_documents)`).Scan(&dirty, &documents); err != nil || dirty != before || documents != 0 {
				t.Fatal("invalid input lost work", dirty, documents, err)
			}
			if err := queue.Fail(t.Context(), lease, failure.Code, failure.Retryable); err != nil {
				t.Fatal(err)
			}
			for range 3 {
				requireScheduled(t, maintenance, false)
			}
			var count int
			if err := db.QueryRow(`SELECT COUNT(*) FROM jobs WHERE kind=?`, MediaMaintenanceKind).Scan(&count); err != nil || count != 1 {
				t.Fatal("terminal failure caused a job loop", count, err)
			}
		})
	}
}

func TestMediaMaintenanceLeaseAndBatchBounds(t *testing.T) {
	db, queue, maintenance := maintenanceFixture(t)
	for i := 0; i < 25; i++ {
		if _, err := db.Exec(`INSERT INTO media(id,album_id,kind,file_name,created_at,updated_at) VALUES(?,'a','image',?,0,0)`, fmt.Sprintf("extra-%02d", i), strings.Repeat("a", 4096)); err != nil {
			t.Fatal(err)
		}
	}
	requireScheduled(t, maintenance, true)
	lease := claimMaintenance(t, queue)
	invalid := lease
	invalid.Owner = "stale-owner"
	if _, err := maintenance.processBatch(t.Context(), invalid); !errors.Is(err, jobs.ErrLeaseLost) {
		t.Fatal("wrong lease was accepted", err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if err := maintenance.Process(ctx, lease); !errors.Is(err, context.Canceled) {
		t.Fatal("cancelled context was accepted", err)
	}
	done, err := maintenance.processBatch(t.Context(), lease)
	if err != nil || done {
		t.Fatal("first bounded batch", done, err)
	}
	var remaining, indexed int
	if err := db.QueryRow(`SELECT (SELECT COUNT(*) FROM search_media_dirty),(SELECT COUNT(*) FROM search_media_documents)`).Scan(&remaining, &indexed); err != nil || remaining == 0 || indexed == 0 || indexed > maintenanceIndexBatch {
		t.Fatal("batch size not bounded", remaining, indexed, err)
	}
	if err := maintenance.Process(t.Context(), lease); err != nil {
		t.Fatal(err)
	}
	if err := db.QueryRow(`SELECT (SELECT COUNT(*) FROM search_media_dirty),(SELECT COUNT(*) FROM search_media_documents)`).Scan(&remaining, &indexed); err != nil || remaining != 0 || indexed != 28 {
		t.Fatal("bounded batches failed to drain", remaining, indexed, err)
	}
}
