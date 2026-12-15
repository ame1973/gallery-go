package httpapi

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"

	"gallerygo/internal/media"
)

func TestReservedLegacyPathsAreHiddenAcrossMediaHTTP(t *testing.T) {
	f := protectedMedia(t)
	artifact := filepath.Join(f.source, ".gallerygo", "variants", "private.png")
	if err := os.MkdirAll(filepath.Dir(artifact), 0o700); err != nil {
		t.Fatal(err)
	}
	// Preserve matching source inode and metadata so the request would have
	// succeeded without the indexed-path visibility guard.
	if err := os.Link(f.original, artifact); err != nil {
		t.Fatal(err)
	}
	if _, err := f.db.Exec(`UPDATE albums SET cover_media_id='protected' WHERE id='media-album'; UPDATE source_entries SET relative_path='.gallerygo/variants/private.png' WHERE id='media-entry'`); err != nil {
		t.Fatal(err)
	}
	for _, viewer := range []adminClient{f.admin, f.reader} {
		for _, url := range []string{
			"/api/v2/media/protected",
			"/api/v2/media/protected/variants",
			f.variantURL,
			f.originalURL,
		} {
			for _, method := range []string{"GET", "HEAD"} {
				// Metadata/list endpoints have no HEAD contract; content endpoints do.
				if method == "HEAD" && url != f.variantURL && url != f.originalURL {
					continue
				}
				response := mediaRequest(viewer, method, url, nil)
				if response.Code != 404 || bytes.Contains(response.Body.Bytes(), f.data) {
					t.Fatalf("reserved indexed path exposed by %s %s: %d", method, url, response.Code)
				}
			}
		}
		page := decodeResponse[listPage[media.Metadata]](t, viewer.request("GET", "/api/v2/albums/media-album/media", nil, "", ""), 200)
		if len(page.Items) != 0 {
			t.Fatalf("reserved indexed entry appeared in album page: %+v", page.Items)
		}
		album := viewer.request("GET", "/api/v2/albums/media-album", nil, "", "")
		if album.Code != 200 || bytes.Contains(album.Body.Bytes(), []byte(`"cover_media_id":"protected"`)) || !bytes.Contains(album.Body.Bytes(), []byte(`"media_count":0`)) {
			t.Fatalf("reserved indexed entry appeared in album projection: %d %s", album.Code, album.Body.String())
		}
	}
	if _, err := f.db.Exec(`UPDATE albums SET relative_path='.gallerygo/variants' WHERE id='media-album'`); err != nil {
		t.Fatal(err)
	}
	for _, viewer := range []adminClient{f.admin, f.reader} {
		expectCode(t, viewer.request("GET", "/api/v2/albums/media-album", nil, "", ""), 404, "NOT_FOUND")
		expectCode(t, viewer.request("GET", "/api/v2/albums/media-album/media", nil, "", ""), 404, "NOT_FOUND")
	}
	for _, name := range []string{f.original, artifact} {
		data, err := os.ReadFile(name)
		if err != nil || !bytes.Equal(data, f.data) {
			t.Fatalf("visibility guard changed source bytes: %v", err)
		}
	}
}
