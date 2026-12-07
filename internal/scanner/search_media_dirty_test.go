package scanner

import (
	"database/sql"
	"os"
	"path/filepath"
	"testing"

	"gallerygo/internal/media"
)

func TestPublicationMarksSearchMediaChangesAtomically(t *testing.T) {
	f := inventorySetup(t)
	root := media.SourceRoot{Path: f.rootPath, Marker: ".mounted"}
	data := publicationPNG(t, 12)
	originalPath := writeInput(t, root, "Album/photo.png", data)
	f.publish(t, "full", ".")
	var mediaID string
	var marker int64
	if err := f.db.QueryRow(`SELECT m.id,d.event_id FROM media m JOIN search_media_dirty d ON d.media_id=m.id WHERE m.file_name='photo.png'`).Scan(&mediaID, &marker); err != nil || marker < 1 {
		t.Fatal("newly published media has no marker", mediaID, marker, err)
	}
	clear := func() {
		t.Helper()
		result, err := f.db.Exec(`DELETE FROM search_media_dirty WHERE media_id=? AND event_id=?`, mediaID, marker)
		if err != nil {
			t.Fatal(err)
		}
		if count, err := result.RowsAffected(); err != nil || count != 1 {
			t.Fatal("fixture did not clear its expected marker", count, err)
		}
	}
	check := func(name, availability string) {
		t.Helper()
		var current int64
		var gotName, gotAvailability string
		if err := f.db.QueryRow(`SELECT m.file_name,m.availability,d.event_id FROM media m JOIN search_media_dirty d ON d.media_id=m.id WHERE m.id=?`, mediaID).Scan(&gotName, &gotAvailability, &current); err != nil || gotName != name || gotAvailability != availability || current <= marker {
			t.Fatal("publication did not co-commit a new marker", gotName, gotAvailability, marker, current, err)
		}
		marker = current
	}
	clear()
	f.publish(t, "incremental", ".")
	var count int
	if err := f.db.QueryRow(`SELECT COUNT(*) FROM search_media_dirty WHERE media_id=?`, mediaID).Scan(&count); err != nil || count != 0 {
		t.Fatal("unchanged scan fabricated a media marker", count, err)
	}

	renamedPath := filepath.Join(root.Path, "Album", "renamed.png")
	if err := os.Rename(originalPath, renamedPath); err != nil {
		t.Fatal(err)
	}
	f.publish(t, "incremental", ".")
	check("renamed.png", "available")
	clear()
	if err := os.Remove(renamedPath); err != nil {
		t.Fatal(err)
	}
	f.publish(t, "incremental", ".")
	check("renamed.png", "unavailable")
	clear()
	writeInput(t, root, "Album/renamed.png", data)
	f.publish(t, "full", ".")
	check("renamed.png", "available")
	clear()

	if err := os.Rename(renamedPath, filepath.Join(root.Path, "Album", "retry.png")); err != nil {
		t.Fatal(err)
	}
	lease, generation := f.preparePublication(t, "incremental", ".")
	if _, err := f.db.Exec(`CREATE TRIGGER fixture_fail_search_marker_publish BEFORE INSERT ON audit_events WHEN NEW.event_type='inventory_published' BEGIN SELECT RAISE(ABORT,'fixture late failure'); END`); err != nil {
		t.Fatal(err)
	}
	if _, err := f.inventory.Publish(t.Context(), lease, generation.ID); err == nil {
		t.Fatal("late publication failure was not reported")
	}
	var name string
	var event sql.NullInt64
	if err := f.db.QueryRow(`SELECT m.file_name,d.event_id FROM media m LEFT JOIN search_media_dirty d ON d.media_id=m.id WHERE m.id=?`, mediaID).Scan(&name, &event); err != nil || name != "renamed.png" || event.Valid {
		t.Fatal("late failure left a media change or marker", name, event, err)
	}
	if _, err := f.db.Exec(`DROP TRIGGER fixture_fail_search_marker_publish`); err != nil {
		t.Fatal(err)
	}
	if _, err := f.inventory.Publish(t.Context(), lease, generation.ID); err != nil {
		t.Fatal("publication retry failed", err)
	}
	check("retry.png", "available")
}
