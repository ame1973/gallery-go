package media

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"io/fs"
	"strconv"
	"time"

	"gallerygo/internal/jobs"
	"gallerygo/internal/sandbox"
	"gallerygo/internal/store"
)

const StillJobKind = "variant_still"

var scanPresets = [...]string{"thumb_320", "display_1920"}

// EnqueueStillTx runs in the inventory publication transaction. A scan does
// not grant filesystem authority or imply that either preview is ready.
func EnqueueStillTx(ctx context.Context, tx *sql.Tx, q *jobs.Queue, sourceID string, epoch int64, mediaID, revision string, inspection Inspection) error {
	if inspection.Status != "ok" || inspection.Kind != "image" ||
		(inspection.MIME != "image/jpeg" && inspection.MIME != "image/png") ||
		inspection.Animated == nil || *inspection.Animated || inspection.FrameCount == nil || *inspection.FrameCount != 1 {
		return nil
	}
	for _, name := range scanPresets {
		preset, err := staticPreset(name)
		if err != nil {
			return err
		}
		var ready bool
		if err := tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM media_variants
 WHERE revision_id=? AND preset_key=? AND preset_version=? AND status='ready' AND storage_path GLOB '.gallerygo/variants/*')`, revision, name, preset.version).Scan(&ready); err != nil {
			return err
		}
		if ready {
			continue
		}
		key, err := stillInputWorkKey(mediaID, revision, name)
		if err != nil {
			return err
		}
		job, created, err := q.EnqueueTx(ctx, tx, jobs.Input{Kind: StillJobKind, ResourceKey: key, Dedupe: key, Payload: json.RawMessage(`{"version":1}`), Priority: -1})
		if err != nil {
			return err
		}
		if !created {
			continue
		}
		for _, resource := range []string{"media:" + mediaID, "source:" + sourceID, "still_epoch:" + strconv.FormatInt(epoch, 10)} {
			if err := q.BindResourceTx(ctx, tx, job, resource); err != nil {
				return err
			}
		}
	}
	return nil
}

// Resolve only the creation-bound media and source epoch. The work key must
// match the current revision and one of the two finite recipes; a rescan can
// invalidate a queued job but cannot redirect it to a new revision.
func (s *Service) processStill(ctx context.Context, q *jobs.Queue, lease jobs.Lease) error {
	var id, revision, source string
	var epoch int64
	err := s.db.QueryRowContext(ctx, `SELECT m.id,m.current_revision_id,src.id,src.config_version
 FROM job_resources b JOIN media m ON m.id=substr(b.resource_key,7)
 JOIN source_entries e ON e.id=m.source_entry_id JOIN sources src ON src.id=e.source_id
 JOIN job_resources origin ON origin.job_id=b.job_id AND origin.resource_key='source:'||src.id
 JOIN job_resources epoch ON epoch.job_id=b.job_id AND epoch.resource_key='still_epoch:'||src.config_version
 JOIN job_resources work ON work.job_id=b.job_id AND work.resource_key=?
 WHERE b.job_id=? AND b.resource_key GLOB 'media:*' AND m.current_revision_id IS NOT NULL
 AND (SELECT count(*) FROM job_resources WHERE job_id=b.job_id)=4`, lease.Job.ResourceKey, lease.Job.ID).Scan(&id, &revision, &source, &epoch)
	if err != nil {
		return err
	}
	for _, name := range scanPresets {
		key, err := stillInputWorkKey(id, revision, name)
		if err != nil || key != lease.Job.ResourceKey {
			continue
		}
		input, err := s.prepareStillInput(ctx, q, lease, id, revision, name, sandbox.StillInputBytes)
		if err != nil {
			return err
		}
		defer input.Close()
		if input.snapshot.sourceID != source || input.snapshot.sourceConfig != epoch {
			return errStillInput
		}
		return s.publishPreparedStill(ctx, q, lease, input)
	}
	return errStillInput
}

// StillHandler serializes codec work within this worker, independently of the
// general queue's scan concurrency. Never return private paths to job history.
func (s *Service) StillHandler(q *jobs.Queue) jobs.Handler {
	slot := make(chan struct{}, 1)
	return func(ctx context.Context, lease jobs.Lease) error {
		select {
		case slot <- struct{}{}:
			defer func() { <-slot }()
		case <-ctx.Done():
			return ctx.Err()
		}
		ctx, cancel := context.WithTimeout(ctx, 2*time.Minute)
		defer cancel()
		err := s.processStill(ctx, q, lease)
		switch {
		case err == nil, errors.Is(err, jobs.ErrCancelled), errors.Is(err, jobs.ErrLeaseLost), errors.Is(err, context.Canceled):
			return err
		case errors.Is(err, context.DeadlineExceeded):
			return &jobs.Failure{Code: "JOB_TIMEOUT"}
		case errors.Is(err, sql.ErrNoRows), errors.Is(err, errStillInput):
			return &jobs.Failure{Code: "SOURCE_CHANGED"}
		case errors.Is(err, ErrImageStorageLayout), errors.Is(err, fs.ErrPermission), errors.Is(err, fs.ErrNotExist):
			return &jobs.Failure{Code: "IO_ERROR"}
		case errors.Is(err, sandbox.ErrUnavailable), errors.Is(err, ErrImageStorageUnsupported):
			return &jobs.Failure{Code: "UNSUPPORTED_JOB"}
		case errors.Is(err, sandbox.ErrStillRender), errors.Is(err, sandbox.ErrInput):
			return &jobs.Failure{Code: "INVALID_MEDIA"}
		default:
			return &jobs.Failure{Code: "PROCESSING_FAILED", Retryable: store.IsBusy(err)}
		}
	}
}
