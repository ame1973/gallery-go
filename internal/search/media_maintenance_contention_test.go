package search

import (
	"context"
	"errors"
	"testing"
	"time"

	"gallerygo/internal/store"
	"gallerygo/internal/testbudget"
)

func TestMediaMaintenanceAllowsConcurrentSQLiteWriter(t *testing.T) {
	testbudget.RequireLarge(t)
	db, queue, maintenance := maintenanceFixture(t)
	if _, err := db.Exec(`WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<4096)
 INSERT INTO media(id,album_id,kind,file_name,created_at,updated_at) SELECT printf('extra-%05d',x),'a','image',printf('photo-%05d.png',x),0,0 FROM n;
 CREATE TABLE maintenance_test_writer(id INTEGER PRIMARY KEY, n INTEGER NOT NULL);
 INSERT INTO maintenance_test_writer VALUES(1,0)`); err != nil {
		t.Fatal(err)
	}
	var sequence int
	var name, path string
	if err := db.QueryRow(`PRAGMA database_list`).Scan(&sequence, &name, &path); err != nil || name != "main" || path == "" {
		t.Fatal("temporary database identity", sequence, name, path, err)
	}
	second, err := store.Open(t.Context(), path)
	if err != nil {
		t.Fatal(err)
	}
	defer second.Close()
	requireScheduled(t, maintenance, true)
	lease := claimMaintenance(t, queue)
	type writerResult struct {
		count int
		wait  time.Duration
		err   error
	}
	ctx, cancel := context.WithCancel(t.Context())
	results := make(chan writerResult, 1)
	go func() {
		result := writerResult{}
		ticker := time.NewTicker(50 * time.Millisecond)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				results <- result
				return
			case <-ticker.C:
				attempt, stop := context.WithTimeout(ctx, 12*time.Second)
				start := time.Now()
				_, err := second.ExecContext(attempt, `UPDATE maintenance_test_writer SET n=n+1 WHERE id=1`)
				result.wait = max(result.wait, time.Since(start))
				stop()
				if err != nil {
					if ctx.Err() == nil || !errors.Is(err, context.Canceled) {
						result.err = err
					}
					results <- result
					return
				}
				result.count++
			}
		}
	}()
	finished := false
	defer func() {
		if !finished {
			cancel()
			<-results
		}
	}()
	if err := maintenance.Process(t.Context(), lease); err != nil {
		t.Fatal("maintenance failed", err)
	}
	cancel()
	result := <-results
	finished = true
	if result.err != nil || result.count == 0 {
		t.Fatal("competing SQLite writer failed or never ran", result.count, result.wait, result.err)
	}
	var dirty, documents int
	if err := db.QueryRow(`SELECT (SELECT COUNT(*) FROM search_media_dirty),(SELECT COUNT(*) FROM search_media_documents)`).Scan(&dirty, &documents); err != nil || dirty != 0 || documents != 4099 {
		t.Fatal("maintenance lost work under contention", dirty, documents, err)
	}
	t.Logf("concurrent writer: operations=%d max-wait=%s", result.count, result.wait)
}
