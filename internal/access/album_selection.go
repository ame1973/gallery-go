package access

import (
	"context"
	"encoding/base64"
	"errors"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"gallerygo/internal/auth"
	"gallerygo/internal/search"
)

var (
	ErrTitleSearchLimit = errors.New("album title search candidate limit reached")
	ErrAlbumSelection   = errors.New("use bounded literal resource IDs, compatible favorite filters, and a supported album sort")
	ErrAlbumPosition    = errors.New("the album page position is invalid for this sort")
)

// Display overrides are at most 400 bytes; indexed source basenames are bounded by
// the scanner's 4096-byte relative path, not an assumed OS 255-byte component limit.
const MaxAlbumTitleBytes = 4096

// Permit one lookahead row to distinguish exhaustion from an incomplete search.
const maxTitleCandidates = 4096

// Selectors intersect already-visible albums; they never grant access or resolve
// a global private catalog label. Empty fields mean omitted, not an HTTP value.
type AlbumFilter struct {
	TitleContains              string
	LibraryID                  string
	SourceID                   string
	PersonID                   string
	TagID                      string
	Favorite                   string
	FavoriteCollectionID       string
	FavoriteIncludeDescendants bool
	FavoriteUnfiled            bool
	Sort                       string
}

func (filter AlbumFilter) Validate() error {
	if len(filter.TitleContains) > 256 || !utf8.ValidString(filter.TitleContains) || strings.ContainsRune(filter.TitleContains, 0) {
		return ErrAlbumSelection
	}
	if filter.FavoriteIncludeDescendants && filter.FavoriteCollectionID == "" || filter.FavoriteCollectionID != "" && filter.FavoriteUnfiled || filter.Favorite == "false" && (filter.FavoriteCollectionID != "" || filter.FavoriteUnfiled) {
		return ErrAlbumSelection
	}
	switch filter.Favorite {
	case "", "true", "false":
	default:
		return ErrAlbumSelection
	}
	switch filter.Sort {
	case "", "latest", "oldest", "name_asc", "name_desc", "top_rated", "popular":
	default:
		return ErrAlbumSelection
	}
	for _, id := range []string{filter.LibraryID, filter.SourceID, filter.PersonID, filter.TagID, filter.FavoriteCollectionID} {
		if len(id) > 64 || !utf8.ValidString(id) || strings.TrimSpace(id) != id || strings.ContainsAny(id, "/\\") {
			return ErrAlbumSelection
		}
		for _, character := range id {
			if unicode.IsControl(character) || unicode.Is(unicode.Cf, character) {
				return ErrAlbumSelection
			}
		}
	}
	return nil
}

// Key freezes a public time, framed literal title, native mean or view total.
// Never resolve a mutable/deleted anchor or round/truncate its ordering value.
type AlbumPosition struct {
	ID  string
	Key string
}

// Encoding the exact public title avoids JSON control/HTML-escaping expansion and
// distinguishes an empty title from a missing position. This is not a capability.
func AlbumNameKey(title string) string {
	return "n:" + base64.RawURLEncoding.EncodeToString([]byte(title))
}

// Preserve the complete published float64 mean, not a rounded display score.
func AlbumRatingKey(average *float64) string {
	if average == nil || *average == 0 {
		return "r:0"
	}
	return "r:" + strconv.FormatFloat(*average, 'g', -1, 64)
}

// AlbumPopularityKey freezes the complete public, nonnegative integer view total.
func AlbumPopularityKey(count int64) string {
	return "v:" + strconv.FormatInt(count, 10)
}

func (position AlbumPosition) orderKey(filter AlbumFilter) (any, error) {
	if len(position.ID) > 64 || !utf8.ValidString(position.ID) || ((position.ID == "" || filter.Sort == "") && position.Key != "") {
		return nil, ErrAlbumPosition
	}
	if position.ID == "" || filter.Sort == "" {
		return int64(0), nil
	}
	if strings.HasPrefix(filter.Sort, "name_") {
		if len(position.Key) > 2+base64.RawURLEncoding.EncodedLen(MaxAlbumTitleBytes) || !strings.HasPrefix(position.Key, "n:") {
			return nil, ErrAlbumPosition
		}
		data, err := base64.RawURLEncoding.Strict().DecodeString(position.Key[2:])
		title := string(data)
		if err != nil || len(title) > MaxAlbumTitleBytes || !utf8.ValidString(title) || AlbumNameKey(title) != position.Key {
			return nil, ErrAlbumPosition
		}
		return title, nil
	}
	if len(position.Key) > 32 {
		return nil, ErrAlbumPosition
	}
	if filter.Sort == "popular" {
		if !strings.HasPrefix(position.Key, "v:") {
			return nil, ErrAlbumPosition
		}
		value, err := strconv.ParseInt(position.Key[2:], 10, 64)
		if err != nil || value < 0 || AlbumPopularityKey(value) != position.Key {
			return nil, ErrAlbumPosition
		}
		return value, nil
	}
	if filter.Sort == "top_rated" {
		if !strings.HasPrefix(position.Key, "r:") {
			return nil, ErrAlbumPosition
		}
		value, err := strconv.ParseFloat(position.Key[2:], 64)
		if err != nil || !(value == 0 || value >= 1 && value <= 5) || AlbumRatingKey(&value) != position.Key {
			return nil, ErrAlbumPosition
		}
		return value, nil
	}
	value, err := strconv.ParseInt(position.Key, 10, 64)
	if err != nil || strconv.FormatInt(value, 10) != position.Key {
		return nil, ErrAlbumPosition
	}
	instant := time.UnixMilli(value).UTC()
	if instant.Year() < 1 || instant.Year() > 9999 {
		return nil, ErrAlbumPosition
	}
	return value, nil
}

// AlbumSelectionQuery builds ordered, visible candidates. TitleContains is
// verified separately by Albums, never by SQL LIKE or a stale text projection.
// Callers must authenticate the viewer and validate filter, position and limit;
// constructing a query does not itself authorize the supplied viewer ID.
func AlbumSelectionQuery(viewer string, filter AlbumFilter, after AlbumPosition, sortKey any, limit int) (string, []any) {
	from, key, relations := ` FROM albums a`, `a.id`, albumRelations
	named, rated, popular := strings.HasPrefix(filter.Sort, "name_"), filter.Sort == "top_rated", filter.Sort == "popular"
	folderFilter := filter.FavoriteCollectionID != "" || filter.FavoriteUnfiled
	favoriteDriver := (filter.Favorite == "true" || folderFilter) && filter.Sort == "" && filter.TagID == ""
	if filter.Sort != "" {
		orderIndex, prefix := "indexed", ""
		if named {
			orderIndex = "title"
		} else if rated {
			orderIndex = "rating"
		} else if popular {
			orderIndex = "view"
		}
		switch {
		case filter.PersonID != "":
			prefix = "person_"
		case filter.SourceID != "":
			prefix = "source_"
		case filter.LibraryID != "":
			prefix = "library_"
		}
		// Only finite compiled fragments enter the index/order vocabulary. Ordered
		// tag selection probes an indexed edge, never an ID-sorted tag driver.
		from += ` INDEXED BY idx_album_` + prefix + orderIndex + `_page`
	} else {
		switch {
		case filter.TagID != "":
			// Keep sparse ID-only reverse-tag keysets outermost; ordinary joins can
			// reorder combined filters and sort the whole result instead.
			from = ` FROM album_tags selection INDEXED BY idx_album_tag_reverse CROSS JOIN albums a ON a.id=selection.album_id`
			relations = ` CROSS JOIN libraries l ON l.id=a.library_id`
			key = `selection.album_id`
		case favoriteDriver:
			// Both partial indexes exclude cleared revisions while preserving ID order.
			index := "idx_favorites_active_page"
			if folderFilter && !filter.FavoriteIncludeDescendants {
				index = "idx_favorites_live_collection_page"
			}
			from = ` FROM favorites selection INDEXED BY ` + index + ` CROSS JOIN albums a ON a.id=selection.album_id`
			relations = ` CROSS JOIN libraries l ON l.id=a.library_id`
			key = `selection.album_id`
		case filter.PersonID != "":
			from += ` INDEXED BY idx_album_person`
		case filter.SourceID != "":
			from += ` INDEXED BY idx_album_source_page`
		case filter.LibraryID != "":
			from += ` INDEXED BY idx_albums_library`
		}
	}
	query := albumColumns + from + relations + ` WHERE ` + AlbumVisible
	arguments := []any{viewer, viewer, viewer}
	if filter.FavoriteIncludeDescendants {
		// Resolve only the viewer's subtree in this same SQLite snapshot. Driving
		// by album ID keeps keyset order without sorting all matching memberships.
		query = favoriteSubtreeSQL + "\n" + query
		arguments = append([]any{viewer, filter.FavoriteCollectionID, viewer}, arguments...)
	}
	if filter.TagID != "" {
		if filter.Sort == "" {
			query += ` AND selection.tag_id=?`
		} else {
			query += ` AND EXISTS(SELECT 1 FROM album_tags selection WHERE selection.album_id=a.id AND selection.tag_id=?)`
		}
		arguments = append(arguments, filter.TagID)
	}
	if favoriteDriver {
		query += ` AND selection.user_id=? AND selection.favorited=1`
		arguments = append(arguments, viewer)
		if filter.FavoriteIncludeDescendants {
			query += ` AND selection.collection_id IN (SELECT id FROM subtree)`
		} else if filter.FavoriteCollectionID != "" {
			query += ` AND selection.collection_id=?`
			arguments = append(arguments, filter.FavoriteCollectionID)
		} else if filter.FavoriteUnfiled {
			query += ` AND selection.collection_id IS NULL`
		}
	} else if filter.Favorite == "true" || folderFilter {
		index := ""
		if filter.FavoriteIncludeDescendants {
			// Probe this album once, rather than seeking every descendant folder
			// for each ordered album when SQLite chooses the collection-first index.
			index = ` INDEXED BY idx_favorites_active_page`
		}
		query += ` AND EXISTS(SELECT 1 FROM favorites f` + index + ` WHERE f.user_id=? AND f.album_id=a.id AND f.favorited=1`
		arguments = append(arguments, viewer)
		if filter.FavoriteIncludeDescendants {
			query += ` AND f.collection_id IN (SELECT id FROM subtree)`
		} else if filter.FavoriteCollectionID != "" {
			query += ` AND f.collection_id=?`
			arguments = append(arguments, filter.FavoriteCollectionID)
		} else if filter.FavoriteUnfiled {
			query += ` AND f.collection_id IS NULL`
		}
		query += `)`
	} else if filter.Favorite == "false" {
		query += ` AND NOT EXISTS(SELECT 1 FROM favorites f WHERE f.user_id=? AND f.album_id=a.id AND f.favorited=1)`
		arguments = append(arguments, viewer)
	}
	if filter.LibraryID != "" {
		query += ` AND a.library_id=?`
		arguments = append(arguments, filter.LibraryID)
	}
	if filter.SourceID != "" {
		query += ` AND a.source_id=?`
		arguments = append(arguments, filter.SourceID)
	}
	if filter.PersonID != "" {
		// The visible outer album supplies PersonVisible's album proof. Still
		// require the same concrete source/path, not a stale cross-source link.
		query += ` AND a.person_id=? AND EXISTS(SELECT 1 FROM people p WHERE ` + personIdentity + ` AND ` + personAlbumRelation + `)`
		arguments = append(arguments, filter.PersonID)
	}
	if filter.Sort == "" {
		query += ` AND ` + key + `>? ORDER BY ` + key
		arguments = append(arguments, after.ID)
	} else {
		comparison, direction, orderKey := ">", "ASC", `a.created_at`
		if named {
			orderKey = albumTitle + ` COLLATE BINARY`
		} else if rated {
			orderKey = albumRatingScore
		} else if popular {
			orderKey = `a.view_count`
		}
		if filter.Sort == "latest" || filter.Sort == "name_desc" || rated || popular {
			comparison, direction = "<", "DESC"
		}
		if after.ID != "" {
			query += ` AND (` + orderKey + `,a.id)` + comparison + `(?,?)`
			arguments = append(arguments, sortKey, after.ID)
		}
		query += ` ORDER BY ` + orderKey + ` ` + direction + `,a.id ` + direction
	}
	return query + ` LIMIT ?`, append(arguments, limit)
}

func (s *Service) Albums(ctx context.Context, current auth.Session, filter AlbumFilter, after AlbumPosition, limit int) ([]Album, error) {
	return s.albumPage(ctx, current, filter, after, limit, maxTitleCandidates)
}

func (s *Service) albumPage(ctx context.Context, current auth.Session, filter AlbumFilter, after AlbumPosition, limit, titleBudget int) ([]Album, error) {
	if !pageLimit(limit) {
		return nil, ErrGroupSet
	}
	if err := filter.Validate(); err != nil {
		return nil, err
	}
	sortKey, err := after.orderKey(filter)
	if err != nil {
		return nil, err
	}
	candidateLimit := limit
	var pattern search.LiteralPattern
	if filter.TitleContains != "" {
		pattern, err = search.CompileLiteral(filter.TitleContains)
		if errors.Is(err, search.ErrTextInvalid) || errors.Is(err, search.ErrTextLimit) {
			return nil, ErrAlbumSelection
		}
		if err != nil {
			return nil, err
		}
		candidateLimit = titleBudget + 1
	}
	tx, viewer, err := s.readTx(ctx, current)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	query, arguments := AlbumSelectionQuery(viewer.ID, filter, after, sortKey, candidateLimit)
	rows, err := tx.QueryContext(ctx, query, arguments...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	items := []Album{}
	for scanned := 0; rows.Next(); scanned++ {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		if filter.TitleContains != "" && scanned == titleBudget {
			return nil, ErrTitleSearchLimit
		}
		album, err := scanAlbum(rows)
		if err != nil {
			return nil, err
		}
		if filter.TitleContains != "" {
			title, err := search.Normalize(album.Title)
			if err != nil {
				return nil, err
			}
			match, err := pattern.ContainsNormalized(title)
			if err != nil {
				return nil, err
			}
			if !match {
				continue
			}
		}
		items = append(items, album)
		if len(items) == limit {
			break
		}
	}
	return items, rows.Err()
}
