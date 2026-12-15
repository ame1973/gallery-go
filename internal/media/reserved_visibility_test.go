package media

import (
	"database/sql"
	"encoding/json"
	"errors"
	"testing"
	"time"

	"gallerygo/internal/access"
	"gallerygo/internal/auth"
	"gallerygo/internal/store"
)

func TestPreviouslyIndexedReservedEntriesAreNotVisible(t *testing.T) {
	f := fixture(t)
	if _, err := f.db.Exec(`UPDATE albums SET cover_media_id='media' WHERE id='album'`); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{".gallerygo", ".gallerygo/tmp/unfinished.png", ".gallerygo/variants/private.png"} {
		t.Run(name, func(t *testing.T) {
			if _, err := f.db.Exec(`UPDATE source_entries SET relative_path=? WHERE id='entry'`, name); err != nil {
				t.Fatal(err)
			}
			for _, viewer := range []auth.Session{f.owner, f.reader} {
				if _, err := f.svc.Get(t.Context(), viewer, f.mediaID); !errors.Is(err, sql.ErrNoRows) {
					t.Fatalf("reserved entry metadata remains visible: %v", err)
				}
				items, err := f.svc.AlbumMedia(t.Context(), viewer, f.albumID, AlbumMediaFilter{}, AlbumMediaPosition{}, 30)
				if err != nil || len(items) != 0 {
					t.Fatalf("reserved entry entered an album page: %+v %v", items, err)
				}
				if _, err := f.svc.Variants(t.Context(), viewer, f.mediaID, "", 30); !errors.Is(err, sql.ErrNoRows) {
					t.Fatalf("reserved entry variant list remains visible: %v", err)
				}
				if content, err := f.svc.OpenVariant(t.Context(), viewer, f.mediaID, "variant"); !errors.Is(err, sql.ErrNoRows) {
					if content != nil {
						content.Close()
					}
					t.Fatalf("reserved entry variant remains readable: %v", err)
				}
				if content, err := f.svc.OpenOriginal(t.Context(), viewer, f.mediaID); !errors.Is(err, sql.ErrNoRows) {
					if content != nil {
						content.Close()
					}
					t.Fatalf("reserved entry original remains readable: %v", err)
				}
				album, err := f.access.Album(t.Context(), viewer, f.albumID)
				if err != nil || album.MediaCount != 0 || album.CoverMediaID != nil {
					t.Fatalf("reserved media leaked through album projection: %+v %v", album, err)
				}
			}
			tx, err := f.db.BeginTx(t.Context(), nil)
			if err != nil {
				t.Fatal(err)
			}
			if err := store.JournalAlbumTx(t.Context(), tx, f.albumID, time.Now()); err != nil {
				tx.Rollback()
				t.Fatal(err)
			}
			if err := tx.Commit(); err != nil {
				t.Fatal(err)
			}
			var payload string
			if err := f.db.QueryRow(`SELECT payload_json FROM change_log WHERE kind='album' AND resource_id='album' ORDER BY seq DESC LIMIT 1`).Scan(&payload); err != nil {
				t.Fatal(err)
			}
			var projected struct {
				CoverMediaID *string `json:"cover_media_id"`
			}
			if err := json.Unmarshal([]byte(payload), &projected); err != nil || projected.CoverMediaID != nil {
				t.Fatalf("reserved media leaked through new album journal projection: %s %v", payload, err)
			}
		})
	}
	for _, name := range []string{".gallerygo-extra/ordinary.png", "Album/.gallerygo/ordinary.png", ".GALLERYGO/ordinary.png"} {
		if _, err := f.db.Exec(`UPDATE source_entries SET relative_path=? WHERE id='entry'`, name); err != nil {
			t.Fatal(err)
		}
		if _, err := f.svc.Get(t.Context(), f.reader, f.mediaID); err != nil {
			t.Fatalf("ordinary path %q was hidden: %v", name, err)
		}
	}
	var entries, media int
	if err := f.db.QueryRow(`SELECT (SELECT COUNT(*) FROM source_entries),(SELECT COUNT(*) FROM media)`).Scan(&entries, &media); err != nil || entries != 1 || media != 1 {
		t.Fatalf("visibility guard changed indexed rows: %d %d %v", entries, media, err)
	}
}

func TestPreviouslyIndexedReservedAlbumsAreNotVisible(t *testing.T) {
	f := fixture(t)
	for _, name := range []string{".gallerygo", ".gallerygo/tmp", ".gallerygo/variants/private"} {
		t.Run(name, func(t *testing.T) {
			if _, err := f.db.Exec(`UPDATE albums SET relative_path=? WHERE id='album'`, name); err != nil {
				t.Fatal(err)
			}
			for _, viewer := range []auth.Session{f.owner, f.reader} {
				if _, err := f.access.Album(t.Context(), viewer, f.albumID); !errors.Is(err, sql.ErrNoRows) {
					t.Fatalf("reserved album remains visible: %v", err)
				}
				items, err := f.access.Albums(t.Context(), viewer, access.AlbumFilter{}, access.AlbumPosition{}, 30)
				if err != nil || len(items) != 0 {
					t.Fatalf("reserved album entered a page: %+v %v", items, err)
				}
				if _, err := f.svc.Get(t.Context(), viewer, f.mediaID); !errors.Is(err, sql.ErrNoRows) {
					t.Fatalf("reserved album media remains visible: %v", err)
				}
				if content, err := f.svc.OpenOriginal(t.Context(), viewer, f.mediaID); !errors.Is(err, sql.ErrNoRows) {
					if content != nil {
						content.Close()
					}
					t.Fatalf("reserved album original remains readable: %v", err)
				}
			}
		})
	}
	for _, name := range []string{".gallerygo-extra", "Album/.gallerygo", ".GALLERYGO"} {
		if _, err := f.db.Exec(`UPDATE albums SET relative_path=? WHERE id='album'`, name); err != nil {
			t.Fatal(err)
		}
		if _, err := f.access.Album(t.Context(), f.reader, f.albumID); err != nil {
			t.Fatalf("ordinary album %q was hidden: %v", name, err)
		}
	}
}

func TestReservedNameDoesNotHideAnUnboundManualAlbum(t *testing.T) {
	f := fixture(t)
	if _, err := f.db.Exec(`INSERT INTO albums(id,library_id,source_name,relative_path,created_at,updated_at) VALUES('manual',?,'Manual','.gallerygo',0,0)`, f.libraryID); err != nil {
		t.Fatal(err)
	}
	if _, err := f.access.Album(t.Context(), f.reader, "manual"); err != nil {
		t.Fatalf("source reservation hid an unbound manual album: %v", err)
	}
}
