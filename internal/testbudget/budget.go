// Package testbudget keeps resource-intensive test fixtures opt-in.
package testbudget

import (
	"os"
	"testing"
)

const largeEnvironment = "GALLERYGO_ENABLE_LARGE_TESTS"

// LargeEnabled requires an explicit opt-in and never overrides go test -short.
func LargeEnabled() bool {
	return !testing.Short() && os.Getenv(largeEnvironment) == "1"
}

// RequireLarge skips a test before it constructs an oversized fixture.
func RequireLarge(t testing.TB) {
	t.Helper()
	if !LargeEnabled() {
		t.Skip("large test deferred; omit -short and explicitly set GALLERYGO_ENABLE_LARGE_TESTS=1")
	}
}
