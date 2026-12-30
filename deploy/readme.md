# Container deployment and operations

> **Local development only.** For a working JPEG/PNG album with thumbnails and
> display images, start with the [Compose preview example](#compose-preview-example).
> The default setup below has no sources and does not generate previews. Use
> only disposable media. See [1.0 preview scope and limitations](../docs/1.0-preview.md).

## Deployment requirements

Docker is the deployment target. A development machine and a dedicated server
use the same image. No particular storage appliance is required. The tested
configuration runs Linux amd64 containers. Verify the runtime and mounts rather
than assuming support from the host operating system alone:

- Mount the configuration and original media read-only. Specify paths as seen
  **inside the container**. Keep SQLite on a private local volume suitable for WAL.
- For previews, mount only the same source's `.gallerygo/` subtree writable.
  Follow the [Compose preview example](#compose-preview-example) for ownership
  and permissions. The container must support the filesystem checks and codec
  sandbox; do not relax them to get a mount working.
- Exercise scanning, preview publication and authorized reads with disposable
  files on the intended mounts. Verify that originals stay unchanged. Repeat
  after changing the Docker runtime, mount type or storage backend.

## Build and initialize

From the repository root:

```sh
docker compose -f deploy/compose.yaml config --quiet
docker compose -f deploy/compose.yaml build
docker compose -f deploy/compose.yaml run --rm app migrate --config /app/config/config.yaml
docker compose -f deploy/compose.yaml run --rm app bootstrap-admin --config /app/config/config.yaml --username owner
docker compose -f deploy/compose.yaml up -d
docker compose -f deploy/compose.yaml exec app gallerygo doctor --config /app/config/config.yaml
```

Browse `http://127.0.0.1:8080/status` for the public connection check only. Login
requires the configured HTTPS origin; see TLS below. Bootstrap is interactive and
must run only once after initial migration. The image uses
UID/GID 65532. Fresh named volumes inherit the image directories' ownership.
If using bind mounts instead, provision private directories with matching ownership
before starting; do not run the application as root to hide a permission problem.

Use `docker compose run --rm app <subcommand>` for one-off commands. With
`exec`, specify the executable too: `docker compose -f deploy/compose.yaml exec
app gallerygo doctor --config /app/config/config.yaml`. The image entrypoint
does not prefix commands executed inside a running container.

### Isolated Compose check

With a trusted local build, Docker Compose, Python 3 and OpenSSL, run:

```sh
python3 -I tests/integration/docker_ingest.py gallerygo:local --compose
```

This uses `deploy/compose.yaml` under a random project name, not your deployment
or `.env`. A temporary override selects the local image, read-only configuration
and disposable JPEG/PNG source, an ephemeral loopback port and limits of one CPU
and 384 MiB per service. It runs migrations, bootstraps a test administrator,
checks `doctor` and health, signs in over a temporary HTTPS proxy, and scans
with the embedded worker. It then recreates the app with a standalone worker
using the same two private named volumes. It checks session and media continuity,
rescanning, authorized original ranges and denial after logout. Cleanup targets
only this test project and checks volume ownership before removal.

The check does not build or pull an image, enable preview generation, run the
production TLS proxy or test custom source mounts. For decoded previews use the separate
[container browser check](#source-local-image-storage-limitation).

## Image and storage boundaries

The image builds a fixed still-render helper against Debian's FFmpeg libraries
inside a separate compiler stage; the final image contains the helper and its
runtime libraries, not the compiler. The Go server remains CGo-free. No host
FFmpeg development package is required. The default Debian FFmpeg package version
is pinned in the Dockerfile; if that version is no longer available, the build
fails instead of silently selecting another. Review security updates and explicitly
update and retest the pin. The helper is used by opt-in preview jobs, not by
ordinary metadata scans. Distribution of the image also requires
review of the [codec and package notices](../docs/licenses/CONTAINER-CODECS.md).

By default only `/data` (SQLite), `/cache` (private cache), and bounded `/tmp` are writable.
The root filesystem is read-only. Capabilities are dropped and privilege elevation
is disabled. Process, CPU, and memory limits are explicit in `compose.yaml`.
Do not put `/data` or the private generated-media `/cache` on an SMB/NFS mount.
Do not share them between different hosts. Private artifact staging accepts only
Linux ext-family, Btrfs, XFS, tmpfs or OverlayFS cache storage; it fails closed on
unknown/network filesystem locking semantics. Every cooperating future renderer/
publisher must retain shared exclusion through DB publication, and a future
reconciler needs exclusive exclusion before its reference/liveness decision and
filesystem actions. Never delete or replace `/cache/.gallerygo-artifacts.lock`
while any app/worker is running, and never pass that descriptor to a codec child.
This private protocol does not enable rendering, READY publication or cleanup;
see [private media storage](../docs/media.md#static-image-preset-contract).

The first command below creates a throwaway container with tmpfs storage, validates
migrations and HTTP/static assets, and removes that container. None of these checks
touches Compose volumes or a configured source path:

```sh
python3 -I tests/integration/docker_smoke.py gallerygo:local
python3 -I tests/integration/docker_ingest.py gallerygo:local
python3 -I tests/integration/docker_still.py gallerygo:local
python3 -I tests/integration/docker_image_layout.py gallerygo:local
python3 -I tests/integration/docker_image_stage.py gallerygo:local
```

The fifth command runs a locally compiled Go test binary with the image's
isolated renderer. It stages thumbnail and display WebP files on disposable
local binds, checks retries and rejected layouts, and verifies original
preservation. Like the fourth command, it needs cached Go modules, a local
Docker daemon and a non-root user. It also needs Linux inotify for the test
only. Starting with an empty thumbnail directory, the check matches the move
out of `.gallerygo/tmp/` to the move into `.gallerygo/variants/`. It forces
lease loss after installation but before the READY transaction commits.
The rollback must leave the thumbnail unlisted. Retrying must reuse the same
inode and serve the same bytes through the authenticated media service.
This simulates a failed transaction, not a power loss. It uses a disposable
database and does not test automatic scan jobs or the UI.

The fourth command checks the image's `doctor --image-storage` with a matching
nested image-directory bind and rejects foreign/nested alternatives using disposable
local directories. It runs as the invoking non-root UID, which may differ from the
deployment UID 65532. It does not write a variant or test publication.

The third command requires a local Docker daemon and cached Go modules. It compiles
small test executables and runs them inside the supplied local image, non-root,
read-only and without network access. It checks synthetic still-image output,
isolation, input fencing and the absence of publication. It does not enable
previews or test mounted storage.

The second command requires host OpenSSL and validates actual native indexed
publication with both embedded and standalone consumers inside separate throwaway
runs. It uses a generated TLS reverse proxy, random bootstrap/stdin secret, real
administrative APIs, read-only bind-mounted PNG/GIF/APNG/WebP fixtures, and private tmpfs
metadata/cache. It verifies EXIF/UTC and image frame/cycle/total-play metadata,
plus SQLite's temporary rename/publication plans under the hardened runtime,
protected original/Range bytes, stable logical/revision/album IDs, failed-source
retention/recovery and denied source writes. Only its own fixture host directory is
renamed/modified to simulate an external source change; no production source or Compose volume
is read. This is native header/index execution, not a test of all codecs or storage backends.

## Compose preview example

**Docker preview with disposable media only.** Use this instead of the default
initialization commands for a fresh project. Use a local Docker daemon, trusted
stable paths and a disposable source outside the repository. Do not use a remote
Docker context, a source with submounts, or a tree other users can change during
startup. Host checks cannot prevent replacement between inspection and mounting.

1. Prepare a readable source with a regular `.mounted` marker and a small album
   directory containing a JPEG and PNG. Pre-create its own `.gallerygo/` (mode
   `0500`) containing only `tmp/` and `variants/` (both `0700`). All three
   directories must belong to service UID `65532`. Do not change ownership or
   permissions recursively on originals. Do not mount the two children separately.
2. Copy [config.previews.example.yaml](config.previews.example.yaml) to a private
   file outside the repository and source. Make it readable by the service and set
   `base_url` to your exact [HTTPS origin](#tls-and-reverse-proxy). The example
   enables manual scans only, up to 32 files, with one embedded worker.
3. From the repository root, use existing absolute paths with no symlinks,
   trailing slash, spaces or special characters. Choose an unused project name
   and loopback port. The launcher uses exported variables, not a project `.env`.

```sh
export GALLERYGO_SOURCE=/srv/gallerygo-demo
export GALLERYGO_CONFIG=/etc/gallerygo/demo.yaml
preview() { deploy/compose-previews.sh -p gallerygo-demo "$@"; }
preview config --quiet
preview build app
preview run --rm app migrate --config /app/config/config.yaml
preview run --rm app doctor --image-storage --config /app/config/config.yaml
preview run --rm app bootstrap-admin --config /app/config/config.yaml --username owner
preview up -d app
```

Stop on any failure. `observed` checks the directory layout, not writability or
atomic publication. Sign in over HTTPS, create a library, register **photos**
with a minimum matching the sample, and request a full scan. Check the scan and
four **Image preview** jobs for two images, then open the album and each image.
For a standalone worker, set `worker.embedded: false` before startup and use
`preview --profile worker up -d app worker`. Stop either setup with
`preview --profile worker down` (keep the named volumes). If paths are missing,
stop the demo with `docker compose -p gallerygo-demo -f deploy/compose.yaml --profile worker down`.

Always start through [compose-previews.sh](compose-previews.sh). The launcher
checks the source, marker, gallery directory and configuration **before** invoking
Compose. A direct `compose run` on Compose v5.1.4 created a missing `.gallerygo`
even though the merged config reported `create_host_path: false`. Do not invoke
[the overlay](compose.previews.yaml) directly or set `GALLERYGO_CHECKED_SOURCE`
yourself. Automatic restart is disabled for this demo. Both services retain the
read-only source and configuration binds; the only writable source mount is
`/source/.gallerygo`. Its permissions restrict writes to the two children.
Never expose any of these mounts through the proxy.

To test the launcher and example with a local image and temporary HTTPS, run:

```sh
python3 -I tests/integration/docker_ingest.py gallerygo:local --compose-previews
```

This uses two disposable projects, one per worker mode. A test override selects
one CPU and 384 MiB per service, the invoking non-root UID/GID and private temporary
DB/cache binds instead of the default named volumes. It checks missing and symlink
paths, mounted permissions, generated WebPs, authenticated reads, anonymous and
post-logout denial, and unchanged originals. It does not run a production proxy
or test other host filesystems.

To check that personal changes survive container recreation, use the same
fixture with Chromium installed on the host:

```sh
python3 -I tests/integration/docker_ingest.py gallerygo:local --compose-collections
```

In each worker mode a regular reader searches a scanned source by filename and
album title. The folder name includes English, Chinese and literal punctuation;
it must not match a filename search. The browser checks protected thumbnails and
display images (PNG before recreation, oriented JPEG afterwards), then opens the
album from the search results. The reader replaces a rating, adds a favorite, moves
it into a collection and deletes that collection **keeping favorites unfiled**.
The reader then files the album again and renames the destination. The test
recreates the Compose services with the same temporary storage, without a
rescan. A new browser signs in, repeats the searches, opens the renamed
collection and checks the cover, rating and assignment. Separate API reads compare personal data and
ETags across the restart and check that the administrator sees the shared
average but not the reader's private folder. This is a same-image restart,
not a version upgrade or backup restore.

## Source-local image storage limitation

**Opt-in Docker preview.** Use only a small,
disposable Linux source. The default remains metadata-only scanning. To try
previews, provision the source's own `.gallerygo/` (mode `0500`) and its `tmp`
and `variants` directories (mode `0700`) before starting. All three must belong
to the non-root service UID (default `65532`). Use a private local filesystem,
no symlinks, no other submounts and no shared access by other writers.

Add both binds to the existing service, keeping its database, cache and
configuration mounts. These `docker run` options assume `/source` is the declared
root and `/srv/gallerygo-demo` already exists with a mount marker:

```sh
--mount type=bind,src=/srv/gallerygo-demo,dst=/source,readonly \
--mount type=bind,src=/srv/gallerygo-demo/.gallerygo,dst=/source/.gallerygo
```

Never make the whole source writable. Configure every consumer consistently;
the HTTP reader also needs the same nested bind but can use it read-only.
Merge these settings into the private configuration, not the Compose file:

```yaml
scanner:
  generate_previews: true
  max_files: 32
worker:
  concurrency: 1
scheduler:
  enabled: false
```

Register the declared source, start a full scan, then open **Jobs** and check
**Image preview** results before reopening the album. See [worker limits and
retries](../docs/workers.md#opt-in-image-previews). No cache fallback is used.
To exercise both worker modes with ephemeral data and the invoking non-root UID
instead of the default UID, run `python3 -I tests/integration/docker_ingest.py gallerygo:local --previews`.

To check the image's default `65532:65532` without changing host ownership, run:

```sh
python3 -I tests/integration/docker_ingest.py gallerygo:local --default-user-previews
```

This requires a local Docker Engine with `volume-subpath` support. For each
worker mode, the test seeds a new local named volume with a tiny JPEG and PNG,
then mounts it read-only at `/source`. Only the same volume's `.gallerygo`
subdirectory is mounted writable within the source. The test checks protected
HTTPS reads and denial after logout. After stopping the server, it reopens the
volume read-only, compares all four WebP hashes to the responses, checks the
originals and removes its test volume. This does not verify ownership or mount
behavior on your deployment's bind paths. Test those separately.

For the browser check, install the repository's pinned Node dependencies and
Playwright Chromium on the test host. With a local image and a non-root user
who can run sandboxed Chromium, run:

```sh
python3 -I tests/integration/docker_ingest.py gallerygo:local --browser
```

This starts separate disposable databases and HTTPS loopback proxies for desktop
Chromium (embedded worker) and mobile emulation (standalone worker), one at a
time. Each browser trusts the temporary test certificate key for that run. It
creates a library and source, starts a scan, checks decoded JPEG/PNG previews,
then changes the administrator password and verifies that a second session loses
preview access. It checks both the absence of credentials and confirmation of
the specific logout marker, then signs in with the new password in a separate
browser context to manage grants.

In `--browser` the loopback test proxy omits `X-GalleryGo-Logout-Confirmed` on
the first successful sign-out check only. The browser must warn instead of
showing the sign-in form. Album and media metadata, the display and the original
must still be denied. **Check again** must obtain confirmation with the same
receipt without another logout POST. This simulates loss of a response header,
not removal of a cookie. Subsequent logouts exercise normal forwarding.

Both `--browser` and `--browser-mixed` leave an administrator sign-in form
open in another tab before sign-out. Submitting that form after sign-out must
return `409 VERSION_CONFLICT` without another form preparation or automatic
password retry. The tab must still receive `401` for the sample album, media,
display and original. A fresh sign-in must decode the same display again. This
checks a stale form submitted with the logout marker, not a request delayed in
transit or a browser that lost the marker.

The reader uses the administrator's signed-out browser, not a fresh context.
For a sample image, the album, album contents, media details, variant list,
display and original must be unavailable both after sign-out (`401`) and
before the reader receives access (`404`). The reader's album list must be
empty before the grant. After the grant, the reader must decode the same
display using the reader's own URL, not the administrator's bound URL.
Original downloads remain denied.

In both `--browser` and `--browser-mixed`, the administrator uses the Traditional
Chinese desktop or Simplified Chinese mobile interface to rename the album and
choose the other valid image as its cover. The picker must decode the generated
thumbnail without requesting the original. After reload, the indexed folder
label must still match the source. Before the grant and after revocation, the
reader's title search must be empty and the saved thumbnail unavailable. With
access, the reader must find the edited title and decode the selected WebP on
the album card with a reader-bound URL, not the administrator's URL.

Disabling the reader account blocks its session from reading
previews even after reactivation. A fresh login restores access through the
retained grant, but old scope-bound preview URLs and original downloads remain
unavailable.

The `--browser` check opens a generated display in a second reader session.
It simulates hiding the first session's account security tab with a revocation
confirmation open. Returning must dismiss the confirmation and check the login
before refreshing the session list, without revoking anything. After the reader
reopens the dialog and confirms, only the revoked session must lose access:
both the bound and unbound display URLs return `401` for GET, HEAD, Range and
conditional reads without validators. Reloading that page shows sign-in. The
first session can still open and decode the same display. This does not remove
pixels already displayed before revocation.

In `--browser`, the administrator follows the first-album guide in Traditional
Chinese on desktop and Simplified Chinese in mobile emulation. The check uses
Enter to open library creation and source registration, submits both forms and
starts a full scan. It switches back to English after the scan job link appears.

The authorized reader tries both Chinese locales on each device. After each
reload, the check opens **Account security**, verifies there are no administrator
links, then uses **Open my albums** and Enter to browse both images. It checks
focus, horizontal overflow and the same protected preview URLs and decoded
sizes as in English. The mobile reader checks use a 320 × 640 CSS pixel viewport.

In another isolated browser context, `--browser` simulates a tab switch on a
real display preview (PNG on desktop, oriented JPEG in mobile emulation).
It holds the session check on return and expects no preview image in the page
and no other API requests while waiting. With an unchanged login the browser
must fetch and decode the same protected display again. With a new login for
the same reader, the page must stay closed until explicit recovery. This tests
visibility events, not physical device suspension.

Before simulating the tab switch, the check reloads the document with the
same login and verifies a fresh response for the same protected WebP and its
decoded dimensions. It also replaces the reader's login while a generated
preview is visible, then replaces the administrator's login while a disable
confirmation is open. After advancing the browser clock to the session poll
without sending a tab hint, the check reloads each closed page. Only the
session API may be called during detection and reload. The view must stay
closed until explicit recovery, the old reader URL must be denied to the
administrator and the reader must remain active. This tests retained history
entries, not new links, discarded history state or every cookie arrival order.

The two-tab conflict check starts with a decoded display. The same reader signs
in again in a second tab. Between the successful login and its confirmation,
the fixture adds a synthetic invalid cookie to that isolated browser context.
Both tabs must receive a real `401` conflict and show recovery instructions
without a password form. The gallery removes the image and filename. GET, HEAD,
Range and conditional reads of the display URL, with and without page identity
parameters, must return `401` without `ETag` or `Content-Range`.

The browser then expires the short-lived test cookie naturally. With one
credential and the server's conflict marker still present, an explicit session
check and reopening the image page must remain blocked without a second login
submission. Album and media metadata, the display and the original must still
return `401`. This tests an observed conflict with a retained marker, not the
timing of two real cookie issuances or loss of the marker itself.

To repeat the browser check with mixed input, use `--browser-mixed` instead of
`--browser`. A corrupt JPEG and an unsupported BigTIFF header must produce a
failed scan with two diagnostics. Neither gets a preview. The valid JPEG and
PNG still produce four WebPs, including a usable automatic album cover. A
library grant allows browsing but does not expose the administrator diagnostics.

While the regular user has access, the fixture temporarily renames
one generated display WebP inside its own private variants directory. The test
checks that the READY listing remains but GET, HEAD, Range and conditional reads
return 503 without `ETag` or `Content-Range`. It restores the same file, retries
with the keyboard and verifies decoding without an original download. The UI
does not regenerate a missing file. This check does not use Compose volumes or
test other mount configurations or a physical phone.

Use `--browser-storage` for a successful JPEG/PNG scan with an unwritable
`.gallerygo/tmp/` in the disposable source. The browser filters failed jobs,
opens an **Image preview** job, checks the `IO_ERROR` guidance and follows
**Review sources** by keyboard without submitting another scan. No preview
files should exist. The separate `--previews` check tests recovery after fixing
the temporary directory permissions and rescanning.

Use `--browser-scans` to compare [album and source scans](../docs/sources.md#scan-an-album)
with real previews. After a full scan of two sibling folders, the test host adds
one small PNG to each disposable folder. The container's source bind stays
read-only. In a fresh browser, **Scan this album** must index only the selected
folder's new image. An incremental source scan then picks up the other image.
Both scans must preserve the earlier media and the last full-scan timestamp.
The check decodes both new thumbnails and displays, verifies denial after logout,
and checks all four originals and the eight generated WebP files. This tests
which updates are published, not how much of the source the worker walks.

Use `--browser-pages` for a separate pagination check with 31 one-image albums.
Each browser scans its own disposable source and waits for 62 preview jobs.
The administrator sorts by name, uses the keyboard to reach the last album,
opens its oriented JPEG and reloads the detail page. The image must decode
again at the same URL. Returning via the album must preserve the sort and
cursor, with working previews on the last and first pages. Saved page and
preview requests must fail after logout. This is a functional check, not a load test.

New scans exclude `.gallerygo/` and confined symlinks into it; they reject nested
mount crossings and fail closed when the required Linux `openat2` protection is
unavailable. Direct old `.gallerygo/` album/media paths are hidden from normal
reads. Original downloads, preview reads and static-image inputs reject symlinks
into that tree and files reporting anything other than one link, including legitimate
hard-linked originals. After upgrade even legacy cached previews require a healthy,
verifiable source and original up to 64 MiB. Outages block delivery without deleting
files or rows.

**Upgrade from schema 0037 or earlier:** stop all processes and back up metadata
before migration. Use matching server and worker builds. Run a full scan of each
source after migration `0038` even if you already scanned under `0037`. Previous
path-derived albums and people stay hidden until the scanner maps those paths
again. A root check is not enough. Review `UNSAFE_ENTRY` diagnostics before
relying on the results. Stored history and prior client copies can remain.
Keep current source mounts read-only
and use only disposable development media until source-local storage, complete
old-index protection and scan behavior are verified with the deployment mounts.

To rehearse the verification upgrade with two **trusted local builds**, use a
schema 0036 image with the legacy fixed-name session cookie and preview configuration
support, and the current schema 0041 image with credential-specific cookies,
login reservation checks and legacy cache image restrictions.
Supply the new image first:

```sh
python3 -I tests/integration/docker_ingest.py gallerygo:local --upgrade-from gallerygo:previous
```

The test creates its own local volumes and mounts a tiny source read-only in
both containers. The older server scans three PNGs across two albums. Each
album has one file hard-linked into the private tree; only the first also has
an independent file. After a restart and two stopped-volume copies, only the
working copy is migrated. The old index must be hidden until a rescan.

The first rescan restores the independent media ID and revision but leaves
the second album and its personal history hidden, even for a granted reader.
The host fixture adds a new independent PNG to that folder without changing
any existing file. Another full scan restores the same album and reader history,
with only the new image visible and selected as the cover. **Both scans must
fail** with two `UNSAFE_ENTRY` diagnostics. Neither linked image becomes
readable. See the [hard-link policy](../docs/source-hardlink-policy.md).

The same HTTPS cookie jar authenticates across the upgrade. Signing in again must replace the
legacy cookie, leave only the new session active and preserve the rating. Logout
must remove that cookie and deny further access. The test checks the originals
and the live and backup database hashes. The test does not accept a
production volume or source, generate previews, or replace the separate browser
and offline restore checks.

To check previously published **source-local** images, use the same two trusted
builds with `volume-subpath` support:

```sh
python3 -I tests/integration/docker_ingest.py gallerygo:local --upgrade-previews-from gallerygo:previous
```

The old embedded worker generates four WebPs from a PNG and an oriented JPEG
on a disposable named volume. The upgraded service mounts both the source and
its `.gallerygo` subtree read-only, so it cannot replace those files. Before the
full scan, saved preview URLs must return 404 without validators, including on
HEAD, Range and conditional requests. After the scan, the same URLs must serve
the same bytes with the same ETags. The drill also checks media IDs, revisions,
the rating and original files. It does not establish the provenance of older
separate-cache records or test every possible alias.

Both upgrade drills also save a regular reader's rating, favorite and view in
the old installation. Before rescanning, even a reader with a library grant
receives 404 without an ETag on reads and retries of those requests. After the
album is verified, the same values and ETags return without counting a second
view. Removing the library grant blocks reads and retries again. Before the
rescan, only the administrator can read the tested audit and scan job history;
the drill checks those responses for the fixture filenames and source paths.
This does not inspect or sanitize all retained history. Protect the database
and every backup as private data.

### Upgrade a verified gallery without rescanning

Use two distinct trusted local images: a pre-search 1.0 milestone build with
schema 0041 and a search-enabled 1.1 candidate with the same schema. This is
separate from the legacy 0036 drills above. It needs Docker `volume-subpath`
support and uses only disposable data, not an existing installation.

```sh
python3 -I tests/integration/docker_ingest.py gallerygo:local --upgrade-gallery-from gallerygo:milestone
```

The baseline scans two images, publishes four WebPs and saves an administrator
rating plus a reader's rating, filed favorite and view. After stopping the old
service, the drill copies its metadata twice and runs the new image's migration
command twice on the working copy only. Both source mounts are read-only on the
new service. The drill checks the original scan generation, media and revisions,
sessions, private collection, personal records and their ETags, shared average
and preview hashes. It searches the retained index by title and filename, then
removes the reader's grant on the working copy and checks that searches return
no results and preview reads are denied. The baseline and backup database file
hashes and original files must remain unchanged. This is an HTTPS API check,
not an in-place production upgrade or a substitute for a backup.

## Custom configuration

Copy `deploy/config.container.yaml` to an ignored local configuration, edit it,
and bind-mount it read-only at `/app/config/config.yaml` using a local Compose
override. Set `base_url` to the eventual HTTPS browser origin. Keep source mounts
read-only and separate from `/data`, `/cache`, and `/app/web`.

Source `name`, `root`, and `marker` are accepted configuration fields. The marker
must be provisioned by the storage owner inside the actual mounted filesystem,
not auto-created by GalleryGo. The application validates these fields and root
separation; original reads also require the indexed source name/root to match the
configured allowlist, the private path/marker pin and current inventory epoch to
match, and a readable live marker. Register declared names and inspect reachability
through the [source API](../docs/sources.md); no API accepts arbitrary root paths
or creates a missing mount. Mount sources read-only, with appropriate
`nodev`/`nosuid`/`noexec` policy and verified storage I/O timeouts. Root confinement does
not make stalled kernel filesystem calls cancellable. See [protected media](../docs/media.md).
The image includes native scan execution: `serve` starts its embedded consumer by
default, and `gallerygo worker --config ...` can consume without a listener or web
assets. See [worker operation](../docs/workers.md) for limits and a dedicated-process
configuration. Keep the DB on the same host and configure every process with the
same source pins. Enabled consumers schedule active registrations automatically;
set `scheduler.enabled: false` in every consumer for manual-only scans. Source API
calls do no synchronous scanning or filesystem creation. The host build supports
[controlled AVIF/video metadata](../docs/media.md) only when a trusted system FFprobe and
mandatory Linux isolation are available. Static grid/generic AVIF and controlled
classic TIFF metadata also require the fixed libvips header profile with its trusted
loader dependencies. HEVC-coded HEIF/HEIC stills additionally require the trusted
libheif HEVC decoder; AVIF requires its AV1 decoder. Neither header capability
establishes full codec or preview support. This image does not provide the fixed
FFprobe or libvips header executables; the bundled FFmpeg shared libraries do not
substitute for them. Affected paths report explicit failed/unsupported work, not
successful decoding.
Do not disable isolation or add a public original-file fallback to make it work.

For a port change, use the provided non-secret environment example:

```sh
cp .env.example .env
docker compose --env-file .env -f deploy/compose.yaml up -d
```

Do not mount a directory containing `.env`, TLS keys, metadata databases, or media
originals as `web_root`.

## Optional standalone worker

The `worker` Compose profile adds a listener-free consumer using the same hardened
runtime settings and local metadata/cache volumes:

```sh
docker compose -f deploy/compose.yaml --profile worker up -d
docker compose -f deploy/compose.yaml --profile worker exec worker gallerygo healthcheck --worker --config /app/config/config.yaml
```

By default this adds capacity alongside the embedded consumer. To dedicate processing
to the worker, mount a consistent private config into **both services**, set
`worker.embedded: false`, and keep `worker.required: true`. Mount the same declared
sources read-only into both. The server returns 503 until a committed worker
heartbeat is present. For deliberate metadata-only operation without any consumer,
set both worker flags false and disable scheduling in every remaining consumer.

The profile overrides the image's HTTP health check with the database-backed worker
probe. It reports shared dependency readiness, not a particular PID or codec proof;
the supervisor separately observes the main process. See [health semantics](../docs/health.md).

## TLS and reverse proxy

The application listens on internal HTTP and expects TLS to terminate at a trusted
reverse proxy. Bind the backend to loopback or a private container network. The
proxy must set HSTS on HTTPS responses and must not publicly cache `/api` or any
authenticated media route. Preserve request methods, Origin, cookies, ETag,
Range, If-Range, and streaming response bodies. Forward each `Set-Cookie` field
separately: rotation issues a new cookie and expires the previous one. Do not
filter cookies by a fixed session name. Preserve `__Host-gallerygo_logout-`
markers and `__Host-gallerygo_session-conflict` as well as session credentials.
Forward `Set-Cookie` even on 401 and 409 responses. Stripping a marker can
restore access from a delayed login. Forward `X-GalleryGo-Session-Cookie` on
401 responses unchanged so the browser can distinguish absence from conflict.
Also preserve `X-GalleryGo-Logout-Receipt` on the `204` logout response and
subsequent `/auth/me` request, and `X-GalleryGo-Logout-Confirmed` on its `401`
response. Do not log these headers or add them at the proxy. The anonymous
proxy check cannot test this exchange; verify a real logout with a test account.
Do not add a public static alias for source or variant storage.

For local development, install Caddy through your operating system's trusted
package source, then run the provided proxy in a separate terminal:

```sh
caddy run --config deploy/Caddyfile
```

Trust only the CA created by your own local Caddy instance. Where appropriate,
`caddy trust` installs that local CA and may require administrator permission;
verify its identity before approving. Then open `https://localhost:8443/login`.
For a deployment hostname, configure your trusted reverse proxy/certificate instead
and set GalleryGo's `base_url` to the exact same HTTPS origin. Do not use browser
certificate-bypass flags in production.

The public connection page can be smoke-tested over loopback HTTP at `/status`.
Authenticated mutations intentionally reject an HTTP or different Origin. Cookies
remain Secure/HttpOnly/host-only. The application shell receives a fresh style
nonce per response so Radix's scroll locking works without unsafe-inline or
unsafe-eval CSP exceptions; never cache HTML independently of its CSP header.

### Isolated Nginx browser check

[nginx.conf](nginx.conf) is a standalone local test configuration, not an
override for the Compose services. Use a
trusted local Docker Engine on Linux amd64 and the same browser prerequisites
as `--browser`. This check needs both the local GalleryGo image and the Nginx
image `nginx@sha256:0e52bd054126cdc040b1276c0af347aeb02a41b9cfe305d6094767ac30e97949`
already present. The fixture never pulls an image.

```sh
timeout 330s python3 -I tests/integration/docker_ingest.py gallerygo:local --browser-nginx
```

The test starts a dedicated non-root Nginx container with only the configuration
and temporary certificate and key bound read-only. The disposable GalleryGo
container shares that network namespace and listens on `127.0.0.1:8080` inside
it. Only TLS port 8443 is published, on a random host loopback port. The
fixture derives `base_url` from that port. Neither the source nor the database
is mounted in Nginx. No host trust store or existing proxy is changed.

On Linux amd64 with Docker Engine 29.5.3, Nginx 1.30.6 passed the earlier
[anonymous HTTPS checks](#check-the-https-proxy-before-signing-in) and the
browser workflow in desktop Chromium and Pixel 7 emulation. That run predates
the conflict marker checks. The test verified
certificate rejection without the test CA and private preview responses for
HEAD (200), Range with If-Range (206) and If-None-Match (304).
The local certificate and loopback-only configuration are not for deployment
on a public hostname. This does not test Caddy or your own certificate chain.

### Check the HTTPS proxy before signing in

On a trusted client with Python 3, check **your own** deployment using its exact
browser origin (lowercase ASCII host, no trailing slash or default `:443`).
Use the system trust store or pass a verified CA certificate bundle for this
command only. Never supply a private key, password, cookie or URL with user info.

```sh
timeout 40s python3 -I deploy/check_proxy.py https://localhost:8443
# Alternatively, for a private CA:
timeout 40s python3 -I deploy/check_proxy.py https://localhost:8443 /path/to/trusted-ca.pem
```

The check connects directly, verifies the certificate and hostname, and does
not follow redirects. Five anonymous `GET /api/v2/auth/me` requests should all
return 401. The first sends no cookie and expects `absent`. The others use
synthetic cookies and expect `conflict`: one invalid session, the conflict
marker alone, two invalid sessions together, and one invalid logout marker.
Only the two-session response should set a cookie: exactly one host-only
`__Host-gallerygo_session-conflict=1` with `Secure`, `HttpOnly`, `SameSite=Lax`,
`Path=/` and `Max-Age=2592000`. The check never replays a received cookie.
Two `POST /api/v2/auth/login` requests with `{}` check that the configured Origin
reaches validation (422) while `Origin: null` is rejected (403). These are expected
errors, not sign-in attempts with a password. No browser cookies are read or stored.

The check expects the example's strict response profile: one positive HSTS
`max-age` (optional `includeSubDomains` and `preload`), `Cache-Control: private,
no-store`, no other `Set-Cookie` and a small problem JSON response. On failure,
check that the server supports the conflict marker, verify the indicated proxy
header or compare `base_url` with the browser origin. Do not skip certificate
checks. A pass does **not** verify `Set-Cookie` on 409, actual cookie rotation,
authenticated media, browser trust, every cache path, or that valid credentials
are always forwarded. The [isolated Compose check](#isolated-compose-check)
exercises this tool against a temporary test proxy, not Caddy or your deployment.

## Health and logs

```sh
docker compose -f deploy/compose.yaml ps
docker compose -f deploy/compose.yaml logs --tail=100 app
docker compose -f deploy/compose.yaml exec app gallerygo healthcheck --config /app/config/config.yaml
```

- `/api/v2/health/live` only proves the process is alive.
- `/api/v2/health/ready` checks the DB, required committed worker heartbeat and
  recent source observations. Source warnings return 200/degraded without disabling
  metadata; missing required workers or failed checks return 503.
- `healthcheck --worker` checks shared worker/source readiness without HTTP or assets.
- `doctor` checks migration history and SQLite integrity. The optional
  `doctor --image-storage` also observes pre-existing private source directories.
  Its `legacy_image_review` section counts held cache rows and current scan
  preset reservations. These are advisory counts, not job failures. The check
  does not test writing, atomic rename or storage compatibility. See
  [source-local image layout checks](../docs/sources.md#source-local-image-layout-checks).
- Logs are structured JSON on stderr. API failures include a request ID.

Source observations are bounded database reads, not live source I/O in HTTP or proof
of completed inventory. CLI config validation still resolves filesystem paths.
Complete codecs, disk-budget and operational dashboards remain release work; do not
infer storage or device compatibility from a successful health response.

## Upgrades and recovery

1. Record the current image and configuration. Block traffic, disable automatic
   restarts and stop **all** servers, workers and other database clients. Verify
   that they have stopped. Keep the old image available for recovery.
2. Follow the [offline backup procedure](../docs/backup-restore.md#before-backing-up).
   Preserve the entire stopped metadata directory, including any WAL sidecars,
   and the private configuration. Rehearse the upgrade on a separate working
   copy, never on the retained backup.
3. Run `migrate` with the new image and the intended configuration, then run
   `doctor` before starting the matching server and worker builds. Stop on error.
   Browsers with a logout marker must sign in again to replace a pre-`0040`
   session. Do not strip markers.
4. Keep access restricted while checking readiness, logs and the browser
   connection page. When crossing `0037` or `0038`, run a full scan of each
   source to verify the old index. Check the scan and preview jobs separately.
   Migration `0041` [withholds old separate-cache images](../docs/media.md#private-source-local-staging)
   without deleting them. A rescan does not release them. Retain the old cache
   privately; check `doctor --image-storage` for reserved preset versions that
   may prevent new publication.

Never edit an applied migration to make its checksum pass. A future or altered
schema deliberately blocks startup. Restore a matching application/database pair.
There is no destructive automatic rollback and no legacy GalleryGo migration.

Do not copy only `gallerygo.db` while it is open in WAL mode. The
[offline backup and restore procedure](../docs/backup-restore.md) describes stopping
all database clients, copying the complete metadata directory, protecting a separate
backup, and securing an isolated restored copy before reconciling access. A restore
can roll back passwords, disabled accounts and grants; session invalidation alone
does not repair these changes. To exercise a stopped-volume restore with the
local deployment image and **only disposable data**, run:

```sh
python3 -I tests/integration/docker_ingest.py gallerygo:local --recovery
```

The drill creates its own three local named volumes (live, retained backup,
working restore) and removes only those labeled for that run. It does not use or
stop Compose services, open your existing volumes or back up your installation.
See [what this drill verifies](../docs/backup-restore.md#container-recovery-drill).
For an actual recovery, identify the correct stopped volume and configuration
before copying. Keep the backup read-only and separate from the working copy.
Online backup is not implemented.

`docker compose down` stops the deployment without removing named volumes.
Do not add `--volumes` unless you explicitly intend to destroy your local metadata
and cache. Source media must never be part of such a cleanup operation.

## Verification boundaries

Linux amd64 image build and rootless/read-only smoke tests are automated. An ARM64
cross-build does not prove ARM64 runtime behavior. Storage failures and actual
Android/iOS browser storage/seek behavior require separate device evidence before
a production release.
