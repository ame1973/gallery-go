//go:build linux && (amd64 || arm64)

package media

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func imageLayoutFixture(t *testing.T) (SourceRoot, string, []byte) {
	t.Helper()
	root := filepath.Join(t.TempDir(), "source")
	if err := os.Mkdir(root, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, ".marker"), []byte("marker"), 0o400); err != nil {
		t.Fatal(err)
	}
	original := filepath.Join(root, "original.png")
	data := []byte("original must stay unchanged")
	if err := os.WriteFile(original, data, 0o400); err != nil {
		t.Fatal(err)
	}
	for _, part := range []string{".gallerygo", ".gallerygo/tmp", ".gallerygo/variants"} {
		if err := os.Mkdir(filepath.Join(root, filepath.FromSlash(part)), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	return SourceRoot{Path: root, Marker: ".marker"}, original, data
}

func TestImageStorageLayoutObservesOnlyPreexistingPrivateDirectories(t *testing.T) {
	root, original, data := imageLayoutFixture(t)
	paths := []string{root.Path, filepath.Join(root.Path, ".marker"), original, filepath.Join(root.Path, ".gallerygo"), filepath.Join(root.Path, ".gallerygo", "tmp"), filepath.Join(root.Path, ".gallerygo", "variants")}
	before := make([]os.FileInfo, len(paths))
	for i, path := range paths {
		info, err := os.Stat(path)
		if err != nil {
			t.Fatal(err)
		}
		before[i] = info
	}
	if err := CheckImageStorageLayout(t.Context(), root); err != nil {
		t.Fatal(err)
	}
	for i, path := range paths {
		after, err := os.Stat(path)
		if err != nil || !os.SameFile(before[i], after) || before[i].Mode() != after.Mode() || before[i].Size() != after.Size() || !before[i].ModTime().Equal(after.ModTime()) {
			t.Fatalf("read-only observation changed fixture %d: %v", i, err)
		}
	}
	got, err := os.ReadFile(original)
	if err != nil || !bytes.Equal(got, data) {
		t.Fatal("original bytes changed", err)
	}
	for _, sub := range []string{"tmp", "variants"} {
		entries, err := os.ReadDir(filepath.Join(root.Path, ".gallerygo", sub))
		if err != nil || len(entries) != 0 {
			t.Fatal("observation created artifacts", sub, entries, err)
		}
	}
}

func TestImageStorageLayoutRejectsMissingUnsafeAndAliasedDirectories(t *testing.T) {
	for _, scenario := range []string{"missing-root", "missing-marker", "reserved-marker", "aliased-marker", "missing-gallery", "missing-tmp", "missing-variants", "gallery-symlink", "tmp-symlink", "variants-symlink", "tmp-file", "variants-file", "gallery-mode", "tmp-mode", "variants-mode", "root-symlink"} {
		t.Run(scenario, func(t *testing.T) {
			root, original, data := imageLayoutFixture(t)
			base := filepath.Join(root.Path, ".gallerygo")
			switch scenario {
			case "missing-root":
				root.Path = filepath.Join(filepath.Dir(root.Path), "missing")
			case "missing-marker":
				root.Marker = "missing-marker"
			case "reserved-marker", "aliased-marker":
				reserved := filepath.Join(base, "variants", "private")
				if err := os.WriteFile(reserved, []byte("private"), 0o600); err != nil {
					t.Fatal(err)
				}
				root.Marker = ".gallerygo/variants/private"
				if scenario == "aliased-marker" {
					root.Marker = "marker-alias"
					if err := os.Symlink(".gallerygo/variants/private", filepath.Join(root.Path, root.Marker)); err != nil {
						t.Fatal(err)
					}
				}
			case "missing-gallery":
				if err := os.Rename(base, base+"-held"); err != nil {
					t.Fatal(err)
				}
			case "missing-tmp", "missing-variants":
				name := "tmp"
				if scenario == "missing-variants" {
					name = "variants"
				}
				if err := os.Rename(filepath.Join(base, name), filepath.Join(base, name+"-held")); err != nil {
					t.Fatal(err)
				}
			case "gallery-symlink", "tmp-symlink", "variants-symlink":
				target := base
				if scenario == "tmp-symlink" {
					target = filepath.Join(base, "tmp")
				}
				if scenario == "variants-symlink" {
					target = filepath.Join(base, "variants")
				}
				if err := os.Rename(target, target+"-held"); err != nil {
					t.Fatal(err)
				}
				if err := os.Symlink(target+"-held", target); err != nil {
					t.Fatal(err)
				}
			case "tmp-file", "variants-file":
				name := "tmp"
				if scenario == "variants-file" {
					name = "variants"
				}
				target := filepath.Join(base, name)
				if err := os.Rename(target, target+"-held"); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(target, []byte("not a directory"), 0o600); err != nil {
					t.Fatal(err)
				}
			case "gallery-mode", "tmp-mode", "variants-mode":
				target := base
				if scenario == "tmp-mode" {
					target = filepath.Join(base, "tmp")
				}
				if scenario == "variants-mode" {
					target = filepath.Join(base, "variants")
				}
				if err := os.Chmod(target, 0o755); err != nil {
					t.Fatal(err)
				}
			case "root-symlink":
				alias := filepath.Join(filepath.Dir(root.Path), "source-link")
				if err := os.Symlink(root.Path, alias); err != nil {
					t.Fatal(err)
				}
				root.Path = alias
			}
			want := ErrImageStorageLayout
			switch scenario {
			case "missing-root", "missing-marker", "reserved-marker", "aliased-marker", "root-symlink":
				want = ErrImageStorageSource
			}
			if err := CheckImageStorageLayout(t.Context(), root); !errors.Is(err, want) {
				t.Fatalf("unsafe layout accepted or misclassified: %v", err)
			}
			got, err := os.ReadFile(original)
			if err != nil || !bytes.Equal(got, data) {
				t.Fatal("source bytes changed", err)
			}
		})
	}
}

func TestImageStorageLayoutHonorsCancellationAndHidesPaths(t *testing.T) {
	root, _, _ := imageLayoutFixture(t)
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if err := CheckImageStorageLayout(ctx, root); !errors.Is(err, context.Canceled) {
		t.Fatal("cancelled request continued", err)
	}
	root.Marker = "missing-private-marker"
	err := CheckImageStorageLayout(t.Context(), root)
	if !errors.Is(err, ErrImageStorageSource) || bytes.Contains([]byte(err.Error()), []byte(root.Path)) || bytes.Contains([]byte(err.Error()), []byte(root.Marker)) {
		t.Fatal("private path leaked", err)
	}
}
