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

func TestOriginalHTTPRejectsLegacyReservedSymlinkAliases(t *testing.T) {
	f := protectedMedia(t)
	artifact := filepath.Join(f.source, ".gallerygo", "variants", "private.png")
	if err := os.MkdirAll(filepath.Dir(artifact), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Link(f.original, artifact); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(".gallerygo/variants/private.png", filepath.Join(f.source, "old-alias.png")); err != nil {
		t.Fatal(err)
	}
	if _, err := f.db.Exec(`UPDATE source_entries SET relative_path='old-alias.png' WHERE id='media-entry'`); err != nil {
		t.Fatal(err)
	}
	for _, viewer := range []adminClient{f.admin, f.reader} {
		for _, method := range []string{"GET", "HEAD"} {
			for _, headers := range []http.Header{nil, {"Range": {"bytes=0-3"}}, {"If-None-Match": {`"sha256-` + f.hash + `"`}}} {
				response := mediaRequest(viewer, method, f.originalURL, headers)
				if response.Code != 503 || bytes.Contains(response.Body.Bytes(), f.data) || response.Header().Get("ETag") != "" || response.Header().Get("Content-Range") != "" {
					t.Fatalf("reserved alias returned original bytes or validators: %s %d %v", method, response.Code, response.Header())
				}
				if strings.Contains(response.Body.String(), f.source) || strings.Contains(response.Body.String(), ".gallerygo") {
					t.Fatal("reserved source path leaked through HTTP error")
				}
			}
		}
	}
	for _, name := range []string{f.original, artifact} {
		data, err := os.ReadFile(name)
		if err != nil || !bytes.Equal(data, f.data) {
			t.Fatal("source or artifact bytes changed", err)
		}
	}
}
