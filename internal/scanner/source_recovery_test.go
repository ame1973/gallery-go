package scanner

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"
	"time"

	"gallerygo/internal/access"
	"gallerygo/internal/jobs"
	"gallerygo/internal/media"
	"gallerygo/internal/store"
)

func TestMissingMarkerKeepsPersonalDataUntilSuccessfulRecovery(t *testing.T) {
	f := inventorySetup(t)
	policy := jobs.DefaultPolicy()
	policy.Concurrency, policy.MaxAttempts = 1, 2
	policy.Poll, policy.RetryBase, policy.RetryMax = 100*time.Millisecond, 100*time.Millisecond, 200*time.Millisecond
	queue, err := jobs.New(f.db, policy)
	if err != nil {
		t.Fatal(err)
	}
	f.queue, f.inventory.queue = queue, queue
	root := media.SourceRoot{Path: f.rootPath, Marker: ".mounted"}
	original := publicationPNG(t, 12)
	path := writeInput(t, root, "Album/photo.png", original)
	before, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	scans := NewScans(f.db, f.auth, queue)
	startScanExecutor(t, f, scans)
	scan := func() jobs.Job {
		t.Helper()
		job, err := scans.Enqueue(t.Context(), f.owner, ScanRequest{SourceID: &f.source.ID, Mode: "full"}, store.NewID())
		if err != nil {
			t.Fatal(err)
		}
		return waitScanResult(t, f, job.ID)
	}
	initial := scan()
	if initial.Status != "succeeded" {
		t.Fatal("initial scan failed", initial)
	}
	var albumID, mediaID, revisionID string
	if err := f.db.QueryRow(`SELECT id,album_id,current_revision_id FROM media`).Scan(&mediaID, &albumID, &revisionID); err != nil {
		t.Fatal(err)
	}
	policies := access.New(f.db, f.auth)
	rating := 4
	vote, err := policies.SetAlbumRating(t.Context(), f.owner, albumID, 1, &rating, store.NewID())
	if err != nil {
		t.Fatal(err)
	}
	favorite, err := policies.SetAlbumFavorite(t.Context(), f.owner, albumID, 1, true, nil, store.NewID())
	if err != nil {
		t.Fatal(err)
	}
	previous, err := f.sources.Get(t.Context(), f.owner, f.source.ID)
	if err != nil || previous.State != "healthy" || previous.ScanGeneration < 1 {
		t.Fatal("initial source state", previous, err)
	}
	assertRetained := func() {
		t.Helper()
		var currentAlbum, currentMedia, currentRevision string
		if err := f.db.QueryRow(`SELECT id,album_id,current_revision_id FROM media`).Scan(&currentMedia, &currentAlbum, &currentRevision); err != nil || currentAlbum != albumID || currentMedia != mediaID || currentRevision != revisionID {
			t.Fatal("scan changed indexed identity", currentAlbum, currentMedia, currentRevision, err)
		}
		currentVote, err := policies.AlbumRating(t.Context(), f.owner, albumID)
		if err != nil || currentVote.Rating == nil || *currentVote.Rating != rating || currentVote.Version != vote.Version {
			t.Fatal("scan changed rating", currentVote, err)
		}
		currentFavorite, err := policies.AlbumFavorite(t.Context(), f.owner, albumID)
		if err != nil || !currentFavorite.Favorited || currentFavorite.Version != favorite.Version {
			t.Fatal("scan changed favorite", currentFavorite, err)
		}
		data, err := os.ReadFile(path)
		after, statErr := os.Stat(path)
		if err != nil || statErr != nil || !bytes.Equal(data, original) || after.Mode() != before.Mode() || after.Size() != before.Size() || !after.ModTime().Equal(before.ModTime()) {
			t.Fatal("scan changed original", err, statErr)
		}
	}
	marker := filepath.Join(root.Path, root.Marker)
	held := filepath.Join(t.TempDir(), "marker")
	if err := os.Rename(marker, held); err != nil {
		t.Fatal(err)
	}
	moved := true
	defer func() {
		if moved {
			if err := os.Rename(held, marker); err != nil {
				t.Error("restore test marker", err)
			}
		}
	}()
	failed := scan()
	if failed.Status != "dead" || failed.Attempts != 2 || failed.ErrorCode == nil || *failed.ErrorCode != "SOURCE_UNAVAILABLE" {
		t.Fatal("source loss was not a bounded failure", failed)
	}
	unavailable, err := f.sources.Get(t.Context(), f.owner, f.source.ID)
	if err != nil || unavailable.State != "unavailable" || unavailable.ScanGeneration != previous.ScanGeneration || unavailable.LastErrorCode == nil || *unavailable.LastErrorCode != "SOURCE_UNAVAILABLE" {
		t.Fatal("source loss changed published inventory", unavailable, err)
	}
	assertRetained()
	if err := os.Rename(held, marker); err != nil {
		t.Fatal(err)
	}
	moved = false
	recovered := scan()
	if recovered.Status != "succeeded" {
		t.Fatal("restored source did not recover", recovered)
	}
	current, err := f.sources.Get(t.Context(), f.owner, f.source.ID)
	if err != nil || current.State != "healthy" || current.ScanGeneration <= previous.ScanGeneration {
		t.Fatal("recovered source was not published", current, err)
	}
	assertRetained()
}
