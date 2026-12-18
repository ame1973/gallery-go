//go:build linux && (amd64 || arm64)

package media

import (
	"io/fs"
	"syscall"
)

// A link count greater than one cannot distinguish ordinary source aliases from
// a hard link to the private artifact tree. Missing stat evidence fails closed.
func singleLinkSource(info fs.FileInfo) bool {
	if info == nil || !info.Mode().IsRegular() {
		return false
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	return ok && stat.Nlink == 1
}
