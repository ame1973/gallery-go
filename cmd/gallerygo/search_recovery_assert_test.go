package main

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"path/filepath"
	"testing"

	"gallerygo/internal/search"
	"gallerygo/internal/store"
	"gallerygo/migrations"
)

// A recovered media row must retain its exact pending marker or have the current
// filename projection and FTS terms. Read both outcomes in one frozen writer snapshot.
func assertRecoveredSearchState(t *testing.T, db *sql.DB, expected int, originalID string, originalMarker int64) {
	t.Helper()
	if err := recoveredSearchState(t.Context(), db, expected, originalID, originalMarker); err != nil {
		t.Fatal(err)
	}
}

func recoveredSearchState(ctx context.Context, db *sql.DB, expected int, originalID string, originalMarker int64) error {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	rows, err := tx.QueryContext(ctx, `SELECT m.id,m.file_name,m.version,p.event_id,d.doc_id,d.media_version,d.normalized,d.postings
 FROM media m LEFT JOIN search_media_dirty p ON p.media_id=m.id
 LEFT JOIN search_media_documents d ON d.media_id=m.id ORDER BY m.id`)
	if err != nil {
		return err
	}
	type projection struct {
		id, name             string
		version              int64
		marker, doc, docVer  sql.NullInt64
		normalized, postings sql.NullString
	}
	items := make([]projection, 0, expected)
	for rows.Next() {
		var item projection
		if err := rows.Scan(&item.id, &item.name, &item.version, &item.marker, &item.doc, &item.docVer, &item.normalized, &item.postings); err != nil {
			rows.Close()
			return err
		}
		items = append(items, item)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	if err := rows.Close(); err != nil {
		return err
	}
	if len(items) != expected {
		return fmt.Errorf("unexpected recovered media count: %d != %d", len(items), expected)
	}
	pending := 0
	for _, item := range items {
		if item.marker.Valid {
			pending++
			if item.marker.Int64 < 1 || item.id == originalID && item.marker.Int64 != originalMarker {
				return errors.New("a pending marker was replaced or invalid")
			}
			continue
		}
		expectedDocument, err := search.EncodeLiteralDocument(item.name)
		if err != nil || !item.doc.Valid || !item.docVer.Valid || !item.normalized.Valid || !item.postings.Valid || item.docVer.Int64 != item.version || item.normalized.String != expectedDocument.Normalized || item.postings.String != expectedDocument.Postings {
			return errors.New("marker was consumed without its current projection")
		}
		query, err := search.CompileLiteralCandidates(item.name)
		if err != nil {
			return err
		}
		var hit bool
		if err := tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM search_media_fts WHERE search_media_fts MATCH ? AND rowid=?)`, query.MatchExpression(), item.doc.Int64).Scan(&hit); err != nil {
			return err
		} else if !hit {
			return errors.New("indexed projection is absent from FTS")
		}
	}
	var markers int
	if err := tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM search_media_dirty`).Scan(&markers); err != nil {
		return err
	} else if markers != pending {
		return errors.New("recovered marker count disagrees with media snapshot")
	}
	return nil
}

func TestRecoveredSearchStateRejectsMissingOrStaleProjection(t *testing.T) {
	for _, tc := range []struct {
		name     string
		indexed  bool
		mutation string
		wantErr  bool
	}{
		{"pending", false, "", false},
		{"indexed", true, "", false},
		{"lost-marker", false, `DELETE FROM search_media_dirty WHERE media_id='m1'`, true},
		{"replaced-marker", false, `UPDATE media SET file_name='changed.png' WHERE id='m1'`, true},
		{"bad-normalized", true, `UPDATE search_media_documents SET normalized='wrong' WHERE media_id='m1'`, true},
		{"bad-postings", true, `UPDATE search_media_documents SET postings='u61' WHERE media_id='m1'`, true},
		{"missing-fts", true, `INSERT INTO search_media_fts(search_media_fts,rowid,postings) SELECT 'delete',doc_id,postings FROM search_media_documents WHERE media_id='m1'`, true},
		{"stale-version", true, `UPDATE media SET version=version+1 WHERE id='m1'; DELETE FROM search_media_dirty WHERE media_id='m1'`, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			db, err := store.Open(t.Context(), filepath.Join(t.TempDir(), "recovery-check.db"))
			if err != nil {
				t.Fatal(err)
			}
			defer db.Close()
			if err := store.Migrate(t.Context(), db, migrations.Files); err != nil {
				t.Fatal(err)
			}
			if _, err := db.Exec(`INSERT INTO libraries(id,name,created_at) VALUES('l','Library',0);
 INSERT INTO albums(id,library_id,source_name,created_at,updated_at) VALUES('a','l','Album',0,0);
 INSERT INTO media(id,album_id,kind,file_name,created_at,updated_at) VALUES('m1','a','image','one 台.png',0,0),('m2','a','image','two.png',0,0)`); err != nil {
				t.Fatal(err)
			}
			var marker int64
			if err := db.QueryRow(`SELECT event_id FROM search_media_dirty WHERE media_id='m1'`).Scan(&marker); err != nil {
				t.Fatal(err)
			}
			if tc.indexed {
				tx, err := db.BeginTx(t.Context(), nil)
				if err != nil {
					t.Fatal(err)
				}
				applied, err := search.IndexDirtyMediaTx(t.Context(), tx, "m1", marker)
				if err != nil || !applied {
					tx.Rollback()
					t.Fatal("fixture index", applied, err)
				}
				if err := tx.Commit(); err != nil {
					t.Fatal(err)
				}
			}
			if tc.mutation != "" {
				if _, err := db.Exec(tc.mutation); err != nil {
					t.Fatal(err)
				}
			}
			err = recoveredSearchState(t.Context(), db, 2, "m1", marker)
			if (err != nil) != tc.wantErr {
				t.Fatal("wrong recovery-check result", tc.name, err)
			}
		})
	}
}
