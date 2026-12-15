package integration

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

func TestGoToolchainConfigurationIsConsistent(t *testing.T) {
	read := func(name string) string {
		t.Helper()
		data, err := os.ReadFile(filepath.Join("../..", name))
		if err != nil {
			t.Fatal(err)
		}
		return string(data)
	}
	version := strings.TrimSpace(read(".go-version"))
	if !regexp.MustCompile(`^[0-9]+\.[0-9]+\.[0-9]+$`).MatchString(version) {
		t.Fatalf("invalid Go version pin %q", version)
	}
	module := regexp.MustCompile(`(?m)^go ([0-9]+\.[0-9]+\.[0-9]+)$`).FindAllStringSubmatch(read("go.mod"), -1)
	if len(module) != 1 || module[0][1] != version {
		t.Fatalf("go.mod and .go-version disagree: %v, %q", module, version)
	}
	image := regexp.MustCompile(`(?m)^FROM golang:([0-9]+\.[0-9]+\.[0-9]+)-bookworm@sha256:([0-9a-f]{64}) AS backend$`).FindAllStringSubmatch(read("deploy/Dockerfile"), -1)
	if len(image) != 1 || image[0][1] != version {
		t.Fatalf("backend image and .go-version disagree: %v, %q", image, version)
	}
	if !strings.Contains(read(".github/workflows/ci.yaml"), "go-version-file: go.mod") {
		t.Fatal("CI does not select its Go toolchain from go.mod")
	}
}
