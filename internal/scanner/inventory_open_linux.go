//go:build linux && (amd64 || arm64)

package scanner

import (
	"os"

	"gallerygo/internal/sourcefs"
)

func openInventoryFile(root *os.Root, name string, flags int) (*os.File, error) {
	file, err := sourcefs.OpenNoFollow(root, name, flags)
	return file, inventoryPathError(err)
}
