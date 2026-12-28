//go:build linux && (amd64 || arm64)

package media

import (
	"bytes"
	"context"
	"crypto/sha256"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"syscall"

	"golang.org/x/sys/unix"
)

// This read-only observation is not authority to write. In particular, mountinfo
// cannot prove hidden backing aliases, remote filesystem behavior or future mount
// stability. A publisher needs its own stricter, retained filesystem boundary.
func openObservedGallery(ctx context.Context, root *os.Root, sourcePath string, sourceInfo fs.FileInfo) (*os.Root, fs.FileInfo, func(context.Context) error, error) {
	gallery, info, err := openObservedImageDirectory(root, ".gallerygo", sourceInfo)
	if err == nil {
		check := func(ctx context.Context) error {
			if err := ctx.Err(); err != nil {
				return err
			}
			current, observed, err := openObservedImageDirectory(root, ".gallerygo", sourceInfo)
			if err != nil {
				return ErrImageStorageLayout
			}
			same := os.SameFile(info, observed)
			closeErr := current.Close()
			if !same || closeErr != nil {
				return ErrImageStorageLayout
			}
			return nil
		}
		return gallery, info, check, nil
	}

	// Crossing this one fixed component is allowed only after the observed mount
	// identity is shown to be the represented source-local subtree. No writes or
	// directory creation occur in this path.
	gallery, info, galleryID, err := openObservedMountedGallery(root, sourceInfo)
	if err != nil {
		return nil, nil, nil, ErrImageStorageLayout
	}
	keep := false
	defer func() {
		if !keep {
			gallery.Close()
		}
	}()
	sourceID, err := observedImageRootIdentity(root)
	if err != nil || sourceID.mountID == galleryID.mountID {
		return nil, nil, nil, ErrImageStorageLayout
	}
	mountData, err := artifactMountData(ctx)
	if err != nil {
		return nil, nil, nil, ErrImageStorageLayout
	}
	mounts, err := readArtifactMounts(bytes.NewReader(mountData))
	if err != nil || validateObservedGalleryMount(mounts, sourcePath, sourceID, galleryID) != nil {
		return nil, nil, nil, ErrImageStorageLayout
	}
	fingerprint := sha256.Sum256(mountData)
	check := func(ctx context.Context) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		currentSource, sourceErr := observedImageRootIdentity(root)
		currentPinned, pinnedErr := observedImageRootIdentity(gallery)
		if sourceErr != nil || pinnedErr != nil || currentSource != sourceID || currentPinned != galleryID {
			return ErrImageStorageLayout
		}
		current, observed, currentID, err := openObservedMountedGallery(root, sourceInfo)
		if err != nil {
			return ErrImageStorageLayout
		}
		same := currentID == galleryID && os.SameFile(info, observed)
		closeErr := current.Close()
		if !same || closeErr != nil {
			return ErrImageStorageLayout
		}
		currentData, err := artifactMountData(ctx)
		if err != nil || sha256.Sum256(currentData) != fingerprint {
			return ErrImageStorageLayout
		}
		return ctx.Err()
	}
	if err := check(ctx); err != nil {
		return nil, nil, nil, err
	}
	keep = true
	return gallery, info, check, nil
}

func observedImageRootIdentity(root *os.Root) (artifactDirectoryIdentity, error) {
	file, err := root.Open(".")
	if err != nil {
		return artifactDirectoryIdentity{}, err
	}
	defer file.Close()
	return artifactDirectoryIdentityForFD(int(file.Fd()))
}

// A nested bind can keep its top level non-writable. Only the two leaf
// directories need owner write permission. Keep observing legacy 0700 layouts.
func privateMountedGallery(info, source fs.FileInfo) bool {
	if artifactTempPrivate(info, source, true) {
		return true
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	root, rootOK := source.Sys().(*syscall.Stat_t)
	return ok && rootOK && stat.Dev == root.Dev && stat.Uid == uint32(os.Geteuid()) && info.Mode() == os.ModeDir|0o500
}

func openObservedMountedGallery(root *os.Root, sourceInfo fs.FileInfo) (*os.Root, fs.FileInfo, artifactDirectoryIdentity, error) {
	listed, err := root.Lstat(".gallerygo")
	if err != nil || !privateMountedGallery(listed, sourceInfo) {
		return nil, nil, artifactDirectoryIdentity{}, ErrImageStorageLayout
	}
	parent, err := root.Open(".")
	if err != nil {
		return nil, nil, artifactDirectoryIdentity{}, ErrImageStorageLayout
	}
	defer parent.Close()
	how := unix.OpenHow{
		Flags:   uint64(unix.O_RDONLY | unix.O_DIRECTORY | unix.O_CLOEXEC | unix.O_NOFOLLOW),
		Resolve: unix.RESOLVE_BENEATH | unix.RESOLVE_NO_SYMLINKS | unix.RESOLVE_NO_MAGICLINKS,
	}
	fd, err := unix.Openat2(int(parent.Fd()), ".gallerygo", &how)
	if err != nil {
		return nil, nil, artifactDirectoryIdentity{}, ErrImageStorageLayout
	}
	file := os.NewFile(uintptr(fd), "observed image directory")
	defer file.Close()
	opened, err := file.Stat()
	if err != nil || !os.SameFile(listed, opened) || !privateMountedGallery(opened, sourceInfo) {
		return nil, nil, artifactDirectoryIdentity{}, ErrImageStorageLayout
	}
	identity, err := artifactDirectoryIdentityForFD(fd)
	if err != nil {
		return nil, nil, artifactDirectoryIdentity{}, ErrImageStorageLayout
	}
	child, err := os.OpenRoot(fmt.Sprintf("/proc/self/fd/%d", fd))
	if err != nil {
		return nil, nil, artifactDirectoryIdentity{}, ErrImageStorageLayout
	}
	current, err := child.Stat(".")
	if err != nil || !os.SameFile(opened, current) || !privateMountedGallery(current, sourceInfo) {
		child.Close()
		return nil, nil, artifactDirectoryIdentity{}, ErrImageStorageLayout
	}
	return child, current, identity, nil
}

// Compare only identities represented by the current mount namespace. This is a
// conservative read-only observation, not proof against hidden backing aliases.
func validateObservedGalleryMount(mounts map[uint64]artifactMount, sourcePath string, source, gallery artifactDirectoryIdentity) error {
	galleryPath := filepath.Join(sourcePath, ".gallerygo")
	if source.mountID == gallery.mountID || artifactObservedMount(mounts, sourcePath, source) != nil || artifactObservedMount(mounts, galleryPath, gallery) != nil {
		return ErrImageStorageLayout
	}
	sourceMount, sourceBacking, err := artifactMountLocation(mounts, source.mountID, sourcePath)
	if err != nil {
		return ErrImageStorageLayout
	}
	galleryMount, galleryBacking, err := artifactMountLocation(mounts, gallery.mountID, galleryPath)
	if err != nil || galleryMount.point != galleryPath || sourceMount.device != galleryMount.device || sourceMount.filesystem != galleryMount.filesystem || galleryBacking != filepath.Join(sourceBacking, ".gallerygo") {
		return ErrImageStorageLayout
	}
	count := 0
	for _, mount := range mounts {
		if mount.point == galleryPath {
			count++
		}
	}
	if count != 1 {
		return ErrImageStorageLayout
	}
	return nil
}
