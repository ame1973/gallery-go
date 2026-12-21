//go:build linux && (amd64 || arm64)

package media

import (
	"bytes"
	"errors"
	"os"
	"testing"

	"gallerygo/internal/sandbox"
)

func TestStillRenderRejectsUnprovenInputsWithoutPublishing(t *testing.T) {
	f := newStillInputFixture(t)
	before := inputMutationCounts(t, f.db)
	prepared, err := f.prepare(t)
	if err != nil {
		t.Fatal(err)
	}
	defer prepared.Close()
	animated := true
	frames := int64(2)
	for name, mutate := range map[string]func(*preparedStillInput){
		"wrong status":      func(value *preparedStillInput) { value.inspection.Status = "invalid" },
		"wrong kind":        func(value *preparedStillInput) { value.inspection.Kind = "video" },
		"unsupported mime":  func(value *preparedStillInput) { value.inspection.MIME = "image/gif" },
		"missing width":     func(value *preparedStillInput) { value.inspection.Width = nil },
		"missing height":    func(value *preparedStillInput) { value.inspection.Height = nil },
		"unknown animation": func(value *preparedStillInput) { value.inspection.Animated = nil },
		"animated":          func(value *preparedStillInput) { value.inspection.Animated = &animated },
		"unknown frames":    func(value *preparedStillInput) { value.inspection.FrameCount = nil },
		"multiple frames":   func(value *preparedStillInput) { value.inspection.FrameCount = &frames },
		"oversized source":  func(value *preparedStillInput) { value.snapshot.size = sandbox.StillInputBytes + 1 },
	} {
		t.Run(name, func(t *testing.T) {
			invalid := *prepared
			mutate(&invalid)
			artifact, data, err := f.svc.renderPreparedStill(t.Context(), f.queue, f.lease, &invalid)
			if !errors.Is(err, errStillInput) || artifact != (stillArtifact{}) || len(data) != 0 {
				t.Fatal("unproven source was rendered", artifact, len(data), err)
			}
		})
	}
	if artifact, data, err := f.svc.renderPreparedStill(t.Context(), f.queue, f.lease, nil); !errors.Is(err, errStillInput) || artifact != (stillArtifact{}) || len(data) != 0 {
		t.Fatal("missing source capsule was rendered", err)
	}
	if inputMutationCounts(t, f.db) != before {
		t.Fatal("failed rendering changed publication or job state")
	}
	if got, err := os.ReadFile(f.file); err != nil || !bytes.Equal(got, f.data) {
		t.Fatal("failed rendering modified the original", err)
	}
}

func TestPreparedStillRendersInContainerWithoutPublishing(t *testing.T) {
	if os.Getenv("GALLERYGO_TEST_STILL_RENDER") != "1" {
		t.Skip("requires the isolated container renderer")
	}
	f := newStillInputFixture(t)
	before := inputMutationCounts(t, f.db)
	original, err := os.Stat(f.file)
	if err != nil {
		t.Fatal(err)
	}
	prepared, err := f.prepare(t)
	if err != nil {
		t.Fatal(err)
	}
	defer prepared.Close()
	artifact, data, err := f.svc.renderPreparedStill(t.Context(), f.queue, f.lease, prepared)
	if err != nil || artifact.mime != "image/webp" || artifact.width != 3 || artifact.height != 2 || artifact.size != int64(len(data)) {
		t.Fatal("prepared source was not rendered and validated", artifact, err)
	}
	if inputMutationCounts(t, f.db) != before {
		t.Fatal("renderer published READY, job progress, or business state")
	}
	if _, err := f.db.ExecContext(t.Context(), `UPDATE jobs SET lease_expires_at=0 WHERE id=?`, f.lease.Job.ID); err != nil {
		t.Fatal(err)
	}
	artifact, data, err = f.svc.renderPreparedStill(t.Context(), f.queue, f.lease, prepared)
	if err == nil || artifact != (stillArtifact{}) || len(data) != 0 {
		t.Fatal("renderer accepted an expired prepared lease", artifact, len(data), err)
	}
	if inputMutationCounts(t, f.db) != before {
		t.Fatal("expired render published READY, job progress, or business state")
	}
	after, err := os.Stat(f.file)
	if err != nil || !os.SameFile(original, after) || original.Mode() != after.Mode() || original.Size() != after.Size() || !original.ModTime().Equal(after.ModTime()) {
		t.Fatal("renderer modified original metadata", err)
	}
	if got, err := os.ReadFile(f.file); err != nil || !bytes.Equal(got, f.data) {
		t.Fatal("renderer modified original bytes", err)
	}
}
