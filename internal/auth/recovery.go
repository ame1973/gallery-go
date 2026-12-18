package auth

import (
	"context"
	"database/sql"
	"time"

	"gallerygo/internal/store"
)

// RestoreSecurityResult reports the changes committed to an isolated restored copy.
type RestoreSecurityResult struct {
	Accounts          int64 `json:"accounts"`
	UnrevokedSessions int64 `json:"unrevoked_sessions"`
}

// SecureRestoredDatabase invalidates restored sessions and scopes atomically. The
// caller must keep every server and worker stopped and use a disposable restored
// copy: SQLite transactions cannot prevent a process from logging in afterward.
// This does not reconcile rolled-back credentials, accounts, grants, or jobs.
func SecureRestoredDatabase(ctx context.Context, db *sql.DB) (RestoreSecurityResult, error) {
	var result RestoreSecurityResult
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return result, err
	}
	defer tx.Rollback()
	now := time.Now().UTC().Truncate(time.Millisecond)
	updated, err := tx.ExecContext(ctx, `UPDATE sessions SET revoked_at=? WHERE revoked_at IS NULL`, now.UnixMilli())
	if err != nil {
		return RestoreSecurityResult{}, err
	}
	result.UnrevokedSessions, err = updated.RowsAffected()
	if err != nil {
		return RestoreSecurityResult{}, err
	}

	const batchSize = 50
	var after string
	first := true
	for {
		query := userSelect + ` ORDER BY id LIMIT ?`
		args := []any{batchSize}
		if !first {
			query = userSelect + ` WHERE id>? ORDER BY id LIMIT ?`
			args = []any{after, batchSize}
		}
		rows, err := tx.QueryContext(ctx, query, args...)
		if err != nil {
			return RestoreSecurityResult{}, err
		}
		users := make([]User, 0, batchSize)
		for rows.Next() {
			user, err := scanUser(rows)
			if err != nil {
				rows.Close()
				return RestoreSecurityResult{}, err
			}
			users = append(users, user)
		}
		err = rows.Err()
		if closeErr := rows.Close(); err == nil {
			err = closeErr
		}
		if err != nil {
			return RestoreSecurityResult{}, err
		}
		if len(users) == 0 {
			break
		}
		for i := range users {
			user := &users[i]
			if err := invalidateUserForReason(ctx, tx, user, now, "database_restored"); err != nil {
				return RestoreSecurityResult{}, err
			}
			if err := store.Change(ctx, tx, user.ScopeID, "user", user.ID, "upsert", user.Version, user, now); err != nil {
				return RestoreSecurityResult{}, err
			}
			result.Accounts++
		}
		after, first = users[len(users)-1].ID, false
	}
	if err := store.Audit(ctx, tx, "", "restored_database_secured", "installation", "1", result, now); err != nil {
		return RestoreSecurityResult{}, err
	}
	if err := tx.Commit(); err != nil {
		return RestoreSecurityResult{}, err
	}
	return result, nil
}
