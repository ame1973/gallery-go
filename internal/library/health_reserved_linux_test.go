//go:build linux && (amd64 || arm64)

package library

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"gallerygo/internal/media"
	"gallerygo/internal/sourcefs"
	"gallerygo/internal/store"
)

func TestRootProbeRejectsReservedMarkersAndConfinedAliases(t *testing.T) {
	root := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, ".gallerygo", "variants"), 0o700); err != nil {
		t.Fatal(err)
	}
	private := filepath.Join(root, ".gallerygo", "variants", "private-marker")
	if err := os.WriteFile(private, []byte("private marker"), 0o400); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "safe-marker"), []byte("marker"), 0o400); err != nil {
		t.Fatal(err)
	}
	for name, target := range map[string]string{
		"reserved-link":   ".gallerygo/variants/private-marker",
		"through-private": ".gallerygo/../safe-marker",
		"safe-link":       "safe-marker",
	} {
		if err := os.Symlink(target, filepath.Join(root, name)); err != nil {
			t.Fatal(err)
		}
	}
	for _, name := range []string{".gallerygo/variants/private-marker", "reserved-link", "through-private"} {
		err := ProbeRoot(t.Context(), media.SourceRoot{Path: root, Marker: name})
		if !errors.Is(err, sourcefs.ErrReserved) {
			t.Fatalf("reserved marker %q was not refused: %v", name, err)
		}
	}
	for _, name := range []string{"safe-marker", "safe-link"} {
		if err := ProbeRoot(t.Context(), media.SourceRoot{Path: root, Marker: name}); err != nil {
			t.Fatalf("safe confined marker %q was refused: %v", name, err)
		}
	}
	if data, err := os.ReadFile(private); err != nil || !bytes.Equal(data, []byte("private marker")) {
		t.Fatal("reserved file changed", err)
	}
}

type redirectMarkerContext struct {
	context.Context
	checks   int
	redirect func()
}

func (ctx *redirectMarkerContext) Err() error {
	ctx.checks++
	// After the safe marker is opened and read, before its logical name is rechecked.
	if ctx.checks == 5 {
		ctx.redirect()
	}
	return ctx.Context.Err()
}

func TestRootProbeRejectsMarkerRedirectedDuringCheck(t *testing.T) {
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "safe"), []byte("safe"), 0o400); err != nil {
		t.Fatal(err)
	}
	private := filepath.Join(root, ".gallerygo", "variants", "private")
	if err := os.MkdirAll(filepath.Dir(private), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(private, []byte("private"), 0o400); err != nil {
		t.Fatal(err)
	}
	marker := filepath.Join(root, "marker")
	if err := os.Symlink("safe", marker); err != nil {
		t.Fatal(err)
	}
	triggered := false
	ctx := &redirectMarkerContext{Context: t.Context(), redirect: func() {
		triggered = true
		if err := os.Remove(marker); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(".gallerygo/variants/private", marker); err != nil {
			t.Fatal(err)
		}
	}}
	err := ProbeRoot(ctx, media.SourceRoot{Path: root, Marker: "marker"})
	if !triggered || !errors.Is(err, sourcefs.ErrReserved) {
		t.Fatalf("redirected marker was accepted: triggered=%t error=%v", triggered, err)
	}
	if data, err := os.ReadFile(private); err != nil || !bytes.Equal(data, []byte("private")) {
		t.Fatal("private file changed", err)
	}
}

func TestReachabilityReservedMarkerFailurePreservesDataAndRecovers(t *testing.T) {
	f := sourceSetup(t)
	root := f.roots["photos"].Path
	marker := filepath.Join(root, ".mounted")
	held := filepath.Join(root, ".mounted-original")
	if err := os.Rename(marker, held); err != nil {
		t.Fatal(err)
	}
	private := filepath.Join(root, ".gallerygo", "variants", "private-marker")
	if err := os.MkdirAll(filepath.Dir(private), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(private, []byte("private"), 0o400); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(".gallerygo/variants/private-marker", marker); err != nil {
		t.Fatal(err)
	}
	original := filepath.Join(root, "original.png")
	data := []byte("source data stays intact")
	if err := os.WriteFile(original, data, 0o400); err != nil {
		t.Fatal(err)
	}
	before, err := os.Stat(original)
	if err != nil {
		t.Fatal(err)
	}
	source := f.create(t, "photos")
	if _, err := f.db.Exec(`INSERT INTO albums(id,library_id,source_id,source_name,display_name,created_at,updated_at) VALUES('preserved',?,?,'source','user title',0,0)`, f.first.ID, source.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := f.db.Exec(`INSERT INTO source_entries(id,source_id,relative_path,size_bytes,mtime_ns,updated_at) VALUES('preserved-entry',?,'original.png',10,0,0)`, source.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := f.db.Exec(`INSERT INTO favorites(user_id,album_id,created_at) VALUES(?,'preserved',0)`, f.owner.User.ID); err != nil {
		t.Fatal(err)
	}
	unavailable, err := f.service.Check(t.Context(), f.owner, source.ID, source.Version, store.NewID())
	if err != nil || unavailable.State != "unavailable" || unavailable.LastErrorCode == nil || *unavailable.LastErrorCode != "SOURCE_UNAVAILABLE" || unavailable.ScanGeneration != 0 || unavailable.LastHealthyAt != nil {
		t.Fatal("reserved marker reported healthy", unavailable, err)
	}
	if ready, err := f.service.Ready(t.Context()); err != nil || ready {
		t.Fatal("reserved marker reported ready", ready, err)
	}
	if err := os.Remove(marker); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(".mounted-original", marker); err != nil {
		t.Fatal(err)
	}
	recovered, err := f.service.Check(t.Context(), f.owner, source.ID, unavailable.Version, store.NewID())
	if err != nil || recovered.State != "healthy" || recovered.ScanGeneration != 0 || recovered.LastFullScanAt != nil {
		t.Fatal("safe marker did not recover without a scan", recovered, err)
	}
	var retained int
	if err := f.db.QueryRow(`SELECT COUNT(*) FROM favorites f JOIN albums a ON a.id=f.album_id JOIN source_entries e ON e.source_id=a.source_id WHERE a.id='preserved' AND a.display_name='user title' AND e.availability='present'`).Scan(&retained); err != nil || retained != 1 {
		t.Fatal("check changed indexed data or favorites", retained, err)
	}
	after, err := os.Stat(original)
	if err != nil || !os.SameFile(before, after) || before.Mode() != after.Mode() || before.Size() != after.Size() || !before.ModTime().Equal(after.ModTime()) {
		t.Fatal("check changed original metadata", err)
	}
	if got, err := os.ReadFile(original); err != nil || !bytes.Equal(got, data) {
		t.Fatal("check changed original bytes", err)
	}
}
