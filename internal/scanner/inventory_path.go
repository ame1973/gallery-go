package scanner

import (
	"context"
	"errors"
	"os"
	"path"
	"strings"
)

const reservedSourceDirectory = ".gallerygo"
const maxInventorySymlinks = 40

var errReservedSourcePath = errors.New("path belongs to the source's reserved artifact directory")

func reservedSourcePath(name string) bool {
	return name == reservedSourceDirectory || strings.HasPrefix(name, reservedSourceDirectory+"/")
}

func validInventoryScope(name string) bool {
	return name == "." || (validRelative(name) && !reservedSourcePath(name))
}

// resolveInventoryPath resolves confined relative symlinks without reading their
// targets. A later no-symlink open must pin the resolved name before any content
// is read: this string alone is not a capability or a race-free filesystem check.
func resolveInventoryPath(ctx context.Context, root *os.Root, name string) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	if root == nil {
		return "", ErrUnsafeEntry
	}
	if name == "." {
		return name, nil
	}
	if !validRelative(name) {
		return "", ErrUnsafeEntry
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
				return "", ErrUnsafeEntry
			}
			resolved = resolved[:len(resolved)-1]
			continue
		}
		candidate := path.Join(append(resolved, component)...)
		if !validRelative(candidate) {
			return "", ErrUnsafeEntry
		}
		if reservedSourcePath(candidate) {
			return "", errReservedSourcePath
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
		if links > maxInventorySymlinks {
			return "", ErrLimit
		}
		target, err := root.Readlink(candidate)
		if err != nil {
			return "", err
		}
		if target == "" || len(target) > maxRelativePath || path.IsAbs(target) || strings.ContainsAny(target, "\\\x00") {
			return "", ErrUnsafeEntry
		}
		// Expand each component before applying '..': an intermediate component
		// can itself be a symlink or the reserved directory.
		remaining = append(strings.Split(target, "/"), remaining...)
	}
	if len(resolved) == 0 {
		return ".", nil
	}
	return path.Join(resolved...), nil
}
