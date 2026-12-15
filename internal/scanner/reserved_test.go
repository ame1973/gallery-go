package scanner

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"testing"

	"gallerygo/internal/media"
	"gallerygo/internal/store"
)

func TestWalkExcludesRootGalleryGoAndConfinedSymlinkAliases(t *testing.T) {
	root := walkRoot(t)
	original := []byte("original media")
	writeInput(t, root, "Album/original.jpg", original)
	writeInput(t, root, ".gallerygo/tmp/unfinished.jpg", []byte("private temporary bytes"))
	writeInput(t, root, ".gallerygo/variants/thumb.jpg", []byte("private variant bytes"))
	writeInput(t, root, "Album/.gallerygo/ordinary.jpg", []byte("ordinary nested album"))
	writeInput(t, root, ".gallerygo-extra/ordinary.jpg", []byte("ordinary similarly named folder"))
	if err := os.Mkdir(filepath.Join(root.Path, "Album", "subdir"), 0o700); err != nil {
		t.Fatal(err)
	}
	for _, link := range []struct{ name, target string }{
		{"artifact-dir", ".gallerygo"},
		{"artifact-file.jpg", ".gallerygo/variants/thumb.jpg"},
		{"Album/artifact-link.jpg", "../.gallerygo/tmp/unfinished.jpg"},
		{"artifact-chain", "artifact-dir"},
		{"through-reserved.jpg", ".gallerygo/../Album/original.jpg"},
		{"safe-directory", "Album/subdir"},
		{"safe-dot.jpg", "safe-directory/../original.jpg"},
		{"safe-link.jpg", "Album/original.jpg"},
	} {
		if err := os.Symlink(link.target, filepath.Join(root.Path, filepath.FromSlash(link.name))); err != nil {
			t.Fatal(err)
		}
	}
	for _, batch := range []int{1, 128} {
		policy := DefaultPolicy()
		policy.BatchSize = batch
		files := map[string]File{}
		summary, err := Walk(t.Context(), root, policy, func(file File) error {
			files[file.RelativePath] = file
			return nil
		})
		if err != nil {
			t.Fatal(err)
		}
		for _, expected := range []string{"Album/original.jpg", "Album/.gallerygo/ordinary.jpg", ".gallerygo-extra/ordinary.jpg", "safe-link.jpg", "safe-dot.jpg"} {
			if _, ok := files[expected]; !ok {
				t.Fatalf("legitimate source path omitted: %s", expected)
			}
		}
		if len(files) != 5 || summary.Files != 5 {
			t.Fatalf("reserved image artifacts entered the manifest: %+v %+v", files, summary)
		}
		hash := sha256.Sum256(original)
		if files["safe-link.jpg"].SHA256 != hex.EncodeToString(hash[:]) {
			t.Fatal("safe confined symlink changed content identity")
		}
	}
	data, err := os.ReadFile(filepath.Join(root.Path, "Album", "original.jpg"))
	if err != nil || !bytes.Equal(data, original) {
		t.Fatal("scanner changed original media", err)
	}
}

func TestWalkNeverFollowsReservedSymlinkOrRequiresArtifactAccess(t *testing.T) {
	t.Run("unreadable reserved directory", func(t *testing.T) {
		root := walkRoot(t)
		writeInput(t, root, "Album/original.jpg", []byte("original"))
		writeInput(t, root, ".gallerygo/variants/private.jpg", []byte("variant"))
		reserved := filepath.Join(root.Path, ".gallerygo")
		if err := os.Chmod(reserved, 0); err != nil {
			t.Fatal(err)
		}
		defer os.Chmod(reserved, 0o700)
		summary, err := Walk(t.Context(), root, DefaultPolicy(), func(file File) error {
			if file.RelativePath != "Album/original.jpg" {
				t.Fatalf("reserved content was inventoried: %s", file.RelativePath)
			}
			return nil
		})
		if err != nil || summary.Files != 1 {
			t.Fatal(summary, err)
		}
	})
	t.Run("reserved directory is an escaping symlink", func(t *testing.T) {
		root := walkRoot(t)
		writeInput(t, root, "Album/original.jpg", []byte("original"))
		outside := t.TempDir()
		if err := os.WriteFile(filepath.Join(outside, "private.jpg"), []byte("outside"), 0o400); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(outside, filepath.Join(root.Path, ".gallerygo")); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(".gallerygo/private.jpg", filepath.Join(root.Path, "alias.jpg")); err != nil {
			t.Fatal(err)
		}
		summary, err := Walk(t.Context(), root, DefaultPolicy(), func(file File) error {
			if file.RelativePath != "Album/original.jpg" {
				t.Fatalf("escaping reserved alias was inventoried: %s", file.RelativePath)
			}
			return nil
		})
		if err != nil || summary.Files != 1 {
			t.Fatal(summary, err)
		}
	})
}

type redirectDuringHashContext struct {
	context.Context
	checks    int
	triggered bool
	redirect  func()
}

func (ctx *redirectDuringHashContext) Err() error {
	ctx.checks++
	// The first four checks cover the initial context and the alias's three
	// resolved components. The fifth occurs after the safe file is opened.
	if ctx.checks == 5 {
		ctx.triggered = true
		ctx.redirect()
	}
	return ctx.Context.Err()
}

func TestHashRejectsSymlinkRedirectedIntoReservedArtifacts(t *testing.T) {
	root := walkRoot(t)
	original := writeInput(t, root, "Album/original.jpg", bytes.Repeat([]byte("original"), hashChunk))
	artifact := writeInput(t, root, ".gallerygo/variants/private.jpg", bytes.Repeat([]byte("private!"), hashChunk))
	originalInfo, err := os.Stat(original)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(artifact, originalInfo.ModTime(), originalInfo.ModTime()); err != nil {
		t.Fatal(err)
	}
	alias := filepath.Join(root.Path, "alias.jpg")
	if err := os.Symlink("Album/original.jpg", alias); err != nil {
		t.Fatal(err)
	}
	listed, err := os.Stat(alias)
	if err != nil {
		t.Fatal(err)
	}
	confined, err := os.OpenRoot(root.Path)
	if err != nil {
		t.Fatal(err)
	}
	defer confined.Close()
	ctx := &redirectDuringHashContext{Context: t.Context(), redirect: func() {
		if err := os.Remove(alias); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(".gallerygo/variants/private.jpg", alias); err != nil {
			t.Fatal(err)
		}
	}}
	walker := walk{ctx: ctx, root: confined, policy: DefaultPolicy(), buffer: make([]byte, hashChunk)}
	file, err := walker.hashFile("alias.jpg", listed)
	if !ctx.triggered || !errors.Is(err, ErrChanged) || file.SHA256 != "" {
		t.Fatalf("redirected artifact was accepted: triggered=%t file=%+v error=%v", ctx.triggered, file, err)
	}
}

func TestInventoryExcludesArtifactsInFullIncrementalAndTargetScopes(t *testing.T) {
	for _, scenario := range []struct{ mode, scope string }{
		{"full", "."},
		{"incremental", "."},
		{"incremental", "Album"},
	} {
		t.Run(scenario.mode+"-"+scenario.scope, func(t *testing.T) {
			f := inventorySetup(t)
			root := media.SourceRoot{Path: f.rootPath, Marker: ".mounted"}
			original := publicationPNG(t, 12)
			writeInput(t, root, "Album/original.png", original)
			artifact := publicationPNG(t, 4)
			writeInput(t, root, ".gallerygo/tmp/pending.png", artifact)
			writeInput(t, root, ".gallerygo/variants/thumb.png", artifact)
			if err := os.Symlink("../.gallerygo/variants/thumb.png", filepath.Join(root.Path, "Album", "alias.png")); err != nil {
				t.Fatal(err)
			}
			generation := f.publish(t, scenario.mode, scenario.scope)
			var indexed, inventory int
			if err := f.db.QueryRow(`SELECT (SELECT COUNT(*) FROM source_entries),(SELECT COUNT(*) FROM inventory_files WHERE generation_id=?)`, generation.ID).Scan(&indexed, &inventory); err != nil || indexed != 1 || inventory != 1 || generation.FileCount != 1 {
				t.Fatalf("artifact entered staged or published inventory: indexed=%d staged=%d generation=%d err=%v", indexed, inventory, generation.FileCount, err)
			}
			data, err := os.ReadFile(filepath.Join(root.Path, "Album", "original.png"))
			if err != nil || !bytes.Equal(data, original) {
				t.Fatal("scan changed source original", err)
			}
			data, err = os.ReadFile(filepath.Join(root.Path, ".gallerygo", "variants", "thumb.png"))
			if err != nil || !bytes.Equal(data, artifact) {
				t.Fatal("scan changed an existing artifact", err)
			}
		})
	}
}

func TestWalkReservedExclusionIsPerSource(t *testing.T) {
	for _, label := range []string{"first", "second"} {
		t.Run(label, func(t *testing.T) {
			root := walkRoot(t)
			original := []byte("original " + label)
			writeInput(t, root, "Album/original.jpg", original)
			writeInput(t, root, ".gallerygo/variants/preview.jpg", []byte("private "+label))
			if err := os.Symlink(".gallerygo/variants/preview.jpg", filepath.Join(root.Path, "alias.jpg")); err != nil {
				t.Fatal(err)
			}
			var paths []string
			summary, err := Walk(t.Context(), root, DefaultPolicy(), func(file File) error {
				paths = append(paths, file.RelativePath)
				return nil
			})
			if err != nil || summary.Files != 1 || len(paths) != 1 || paths[0] != "Album/original.jpg" {
				t.Fatalf("incorrect source inventory: %v %+v %v", paths, summary, err)
			}
			actual, err := os.ReadFile(filepath.Join(root.Path, "Album", "original.jpg"))
			if err != nil || !bytes.Equal(actual, original) {
				t.Fatal("original changed", err)
			}
		})
	}
}

func TestWalkRejectsCyclicSymlinkChainsWithoutReadingFiles(t *testing.T) {
	root := walkRoot(t)
	if err := os.Symlink("second", filepath.Join(root.Path, "first")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("first", filepath.Join(root.Path, "second")); err != nil {
		t.Fatal(err)
	}
	_, err := Walk(t.Context(), root, DefaultPolicy(), func(File) error {
		t.Fatal("cyclic symlink yielded a file")
		return nil
	})
	walkError(t, err, ErrCycle)
}

func TestInventorySymlinkDepthLimitIsNotMisreportedAsCycle(t *testing.T) {
	root := walkRoot(t)
	writeInput(t, root, "target", []byte("original"))
	for index := maxInventorySymlinks; index >= 0; index-- {
		name := fmt.Sprintf("link-%02d", index)
		target := "target"
		if index < maxInventorySymlinks {
			target = fmt.Sprintf("link-%02d", index+1)
		}
		if err := os.Symlink(target, filepath.Join(root.Path, name)); err != nil {
			t.Fatal(err)
		}
	}
	confined, err := os.OpenRoot(root.Path)
	if err != nil {
		t.Fatal(err)
	}
	defer confined.Close()
	_, err = resolveInventoryPath(t.Context(), confined, "link-00")
	walkError(t, err, ErrLimit)
	resolved, err := resolveInventoryPath(t.Context(), confined, "link-01")
	if err != nil || resolved != "target" {
		t.Fatal("valid bounded symlink chain was rejected", resolved, err)
	}
}

func TestInventoryPathResolutionRespectsCancellation(t *testing.T) {
	if _, err := resolveInventoryPath(t.Context(), nil, "."); !errors.Is(err, ErrUnsafeEntry) {
		t.Fatalf("nil source root was accepted: %v", err)
	}
	root := walkRoot(t)
	confined, err := os.OpenRoot(root.Path)
	if err != nil {
		t.Fatal(err)
	}
	defer confined.Close()
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	_, err = resolveInventoryPath(ctx, confined, ".")
	walkError(t, err, context.Canceled)
}

func TestScanRejectsReservedMountMarkersWithoutReadingArtifacts(t *testing.T) {
	for _, alias := range []bool{false, true} {
		t.Run(map[bool]string{false: "direct marker", true: "symlink marker"}[alias], func(t *testing.T) {
			root := walkRoot(t)
			writeInput(t, root, ".gallerygo/variants/marker", []byte("private"))
			root.Marker = ".gallerygo/variants/marker"
			if alias {
				root.Marker = "marker-alias"
				if err := os.Symlink(".gallerygo/variants/marker", filepath.Join(root.Path, root.Marker)); err != nil {
					t.Fatal(err)
				}
			}
			_, err := Walk(t.Context(), root, DefaultPolicy(), func(File) error {
				t.Fatal("reserved marker entered inventory")
				return nil
			})
			walkError(t, err, ErrUnsafeEntry)
		})
	}
}

func TestScanAcceptsAConfinedNonReservedMarkerSymlink(t *testing.T) {
	root := walkRoot(t)
	if err := os.Symlink(root.Marker, filepath.Join(root.Path, "marker-alias")); err != nil {
		t.Fatal(err)
	}
	root.Marker = "marker-alias"
	writeInput(t, root, "Album/original.jpg", []byte("original"))
	summary, err := Walk(t.Context(), root, DefaultPolicy(), func(file File) error {
		if file.RelativePath != "Album/original.jpg" {
			t.Fatalf("marker was treated as media: %s", file.RelativePath)
		}
		return nil
	})
	if err != nil || summary.Files != 1 {
		t.Fatal(summary, err)
	}
}

func TestMetadataInspectionRejectsPreviouslyStagedReservedPaths(t *testing.T) {
	root := walkRoot(t)
	artifact := writeInput(t, root, ".gallerygo/variants/private.png", publicationPNG(t, 4))
	if err := os.Symlink(".gallerygo/variants/private.png", filepath.Join(root.Path, "artifact-alias.png")); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(artifact)
	if err != nil {
		t.Fatal(err)
	}
	confined, err := os.OpenRoot(root.Path)
	if err != nil {
		t.Fatal(err)
	}
	defer confined.Close()
	hasher := walk{ctx: t.Context(), root: confined, policy: DefaultPolicy(), buffer: make([]byte, hashChunk)}
	for _, name := range []string{".gallerygo/variants/private.png", "artifact-alias.png"} {
		file := File{RelativePath: name, SizeBytes: info.Size(), MtimeNS: info.ModTime().UnixNano(), Identity: fileIdentity(info)}
		if _, err := inspectStagedFile(t.Context(), &hasher, file, media.DefaultInspectPolicy()); !errors.Is(err, ErrChanged) {
			t.Fatalf("reserved staged path %q was inspected: %v", name, err)
		}
	}
}

func TestInventoryRejectsReservedTargetScopes(t *testing.T) {
	for _, scope := range []string{".gallerygo", ".gallerygo/tmp", ".gallerygo/variants/album"} {
		if validInventoryScope(scope) {
			t.Fatalf("reserved target scope was accepted: %s", scope)
		}
	}
	for _, scope := range []string{".", "Album", "Album/.gallerygo", ".gallerygo-extra"} {
		if !validInventoryScope(scope) {
			t.Fatalf("ordinary target scope was rejected: %s", scope)
		}
	}
	f := inventorySetup(t)
	root := media.SourceRoot{Path: f.rootPath, Marker: ".mounted"}
	writeInput(t, root, "Album/original.png", publicationPNG(t, 12))
	writeInput(t, root, ".gallerygo/variants/private.png", publicationPNG(t, 4))
	if err := os.Symlink(".gallerygo/variants", filepath.Join(root.Path, "artifact-alias")); err != nil {
		t.Fatal(err)
	}
	lease := f.claim(t, "scan:reserved-target")
	if _, err := f.inventory.Begin(t.Context(), lease, f.source.ID, f.source.ConfigVersion, "full", ".gallerygo/variants"); !errors.Is(err, ErrGeneration) {
		t.Fatalf("reserved target generation was accepted: %v", err)
	}
	if _, err := f.inventory.Build(t.Context(), lease, f.source.ID, f.source.ConfigVersion, "full", "artifact-alias"); !errors.Is(err, ErrUnsafeEntry) {
		t.Fatalf("reserved target alias was accepted: %v", err)
	}
	var indexed int
	if err := f.db.QueryRow(`SELECT (SELECT COUNT(*) FROM source_entries)+(SELECT COUNT(*) FROM media)`).Scan(&indexed); err != nil || indexed != 0 {
		t.Fatalf("reserved target changed indexed data: %d %v", indexed, err)
	}
	if err := checkInventoryScope(t.Context(), root, "missing-album"); err != nil {
		t.Fatalf("missing legitimate album cannot be reconciled: %v", err)
	}
}

func TestScanEnqueueRejectsPreviouslyIndexedReservedAlbum(t *testing.T) {
	f := inventorySetup(t)
	id := "reserved-album"
	if _, err := f.db.Exec(`INSERT INTO albums(id,library_id,source_id,source_name,relative_path,created_at,updated_at) VALUES(?,?,?,'Reserved','.gallerygo/variants',0,0)`, id, f.source.LibraryID, f.source.ID); err != nil {
		t.Fatal(err)
	}
	scans := NewScans(f.db, f.auth, f.queue)
	_, err := scans.Enqueue(t.Context(), f.owner, ScanRequest{AlbumID: &id, Mode: "full"}, store.NewID())
	walkError(t, err, ErrScanSelection)
	var count int
	if err := f.db.QueryRow(`SELECT (SELECT COUNT(*) FROM jobs)+(SELECT COUNT(*) FROM scan_targets)`).Scan(&count); err != nil || count != 0 {
		t.Fatalf("reserved target queued work: %d %v", count, err)
	}
}

func TestWalkDetectsReplacedMarkerWithRestoredDirectoryMetadata(t *testing.T) {
	root := walkRoot(t)
	writeInput(t, root, "Album/original.jpg", []byte("original"))
	rootInfo, err := os.Stat(root.Path)
	if err != nil {
		t.Fatal(err)
	}
	marker := filepath.Join(root.Path, root.Marker)
	markerInfo, err := os.Stat(marker)
	if err != nil {
		t.Fatal(err)
	}
	markerBytes, err := os.ReadFile(marker)
	if err != nil {
		t.Fatal(err)
	}
	replacement := filepath.Join(t.TempDir(), "replacement-marker")
	if err := os.WriteFile(replacement, markerBytes, 0o400); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(replacement, markerInfo.ModTime(), markerInfo.ModTime()); err != nil {
		t.Fatal(err)
	}
	changed := false
	_, err = Walk(t.Context(), root, DefaultPolicy(), func(File) error {
		if !changed {
			changed = true
			if err := os.Rename(replacement, marker); err != nil {
				t.Fatal(err)
			}
			if err := os.Chtimes(root.Path, rootInfo.ModTime(), rootInfo.ModTime()); err != nil {
				t.Fatal(err)
			}
		}
		return nil
	})
	if !changed {
		t.Fatal("marker replacement was not exercised")
	}
	walkError(t, err, ErrChanged)
}

func TestWalkDetectsSourceRootReplacement(t *testing.T) {
	parent := t.TempDir()
	root := media.SourceRoot{Path: filepath.Join(parent, "source"), Marker: ".mounted"}
	if err := os.Mkdir(root.Path, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root.Path, root.Marker), []byte("marker"), 0o400); err != nil {
		t.Fatal(err)
	}
	writeInput(t, root, "Album/original.jpg", []byte("original"))
	changed := false
	_, err := Walk(t.Context(), root, DefaultPolicy(), func(File) error {
		if !changed {
			changed = true
			if err := os.Rename(root.Path, filepath.Join(parent, "previous-source")); err != nil {
				t.Fatal(err)
			}
			if err := os.Mkdir(root.Path, 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(root.Path, root.Marker), []byte("marker"), 0o400); err != nil {
				t.Fatal(err)
			}
			writeInput(t, root, "Album/original.jpg", []byte("original"))
		}
		return nil
	})
	if !changed {
		t.Fatal("source-root replacement was not exercised")
	}
	walkError(t, err, ErrChanged)
}
