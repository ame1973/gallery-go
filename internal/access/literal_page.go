package access

import (
	"context"
	"database/sql"
	"errors"

	"gallerygo/internal/search"
)

const maxLiteralCandidates = 4096

var (
	ErrLiteralLimit  = errors.New("literal search candidate limit reached")
	ErrLiteralFilter = errors.New("invalid search literal")
)

type literalPage struct {
	pattern           *search.LiteralPattern
	limit, candidates int
}

// An omitted literal keeps the ordinary SQL limit. For searches, request one
// extra visible candidate so that a budget failure never looks like exhaustion.
func prepareLiteralPage(text string, limit, budget int) (literalPage, error) {
	if text == "" {
		return literalPage{limit: limit, candidates: limit}, nil
	}
	if len(text) > 256 {
		return literalPage{}, ErrLiteralFilter
	}
	pattern, err := search.CompileLiteral(text)
	if errors.Is(err, search.ErrTextInvalid) || errors.Is(err, search.ErrTextLimit) {
		return literalPage{}, ErrLiteralFilter
	}
	if err != nil {
		return literalPage{}, err
	}
	return literalPage{pattern: &pattern, limit: limit, candidates: budget + 1}, nil
}

func (page literalPage) matches(label string) (bool, error) {
	text, err := search.Normalize(label)
	if err != nil {
		return false, err
	}
	return page.pattern.ContainsNormalized(text)
}

// SearchVisiblePage requires a literal. The caller must supply an authorized,
// ordered query in the current read transaction and use the provided SQL limit.
func SearchVisiblePage[T any](ctx context.Context, text string, limit int,
	query func(int) (*sql.Rows, error), scan func(interface{ Scan(...any) error }) (T, error), label func(T) string,
) ([]T, error) {
	if !pageLimit(limit) || text == "" {
		return nil, ErrLiteralFilter
	}
	page, err := prepareLiteralPage(text, limit, maxLiteralCandidates)
	if err != nil {
		return nil, err
	}
	rows, err := query(page.candidates)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	return collectLiteralPage(ctx, rows, page, scan, label)
}

// Only consume ordered rows selected with the current viewer's SQL predicate.
func collectLiteralPage[T any](ctx context.Context, rows *sql.Rows, page literalPage, scan func(interface{ Scan(...any) error }) (T, error), label func(T) string) ([]T, error) {
	items := []T{}
	for scanned := 0; rows.Next(); scanned++ {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		if page.pattern != nil && scanned == page.candidates-1 {
			return nil, ErrLiteralLimit
		}
		item, err := scan(rows)
		if err != nil {
			return nil, err
		}
		if page.pattern != nil {
			match, err := page.matches(label(item))
			if err != nil {
				return nil, err
			}
			if !match {
				continue
			}
		}
		items = append(items, item)
		if len(items) == page.limit {
			break
		}
	}
	return items, rows.Err()
}
