//go:build !linux || (!amd64 && !arm64)

package sourcefs

import "os"

// No weaker fallback is used when a race-safe confined source open is unavailable.
func OpenNoFollow(_ *os.Root, _ string, _ int) (*os.File, error) {
	return nil, ErrUnsafe
}

func OpenFileNoFollow(_ *os.Root, _ string) (*os.File, error) {
	return nil, ErrUnsafe
}
