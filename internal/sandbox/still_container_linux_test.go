//go:build linux && (amd64 || arm64)

package sandbox

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"hash/crc32"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"golang.org/x/image/webp"
)

// The test decodes only tiny, locally generated fixtures with a test-only Go
// decoder. Production never decodes untrusted inputs in the server process.
func TestStillRendererContainerPixelsAndOrientation(t *testing.T) {
	if os.Getenv("GALLERYGO_TEST_STILL_RENDER") != "1" {
		t.Skip("requires the isolated container renderer")
	}
	pin, err := StillSignature(t.Context())
	if err != nil {
		t.Fatal("fixed still renderer cannot be pinned", err)
	}
	colors := []color.NRGBA{{R: 240, G: 10, B: 10, A: 255}, {R: 10, G: 240, B: 10, A: 255}, {R: 10, G: 10, B: 240, A: 255}, {R: 240, G: 240, B: 10, A: 255}}
	images := []struct {
		name         string
		encode       func(*bytes.Buffer, image.Image) error
		orientations []int
	}{
		{"png", func(out *bytes.Buffer, img image.Image) error { return png.Encode(out, img) }, []int{1, 2, 3, 4, 5, 6, 7, 8}},
		{"jpeg", func(out *bytes.Buffer, img image.Image) error {
			return jpeg.Encode(out, img, &jpeg.Options{Quality: 95})
		}, []int{1, 6}},
	}
	want := map[int][4]int{
		1: {0, 1, 2, 3}, 2: {1, 0, 3, 2}, 3: {3, 2, 1, 0}, 4: {2, 3, 0, 1},
		5: {0, 2, 1, 3}, 6: {2, 0, 3, 1}, 7: {3, 1, 2, 0}, 8: {1, 3, 0, 2},
	}
	for _, sample := range images {
		t.Run(sample.name, func(t *testing.T) {
			img := image.NewNRGBA(image.Rect(0, 0, 64, 48))
			for y := 0; y < 48; y++ {
				for x := 0; x < 64; x++ {
					index := 0
					if x >= 32 {
						index++
					}
					if y >= 24 {
						index += 2
					}
					img.SetNRGBA(x, y, colors[index])
				}
			}
			var encoded bytes.Buffer
			if err := sample.encode(&encoded, img); err != nil {
				t.Fatal(err)
			}
			inputBytes := encoded.Bytes()
			if sample.name == "png" {
				inputBytes = insertPNGText(t, inputBytes, "private-metadata-canary")
			}
			for _, orientation := range sample.orientations {
				spec := StillSpec{Width: 64, Height: 48, Orientation: orientation, Preset: "thumb_320"}
				output := renderFixture(t, pin, inputBytes, spec)
				if bytes.Contains(output, []byte("private-metadata-canary")) {
					t.Fatal("private metadata was copied")
				}
				width, height, _, err := losslessWebPInfo(output)
				if err != nil {
					t.Fatal("invalid output container", err)
				}
				if orientation < 5 && (width != 64 || height != 48) || orientation >= 5 && (width != 48 || height != 64) {
					t.Fatalf("wrong orientation dimensions %d: %dx%d", orientation, width, height)
				}
				pixels, err := webp.Decode(bytes.NewReader(output))
				if err != nil || pixels.Bounds().Dx() != width || pixels.Bounds().Dy() != height {
					t.Fatal("test-only WebP decoding failed", err)
				}
				corners := []image.Point{{X: 0, Y: 0}, {X: width - 1, Y: 0}, {X: 0, Y: height - 1}, {X: width - 1, Y: height - 1}}
				for index, position := range corners {
					got := color.NRGBAModel.Convert(pixels.At(position.X, position.Y)).(color.NRGBA)
					closest, distance := -1, int(^uint(0)>>1)
					for candidate, expected := range colors {
						dr, dg, db := int(got.R)-int(expected.R), int(got.G)-int(expected.G), int(got.B)-int(expected.B)
						if d := dr*dr + dg*dg + db*db; d < distance {
							closest, distance = candidate, d
						}
					}
					if closest != want[orientation][index] {
						t.Fatalf("orientation=%d corner=%d got=%v", orientation, index, got)
					}
				}
			}
		})
	}
}

func TestStillRendererContainerDeniesOtherAuthorities(t *testing.T) {
	if os.Getenv("GALLERYGO_TEST_STILL_RENDER") != "1" {
		t.Skip("requires the isolated container renderer")
	}
	input := probeInput(t)
	outside := filepath.Join(t.TempDir(), "outside-canary")
	if err := os.WriteFile(outside, []byte("private sibling canary"), 0o600); err != nil {
		t.Fatal(err)
	}
	binary, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(input.Name(), 0o600); err != nil {
		t.Fatal(err)
	}
	command := exec.CommandContext(t.Context(), binary, "__sandbox-still-self-test", outside, "assert")
	command.ExtraFiles = []*os.File{input}
	command.Env = childEnvironment
	if output, err := command.CombinedOutput(); err != nil {
		t.Fatalf("actual still-profile confinement assertions failed: %v\n%s", err, output)
	}
	data, err := os.ReadFile(outside)
	if err != nil || string(data) != "private sibling canary" {
		t.Fatal("sandbox changed sibling canary", err)
	}
}

func TestStillRendererContainerScalesPresetDimensions(t *testing.T) {
	if os.Getenv("GALLERYGO_TEST_STILL_RENDER") != "1" {
		t.Skip("requires the isolated container renderer")
	}
	pin, err := StillSignature(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	tests := []struct {
		name                  string
		width, height         int
		orientation           int
		preset                string
		wantWidth, wantHeight int
	}{
		{"thumbnail", 480, 240, 1, "thumb_320", 320, 160},
		{"thumbnail-rotated", 480, 240, 6, "thumb_320", 160, 320},
		{"medium-thin", 721, 2, 1, "thumb_720", 720, 2},
		{"display-thin-rotated", 1921, 2, 6, "display_1920", 2, 1920},
		{"no-upscale", 24, 12, 1, "display_1920", 24, 12},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			img := image.NewNRGBA(image.Rect(0, 0, test.width, test.height))
			for y := 0; y < test.height; y++ {
				for x := 0; x < test.width; x++ {
					img.SetNRGBA(x, y, color.NRGBA{R: uint8(x % 251), G: uint8(y % 251), B: 42, A: 255})
				}
			}
			var encoded bytes.Buffer
			if err := png.Encode(&encoded, img); err != nil {
				t.Fatal(err)
			}
			output := renderFixture(t, pin, encoded.Bytes(), StillSpec{int64(test.width), int64(test.height), test.orientation, test.preset})
			width, height, _, err := losslessWebPInfo(output)
			if err != nil || width != test.wantWidth || height != test.wantHeight {
				t.Fatalf("unexpected scaled size %dx%d, want %dx%d: %v", width, height, test.wantWidth, test.wantHeight, err)
			}
		})
	}
}

func TestStillRendererContainerRejectsInvalidInputAndPreservesAlpha(t *testing.T) {
	if os.Getenv("GALLERYGO_TEST_STILL_RENDER") != "1" {
		t.Skip("requires the isolated container renderer")
	}
	pin, err := StillSignature(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	img := image.NewNRGBA(image.Rect(0, 0, 16, 12))
	for y := 0; y < 12; y++ {
		for x := 0; x < 16; x++ {
			img.SetNRGBA(x, y, color.NRGBA{R: 200, G: 30, B: 10, A: uint8(x * 17)})
		}
	}
	var encoded bytes.Buffer
	if err := png.Encode(&encoded, img); err != nil {
		t.Fatal(err)
	}
	output := renderFixture(t, pin, encoded.Bytes(), StillSpec{16, 12, 1, "thumb_320"})
	width, height, alpha, err := losslessWebPInfo(output)
	if err != nil || width != 16 || height != 12 || !alpha {
		t.Fatal("lossless output does not declare source alpha", width, height, alpha, err)
	}
	pixels, err := webp.Decode(bytes.NewReader(output))
	if err != nil {
		t.Fatal("test-only WebP decoding failed", err)
	}
	for x := 0; x < 16; x++ {
		got := color.NRGBAModel.Convert(pixels.At(x, 0)).(color.NRGBA)
		if got.A != uint8(x*17) {
			t.Fatalf("alpha changed at x=%d: got %d, want %d", x, got.A, x*17)
		}
	}
	for _, sample := range []struct {
		name string
		data []byte
		spec StillSpec
	}{
		{"truncated PNG", []byte{137, 80, 78, 71, 13, 10, 26, 10}, StillSpec{16, 12, 1, "thumb_320"}},
		{"unsupported format", []byte("GIF89a not a supported still"), StillSpec{16, 12, 1, "thumb_320"}},
		{"wrong width", encoded.Bytes(), StillSpec{15, 12, 1, "thumb_320"}},
		{"wrong height", encoded.Bytes(), StillSpec{16, 13, 1, "thumb_320"}},
	} {
		t.Run(sample.name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "input")
			if err := os.WriteFile(path, sample.data, 0o400); err != nil {
				t.Fatal(err)
			}
			file, err := os.Open(path)
			if err != nil {
				t.Fatal(err)
			}
			defer file.Close()
			if data, err := RenderStill(t.Context(), file, pin, sample.spec); !errors.Is(err, ErrInput) || len(data) != 0 {
				t.Fatal("invalid input produced render output", len(data), err)
			}
		})
	}
	t.Run("runtime pin mismatch", func(t *testing.T) {
		path := filepath.Join(t.TempDir(), "input")
		if err := os.WriteFile(path, encoded.Bytes(), 0o400); err != nil {
			t.Fatal(err)
		}
		file, err := os.Open(path)
		if err != nil {
			t.Fatal(err)
		}
		defer file.Close()
		wrong := strings.Repeat("0", 64)
		if wrong == pin {
			wrong = strings.Repeat("1", 64)
		}
		if data, err := RenderStill(t.Context(), file, wrong, StillSpec{16, 12, 1, "thumb_320"}); !errors.Is(err, ErrRuntimeChanged) || len(data) != 0 {
			t.Fatal("changed runtime pin produced render output", len(data), err)
		}
	})
}

func renderFixture(t *testing.T, pin string, source []byte, spec StillSpec) []byte {
	t.Helper()
	path := filepath.Join(t.TempDir(), "fixture")
	if err := os.WriteFile(path, source, 0o400); err != nil {
		t.Fatal(err)
	}
	before, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	input, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer input.Close()
	output, err := RenderStill(t.Context(), input, pin, spec)
	if err != nil {
		t.Fatal("sandboxed still renderer failed", err)
	}
	after, err := os.Stat(path)
	if err != nil || !os.SameFile(before, after) || before.Mode() != after.Mode() || before.Size() != after.Size() || !before.ModTime().Equal(after.ModTime()) {
		t.Fatal("renderer changed original metadata", err)
	}
	if current, err := os.ReadFile(path); err != nil || !bytes.Equal(current, source) {
		t.Fatal("renderer changed original bytes", err)
	}
	return output
}

func losslessWebPInfo(data []byte) (int, int, bool, error) {
	if len(data) < 25 || string(data[:4]) != "RIFF" || string(data[8:12]) != "WEBP" || int(binary.LittleEndian.Uint32(data[4:8]))+8 != len(data) {
		return 0, 0, false, errors.New("bad RIFF")
	}
	for offset := 12; offset+8 <= len(data); {
		length := int(binary.LittleEndian.Uint32(data[offset+4 : offset+8]))
		start := offset + 8
		if length > len(data)-start {
			return 0, 0, false, errors.New("bad extent")
		}
		if string(data[offset:offset+4]) == "VP8L" && length >= 5 && data[start] == 0x2f {
			bits := binary.LittleEndian.Uint32(data[start+1 : start+5])
			return int(bits&0x3fff) + 1, int((bits>>14)&0x3fff) + 1, bits&(1<<28) != 0, nil
		}
		offset = start + length + length%2
	}
	return 0, 0, false, errors.New("missing lossless frame")
}

func insertPNGText(t *testing.T, data []byte, value string) []byte {
	t.Helper()
	if len(data) < 12 || string(data[len(data)-8:len(data)-4]) != "IEND" {
		t.Fatal("invalid generated PNG")
	}
	payload := append([]byte("Description\x00"), []byte(value)...)
	chunk := make([]byte, 12+len(payload))
	binary.BigEndian.PutUint32(chunk[:4], uint32(len(payload)))
	copy(chunk[4:8], "tEXt")
	copy(chunk[8:], payload)
	binary.BigEndian.PutUint32(chunk[8+len(payload):], crc32.ChecksumIEEE(chunk[4:8+len(payload)]))
	out := append([]byte{}, data[:len(data)-12]...)
	out = append(out, chunk...)
	return append(out, data[len(data)-12:]...)
}

// Emits only a generated, non-sensitive fixture for independent browser pixel checks.
func TestStillRendererContainerEmitAlphaFixture(t *testing.T) {
	if os.Getenv("GALLERYGO_TEST_STILL_RENDER") != "1" || os.Getenv("GALLERYGO_EMIT_ALPHA_FIXTURE") != "1" {
		t.Skip("requires an explicit isolated-container alpha fixture request")
	}
	pin, err := StillSignature(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	img := image.NewNRGBA(image.Rect(0, 0, 4, 1))
	for x, alpha := range []uint8{0, 64, 128, 255} {
		img.SetNRGBA(x, 0, color.NRGBA{R: 200, G: 30, B: 10, A: alpha})
	}
	var encoded bytes.Buffer
	if err := png.Encode(&encoded, img); err != nil {
		t.Fatal(err)
	}
	output := renderFixture(t, pin, encoded.Bytes(), StillSpec{4, 1, 1, "thumb_320"})
	fmt.Printf("STILL_ALPHA_WEBP=%s\n", base64.StdEncoding.EncodeToString(output))
}
