package media

import (
	"context"

	"gallerygo/internal/jobs"
	"gallerygo/internal/sandbox"
)

// renderPreparedStill produces bounded bytes only. It does not stage files,
// publish READY, advance a job, or bypass the source-local storage decision.
// The caller must keep the input capsule and live lease through publication.
func (s *Service) renderPreparedStill(ctx context.Context, q *jobs.Queue, lease jobs.Lease, input *preparedStillInput) (stillArtifact, []byte, error) {
	if input == nil || input.input == nil || input.input.file == nil ||
		input.inspection.Status != "ok" || input.inspection.Kind != "image" ||
		(input.inspection.MIME != "image/jpeg" && input.inspection.MIME != "image/png") ||
		input.inspection.Width == nil || input.inspection.Height == nil ||
		input.inspection.Animated == nil || *input.inspection.Animated ||
		input.inspection.FrameCount == nil || *input.inspection.FrameCount != 1 ||
		input.snapshot.size > sandbox.StillInputBytes {
		return stillArtifact{}, nil, errStillInput
	}
	orientation := int64(1)
	if input.inspection.Orientation != nil {
		orientation = *input.inspection.Orientation
	}
	spec := sandbox.StillSpec{Width: *input.inspection.Width, Height: *input.inspection.Height, Orientation: int(orientation), Preset: input.preset}
	pin, err := sandbox.StillSignature(ctx)
	if err != nil {
		return stillArtifact{}, nil, err
	}
	if err := input.recheck(ctx, s, q, lease); err != nil {
		return stillArtifact{}, nil, err
	}
	data, err := sandbox.RenderStill(ctx, input.input.file, pin, spec)
	if err != nil {
		return stillArtifact{}, nil, err
	}
	artifact, err := validateStillArtifact(ctx, input.snapshot.revision, input.preset, input.inspection, data)
	if err != nil {
		return stillArtifact{}, nil, err
	}
	if err := input.recheck(ctx, s, q, lease); err != nil {
		return stillArtifact{}, nil, err
	}
	return artifact, data, nil
}
