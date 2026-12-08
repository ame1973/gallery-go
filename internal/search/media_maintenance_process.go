package search

import (
	"context"
	"database/sql"
	"errors"
	"math"
	"time"

	"gallerygo/internal/jobs"
)

const (
	maintenanceBackfillBatch = 128
	maintenanceIndexBatch    = 16
	maintenanceInputBytes    = 64 << 10
	maintenanceBatchTimeout  = 10 * time.Second
	maintenanceWorkWindow    = 500 * time.Millisecond
	maintenanceWriterYield   = 125 * time.Millisecond
)

type maintenanceMarker struct {
	id      string
	eventID int64
}

// Process performs bounded DB-only batches. A successful job only means that
// this worker reached an empty marker set, not that search is ready for readers.
func (m *MediaMaintenance) Process(ctx context.Context, lease jobs.Lease) error {
	window := time.Now()
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		batchCtx, cancel := context.WithTimeout(ctx, maintenanceBatchTimeout)
		done, err := m.processBatch(batchCtx, lease)
		cancel()
		if err != nil {
			if errors.Is(err, ErrInvalidMediaIdentity) || errors.Is(err, ErrTextInvalid) ||
				errors.Is(err, ErrTextLimit) || errors.Is(err, ErrTextVersion) {
				return &jobs.Failure{Code: "PROCESSING_FAILED"}
			}
			return err
		}
		if done {
			return nil
		}
		if time.Since(window) >= maintenanceWorkWindow {
			// Give competing SQLite writers a window; this is not a fairness guarantee.
			timer := time.NewTimer(maintenanceWriterYield)
			select {
			case <-ctx.Done():
				timer.Stop()
				return ctx.Err()
			case <-timer.C:
			}
			window = time.Now()
		}
	}
}

func (m *MediaMaintenance) processBatch(ctx context.Context, lease jobs.Lease) (bool, error) {
	tx, err := m.db.BeginTx(ctx, nil)
	if err != nil {
		return false, err
	}
	defer tx.Rollback()
	done, err := m.processBatchTx(ctx, tx, lease)
	if err != nil {
		return false, err
	}
	return done, tx.Commit()
}

func (m *MediaMaintenance) processBatchTx(ctx context.Context, tx *sql.Tx, lease jobs.Lease) (bool, error) {
	job, err := m.queue.RequireLeaseTx(ctx, tx, lease)
	if err != nil {
		return false, err
	}
	state, err := readMaintenanceState(ctx, tx)
	if err != nil {
		return false, err
	}
	var bound bool
	if err := tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM job_resources WHERE job_id=? AND resource_key=?)`, job.ID, mediaMaintenanceKey).Scan(&bound); err != nil {
		return false, err
	}
	if !state.id.Valid || state.id.String != job.ID || !validMaintenanceJob(job) || !bound {
		return false, &jobs.Failure{Code: "UNSUPPORTED_JOB"}
	}
	if err := m.queue.HeartbeatTx(ctx, tx, lease); err != nil {
		return false, err
	}
	backfill, err := EnqueueMediaBackfillTx(ctx, tx, maintenanceBackfillBatch)
	if err != nil {
		return false, err
	}
	markers, err := selectMaintenanceMarkers(ctx, tx)
	if err != nil {
		return false, err
	}
	for index, marker := range markers {
		if err := ctx.Err(); err != nil {
			return false, err
		}
		if index > 0 && index%4 == 0 {
			if err := m.queue.HeartbeatTx(ctx, tx, lease); err != nil {
				return false, err
			}
		}
		applied, err := IndexDirtyMediaTx(ctx, tx, marker.id, marker.eventID)
		if err != nil {
			return false, err
		}
		if !applied {
			return false, jobs.ErrState
		}
	}
	work := int64(backfill.Visited + len(markers))
	if job.Total > math.MaxInt64-work {
		return false, jobs.ErrProgress
	}
	counts := job.Counts
	counts.Total += work
	counts.Done += work
	counts.Succeeded += work
	var remaining bool
	if err := tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM search_media_dirty)`).Scan(&remaining); err != nil {
		return false, err
	}
	done := backfill.ScanComplete && !remaining
	if _, err := m.queue.ProgressTx(ctx, tx, lease, counts, done); err != nil {
		return false, err
	}
	if done {
		if _, err := m.queue.CompleteTx(ctx, tx, lease); err != nil {
			return false, err
		}
	} else if err := m.queue.HeartbeatTx(ctx, tx, lease); err != nil {
		return false, err
	}
	return done, nil
}

// Keep selection bounded even for malformed stored values. The complete filename
// is re-read and validated by IndexDirtyMediaTx inside the same writer transaction.
func selectMaintenanceMarkers(ctx context.Context, tx *sql.Tx) ([]maintenanceMarker, error) {
	rows, err := tx.QueryContext(ctx, `SELECT d.event_id,
	 CASE WHEN typeof(d.media_id)='text' AND length(CAST(d.media_id AS BLOB))<=? THEN d.media_id END,
	 CASE WHEN typeof(m.file_name)='text' AND length(CAST(m.file_name AS BLOB))<=? THEN length(CAST(m.file_name AS BLOB)) END
	 FROM search_media_dirty d LEFT JOIN media m ON m.id=d.media_id
	 ORDER BY d.event_id LIMIT ?`, maxMediaIDBytes, MaxInputBytes, maintenanceIndexBatch)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	markers := make([]maintenanceMarker, 0, maintenanceIndexBatch)
	used := 0
	for rows.Next() {
		var event int64
		var id sql.NullString
		var size sql.NullInt64
		if err := rows.Scan(&event, &id, &size); err != nil {
			return nil, err
		}
		if event < 1 || !id.Valid || !validMediaBackfillID(id.String) {
			return nil, ErrInvalidMediaIdentity
		}
		if !size.Valid || size.Int64 < 0 || size.Int64 > MaxInputBytes {
			return nil, ErrTextLimit
		}
		cost := len(id.String) + int(size.Int64)
		if len(markers) > 0 && cost > maintenanceInputBytes-used {
			break
		}
		used += cost
		markers = append(markers, maintenanceMarker{id: id.String, eventID: event})
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return markers, nil
}
