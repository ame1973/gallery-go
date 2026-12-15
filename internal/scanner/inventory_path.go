package scanner

import (
	"context"
	"errors"
	"os"

	"gallerygo/internal/sourcefs"
)

const maxInventorySymlinks = sourcefs.MaxSymlinks

var errReservedSourcePath = sourcefs.ErrReserved

func validInventoryScope(name string) bool {
	return name == "." || (validRelative(name) && !sourcefs.IsReserved(name))
}

// Keep scanner error codes stable while sharing the source confinement boundary
// with original downloads and source-bound worker input preparation.
func inventoryPathError(err error) error {
	switch {
	case errors.Is(err, sourcefs.ErrUnsafe):
		return ErrUnsafeEntry
	case errors.Is(err, sourcefs.ErrChanged):
		return ErrChanged
	case errors.Is(err, sourcefs.ErrCycle):
		return ErrCycle
	case errors.Is(err, sourcefs.ErrLimit):
		return ErrLimit
	default:
		return err
	}
}

func resolveInventoryPath(ctx context.Context, root *os.Root, name string) (string, error) {
	resolved, err := sourcefs.Resolve(ctx, root, name)
	return resolved, inventoryPathError(err)
}
