//go:build linux && (amd64 || arm64)

package media

import (
	"context"
	"io/fs"
	"os"
	"path/filepath"
)

// CheckImageStorageLayout performs a read-only, point-in-time observation. It
// is not a write capability, does not create directories, and does not establish
// writability, atomic rename, safe mount provenance, decoder availability, or
// publication. Callers must independently enforce those properties when writing.
// Marker, temporary and variant paths cannot cross mounts. A single bind at
// .gallerygo is observed only when its represented mount root matches the
// source-local subtree. Other nested mounts are not surveyed. An unavailable
// OS/kernel has no weaker fallback.
func CheckImageStorageLayout(ctx context.Context, configured SourceRoot) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := checkImageStorageLayout(ctx, configured); err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return err
	}
	return nil
}

func checkImageStorageLayout(ctx context.Context, configured SourceRoot) error {
	if !filepath.IsAbs(configured.Path) || filepath.Clean(configured.Path) != configured.Path || !localPath(configured.Marker) {
		return ErrImageStorageSource
	}
	resolved, err := filepath.EvalSymlinks(configured.Path)
	if err != nil || resolved != configured.Path {
		return ErrImageStorageSource
	}
	before, err := os.Lstat(configured.Path)
	if err != nil || !before.IsDir() || before.Mode()&os.ModeSymlink != 0 {
		return ErrImageStorageSource
	}
	root, err := os.OpenRoot(configured.Path)
	if err != nil {
		return ErrImageStorageSource
	}
	defer root.Close()
	input := &stillInputFile{root: root, rootInfo: before}
	if err := stillRootCurrent(input, configured); err != nil {
		return ErrImageStorageSource
	}
	marker, err := readStillMarker(ctx, root, configured.Marker)
	if err != nil {
		return ErrImageStorageSource
	}
	gallery, _, checkGallery, err := openObservedGallery(ctx, root, configured.Path, before)
	if err != nil {
		return err
	}
	defer gallery.Close()
	temporary, temporaryInfo, err := openObservedImageDirectory(gallery, "tmp", before)
	if err != nil {
		return err
	}
	defer temporary.Close()
	variants, variantsInfo, err := openObservedImageDirectory(gallery, "variants", before)
	if err != nil {
		return err
	}
	defer variants.Close()
	if os.SameFile(temporaryInfo, variantsInfo) {
		return ErrImageStorageLayout
	}
	// Reopen each name beneath its pinned parent after the full walk. This
	// detects observed replacement; it is not an atomic filesystem snapshot.
	for _, item := range []struct {
		parent *os.Root
		name   string
		info   fs.FileInfo
	}{{gallery, "tmp", temporaryInfo}, {gallery, "variants", variantsInfo}} {
		if err := ctx.Err(); err != nil {
			return err
		}
		current, info, err := openObservedImageDirectory(item.parent, item.name, before)
		if err != nil {
			return err
		}
		same := os.SameFile(item.info, info)
		closeErr := current.Close()
		if !same || closeErr != nil {
			return ErrImageStorageLayout
		}
	}
	if err := checkGallery(ctx); err != nil {
		return err
	}
	if err := stillRootCurrent(input, configured); err != nil {
		return ErrImageStorageSource
	}
	currentMarker, err := readStillMarker(ctx, root, configured.Marker)
	if err != nil || !os.SameFile(marker, currentMarker) || stillFileStamp(marker) != stillFileStamp(currentMarker) {
		return ErrImageStorageSource
	}
	return ctx.Err()
}

func openObservedImageDirectory(parent *os.Root, name string, sourceInfo fs.FileInfo) (*os.Root, fs.FileInfo, error) {
	before, err := parent.Lstat(name)
	if err != nil || !artifactTempPrivate(before, sourceInfo, true) {
		return nil, nil, ErrImageStorageLayout
	}
	directory, opened, err := openArtifactDirectory(parent, name)
	if err != nil {
		return nil, nil, ErrImageStorageLayout
	}
	if !os.SameFile(before, opened) || !artifactTempPrivate(opened, sourceInfo, true) {
		directory.Close()
		return nil, nil, ErrImageStorageLayout
	}
	return directory, opened, nil
}
