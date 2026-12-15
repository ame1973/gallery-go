//go:build linux && (amd64 || arm64)

package scanner

import (
	"errors"
	"os"
	"path/filepath"
	"testing"

	"golang.org/x/sys/unix"
)

func TestInventoryOpenRefusesUnresolvedSymlinks(t *testing.T) {
	root := walkRoot(t)
	writeInput(t, root, "Album/original.png", []byte("original"))
	if err := os.Symlink("Album/original.png", filepath.Join(root.Path, "file-link")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("Album", filepath.Join(root.Path, "directory-link")); err != nil {
		t.Fatal(err)
	}
	confined, err := os.OpenRoot(root.Path)
	if err != nil {
		t.Fatal(err)
	}
	defer confined.Close()
	for _, name := range []string{"file-link", "directory-link/original.png"} {
		file, err := openInventoryFile(confined, name, os.O_RDONLY|unix.O_NONBLOCK)
		if file != nil {
			file.Close()
		}
		if !errors.Is(err, ErrChanged) {
			t.Fatalf("unresolved symlink %s was opened: %v", name, err)
		}
	}
	for _, attempt := range []struct {
		name  string
		flags int
	}{
		{"../outside", os.O_RDONLY},
		{"/absolute", os.O_RDONLY},
		{"Album/original.png", os.O_WRONLY},
		{"Album/original.png", os.O_RDWR},
		{"Album/original.png", os.O_RDONLY | os.O_TRUNC},
		{"new", os.O_CREATE},
		{"Album/original.png", unix.O_PATH},
	} {
		opened, err := openInventoryFile(confined, attempt.name, attempt.flags)
		if opened != nil {
			opened.Close()
		}
		if !errors.Is(err, ErrUnsafeEntry) {
			t.Fatalf("unsafe inventory open was accepted: %+v %v", attempt, err)
		}
	}
	file, err := openInventoryFile(confined, "Album/original.png", os.O_RDONLY|unix.O_NONBLOCK)
	if err != nil {
		t.Fatal(err)
	}
	file.Close()
}

func TestInventoryOpenRefusesAnExistingNestedProcMount(t *testing.T) {
	var rootStat, procStat unix.Statx_t
	mask := uint32(unix.STATX_MNT_ID)
	if err := unix.Statx(unix.AT_FDCWD, "/", 0, int(mask), &rootStat); err != nil || rootStat.Mask&mask == 0 {
		t.Skip("mount IDs are not available for a non-destructive proc mount check")
	}
	if err := unix.Statx(unix.AT_FDCWD, "/proc", 0, int(mask), &procStat); err != nil || procStat.Mask&mask == 0 || rootStat.Mnt_id == procStat.Mnt_id {
		t.Skip("a separate proc mount is not present")
	}
	root, err := os.OpenRoot("/")
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	file, err := openInventoryFile(root, "proc", os.O_RDONLY|unix.O_DIRECTORY|unix.O_NONBLOCK)
	if file != nil {
		file.Close()
	}
	if !errors.Is(err, ErrUnsafeEntry) {
		t.Fatalf("nested mount was opened: %v", err)
	}
}
