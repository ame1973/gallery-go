//go:build linux && (amd64 || arm64)

package media

import (
	"os"
	"path/filepath"
	"testing"
)

func TestPreparedStillInputRejectsPreviouslyIndexedReservedPaths(t *testing.T) {
	for _, scenario := range []struct {
		name  string
		query string
	}{
		{"entry", `UPDATE source_entries SET relative_path='.gallerygo/variants/private.png' WHERE id='input-entry'`},
		{"album", `UPDATE albums SET relative_path='.gallerygo/variants' WHERE id='input-album'`},
	} {
		t.Run(scenario.name, func(t *testing.T) {
			f := newStillInputFixture(t)
			artifact := filepath.Join(f.root, ".gallerygo", "variants", "private.png")
			if err := os.MkdirAll(filepath.Dir(artifact), 0o700); err != nil {
				t.Fatal(err)
			}
			// The same inode and matching digest/stat prove that path exclusion, not
			// a missing file or revision mismatch, rejects the old indexed input.
			if err := os.Link(f.file, artifact); err != nil {
				t.Fatal(err)
			}
			if _, err := f.db.Exec(scenario.query); err != nil {
				t.Fatal(err)
			}
			before := inputMutationCounts(t, f.db)
			prepared, err := f.prepare(t)
			if prepared != nil {
				prepared.Close()
			}
			if err == nil {
				t.Fatal("reserved source was prepared as an original")
			}
			if inputMutationCounts(t, f.db) != before {
				t.Fatal("rejected preparation mutated published state")
			}
		})
	}
}
