//go:build linux && (amd64 || arm64)

package sourcefs

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"golang.org/x/sys/unix"
)

func TestSourceResolutionAndNoFollowOpenShareTheReservedBoundary(t *testing.T) {
	dir := t.TempDir()
	for _, name := range []string{"album", ".gallerygo/variants", "album/.gallerygo"} {
		if err := os.MkdirAll(filepath.Join(dir, filepath.FromSlash(name)), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	for _, name := range []string{"album/photo", ".gallerygo/variants/private", "album/.gallerygo/ordinary"} {
		if err := os.WriteFile(filepath.Join(dir, filepath.FromSlash(name)), []byte("test"), 0o400); err != nil {
			t.Fatal(err)
		}
	}
	for _, link := range []struct{ name, target string }{
		{"safe", "album/photo"},
		{"artifact", ".gallerygo/variants/private"},
		{"chain", "artifact"},
		{"through", ".gallerygo/../album/photo"},
		{"cycle-a", "cycle-b"},
		{"cycle-b", "cycle-a"},
	} {
		if err := os.Symlink(link.target, filepath.Join(dir, link.name)); err != nil {
			t.Fatal(err)
		}
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	for _, name := range []string{".gallerygo", ".gallerygo/variants/private", "artifact", "chain", "through"} {
		if _, err := Resolve(t.Context(), root, name); !errors.Is(err, ErrReserved) {
			t.Fatalf("reserved path %q was resolved: %v", name, err)
		}
	}
	if _, err := Resolve(t.Context(), root, "cycle-a"); !errors.Is(err, ErrCycle) {
		t.Fatalf("symlink cycle was not rejected: %v", err)
	}
	for _, name := range []string{"safe", "album/.gallerygo/ordinary"} {
		resolved, err := Resolve(t.Context(), root, name)
		if err != nil {
			t.Fatalf("ordinary path %q was rejected: %v", name, err)
		}
		file, err := OpenFileNoFollow(root, resolved)
		if err != nil {
			t.Fatalf("ordinary path %q could not be pinned: %v", name, err)
		}
		file.Close()
	}
	for _, attempt := range []struct {
		name  string
		flags int
		want  error
	}{
		{".gallerygo/variants/private", 0, ErrReserved},
		{"artifact", 0, ErrChanged},
		{"album/photo", unix.O_WRONLY, ErrUnsafe},
		{"../outside", 0, ErrUnsafe},
	} {
		file, err := OpenNoFollow(root, attempt.name, attempt.flags)
		if file != nil {
			file.Close()
		}
		if !errors.Is(err, attempt.want) {
			t.Fatalf("unsafe open %+v was not rejected: %v", attempt, err)
		}
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := Resolve(ctx, root, "safe"); !errors.Is(err, context.Canceled) {
		t.Fatalf("cancellation was ignored: %v", err)
	}
}
