//go:build linux && (amd64 || arm64)

package httpapi

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"gallerygo/internal/store"
)

func TestSourceCheckHTTPRejectsReservedMarkerAliasAndRecovers(t *testing.T) {
	f := sourceAPI(t)
	root := f.roots["photos"].Path
	marker := filepath.Join(root, ".marker")
	held := filepath.Join(root, ".marker-held")
	if err := os.Rename(marker, held); err != nil {
		t.Fatal(err)
	}
	private := filepath.Join(root, ".gallerygo", "variants", "private")
	if err := os.MkdirAll(filepath.Dir(private), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(private, []byte("private"), 0o400); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(".gallerygo/variants/private", marker); err != nil {
		t.Fatal(err)
	}
	created := f.admin.request("POST", "/api/v2/admin/sources", map[string]any{"library_id": f.first.ID, "root_name": "photos"}, "", store.NewID())
	source := responseSource(t, f, created, 201)
	path := "/api/v2/admin/sources/" + source.ID + "/check"
	response := f.admin.request("POST", path, nil, created.Header().Get("ETag"), store.NewID())
	unavailable := responseSource(t, f, response, 200)
	if unavailable.State != "unavailable" || unavailable.LastErrorCode == nil || *unavailable.LastErrorCode != "SOURCE_UNAVAILABLE" || unavailable.ScanGeneration != 0 || unavailable.LastHealthyAt != nil {
		t.Fatal("reserved marker was reported healthy", unavailable)
	}
	if strings.Contains(response.Body.String(), root) || strings.Contains(response.Body.String(), ".gallerygo") {
		t.Fatal("private marker or path leaked")
	}
	if err := os.Remove(marker); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(".marker-held", marker); err != nil {
		t.Fatal(err)
	}
	recoveredResponse := f.admin.request("POST", path, nil, response.Header().Get("ETag"), store.NewID())
	recovered := responseSource(t, f, recoveredResponse, 200)
	if recovered.State != "healthy" || recovered.ScanGeneration != 0 || recovered.LastFullScanAt != nil || recovered.Version != unavailable.Version+1 {
		t.Fatal("safe marker did not restore reachability", recovered)
	}
	for name, want := range map[string][]byte{private: []byte("private"), held: []byte("isolated mount marker")} {
		if got, err := os.ReadFile(name); err != nil || !bytes.Equal(got, want) {
			t.Fatal("source check changed a marker or private artifact", err)
		}
	}
}
