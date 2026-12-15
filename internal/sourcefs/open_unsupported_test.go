//go:build !linux || (!amd64 && !arm64)

package sourcefs

import (
	"errors"
	"os"
	"testing"
)

func TestUnsupportedSourceOpensFailClosed(t *testing.T) {
	root, err := os.OpenRoot(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	for _, open := range []func() (*os.File, error){
		func() (*os.File, error) { return OpenNoFollow(root, ".", 0) },
		func() (*os.File, error) { return OpenFileNoFollow(root, "file") },
	} {
		file, err := open()
		if file != nil {
			file.Close()
		}
		if !errors.Is(err, ErrUnsafe) {
			t.Fatalf("unsupported source open did not fail closed: %v", err)
		}
	}
}
