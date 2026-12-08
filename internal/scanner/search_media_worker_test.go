package scanner

import (
	"database/sql"
	"os"
	"path/filepath"
	"testing"

	"gallerygo/internal/media"
	"gallerygo/internal/search"
)

func TestNativeScanFeedsMediaMaintenance(t *testing.T) {
	f := inventorySetup(t)
	root := media.SourceRoot{Path: f.rootPath, Marker: ".mounted"}
	data := publicationPNG(t, 12)
	original := writeInput(t, root, "Album/Blue 台.png", data)
	if err := os.Chmod(original, 0o400); err != nil {
		t.Fatal(err)
	}
	maintenance := search.NewMediaMaintenance(f.db, f.queue, f.auth)
	drain := func(want bool) {
		t.Helper()
		created, err := maintenance.Schedule(t.Context())
		if err != nil || created != want {
			t.Fatalf("schedule created=%v want=%v error=%v", created, want, err)
		}
		if !want {
			return
		}
		lease, err := f.queue.Claim(t.Context(), "scan-index-test-worker", []string{search.MediaMaintenanceKind})
		if err != nil {
			t.Fatal(err)
		}
		if err := maintenance.Process(t.Context(), lease); err != nil {
			t.Fatal(err)
		}
		job, err := f.queue.Get(t.Context(), lease.Job.ID)
		if err != nil || job.Status != "succeeded" {
			t.Fatal("search maintenance failed", job, err)
		}
	}
	hit := func(query string, want int) {
		t.Helper()
		candidate, err := search.CompileLiteralCandidates(query)
		if err != nil {
			t.Fatal(err)
		}
		rows, err := f.db.Query(`SELECT d.normalized FROM search_media_fts JOIN search_media_documents d ON d.doc_id=search_media_fts.rowid WHERE search_media_fts MATCH ?`, candidate.MatchExpression())
		if err != nil {
			t.Fatal(err)
		}
		defer rows.Close()
		count := 0
		for rows.Next() {
			var value string
			if err := rows.Scan(&value); err != nil {
				t.Fatal(err)
			}
			matched, err := candidate.ContainsNormalized(value)
			if err != nil {
				t.Fatal(err)
			}
			if matched {
				count++
			}
		}
		if err := rows.Err(); err != nil || count != want {
			t.Fatal("unexpected indexed hits", query, count, want, err)
		}
	}
	assertCurrent := func(id, availability string) {
		t.Helper()
		var actualID, actualAvailability string
		var mediaVersion, documentVersion int64
		var event sql.NullInt64
		if err := f.db.QueryRow(`SELECT m.id,m.availability,m.version,d.media_version,p.event_id FROM media m JOIN search_media_documents d ON d.media_id=m.id LEFT JOIN search_media_dirty p ON p.media_id=m.id`).Scan(&actualID, &actualAvailability, &mediaVersion, &documentVersion, &event); err != nil || actualID != id || actualAvailability != availability || mediaVersion != documentVersion || event.Valid {
			t.Fatal("scanner and index did not agree", actualID, actualAvailability, mediaVersion, documentVersion, event, err)
		}
	}

	f.publish(t, "full", ".")
	var id string
	if err := f.db.QueryRow(`SELECT id FROM media`).Scan(&id); err != nil {
		t.Fatal(err)
	}
	drain(true)
	hit("台", 1)
	assertCurrent(id, "available")
	f.publish(t, "incremental", ".")
	drain(false)

	renamed := filepath.Join(root.Path, "Album", "Green 新.png")
	if err := os.Rename(original, renamed); err != nil {
		t.Fatal(err)
	}
	f.publish(t, "incremental", ".")
	drain(true)
	hit("台", 0)
	hit("新", 1)
	assertCurrent(id, "available")
	if originalData, err := os.ReadFile(renamed); err != nil || string(originalData) != string(data) {
		t.Fatal("scan or index changed the original", err)
	}
	if err := os.Remove(renamed); err != nil {
		t.Fatal(err)
	}
	f.publish(t, "incremental", ".")
	drain(true)
	assertCurrent(id, "unavailable")
	writeInput(t, root, "Album/Green 新.png", data)
	f.publish(t, "full", ".")
	drain(true)
	assertCurrent(id, "available")
}
