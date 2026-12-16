//go:build search_dirty_load

package search

import (
	"context"
	"database/sql"
	"path/filepath"
	"reflect"
	"testing"
	"time"

	"gallerygo/internal/store"
	"gallerygo/internal/testbudget"
	"gallerygo/migrations"
)

// The comparison column and postings are synthetic; no search result is tested.
func TestMediaDirty100KSparseMaintenanceProbe(t *testing.T) {
	testbudget.RequireLarge(t)
	db, err := store.Open(t.Context(), filepath.Join(t.TempDir(), "dirty-sparse.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if err := store.Migrate(t.Context(), db, migrations.Files); err != nil {
		t.Fatal(err)
	}
	if _, err := db.ExecContext(t.Context(), `ALTER TABLE search_media_documents ADD COLUMN probe_source_name TEXT;
 INSERT INTO libraries(id,name,created_at) VALUES('l','Library',0);
 INSERT INTO albums(id,library_id,source_name,created_at,updated_at) VALUES('a','l','Album',0,0);
 WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<100000)
 INSERT INTO media(id,album_id,kind,file_name,created_at,updated_at) SELECT printf('m-%06d',x),'a','image',printf('photo-%06d.png',x),0,0 FROM n;
 INSERT INTO search_media_documents(media_id,media_version,normalized,postings,probe_source_name)
 SELECT id,version,file_name,'u61',file_name FROM media;
 DELETE FROM search_media_dirty`); err != nil {
		t.Fatal("sparse probe setup", err)
	}
	markerQuery := `SELECT media_id FROM search_media_dirty ORDER BY event_id LIMIT 128`
	comparisonQuery := `SELECT m.id FROM media m LEFT JOIN search_media_documents d ON d.media_id=m.id
 WHERE d.doc_id IS NULL OR d.media_version!=m.version OR d.probe_source_name IS NOT m.file_name ORDER BY m.id LIMIT 128`
	cleanMarker := sparseProbe(t, db, markerQuery)
	cleanScan := sparseProbe(t, db, comparisonQuery)
	if _, err := db.ExecContext(t.Context(), `UPDATE media SET file_name='changed.png' WHERE id='m-100000'`); err != nil {
		t.Fatal(err)
	}
	dirtyMarker := sparseProbe(t, db, markerQuery, "m-100000")
	dirtyScan := sparseProbe(t, db, comparisonQuery, "m-100000")
	t.Logf("100k sparse maintenance selection: clean-marker=%s clean-scan=%s dirty-marker=%s dirty-scan=%s", cleanMarker, cleanScan, dirtyMarker, dirtyScan)
}

func sparseProbe(t *testing.T, db *sql.DB, query string, want ...string) time.Duration {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	start := time.Now()
	rows, err := db.QueryContext(ctx, query)
	if err != nil {
		t.Fatal("sparse selection", err)
	}
	defer rows.Close()
	got := []string{}
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			t.Fatal(err)
		}
		got = append(got, id)
	}
	if err := rows.Err(); err != nil {
		t.Fatal("sparse selection did not complete within 10 seconds", err)
	}
	elapsed := time.Since(start)
	if !reflect.DeepEqual(got, append([]string{}, want...)) {
		t.Fatal("sparse selection missed or invented media", got, want)
	}
	return elapsed
}
