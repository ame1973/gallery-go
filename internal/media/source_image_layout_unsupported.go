//go:build !linux || (!amd64 && !arm64)

package media

import "context"

// No layout is reported observed when a confined open is unavailable.
func CheckImageStorageLayout(ctx context.Context, _ SourceRoot) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	return ErrImageStorageUnsupported
}
