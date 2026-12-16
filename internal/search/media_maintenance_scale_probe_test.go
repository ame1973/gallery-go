//go:build search_maintenance_load

package search

import (
	"context"
	"errors"
	"path/filepath"
	"testing"
	"time"

	"gallerygo/internal/jobs"
	"gallerygo/internal/store"
	"gallerygo/internal/testbudget"
	"gallerygo/migrations"
)

// This measures a real maintenance worker against synthetic SQLite data, not an
// authorized search query, scanner throughput, network or product P95 acceptance.
func TestMediaMaintenance100KProbe(t *testing.T) {
	testbudget.RequireLarge(t)
	path := filepath.Join(t.TempDir(), "maintenance-load.db")
	db, err := store.Open(t.Context(), path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if err := store.Migrate(t.Context(), db, migrations.Files); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`INSERT INTO libraries(id,name,created_at) VALUES('l','Library',0);
 INSERT INTO albums(id,library_id,source_name,created_at,updated_at) VALUES('a','l','Album',0,0);
 WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<100000)
 INSERT INTO media(id,album_id,kind,file_name,created_at,updated_at) SELECT printf('m-%06d',x),'a','image',printf('photo-%06d.png',x),0,0 FROM n;
 DELETE FROM search_media_dirty;
 CREATE TABLE maintenance_contention_probe(id INTEGER PRIMARY KEY, n INTEGER NOT NULL);
 INSERT INTO maintenance_contention_probe VALUES(1,0)`); err != nil {
		t.Fatal("100k fixture setup", err)
	}
	queue, err := jobs.New(db, jobs.DefaultPolicy())
	if err != nil {
		t.Fatal(err)
	}
	maintenance := NewMediaMaintenance(db, queue, nil)
	requireScheduled(t, maintenance, true)
	lease := claimMaintenance(t, queue)
	second, err := store.Open(t.Context(), path)
	if err != nil {
		t.Fatal(err)
	}
	defer second.Close()
	type writerResult struct {
		count       int
		maximum     time.Duration
		failureTime time.Duration
		err         error
	}
	probeStarted := time.Now()
	writerCtx, stopWriter := context.WithCancel(t.Context())
	writerDone := make(chan writerResult, 1)
	go func() {
		result := writerResult{}
		ticker := time.NewTicker(50 * time.Millisecond)
		defer ticker.Stop()
		for {
			select {
			case <-writerCtx.Done():
				writerDone <- result
				return
			case <-ticker.C:
				ctx, cancel := context.WithTimeout(writerCtx, 10*time.Second)
				started := time.Now()
				_, err := second.ExecContext(ctx, `UPDATE maintenance_contention_probe SET n=n+1 WHERE id=1`)
				elapsed := time.Since(started)
				cancel()
				result.maximum = max(result.maximum, elapsed)
				if err != nil {
					if writerCtx.Err() != nil && errors.Is(err, context.Canceled) {
						writerDone <- result
						return
					}
					result.failureTime = time.Since(probeStarted)
					result.err = err
					writerDone <- result
					return
				}
				result.count++
			}
		}
	}()
	writerStopped := false
	defer func() {
		if !writerStopped {
			stopWriter()
			<-writerDone
		}
	}()
	started := time.Now()
	firstCtx, cancel := context.WithTimeout(t.Context(), maintenanceBatchTimeout)
	done, err := maintenance.processBatch(firstCtx, lease)
	cancel()
	if err != nil || done {
		t.Fatal("first 100k maintenance batch", done, err)
	}
	if _, err := db.Exec(`INSERT INTO media(id,album_id,kind,file_name,created_at,updated_at) VALUES('!late','a','image','late 東京.png',0,0);
 UPDATE media SET id='!moved',file_name='moved 新.png' WHERE id='m-100000'`); err != nil {
		t.Fatal("100k insert and move behind cursor", err)
	}
	if err := maintenance.Process(t.Context(), lease); err != nil {
		t.Fatal("100k maintenance worker", err)
	}
	elapsed := time.Since(started)
	stopWriter()
	writer := <-writerDone
	writerStopped = true
	if writer.err != nil || writer.count == 0 {
		t.Fatalf("concurrent writer: err=%v count=%d failure-time=%s max-wait=%s maintenance-elapsed=%s", writer.err, writer.count, writer.failureTime, writer.maximum, elapsed)
	}
	job, err := queue.Get(t.Context(), lease.Job.ID)
	if err != nil || job.Status != "succeeded" || job.Done != 200000 || job.Succeeded != 200000 || job.Total != 200000 {
		t.Fatal("100k job progress", job, err)
	}
	var media, dirty, documents, stale int
	if err := db.QueryRow(`SELECT (SELECT COUNT(*) FROM media),(SELECT COUNT(*) FROM search_media_dirty),(SELECT COUNT(*) FROM search_media_documents),(SELECT COUNT(*) FROM media m LEFT JOIN search_media_documents d ON d.media_id=m.id WHERE d.media_id IS NULL OR d.media_version!=m.version)`).Scan(&media, &dirty, &documents, &stale); err != nil || media != 100001 || dirty != 0 || documents != 100001 || stale != 0 {
		t.Fatal("100k maintenance lost or duplicated data", media, dirty, documents, stale, err)
	}
	expectMediaIndexHits(t, db, "東京", "!late")
	expectMediaIndexHits(t, db, "新", "!moved")
	var jobEvents int
	if err := db.QueryRow(`SELECT COUNT(*) FROM change_log WHERE kind='job' AND resource_id=?`, lease.Job.ID).Scan(&jobEvents); err != nil || jobEvents < 4 {
		t.Fatal("maintenance job events", jobEvents, err)
	}
	t.Logf("100k filename maintenance: elapsed=%s progress-events=%d writer-ops=%d max-writer-wait=%s; fixture setup excluded", elapsed, jobEvents-3, writer.count, writer.maximum)
}
