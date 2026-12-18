//go:build linux && (amd64 || arm64)

package media

import (
	"bytes"
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"syscall"
	"testing"
)

type missingSourceStat struct{ fs.FileInfo }

func (missingSourceStat) Sys() any { return nil }

func TestSingleLinkSourceRequiresLinuxEvidence(t *testing.T) {
	f := fixture(t)
	info, err := os.Stat(f.original)
	if err != nil || !singleLinkSource(info) {
		t.Fatal("single-linked file was rejected", err)
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		t.Fatal("fixture lacks Linux stat information")
	}
	for _, change := range []func(*syscall.Stat_t){
		func(value *syscall.Stat_t) { value.Nlink = 0 },
		func(value *syscall.Stat_t) { value.Nlink = 2 },
	} {
		fake := artifactStatFileInfo{FileInfo: info, stat: *stat}
		change(&fake.stat)
		if singleLinkSource(fake) {
			t.Fatal("ambiguous link count accepted", fake.stat.Nlink)
		}
	}
	if singleLinkSource(nil) || singleLinkSource(missingSourceStat{info}) {
		t.Fatal("missing source stat information was accepted")
	}
}

func TestOriginalRejectsAmbiguousHardLinkedSource(t *testing.T) {
	for _, name := range []string{"reserved", "ordinary"} {
		t.Run(name, func(t *testing.T) {
			f := fixture(t)
			link := filepath.Join(f.source, "images", "second-name.png")
			if name == "reserved" {
				link = filepath.Join(f.source, ".gallerygo", "variants", "private.png")
				if err := os.MkdirAll(filepath.Dir(link), 0o700); err != nil {
					t.Fatal(err)
				}
			}
			if err := os.Link(f.original, link); err != nil {
				t.Fatal(err)
			}
			before, err := os.Stat(f.original)
			if err != nil {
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
					t.Fatal("hard-linked source was accepted", err)
				}
			}
			after, err := os.Stat(f.original)
			if err != nil || !os.SameFile(before, after) || before.Mode() != after.Mode() || !before.ModTime().Equal(after.ModTime()) {
				t.Fatal("rejected read changed the original", err)
			}
			for _, path := range []string{f.original, link} {
				data, err := os.ReadFile(path)
				if err != nil || !bytes.Equal(data, f.data) {
					t.Fatal("rejected read changed source bytes", err)
				}
			}
		})
	}
}

func TestOriginalAbortsWhenHardLinkAppearsDuringStreaming(t *testing.T) {
	f := fixture(t)
	content, err := f.svc.OpenOriginal(t.Context(), f.reader, f.mediaID)
	if err != nil {
		t.Fatal(err)
	}
	defer content.Close()
	first := make([]byte, 1)
	if _, err := io.ReadFull(content, first); err != nil || first[0] != f.data[0] {
		t.Fatal("single-linked source did not open normally", err)
	}
	link := filepath.Join(f.source, "images", "late-alias.png")
	if err := os.Link(f.original, link); err != nil {
		t.Fatal(err)
	}
	if n, err := content.Read(make([]byte, len(f.data))); n != 0 || !errors.Is(err, ErrContentChanged) || !errors.Is(content.Err(), ErrContentChanged) {
		t.Fatal("stream continued after a new link appeared", n, err)
	}
	if _, err := content.Seek(0, io.SeekStart); !errors.Is(err, ErrContentChanged) {
		t.Fatal("ambiguous stream remained seekable", err)
	}
	data, err := os.ReadFile(f.original)
	if err != nil || !bytes.Equal(data, f.data) {
		t.Fatal("stream check changed the original", err)
	}
}

func TestPreparedStillInputRejectsHardLinkedSource(t *testing.T) {
	for _, late := range []bool{false, true} {
		t.Run(map[bool]string{false: "before-prepare", true: "after-prepare"}[late], func(t *testing.T) {
			f := newStillInputFixture(t)
			before := inputMutationCounts(t, f.db)
			var prepared *preparedStillInput
			var err error
			if late {
				prepared, err = f.prepare(t)
				if err != nil {
					t.Fatal(err)
				}
				defer prepared.Close()
			}
			link := filepath.Join(f.root, "alias.png")
			if err := os.Link(f.file, link); err != nil {
				t.Fatal(err)
			}
			if late {
				err = prepared.recheck(t.Context(), f.svc, f.queue, f.lease)
			} else {
				prepared, err = f.prepare(t)
				if prepared != nil {
					prepared.Close()
				}
			}
			if err == nil {
				t.Fatal("hard-linked input was accepted")
			}
			if inputMutationCounts(t, f.db) != before {
				t.Fatal("rejected input changed database state")
			}
			for _, path := range []string{f.file, link} {
				data, err := os.ReadFile(path)
				if err != nil || !bytes.Equal(data, f.data) {
					t.Fatal("input rejection changed bytes", err)
				}
			}
		})
	}
}
