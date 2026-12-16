//go:build !linux || (!amd64 && !arm64)

package media

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestImageStorageLayoutUnsupportedHostFailsClosed(t *testing.T) {
	missing := filepath.Join(t.TempDir(), "must-not-create")
	if err := CheckImageStorageLayout(t.Context(), SourceRoot{Path: missing, Marker: ".marker"}); !errors.Is(err, ErrImageStorageUnsupported) {
		t.Fatal("unsupported layout accepted", err)
	}
	if _, err := os.Stat(missing); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("unsupported observation changed the source", err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if err := CheckImageStorageLayout(ctx, SourceRoot{}); !errors.Is(err, context.Canceled) {
		t.Fatal("cancellation ignored", err)
	}
}
