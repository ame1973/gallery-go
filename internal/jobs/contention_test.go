package jobs

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"testing"
	"time"

	"gallerygo/internal/store"
)

func TestRunnerRetriesWriterContentionDuringTransactionBoundHeartbeats(t *testing.T) {
	for _, test := range []struct {
		name       string
		startDelay time.Duration
	}{{"immediate writer", 0}, {"delayed writer", 2 * time.Second}} {
		t.Run(test.name, func(t *testing.T) {
			testRunnerRetriesWriterContention(t, test.startDelay)
		})
	}
}

func testRunnerRetriesWriterContention(t *testing.T, startDelay time.Duration) {
	t.Helper()
	q := runtimeFixture(t)
	// This test targets writer contention, not wall-clock discontinuities. Advance
	// its wall epoch with real monotonic time so a host clock jump does not mask
	// the 3s lease renewal being exercised across the 6s publication.
	epoch := time.Now()
	q.now = func() time.Time { return epoch.Add(time.Since(epoch)) }
	q.policy.Concurrency = 1
	job := enqueued(t, q, "long-publication", 0)
	if _, err := q.db.Exec(`CREATE TABLE publication_fixture(id TEXT PRIMARY KEY)`); err != nil {
		t.Fatal(err)
	}
	committed := make(chan error, 1)
	busyResult := make(chan error, 1)
	handler := func(ctx context.Context, lease Lease) (result error) {
		defer func() { committed <- result }()
		tx, err := q.db.BeginTx(ctx, nil)
		if err != nil {
			return err
		}
		defer tx.Rollback()
		if err := q.HeartbeatTx(ctx, tx, lease); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, `INSERT INTO publication_fixture VALUES('atomic')`); err != nil {
			return err
		}
		// This real second writer must reach the production 5s busy timeout. The
		// publisher's own connection continues renewing its live 3s lease meanwhile.
		writerDone := make(chan error, 1)
		go func() {
			if startDelay > 0 {
				timer := time.NewTimer(startDelay)
				defer timer.Stop()
				select {
				case <-ctx.Done():
					writerDone <- context.Cause(ctx)
					return
				case <-timer.C:
				}
			}
			_, err := q.db.ExecContext(ctx, `UPDATE jobs SET version=version WHERE id=?`, lease.Job.ID)
			writerDone <- err
		}()
		deadline := time.NewTimer(6 * time.Second)
		defer deadline.Stop()
		heartbeat := time.NewTicker(250 * time.Millisecond)
		defer heartbeat.Stop()
		var heldLongEnough, writerFinished bool
		for {
			select {
			case <-ctx.Done():
				return context.Cause(ctx)
			case <-heartbeat.C:
				if err := q.HeartbeatTx(ctx, tx, lease); err != nil {
					return err
				}
			case err := <-writerDone:
				busyResult <- err
				writerFinished = true
				writerDone = nil
			case <-deadline.C:
				heldLongEnough = true
			}
			// Do not finish the handler and cancel its context before the contending
			// writer has actually produced the busy result being asserted below.
			if heldLongEnough && writerFinished {
				current, err := q.RequireLeaseTx(ctx, tx, lease)
				if err != nil {
					return err
				}
				if current.leaseUntil <= lease.Job.leaseUntil {
					return errors.New("publication did not renew its lease")
				}
				if _, err := q.ProgressTx(ctx, tx, lease, Counts{Total: 1, Done: 1, Succeeded: 1}, true); err != nil {
					return err
				}
				if _, err := q.CompleteTx(ctx, tx, lease); err != nil {
					return err
				}
				return tx.Commit()
			}
		}
	}
	cancel, done := startRunner(t, q, map[string]Handler{"scan": handler})
	defer stopRunner(t, cancel, done)
	select {
	case err := <-committed:
		if err != nil {
			t.Fatal("transient writer contention cancelled a live atomic publisher", err)
		}
	case <-time.After(20 * time.Second):
		t.Fatal("publication did not finish")
	}
	select {
	case err := <-busyResult:
		if err == nil || !store.IsBusy(fmt.Errorf("wrapped: %w", err)) {
			t.Fatal("real SQLite busy error not recognized", err)
		}
	case <-time.After(8 * time.Second):
		t.Fatal("contending writer did not stop")
	}
	current, err := q.Get(t.Context(), job.ID)
	if err != nil || current.Status != "succeeded" || current.Attempts != 1 || current.Succeeded != 1 {
		t.Fatal("publisher attempt was interrupted or replayed", current, err)
	}
	var count int
	if err := q.db.QueryRow(`SELECT COUNT(*) FROM publication_fixture`).Scan(&count); err != nil || count != 1 {
		t.Fatal("business publication missing", count, err)
	}
}

func TestCancellationRecoveryMayRevokeTheLeaseBeforeHeartbeatObservesTheFlag(t *testing.T) {
	q, clock := fixture(t)
	job := enqueued(t, q, "cancel-before-recovery", 0)
	lease := claimed(t, q)
	if _, err := q.Progress(t.Context(), lease, Counts{Total: 4, Done: 1, Succeeded: 1}, true); err != nil {
		t.Fatal(err)
	}
	if _, err := q.db.Exec(`UPDATE jobs SET cancel_requested=1 WHERE id=?`, job.ID); err != nil {
		t.Fatal(err)
	}
	*clock = clock.Add(q.policy.Lease + time.Millisecond)
	_, err := q.Claim(t.Context(), "cancel-recovery", []string{"scan"})
	requireError(t, err, ErrNoWork)
	requireError(t, q.Heartbeat(t.Context(), lease), ErrLeaseLost)
	current, err := q.Get(t.Context(), job.ID)
	if err != nil || current.Status != "cancelled" || current.Done != 4 || current.Succeeded != 1 || current.Cancelled != 3 {
		t.Fatal("recovery invented success or lost cancellation", current, err)
	}
}

func TestRunnerDoesNotRetryOtherDatabaseOrAuthorityFailuresAsBusy(t *testing.T) {
	q := runtimeFixture(t)
	_, sqlError := q.db.Exec(`NOT VALID SQL`)
	for _, err := range []error{nil, sqlError, sql.ErrNoRows, context.Canceled, ErrLeaseLost, ErrCancelled, errors.New("database is locked")} {
		if store.IsBusy(err) {
			t.Fatal("non-busy or untrusted text treated as retryable authority", err)
		}
	}
}
