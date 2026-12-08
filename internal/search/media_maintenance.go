package search

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"time"

	"gallerygo/internal/auth"
	"gallerygo/internal/jobs"
	"gallerygo/internal/store"
)

const (
	MediaMaintenanceKind    = "search_media_index"
	mediaMaintenanceKey     = "search:media"
	mediaMaintenancePayload = `{"version":1}`
)

// MediaMaintenance connects durable filename-index work to the existing job queue.
// It does not authorize search results or establish complete search readiness.
type MediaMaintenance struct {
	db    *sql.DB
	queue *jobs.Queue
	auth  *auth.Service
	now   func() time.Time
}

func NewMediaMaintenance(db *sql.DB, queue *jobs.Queue, authentication *auth.Service) *MediaMaintenance {
	return &MediaMaintenance{db: db, queue: queue, auth: authentication, now: time.Now}
}

type maintenanceReader interface {
	QueryRowContext(context.Context, string, ...any) *sql.Row
}

type maintenanceState struct {
	pending bool
	id      sql.NullString
	status  sql.NullString
}

func readMaintenanceState(ctx context.Context, db maintenanceReader) (maintenanceState, error) {
	var state maintenanceState
	var actualID, kind, resource, dedupe, payload sql.NullString
	err := db.QueryRowContext(ctx, `SELECT
	 b.scan_complete=0 OR EXISTS(SELECT 1 FROM search_media_dirty)
	 OR b.postings_version!=? OR i.postings_version!=?,
	 s.job_id,j.id,j.kind,j.resource_key,j.dedupe_token,j.payload_json,j.status
	 FROM search_media_maintenance s
	 JOIN search_media_backfill b ON b.id=1
	 JOIN search_media_index_metadata i ON i.id=1
	 LEFT JOIN jobs j ON j.id=s.job_id WHERE s.id=1`, LiteralPostingsVersion, LiteralPostingsVersion).
		Scan(&state.pending, &state.id, &actualID, &kind, &resource, &dedupe, &payload, &state.status)
	if err != nil {
		return maintenanceState{}, err
	}
	if !state.id.Valid {
		if actualID.Valid || state.status.Valid {
			return maintenanceState{}, jobs.ErrState
		}
		return state, nil
	}
	if !actualID.Valid || state.id.String != actualID.String || !kind.Valid || kind.String != MediaMaintenanceKind ||
		!resource.Valid || resource.String != mediaMaintenanceKey || !dedupe.Valid || dedupe.String != mediaMaintenanceKey ||
		!payload.Valid || payload.String != mediaMaintenancePayload || !state.status.Valid {
		return maintenanceState{}, jobs.ErrState
	}
	switch state.status.String {
	case "queued", "running", "succeeded", "failed", "cancelled", "dead":
		return state, nil
	default:
		return maintenanceState{}, jobs.ErrState
	}
}

func (state maintenanceState) automatic() bool {
	return state.pending && (!state.id.Valid || state.status.String == "succeeded")
}

func validMaintenanceJob(job jobs.Job) bool {
	return job.Kind == MediaMaintenanceKind && job.ResourceKey == mediaMaintenanceKey &&
		job.Dedupe == mediaMaintenanceKey && string(job.Payload) == mediaMaintenancePayload
}

func (m *MediaMaintenance) enqueueTx(ctx context.Context, tx *sql.Tx, actor string, state maintenanceState) (jobs.Job, bool, error) {
	job, created, err := m.queue.EnqueueTx(ctx, tx, jobs.Input{
		Kind: MediaMaintenanceKind, ResourceKey: mediaMaintenanceKey, Dedupe: mediaMaintenanceKey,
		Payload: []byte(mediaMaintenancePayload), ActorID: actor,
	})
	if err != nil {
		return jobs.Job{}, false, err
	}
	if !validMaintenanceJob(job) || (!created && (!state.id.Valid || state.id.String != job.ID)) {
		return jobs.Job{}, false, jobs.ErrState
	}
	if created {
		result, err := tx.ExecContext(ctx, `UPDATE search_media_maintenance SET job_id=? WHERE id=1`, job.ID)
		if err != nil {
			return jobs.Job{}, false, err
		}
		count, err := result.RowsAffected()
		if err != nil {
			return jobs.Job{}, false, err
		}
		if count != 1 {
			return jobs.Job{}, false, jobs.ErrState
		}
	}
	return job, created, nil
}

// Schedule performs an idle read before taking a writer. A terminal failure or
// cancellation remains paused until an administrator explicitly retries/resumes it.
func (m *MediaMaintenance) Schedule(ctx context.Context) (bool, error) {
	state, err := readMaintenanceState(ctx, m.db)
	if err != nil || !state.automatic() {
		return false, err
	}
	tx, err := m.db.BeginTx(ctx, nil)
	if err != nil {
		return false, err
	}
	defer tx.Rollback()
	state, err = readMaintenanceState(ctx, tx)
	if err != nil || !state.automatic() {
		return false, err
	}
	_, created, err := m.enqueueTx(ctx, tx, "", state)
	if err != nil {
		return false, err
	}
	if err := tx.Commit(); err != nil {
		return false, err
	}
	return created, nil
}

// RunSchedule is independent of automatic source scans. SQLite serializes the
// second check and enqueue across embedded and standalone worker processes.
func (m *MediaMaintenance) RunSchedule(ctx context.Context, interval time.Duration) error {
	if interval < 100*time.Millisecond || interval > 5*time.Second {
		return jobs.ErrInvalidJob
	}
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for ctx.Err() == nil {
		attempt, cancel := context.WithTimeout(ctx, 5*time.Second)
		_, err := m.Schedule(attempt)
		cancel()
		if ctx.Err() != nil {
			return nil
		}
		if err != nil && !store.IsBusy(err) && !errors.Is(err, context.DeadlineExceeded) {
			return err
		}
		select {
		case <-ctx.Done():
			return nil
		case <-ticker.C:
		}
	}
	return nil
}

// Resume explicitly creates a new bounded-attempt job after a terminal result,
// or coalesces the already active job. It is not a full index rebuild.
func (m *MediaMaintenance) Resume(ctx context.Context, current auth.Session, previousID string, version int64, key string) (jobs.Job, error) {
	tx, err := m.db.BeginTx(ctx, nil)
	if err != nil {
		return jobs.Job{}, err
	}
	defer tx.Rollback()
	actor, err := m.auth.RequireAdmin(ctx, tx, current)
	if err != nil {
		return jobs.Job{}, err
	}
	now := m.now().UTC().Truncate(time.Millisecond)
	metadata, _ := json.Marshal(struct {
		ID      string `json:"id"`
		Version int64  `json:"version"`
	}{previousID, version})
	command := store.Command{Actor: actor.User.ID, Key: key, Operation: "search.media.resume", Metadata: string(metadata)}
	var job jobs.Job
	if found, err := command.Replay(ctx, tx, now, &job); found || err != nil {
		return job, err
	}
	state, err := readMaintenanceState(ctx, tx)
	if err != nil {
		return jobs.Job{}, err
	}
	if !state.id.Valid || state.id.String != previousID {
		return jobs.Job{}, jobs.ErrState
	}
	var currentVersion int64
	if err := tx.QueryRowContext(ctx, `SELECT version FROM jobs WHERE id=?`, previousID).Scan(&currentVersion); err != nil {
		return jobs.Job{}, err
	}
	if currentVersion != version {
		return jobs.Job{}, auth.ErrConflict
	}
	if state.status.String == "succeeded" {
		return jobs.Job{}, jobs.ErrState
	}
	job, created, err := m.enqueueTx(ctx, tx, actor.User.ID, state)
	if err != nil {
		return jobs.Job{}, err
	}
	if _, err := m.auth.RequireAdmin(ctx, tx, current); err != nil {
		return jobs.Job{}, err
	}
	if err := store.Audit(ctx, tx, actor.User.ID, "search_media_maintenance_resumed", "job", job.ID, map[string]any{"created": created}, now); err != nil {
		return jobs.Job{}, err
	}
	if err := command.Save(ctx, tx, job, now); err != nil {
		return jobs.Job{}, err
	}
	return job, tx.Commit()
}
