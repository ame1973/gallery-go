package scanner

import (
	"context"
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"syscall"

	"gallerygo/internal/library"
	"gallerygo/internal/media"
)

// inventoryMarker never reads through a reserved path or an unpinned symlink.
// The logical marker name must still identify the opened file after the read.
func inventoryMarker(ctx context.Context, root *os.Root, name string) (fs.FileInfo, error) {
	resolved, err := resolveInventoryPath(ctx, root, name)
	if errors.Is(err, errReservedSourcePath) {
		return nil, ErrUnsafeEntry
	}
	if err != nil {
		return nil, err
	}
	file, err := openInventoryFile(root, resolved, os.O_RDONLY|syscall.O_NONBLOCK)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	before, err := file.Stat()
	if err != nil {
		return nil, err
	}
	if !before.Mode().IsRegular() {
		return nil, ErrUnsafeEntry
	}
	listed, err := root.Stat(name)
	if err != nil || !sameSignature(before, listed) {
		return nil, ErrChanged
	}
	var one [1]byte
	if _, err := file.Read(one[:]); err != nil && !errors.Is(err, io.EOF) {
		return nil, err
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	after, err := file.Stat()
	if err != nil {
		return nil, err
	}
	listed, err = root.Stat(name)
	if err != nil || !sameSignature(before, after) || !sameSignature(before, listed) {
		return nil, ErrChanged
	}
	return before, nil
}

func probeInventoryRoot(ctx context.Context, configured media.SourceRoot) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if !filepath.IsAbs(configured.Path) || !validRelative(configured.Marker) {
		return library.ErrUnknownRoot
	}
	root, err := os.OpenRoot(configured.Path)
	if err != nil {
		return err
	}
	defer root.Close()
	if _, err := inventoryMarker(ctx, root, configured.Marker); err != nil {
		return err
	}
	folder, err := openInventoryFile(root, ".", os.O_RDONLY|syscall.O_NONBLOCK|syscall.O_DIRECTORY)
	if err != nil {
		return err
	}
	defer folder.Close()
	if _, err := folder.ReadDir(1); err != nil && !errors.Is(err, io.EOF) {
		return err
	}
	return ctx.Err()
}

// A targeted album may be absent and require non-destructive reconciliation,
// but an existing alias into the private artifact tree must not become a target.
func checkInventoryScope(ctx context.Context, configured media.SourceRoot, scope string) error {
	if scope == "." {
		return nil
	}
	if !validInventoryScope(scope) {
		return ErrUnsafeEntry
	}
	root, err := os.OpenRoot(configured.Path)
	if err != nil {
		return err
	}
	defer root.Close()
	_, err = resolveInventoryPath(ctx, root, scope)
	if errors.Is(err, errReservedSourcePath) {
		return ErrUnsafeEntry
	}
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return err
}
