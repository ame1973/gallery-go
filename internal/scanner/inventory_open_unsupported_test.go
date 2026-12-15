//go:build !linux || (!amd64 && !arm64)

package scanner

import (
	"errors"
	"os"
	"testing"
)

func TestUnsupportedInventoryOpenNeverUsesRacyFallback(t *testing.T) {
	root, err := os.OpenRoot(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	file, err := openInventoryFile(root, ".", os.O_RDONLY)
	if file != nil {
		file.Close()
	}
	if !errors.Is(err, ErrUnsafeEntry) {
		t.Fatalf("unsupported source traversal did not fail closed: %v", err)
	}
}
