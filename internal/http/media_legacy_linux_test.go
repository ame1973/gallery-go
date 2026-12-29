//go:build linux && (amd64 || arm64)

package httpapi

import (
	"bytes"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestMediaHTTPLegacyPreviewRequiresSafeSource(t *testing.T) {
	f := protectedMedia(t)
	before, err := os.Stat(f.original)
	if err != nil {
		t.Fatal(err)
	}
	private := filepath.Join(f.source, ".gallerygo", "variants", "private.png")
	if err := os.MkdirAll(filepath.Dir(private), 0o700); err != nil {
		t.Fatal(err)
	}
	// Keep matching bytes, size and mtime on an independently single-linked file.
	if err := os.WriteFile(private, f.data, 0o400); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(private, before.ModTime(), before.ModTime()); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(".gallerygo/variants/private.png", filepath.Join(f.source, "alias.png")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("portrait.png", filepath.Join(f.source, "safe.png")); err != nil {
		t.Fatal(err)
	}
	setPath := func(name string) {
		t.Helper()
		if _, err := f.db.Exec(`UPDATE source_entries SET relative_path=? WHERE id='media-entry'`, name); err != nil {
			t.Fatal(err)
		}
	}
	etag := `"sha256-` + f.hash + `"`
	assertBlocked := func(t *testing.T) {
		t.Helper()
		for _, client := range []adminClient{f.reader, f.admin} {
			for _, req := range []struct {
				method  string
				headers http.Header
			}{
				{"GET", nil}, {"HEAD", nil},
				{"GET", http.Header{"Range": {"bytes=0-3"}}},
				{"GET", http.Header{"If-None-Match": {etag}}},
				{"HEAD", http.Header{"If-Match": {etag}}},
			} {
				w := mediaRequest(client, req.method, f.variantURL, req.headers)
				if w.Code != 503 || w.Header().Get("ETag") != "" || w.Header().Get("Content-Range") != "" || w.Header().Get("Content-Disposition") != "" || strings.Contains(w.Body.String(), f.source) || strings.Contains(w.Body.String(), ".gallerygo") {
					t.Errorf("unsafe legacy preview response: %s %v status %d", req.method, req.headers, w.Code)
					continue
				}
				// ResponseRecorder captures the problem even for HEAD. The real
				// HTTPS fixture separately checks the body sent over the wire.
				expectCode(t, w, 503, "VARIANT_UNAVAILABLE")
			}
		}
	}
	setPath("alias.png")
	t.Run("reserved symlink", assertBlocked)
	setPath("safe.png")
	link := filepath.Join(filepath.Dir(private), "linked.png")
	if err := os.Link(f.original, link); err != nil {
		t.Fatal(err)
	}
	t.Run("hard link", assertBlocked)
	if err := os.Remove(link); err != nil {
		t.Fatal(err)
	}
	if w := mediaRequest(f.reader, "GET", f.variantURL, nil); w.Code != 200 || !bytes.Equal(w.Body.Bytes(), f.data) {
		t.Fatal("safe confined alias did not recover", w.Code)
	}
	after, err := os.Stat(f.original)
	if err != nil || !os.SameFile(before, after) || before.Mode() != after.Mode() || before.ModTime() != after.ModTime() {
		t.Fatal("original changed", err)
	}
	for _, name := range []string{f.original, private, f.variant} {
		if data, err := os.ReadFile(name); err != nil || !bytes.Equal(data, f.data) {
			t.Fatal("fixture bytes changed", err)
		}
	}
}

func TestLegacyPreviewPendingReviewHiddenFromHTTP(t *testing.T) {
	f := protectedMedia(t)
	w := mediaRequest(f.reader, "GET", f.variantURL, nil)
	etag := w.Header().Get("ETag")
	if w.Code != 200 || etag == "" {
		t.Fatal("expected readable fixture", w.Code)
	}
	if _, err := f.db.Exec(`UPDATE media_variants SET cache_review_required=1 WHERE id='protected-variant'`); err != nil {
		t.Fatal(err)
	}
	for _, client := range []adminClient{f.reader, f.admin} {
		list := mediaRequest(client, "GET", "/api/v2/media/protected/variants", nil)
		if list.Code != 200 || !strings.Contains(list.Body.String(), `"items":[]`) || strings.Contains(list.Body.String(), f.hash) {
			t.Fatal("cache metadata visible", list.Code)
		}
		for _, method := range []string{"GET", "HEAD"} {
			for _, headers := range []http.Header{nil, {"Range": {"bytes=0-3"}}, {"If-None-Match": {etag}}} {
				w := mediaRequest(client, method, f.variantURL, headers)
				expectCode(t, w, 404, "NOT_FOUND")
				if w.Header().Get("ETag") != "" || w.Header().Get("Content-Range") != "" || w.Header().Get("Content-Disposition") != "" || strings.Contains(w.Body.String(), f.hash) {
					t.Fatal("withheld preview disclosed headers or hash")
				}
			}
		}
	}
	if w := mediaRequest(f.reader, "GET", f.originalURL, nil); w.Code != 200 || !bytes.Equal(w.Body.Bytes(), f.data) {
		t.Fatal("original access changed", w.Code)
	}
	if data, err := os.ReadFile(f.variant); err != nil || !bytes.Equal(data, f.data) {
		t.Fatal("cache bytes changed", err)
	}
}

func TestUnverifiedSourceMediaHiddenFromHTTP(t *testing.T) {
	f := protectedMedia(t)
	if _, err := f.db.Exec(`UPDATE source_entries SET source_verified=0; UPDATE albums SET cover_media_id='protected' WHERE id='media-album'`); err != nil {
		t.Fatal(err)
	}
	for _, client := range []adminClient{f.admin, f.reader} {
		for _, path := range []string{"/api/v2/media/protected", "/api/v2/media/protected/variants", f.originalURL, f.variantURL} {
			w := mediaRequest(client, "GET", path, nil)
			expectCode(t, w, 404, "NOT_FOUND")
			if w.Header().Get("ETag") != "" || strings.Contains(w.Body.String(), f.hash) {
				t.Fatal("unverified media disclosed a validator")
			}
		}
		page := mediaRequest(client, "GET", "/api/v2/albums/media-album/media", nil)
		if page.Code != 200 || strings.Contains(page.Body.String(), "protected") {
			t.Fatal("unverified media visible on album page", page.Code)
		}
	}
}
