//go:build linux && (amd64 || arm64)

package media

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"gallerygo/internal/sourcefs"
)

func TestOriginalRejectsPreviouslyIndexedReservedSymlinkAliases(t *testing.T) {
	f := fixture(t)
	artifact := filepath.Join(f.source, ".gallerygo", "variants", "private.png")
	if err := os.MkdirAll(filepath.Dir(artifact), 0o700); err != nil {
		t.Fatal(err)
	}
	// The source and artifact have matching inode, bytes and indexed metadata.
	// A failure therefore proves the path check, not a hash/stat mismatch.
	if err := os.Link(f.original, artifact); err != nil {
		t.Fatal(err)
	}
	for _, link := range []struct{ name, target string }{
		{"images/artifact.png", "../.gallerygo/variants/private.png"},
		{"images/artifact-chain.png", "artifact.png"},
		{"images/through-reserved.png", "../.gallerygo/../images/fixture.png"},
		{"images/ordinary.png", "fixture.png"},
	} {
		if err := os.Symlink(link.target, filepath.Join(f.source, filepath.FromSlash(link.name))); err != nil {
			t.Fatal(err)
		}
	}
	root, err := os.OpenRoot(f.source)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	for _, name := range []string{"images/artifact.png", "images/artifact-chain.png", "images/through-reserved.png"} {
		// Test the path rule independently of the new hard-link restriction.
		file, _, err := openSourceFile(t.Context(), root, name)
		if file != nil {
			file.Close()
		}
		if !errors.Is(err, sourcefs.ErrReserved) {
			t.Fatalf("reserved symlink path was not rejected: %s %v", name, err)
		}
		if _, err := f.db.Exec(`UPDATE source_entries SET relative_path=? WHERE id='entry'`, name); err != nil {
			t.Fatal(err)
		}
		for _, open := range []func() (*Content, error){
			func() (*Content, error) { return f.svc.OpenOriginal(t.Context(), f.reader, f.mediaID) },
			func() (*Content, error) {
				return f.svc.OpenOriginalForRevision(t.Context(), f.owner, f.mediaID, "revision")
			},
		} {
			content, err := open()
			if content != nil {
				content.Close()
			}
			if !errors.Is(err, ErrSourceUnavailable) {
				t.Fatalf("reserved alias %q was accepted: %v", name, err)
			}
		}
	}
	for _, name := range []string{f.original, artifact} {
		data, err := os.ReadFile(name)
		if err != nil || !bytes.Equal(data, f.data) {
			t.Fatal("source or artifact changed", err)
		}
	}

	// An ordinary symlink to an independently single-linked source remains usable.
	clean := fixture(t)
	if err := os.Symlink("fixture.png", filepath.Join(clean.source, "images", "ordinary.png")); err != nil {
		t.Fatal(err)
	}
	if _, err := clean.db.Exec(`UPDATE source_entries SET relative_path='images/ordinary.png' WHERE id='entry'`); err != nil {
		t.Fatal(err)
	}
	content, err := clean.svc.OpenOriginal(t.Context(), clean.reader, clean.mediaID)
	if err != nil {
		t.Fatal("ordinary confined symlink to a single-linked file was rejected", err)
	}
	content.Close()
}

func TestOriginalNeverReadsReservedMountMarkers(t *testing.T) {
	for _, alias := range []bool{false, true} {
		t.Run(map[bool]string{false: "direct", true: "symlink"}[alias], func(t *testing.T) {
			f := fixture(t)
			artifact := filepath.Join(f.source, ".gallerygo", "variants", "private-marker")
			if err := os.MkdirAll(filepath.Dir(artifact), 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(artifact, []byte("private"), 0o400); err != nil {
				t.Fatal(err)
			}
			marker := ".gallerygo/variants/private-marker"
			if alias {
				marker = "marker-alias"
				if err := os.Symlink(".gallerygo/variants/private-marker", filepath.Join(f.source, marker)); err != nil {
					t.Fatal(err)
				}
			}
			root := SourceRoot{Path: f.source, Marker: marker}
			f.svc.sources["fixture"] = root
			if _, err := f.db.Exec(`UPDATE sources SET root_config_sha256=? WHERE id='source'`, root.Signature()); err != nil {
				t.Fatal(err)
			}
			content, err := f.svc.OpenOriginal(t.Context(), f.reader, f.mediaID)
			if content != nil {
				content.Close()
			}
			if !errors.Is(err, ErrSourceUnavailable) {
				t.Fatalf("reserved marker was accepted: %v", err)
			}
		})
	}
}

func TestPreparedStillInputRejectsReservedSymlinkAlias(t *testing.T) {
	f := newStillInputFixture(t)
	artifact := filepath.Join(f.root, ".gallerygo", "variants", "private.png")
	if err := os.MkdirAll(filepath.Dir(artifact), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Link(f.file, artifact); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(".gallerygo/variants/private.png", filepath.Join(f.root, "alias.png")); err != nil {
		t.Fatal(err)
	}
	if _, err := f.db.Exec(`UPDATE source_entries SET relative_path='alias.png' WHERE id='input-entry'`); err != nil {
		t.Fatal(err)
	}
	before := inputMutationCounts(t, f.db)
	prepared, err := f.prepare(t)
	if prepared != nil {
		prepared.Close()
	}
	if err == nil {
		t.Fatal("reserved symlink alias was prepared as an original")
	}
	if inputMutationCounts(t, f.db) != before {
		t.Fatal("rejected source mutated published state")
	}
}

func TestPreparedStillInputChecksMarkerSymlinkBoundary(t *testing.T) {
	for _, test := range []struct {
		name, target string
		allowed      bool
	}{
		{"ordinary", ".marker", true},
		{"reserved", ".gallerygo/variants/private-marker", false},
	} {
		t.Run(test.name, func(t *testing.T) {
			f := newStillInputFixture(t)
			artifact := filepath.Join(f.root, ".gallerygo", "variants", "private-marker")
			if err := os.MkdirAll(filepath.Dir(artifact), 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(artifact, []byte("private"), 0o400); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink(test.target, filepath.Join(f.root, "marker-alias")); err != nil {
				t.Fatal(err)
			}
			root := SourceRoot{Path: f.root, Marker: "marker-alias"}
			f.svc.sources["owned"] = root
			if _, err := f.db.Exec(`UPDATE sources SET root_config_sha256=? WHERE id='input-source'`, root.Signature()); err != nil {
				t.Fatal(err)
			}
			prepared, err := f.prepare(t)
			if prepared != nil {
				prepared.Close()
			}
			if (err == nil) != test.allowed {
				t.Fatalf("marker allowed=%t error=%v", test.allowed, err)
			}
		})
	}
}

func TestPreparedStillInputRejectsLateReservedAliasRedirect(t *testing.T) {
	f := newStillInputFixture(t)
	artifact := filepath.Join(f.root, ".gallerygo", "variants", "private.png")
	if err := os.MkdirAll(filepath.Dir(artifact), 0o700); err != nil {
		t.Fatal(err)
	}
	// Keep the source single-linked so this specifically exercises redirection.
	if err := os.WriteFile(artifact, f.data, 0o400); err != nil {
		t.Fatal(err)
	}
	alias := filepath.Join(f.root, "alias.png")
	if err := os.Symlink("owned.png", alias); err != nil {
		t.Fatal(err)
	}
	if _, err := f.db.Exec(`UPDATE source_entries SET relative_path='alias.png' WHERE id='input-entry'`); err != nil {
		t.Fatal(err)
	}
	prepared, err := f.prepare(t)
	if err != nil {
		t.Fatal(err)
	}
	defer prepared.Close()
	if err := os.Remove(alias); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(".gallerygo/variants/private.png", alias); err != nil {
		t.Fatal(err)
	}
	before := inputMutationCounts(t, f.db)
	if err := prepared.recheck(t.Context(), f.svc, f.queue, f.lease); !errors.Is(err, sourcefs.ErrReserved) {
		t.Fatal("reserved redirect survived worker input recheck", err)
	}
	if inputMutationCounts(t, f.db) != before {
		t.Fatal("rejected redirect mutated published state")
	}
}
