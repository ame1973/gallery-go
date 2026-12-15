//go:build linux && (amd64 || arm64)

package scanner

import (
	"errors"
	"os"

	"golang.org/x/sys/unix"
)

// openInventoryFile refuses symlinks and nested mount crossings after lexical
// resolution. Unsupported kernels fail closed rather than using a racy fallback.
func openInventoryFile(root *os.Root, name string, flags int) (*os.File, error) {
	if root == nil || (name != "." && !validRelative(name)) || flags & ^(unix.O_NONBLOCK|unix.O_DIRECTORY) != 0 {
		return nil, ErrUnsafeEntry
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
			return nil, ErrUnsafeEntry
		}
		return nil, err
	}
	return os.NewFile(uintptr(fd), "confined inventory entry"), nil
}
