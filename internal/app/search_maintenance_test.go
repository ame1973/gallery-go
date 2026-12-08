package app

import (
	"context"
	"database/sql"
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"

	"gallerygo/internal/store"
	"gallerygo/migrations"
)

func TestMediaMaintenanceRunsInEmbeddedAndStandaloneWorkers(t *testing.T) {
	for _, role := range []string{"embedded", "standalone"} {
		for _, scheduled := range []bool{false, true} {
			t.Run(fmt.Sprintf("%s/source-scheduler=%t", role, scheduled), func(t *testing.T) {
				c, err := LoadConfig(writeConfig(t, "sources: []\n"))
				if err != nil {
					t.Fatal(err)
				}
				c.Scheduler.Enabled = scheduled
				c.Listen = "127.0.0.1:0"
				if err := os.MkdirAll(c.WebRoot, 0o700); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(filepath.Join(c.WebRoot, "index.html"), []byte("<!doctype html>"), 0o400); err != nil {
					t.Fatal(err)
				}
				db, err := store.Open(t.Context(), c.Database)
				if err != nil {
					t.Fatal(err)
				}
				defer db.Close()
				if err := store.Migrate(t.Context(), db, migrations.Files); err != nil {
					t.Fatal(err)
				}
				if _, err := db.Exec(`INSERT INTO libraries(id,name,created_at) VALUES('l','Library',0);
 INSERT INTO albums(id,library_id,source_name,created_at,updated_at) VALUES('a','l','Album',0,0);
 INSERT INTO media(id,album_id,kind,file_name,created_at,updated_at) VALUES('m','a','image','Blue 台.png',0,0)`); err != nil {
					t.Fatal(err)
				}
				ctx, cancel := context.WithCancel(t.Context())
				done := make(chan error, 1)
				go func() {
					defer close(done)
					if role == "embedded" {
						done <- Serve(ctx, c, "test")
					} else {
						done <- Worker(ctx, c)
					}
				}()
				defer func() {
					cancel()
					select {
					case err := <-done:
						if err != nil {
							t.Error("worker shutdown", err)
						}
					case <-time.After(10 * time.Second):
						t.Error("worker did not stop")
					}
				}()
				first := waitMediaProjection(t, db, done, "blue 台.png", "")
				if _, err := db.Exec(`UPDATE media SET file_name='Green 新.png',version=version+1 WHERE id='m'`); err != nil {
					t.Fatal(err)
				}
				second := waitMediaProjection(t, db, done, "green 新.png", first)
				if first == second {
					t.Fatal("new marker did not get a fresh job")
				}
			})
		}
	}
}

func waitMediaProjection(t *testing.T, db *sql.DB, done <-chan error, want, previous string) string {
	t.Helper()
	ticker := time.NewTicker(25 * time.Millisecond)
	defer ticker.Stop()
	timeout := time.NewTimer(20 * time.Second)
	defer timeout.Stop()
	for {
		var id, status, normalized sql.NullString
		var dirty int
		err := db.QueryRow(`SELECT s.job_id,j.status,d.normalized,(SELECT COUNT(*) FROM search_media_dirty) FROM search_media_maintenance s LEFT JOIN jobs j ON j.id=s.job_id LEFT JOIN search_media_documents d ON d.media_id='m' WHERE s.id=1`).Scan(&id, &status, &normalized, &dirty)
		if err != nil {
			t.Fatal(err)
		}
		if id.Valid && id.String != previous && status.Valid && status.String == "succeeded" && normalized.Valid && normalized.String == want && dirty == 0 {
			return id.String
		}
		select {
		case err := <-done:
			t.Fatalf("runtime stopped before maintenance: %v", err)
		case <-timeout.C:
			t.Fatalf("maintenance did not finish: id=%v status=%v normalized=%v dirty=%d", id, status, normalized, dirty)
		case <-ticker.C:
		}
	}
}

func TestHTTPOnlyServerDoesNotScheduleMediaMaintenance(t *testing.T) {
	c, err := LoadConfig(writeConfig(t, "worker: {embedded: false, required: false}\nsources: []\n"))
	if err != nil {
		t.Fatal(err)
	}
	c.Listen = "127.0.0.1:0"
	if err := os.MkdirAll(c.WebRoot, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(c.WebRoot, "index.html"), []byte("<!doctype html>"), 0o400); err != nil {
		t.Fatal(err)
	}
	db, err := store.Open(t.Context(), c.Database)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if err := store.Migrate(t.Context(), db, migrations.Files); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan error, 1)
	go func() { done <- Serve(ctx, c, "test") }()
	select {
	case err := <-done:
		cancel()
		t.Fatal("HTTP-only server stopped", err)
	case <-time.After(2 * c.Worker.Policy.Poll):
	}
	var jobs, complete int
	if err := db.QueryRow(`SELECT (SELECT COUNT(*) FROM jobs),(SELECT scan_complete FROM search_media_backfill WHERE id=1)`).Scan(&jobs, &complete); err != nil || jobs != 0 || complete != 0 {
		cancel()
		t.Fatal("HTTP-only mode performed maintenance", jobs, complete, err)
	}
	cancel()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("HTTP-only server did not stop")
	}
}
