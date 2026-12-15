//go:build linux && (amd64 || arm64)

package sandbox

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestWaitForSupervisedStart(t *testing.T) {
	directory := t.TempDir()
	marker := filepath.Join(directory, "started")
	t.Run("observes marker", func(t *testing.T) {
		if err := os.WriteFile(marker, []byte("started"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := waitForSupervisedStart(t.Context(), marker, make(chan error)); err != nil {
			t.Fatal(err)
		}
	})
	t.Run("reports child error", func(t *testing.T) {
		failed := make(chan error, 1)
		cause := errors.New("child unavailable")
		failed <- cause
		if err := waitForSupervisedStart(t.Context(), filepath.Join(directory, "absent"), failed); !errors.Is(err, cause) {
			t.Fatalf("early child error was lost: %v", err)
		}
	})
	t.Run("reports early clean exit", func(t *testing.T) {
		finished := make(chan error, 1)
		finished <- nil
		if err := waitForSupervisedStart(t.Context(), filepath.Join(directory, "absent"), finished); err == nil {
			t.Fatal("early exit was accepted as startup")
		}
	})
	t.Run("honors startup deadline", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(t.Context(), 50*time.Millisecond)
		defer cancel()
		if err := waitForSupervisedStart(ctx, filepath.Join(directory, "absent"), make(chan error)); !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("startup deadline was not enforced: %v", err)
		}
	})
	t.Run("reports filesystem errors", func(t *testing.T) {
		path := filepath.Join(marker, "not-a-directory")
		if err := waitForSupervisedStart(t.Context(), path, make(chan error)); err == nil || errors.Is(err, os.ErrNotExist) {
			t.Fatalf("unexpected marker error: %v", err)
		}
	})
}
