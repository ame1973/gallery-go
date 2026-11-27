package search

import (
	"context"
	"database/sql"
	"errors"
)

// IndexMediaTx updates one filename projection in the caller's transaction. It
// does not discover media, authorize readers or make an incomplete index complete.
// Callers must roll back the transaction on error and refresh after the final media
// mutation. Existing rows require a separate bounded, resumable backfill.
func IndexMediaTx(ctx context.Context, tx *sql.Tx, mediaID string) error {
	if tx == nil {
		return errors.New("search media index requires a transaction")
	}
	var version string
	if err := tx.QueryRowContext(ctx, `SELECT postings_version FROM search_media_index_metadata WHERE id=1`).Scan(&version); err != nil {
		return err
	}
	if version != LiteralPostingsVersion {
		return ErrTextVersion
	}
	var name string
	var mediaVersion int64
	if err := tx.QueryRowContext(ctx, `SELECT file_name,version FROM media WHERE id=?`, mediaID).Scan(&name, &mediaVersion); err != nil {
		return err
	}
	document, err := EncodeLiteralDocument(name)
	if err != nil {
		return err
	}
	result, err := tx.ExecContext(ctx, `UPDATE search_media_documents SET media_version=?,normalized=?,postings=? WHERE media_id=?`, mediaVersion, document.Normalized, document.Postings, mediaID)
	if err != nil {
		return err
	}
	count, err := result.RowsAffected()
	if err != nil {
		return err
	}
	if count == 0 {
		_, err = tx.ExecContext(ctx, `INSERT INTO search_media_documents(media_id,media_version,normalized,postings) VALUES(?,?,?,?)`, mediaID, mediaVersion, document.Normalized, document.Postings)
		return err
	}
	return nil
}
