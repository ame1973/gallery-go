package scanner

import (
	"errors"
	"os"
	"path/filepath"
	"testing"

	"gallerygo/internal/jobs"
	"gallerygo/internal/media"
)

func TestScanPreviewJobsAreAtomicOptionalAndRevisionBound(t *testing.T) {
	f := inventorySetup(t)
	root := media.SourceRoot{Path: f.rootPath, Marker: ".mounted"}
	writeInput(t, root, "Album/photo.png", publicationPNG(t, 12))
	writeInput(t, root, "Album/bad.jpg", []byte("corrupt"))
	check := func(want int) {
		t.Helper()
		var count, bound, variants int
		err := f.db.QueryRow(`SELECT COUNT(*), COALESCE(SUM((SELECT count(*) FROM job_resources WHERE job_id=j.id)),0),
 (SELECT COUNT(*) FROM media_variants) FROM jobs j WHERE kind='variant_still'`).Scan(&count, &bound, &variants)
		if err != nil || count != want || bound != 4*want || variants != 0 {
			t.Fatal("unexpected preview work", count, bound, variants, err)
		}
	}
	f.publish(t, "full", ".")
	check(0)
	f.inventory.policy.GeneratePreviews = true
	f.inventory.policy.MaxFiles = 10
	lease, generation := f.preparePublication(t, "full", ".")
	if _, err := f.db.Exec(`CREATE TRIGGER reject_preview BEFORE INSERT ON jobs WHEN NEW.kind='variant_still'
 AND EXISTS(SELECT 1 FROM jobs WHERE kind='variant_still') BEGIN SELECT RAISE(ABORT,'second job'); END`); err != nil {
		t.Fatal(err)
	}
	if _, err := f.inventory.Publish(t.Context(), lease, generation.ID); err == nil {
		t.Fatal("partial preview enqueue was accepted")
	}
	check(0)
	if _, err := f.db.Exec(`DROP TRIGGER reject_preview`); err != nil {
		t.Fatal(err)
	}
	if _, err := f.inventory.Publish(t.Context(), lease, generation.ID); err != nil {
		t.Fatal(err)
	}
	check(2)
	f.publish(t, "full", ".")
	check(2)
	claim := func() jobs.Lease {
		t.Helper()
		lease, err := f.queue.Claim(t.Context(), "preview-test", []string{media.StillJobKind})
		if err != nil {
			t.Fatal(err)
		}
		return lease
	}
	first, second := claim(), claim()
	service := media.New(f.db, f.auth, t.TempDir(), map[string]media.SourceRoot{"fixture": root})
	handle := service.StillHandler(f.queue)
	stale := func(lease jobs.Lease) {
		t.Helper()
		var failure *jobs.Failure
		if err := handle(t.Context(), lease); !errors.As(err, &failure) || failure.Code != "SOURCE_CHANGED" || failure.Retryable {
			t.Fatal("stale job was not rejected", err)
		}
	}
	if _, err := f.db.Exec(`UPDATE job_resources SET resource_key='still_epoch:999' WHERE job_id=? AND resource_key LIKE 'still_epoch:%'`, first.Job.ID); err != nil {
		t.Fatal(err)
	}
	stale(first)
	// Simulate an external replacement without modifying the read-only fixture.
	if err := os.Rename(filepath.Join(root.Path, "Album/photo.png"), filepath.Join(t.TempDir(), "previous.png")); err != nil {
		t.Fatal(err)
	}
	writeInput(t, root, "Album/photo.png", publicationPNG(t, 13))
	f.publish(t, "full", ".")
	check(4)
	stale(second)
}
