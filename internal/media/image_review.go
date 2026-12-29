package media

import (
	"context"
	"database/sql"
	"strings"
)

// LegacyImageReview is a database-wide operator diagnostic, not a public
// health signal. No source, media or storage identifiers leave the query.
type LegacyImageReview struct {
	HeldRows               int64 `json:"held_rows"`
	CurrentPresetConflicts int64 `json:"current_preset_conflicts"`
}

// CheckLegacyImageReview counts occupied keys, not jobs or eligible images.
// Failed and retired rows also reserve (revision, preset, version).
func CheckLegacyImageReview(ctx context.Context, db *sql.DB) (LegacyImageReview, error) {
	var matches []string
	var args []any
	for _, key := range scanPresets {
		preset, err := staticPreset(key)
		if err != nil {
			return LegacyImageReview{}, err
		}
		matches = append(matches, "(v.preset_key=? AND v.preset_version=?)")
		args = append(args, key, preset.version)
	}
	var result LegacyImageReview
	err := db.QueryRowContext(ctx, `SELECT COUNT(*), COUNT(m.id)
 FROM media_variants v
 LEFT JOIN media_revisions r ON r.id=v.revision_id AND (`+strings.Join(matches, " OR ")+`)
 LEFT JOIN media m ON m.id=r.media_id AND m.current_revision_id=r.id
 WHERE v.cache_review_required=1`, args...).Scan(&result.HeldRows, &result.CurrentPresetConflicts)
	return result, err
}
