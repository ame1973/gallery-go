package testbudget

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestRoutineTestEntrypointsLimitConcurrencyAndLargeFixtures(t *testing.T) {
	root := filepath.Join("..", "..")
	for _, file := range []struct {
		name    string
		phrases []string
	}{
		{"Makefile", []string{
			"GOMAXPROCS=2 GALLERYGO_ENABLE_LARGE_TESTS=0 go test -p 1",
			"GALLERYGO_ENABLE_LARGE_TESTS=0 pnpm test",
			"search-conformance: require-large",
			"views-load: require-large",
			"favorite-delete-load: require-large",
			"search-candidates-load: require-large",
			"search-dirty-load: require-large",
			"search-backfill-load: require-large",
			"search-maintenance-load: require-large",
		}},
		{"web/vite.config.ts", []string{"maxWorkers: 1"}},
		{"playwright.config.ts", []string{"workers: 1"}},
		{"playwright.search.config.ts", []string{"workers: 1"}},
		{".github/workflows/ci.yaml", []string{"GOMAXPROCS=2 GALLERYGO_ENABLE_LARGE_TESTS=0 go test -p 1"}},
		{"web/src/features/player/order.test.ts", []string{"GALLERYGO_ENABLE_LARGE_TESTS", "checkSnapshot(128)"}},
		{"web/src/lib/search-scalar.test.ts", []string{"GALLERYGO_ENABLE_LARGE_TESTS", "GALLERYGO_SEARCH_SCALAR_CHECK"}},
		{"web/src/lib/search-differential.test.ts", []string{"GALLERYGO_ENABLE_LARGE_TESTS", "GALLERYGO_SEARCH_CORPUS"}},
		{"tests/search-browser/conformance.spec.ts", []string{"test.skip(", "GALLERYGO_ENABLE_LARGE_TESTS"}},
		{"tests/searchconformance/run.py", []string{"GALLERYGO_ENABLE_LARGE_TESTS", "tempfile.mkdtemp"}},
	} {
		data, err := os.ReadFile(filepath.Join(root, file.name))
		if err != nil {
			t.Fatal(err)
		}
		for _, phrase := range file.phrases {
			if !strings.Contains(string(data), phrase) {
				t.Errorf("%s does not contain resource guard %q", file.name, phrase)
			}
		}
		if file.name == "Makefile" {
			checkMakeTargets(t, string(data))
		}
	}
}

func checkMakeTargets(t *testing.T, data string) {
	t.Helper()
	seen := map[string]bool{"test": false, "check": false, "quick-check": false}
	current := ""
	for _, line := range strings.Split(data, "\n") {
		if !strings.HasPrefix(line, "\t") && strings.HasSuffix(line, ":") {
			current = strings.TrimSuffix(line, ":")
		}
		if _, tracked := seen[current]; !tracked {
			continue
		}
		if strings.HasPrefix(line, "\t") && strings.Contains(line, "go test ") {
			seen[current] = true
			if !strings.Contains(line, "GOMAXPROCS=2") || !strings.Contains(line, "GALLERYGO_ENABLE_LARGE_TESTS=0") || !strings.Contains(line, "-p 1") {
				t.Errorf("%s does not bound Go test execution: %s", current, line)
			}
		}
		if strings.TrimSpace(line) == "pnpm test" {
			t.Errorf("%s permits inherited large-test opt-in for the frontend", current)
		}
	}
	for target, found := range seen {
		if !found {
			t.Errorf("%s has no Go test command", target)
		}
	}
}
