//go:build linux && (amd64 || arm64)

package sourcefs

import (
	"errors"
	"os"

	"golang.org/x/sys/unix"
)

// OpenNoFollow pins a previously resolved source name without symlink or mount
// crossings. Only read-only opens are allowed. Unsupported kernels fail closed.
func OpenNoFollow(root *os.Root, name string, flags int) (*os.File, error) {
	if root == nil || (name != "." && !ValidRelative(name)) || flags & ^(unix.O_NONBLOCK|unix.O_DIRECTORY) != 0 {
		return nil, ErrUnsafe
	}
	if IsReserved(name) {
		return nil, ErrReserved
	}
	directory, err := root.Open(".")
	if err != nil {
		return nil, err
	}
	defer directory.Close()
	how := unix.OpenHow{
		Flags:   uint64(flags | unix.O_CLOEXEC),
		Resolve: unix.RESOLVE_BENEATH | unix.RESOLVE_NO_MAGICLINKS | unix.RESOLVE_NO_SYMLINKS | unix.RESOLVE_NO_XDEV,
	}
	fd, err := unix.Openat2(int(directory.Fd()), name, &how)
	if err != nil {
		if errors.Is(err, unix.ELOOP) {
			return nil, ErrChanged
		}
		if errors.Is(err, unix.EXDEV) || errors.Is(err, unix.ENOSYS) || errors.Is(err, unix.EINVAL) || errors.Is(err, unix.E2BIG) || errors.Is(err, unix.EPERM) {
			return nil, ErrUnsafe
		}
		return nil, err
	}
	return os.NewFile(uintptr(fd), "confined source entry"), nil
}

// OpenFileNoFollow is nonblocking so a FIFO cannot hang before mode validation.
func OpenFileNoFollow(root *os.Root, name string) (*os.File, error) {
	return OpenNoFollow(root, name, unix.O_NONBLOCK)
}
