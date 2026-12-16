.PHONY: require-large build test check quick-check fmt dev api e2e views-load favorite-delete-load search-conformance search-candidates-load search-dirty-load search-backfill-load search-maintenance-load

build:
	pnpm build
	go build -trimpath -o bin/gallerygo ./cmd/gallerygo

test:
	@printf "%s\n" "Resource-bounded tests: large fixtures are deferred."
	GOMAXPROCS=2 GALLERYGO_ENABLE_LARGE_TESTS=0 go test -p 1 -timeout=15m ./...
	GALLERYGO_ENABLE_LARGE_TESTS=0 pnpm test

check:
	@printf "%s\n" "Resource-bounded checks defer large fixtures; this is not a full release gate."
	python3 -I tests/integration/repository_hygiene.py
	GOMAXPROCS=2 go vet -p 1 ./...
	# Keep production-strength bcrypt and avoid overlapping isolated package binaries.
	GOMAXPROCS=2 GALLERYGO_ENABLE_LARGE_TESTS=0 go test -p 1 -timeout=15m -race -cover ./...
	test -z "$$(gofmt -l cmd internal migrations contracts)"
	pnpm test:toolchain
	pnpm api:check
	pnpm typecheck
	pnpm lint
	pnpm format:check
	GALLERYGO_ENABLE_LARGE_TESTS=0 pnpm test
	pnpm build

quick-check:
	@printf '%s\n' 'Quick check: large fixtures, race and coverage are deferred.'
	python3 -I tests/integration/repository_hygiene.py
	GOMAXPROCS=2 go vet -p 1 ./...
	CGO_ENABLED=0 GOMAXPROCS=2 GALLERYGO_ENABLE_LARGE_TESTS=0 go test -p 1 -count=1 -timeout=15m -skip '^(TestRandomAlbums100KEnforcesVisibilityWithinMetadataDeadline|TestAlbumSelection100KUsesExistingSelectiveIndexesBeforeBoundedCards|TestFavoriteSubtree100KUsesIndexedBoundedPages)$$' ./...
	test -z "$$(gofmt -l cmd internal migrations contracts tests/integration/home_random_scale_test.go tests/integration/favorite_folder_scale_test.go tests/integration/favorite_folder_selection_test.go tests/integration/favorite_subtree_scale_test.go)"
	pnpm test:toolchain
	pnpm api:check
	pnpm typecheck
	pnpm lint
	pnpm format:check
	GALLERYGO_ENABLE_LARGE_TESTS=0 pnpm test
	pnpm build

fmt:
	gofmt -w cmd internal migrations contracts
	pnpm format

dev:
	pnpm dev

api:
	pnpm api:lint
	pnpm api:generate

e2e:
	pnpm build
	pnpm test:e2e

require-large:
	@test "$${GALLERYGO_ENABLE_LARGE_TESTS:-0}" = 1 || (printf "%s\n" "Large tests are deferred; explicit GALLERYGO_ENABLE_LARGE_TESTS=1 is required." >&2; exit 1)

search-conformance: require-large
	python3 -I tests/searchconformance/run.py

# Synthetic lower bound only; this does not exercise ACL, ranking or an API.
search-candidates-load: require-large
	go test -p 1 -count=3 -timeout=15m -race -tags=search_candidate_probe ./internal/search -run '^TestLiteralCandidates100KAdversarialProbe$$' -v

# Synthetic SQLite writer probe; this does not exercise a scanner or search API.
search-dirty-load: require-large
	go test -p 1 -count=3 -timeout=15m -race -tags=search_dirty_load ./internal/search -run '^TestMediaDirty100K(Write|SparseMaintenance)Probe$$' -v

# Synthetic scheduling probe; this does not exercise a worker or search API.
search-backfill-load: require-large
	go test -p 1 -count=3 -timeout=15m -race -tags=search_backfill_load ./internal/search -run '^TestMediaBackfill100KProbe$$' -v

# Synthetic filename-index worker and concurrent SQLite writer, not a search API.
# Each fresh process keeps the unchanged 15-minute per-binary test budget.
search-maintenance-load: require-large
	go test -p 1 -count=1 -timeout=15m -race -tags=search_maintenance_load ./internal/search -run '^TestMediaMaintenance100KProbe$$' -v
	go test -p 1 -count=1 -timeout=15m -race -tags=search_maintenance_load ./internal/search -run '^TestMediaMaintenance100KProbe$$' -v
	go test -p 1 -count=1 -timeout=15m -race -tags=search_maintenance_load ./internal/search -run '^TestMediaMaintenance100KProbe$$' -v

# Host-dependent production-deadline load checks use only isolated test databases.
views-load: require-large
	CGO_ENABLED=0 go test -p 1 -count=1 -timeout=5m -tags=album_views_load ./tests/integration ./cmd/gallerygo -run '^(TestAlbumViewsAccountDelete100KMeetsMetadataDeadline|TestAlbumViewsAndRatingsAccountDelete100KMeetsMetadataDeadline|TestAlbumRatingsOnlyAccountDelete100KMeetsMetadataDeadline|TestCompiledAlbumViewsAccountDelete100K)$$' -v

favorite-delete-load: require-large
	CGO_ENABLED=0 go test -p 1 -count=1 -timeout=15m -tags=favorite_delete_load ./tests/integration ./cmd/gallerygo -run '^(TestFavoriteCollectionDelete(100KMeetsMetadataDeadline|SparseSubtreeAt100K)|TestCompiledFavoriteDelete100K)$$' -v
