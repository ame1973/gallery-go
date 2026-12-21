package sandbox

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestStillSpecIsFiniteAndRejectsUntrustedRecipes(t *testing.T) {
	for _, value := range []struct {
		spec StillSpec
		want int64
	}{
		{StillSpec{1, 1, 1, "thumb_320"}, 1 << 20},
		{StillSpec{4000, 2000, 8, "thumb_720"}, 4 << 20},
		{StillSpec{3000, 4000, 6, "display_1920"}, 8 << 20},
	} {
		got, err := value.spec.outputLimit()
		if err != nil || got != value.want {
			t.Fatal("valid still recipe rejected", value, got, err)
		}
	}
	for _, spec := range []StillSpec{
		{}, {0, 1, 1, "thumb_320"}, {1, 0, 1, "thumb_320"},
		{-1, 1, 1, "thumb_320"}, {StillMaxAxis + 1, 1, 1, "thumb_320"},
		{10000, 10000, 1, "thumb_320"}, {1, 1, 0, "thumb_320"},
		{1, 1, 9, "thumb_320"}, {1, 1, 1, ""},
		{1, 1, 1, "thumb_320/../../tmp"}, {1, 1, 1, "display_1920;sh"},
	} {
		if _, err := spec.outputLimit(); !errors.Is(err, ErrInput) {
			t.Fatal("invalid still recipe accepted", spec, err)
		}
		if _, err := RenderStill(t.Context(), nil, "", spec); !errors.Is(err, ErrInput) {
			t.Fatal("invalid still request reached a codec", spec, err)
		}
	}
}

func TestStillRenderRejectsCancellationAndInvalidPins(t *testing.T) {
	path := filepath.Join(t.TempDir(), "input")
	if err := os.WriteFile(path, []byte("small test input"), 0o400); err != nil {
		t.Fatal(err)
	}
	input, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer input.Close()
	spec := StillSpec{Width: 1, Height: 1, Orientation: 1, Preset: "thumb_320"}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := RenderStill(ctx, input, strings.Repeat("0", 64), spec); !errors.Is(err, context.Canceled) {
		t.Fatal("cancelled render started", err)
	}
	for _, pin := range []string{"", "not-a-pin", strings.Repeat("A", 64)} {
		if _, err := RenderStill(t.Context(), input, pin, spec); !errors.Is(err, ErrUnavailable) {
			t.Fatal("invalid runtime pin accepted", pin, err)
		}
	}
}

func TestStillPrivateChildRejectsPathsAndInvalidBudgets(t *testing.T) {
	binary, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	pin := strings.Repeat("0", 64)
	for _, args := range [][]string{
		{StillRenderCommand},
		{StillRenderCommand, "/private/path"},
		{StillRenderCommand, "536870912", "10", "67108864", pin, "1", "1", "1", "/private/path"},
		{StillRenderCommand, "536870912", "10", "67108864", pin, "0", "1", "1", "thumb_320"},
		{StillRenderCommand, "536870912", "10", "67108864", pin, "1", "1", "9", "thumb_320"},
		{StillRenderCommand, "1073741824", "10", "67108864", pin, "1", "1", "1", "thumb_320"},
		{StillRenderCommand, "536870912", "10", "67108864", pin, "1", "1", "1", "thumb_320", "/private/path"},
	} {
		output, err := exec.CommandContext(t.Context(), binary, args...).CombinedOutput()
		if err == nil || strings.Contains(string(output), "/private/path") {
			t.Fatal("private child accepted invalid authority or disclosed a path", args, string(output), err)
		}
	}
}
