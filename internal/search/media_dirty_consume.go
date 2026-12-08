package search

import (
	"context"
	"database/sql"
	"errors"
)

// IndexDirtyMediaTx publishes one current filename projection and clears its exact
// marker in the caller's transaction. A missing or superseded marker is a no-op.
// Callers must roll back on error and apply any required job lease and progress
// fences in the same transaction. This does not establish index completeness.
func IndexDirtyMediaTx(ctx context.Context, tx *sql.Tx, mediaID string, eventID int64) (bool, error) {
	if tx == nil || eventID < 1 {
		return false, errors.New("invalid search media marker")
	}
	if !validMediaBackfillID(mediaID) {
		return false, ErrInvalidMediaIdentity
	}
	var current sql.NullString
	if err := tx.QueryRowContext(ctx, `SELECT CASE WHEN typeof(media_id)='text' AND length(CAST(media_id AS BLOB))<=? THEN media_id END FROM search_media_dirty WHERE event_id=?`, maxMediaIDBytes, eventID).Scan(&current); errors.Is(err, sql.ErrNoRows) {
		return false, nil
	} else if err != nil {
		return false, err
	}
	if !current.Valid || !validMediaBackfillID(current.String) {
		return false, ErrInvalidMediaIdentity
	}
	if current.String != mediaID {
		return false, nil
	}
	if err := IndexMediaTx(ctx, tx, mediaID); err != nil {
		return false, err
	}
	result, err := tx.ExecContext(ctx, `DELETE FROM search_media_dirty WHERE media_id=? AND event_id=?`, mediaID, eventID)
	if err != nil {
		return false, err
	}
	count, err := result.RowsAffected()
	if err != nil {
		return false, err
	}
	if count != 1 {
		return false, errors.New("search media marker changed during publication")
	}
	return true, nil
}
