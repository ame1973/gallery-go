//go:build linux && (amd64 || arm64)

package media

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"golang.org/x/image/webp"
)

func TestSourceStageInterruptedInstall(t *testing.T) {
	for _, replace := range []bool{false, true} {
		root, original, before := imageLayoutFixture(t)
		base := filepath.Join(root.Path, ".gallerygo")
		tmp, err := os.OpenRoot(filepath.Join(base, "tmp"))
		if err != nil {
			t.Fatal(err)
		}
		defer tmp.Close()
		dest, err := os.OpenRoot(filepath.Join(base, "variants"))
		if err != nil {
			t.Fatal(err)
		}
		defer dest.Close()
		device, err := tmp.Stat(".")
		if err != nil {
			t.Fatal(err)
		}
		data := webpFixture(t, "lossless")
		artifact, err := validateStillArtifact(t.Context(), "revision", "thumb_320", stillSource(3, 2, nil), data)
		if err != nil {
			t.Fatal(err)
		}
		var name string
		err = installStillFile(t.Context(), tmp, dest, device, artifact, data, func() error {
			entries, err := os.ReadDir(filepath.Join(base, "tmp"))
			if err != nil || len(entries) != 1 {
				t.Fatal("expected one private temporary file", err)
			}
			name = entries[0].Name()
			if replace {
				if err := tmp.Rename(name, "held"); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(filepath.Join(base, "tmp", name), []byte("not ours"), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			return context.Canceled
		})
		if !errors.Is(err, context.Canceled) || name == "" {
			t.Fatal("interruption lost", err)
		}
		if entries, err := os.ReadDir(filepath.Join(base, "variants")); err != nil || len(entries) != 0 {
			t.Fatal("partial install", err)
		}
		got, err := os.ReadFile(filepath.Join(base, "tmp", name))
		if replace && (err != nil || string(got) != "not ours") || !replace && !errors.Is(err, os.ErrNotExist) {
			t.Fatal("incorrect temp cleanup", err)
		}
		if got, err := os.ReadFile(original); err != nil || !bytes.Equal(got, before) {
			t.Fatal("original changed", err)
		}
	}
}

func TestSourceStageRejectsWritableSource(t *testing.T) {
	f := newStillInputFixture(t)
	prepared, err := f.prepare(t)
	if err != nil {
		t.Fatal(err)
	}
	defer prepared.Close()
	if err := f.svc.checkImageMounts(t.Context(), prepared.snapshot, prepared.input.root, prepared.input.root, true); !errors.Is(err, ErrImageStorageLayout) {
		t.Fatal("writable root accepted", err)
	}
}

func TestSourceStageContainer(t *testing.T) {
	mode := os.Getenv("GALLERYGO_STAGE_FIXTURE")
	if mode == "" {
		t.Skip("requires disposable read-only source and nested bind")
	}
	const root = "/fixture/source"
	if b, err := os.ReadFile(root + "/.marker"); err != nil || string(b) != "disposable stage fixture" {
		t.Fatal("wrong fixture", err)
	}
	for _, preset := range []string{"thumb_320", "display_1920"} {
		f := indexedStillFixture(t, t.TempDir(), root, preset)
		f.svc.cacheRoot = t.TempDir()
		before := inputMutationCounts(t, f.db)
		input, err := f.svc.prepareStillInput(t.Context(), f.queue, f.lease, "input-media", "input-revision", preset, 1<<20)
		if err != nil {
			t.Fatal(err)
		}
		defer input.Close()
		stage, err := f.svc.stagePreparedStill(t.Context(), f.queue, f.lease, input)
		if mode == "reject" {
			if err == nil || stage != nil || !(errors.Is(err, ErrImageStorageLayout) || errors.Is(err, ErrVariantUnavailable)) {
				t.Fatal("unsafe install or unexpected failure", err)
			}
		} else {
			if err != nil || mode != "install" {
				t.Fatal("install failed", err)
			}
			defer stage.Close()
			if err := stage.check(t.Context()); err != nil {
				t.Fatal(err)
			}
			name := filepath.Join(root, ".gallerygo", stage.artifact.storage)
			info, err := os.Stat(name)
			if err != nil || !artifactTempPrivate(info, input.input.rootInfo, false) {
				t.Fatal("unsafe variant", err)
			}
			data, err := os.ReadFile(name)
			if err != nil {
				t.Fatal(err)
			}
			img, err := webp.Decode(bytes.NewReader(data))
			if err != nil || img.Bounds().Dx() != 3 || img.Bounds().Dy() != 2 {
				t.Fatal("invalid stored pixels", err)
			}
			replay, err := f.svc.stagePreparedStill(t.Context(), f.queue, f.lease, input)
			if err != nil {
				t.Fatal(err)
			}
			replay.Close()
			if current, err := os.Stat(name); err != nil || !os.SameFile(info, current) {
				t.Fatal("retry replaced output", err)
			}
			if _, err := f.db.Exec(`UPDATE jobs SET lease_expires_at=0 WHERE id=?`, f.lease.Job.ID); err != nil {
				t.Fatal(err)
			}
			if err := stage.check(t.Context()); err == nil {
				t.Fatal("expired lease accepted")
			}
		}
		if before != inputMutationCounts(t, f.db) {
			t.Fatal("staging mutated publication state")
		}
		if entries, err := os.ReadDir(f.svc.cacheRoot); err != nil || len(entries) != 0 {
			t.Fatal("cache fallback", err)
		}
	}
}
