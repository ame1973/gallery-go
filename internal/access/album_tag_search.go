package access

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
)

// The candidate query orders by the album key including its ID. All assigned
// labels for a single album are contiguous; never match across label boundaries.
func tagSearchAlbums(ctx context.Context, tx *sql.Tx, viewer string, rows *sql.Rows, page literalPage) ([]Album, error) {
	ids := make([]string, 0, page.limit)
	for scanned := 0; rows.Next(); scanned++ {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		if scanned == page.candidates-1 {
			return nil, ErrLiteralLimit
		}
		var id, label string
		if err := rows.Scan(&id, &label); err != nil {
			return nil, err
		}
		if len(ids) > 0 && ids[len(ids)-1] == id {
			continue
		}
		matched, err := page.matches(label)
		if err != nil {
			return nil, err
		}
		if matched {
			ids = append(ids, id)
			if len(ids) == page.limit {
				break
			}
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if err := rows.Close(); err != nil {
		return nil, err
	}
	items := make([]Album, 0, len(ids))
	if len(ids) == 0 {
		return items, nil
	}
	// Load at most one page plus lookahead, reusing the normal card projection
	// and the same read transaction. Preserve the candidate order, not tag order.
	data, err := json.Marshal(ids)
	if err != nil {
		return nil, err
	}
	cards, err := tx.QueryContext(ctx, albumColumns+` FROM json_each(?) hit CROSS JOIN albums a ON a.id=hit.value`+albumRelations+` WHERE `+AlbumVisible+` ORDER BY hit.key`, viewer, viewer, string(data), viewer)
	if err != nil {
		return nil, err
	}
	defer cards.Close()
	for cards.Next() {
		item, err := scanAlbum(cards)
		if err != nil {
			return nil, err
		}
		if len(items) >= len(ids) || item.ID != ids[len(items)] {
			return nil, errors.New("unexpected tag search album")
		}
		items = append(items, item)
	}
	if err := cards.Err(); err != nil {
		return nil, err
	}
	if len(items) != len(ids) {
		return nil, errors.New("incomplete tag search projection")
	}
	return items, nil
}
