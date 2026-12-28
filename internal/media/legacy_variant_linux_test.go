//go:build linux && (amd64 || arm64)

package media

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"gallerygo/internal/sandbox"
)

func TestLegacyVariantPinsIndexedSourceAndCache(t *testing.T) {
	f := fixture(t)
	ctx := t.Context()
	state, err := f.svc.variantContentState(ctx, f.reader, f.mediaID, "variant")
	if err != nil {
		t.Fatal(err)
	}
	deny := func() {
		t.Helper()
		content, err := f.svc.OpenVariant(ctx, f.reader, f.mediaID, "variant")
		if content != nil {
			content.Close()
		}
		if !errors.Is(err, ErrVariantUnavailable) || content != nil || len(f.svc.contentVerifies) != 0 {
			t.Fatal("unsafe preview or leaked slot", err)
		}
	}
	if _, err := f.db.Exec(`UPDATE source_entries SET file_identity='different' WHERE id='entry'`); err != nil {
		t.Fatal(err)
	}
	if err := f.svc.requireVariantContentState(ctx, f.reader, f.mediaID, "variant", state); !errors.Is(err, ErrVariantUnavailable) {
		t.Fatal("changed entry retained preview authority", err)
	}
	deny()
	info, err := os.Stat(f.original)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.db.Exec(`UPDATE source_entries SET file_identity=? WHERE id='entry'`, stillFileIdentity(info)); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(f.cache, "alias.png")
	if err := os.Link(f.variant, link); err != nil {
		t.Fatal(err)
	}
	deny()
	if err := os.Remove(link); err != nil {
		t.Fatal(err)
	}
	content, err := f.svc.OpenVariant(ctx, f.reader, f.mediaID, "variant")
	if err != nil {
		t.Fatal(err)
	}
	content.Close()
	// A same-stat change to only the source must invalidate the legacy preview.
	changed := bytes.Clone(f.data)
	changed[len(changed)-1] ^= 1
	if err := os.WriteFile(f.original, changed, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(f.original, info.ModTime(), info.ModTime()); err != nil {
		t.Fatal(err)
	}
	deny()
	// Exercise the read budget with metadata only, never a large fixture.
	for _, q := range []string{`UPDATE source_entries SET size_bytes=?`, `UPDATE media_revisions SET source_size=?`} {
		if _, err := f.db.Exec(q, sandbox.StillInputBytes+1); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := f.svc.variantContentState(ctx, f.reader, f.mediaID, "variant"); !errors.Is(err, ErrVariantUnavailable) {
		t.Fatal("oversized input accepted", err)
	}
}
