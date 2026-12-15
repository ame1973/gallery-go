//go:build !linux || (!amd64 && !arm64)

package scanner

import "os"

// There is no race-safe source-artifact exclusion fallback on unsupported hosts.
func openInventoryFile(_ *os.Root, _ string, _ int) (*os.File, error) {
	return nil, ErrUnsafeEntry
}
