//go:build linux && (amd64 || arm64)

package media

import (
	"bytes"
	"context"
	"errors"
	"maps"
	"os"
	"path/filepath"
	"testing"

	"golang.org/x/sys/unix"
)

func TestObservedGalleryMountRequiresExactRepresentedSubtree(t *testing.T) {
	base := map[uint64]artifactMount{
		11: {device: "8:1", root: "/photos", point: "/source", filesystem: "ext4"},
		12: {device: "8:1", root: "/photos/.gallerygo", point: "/source/.gallerygo", filesystem: "ext4"},
	}
	source := artifactDirectoryIdentity{mountID: 11, inode: 10, deviceMajor: 8, minor: 1}
	gallery := artifactDirectoryIdentity{mountID: 12, inode: 11, deviceMajor: 8, minor: 1}
	for _, scenario := range []struct {
		name    string
		change  func(map[uint64]artifactMount, *artifactDirectoryIdentity, *artifactDirectoryIdentity)
		wantErr bool
	}{
		{"exact", func(map[uint64]artifactMount, *artifactDirectoryIdentity, *artifactDirectoryIdentity) {}, false},
		{"wrong source subtree", func(m map[uint64]artifactMount, _, _ *artifactDirectoryIdentity) {
			m[12] = artifactMount{device: "8:1", root: "/other/.gallerygo", point: "/source/.gallerygo", filesystem: "ext4"}
		}, true},
		{"source root itself", func(m map[uint64]artifactMount, _, _ *artifactDirectoryIdentity) {
			m[12] = artifactMount{device: "8:1", root: "/photos", point: "/source/.gallerygo", filesystem: "ext4"}
		}, true},
		{"different filesystem", func(m map[uint64]artifactMount, _, _ *artifactDirectoryIdentity) {
			m[12] = artifactMount{device: "8:1", root: "/photos/.gallerygo", point: "/source/.gallerygo", filesystem: "other"}
		}, true},
		{"different device", func(m map[uint64]artifactMount, _, g *artifactDirectoryIdentity) {
			m[12] = artifactMount{device: "8:2", root: "/photos/.gallerygo", point: "/source/.gallerygo", filesystem: "ext4"}
			g.minor = 2
		}, true},
		{"wrong observed device", func(_ map[uint64]artifactMount, _, g *artifactDirectoryIdentity) { g.minor = 2 }, true},
		{"wrong mount point", func(m map[uint64]artifactMount, _, _ *artifactDirectoryIdentity) {
			m[12] = artifactMount{device: "8:1", root: "/photos", point: "/source", filesystem: "ext4"}
		}, true},
		{"stacked mount", func(m map[uint64]artifactMount, _, _ *artifactDirectoryIdentity) {
			m[13] = artifactMount{device: "8:1", root: "/elsewhere", point: "/source/.gallerygo", filesystem: "ext4"}
		}, true},
		{"missing mount", func(m map[uint64]artifactMount, _, _ *artifactDirectoryIdentity) { delete(m, 12) }, true},
		{"same mount", func(_ map[uint64]artifactMount, s, g *artifactDirectoryIdentity) { g.mountID = s.mountID }, true},
	} {
		t.Run(scenario.name, func(t *testing.T) {
			mounts, src, dest := maps.Clone(base), source, gallery
			scenario.change(mounts, &src, &dest)
			err := validateObservedGalleryMount(mounts, "/source", src, dest)
			if (err != nil) != scenario.wantErr {
				t.Fatalf("unexpected mount observation: %v", err)
			}
		})
	}
	if err := validateObservedGalleryMount(base, "/source/../other", source, gallery); !errors.Is(err, ErrImageStorageLayout) {
		t.Fatal("noncanonical source path accepted", err)
	}
	subdirectory := maps.Clone(base)
	subdirectory[12] = artifactMount{device: "8:1", root: "/photos/child/.gallerygo", point: "/source/child/.gallerygo", filesystem: "ext4"}
	if err := validateObservedGalleryMount(subdirectory, "/source/child", source, gallery); err != nil {
		t.Fatal("exact source-local bind beneath a parent mount rejected", err)
	}
}

func TestObservedGalleryRecheckDetectsReplacementWithoutSourceWrites(t *testing.T) {
	configured, original, data := imageLayoutFixture(t)
	info, err := os.Stat(configured.Path)
	if err != nil {
		t.Fatal(err)
	}
	root, err := os.OpenRoot(configured.Path)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	gallery, _, check, err := openObservedGallery(t.Context(), root, configured.Path, info)
	if err != nil {
		t.Fatal(err)
	}
	defer gallery.Close()
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if err := check(ctx); !errors.Is(err, context.Canceled) {
		t.Fatal("cancelled gallery observation continued", err)
	}
	path := filepath.Join(configured.Path, ".gallerygo")
	if err := os.Rename(path, path+"-previous"); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(path, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := check(t.Context()); !errors.Is(err, ErrImageStorageLayout) {
		t.Fatal("replaced gallery directory remained observed", err)
	}
	current, err := os.ReadFile(original)
	if err != nil || !bytes.Equal(current, data) {
		t.Fatal("observation modified original", err)
	}
}

func TestObservedGalleryNestedContainerMount(t *testing.T) {
	root := os.Getenv("GALLERYGO_TEST_IMAGE_LAYOUT_ROOT")
	if root == "" {
		t.Skip("requires explicitly prepared isolated bind mounts")
	}
	expect := os.Getenv("GALLERYGO_TEST_IMAGE_LAYOUT_EXPECT")
	if root != "/fixture/source" || (expect != "observed" && expect != "unavailable") {
		t.Fatal("invalid private test fixture")
	}
	var sourceFS, galleryFS unix.Statfs_t
	if err := unix.Statfs(root, &sourceFS); err != nil || sourceFS.Flags&unix.ST_RDONLY == 0 {
		t.Fatal("fixture source is not mounted read-only", err)
	}
	if err := unix.Statfs(filepath.Join(root, ".gallerygo"), &galleryFS); err != nil || galleryFS.Flags&unix.ST_RDONLY != 0 {
		t.Fatal("fixture gallery is not mounted writable", err)
	}
	original := filepath.Join(root, "original.png")
	before, err := os.Stat(original)
	if err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(original)
	if err != nil || string(data) != "disposable original canary" {
		t.Fatal("fixture original is unavailable", err)
	}
	err = CheckImageStorageLayout(t.Context(), SourceRoot{Path: root, Marker: ".marker"})
	if expect == "observed" && err != nil || expect == "unavailable" && !errors.Is(err, ErrImageStorageLayout) {
		t.Fatalf("layout observation %q: %v", expect, err)
	}
	after, err := os.Stat(original)
	if err != nil || !os.SameFile(before, after) || before.Mode() != after.Mode() || before.Size() != after.Size() || !before.ModTime().Equal(after.ModTime()) {
		t.Fatal("layout observation changed original metadata", err)
	}
	current, err := os.ReadFile(original)
	if err != nil || !bytes.Equal(current, data) {
		t.Fatal("layout observation changed original bytes", err)
	}
}
