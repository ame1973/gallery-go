//go:build !linux || (!amd64 && !arm64)

package media

import "io/fs"

// Confined source opens are unavailable on these platforms; never fall back.
func singleLinkSource(_ fs.FileInfo) bool { return false }
