//go:build linux && (amd64 || arm64)

package media

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"gallerygo/internal/sourcefs"
)

type sourceRedirectContext struct {
	context.Context
	checks    int
	triggered bool
	redirect  func()
}

func (ctx *sourceRedirectContext) Err() error {
	ctx.checks++
	// Resolve checks the context at entry and before each of the three path
	// components. The next check runs after resolving, before pinning the file.
	if ctx.checks == 5 {
		ctx.triggered = true
		ctx.redirect()
	}
	return ctx.Context.Err()
}

func TestSourceOpenRejectsAliasRedirectBeforePinning(t *testing.T) {
	f := fixture(t)
	artifact := filepath.Join(f.source, ".gallerygo", "variants", "private.png")
	if err := os.MkdirAll(filepath.Dir(artifact), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(artifact, f.data, 0o400); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(f.original)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(artifact, info.ModTime(), info.ModTime()); err != nil {
		t.Fatal(err)
	}
	alias := filepath.Join(f.source, "images", "race.png")
	if err := os.Symlink("fixture.png", alias); err != nil {
		t.Fatal(err)
	}
	root, err := os.OpenRoot(f.source)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	ctx := &sourceRedirectContext{Context: t.Context(), redirect: func() {
		if err := os.Remove(alias); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink("../.gallerygo/variants/private.png", alias); err != nil {
			t.Fatal(err)
		}
	}}
	file, _, err := openSourceFile(ctx, root, "images/race.png")
	if file != nil {
		file.Close()
	}
	if !ctx.triggered || !errors.Is(err, sourcefs.ErrChanged) {
		t.Fatalf("redirected path was accepted: triggered=%t error=%v", ctx.triggered, err)
	}
}

func TestSourceRecheckRejectsAliasRedirectAfterPinning(t *testing.T) {
	f := fixture(t)
	artifact := filepath.Join(f.source, ".gallerygo", "variants", "private.png")
	if err := os.MkdirAll(filepath.Dir(artifact), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(artifact, f.data, 0o400); err != nil {
		t.Fatal(err)
	}
	alias := filepath.Join(f.source, "images", "race.png")
	if err := os.Symlink("fixture.png", alias); err != nil {
		t.Fatal(err)
	}
	root, err := os.OpenRoot(f.source)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	file, info, err := openSourceFile(t.Context(), root, "images/race.png")
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	content := &Content{file: file, info: info, ctx: t.Context()}
	if err := os.Remove(alias); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("../.gallerygo/variants/private.png", alias); err != nil {
		t.Fatal(err)
	}
	if err := content.sameNamedSourceFile(root, "images/race.png"); !errors.Is(err, sourcefs.ErrReserved) {
		t.Fatalf("reserved redirect survived name recheck: %v", err)
	}
}
