package library

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"os"
	"time"

	"gallerygo/internal/auth"
	"gallerygo/internal/media"
	"gallerygo/internal/sourcefs"
	"gallerygo/internal/store"
)

// ProbeRoot checks root/marker reachability only, not a complete inventory or a
// minimum-file guard. It never creates a root, marker, source file, or directory.
// It rejects reserved paths and mount crossings like the scanner; unsupported
// kernels fail closed. Kernel NAS stalls are not made cancellable by a context.
func ProbeRoot(ctx context.Context, root media.SourceRoot) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if !validRoot(root) {
		return ErrUnknownRoot
	}
	directory, err := os.OpenRoot(root.Path)
	if err != nil {
		return err
	}
	defer directory.Close()
	rootInfo, err := directory.Stat(".")
	if err != nil {
		return err
	}
	markerInfo, markerPath, err := probeRootMarker(ctx, directory, root.Marker)
	if err != nil {
		return err
	}
	folder, err := sourcefs.OpenFileNoFollow(directory, ".")
	if err != nil {
		return err
	}
	folderInfo, statErr := folder.Stat()
	if statErr != nil || !folderInfo.IsDir() || !os.SameFile(rootInfo, folderInfo) {
		folder.Close()
		return sourcefs.ErrChanged
	}
	_, err = folder.ReadDir(1)
	folder.Close()
	if err != nil && !errors.Is(err, io.EOF) {
		return err
	}
	currentMarker, currentPath, err := probeRootMarker(ctx, directory, root.Marker)
	if err != nil {
		return err
	}
	currentRoot, err := os.Stat(root.Path)
	if err != nil || !os.SameFile(rootInfo, currentRoot) || currentPath != markerPath || !sameProbeMarker(markerInfo, currentMarker) {
		return sourcefs.ErrChanged
	}
	return ctx.Err()
}

func sameProbeMarker(before, after fs.FileInfo) bool {
	return before != nil && after != nil && before.Mode().IsRegular() && after.Mode().IsRegular() && os.SameFile(before, after) && before.Size() == after.Size() && before.ModTime().Equal(after.ModTime())
}

// Resolve symlinks before each open, then pin only the non-reserved, no-cross-mount
// path. Reopen the logical name after reading to detect observed replacements.
func probeRootMarker(ctx context.Context, root *os.Root, name string) (fs.FileInfo, string, error) {
	resolved, err := sourcefs.Resolve(ctx, root, name)
	if err != nil {
		return nil, "", err
	}
	marker, err := sourcefs.OpenFileNoFollow(root, resolved)
	if err != nil {
		return nil, "", err
	}
	defer marker.Close()
	before, err := marker.Stat()
	if err != nil {
		return nil, "", err
	}
	if !before.Mode().IsRegular() {
		return nil, "", sourcefs.ErrUnsafe
	}
	var one [1]byte
	if _, err := marker.Read(one[:]); err != nil && !errors.Is(err, io.EOF) {
		return nil, "", err
	}
	if err := ctx.Err(); err != nil {
		return nil, "", err
	}
	after, err := marker.Stat()
	if err != nil || !sameProbeMarker(before, after) {
		return nil, "", sourcefs.ErrChanged
	}
	currentPath, err := sourcefs.Resolve(ctx, root, name)
	if err != nil {
		return nil, "", err
	}
	if currentPath != resolved {
		return nil, "", sourcefs.ErrChanged
	}
	current, err := sourcefs.OpenFileNoFollow(root, currentPath)
	if err != nil {
		return nil, "", err
	}
	defer current.Close()
	currentInfo, err := current.Stat()
	if err != nil || !sameProbeMarker(before, currentInfo) {
		return nil, "", sourcefs.ErrChanged
	}
	return before, resolved, ctx.Err()
}

func (s *Sources) Check(ctx context.Context, current auth.Session, id string, version int64, key string) (Source, error) {
	tx, actor, err := s.adminTx(ctx, current)
	if err != nil {
		return Source{}, err
	}
	defer tx.Rollback()
	now := s.clock()
	metadata, _ := json.Marshal(struct {
		ID      string `json:"id"`
		Version int64  `json:"version"`
	}{id, version})
	command := store.Command{Actor: actor.ID, Key: key, Operation: "source.check", Metadata: string(metadata)}
	var source Source
	if found, err := command.Replay(ctx, tx, now, &source); found || err != nil {
		return source, err
	}
	source, err = s.read(tx.QueryRowContext(ctx, sourceSelect+` WHERE id=?`, id))
	if err != nil {
		return Source{}, err
	}
	if source.Version != version {
		return Source{}, auth.ErrConflict
	}
	if err := tx.Rollback(); err != nil {
		return Source{}, err
	}
	state := "healthy"
	var code *string
	if !source.Configured {
		value := "SOURCE_NOT_CONFIGURED"
		code = &value
		state = "unavailable"
	} else {
		root, err := s.root(source.RootName)
		if err != nil {
			return Source{}, err
		}
		if err := ProbeRoot(ctx, root); err != nil {
			if ctx.Err() != nil {
				return Source{}, ctx.Err()
			}
			slog.Warn("source reachability check failed", "source_id", id, "error", err)
			value := "SOURCE_UNAVAILABLE"
			code = &value
			state = "unavailable"
		}
	}
	// Filesystem I/O has ended. Reauthorize and recheck the version before writing
	// reachability, so a revoked administrator or changed root cannot publish it.
	tx, actor, err = s.adminTx(ctx, current)
	if err != nil {
		return Source{}, err
	}
	defer tx.Rollback()
	now = s.clock()
	if found, err := command.Replay(ctx, tx, now, &source); found || err != nil {
		return source, err
	}
	source, err = s.read(tx.QueryRowContext(ctx, sourceSelect+` WHERE id=?`, id))
	if err != nil {
		return Source{}, err
	}
	if source.Version != version {
		return Source{}, auth.ErrConflict
	}
	source.Version++
	source.UpdatedAt = maxTime(source.UpdatedAt, now)
	checked := now
	if source.LastCheckedAt != nil {
		checked = maxTime(*source.LastCheckedAt, now)
	}
	source.LastCheckedAt, source.State, source.LastErrorCode = &checked, state, code
	if state == "healthy" {
		healthy := now
		if source.LastHealthyAt != nil {
			healthy = maxTime(*source.LastHealthyAt, now)
		}
		source.LastHealthyAt = &healthy
	}
	if _, err := tx.ExecContext(ctx, `UPDATE sources SET state=?,last_error_code=?,last_checked_at=?,last_healthy_at=?,version=?,updated_at=? WHERE id=?`, source.State, source.LastErrorCode, checked.UnixMilli(), sourceTimestamp(source.LastHealthyAt), source.Version, source.UpdatedAt.UnixMilli(), id); err != nil {
		return Source{}, err
	}
	if err := store.Change(ctx, tx, "system", "source", id, "upsert", source.Version, source, now); err != nil {
		return Source{}, err
	}
	if err := store.Audit(ctx, tx, actor.ID, "source_checked", "source", id, map[string]any{"state": state, "error_code": code, "config_version": source.ConfigVersion}, now); err != nil {
		return Source{}, err
	}
	if err := command.Save(ctx, tx, source, now); err != nil {
		return Source{}, err
	}
	if err := tx.Commit(); err != nil {
		return Source{}, fmt.Errorf("commit source check: %w", err)
	}
	return source, nil
}

func sourceTimestamp(value *time.Time) any {
	if value == nil {
		return nil
	}
	return value.UnixMilli()
}
