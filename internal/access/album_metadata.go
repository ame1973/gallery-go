package access

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"math"
	"time"

	"gallerygo/internal/auth"
	"gallerygo/internal/store"
)

var (
	ErrAlbumMetadata = errors.New("provide a display_name or cover_media_id override")
	ErrAlbumCover    = errors.New("select an eligible current album-owned cover media ID")
)

// Empty patch strings explicitly clear an override; nil means omitted/unchanged.
// HTTP null is deliberately not accepted, matching the strict JSON default.
type AlbumMetadataPatch struct {
	DisplayName  *string `json:"display_name"`
	CoverMediaID *string `json:"cover_media_id"`
}

type AlbumMetadata struct {
	ID              string  `json:"id"`
	SourceName      string  `json:"source_name"`
	DisplayName     *string `json:"display_name"`
	CoverMediaID    *string `json:"cover_media_id"`
	CoverOverrideID *string `json:"cover_override_id"`
	Version         int64   `json:"version"`
}

type albumMetadataState struct {
	value    AlbumMetadata
	rawCover sql.NullString
}

const albumMetadataSelect = `SELECT a.id,a.source_name,a.display_name,
 (SELECT m.id FROM media m WHERE m.id=a.cover_media_id AND m.album_id=a.id AND ` + MediaVisible + `),
 a.cover_override_id,a.version,a.cover_media_id
 FROM albums a JOIN libraries l ON l.id=a.library_id`

func scanAlbumMetadata(row interface{ Scan(...any) error }) (albumMetadataState, error) {
	var state albumMetadataState
	err := row.Scan(&state.value.ID, &state.value.SourceName, &state.value.DisplayName, &state.value.CoverMediaID,
		&state.value.CoverOverrideID, &state.value.Version, &state.rawCover)
	return state, err
}

func (s *Service) AdminAlbumMetadata(ctx context.Context, current auth.Session, id string) (AlbumMetadata, error) {
	tx, actor, err := s.adminTx(ctx, current)
	if err != nil {
		return AlbumMetadata{}, err
	}
	defer tx.Rollback()
	state, err := scanAlbumMetadata(tx.QueryRowContext(ctx, albumMetadataSelect+` WHERE `+AlbumVisible+` AND a.id=?`, actor.ID, actor.ID, id))
	if err != nil {
		return AlbumMetadata{}, err
	}
	return visibleCoverPreferences(ctx, tx, state.value)
}

// Redact only the response, including historical receipts. A display-only
// update must preserve the stored preference even if it is currently hidden.
func visibleCoverPreferences(ctx context.Context, tx *sql.Tx, value AlbumMetadata) (AlbumMetadata, error) {
	for _, id := range []**string{&value.CoverMediaID, &value.CoverOverrideID} {
		if *id == nil {
			continue
		}
		var hidden bool
		if err := tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM media m JOIN source_entries e ON e.id=m.source_entry_id
		 WHERE m.id=? AND (e.source_verified=0 OR e.relative_path='.gallerygo' OR substr(e.relative_path,1,11)='.gallerygo/'))`, **id).Scan(&hidden); err != nil {
			return AlbumMetadata{}, err
		}
		if hidden {
			*id = nil
		}
	}
	return value, nil
}

func sameOverride(a, b *string) bool {
	return a == nil && b == nil || a != nil && b != nil && *a == *b
}

func (s *Service) UpdateAlbumMetadata(ctx context.Context, current auth.Session, id string, version int64, patch AlbumMetadataPatch, key string) (AlbumMetadata, error) {
	if patch.DisplayName == nil && patch.CoverMediaID == nil {
		return AlbumMetadata{}, ErrAlbumMetadata
	}
	if patch.CoverMediaID != nil && len(*patch.CoverMediaID) > 64 {
		return AlbumMetadata{}, ErrAlbumCover
	}
	if patch.DisplayName != nil && *patch.DisplayName != "" {
		name, err := normalizedName(*patch.DisplayName)
		if err != nil {
			return AlbumMetadata{}, err
		}
		patch.DisplayName = &name
	}
	tx, actor, err := s.adminTx(ctx, current)
	if err != nil {
		return AlbumMetadata{}, err
	}
	defer tx.Rollback()
	now := s.now().UTC().Truncate(time.Millisecond)
	data, _ := json.Marshal(struct {
		ID      string             `json:"id"`
		Version int64              `json:"version"`
		Patch   AlbumMetadataPatch `json:"patch"`
	}{id, version, patch})
	command := store.Command{Actor: actor.ID, Key: key, Operation: "album.metadata.update", Metadata: string(data)}
	state, err := scanAlbumMetadata(tx.QueryRowContext(ctx, albumMetadataSelect+` WHERE `+AlbumVisible+` AND a.id=?`, actor.ID, actor.ID, id))
	if err != nil {
		return AlbumMetadata{}, err
	}
	var result AlbumMetadata
	if found, err := command.Replay(ctx, tx, now, &result); err != nil {
		return AlbumMetadata{}, err
	} else if found {
		return visibleCoverPreferences(ctx, tx, result)
	}
	if state.value.Version != version {
		return AlbumMetadata{}, auth.ErrConflict
	}
	result, err = applyAlbumMetadataTx(ctx, tx, actor.ID, state, patch, now)
	if err != nil {
		return AlbumMetadata{}, err
	}
	if err := command.Save(ctx, tx, result, now); err != nil {
		return AlbumMetadata{}, err
	}
	return result, tx.Commit()
}

// applyAlbumMetadataTx preserves the manual metadata contract for leased batches.
// The caller must freshly authorize and fence this current state in the same TX.
func applyAlbumMetadataTx(ctx context.Context, tx *sql.Tx, actor string, state albumMetadataState, patch AlbumMetadataPatch, now time.Time) (AlbumMetadata, error) {
	id, version := state.value.ID, state.value.Version
	display, desired, cover := state.value.DisplayName, state.value.CoverOverrideID, state.rawCover
	if patch.DisplayName != nil {
		display = nil
		if *patch.DisplayName != "" {
			display = patch.DisplayName
		}
	}
	if patch.CoverMediaID != nil {
		var err error
		desired, cover, err = projectAlbumCoverTx(ctx, tx, actor, id, *patch.CoverMediaID, state.rawCover)
		if err != nil {
			return AlbumMetadata{}, err
		}
	}
	changed := !sameOverride(display, state.value.DisplayName) || !sameOverride(desired, state.value.CoverOverrideID) || cover != state.rawCover
	if changed {
		if version == math.MaxInt64 {
			return AlbumMetadata{}, auth.ErrConflict
		}
		if _, err := tx.ExecContext(ctx, `UPDATE albums SET display_name=?,cover_override_id=?,cover_media_id=?,version=version+1,updated_at=max(updated_at,?) WHERE id=?`, display, desired, cover, now.UnixMilli(), id); err != nil {
			return AlbumMetadata{}, err
		}
	}
	updated, err := scanAlbumMetadata(tx.QueryRowContext(ctx, albumMetadataSelect+` WHERE `+AlbumVisible+` AND a.id=?`, actor, actor, id))
	if err != nil {
		return AlbumMetadata{}, err
	}
	result, err := visibleCoverPreferences(ctx, tx, updated.value)
	if err != nil {
		return AlbumMetadata{}, err
	}
	if changed {
		if err := store.JournalAlbumTx(ctx, tx, id, now); err != nil {
			return AlbumMetadata{}, err
		}
		if err := store.Audit(ctx, tx, actor, "album_metadata_updated", "album", id, map[string]any{"display_name": result.DisplayName, "cover_override_id": result.CoverOverrideID, "cover_media_id": result.CoverMediaID, "version": result.Version}, now); err != nil {
			return AlbumMetadata{}, err
		}
	}
	return result, nil
}

// projectAlbumCoverTx uses the scanner's preference/inspection/current/stable-ID
// order, including explicit clear. It never reads, generates, moves or deletes bytes.
func projectAlbumCoverTx(ctx context.Context, tx *sql.Tx, actor, id, requested string, previous sql.NullString) (*string, sql.NullString, error) {
	var desired *string
	if requested != "" {
		var selected string
		if err := tx.QueryRowContext(ctx, `SELECT m.id FROM media m JOIN albums a ON a.id=m.album_id JOIN libraries l ON l.id=a.library_id
 WHERE `+MediaVisible+` AND m.album_id=? AND m.id=? AND COALESCE(json_extract(m.metadata_json,'$.status'),'unknown')!='not_media'`, actor, id, requested).Scan(&selected); err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				return nil, sql.NullString{}, ErrAlbumCover
			}
			return nil, sql.NullString{}, err
		}
		desired = &selected
	}
	var cover sql.NullString
	err := tx.QueryRowContext(ctx, `SELECT m.id FROM media m JOIN albums a ON a.id=m.album_id JOIN libraries l ON l.id=a.library_id
 WHERE `+MediaVisible+` AND m.album_id=? AND COALESCE(json_extract(m.metadata_json,'$.status'),'unknown')!='not_media'
 ORDER BY CASE WHEN m.id=? THEN 0 ELSE 1 END,`+store.CoverInspectionRank+`,
 CASE WHEN m.id=? THEN 0 ELSE 1 END,m.id LIMIT 1`, actor, id, desired, previous).Scan(&cover)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return nil, sql.NullString{}, err
	}
	return desired, cover, nil
}

func nullableMetadataString(value sql.NullString) *string {
	if value.Valid {
		return &value.String
	}
	return nil
}
