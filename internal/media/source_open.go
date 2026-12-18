package media

import (
	"context"
	"errors"
	"io"
	"io/fs"
	"os"

	"gallerygo/internal/sourcefs"
)

// openSourceFile pins the resolved non-reserved path before reading content.
// A changing logical name must still identify that same regular file.
func openSourceFile(ctx context.Context, root *os.Root, name string) (*os.File, fs.FileInfo, error) {
	resolved, err := sourcefs.Resolve(ctx, root, name)
	if err != nil {
		return nil, nil, err
	}
	if err := ctx.Err(); err != nil {
		return nil, nil, err
	}
	file, err := sourcefs.OpenFileNoFollow(root, resolved)
	if err != nil {
		return nil, nil, err
	}
	before, err := file.Stat()
	if err != nil {
		file.Close()
		return nil, nil, err
	}
	if !before.Mode().IsRegular() {
		file.Close()
		return nil, nil, sourcefs.ErrUnsafe
	}
	listed, err := root.Stat(name)
	if err != nil || !sameContentInfo(before, listed) {
		file.Close()
		return nil, nil, sourcefs.ErrChanged
	}
	if err := ctx.Err(); err != nil {
		file.Close()
		return nil, nil, err
	}
	return file, before, nil
}

// openSourceMediaFile additionally rejects hard-link ambiguity for actual media.
// This is deliberately separate from the mount-marker and directory checks.
func openSourceMediaFile(ctx context.Context, root *os.Root, name string) (*os.File, fs.FileInfo, error) {
	file, info, err := openSourceFile(ctx, root, name)
	if err != nil {
		return nil, nil, err
	}
	if !singleLinkSource(info) {
		file.Close()
		return nil, nil, sourcefs.ErrUnsafe
	}
	return file, info, nil
}

func readSourceMarker(ctx context.Context, root *os.Root, name string) (fs.FileInfo, error) {
	file, before, err := openSourceFile(ctx, root, name)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	var one [1]byte
	if _, err := file.Read(one[:]); err != nil && !errors.Is(err, io.EOF) {
		return nil, err
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	after, err := file.Stat()
	if err != nil || !sameContentInfo(before, after) {
		return nil, sourcefs.ErrChanged
	}
	listed, err := root.Stat(name)
	if err != nil || !sameContentInfo(before, listed) {
		return nil, sourcefs.ErrChanged
	}
	return before, nil
}
