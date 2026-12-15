// Package sourcefs resolves read-only source paths without entering GalleryGo's
// reserved artifact tree. Resolution alone is not a race-free capability: callers
// must follow it with a no-symlink open relative to the same pinned root.
package sourcefs

import (
	"context"
	"errors"
	"io/fs"
	"os"
	"path"
	"strings"
)

const (
	ReservedDirectory = ".gallerygo"
	MaxRelativePath   = 4096
	MaxSymlinks       = 40
)

var (
	ErrReserved = errors.New("path belongs to the source's reserved artifact directory")
	ErrUnsafe   = errors.New("unsafe or unsupported source entry")
	ErrChanged  = errors.New("source entry changed during confined resolution")
	ErrCycle    = errors.New("source symlink cycle detected")
	ErrLimit    = errors.New("source symlink limit exceeded")
)

func ValidRelative(name string) bool {
	return name != "." && len(name) <= MaxRelativePath && fs.ValidPath(name) && !strings.ContainsAny(name, "\\\x00")
}

func IsReserved(name string) bool {
	return name == ReservedDirectory || strings.HasPrefix(name, ReservedDirectory+"/")
}

// Resolve expands confined relative symlinks component by component. It rejects
// the reserved root even when a later '..' would otherwise clean it away.
func Resolve(ctx context.Context, root *os.Root, name string) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	if root == nil {
		return "", ErrUnsafe
	}
	if name == "." {
		return name, nil
	}
	if !ValidRelative(name) {
		return "", ErrUnsafe
	}
	remaining := strings.Split(name, "/")
	var resolved []string
	links := 0
	visited := make(map[string]bool)
	for len(remaining) != 0 {
		if err := ctx.Err(); err != nil {
			return "", err
		}
		component := remaining[0]
		remaining = remaining[1:]
		if component == "" || component == "." {
			continue
		}
		if component == ".." {
			if len(resolved) == 0 {
				return "", ErrUnsafe
			}
			resolved = resolved[:len(resolved)-1]
			continue
		}
		candidate := path.Join(append(resolved, component)...)
		if !ValidRelative(candidate) {
			return "", ErrUnsafe
		}
		if IsReserved(candidate) {
			return "", ErrReserved
		}
		info, err := root.Lstat(candidate)
		if err != nil {
			return "", err
		}
		if info.Mode()&os.ModeSymlink == 0 {
			resolved = append(resolved, component)
			continue
		}
		state := candidate + "\x00" + strings.Join(remaining, "/")
		if visited[state] {
			return "", ErrCycle
		}
		visited[state] = true
		links++
		if links > MaxSymlinks {
			return "", ErrLimit
		}
		target, err := root.Readlink(candidate)
		if err != nil {
			return "", err
		}
		if target == "" || len(target) > MaxRelativePath || path.IsAbs(target) || strings.ContainsAny(target, "\\\x00") {
			return "", ErrUnsafe
		}
		remaining = append(strings.Split(target, "/"), remaining...)
	}
	if len(resolved) == 0 {
		return ".", nil
	}
	return path.Join(resolved...), nil
}
