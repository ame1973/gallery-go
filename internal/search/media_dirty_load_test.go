//go:build search_dirty_load

package search

import (
	"database/sql"
	"fmt"
	"io/fs"
	"path/filepath"
	"testing"
	"testing/fstest"
	"time"

	"gallerygo/internal/store"
	"gallerygo/internal/testbudget"
	"gallerygo/migrations"
)

// This measures SQLite marker writes only; it is not a scanner or search benchmark.
func TestMediaDirty100KWriteProbe(t *testing.T) {
	testbudget.RequireLarge(t)
	previous := fstest.MapFS{}
	names, err := fs.Glob(migrations.Files, "*.sql")
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range names {
		if name >= "0034_" {
			continue
		}
		data, err := fs.ReadFile(migrations.Files, name)
		if err != nil {
			t.Fatal(err)
		}
		previous[name] = &fstest.MapFile{Data: data}
	}
	for _, marked := range []bool{false, true} {
		t.Run(fmt.Sprintf("markers=%t", marked), func(t *testing.T) {
			db, err := store.Open(t.Context(), filepath.Join(t.TempDir(), "dirty-load.db"))
			if err != nil {
				t.Fatal(err)
			}
			defer db.Close()
			var migrationFiles fs.FS = previous
			if marked {
				migrationFiles = migrations.Files
			}
			if err := store.Migrate(t.Context(), db, migrationFiles); err != nil {
				t.Fatal(err)
			}
			if _, err := db.ExecContext(t.Context(), `INSERT INTO libraries(id,name,created_at) VALUES('l','Library',0);
 INSERT INTO albums(id,library_id,source_name,created_at,updated_at) VALUES('a','l','Album',0,0)`); err != nil {
				t.Fatal(err)
			}
			run := func(query string) time.Duration {
				t.Helper()
				start := time.Now()
				if _, err := db.ExecContext(t.Context(), query); err != nil {
					t.Fatal("100k write", err)
				}
				return time.Since(start)
			}
			insert := run(`WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<100000)
 INSERT INTO media(id,album_id,kind,file_name,created_at,updated_at) SELECT printf('m-%06d',x),'a','image',printf('photo-%06d.png',x),0,0 FROM n`)
			if marked {
				checkDirtyLoad(t, db, 1, 100000)
			}
			noop := run(`UPDATE media SET file_name=file_name,version=version`)
			if marked {
				checkDirtyLoad(t, db, 1, 100000)
			}
			version := run(`UPDATE media SET version=version+1`)
			if marked {
				checkDirtyLoad(t, db, 100001, 200000)
			}
			rename := run(`UPDATE media SET file_name=file_name||'-'`)
			if marked {
				checkDirtyLoad(t, db, 200001, 300000)
			}
			var count int
			if err := db.QueryRowContext(t.Context(), `SELECT COUNT(*) FROM media`).Scan(&count); err != nil || count != 100000 {
				t.Fatal("100k media count", count, err)
			}
			t.Logf("100k SQLite writes markers=%t: insert=%s noop=%s version=%s same-version-rename=%s", marked, insert, noop, version, rename)
		})
	}
}

func checkDirtyLoad(t *testing.T, db *sql.DB, wantMin, wantMax int64) {
	t.Helper()
	var count, distinct, missing int
	var minimum, maximum int64
	if err := db.QueryRowContext(t.Context(), `SELECT COUNT(*),COUNT(DISTINCT event_id),MIN(event_id),MAX(event_id),
 (SELECT COUNT(*) FROM media m LEFT JOIN search_media_dirty d ON d.media_id=m.id WHERE d.event_id IS NULL)
 FROM search_media_dirty`).Scan(&count, &distinct, &minimum, &maximum, &missing); err != nil || count != 100000 || distinct != 100000 || minimum != wantMin || maximum != wantMax || missing != 0 {
		t.Fatal("100k marker invariant", count, distinct, minimum, maximum, missing, err)
	}
}
