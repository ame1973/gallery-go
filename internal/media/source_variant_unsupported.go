//go:build !linux || (!amd64 && !arm64)

package media

import (
	"context"

	"gallerygo/internal/jobs"
)

func (s *Service) publishPreparedStill(context.Context, *jobs.Queue, jobs.Lease, *preparedStillInput) error {
	return ErrImageStorageUnsupported
}

func (s *Service) openSourceVariant(context.Context, variantContentState, string) (*Content, error) {
	return nil, ErrVariantUnavailable
}
