//go:build linux && (amd64 || arm64)

package media

import (
	"context"
	"os"
	"path"
	"strings"
	"time"

	"gallerygo/internal/jobs"
	"gallerygo/internal/sandbox"
	"gallerygo/internal/store"

	"golang.org/x/sys/unix"
)

// publishPreparedStill is internal worker authority, not an HTTP operation. Never
// accept a caller-provided file or artifact. A rollback can leave an unreferenced
// immutable file, which the next attempt can verify and reuse without replacing.
func (s *Service) publishPreparedStill(ctx context.Context, q *jobs.Queue, lease jobs.Lease, input *preparedStillInput) error {
	stage, err := s.stagePreparedStill(ctx, q, lease, input)
	if err != nil {
		return err
	}
	defer stage.Close()
	if err := stage.check(ctx); err != nil {
		return err
	}
	// No hashing, mount operations or codec work inside the writer transaction.
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err := input.requireTx(ctx, s, tx, q, lease); err != nil {
		return err
	}
	a := stage.artifact
	id, now := store.NewID(), time.Now().UTC()
	key := sourceStillPrefix + a.storage
	result, err := tx.ExecContext(ctx, `INSERT INTO media_variants
 (id,revision_id,preset_key,preset_version,storage_path,mime,size_bytes,sha256,width,height,status,created_at)
 VALUES(?,?,?,?,?,?,?,?,?,?,'ready',?) ON CONFLICT(revision_id,preset_key,preset_version) DO NOTHING`,
		id, a.revision, a.preset, a.presetVersion, key, a.mime, a.size, a.hash, a.width, a.height, now.UnixMilli())
	if err != nil {
		return err
	}
	inserted, err := result.RowsAffected()
	if err != nil {
		return err
	}
	if inserted == 0 {
		// Never repurpose a legacy cache record, retired row or different output.
		var exact bool
		err := tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM media_variants
 WHERE revision_id=? AND preset_key=? AND preset_version=? AND storage_path=? AND mime=?
 AND size_bytes=? AND sha256=? AND width=? AND height=? AND duration_ms IS NULL AND status='ready')`,
			a.revision, a.preset, a.presetVersion, key, a.mime, a.size, a.hash, a.width, a.height).Scan(&exact)
		if err != nil {
			return err
		}
		if !exact {
			return ErrVariantUnavailable
		}
	} else {
		detail := map[string]any{"id": id, "media_id": input.snapshot.mediaID, "revision_id": a.revision, "preset_key": a.preset, "preset_version": a.presetVersion}
		if err := store.Change(ctx, tx, "system", "media_variant", id, "upsert", 1, detail, now); err != nil {
			return err
		}
		if err := store.Audit(ctx, tx, "", "still_variant_ready", "media_variant", id, detail, now); err != nil {
			return err
		}
	}
	job, err := q.RequireLeaseTx(ctx, tx, lease)
	if err != nil {
		return err
	}
	counts := job.Counts
	counts.Done++
	counts.Total = counts.Done
	if inserted == 0 {
		counts.Skipped++
	} else {
		counts.Succeeded++
	}
	if _, err := q.ProgressTx(ctx, tx, lease, counts, true); err != nil {
		return err
	}
	if err := input.requireTx(ctx, s, tx, q, lease); err != nil {
		return err
	}
	completed, err := q.CompleteTx(ctx, tx, lease)
	if err != nil {
		return err
	}
	if completed.Status != "succeeded" {
		return jobs.ErrProgress
	}
	return tx.Commit()
}

// The caller checks session, scope and media access before and after this I/O.
// Revalidate the source privately; the original descriptor is never returned.
func (s *Service) openSourceVariant(ctx context.Context, state variantContentState, canonical string) (*Content, error) {
	snap := state.source
	configured := s.sources[snap.sourceName]
	input, err := openStillInputFile(ctx, snap, configured, sandbox.StillInputBytes)
	if err != nil {
		return nil, err
	}
	defer input.close()
	gallery, info, recheck, err := openObservedGallery(ctx, input.root, configured.Path, input.rootInfo)
	if err != nil {
		return nil, err
	}
	defer gallery.Close()
	if info.Mode().Perm() != 0o500 || os.Geteuid() == 0 {
		return nil, ErrImageStorageLayout
	}
	if err := s.checkImageMounts(ctx, snap, input.root, gallery, false); err != nil {
		return nil, err
	}
	open := func() (*os.File, error) {
		variants, _, err := openObservedImageDirectory(gallery, "variants", input.rootInfo)
		if err != nil {
			return nil, err
		}
		defer variants.Close()
		parent, err := sourceVariantParent(variants, input.rootInfo, canonical, false)
		if err != nil {
			return nil, err
		}
		defer parent.Close()
		name := path.Base(canonical)
		listed, err := parent.Lstat(name)
		if err != nil || !artifactTempPrivate(listed, input.rootInfo, false) || listed.Size() != state.size {
			return nil, ErrVariantUnavailable
		}
		file, err := openArtifactAt(parent, name, os.O_RDONLY|unix.O_NONBLOCK, 0)
		if err != nil {
			return nil, err
		}
		opened, err := file.Stat()
		if err != nil || !artifactTempPrivate(opened, input.rootInfo, false) || !sameContentInfo(listed, opened) {
			file.Close()
			return nil, ErrVariantUnavailable
		}
		return file, nil
	}
	file, err := open()
	if err != nil {
		return nil, err
	}
	keep := false
	defer func() {
		if !keep {
			file.Close()
		}
	}()
	stat, err := file.Stat()
	if err != nil || stat.Size() != state.size || !artifactTempPrivate(stat, input.rootInfo, false) {
		return nil, ErrVariantUnavailable
	}
	name := baseName(state.name)
	content := &Content{MIME: state.contentType, Filename: strings.TrimSuffix(name, path.Ext(name)) + ".webp", ETag: `"sha256-` + state.hash + `"`, Size: state.size, file: file, info: stat, ctx: ctx, singleLinkOnly: true}
	if err := content.verifyDigest(state.hash); err != nil {
		return nil, err
	}
	if err := recheck(ctx); err != nil {
		return nil, err
	}
	if err := stillRootCurrent(input, configured); err != nil {
		return nil, err
	}
	marker, err := readStillMarker(ctx, input.root, configured.Marker)
	if err != nil || stillFileStamp(marker) != stillFileStamp(input.markerInfo) {
		return nil, ErrVariantUnavailable
	}
	named, err := open()
	if err != nil {
		return nil, err
	}
	defer named.Close()
	current, err := named.Stat()
	if err != nil || !content.sameInfo(current) {
		return nil, ErrVariantUnavailable
	}
	keep = true
	return content, nil
}
