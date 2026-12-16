package search

import (
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"fmt"
	"testing"
	"unicode/utf8"

	"gallerygo/internal/testbudget"
)

// The digest was generated with the original Unicode 15 implementation. It
// binds every valid scalar's result and error code, including later assignments.
func TestNormalizeEveryScalarMatchesPinnedUnicode15Digest(t *testing.T) {
	testbudget.RequireLarge(t)
	digest := sha256.New()
	var header [9]byte
	for character := rune(0); character <= utf8.MaxRune; character++ {
		if !utf8.ValidRune(character) {
			continue
		}
		normalized, err := Normalize(string(character))
		var code byte
		switch {
		case err == nil:
		case errors.Is(err, ErrTextInvalid):
			code = 1
		case errors.Is(err, ErrTextLimit):
			code = 2
		default:
			t.Fatalf("normalization failed for %U: %v", character, err)
		}
		binary.LittleEndian.PutUint32(header[:4], uint32(character))
		header[4] = code
		binary.LittleEndian.PutUint32(header[5:], uint32(len(normalized)))
		digest.Write(header[:])
		digest.Write([]byte(normalized))
	}
	if got := fmt.Sprintf("%x", digest.Sum(nil)); got != pinnedProfile.ScalarHash {
		t.Fatalf("Unicode 15 scalar digest changed: %s", got)
	}
}
