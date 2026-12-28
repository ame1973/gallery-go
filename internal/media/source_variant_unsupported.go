//go:build !linux || (!amd64 && !arm64)

package media

import "context"

func (s *Service) openSourceVariant(context.Context, variantContentState, string) (*Content, error) {
	return nil, ErrVariantUnavailable
}
