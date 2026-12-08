package search

import (
	"context"
	"database/sql"
	"errors"
	"strings"
	"unicode/utf8"
)

const maxMediaBackfillBatch = 128
const maxMediaIDBytes = 4096

var (
	ErrInvalidBackfillBatch = errors.New("invalid search media backfill batch")
	ErrInvalidMediaIdentity = errors.New("invalid search media identity")
)

// MediaBackfillBatch describes one bounded enumeration, not index completeness.
type MediaBackfillBatch struct {
	Visited      int
	Enqueued     int
	ScanComplete bool
}

// EnqueueMediaBackfillTx schedules existing media in a caller-owned SQLite writer
// transaction. The caller must roll back on error and apply any required job lease
// and progress fences in this same transaction. It performs no indexing or access
// check. ScanComplete means enumeration ended, not that the index is ready.
func EnqueueMediaBackfillTx(ctx context.Context, tx *sql.Tx, limit int) (MediaBackfillBatch, error) {
	if tx == nil || limit < 1 || limit > maxMediaBackfillBatch {
		return MediaBackfillBatch{}, ErrInvalidBackfillBatch
	}
	var profile, indexProfile string
	var cursor sql.NullString
	var complete bool
	if err := tx.QueryRowContext(ctx, `SELECT b.postings_version,b.after_media_id,b.scan_complete,i.postings_version FROM search_media_backfill b JOIN search_media_index_metadata i ON i.id=1 WHERE b.id=1`).Scan(&profile, &cursor, &complete, &indexProfile); err != nil {
		return MediaBackfillBatch{}, err
	}
	if profile != LiteralPostingsVersion || indexProfile != LiteralPostingsVersion {
		return MediaBackfillBatch{}, ErrTextVersion
	}
	if cursor.Valid && !validMediaBackfillID(cursor.String) {
		return MediaBackfillBatch{}, ErrInvalidMediaIdentity
	}
	if complete {
		return MediaBackfillBatch{ScanComplete: true}, nil
	}

	const selectID = `SELECT CASE WHEN typeof(id)='text' AND length(CAST(id AS BLOB))<=? THEN id END FROM media`
	query := selectID + ` ORDER BY id LIMIT ?`
	args := []any{maxMediaIDBytes, limit}
	if cursor.Valid {
		query = selectID + ` WHERE id>? ORDER BY id LIMIT ?`
		args = []any{maxMediaIDBytes, cursor.String, limit}
	}
	rows, err := tx.QueryContext(ctx, query, args...)
	if err != nil {
		return MediaBackfillBatch{}, err
	}
	ids := make([]string, 0, limit)
	for rows.Next() {
		var id sql.NullString
		if err := rows.Scan(&id); err != nil {
			rows.Close()
			return MediaBackfillBatch{}, err
		}
		if !id.Valid || !validMediaBackfillID(id.String) {
			rows.Close()
			return MediaBackfillBatch{}, ErrInvalidMediaIdentity
		}
		ids = append(ids, id.String)
	}
	err = rows.Err()
	if closeErr := rows.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return MediaBackfillBatch{}, err
	}

	result := MediaBackfillBatch{Visited: len(ids), ScanComplete: len(ids) < limit}
	for _, id := range ids {
		insert, err := tx.ExecContext(ctx, `INSERT INTO search_media_dirty(media_id) SELECT ? WHERE NOT EXISTS(SELECT 1 FROM search_media_dirty WHERE media_id=?)`, id, id)
		if err != nil {
			return MediaBackfillBatch{}, err
		}
		count, err := insert.RowsAffected()
		if err != nil {
			return MediaBackfillBatch{}, err
		}
		result.Enqueued += int(count)
	}
	if len(ids) > 0 {
		cursor = sql.NullString{String: ids[len(ids)-1], Valid: true}
	}
	updated, err := tx.ExecContext(ctx, `UPDATE search_media_backfill SET after_media_id=?,scan_complete=? WHERE id=1`, cursor, result.ScanComplete)
	if err != nil {
		return MediaBackfillBatch{}, err
	}
	count, err := updated.RowsAffected()
	if err != nil {
		return MediaBackfillBatch{}, err
	}
	if count != 1 {
		return MediaBackfillBatch{}, sql.ErrNoRows
	}
	return result, nil
}

func validMediaBackfillID(id string) bool {
	return len(id) <= maxMediaIDBytes && utf8.ValidString(id) && !strings.ContainsRune(id, 0)
}
