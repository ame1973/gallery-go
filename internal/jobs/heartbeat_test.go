package jobs

import (
	"testing"
	"time"
)

func TestHeartbeatTxRefreshesAtomicallyWithoutRevivingExpiry(t *testing.T) {
	q, clock := fixture(t)
	job := enqueued(t, q, "long-publish", 0)
	lease := claimed(t, q)
	initial, err := q.Get(t.Context(), job.ID)
	if err != nil {
		t.Fatal(err)
	}
	*clock = clock.Add(10 * time.Second)
	tx, err := q.db.BeginTx(t.Context(), nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := q.HeartbeatTx(t.Context(), tx, lease); err != nil {
		t.Fatal(err)
	}
	tx.Rollback()
	rolledBack, err := q.Get(t.Context(), job.ID)
	if err != nil || rolledBack.leaseUntil != initial.leaseUntil || rolledBack.Version != initial.Version {
		t.Fatal("heartbeat survived caller rollback", rolledBack, err)
	}
	tx, err = q.db.BeginTx(t.Context(), nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := q.HeartbeatTx(t.Context(), tx, lease); err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	current, err := q.Get(t.Context(), job.ID)
	if err != nil || current.leaseUntil <= initial.leaseUntil || current.Version != initial.Version {
		t.Fatal("private heartbeat changed business version or failed to renew", current, err)
	}
	*clock = time.UnixMilli(current.leaseUntil)
	tx, err = q.db.BeginTx(t.Context(), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	requireError(t, q.HeartbeatTx(t.Context(), tx, lease), ErrLeaseLost)
}

func TestHeartbeatTxFencesClockDiscontinuities(t *testing.T) {
	q, clock := fixture(t)
	q.policy.Lease = 3 * time.Second
	job := enqueued(t, q, "clock-discontinuity", 0)
	lease := claimed(t, q)
	initial := *clock
	*clock = initial.Add(time.Second)
	if err := q.Heartbeat(t.Context(), lease); err != nil {
		t.Fatal(err)
	}
	renewed, err := q.Get(t.Context(), job.ID)
	if err != nil || renewed.leaseUntil <= lease.Job.leaseUntil {
		t.Fatal("heartbeat did not renew the original lease", renewed, err)
	}
	var heartbeat int64
	if err := q.db.QueryRow(`SELECT heartbeat_at FROM jobs WHERE id=?`, job.ID).Scan(&heartbeat); err != nil {
		t.Fatal(err)
	}
	*clock = initial.Add(-5 * time.Second)
	if err := q.Heartbeat(t.Context(), lease); err != nil {
		t.Fatal(err)
	}
	backward, err := q.Get(t.Context(), job.ID)
	if err != nil || backward.leaseUntil != renewed.leaseUntil {
		t.Fatal("backward clock shift shortened the lease", backward, err)
	}
	var backwardHeartbeat int64
	if err := q.db.QueryRow(`SELECT heartbeat_at FROM jobs WHERE id=?`, job.ID).Scan(&backwardHeartbeat); err != nil || backwardHeartbeat != heartbeat {
		t.Fatal("backward clock shift moved the heartbeat backwards", backwardHeartbeat, err)
	}
	*clock = time.UnixMilli(renewed.leaseUntil)
	tx, err := q.db.BeginTx(t.Context(), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	requireError(t, q.HeartbeatTx(t.Context(), tx, lease), ErrLeaseLost)
	_, err = q.ProgressTx(t.Context(), tx, lease, Counts{Total: 1, Done: 1, Succeeded: 1}, true)
	requireError(t, err, ErrLeaseLost)
	_, err = q.CompleteTx(t.Context(), tx, lease)
	requireError(t, err, ErrLeaseLost)
}
