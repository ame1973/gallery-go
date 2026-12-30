# GalleryGo

GalleryGo is a self-hosted private gallery deployed with [Docker Compose](deploy/readme.md).
You can run it on a development machine or a server with compatible Linux containers
and storage mounts. The [1.0 local preview](docs/1.0-preview.md)
lets you scan a small JPEG/PNG collection, browse albums and share them with
selected accounts. Originals stay read-only. The optional container worker writes
previews into each source's private `.gallerygo/` tree, not the metadata volume.

**Development status:** the [Docker preview checks](docs/1.0-preview.md#check-a-docker-installation)
cover the first-album workflow, access controls, failure handling, recovery and
local storage. They do not establish [production readiness](docs/1.0-preview.md#why-this-is-still-a-preview).
The existing API remains at `/api/v2`.
Database migrations, health checks, one-time administrator bootstrap, session-based login,
password changes, session management, and three-language account pages work.
Administrative account/session/audit, group grants, authorized metadata, source
configuration/reachability, protected media GET/HEAD/Range, durable scan enqueue,
and job/attempt/per-entry diagnostic history plus cancel/retry APIs are available.
Embedded/standalone scan workers can
publish read-only inventories, native JPEG/PNG/GIF/WebP dimensions, whitelisted
JPEG/PNG/WebP EXIF orientation/explicitly zoned capture time normalized to milliseconds,
and bounded GIF/APNG/WebP frame/cycle/loop metadata. With a trusted system FFprobe
and mandatory Linux isolation they also publish MP4/MOV/MKV/WebM codec, dimensions,
declared duration, orthogonal display transforms and explicitly zoned creation
metadata. The same sandbox also cross-checks bounded AVIF primary-item/sequence
metadata with ordered transforms, EXIF and declared image timing/plays. An additional
fixed libvips header profile supports generic-brand/grid AVIF stills, HEVC-coded
HEIF/HEIC primary still/grid metadata and controlled classic TIFF first-page
dimensions/EXIF. TIFF document pages do not fabricate image
animation. GPS/raw tags
are not exposed and unknown timing stays null. See
[media metadata](docs/media.md). Album-media pages support SQL-indexed kind/capture
selection and ID/capture keysets; see [selection rules](docs/media.md#album-media-selection).
A basic three-language album, people, and media-metadata browser is available; ready image
previews appear only when a protected variant exists. Media details prefer a ready
display variant, while gallery cards prefer thumbnails. Full home/management screens,
playback, and offline downloads are still being built.
Do not expose this build to the Internet or connect sensitive media yet.

**Local preview only:** with Linux containers, the [opt-in Compose setup](deploy/readme.md#compose-preview-example)
lets scans queue a thumbnail and display WebP for each eligible JPEG/PNG. Check
**Jobs** for image preview results separately from scan completion, then reload
the album. This is off by default. Temporary files and outputs stay in the
owning source's `.gallerygo/tmp/` and `.gallerygo/variants/`. The scanner excludes
that source-root tree and confined symlinks into it. The separate `cache_root`
is never a fallback for missing source-local images.
Previously indexed direct `.gallerygo/` album/media paths are hidden from normal
reads. Original downloads, preview reads and static-image preparation reject symlinks
into that tree and originals with a link count other than one. **Upgrade note:**
after migrations `0037` and `0038`, run a full scan of every source. Old indexed
albums, people and source-entry media, including READY listings, are hidden until
verified. Migration `0041` [withholds old separate-cache images](docs/media.md#private-source-local-staging)
even after rescanning. It does not remove the files or affect source-local WebPs.
An album containing only unverified hard links can remain hidden after a scan.
Do not remove links or clear verification flags. Keep old indexes, journals and
backups private. The [tested upgrade paths](docs/1.0-preview.md#upgrading-an-existing-development-installation)
do not establish the provenance of all historical data or retract prior client copies.

**Authentication upgrade:** Run migrations through `0041` before starting the
new server. Use an HTTPS cookie jar. A lone legacy credential is accepted, but
login and password changes now issue a distinct name per credential. A delayed
logout expires only its own credential. Preserve all cookie fields separately,
including `Set-Cookie` on errors. Forward `X-GalleryGo-Session-Cookie`,
`X-GalleryGo-Logout-Receipt` and `X-GalleryGo-Logout-Confirmed` unchanged.
[Check the proxy](deploy/readme.md#check-the-https-proxy-before-signing-in)
before entering credentials.

- A logout marker blocks sessions reserved before logout, including a password
  rotation delivered later. The [web sign-in form](docs/authentication.md#decision-prepare-the-sign-in-form-before-submission)
  now establishes this order before submission. Reload the form after 15 minutes,
  a server restart or a sign-out. With a logout marker, sessions from `0039` or
  earlier require a fresh sign-in.
- A conflict marker blocks access even if only one of the conflicting credentials
  remains. Follow [conflict recovery](docs/authentication.md#remembering-multiple-credentials):
  close all tabs for the site, clear **all** its cookies together and sign in
  explicitly. Clearing cookies does not revoke server sessions.
- If a sign-in or password change cannot be confirmed, use **Check current
  session** before repeating it. After signing out, use **Check again** if the
  check fails. This repeats the read, not the logout. A sign-in form alone does
  not prove that the browser is signed out.

**Known limits:** Cooperating tabs recheck identity and use Web Locks where
available. Clients must compare the displayed account, scope and session with
the CSRF response before writing. Protected transactions recheck authorization.
Browser preview URLs also check account, scope and revision, but those extra
checks do not apply if all three parameters are removed. A missed identity
change, lost marker or delayed login from a client omitting `intent` can still
leave an unintended session. Server expiry also depends on a reliable clock and durable
revocation. See [authentication limitations](docs/authentication.md#known-limitations)
and [why this is still a preview](docs/1.0-preview.md#why-this-is-still-a-preview).

## Requirements

For deployment, use Docker Engine with the Compose plugin and a private local
volume for SQLite WAL and the cache. Follow the [container setup](#container-deployment)
for permissions, source mounts and HTTPS. The image includes the isolated JPEG/PNG
preview helper; preview jobs are opt-in. The build stages supply the toolchains.

For native development and tests, the repository pins:

- Go **1.27.5** (`.go-version`; also the minimum version in `go.mod`)
- Node.js **26.15.0** (`.nvmrc` and `package.json`)
- pnpm **11.25.0** (`package.json`)

SQLite and FTS5 are included through a CGo-free Go driver. No external database,
Redis, account service, or CDN is required. Frontend fonts are served locally.
Keep SQLite and the private cache off SMB/NFS mounts in both setups.

## Local build and run

These native commands are for development. Use [Docker](#container-deployment) for deployment.

Ensure `go version` reports Go 1.27.5 or newer. If Go is installed in
`/usr/local/go` but is not on your shell's `PATH`, run
`export PATH=/usr/local/go/bin:$PATH` first. This does not change your system Go
installation or shell configuration. Use Node.js 26.15.0 and pnpm 11.25.0; if you
manage Node with nvm, run `nvm use` from the repository root to select `.nvmrc`.

Run from the repository root:

```sh
pnpm install --frozen-lockfile
make build
cp config.example.yaml config.yaml
./bin/gallerygo migrate --config config.yaml
./bin/gallerygo bootstrap-admin --config config.yaml --username owner
./bin/gallerygo doctor --config config.yaml
./bin/gallerygo serve --config config.yaml
```

Open `http://127.0.0.1:8080/status` for the non-sensitive connection check.
For login, put a trusted TLS reverse proxy in front of port 8080 and use the exact
HTTPS `base_url` (default `https://localhost:8443`). A local Caddy example is in
[deploy/Caddyfile](deploy/Caddyfile); certificate trust instructions are in
[deploy/readme.md](deploy/readme.md). Before signing in, run the
[credential-free HTTPS proxy check](deploy/readme.md#check-the-https-proxy-before-signing-in).
Do not disable Secure cookies or Origin checks.

Administrators can create active regular users under **Accounts**; these users
start without library grants or original-download permission. Account details also
let administrators confirm disabling or re-enabling regular users and allow or revoke
their original-download permission. Originals can include private location data;
re-enabling can restore access through retained group memberships, so review them first. Use **Groups → Set up
access** to manage a group membership and add a library grant as separate steps; see
[docs/access.md](docs/access.md).

At `/login`, enter the bootstrapped account credentials. `/settings/security` lets
you change your password, inspect active sessions, revoke another session with a
confirmation dialog, and sign out. A password change rotates the current session
and signs out other sessions. The language selector supports English, Traditional
Chinese, and Simplified Chinese. `/status` remains available without signing in.

Open `/albums` or choose **Albums** from the account page to browse currently
visible albums, filter by [favorite status](docs/favorites.md#in-the-album-browser),
select a supported order, and move through bounded server pages.
Open an album to see its media items and any ready, session-protected image
previews. Choose **Add to favorites** to save an unfiled favorite, or **Remove
from favorites** to clear it and any collection assignment for your account.
Choose [**Collections**](docs/favorites.md#your-collections) to list or create
personal top-level folders. Open a folder to see its albums or choose **Rename collection**.
**Delete collection** also removes all its subfolders. Review whether to keep their
favorites unfiled or remove them, including favorites for albums no longer visible.
Neither choice deletes original files.
To browse across folders, choose **All favorites**; to see favorites outside folders,
choose **Unfiled favorites**. On a favorited album, choose **Move favorite**,
select a folder or **Unfiled**, then choose **Save move**.
Choose an item to inspect its indexed dimensions, codec, capture time,
orientation, and available timing information. Unknown values remain unknown;
previews are limited to the current revision and never substitute an original.
With explicit original-download permission, choose **Download original** on the
media details page to request the displayed revision as a protected attachment;
the original may contain private metadata such as location. This does not create a
download statistic.
A missing preview can also mean generation is disabled, pending or failed. An expired or scope-changed page offers a return
to the first page. On an album detail, choose one to five stars or **No rating**,
then **Save rating**; the current personal vote and shared average refresh after the request.
Conflicts require reloading the current value, and an uncertain response can be
retried with the same request for up to 15 minutes while the page stays open. See
[rating controls and privacy](docs/ratings.md#in-the-album-browser). Choose **People**
or open `/people` to browse visible indexed people and their authorized same-source
albums, with separate bounded pages and retained back links. Equal names do not merge
identities. See [people browsing and visibility](docs/people.md#in-the-gallery-browser).
Choose [**Search**](docs/access.md#album-title-search) to find visible albums by
title or [assigned tag](docs/tags.md#find-albums-by-tag), [people by name](docs/people.md#search-by-name),
or [media by filename](docs/media.md#filename-search). Narrow any of these
searches to [one visible source](docs/access.md#search-by-source). Short Chinese text and literal
punctuation are supported. `GET /api/v2/albums?title_contains=Family`,
`GET /api/v2/albums?tag_contains=旅行`, `GET /api/v2/people?name_contains=陳` and
`GET /api/v2/media?filename_contains=.png&kind=image`
use the [shared text profile](docs/search-normalization.md). Each search checks
up to 4,096 visible candidates (tag assignments for tag search) per request and
reports an error rather than returning incomplete results. Keep API query strings out of logs.

Opening a detail page does not yet record a view. Full-screen viewing, playback,
home recommendations and offline downloads remain under development.

Run bootstrap only once on a fresh installation. Subsequent launches need only
`doctor` and `serve` after applying any new migrations.
No default administrator or password exists. After migration, create the first
administrator once, using a terminal with hidden password entry:

```sh
./bin/gallerygo bootstrap-admin --config config.yaml --username owner
```

Use a unique passphrase of at least 15 characters and at most 72 UTF-8 bytes.
Usernames contain 3..64 ASCII letters, digits, dots, underscores, or hyphens and
are case-insensitive. Automation may supply a single password line through stdin
with `--password-stdin`; never put passwords in command arguments, shell history,
or environment files. Bootstrap cannot be repeated on an initialized installation.
See [docs/authentication.md](docs/authentication.md) for the cookie, CSRF, session,
rate-limit, and password contracts. Administrators can manage accounts, reset
passwords, revoke sessions, and inspect audit events through the versioned API;
see [docs/administration.md](docs/administration.md). New regular accounts have no
library grants, and the last active administrator cannot be removed or disabled.
[Job controls](docs/jobs.md) describe administrator-only source/all-source/album
scan enqueue, durable history, truthful attempt counts, versioned cancellation, and
safe retries. Administrators can choose **Jobs** or open `/admin/jobs` for a
read-only, manually refreshed job/attempt/diagnostic browser; job controls remain
API-only. Choose **Libraries** or open `/admin/libraries` to list and create active
libraries with no regular-user grants. Choose **Sources** or open `/admin/sources`
to register a declared root, inspect sources, check root/marker reachability, and
request or repeat a full or incremental scan from an active, configured source's detail page.
For a [targeted update](docs/sources.md#scan-an-album), open an album and choose
**Scan this album**. Follow **View scan job** for the actual result.
Source configuration changes remain API-only. See
[source setup](docs/sources.md#in-the-browser).
Choose **Groups** or open `/admin/groups` to inspect permission-group metadata and
use **Set up access** for group creation, account membership and adding or removing
library grants. Group renaming/deletion and album restrictions remain API-only. See
[docs/access.md](docs/access.md) for the access rules and group screen.
A healthy source observation is not proof of a completed inventory. After upgrading,
recheck each source; readiness can temporarily reflect a healthy observation recorded
under an older marker policy. Enqueue returns durable queued acceptance, not ingestion.
`serve` starts a scan consumer by default; [worker operation](docs/workers.md) describes
standalone execution, validated limits, real status, and the remaining codec gates.

For frontend development, keep the Go server running and run `pnpm dev` in another
terminal. Vite serves `http://127.0.0.1:5173` and proxies `/api` to port 8080.
The production build is served by Go, not Vite preview. To exercise authentication
in Vite, route your trusted HTTPS development proxy to Vite and set `base_url` to
that same origin; keep Vite's `/api` proxy pointed at Go.

### CLI

| Command                                                               | Behavior                                                                |
| --------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| `gallerygo migrate --config config.yaml`                              | Validate migration history and atomically apply pending migrations.     |
| `gallerygo serve --config config.yaml`                                | Serve HTTP/assets and consume scans unless `worker.embedded: false`.    |
| `gallerygo worker --config config.yaml`                               | Consume scans without a listener or web asset dependency.               |
| `gallerygo doctor --config config.yaml`                               | Validate the migration history and run SQLite `quick_check`.            |
| `gallerygo doctor --image-storage --config config.yaml`               | Also observe pre-existing private source-local image directories.       |
| `gallerygo secure-restored-db --config config.yaml --confirm-offline` | Revoke restored sessions and rotate account scopes on an isolated copy. |
| `gallerygo healthcheck --config config.yaml`                          | Request HTTP database/worker/observed-source readiness.                 |
| `gallerygo healthcheck --worker --config config.yaml`                 | Check shared worker/source readiness from local SQLite, without HTTP.   |
| `gallerygo bootstrap-admin --config config.yaml --username owner`     | Create the first administrator using hidden password input; runs once.  |
| `gallerygo version`                                                   | Print the build version.                                                |

`doctor --image-storage` is a read-only, point-in-time layout observation, not a
preview, writability test, atomic-rename test, or storage validation. It reports only
root labels, `observed` or `unavailable`, and a safe reason for failures; it does
not create or modify source files or directories. See [source-local image layout checks](docs/sources.md#source-local-image-layout-checks)
for the strict current limitations.

`secure-restored-db` is only for an isolated restored working copy with all other
processes stopped. It invalidates restored sessions, but cannot recover later
password, account, or grant changes; reconcile those before permitting traffic.
Follow the full [offline backup and restore procedure](docs/backup-restore.md).

`serve` and `worker` never silently run migrations. A missing, altered, or future
migration blocks startup. Stop with Ctrl+C or SIGTERM for coordinated graceful shutdown.

## Configuration

Copy `config.example.yaml`; do not commit your `config.yaml`. YAML fields are
strict: unknown/duplicate keys, nulls, anchors/aliases/merges, multiple documents,
excessive nesting, and invalid values fail startup. Relative paths resolve from
the configuration file's directory.

| Field        | Meaning                                                                    |
| ------------ | -------------------------------------------------------------------------- |
| `listen`     | Internal HTTP address. Default: `127.0.0.1:8080`.                          |
| `base_url`   | Exact HTTPS browser origin, without credentials, path, query, or fragment. |
| `database`   | Local SQLite file; parent directory is private application storage.        |
| `cache_root` | Separate writable location for generated media.                            |
| `web_root`   | Production Vite output containing `index.html`.                            |
| `sources`    | Source names, filesystem roots, and root-relative mount-marker filenames.  |

`auth.session_idle_timeout` defaults to `24h` and can be shortened to at least
`1m`. `auth.session_absolute_timeout` defaults to `720h`, must not exceed that
maximum, and must be at least the idle timeout. Requests are checked against both
limits using the current server clock. An observed expiry is confirmed by persisting
revocation, so that token remains rejected after a later clock rollback or database
reopen. Persistence failures reject the request without confirming durable expiry;
unobserved clock rollback remains a limitation. See
[observed expiry](docs/authentication.md#observed-expiry).

Database storage, cache, web assets, and source roots must not overlap, including
through symlinks. Private artifact staging currently requires Linux ext-family,
Btrfs, XFS, tmpfs or OverlayFS cache storage; unknown/network cache filesystems fail
closed rather than assuming equivalent locks. Never remove the private cache's
`.gallerygo-artifacts.lock` while any process is running. This staging exclusion
is not an enabled renderer, READY publisher or orphan collector; see
[private media storage](docs/media.md#static-image-preset-contract).
Source names are unique labels of 1..64 UTF-8 bytes without
control characters; mount markers are normalized root-relative paths. GalleryGo
does not create source roots or mount markers.
Declare roots in YAML, then register one through the browser or [source API](docs/sources.md).
Advanced mapping, reachability checks and deactivation remain API operations. These
actions do not scan or purge files synchronously. For a first run with a disposable test image,
see the [isolated source demonstration](docs/sources.md#first-source-isolated-local-demonstration).
Enabled consumers automatically schedule
active registered sources for initial/periodic full scans and intervening polls.
Publication still requires healthy manifest/metadata/configuration/lease
validation. Set `scheduler.enabled: false` in every consumer for manual-only operation.
See [workers and resource limits](docs/workers.md) for `worker`, `scanner`,
`inspection`, and `scheduler` YAML settings and supported native/video capabilities.
`.env.example` contains only a Compose port setting. The application reads YAML,
not arbitrary environment variables.

## Container deployment

See [deploy/readme.md](deploy/readme.md) for exact commands, storage permissions,
TLS guidance, health behavior, and recovery precautions.

```sh
docker compose -f deploy/compose.yaml build
docker compose -f deploy/compose.yaml run --rm app migrate --config /app/config/config.yaml
docker compose -f deploy/compose.yaml run --rm app bootstrap-admin --config /app/config/config.yaml --username owner
docker compose -f deploy/compose.yaml up -d
docker compose -f deploy/compose.yaml logs -f app
```

The container runs as UID/GID **65532**, with a read-only root filesystem, dropped
capabilities, process/memory/CPU limits, and dedicated metadata/cache volumes.
The host port binds to loopback by default. The image's Go, Node, and Debian bases
are pinned by digest. No image is pushed or published by the included CI.
To rehearse initialization, HTTPS login and a switch to the standalone worker
without touching deployment volumes, run the [isolated Compose check](deploy/readme.md#isolated-compose-check).
The default configuration declares no sources. For a small local JPEG/PNG gallery,
use the [opt-in Compose preview launcher](deploy/readme.md#compose-preview-example)
instead of the commands above. It checks the host paths before mounting originals
read-only and the same source's private `.gallerygo/` separately. This is not a
production readiness check.

## API

The public contract is [contracts/openapi.yaml](contracts/openapi.yaml).
Only implemented endpoints are advertised:

- `GET /api/v2/health/live`: HTTP process is alive.
- `GET /api/v2/health/ready`: database, required committed worker heartbeat, and
  recent observed source readiness; source warnings degrade without disabling metadata.
- `GET /api/v2/public/config`: non-sensitive version and capability information.
- `GET /api/v2/auth/login-intent`: prepare a short-lived sign-in form.
- `POST /api/v2/auth/login`, `/auth/logout`, `/auth/password`: authentication and
  password changes with strict JSON, Origin, and session-bound CSRF protections.
- `GET /api/v2/auth/me`, `/auth/csrf`, `/auth/sessions`: current account, CSRF token,
  and paginated owned active sessions.
- `DELETE /api/v2/auth/sessions/{session_id}`: revoke an owned session.
- `GET/POST /api/v2/admin/users` and `GET/PATCH/DELETE /admin/users/{user_id}`:
  bounded account listing and versioned administrative account management.
- `POST /api/v2/admin/users/{user_id}/reset-password`: reset a password and revoke
  all target sessions. Creation and reset require an `Idempotency-Key`.
- `GET /api/v2/admin/users/{user_id}/sessions` and
  `DELETE /admin/users/{user_id}/sessions/{session_id}`: inspect/revoke target sessions.
- `GET /api/v2/admin/audit`: private, newest-first security audit pages.
- `GET/POST /api/v2/admin/groups`, `GET/PATCH/DELETE /admin/groups/{group_id}`:
  versioned group management; deletion never clears an album restriction.
- `GET/PUT /api/v2/admin/users/{user_id}/groups`: explicit memberships with user
  version preconditions and scope revocation.
- `GET/POST /api/v2/admin/libraries`, `GET/PATCH/DELETE /admin/libraries/{library_id}`:
  library configuration; only empty libraries can be deleted.
- `GET/POST /api/v2/admin/tags` and `GET/PATCH/DELETE /admin/tags/{tag_id}`:
  bounded administrator-only exact-label catalog, versioned command receipts and
  no implicit deletion of assigned tags. No association/content grant or source I/O.
  Administrators can open **Tag catalog** (`/admin/tags`) to browse labels and
  create unassigned tags. See [docs/tags.md](docs/tags.md).
- `GET/PUT /api/v2/admin/albums/{album_id}/tags` and
  `GET /api/v2/albums/{album_id}/tags`: versioned explicit association replacement
  and shared-policy authorized label pages. Empty clears only links; complete album
  events retain tag IDs across scans and metadata edits. No source or permission changes.
- `GET/PUT /api/v2/admin/albums/{album_id}/creator`: explicit mapped/person/none
  classification with retained source provenance, same-source choices and versioned
  receipts. Graph changes revoke old scopes without widening grants or writing
  sources. See [docs/album-creators.md](docs/album-creators.md).
- `GET/PATCH /api/v2/admin/albums/{album_id}`: versioned display/cover overrides
  with actor-bound command receipts, same-album cover ownership and retained source
  labels/preferences across scans. Administrators can choose **Edit album name**
  on album details to set or restore the shared title without renaming the folder.
  **Edit cover** selects an image from the current page or restores automatic selection.
  See [docs/album-metadata.md](docs/album-metadata.md).
- `GET/PUT /api/v2/admin/libraries/{library_id}/access` and
  `/admin/albums/{album_id}/access`: fail-closed grants and additive restrictions.
- `GET /api/v2/libraries`, `/libraries/{library_id}`, `/albums`, `/albums/{album_id}`:
  SQL-authorized metadata, counts, and covers. Album collections intersect exact
  `library_id`, `source_id`, `person_id`, `tag_id` and optional current-account
  `favorite=true|false`, `favorite_collection_id` or `favorite_unfiled=true` selectors
  before indexed ID or first-indexed-time/literal-title/native-rating/view-count
  keyset pagination (`latest`, `oldest`, `name_asc`, `name_desc`, `top_rated`,
  `popular`). A collection selector can explicitly include its owned descendants with
  `favorite_include_descendants=true`; direct-only remains the default. High-rating
  order uses the native mean, not
  weighted vote counts, with unrated cards last and complete frozen score keys.
  Popular order uses the actual retained-account `view_count` and ID descending,
  with zero-view cards last; its cursor freezes the complete count.
  Public `indexed_at` is server publication time, not capture time, file mtime
  or an edit timestamp; title order is BINARY, not normalized/locale search. Hidden/
  unknown selectors return empty authorized pages, not private global labels. See [selection rules](docs/access.md#album-collection-selection).
- `GET /api/v2/home/random-albums`: sample up to 100 freshly authorized album cards
  (default 30) without a cursor or total. Sampling scans candidate albums and may
  repeat; it does not probe sources, record views or grant content access. The complete
  home screen remains pending. See [random home sample](docs/access.md#random-home-sample).
- `GET/POST /api/v2/favorite-collections`,
  `GET/PATCH/DELETE /api/v2/favorite-collections/{collection_id}`, and the
  `/deletion-preview` child: create/list/read/rename owned root or nested folders,
  or explicitly delete a confirmed subtree while moving favorites to default or
  clearing them. Deletion includes previously assigned hidden albums without
  revealing their identities. Folder album selection is direct by default and can
  explicitly include descendants; hierarchy UI remains pending. See
  [favorite API](docs/favorites.md#confirm-and-delete-a-collection-subtree).
- `GET/PUT/DELETE /api/v2/favorites/{album_id}`: only the current account's favorite,
  default/owned collection assignment, independent preconditions and historical
  receipts. Clear retains its revision; no shared gallery version or grant changes.
  Hierarchy UI and offline sync remain pending. See [favorite API](docs/favorites.md).
- `GET/PUT/DELETE /api/v2/albums/{album_id}/rating`: the current account's one
  integer vote, independent strong preconditions and replay receipts. Clear keeps
  its revision; real changes and account deletion atomically refresh the shared
  average/version and events. No source I/O or content grant. See [rating API](docs/ratings.md).
- `GET/POST /api/v2/albums/{album_id}/views`: current-account view state and explicit
  idempotent server-timed events. Shared album totals include retained account
  contributions; deleting an account removes its contribution. No source or
  download grant. Recent browsing and download statistics remain pending.
  See [view API](docs/views.md).
- `POST /api/v2/admin/scans`: snapshot/deduplicate a full, incremental, source,
  all-source, or album-target scan intent into a durable queued job. No files are
  probed by enqueue; a compatible embedded or standalone worker executes the job.
- `POST /api/v2/admin/batches/tags` and `GET /admin/batches/{job_id}/targets`,
  `/admin/batches/{job_id}/results`: bounded frozen album/tag intent and historical
  target/outcome keysets. Both worker modes apply unresolved targets with current
  original-admin authority, resource/config/lease fences and atomic business/result/
  progress/events/audit. Retry never reapplies a resolved target or overwrites a later
  edit. `202` is not completion. See [docs/tag-batches.md](docs/tag-batches.md).
- `POST /api/v2/admin/batches/covers` and `GET /admin/batches/{job_id}/covers`:
  explicit per-album cover/clear preferences with frozen projected media version/
  revision, current original-admin and resource/lease fences, shared outcome pages
  and sticky clear behavior. Rewrites/moves/changed fallbacks are rejected, never
  guessed. Metadata only, no READY/pixel/content grant. See [docs/cover-batches.md](docs/cover-batches.md).
- `GET /api/v2/admin/metrics`: administrator-only current counts of retained jobs by
  status, read in one database snapshot. Counts are job rows, not attempts or media;
  the status-index scan grows with job history. See [job metrics](docs/jobs.md#job-status-metrics).
- `GET /api/v2/admin/jobs`, `/admin/jobs/{job_id}`, `/admin/jobs/{job_id}/attempts`
  and `POST /admin/jobs/{job_id}/cancel`, `/retry`: administrator-only durable controls.
- `GET /api/v2/admin/duplicates/exact` and `/admin/duplicates/exact/{group_id}/media`:
  current-owned-revision indexed exact duplicates, filtered counts and bounded
  administrative metadata pages. No perceptual claim, source probing, deletion or
  original-download bypass. See [docs/duplicates.md](docs/duplicates.md).
- `GET /api/v2/people`, `/people/{person_id}`, `/people/{person_id}/albums`:
  source-bound indexed creators, visible album counts/covers and bounded same-source
  album pages. No private mapped paths or download grant. See [docs/people.md](docs/people.md).
- `GET/PATCH /api/v2/admin/people/{person_id}`: versioned Person display-name
  overrides with actor-bound historical receipts, source/path identity preserved
  across healthy scans and provable folder moves. No source writes or association changes.
- `GET /api/v2/albums/{album_id}/media`, `/media/{media_id}`, and
  `/media/{media_id}/variants`: visible media and latest ready current-revision presets.
- `GET/HEAD /api/v2/media/{media_id}/variants/{variant_id}/content` and
  `/media/{media_id}/original`: protected read-only bytes, single Range, strong ETags,
  and conditional requests. Originals require explicit download policy, even for
  administrators. Each request verifies the complete file hash before responding,
  including HEAD and Range, which can be expensive on large files or slow storage. See
  [docs/media.md](docs/media.md).

HEAD is supported for these GET endpoints. API responses use
`Cache-Control: private, no-store`. Errors use `application/problem+json` with a
stable `code` and `request_id`; internal paths and SQL are not disclosed.
Readiness exposes no private source/worker details and performs no source I/O in the
HTTP request. Missing required workers return 503; unknown/stale/unavailable source
observations return 200 with `status: degraded`. Explicit metadata-only mode uses
`worker.embedded: false` and `worker.required: false`. See [health semantics](docs/health.md).
Neither a heartbeat nor reachability proves inventory, codec, or mount compatibility.

```sh
pnpm api:lint
pnpm api:generate
pnpm api:check
```

The frontend uses generated OpenAPI types and `openapi-fetch`. A Go contract test
checks every registered API operation against the schema. Never hand-edit
`web/src/lib/api/schema.d.ts`.

## Testing

The codec sandbox regressions additionally require Linux amd64/arm64, Landlock
ABI 3+, unprivileged seccomp filters, trusted `/usr/bin/ffprobe` and
`/usr/bin/vipsheader` with HEIF/AV1 loader dependencies. They fail
closed when mandatory isolation is unavailable; they never skip to unrestricted
execution. See [codec sandbox boundaries](docs/codec-sandbox.md). The scan inspector
uses it for controlled AVIF/TIFF/video metadata; the current container still does
not bundle these external tools.

Routine tests are intentionally resource-conscious: the Make targets run Go
packages one at a time with `GOMAXPROCS=2`, and frontend and browser tests use one
worker by default. Known 5,000/100,000-item fixtures, exhaustive Unicode checks,
heavy compiled crash tests and the 100,000-item player test are deferred unless
explicitly enabled. Small focused tests remain available. These limits reduce
contention but are not an operating-system memory, CPU or disk quota; choose
additional limits appropriate for the host.

```sh
make test                          # Small Go and frontend tests
make quick-check                   # Fresh pure-Go and frontend checks; large tests deferred
make check                         # Serial race/coverage and checks; large tests deferred
pnpm exec playwright install chromium
make e2e                           # Real Go process + temporary SQLite; one browser worker
python3 -I tests/integration/docker_smoke.py gallerygo:local
python3 -I tests/integration/docker_ingest.py gallerygo:local
```

`make test`, `make quick-check`, and `make check` explicitly disable large fixtures.
None establishes large-scale performance or completes the release gate; the quick
check also skips race/coverage. The same large Go cases skip before fixture setup
when `go test` is run normally. The CI checks use this bounded policy too. The
separate large-search conformance and host-load targets require an explicit
`GALLERYGO_ENABLE_LARGE_TESTS=1` opt-in and are intended for a later maintenance
phase, not routine development. `go test -short` continues to skip those cases even
when the opt-in is set. Do not infer storage, device-matrix or production readiness from
these shortcuts.

`views-load` is a separate host-dependent capacity check: it runs without race
instrumentation against fresh temporary SQLite databases, including a compiled
server behind HTTPS, and keeps the production 10-second metadata deadline. It
checks 100,000 affected albums, late rollback, retry and reopened outbox state; it
does not establish performance on other filesystems or guarantee arbitrary-size deletes.
`favorite-delete-load` separately checks both explicit subtree choices on 100,000
personal favorites, including a late rollback and retry, plus a sparse selection
among 100,000 favorites and 10,000 other folders, under the same metadata deadline.
A real compiled server behind HTTPS is killed after an observed SQLite WAL spill;
the test reopens the database, verifies full rollback and retries the same confirmed
request, also exercising a late journal failure and subsequent reopen. It is
host-dependent and does not establish arbitrary-scale or power-loss behavior.

E2E starts an isolated HTTPS proxy on `127.0.0.1:4318` and a Go server on
`127.0.0.1:4319`; both ports must be free, and OpenSSL must be installed. The harness
generates a temporary TLS certificate and random bootstrap password, builds a
temporary binary/database, and runs real desktop and mobile-sized Chromium. The
test browser and test API clients accept the self-signed certificate; Secure cookies
and Origin checks remain enabled. Authentication tests provision an isolated account per test
through the real administrative API and run with one worker by default. Each worker
has its own administrator session; tests never mutate the bootstrap credentials.
The fixture's administrative requests are serialized per test server, refresh their
CSRF token before writes, and check the original account/session without retrying a
failure. Browser actions and raw contexts used for negative CSRF cases remain
independent. Before serving, Node's built-in SQLite module seeds only the newly created temporary
DB with project-isolated ACL/media metadata and real generated PNG fixtures. Source
fixtures are read-only files; a separate missing-marker fixture verifies outages.
This uses Node's test-only built-in SQLite module, which may emit an experimental
warning; there is no production seed command or backdoor route.
Screenshots/traces live in ignored test-output directories. Tests never use private
source media or an existing user database. These control/seeded-content cases
explicitly disable the embedded consumer using supported configuration. A separate
compiled CLI integration test drives real HTTPS login/library/source/scan APIs and
both worker modes against fresh databases/read-only PNGs, EXIF JPEGs, GIFs, APNGs,
WebP, AVIF, HEIF/HEIC, classic TIFF and owned MP4/MOV/MKV/WebM vectors. Four embedded/standalone x manual/scheduled
cases verify 57 work units, image animation, HEIF primary selection, TIFF first-page/unknown-animation semantics, video codec/geometry/duration/display
transforms, UTC milliseconds, unknown-null semantics, protected original/Range and
anonymous denial, stable complete metadata/revisions on rescan, outage retention
and graceful shutdown. They then add a read-only identical PNG copy, execute
60-unit scans, and verify real indexed duplicate groups/member cursors, replay
identity, anonymous denial and an external same-path rewrite removing the old group.
A real versioned source-mapping update then creates an indexed Person; all four
modes verify list/detail/album counts, stable no-op metadata, anonymous denial and
mount-marker loss without source probing or recreation. Versioned display/cover
commands then verify no-op scan retention, a provable whole-folder move with stable
IDs/overrides, historical receipt replay and unchanged source bytes/modes. Private
rating and favorite commands survive that same scan/move and independent metadata
changes; clear/replay keep distinct revisions and never restore an old state. After
all application/worker handles close, a fresh SQLite pool verifies both retained
clear revisions and the independently created root/child collection hierarchy.
The same compiled HTTPS path verifies collection create/rename, direct-child pages,
historical create replay and retained folder versions across scans. Separate HTTPS
browser tests cover confirmed folder deletion and grant changes; the full collection
management UI remains pending. Separate browser tests cover bounded album pages,
protected previews and access revocation. Person label commands then verify the
same invariants through another real folder move, including retained album/media IDs
and clearing to the new indexed creator label.
Tag catalog commands then verify versioned create/rename/no-op/delete, duplicate
label conflict, historical receipts versus current GET, anonymous denial and unchanged
account scope through the same compiled HTTPS entrypoints. Album-tag replacement
then verifies native no-op/move retention, stable album/media IDs, tag-name versus
association-version boundaries, historical receipts, explicit link-only clear and
unchanged read-only source SHA/modes. Exact library/source/person/tag album selection
is checked against those real mapped IDs before/after no-op scans, the folder move,
a tag rename and marker loss, including detail-equivalent counts/covers and empty
results after link removal. First-indexed server timestamps and chronological/
literal-title keysets are checked against actual native albums, preserved through
real override/clear/no-op/move/tag/creator commands and marker loss. Seeded browser
time ties are not native timestamp evidence; real HTTPS override commands also
exercise maximal Unicode display keys and continuation after a title change.
Creator classification then adds one owned
read-only PNG and runs 63-unit/21-file scans through mapped/person/none modes, two
folder moves, current fallback restoration and historical receipts without confusing
a selected creator with indexed rename provenance. Tag-batch processing then freezes
both native albums during a test-owned marker outage, drives real apply/no-op/clear
jobs in both worker modes, checks bounded target/result pages and historical receipts,
and preserves all 21 media IDs/revisions, bytes, modes and account scopes. Closing
all app/worker handles and reopening SQLite retains three completed batch intents
and six immutable results. Control browser fixtures deliberately disable consumers
and never mistake their queued/cancelled empty-result pages for application.
Cover batches then freeze actual projected media/revision epochs during a marker
outage, apply/no-op/clear both native albums in both worker modes, retain preferences
through a real no-op scan, and preserve all 21 media identities/revisions/SHA/modes.
Closing every app/worker handle and reopening SQLite retains three cover intents
and six committed outcomes without creating any rendered/READY bytes.
Video fixtures need no runtime encoder and do not establish
complete decoding, player or container codec acceptance.
A separate real SIGKILL regression interrupts native staging and partially published
multi-source ingestion, closes all original DB handles, then reopens the server and
worker. It verifies expired-attempt history, live replacement ownership, unchanged
logical IDs/revisions, duplicate-free events and protected original bytes using
isolated read-only PNGs plus bounded-memory sparse regular inputs. The scan crash
fixture uses the production-default 30-second lease and a bounded 45-second reclaim
observation; a separate real SQLite writer/heartbeat case checks contention headroom
without changing production policy or expiry/owner assertions. It does not
represent storage failures, power loss, complete codecs, or container ingestion.
Separate tag/cover batch SIGKILL regressions freeze actual partial progress over
100 albums with 100 tags or projected media preferences, kill only their own CLI
child, close every original DB/app handle and reopen with a live successor. They verify old-owner rejection, preserved
attempt/cancelled budgets, already-applied skips, exactly-once album versions and
complete result/outbox history. Only a test-owned pinned monitor connection uses
nonblocking writer acquisition; production busy/lease policy is unchanged. Bounded
fixture-only SQL work makes the checkpoint observable without a production hook
or rewriting lease/data state. This is local process recovery, not physical durability.

Tests cover migration rollback/checksum/future-schema detection, concurrent
migration, per-connection pragmas, FTS5, foreign keys, config/path rejection,
HTTP errors/security headers, symlink escape, production assets, language
persistence, network failure/retry, graceful shutdown, bootstrap races, session
hashing/expiry/revocation, password rotation, CSRF, login rate limits, strict JSON,
transactional security audit/outbox, CSP nonce matching, last-active-administrator
races, safe account deletion, ETag conflicts, scope-bound pagination, and idempotent
administrative POSTs. Real HTTPS E2E covers login, session confirmation/focus,
password changes, cookie flags, logout, administrative deactivation/reactivation,
reset/deletion, cross-account session revocation, audit privacy, mandatory library
grants, additive album restrictions, safe last-group deletion, and scope/cursor
invalidation. SQLite/race tests also cover bulk revocation of 2,000 accounts and
transactional policy-version/outbox rollback. Protected media tests cover actual
browser PNG decoding, current-revision ownership, original-policy denial for users
and admins, Range/HEAD/ETag/If-Range/304/412/416, traversal/symlinks/FIFOs, source
outages, in-flight changes, and idle-write cancellation. These are serving tests,
not full codec/player or storage compatibility evidence. Container smoke tests use only
ephemeral tmpfs storage and remove only their own container. The separate ingestion
harness runs both embedded and standalone CLI consumers in rootless/read-only
containers over real TLS/auth APIs, read-only generated PNG/GIF/APNG/WebP mounts, and temporary
SQLite/cache storage. It verifies EXIF and image frame/cycle/loop evidence, frozen SQLite
publication plans, native
metadata, original/Range authorization, stable rename/revision IDs, source outage
retention/recovery, write denial and dependency probes. Host-side fixture changes
simulate an external rename/outage; no production path or Compose volume is used.

The included GitHub Actions workflow runs these checks and dependency auditing.
A checked-in workflow is not evidence that a remote CI run has passed.

## Security and current limits

Read [SECURITY.md](SECURITY.md) before deploying. In particular:

- No private media path is publicly mounted.
- Original media must always be mounted read-only.
- Do not copy an open SQLite database file alone as a backup; its WAL may contain
  committed data. Use the [offline backup and restore procedure](docs/backup-restore.md),
  retain a separate backup and reconcile rolled-back access before enabling traffic.
  Online backup and production recovery verification remain incomplete.
- Browser storage is not a vault. Offline functionality is not yet enabled; the
  completed product must disclose grant expiry, device eviction, and delayed
  offline revocation rather than promise permanent availability or immediate wipe.
- Compatibility with other storage backends, ARM64 runtime, Android/iOS offline media, accessibility
  assistive technology, and large-library performance have not been verified yet.
- A development-only transitive `minimatch` advisory (GHSA-g3hv-75wg-m249,
  moderate) remains in OpenAPI/ESLint tooling. Do not feed untrusted glob patterns
  to development tools. No high/critical npm advisory was reported in the initial
  audit; rerun `pnpm audit` because advisories change.
- A preliminary `govulncheck` run on 2026-11-17 with Go 1.26.2 reported 24
  standard-library vulnerabilities at the symbol level, plus findings in imported
  packages and required modules without identified calls. This is a historical
  result, not a finding count for the current Go 1.27.5 build. Symbol-level
  reachability alone does not establish exploitability, and a toolchain upgrade
  alone does not establish remediation. Remediation and a successful rescan
  are required before release; retain the result with the exact build identity.
  The scanner is not yet enabled in CI.

## Repository layout

```text
cmd/gallerygo/         CLI entry point
internal/app/         Configuration and process lifecycle
internal/access/      Groups, grants, authorization scopes, and shared SQL visibility
internal/auth/        Passwords, sessions, CSRF binding, and login abuse controls
internal/http/        HTTP endpoints and security headers
internal/media/       Authorized metadata, immutable variant keys, and read-only content
internal/store/       SQLite and migration runner
migrations/           Embedded, checksummed SQL migrations
contracts/            Public OpenAPI contract
web/src/              Strict TypeScript frontend and generated API types
tests/e2e/            Real-browser integration tests
tests/integration/    Container smoke checks
deploy/               Docker and deployment configuration
```

Private specifications, local configuration, runtime data, and development memory
are deliberately excluded from Git and Docker build contexts.

## License and contributions

[MIT](LICENSE). See [CONTRIBUTING.md](CONTRIBUTING.md). Comments, public
documentation, and Conventional Commit messages use English. The interface supports
English, Traditional Chinese, and Simplified Chinese.
