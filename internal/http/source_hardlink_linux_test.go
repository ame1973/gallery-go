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

func TestOriginalHTTPRejectsAmbiguousHardLinkedSource(t *testing.T) {
	f := protectedMedia(t)
	if response := mediaRequest(f.reader, "GET", f.originalURL, nil); response.Code != 200 || !bytes.Equal(response.Body.Bytes(), f.data) {
		t.Fatal("single-linked control failed", response.Code)
	}
	link := filepath.Join(f.source, ".gallerygo", "variants", "private.png")
	if err := os.MkdirAll(filepath.Dir(link), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Link(f.original, link); err != nil {
		t.Fatal(err)
	}
	before, err := os.Stat(f.original)
	if err != nil {
		t.Fatal(err)
	}
	for _, viewer := range []adminClient{f.admin, f.reader} {
		for _, method := range []string{"GET", "HEAD"} {
			for _, headers := range []http.Header{nil, {"Range": {"bytes=0-3"}}, {"If-None-Match": {`"sha256-` + f.hash + `"`}}} {
				response := mediaRequest(viewer, method, f.originalURL, headers)
				if response.Code != 503 || bytes.Contains(response.Body.Bytes(), f.data) || response.Header().Get("ETag") != "" || response.Header().Get("Content-Range") != "" {
					t.Fatalf("ambiguous original leaked bytes or validators: %s %d %v", method, response.Code, response.Header())
				}
				if strings.Contains(response.Body.String(), f.source) || strings.Contains(response.Body.String(), ".gallerygo") || response.Header().Get("Cache-Control") != "private, no-store" {
					t.Fatal("source failure leaked private details or became cacheable")
				}
			}
		}
	}
	for _, method := range []string{"GET", "HEAD"} {
		expectCode(t, mediaRequest(adminClient{handler: f.http}, method, f.originalURL, nil), 401, "UNAUTHENTICATED")
	}
	after, err := os.Stat(f.original)
	if err != nil || !os.SameFile(before, after) || before.Mode() != after.Mode() || !before.ModTime().Equal(after.ModTime()) {
		t.Fatal("HTTP request changed source metadata", err)
	}
	for _, path := range []string{f.original, link} {
		data, err := os.ReadFile(path)
		if err != nil || !bytes.Equal(data, f.data) {
			t.Fatal("HTTP request changed source bytes", err)
		}
	}
}
