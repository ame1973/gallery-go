# Source configuration and scanning

Administrators can register declared source roots, inspect root reachability and
request a full or incremental scan in the browser. Advanced mapping and safety policies remain
available through the HTTPS API. They can also [enqueue durable scan intents](jobs.md),
which the embedded or standalone [native worker](workers.md) can execute. Enabled
consumers schedule active registrations automatically; later configuration changes
remain API-only.
Registration and reachability endpoints do no synchronous scanning; background
policy dispatch is separate. A fresh installation has no indexed media until
healthy scan publication.

**Source-local artifacts:** complete, incremental, and album-target inventories
exclude the source-root `.gallerygo/` tree and confined symlinks into it. A Linux
`openat2` no-symlink, no-cross-mount open pins each resolved path before reading;
unsupported platforms or kernels and nested source mounts fail the scan closed.
Safe confined symlinks elsewhere remain supported. Direct reserved album targets
and existing symlink targets into that tree are rejected. Source-byte readers reject
files or markers resolving into `.gallerygo/`; reachability checks reject such markers
and use the same no-cross-mount boundary. These source reads require Linux
`openat2`; unsupported hosts and nested mount crossings fail closed. Register
each desired mount root separately rather than relying on nested mounts. Root and
marker identities are rechecked before a walk succeeds. Marker path checks do not
establish hard-link provenance or detect every mount alias. Temporary-directory tests do
not establish behavior on other filesystems.

Directly indexed source-root `.gallerygo/` album and media paths from an older
build are hidden from normal album/media reads and content requests, and rejected
as static-image worker inputs. Original downloads, preview content reads and still-image
preparation reject old symlink aliases into the reserved tree. They also fail
closed unless the source inode reports exactly one link; this
conservatively blocks legitimate hard-linked originals as well. See the
[hard-link decision](source-hardlink-policy.md). Their database rows are not
deleted. Migration `0037` hides source-entry media and their READY listings
until a new scan verifies the corresponding paths. This is a scan-time check,
not a live probe on every metadata request. Migration `0038` also hides prior
path-derived album and person labels until a scan publishes their mapping again.
Manual albums without a source path are unaffected. Stored preferences, change
records and data retained by clients are not deleted. Do not connect sensitive sources
or rely on those prior entries as safe originals. Complete protection for old
indexes remains a release blocker.

All paths below are relative to `/api/v2`. Use an active administrator's session,
configured `Origin`, and session-bound `X-CSRF-Token` as described in
[authentication.md](authentication.md). Responses are private and `no-store`.
Ordinary users receive `403 ADMIN_REQUIRED`; missing, disabled, revoked, or expired
sessions receive `401 UNAUTHENTICATED`. Authorization is rechecked in transactions.

## First source: isolated local demonstration

This development build has unresolved authentication limitations. Previews require
[opt-in container configuration](../deploy/readme.md#source-local-image-storage-limitation).
Use only a disposable local test image and account; do not
expose the server to the Internet or connect sensitive media. Source registration
and a full scan can be requested in the browser after configuring the declared root.

1. Prepare a disposable source directory containing a readable regular marker and at
   least one supported test PNG in a subdirectory such as `Album/`. The application
   does not create the source, marker, or media. Mount or grant the GalleryGo process
   read-only access. Use a path separate from its SQLite database, cache, and web
   assets; never use private media for this local demonstration.
2. In the private YAML configuration, [declare the absolute source root and marker](#declare-storage-outside-the-api)
   with the name `demo`, then set `scheduler.enabled: false` in every consumer for
   this manual-only example. Leave both `worker.embedded` and `worker.required` set
   to `true`, migrate, bootstrap an administrator once, and start `serve` behind a
   trusted HTTPS reverse proxy matching `base_url`. See [deployment](../deploy/readme.md).
3. Sign in as the bootstrap administrator in the browser. For API alternatives,
   use an HTTPS client with a cookie jar, read `/auth/csrf`, and send the configured
   `Origin` and `X-CSRF-Token` on mutations. API paths below are relative to
   `/api/v2`. Do not put passwords, cookies, or CSRF values in command arguments,
   URLs, or shell history. See [authentication](authentication.md).
4. In the administrator browser, choose **Libraries** and create a library named
   `Demo`; its ID appears in the list. Alternatively use `POST /admin/libraries`
   with a new `Idempotency-Key`. The active library starts with no regular-user
   grants. `GET /admin/source-roots` should list the declared `demo` label, never
   the private filesystem path.
5. Choose **Sources**, then **Register source**. Select the declared `demo` label
   and the active `Demo` library, keep the minimum at 1, and submit. The form selects
   only configured labels, not filesystem paths. Alternatively, use `POST /admin/sources`
   with a new `Idempotency-Key` and JSON containing the library ID, `root_name`
   set to `demo`, and `minimum_files` set to 1. Both use album depth 1 and person
   depth 0; see [folder mapping](#folder-mapping). Registration does no synchronous
   scan; an enabled scheduler may enqueue one separately.
6. In the administrator browser, open the registered source. **Check reachability**
   optionally records whether the root and marker are readable; it does not scan or
   prove image storage is ready. Choose **Start full scan**, then **View scan job**.
   Alternatively, send `POST /admin/scans` with a
   new `Idempotency-Key` and JSON `{ "mode": "full", "source_id": "<source-id>" }`.
   A `202` response is acceptance, not a completed scan. Follow the job until it
   reaches a terminal state; check `status` and the individual work counts, not just
   `done`. A failed or dead job needs inspection, not an assumed success. See
   [job controls](jobs.md).
7. Once the scan succeeds and publishes the sample, sign in as the administrator and
   open `/albums`, then the generated album and media detail. No group grant is needed
   for this administrator's active, consistent source. If its actual account has
   `download_original: true`, the detail page offers **Download original**; otherwise
   the policy must be changed explicitly, which revokes the changed account's sessions.
   With the default configuration a missing preview is expected. With generation
   enabled check the [separate preview jobs](workers.md#opt-in-image-previews).
8. To test a regular account, create a group, grant it to the library, add the account
   to the group with fresh ETags, and separately enable original-download permission if
   appropriate. A library grant alone does not allow original downloads. See
   [configure access safely](access.md#configure-access-safely) and
   [account policy](administration.md#versioned-policy-changes).

For each intended POST use a distinct idempotency key, and use the same original key
and body only to retry a lost response. The server preserves indexed data when a root
or marker becomes unavailable; never use a failed check as permission to purge files.

## In the browser

Administrators can choose **Sources** or open `/admin/sources` to browse live,
30-item source pages and inspect one source's recorded state, configuration match,
mapping, schedule and inventory generation. **Register source** offers bounded,
independently paginated lists of declared root labels and active libraries. It uses
the default album/person depths (1/0), a 60-second poll and 86,400-second full-scan
interval. Set a whole-number full-scan minimum from 1 to 1,000,000,000; the browser
starts at 1, while the API also supports 0. It does not create roots, markers, files
or grants. If a configured root is missing from the list, check the server's private
YAML and the next page. Registration only records configuration; it does not prove
reachability or scan completion. **Refresh** reads current metadata; it does not
run a reachability check or scan. On a source detail page, **Check reachability**
records whether the root and marker are readable and updates the displayed observation.
A completed check may report `unavailable`; `healthy` does not prove a completed
inventory, writable image storage, atomic publication, or a generated preview.
It does not create or modify source files.

On an active, configured source, choose **Scan mode**. Use **Full scan** (the
default) for initial setup and when an upgrade requires a full scan. For routine
updates choose **Incremental scan**, then **Start incremental scan**. This mode
still walks and verifies the source and enforces the minimum file count. It can
index additions and mark absent entries unavailable, but does not advance the
last full scan time or count as full-scan evidence for quarantine. Neither mode
modifies originals.

Changing the mode does not submit a request. **View scan job** opens the last
accepted job, not a guarantee of completion. Check its status before explicitly
requesting another scan: an equivalent active request may return the same job.

### Scan an album

Administrators can open an album and choose **Scan this album**. This requests
an incremental update of the album's indexed folder and descendants. If the
album maps to the source root, that includes the whole source. The worker still
walks and verifies the source, including the marker and minimum file count.
This is not a shortcut around source checks or a full scan. Originals are never
modified. The request uses only the album ID, not a path; the server resolves
its current mapping. A missing or unmapped album does not trigger a broader scan.
Follow **View scan job** to check completion, then reopen the album for new data.
If acceptance is uncertain, check **Jobs** before making another request.

### Scan diagnostics

If a scan reports **Failed** and the job page lists issues, select **View scan
diagnostics** to jump to the affected entries. `INVALID_MEDIA` means the input
could not be validated. `CODEC_UNAVAILABLE` can mean an unsupported format (such
as BigTIFF) or an unavailable decoder. Neither code means the file was deleted.
Other images may still appear in **Albums**. Diagnostics are administrator-only
historical records, not proof of current source health. Check any affected originals
and backups before deciding how to proceed; GalleryGo does not modify or delete
originals. Indexed image metadata does not mean that a preview was generated.

Registration, reachability checks and scan requests use fresh idempotency keys and
are not retried automatically. A reachability check requires the exact strong source
ETag from the displayed detail, a current administrator session and session-bound
CSRF. A version conflict requires refreshing the source before a new check. Each
schedules a 15-second deadline, which browser throttling or page suspension can delay.
If registration is uncertain or the page is left during submission, check all
**Sources** pages before trying again. If a reachability result is uncertain, refresh
the source before deciding whether to check again; its filesystem operation may still
be running or the result may already be recorded. If a scan result is uncertain,
inspect **Jobs** before starting another scan. A browser abort does not guarantee
server cancellation or cancel a committed job; a stalled kernel filesystem call
may also outlast the browser deadline.

List and detail reads are separate, not an atomic snapshot. Old details are hidden
while a request is pending or has failed; revocation is not detected instantly
without another request. An expired or scope-changed cursor requires returning to
the first page. Physical root paths, marker names and private configuration pins
are not shown. Source editing and deletion remain available through the API, not
this interface.

Each source read sends [account and scope expectations](authentication.md#optional-read-identity-expectations)
from the current session and verifies both response echoes before showing results.
Missing or mismatched echoes are rejected and trigger session revalidation.
Registration, reachability checks and scan actions also compare the displayed account,
session and scope with their CSRF responses and refuse known context changes. Server authorization and
source configuration fencing still apply. These checks do not resolve delayed browser
cookie ordering or make the current development build safe for sensitive data.

## Source-local image layout checks

The optional `gallerygo doctor --image-storage --config config.yaml` observes each
configured source label and its pre-existing image storage layout, in addition to the
ordinary database and schema checks. On Linux amd64/arm64 it requires a readable
confined source marker and existing `.gallerygo/`, `.gallerygo/tmp/`, and
`.gallerygo/variants/` directories. These three directories must each be owned by
the effective service user with mode `0700`, except that a matching nested
`.gallerygo/` bind can also have mode `0500` (required by the private staging
path to restrict writes to its two subdirectories). Symlinks are rejected on these
three directory paths. The marker may use a confined symlink but cannot cross a
mount or resolve into the reserved tree; `tmp` and `variants` cannot cross mounts.
A nested bind at `.gallerygo/` can be observed only when its mount ID, device,
filesystem and represented backing path match that source-local subtree; stacked
mounts at that point are rejected. Other nested mounts are not surveyed. Linux
`openat2` and accessible `/proc/self/fd` are required; the nested-bind case also
requires mount IDs from `statx` and readable `/proc/self/mountinfo`. Unsupported
hosts, kernels or ambiguous observations fail closed.

On completion, the command returns JSON containing root labels with `observed` or
`unavailable`, not physical paths or marker names. An unavailable entry includes a
safe reason: `SOURCE_UNAVAILABLE` for an inaccessible or changed source/marker,
`IMAGE_LAYOUT_UNAVAILABLE` for missing or rejected directories, or
`IMAGE_LAYOUT_UNSUPPORTED` on unsupported platforms. An unavailable `openat2` can
be reported as `SOURCE_UNAVAILABLE` because the marker check also needs it; an
unavailable `/proc/self/fd` is reported as a layout failure. The report does not
distinguish every filesystem cause. If any configured layout is unavailable, the command writes the
report and exits nonzero. An empty list means no sources were configured. A
cooperative 30-second budget covers the review query and layout checks; cancellation or expiry returns
an error instead of an incomplete report. The check never creates or repairs a source,
marker or directory, and never writes an image or test artifact.

The same JSON report includes a database-wide `legacy_image_review` object,
even when no source is configured or a layout is unavailable:

- `held_rows` counts all image variant records withheld by migration `0041`,
  including old revisions and failed or retired records. It is not a file count.
- `current_preset_conflicts` counts the subset on their owning media's current
  revision that reserve the exact name and version of a scan preset (`thumb_320`
  or `display_1920`). A reservation prevents publication at that key even if
  the old file is missing. One image can occupy two keys. The count does not
  check whether the source is active or the image is eligible for a preview.

These counts are advisory and do not affect exit status, readiness or access.
Keep the report private. Do not delete retained records, move old cache files
or clear review flags. See [upgrade restrictions](media.md#private-source-local-staging).

**Observed is not ready:** even a matching represented mount path cannot prove
hidden backing aliases or remote filesystem behavior. This point-in-time read does
not establish source read-only status, destination writability, atomic rename or
protection from later changes. It does not run a decoder, publish a variant, or
test end-to-end storage behavior. It cannot guarantee a deadline for a stalled kernel filesystem
call. Operators must test real production and reads on their target filesystem
before relying on image storage.

## Declare storage outside the API

The operator declares an allowlist in the private YAML configuration:

```yaml
sources:
  - name: family
    root: /sources/family
    marker: .gallerygo-source
```

Names are unique labels of 1..64 UTF-8 bytes without control characters. They are
not filesystem paths. Relative roots resolve against the configuration file, and
roots must not overlap database, cache, web storage, or each other. Markers are
normalized root-relative paths without traversal or backslashes.

The mounted source must already contain a readable regular marker file. GalleryGo
never creates roots, markers, or source files. Use trusted read-only source
mounts and appropriate filesystem timeouts; a Go context cannot guarantee that a
blocked kernel filesystem call immediately stops. See [deployment](../deploy/readme.md).
The API cannot add a new arbitrary filesystem path to the allowlist.

`GET /admin/source-roots` lists only `{root_name}` labels in sorted order. It never
returns physical paths, marker filenames, or private configuration digests. Lists
use default limit 30, maximum 100, and opaque account/scope/collection-bound cursors.

## Register a source

`POST /admin/sources` requires a new `Idempotency-Key` and accepts:

| Field                        | Default                       | Meaning                                                                         |
| ---------------------------- | ----------------------------- | ------------------------------------------------------------------------------- |
| `library_id`                 | Required                      | Existing destination library ID. Its grants remain mandatory.                   |
| `root_name`                  | Required                      | Exact YAML allowlist label, not an absolute or relative path.                   |
| `mapping`                    | Album depth 1; person depth 0 | Optional full mapping object described below.                                   |
| `active`                     | `true`                        | Whether this source's albums and content may be visible.                        |
| `minimum_files`              | `0`                           | Completed whole-source scan safety guard, 0..1,000,000,000.                     |
| `poll_interval_seconds`      | `60`                          | Dispatch interval, 10..86,400 seconds; full until healthy full evidence exists. |
| `full_scan_interval_seconds` | `86400`                       | Periodic full policy, at least the poll interval and at most 604,800 seconds.   |

For example:

```json
{
  "library_id": "<library-id>",
  "root_name": "family",
  "mapping": { "album_depth": 2, "person_depth": 1 },
  "minimum_files": 100
}
```

The response is `201` with source metadata, `Location`, and a strong `ETag` of the
form `"source:<id>:<version>"`. A root label or canonical path already registered
to a source returns `409 SOURCE_ROOT_IN_USE`. An undeclared root or invalid policy
returns `422 VALIDATION_FAILED`. No default library grant is created.

Root paths, private path/marker pins, worker capabilities, and arbitrary source
credentials are not input fields. Unknown names, explicit nulls, duplicate keys,
case-folded nested names, and oversized/invalid JSON are rejected rather than
silently interpreted as a different mapping.

### Folder mapping

Depth counts **directory segments from the declared root**, not the file itself.
Both values range from 0..16, and `person_depth` must not exceed `album_depth`.

- `album_depth: 2` maps `Alice/Trip/deeper/photo.png` to album path `Alice/Trip`,
  source title `Trip`.
- `person_depth: 1` maps the optional person label to `Alice`.
- `album_depth: 3, person_depth: 2` supports layouts such as
  `Region/Alice/Trip/photo.png`; there is no hardcoded two-level directory layout.
- `album_depth: 0, person_depth: 0` groups the source root as one album without a
  person. Files shallower than the configured depth use their actual parent;
  root-level files remain in the root album instead of disappearing.

The `mapping` object is a **full replacement**. Missing member depths in an
explicit mapping object are zero; `{}` explicitly groups the whole source. Omit
`mapping` entirely on creation to use album depth 1/person depth 0. Display-name
and other indexed overrides are not rewritten by a configuration edit.

## Inspect or change

- `GET /admin/sources` returns a bounded stable-ID page.
- `GET /admin/sources/{source_id}` returns metadata and its current `ETag`.
- `PATCH /admin/sources/{source_id}` accepts any nonempty subset of the creation
  fields and requires the exact current `If-Match` plus Origin/CSRF.
- `DELETE /admin/sources/{source_id}` requires `If-Match` and only removes an
  **empty registration**. Indexed albums or entries return `409 SOURCE_NOT_EMPTY`.
  Deactivate an indexed source instead; this endpoint never purges its index or
  original files. Job, attempt, committed [scan diagnostic](jobs.md#inspect-per-entry-diagnostics)
  and audit history remain, including historical source/configuration identifiers.

Missing `If-Match` returns `428 PRECONDITION_REQUIRED`; malformed, weak, wildcard,
multiple, or cross-resource tags return `400 INVALID_PRECONDITION`. A stale version
returns `409 VERSION_CONFLICT`. Reload current metadata before deciding on a new
change. A no-op preserves versions, scopes, and pending jobs.

Real configuration changes increment both `version` and `config_version`, rotate
old/destination library authorization scopes without reviving/revoking valid login
sessions, cancel stale source work, and reset reachability to `unknown`. Existing
indexed rows, favorites, ratings, and display overrides remain untouched. A source
moved to a different library hides mismatched old albums from **every account**
until a healthy inventory publication reassigns them. Deactivating a source hides
its metadata and bytes even from administrators.

`configured` means that this process's YAML path/marker registry matches the
source's private pin. It is independent of network/mount reachability. After
changing YAML roots/markers, restart relevant processes with consistent config and
PATCH the same `root_name` with its current ETag to explicitly adopt a changed pin.
Old processes cannot publish or serve originals under a mismatched pin. Original
entries also require the current configuration epoch; a root probe alone cannot
make an older inventory authoritative. Preview content, including previously cached
variants, now requires a healthy, verifiable source. Outages retain the index and
cached files without authorizing their delivery.

## Check reachability, not inventory

`POST /admin/sources/{source_id}/check` requires current `If-Match`, a new
`Idempotency-Key`, Origin, and CSRF. Send **no body**, not even `{}`.

A completed inspection returns `200` and source metadata:

- `state: healthy` means the declared root and regular mount marker are readable.
  The marker must resolve outside `.gallerygo/` without crossing a nested mount;
  unsupported hosts, unsafe paths and missing markers report `SOURCE_UNAVAILABLE`.
- `state: unavailable` includes a safe `last_error_code`, such as
  `SOURCE_UNAVAILABLE` or `SOURCE_NOT_CONFIGURED`.
- `last_checked_at` records inspection; `last_healthy_at` retains the latest good
  reachability result. `config_version` does not change for an inspection.
- `scan_generation: 0` and `last_full_scan_at: null` remain unchanged until actual
  inventory publication. **Healthy reachability is not a completed inventory,
  minimum-file check, successful ingestion, or authorization to reconcile/purge.**

Filesystem access occurs outside writer transactions. Before publishing the
result, the service rechecks the administrator/session/resource version. Missing
roots or markers are never created; a failed probe never deletes or reconciles
indexed entries, interactions, or metadata. Previously recorded observations are
not rewritten during upgrade: after upgrading, explicitly check each source before
relying on its current status. Until a fresh check or scan updates it, readiness may
still reflect a `healthy` result recorded under an older marker policy.

Create/check receipts last 24 hours and are actor-scoped. UUID keys are recommended
(16..128 ASCII letters, digits, underscores, or hyphens). Retry a lost response with
the same operation, body, key, and **original** precondition. The original result is
returned without repeating work, even if it is now historical; GET refreshes the
latest state. Reusing a key for a different command returns
`409 IDEMPOTENCY_CONFLICT`. Source/job changes, scope revokes, event/outbox, audit,
and successful POST receipts commit atomically. See [job controls](jobs.md).

Inventory failures can also record `state: error` with a safe `last_error_code`:
`SOURCE_CHANGED`, `IO_ERROR`, `MINIMUM_FILES`, `SCAN_LIMIT`, `UNSAFE_ENTRY`, or
`SYMLINK_CYCLE`. A missing/unconfigured root uses `state: unavailable`. Failure
records retain the last healthy/full-scan timestamps, published generation, indexed
rows, and interactions. Failure state, generation issue, job progress, and audit
share one fenced transaction; no raw source path or system error enters these DTOs.

## Inventory processing boundaries

The backend can stage a complete, bounded, root-confined filesystem manifest and
native JPEG/PNG/GIF/WebP metadata, whitelisted image EXIF/animation, controlled AVIF
primary-item/sequence evidence and sandboxed MP4/MOV/MKV/WebM metadata in
private database tables. See [media metadata](media.md) for unknown/timezone/privacy
rules and capability requirements. It revalidates streamed source hashes instead
of trusting equal sizes/timestamps, pins inspector/resource policy plus a private
trusted-runtime installation epoch for retries, and records unsupported/corrupt
inputs explicitly. Non-media
paths stay in the manifest and count as skipped metadata work; invalid or unsupported
media count as failed work, not successful decoding. Metadata, issues, generation
counters, and job progress/events commit together in bounded batches.

The scan handler connects these services to the durable embedded/standalone worker,
using only versioned payloads and immutable selected targets. Staging alone publishes
no indexed resources or READY variants. The indexed publisher first
re-walks and rehashes the complete manifest, then rechecks metadata completion,
source configuration, exact live lease/attempt, cancellation, and generation version
inside one writer transaction. Source entries, logical media, owned revisions,
albums/people, events/outbox, source generation, and job progress commit atomically;
the final source also commits terminal job completion. Intermediate source parts
keep a multi-source job running with an unknown total, never report all-source
success after one source. Filesystem and codec work never run inside that transaction.

**After upgrading from schema 0037 or earlier**, run a full scan for each
configured source before relying on its gallery. A marker check cannot restore
visibility. Only paths selected and verified in a committed scan regain media
visibility. Previously indexed reserved aliases that are absent from the new
manifest stay hidden. If publication rolls back, visibility does not change.
After verification, a later mount outage alone does not hide the indexed media.

Files with ambiguous link counts remain in the private manifest and are hashed,
but the scanner skips decoding them. A selected ambiguous file produces an
`UNSAFE_ENTRY` issue and failed job work, hides any existing media for that path
and does not queue previews. Other safe files can still be published. A later
successful scan of a safe file at the same path can restore its visibility.

Matching gives an existing exact path priority. A missing old path and unmatched
new path can retain an entry/media identity only when both are verified and their full SHA-256 and size
candidates are uniquely paired in a frozen pre-mutation plan. Duplicates and mixed
folder moves are diagnosed, never guessed. A provable whole-folder transition can
retain album/person IDs, display overrides, restrictions, tags, favorites, ratings,
and cover preferences. Equal person labels at different source-relative paths are
not merged. Same-path changed source signatures create a new owned immutable
revision; older variants do not become current merely because their rows remain.

A missing path becomes unavailable without deleting its entry, revisions, variants,
or interactions. Quarantine requires at least two healthy full-source publications
and 24 hours of absence; failed scans and target/incremental scans do not manufacture
full-scan evidence. Reappearing files retain their logical identities. There is no
automatic purge. Target jobs validate the whole source but reconcile only their
selected scope; a cross-scope rename is deferred with a diagnostic until a full
publication can resolve it safely. Ownership/library changes revoke historical and
destination authorization projections without revoking valid login sessions.

The [scan enqueue API](jobs.md) accepts these private durable intents; `serve` consumes
them by default, or use `worker` with consistent configuration. Consumers also
schedule active process-configured sources by default; initial/overdue full work
and incremental polls share the same immutable source-intent keys as manual jobs.
Disable `scheduler.enabled` in every consumer for manual-only operation. Private
dispatch deadlines do not imply a healthy scan or advance full-publication evidence.
[Readiness](health.md) reports degraded for unknown/unavailable/stale/mismatched
source observations without probing source mounts inside an HTTP request. It does not change
source health or grant inventory authority. Queued acceptance alone cannot prove
successful ingestion. Native metadata and bounded video probing do not prove full
pixel/frame decoding. External image capabilities, complete EXIF and variant
processing remain pending; the current container still lacks FFprobe packaging.
Native compiled-worker
SIGKILL/reopened-WAL tests cover staging and partial multi-source publication,
retained logical IDs/revisions, old owner rejection and duplicate-free events.
Rootless/read-only container tests also exercise actual native publication/rename
plans, protected bytes and source-outage retention/restoration in both consumer
modes. These tests use isolated generated media, not production storage or power-loss
verification. These capabilities do not complete the source-processing phase or
authorize index purge.
