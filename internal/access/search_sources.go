package access

import (
	"context"
	"errors"
	"unicode/utf8"

	"gallerygo/internal/auth"
)

var ErrSearchSource = errors.New("invalid search source selector")

// SearchSource identifies an indexed source using only ordinary reader metadata.
// Source names are configuration labels and are not reader-facing titles.
type SearchSource struct {
	ID           string `json:"id"`
	LibraryName  string `json:"library_name"`
	ExampleTitle string `json:"example_title"`
}

func (s *Service) SearchSources(ctx context.Context, current auth.Session, after string, limit int) ([]SearchSource, error) {
	if !pageLimit(limit) {
		return nil, ErrAlbumSelection
	}
	tx, viewer, err := s.readTx(ctx, current)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	// Seek one visible example for each source, not one arbitrary album followed
	// by an access check. Sources without an example never consume a page slot.
	rows, err := tx.QueryContext(ctx, `SELECT s.id,l.name,`+albumTitle+`
 FROM sources s CROSS JOIN libraries l ON l.id=s.library_id
 CROSS JOIN albums a ON a.id=(
   SELECT a.id FROM albums a WHERE a.source_id=s.id AND a.library_id=l.id AND `+AlbumVisible+`
   ORDER BY a.id LIMIT 1)
 WHERE s.id>? AND s.is_active=1 ORDER BY s.id LIMIT ?`, viewer.ID, after, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	items := []SearchSource{}
	for rows.Next() {
		var item SearchSource
		if err := rows.Scan(&item.ID, &item.LibraryName, &item.ExampleTitle); err != nil {
			return nil, err
		}
		if !ValidSelectorID(item.ID) || !utf8.ValidString(item.ExampleTitle) || len(item.ExampleTitle) > MaxAlbumTitleBytes || !utf8.ValidString(item.LibraryName) || len(item.LibraryName) > 400 {
			return nil, errors.New("invalid stored search source metadata")
		}
		items = append(items, item)
	}
	return items, rows.Err()
}
