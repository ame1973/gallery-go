package search

import (
	"errors"
	"fmt"
	"testing"

	"gallerygo/internal/jobs"
)

func TestMediaMaintenanceCancellationPreventsPublication(t *testing.T) {
	db, queue, maintenance := maintenanceFixture(t)
	requireScheduled(t, maintenance, true)
	lease := claimMaintenance(t, queue)
	// The fixture requests cancellation without racing a synthetic clock.
	if _, err := db.Exec(`UPDATE jobs SET cancel_requested=1 WHERE id=?`, lease.Job.ID); err != nil {
		t.Fatal(err)
	}
	if err := maintenance.Process(t.Context(), lease); !errors.Is(err, jobs.ErrCancelled) {
		t.Fatal("cancelled lease published work", err)
	}
	var dirty, documents int
	if err := db.QueryRow(`SELECT (SELECT COUNT(*) FROM search_media_dirty),(SELECT COUNT(*) FROM search_media_documents)`).Scan(&dirty, &documents); err != nil || dirty != 3 || documents != 0 {
		t.Fatal("cancelled work changed index or markers", dirty, documents, err)
	}
	if err := queue.AcknowledgeCancel(t.Context(), lease); err != nil {
		t.Fatal(err)
	}
	requireScheduled(t, maintenance, false)
	job, err := queue.Get(t.Context(), lease.Job.ID)
	if err != nil || job.Status != "cancelled" || job.Done != 0 {
		t.Fatal("cancellation did not remain visible", job, err)
	}
}

func TestMediaMaintenanceProfileChangePreservesPriorAndPendingWork(t *testing.T) {
	db, queue, maintenance := maintenanceFixture(t)
	for i := 0; i < 25; i++ {
		if _, err := db.Exec(`INSERT INTO media(id,album_id,kind,file_name,created_at,updated_at) VALUES(?,'a','image','fixture.png',0,0)`, fmt.Sprintf("extra-%02d", i)); err != nil {
			t.Fatal(err)
		}
	}
	requireScheduled(t, maintenance, true)
	lease := claimMaintenance(t, queue)
	if done, err := maintenance.processBatch(t.Context(), lease); err != nil || done {
		t.Fatal("first batch", done, err)
	}
	before, err := queue.Get(t.Context(), lease.Job.ID)
	if err != nil {
		t.Fatal(err)
	}
	var dirtyBefore, documentsBefore int
	if err := db.QueryRow(`SELECT (SELECT COUNT(*) FROM search_media_dirty),(SELECT COUNT(*) FROM search_media_documents)`).Scan(&dirtyBefore, &documentsBefore); err != nil || dirtyBefore == 0 || documentsBefore == 0 {
		t.Fatal("fixture did not leave committed and pending work", dirtyBefore, documentsBefore, err)
	}
	if _, err := db.Exec(`UPDATE search_media_index_metadata SET postings_version='future-profile' WHERE id=1`); err != nil {
		t.Fatal(err)
	}
	var failure *jobs.Failure
	if err := maintenance.Process(t.Context(), lease); !errors.As(err, &failure) || failure.Code != "PROCESSING_FAILED" || failure.Retryable {
		t.Fatal("profile change was accepted", err)
	}
	after, err := queue.Get(t.Context(), lease.Job.ID)
	if err != nil || after.Counts != before.Counts {
		t.Fatal("rejected profile changed progress", before.Counts, after, err)
	}
	var dirtyAfter, documentsAfter int
	if err := db.QueryRow(`SELECT (SELECT COUNT(*) FROM search_media_dirty),(SELECT COUNT(*) FROM search_media_documents)`).Scan(&dirtyAfter, &documentsAfter); err != nil || dirtyAfter != dirtyBefore || documentsAfter != documentsBefore {
		t.Fatal("profile change lost prior or pending work", dirtyAfter, documentsAfter, err)
	}
	if err := queue.Fail(t.Context(), lease, failure.Code, failure.Retryable); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`UPDATE search_media_index_metadata SET postings_version=? WHERE id=1`, LiteralPostingsVersion); err != nil {
		t.Fatal(err)
	}
	requireScheduled(t, maintenance, false)
}
