package store

import (
	"context"
	"database/sql"
	"errors"
	"time"
)

// AlbumSourceOutsideArtifacts uses alias a. The reservation applies only to a
// source-root path; manually created albums and nested names remain valid. This
// lexical guard is separate from the per-entry scan evidence below.
const AlbumSourceOutsideArtifacts = `(a.label_pending=0 AND (a.source_id IS NULL OR a.relative_path IS NULL OR (
 a.relative_path COLLATE BINARY!='.gallerygo' AND substr(a.relative_path,1,11) COLLATE BINARY!='.gallerygo/')))`

// MediaSourceConsistent uses aliases m/a; it is an identity fence, not a grant.
// Share it between authorized reads and the transaction-only canonical journal.
const MediaSourceConsistent = `m.availability!='archived' AND (m.source_entry_id IS NULL OR EXISTS (
 SELECT 1 FROM source_entries entry WHERE entry.id=m.source_entry_id AND entry.source_id=a.source_id AND entry.source_verified=1
 AND entry.relative_path COLLATE BINARY!='.gallerygo' AND substr(entry.relative_path,1,11) COLLATE BINARY!='.gallerygo/'))`

// CoverInspectionRank uses alias m after visibility checks and explicit preference.
// Do not let a failed inspection outrank a usable automatic cover on rescan or clear.
const CoverInspectionRank = `CASE WHEN json_extract(m.metadata_json,'$.status') IN ('invalid','unsupported') THEN 1 ELSE 0 END`

var ErrAlbumTagSet = errors.New("provide an explicit array of at most 100 unique tag IDs")

// AlbumTagIDsTx reads the bounded current association set without global labels.
func AlbumTagIDsTx(ctx context.Context, tx *sql.Tx, id string) ([]string, error) {
	rows, err := tx.QueryContext(ctx, `SELECT tag_id FROM album_tags WHERE album_id=? ORDER BY tag_id LIMIT 101`, id)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	ids := make([]string, 0)
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		ids = append(ids, id)
	}
	if len(ids) > 100 {
		return nil, ErrAlbumTagSet
	}
	return ids, rows.Err()
}

const albumJournalSelect = `SELECT a.id,a.library_id,a.source_id,a.person_id,a.source_name,a.display_name,
 (SELECT m.id FROM media m WHERE m.id=a.cover_media_id AND m.album_id=a.id AND ` + MediaSourceConsistent + `),
 a.access_restricted,a.quarantined_at,a.rating_avg,a.view_count,a.created_at,a.version
 FROM albums a WHERE a.id=?`

// JournalAlbumTx records one complete current shared album projection. It lives
// below auth/access because account deletion also changes shared aggregates.
// Callers authorize or fence the write and commit this journal with the mutation.
// Only transaction-bound DB reads occur; no source paths or files are read.
func JournalAlbumTx(ctx context.Context, tx *sql.Tx, id string, now time.Time) error {
	return journalAlbumRow(ctx, tx, id, now, tx.QueryRowContext(ctx, albumJournalSelect, id))
}

// JournalAlbumBatchTx uses the same canonical projector as JournalAlbumTx while
// reusing its prepared read for a bounded, unique page of up to 128 album IDs.
// The caller owns authorization and the transaction; any error requires rollback.
func JournalAlbumBatchTx(ctx context.Context, tx *sql.Tx, ids []string, now time.Time) error {
	if len(ids) > 128 {
		return errors.New("album journal page exceeds 128 IDs")
	}
	if len(ids) == 0 {
		return nil
	}
	seen := make(map[string]struct{}, len(ids))
	for _, id := range ids {
		if _, duplicate := seen[id]; duplicate {
			return errors.New("album journal page contains a duplicate ID")
		}
		seen[id] = struct{}{}
	}
	statement, err := tx.PrepareContext(ctx, albumJournalSelect)
	if err != nil {
		return err
	}
	defer statement.Close()
	for _, id := range ids {
		if err := journalAlbumRow(ctx, tx, id, now, statement.QueryRowContext(ctx, id)); err != nil {
			return err
		}
	}
	return nil
}

func journalAlbumRow(ctx context.Context, tx *sql.Tx, id string, now time.Time, row *sql.Row) error {
	var value struct {
		ID            string     `json:"id"`
		LibraryID     string     `json:"library_id"`
		SourceID      *string    `json:"source_id"`
		PersonID      *string    `json:"person_id"`
		SourceName    string     `json:"source_name"`
		DisplayName   *string    `json:"display_name"`
		CoverMediaID  *string    `json:"cover_media_id"`
		Restricted    bool       `json:"restricted"`
		QuarantinedAt *time.Time `json:"quarantined_at"`
		TagIDs        []string   `json:"tag_ids"`
		RatingAvg     *float64   `json:"rating_avg"`
		ViewCount     int64      `json:"view_count"`
		IndexedAt     time.Time  `json:"indexed_at"`
		Version       int64      `json:"version"`
	}
	var quarantine sql.NullInt64
	var indexed int64
	if err := row.Scan(&value.ID, &value.LibraryID, &value.SourceID, &value.PersonID,
		&value.SourceName, &value.DisplayName, &value.CoverMediaID, &value.Restricted, &quarantine, &value.RatingAvg, &value.ViewCount, &indexed, &value.Version); err != nil {
		return err
	}
	value.IndexedAt = time.UnixMilli(indexed).UTC()
	if quarantine.Valid {
		instant := time.UnixMilli(quarantine.Int64).UTC()
		value.QuarantinedAt = &instant
	}
	var err error
	value.TagIDs, err = AlbumTagIDsTx(ctx, tx, id)
	if err != nil {
		return err
	}
	return Change(ctx, tx, "system", "album", id, "upsert", value.Version, value, now)
}
