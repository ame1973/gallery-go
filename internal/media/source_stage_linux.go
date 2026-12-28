//go:build linux && (amd64 || arm64)

package media

import (
	"bytes"
	"context"
	"errors"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"strings"

	"gallerygo/internal/jobs"

	"golang.org/x/sys/unix"
)

// A staged file is private, not READY. Keep the shared directory lock through
// the final lease-fenced transaction. No cache maintenance protocol owns it.
type stagedSourceStill struct {
	artifact stillArtifact
	gallery  *os.Root
	lock     *os.File
	check    func(context.Context) error
}

func (stage *stagedSourceStill) Close() error {
	return errors.Join(stage.lock.Close(), stage.gallery.Close())
}

// Only support local filesystems with a dedicated read-only source and an
// exactly matching nested bind. A successful doctor observation is not enough.
func (s *Service) checkImageMounts(ctx context.Context, snap stillInputSnapshot, root, gallery *os.Root, writing bool) error {
	sourcePath := snap.rootPath
	for _, item := range []struct {
		dir    *os.Root
		source bool
	}{{root, true}, {gallery, false}} {
		fd, err := item.dir.Open(".")
		if err != nil {
			return ErrImageStorageLayout
		}
		var stat unix.Statfs_t
		err = unix.Fstatfs(int(fd.Fd()), &stat)
		fd.Close()
		if err != nil || !localArtifactFilesystem(stat.Type) {
			return ErrImageStorageLayout
		}
		readOnly := stat.Flags&unix.ST_RDONLY != 0
		if (item.source && !readOnly) || (!item.source && writing && readOnly) {
			return ErrImageStorageLayout
		}
	}
	src, err := observedImageRootIdentity(root)
	if err != nil {
		return ErrImageStorageLayout
	}
	named, err := artifactSourceDirectory(sourcePath)
	if err != nil || named != src {
		return ErrImageStorageLayout
	}
	dest, err := observedImageRootIdentity(gallery)
	if err != nil {
		return ErrImageStorageLayout
	}
	data, err := artifactMountData(ctx)
	if err != nil {
		return err
	}
	mounts, err := readArtifactMounts(bytes.NewReader(data))
	if err != nil || validateObservedGalleryMount(mounts, sourcePath, src, dest) != nil || mounts[src.mountID].point != sourcePath {
		return ErrImageStorageLayout
	}
	galleryPath := filepath.Join(sourcePath, ".gallerygo")
	for id, mount := range mounts {
		if id != src.mountID && id != dest.mountID && (mount.point == sourcePath || strings.HasPrefix(mount.point, sourcePath+"/")) {
			return ErrImageStorageLayout
		}
	}
	// Refuse represented aliases via other configured sources or the cache.
	separate := func(other string) bool {
		id, err := artifactSourceDirectory(other)
		if err != nil || artifactObservedMount(mounts, other, id) != nil {
			return false
		}
		overlap, err := artifactMountSourceOverlap(mounts, dest.mountID, galleryPath, id.mountID, other)
		return err == nil && !overlap
	}
	for name, other := range s.sources {
		if name != snap.sourceName && !separate(other.Path) {
			return ErrImageStorageLayout
		}
	}
	if s.cacheRoot != "" && !separate(s.cacheRoot) {
		return ErrImageStorageLayout
	}
	return ctx.Err()
}

// Walk only a validated VariantPath below a pre-existing private variants
// directory. Never create a missing storage root, follow a link or cross mounts.
func sourceVariantParent(variants *os.Root, device fs.FileInfo, storage string, create bool) (*os.Root, error) {
	relative, ok := strings.CutPrefix(storage, "variants/")
	if !ok || !localPath(relative) {
		return nil, ErrVariantUnavailable
	}
	current, err := variants.OpenRoot(".")
	if err != nil {
		return nil, err
	}
	for _, name := range strings.Split(path.Dir(relative), "/") {
		if !localPath(name) {
			current.Close()
			return nil, ErrVariantUnavailable
		}
		if create {
			if err := current.Mkdir(name, 0o700); err != nil && !errors.Is(err, os.ErrExist) {
				current.Close()
				return nil, err
			}
			parent, err := current.Open(".")
			if err == nil {
				err = parent.Sync()
				parent.Close()
			}
			if err != nil {
				current.Close()
				return nil, err
			}
		}
		next, _, err := openObservedImageDirectory(current, name, device)
		current.Close()
		if err != nil {
			return nil, err
		}
		current = next
	}
	return current, nil
}

func (s *Service) stagePreparedStill(ctx context.Context, q *jobs.Queue, lease jobs.Lease, input *preparedStillInput) (*stagedSourceStill, error) {
	artifact, data, err := s.renderPreparedStill(ctx, q, lease, input)
	if err != nil {
		return nil, err
	}
	device := input.input.rootInfo
	gallery, info, recheck, err := openObservedGallery(ctx, input.input.root, input.snapshot.rootPath, device)
	if err != nil {
		return nil, err
	}
	keep := false
	defer func() {
		if !keep {
			gallery.Close()
		}
	}()
	if info.Mode().Perm() != 0o500 || os.Geteuid() == 0 {
		return nil, ErrImageStorageLayout
	}
	if err := s.checkImageMounts(ctx, input.snapshot, input.input.root, gallery, true); err != nil {
		return nil, err
	}
	lock, err := gallery.Open(".")
	if err != nil {
		return nil, ErrImageStorageLayout
	}
	defer func() {
		if !keep {
			lock.Close()
		}
	}()
	if err := unix.Flock(int(lock.Fd()), unix.LOCK_SH|unix.LOCK_NB); err != nil {
		return nil, ErrImageStorageLayout
	}
	tmp, tmpInfo, err := openObservedImageDirectory(gallery, "tmp", device)
	if err != nil {
		return nil, err
	}
	defer tmp.Close()
	variants, variantsInfo, err := openObservedImageDirectory(gallery, "variants", device)
	if err != nil {
		return nil, err
	}
	defer variants.Close()
	if os.SameFile(tmpInfo, variantsInfo) {
		return nil, ErrImageStorageLayout
	}
	check := func(ctx context.Context) error {
		if err := input.recheck(ctx, s, q, lease); err != nil {
			return err
		}
		if err := recheck(ctx); err != nil {
			return err
		}
		current, err := lock.Stat()
		if err != nil || !os.SameFile(info, current) || current.Mode() != info.Mode() {
			return ErrImageStorageLayout
		}
		if err := s.checkImageMounts(ctx, input.snapshot, input.input.root, gallery, true); err != nil {
			return err
		}
		for name, expected := range map[string]fs.FileInfo{"tmp": tmpInfo, "variants": variantsInfo} {
			dir, actual, err := openObservedImageDirectory(gallery, name, device)
			if err != nil {
				return err
			}
			dir.Close()
			if !os.SameFile(expected, actual) {
				return ErrImageStorageLayout
			}
		}
		return ctx.Err()
	}
	if err := check(ctx); err != nil {
		return nil, err
	}
	destination, err := sourceVariantParent(variants, device, artifact.storage, true)
	if err != nil {
		return nil, ErrImageStorageLayout
	}
	defer destination.Close()
	target, err := destination.Stat(".")
	if err != nil {
		return nil, ErrImageStorageLayout
	}
	checkTarget := func(ctx context.Context, verify bool) error {
		if err := check(ctx); err != nil {
			return err
		}
		base, _, err := openObservedImageDirectory(gallery, "variants", device)
		if err != nil {
			return err
		}
		defer base.Close()
		parent, err := sourceVariantParent(base, device, artifact.storage, false)
		if err != nil {
			return ErrImageStorageLayout
		}
		defer parent.Close()
		current, err := parent.Stat(".")
		if err != nil || !os.SameFile(target, current) {
			return ErrImageStorageLayout
		}
		if verify {
			return verifyArtifactFile(ctx, parent, device, path.Base(artifact.storage), artifact)
		}
		return ctx.Err()
	}
	if err := installStillFile(ctx, tmp, destination, device, artifact, data, func() error { return checkTarget(ctx, false) }); err != nil {
		return nil, err
	}
	if err := checkTarget(ctx, true); err != nil {
		return nil, err
	}
	keep = true
	return &stagedSourceStill{artifact, gallery, lock, func(ctx context.Context) error { return checkTarget(ctx, true) }}, nil
}
