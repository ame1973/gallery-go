package media

import "errors"

// These errors describe only a coarse public cause. They never expose source
// paths, marker names, permissions, or syscall details.
var (
	ErrImageStorageSource      = errors.New("source or marker is unavailable")
	ErrImageStorageLayout      = errors.New("source-local image storage layout is unavailable")
	ErrImageStorageUnsupported = errors.New("source-local image layout observation is unsupported")
)
