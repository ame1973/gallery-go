# Worker operation and resource limits

GalleryGo consumes native scans, [album-tag batches](tag-batches.md),
[cover preferences](cover-batches.md) and private
[filename-index maintenance](search-normalization.md#automatic-filename-maintenance)
inside `serve` by default. To use a dedicated
process instead, set `worker.embedded: false` in the server's private YAML, then run:

```sh
./bin/gallerygo worker --config config.yaml
```

Both modes require an explicitly migrated, current database. The standalone worker
opens no HTTP listener and does not require built web assets. It consumes the same
queue and immutable targets as the embedded worker. Use the same local SQLite file
and consistent source names, paths, markers, and limits in every process. Do not
share a WAL database between hosts or put it on NFS/SMB.

## Opt-in image previews

Set `scanner.generate_previews: true` and `scanner.max_files` between 1 and 1000
in every consumer after preparing the [source-local binds](../deploy/readme.md#source-local-image-storage-limitation).
The switch defaults to false. Do not mix enabled and disabled scan workers:
only enabled consumers enqueue or claim previews. Disabling the switch does not
remove existing files, retire READY rows or cancel queued jobs.

Each selected, available static JPEG/PNG with successful inspection can enqueue
`thumb_320` and `display_1920` in the same transaction as its inventory, at most
2000 jobs per source publication. An active job for the same media, revision and
preset coalesces. A source-local READY row skips scheduling; this does not detect
or repair a missing file. A conflicting legacy or retired record is never replaced.
An enabled process runs one preview at a time with a two-minute processing timeout,
including the [shorter codec limits](media.md#static-image-preset-contract).

A successful scan does **not** mean previews succeeded. In **Jobs**, filter by
**Failed** or **Dead** and open an **Image preview** job. For `IO_ERROR`, check
mount identity, ownership and modes against the [storage requirements](../deploy/readme.md#source-local-image-storage-limitation).
Keep originals read-only. For `UNSUPPORTED_JOB`, check the packaged helper and
kernel isolation without disabling the sandbox. **Review sources** opens the
source list; it does not start work or infer a source from a historical job.
After correcting the cause, run a full scan of the affected source to enqueue
missing rows, including for unchanged inputs. Check for new jobs, not a change
to the old result. A rescan does not repair a missing file with a READY row.
Scheduled scans can also create new jobs after failures. Use manual scheduling
for a small trial. Reload the album after processing.

## Start an actual scan

1. Declare read-only roots and existing regular mount markers in YAML.
2. Sign in over the configured HTTPS origin as an active administrator.
3. Create a destination library and register a declared root through the
   [source API](sources.md). A new library grants no ordinary-user access.
4. Allow the enabled scheduler to dispatch the active source, or
   [enqueue a scan](jobs.md) using `POST /api/v2/admin/scans` with the desired
   full/incremental mode and source, album, or all-source selection.
5. Follow the returned job and attempt history. `202` means accepted, not completed.
   Check terminal status and actual failed/skipped/cancelled counts.

Active registered sources are scheduled automatically by default. Each embedded or
standalone consumer runs the same scheduler; multiple processes serialize dispatch
through SQLite. Set `scheduler.enabled: false` in every consumer's YAML for manual-
only source scans; filename-index maintenance remains automatic. An HTTP-only server
(`worker.embedded: false`) does not schedule; its standalone workers own that responsibility.

A source without healthy full-scan evidence starts with a full scan. Later polls
use incremental mode until a periodic full scan is due. Failed full work remains
full on later dispatches; only healthy publication advances full-scan evidence.
A dispatch advances the private poll deadline even if the job later fails, preventing
a fast new-job loop around the bounded per-job retry budget. Repeated dispatches
coalesce an identical active manual/scheduled source intent without expanding targets.

Scheduling validates at most 100 active, due, process-configured registrations per
transaction. Job/targets/dependencies, private dispatch deadlines and system audit
commit atomically. It never probes files, creates administrator sessions, or changes
published inventory/health merely because an intent was accepted. Inactive or
mismatched registry pins are skipped. Source edits cancel old dependent jobs and
reset dispatch deadlines; the next accepted intent binds the new epoch.

A worker claims `scan`, `batch_tags`, `batch_covers`, `search_media_index` and,
only when enabled, `variant_still` jobs. It rejects malformed private intents rather than guessing
roots/scopes or expanding frozen selections. Metadata batches use current
original-administrator authority and DB-only per-target resource/media/lease fences;
filename maintenance also uses bounded DB-only work and no filesystem access. Queued
work cannot progress without a compatible embedded or standalone consumer.

The pipeline performs bounded manifests and streamed hashes, native JPEG/PNG/GIF/WebP
metadata, whitelisted image EXIF/animation, controlled AVIF primary items/sequences,
classic TIFF first-page dimensions/EXIF, HEVC HEIF/HEIC primary stills and MP4/MOV/MKV/WebM metadata,
then fenced indexed publication. Indexed resources and authorized originals become
available after publication.
[Orientation and capture metadata](media.md) never expose GPS/raw tags or guess a
timezone from the host or mtime. JPEG header parsing uses bounded input passes and
at most 512 entries in each of two permitted EXIF directories; it never follows
GPS/MakerNote/thumbnail directories. Original EXIF subseconds normalize to UTC
milliseconds before staging; high-precision/duplicate/unsafe values cannot bypass
that storage contract. Inspector version and resource policy are pinned
to immutable staging. A changed inspector cannot resume a differently pinned generation.
Header/EXIF metadata is not full pixel/frame decoding, complete EXIF/animation
support, a generated preview, or a READY variant. Unsupported/corrupt media remains
explicit failed work. External image capabilities and variant processing remain
under development. Video uses the fail-closed [codec sandbox](codec-sandbox.md),
with strict JSON, codec/geometry/duration checks, orthogonal display transforms
and explicitly zoned creation tags. Its private trusted-installation epoch joins
inspector v11/resource policy in immutable staging, with per-child epoch checks and
post-probe source rehashing. Keep trusted codecs immutable while workers run.
Missing tools/kernel support count as unsupported failed media, not successful or
silently skipped work. The container has the fixed still renderer but not the
FFprobe or libvips header executables.
PNG/GIF/WebP inspection streams each complete file without allocating frame pixels or
decoding zlib/LZW/VP8 pixels. It is bounded by `inspection.header_bytes`, `max_frames`,
`max_duration` and `timeout`. PNG eXIf/WebP EXIF separately have fixed 64 KiB bounds; APNG uses
shared sequence/frame/control checks and exact rational cycle timing, rounded only
once to milliseconds. APNG/WebP plays are already totals, unlike GIF repeat counts.
WebP additionally validates RIFF/padding, codec headers, canvas/ANMF geometry and
alpha/bitstream order while ignoring reserved/future fields. Real tiny compressed
WebP fixtures are synthetic repository test data, not a bundled external adapter.
`max_duration` caps the sum of declared frame delays for one cycle even when some
frame timing is unknown; it is not multiplied by finite/infinite playthroughs.
Missing/zero delays and user-input timing remain unknown, never browser-clamped.
PNG/GIF/WebP files exceeding the metadata byte budget fail with `MEDIA_LIMIT` even when the
separate scanner input-file budget is larger. Plain Text/unknown rendering extensions
are explicitly unsupported; metadata success is not LZW decoding or player readiness.

AVIF reads bounded primary-item/sample tables while skipping compressed payloads,
then cross-checks direct AV1/geometry through FFprobe or validates static grid/
generic-primary geometry through the fixed isolated image-header profile. It validates local
extents, ordered transforms and primary-associated EXIF; image timing comes from
sample tables and declared edit repetition, never FPS. Unknown/unsupported profiles stay explicit.
Missing a required profile cannot bless AVIF from headers; the independent FFprobe
and image-header runtime pins are collected before database writers. See [AVIF boundaries](media.md#controlled-avif-metadata).

HEVC-coded HEIF/HEIC stills share AVIF's bounded local item/grid/EXIF reader and
mandatory isolated header profile. They select the declared primary, validate
bounded hvcC/VPS/SPS/PPS and four-byte local NAL framing, and prove one independently
coded still without decoding compressed bodies. Slice count is not frame count.
Sequence/movie, dependent/multilayer, split-coded-extent and unknown profiles stay
explicit unsupported work. See [HEIF boundaries](media.md#controlled-heifheic-still-metadata).

Classic TIFF also uses the fixed image-header profile. A bounded native first-page
reader validates dimensions, strip/tile local extents and only primary EXIF;
page-chain cycles, unsupported raw/reduced/SubIFD profiles and resource excesses
fail closed. TIFF pages are not animation, so all frame/loop/animation/duration
fields stay null. Metadata reads can seek to scattered fields without loading
compressed pixels or the whole source prefix. Each directory has at most 512
entries, page traversal is capped at `min(max_frames, 4096)`, and each offset/count
vector has at most 1,048,576 values within the shared byte budget. BigTIFF and
recognized RAW profiles remain unsupported. See [TIFF boundaries](media.md#controlled-classic-tiff-metadata).

## Strict YAML policies

Omitted fields use the following defaults. Values are validated even when the
embedded consumer is disabled. Duration values require strings such as `5s`, `1m`,
or `6h`, not integer nanoseconds. Unknown/duplicate keys, null values, anchors,
aliases, merge keys, multiple documents, and excessive nesting are rejected.
Relative storage paths resolve against the configuration file, never the current
working directory.

```yaml
worker:
  embedded: true
  required: true
  concurrency: 2
  lease: 30s
  heartbeat: 5s
  poll: 500ms
  max_attempts: 3
  retry_base: 1s
  retry_max: 5m
scanner:
  max_depth: 64
  max_files: 1000000
  max_file_bytes: 34359738368
  batch_size: 128
  timeout: 6h
inspection:
  max_pixels: 120000000
  max_dimension: 65535
  max_frames: 10000
  max_duration: 24h
  header_bytes: 8388608
  timeout: 15s
scheduler:
  enabled: true
  interval: 1s
```

| Setting                    | Allowed values and meaning                                                                       |
| -------------------------- | ------------------------------------------------------------------------------------------------ |
| `worker.embedded`          | Boolean; controls `serve` only. `worker` always starts a consumer.                               |
| `worker.required`          | Boolean, default true. External workers may be optional only for explicit metadata-only servers. |
| `worker.concurrency`       | 1..16 concurrent jobs **per process**. Multiple processes add capacity.                          |
| `worker.lease`             | 3s..10m wall-clock ownership window; see the clock limitations below.                            |
| `worker.heartbeat`         | At least 500ms and at most one third of the lease.                                               |
| `worker.poll`              | 100ms..5s idle queue polling. It is not source scheduling.                                       |
| `worker.max_attempts`      | 1..10 initial automatic attempts, with retained history.                                         |
| `worker.retry_base`        | 100ms..1m initial bounded exponential backoff.                                                   |
| `worker.retry_max`         | At least `retry_base`, at most 1h.                                                               |
| `scanner.max_depth`        | 1..256 source-relative directory levels.                                                         |
| `scanner.max_files`        | 1..10,000,000 inventory paths per source.                                                        |
| `scanner.max_file_bytes`   | 1 byte..1 TiB per input; default 32 GiB. Oversize fails closed.                                  |
| `scanner.batch_size`       | 1..256 staged paths per batch; memory stays bounded.                                             |
| `scanner.timeout`          | 1s..24h for one source's complete pipeline, including ownership waiting.                         |
| `inspection.max_pixels`    | 1..1,000,000,000 encoded image/video pixels; no native image pixel allocation.                   |
| `inspection.max_dimension` | 1..1,000,000 pixels per dimension.                                                               |
| `inspection.max_frames`    | 1..100,000 image-animation frames; default 10,000. TIFF page chains also cap at 4096.            |
| `inspection.max_duration`  | 1ms..24h declared image cycle or video track/container duration; not loop time.                  |
| `inspection.header_bytes`  | 512 bytes..32 MiB per native metadata input pass; PNG/GIF/WebP require complete files.           |
| `inspection.timeout`       | 1s..1m per file across native passes or the sandboxed video probe.                               |
| `scheduler.enabled`        | Boolean; enables automatic source-scan dispatch in consumers, default true.                      |
| `scheduler.interval`       | 1s..1m due-source polling, default 1s; not the source's scan interval.                           |

Fixed external probes also have the [sandbox's budgets](codec-sandbox.md), including
a 32 GiB input-file ceiling; FFprobe additionally uses an 8 MiB demuxer probe budget.
`header_bytes` and `max_frames` limit native image inspection, not a guessed video
frame count. Do not assume a larger scanner file limit overrides codec limits.

Source-specific mapping, minimum-file and scheduling policies remain API resources,
not arbitrary filesystem paths or commands in job payloads. Target/incremental
scans still verify the complete source before scoped reconciliation. Intermediate
sources cannot finalize a multi-source job; one bad source does not erase healthy
sources' committed work or turn all-source status into false success.

## Failure and shutdown

Missing roots/markers are never created. A failed source retains its old published
index and interactions. Safe source diagnostics, failed generation evidence, job
progress, events/outbox, and audit commit atomically under live lease/configuration
fences. Transient root/source/I/O failures use bounded retries and eventually `dead`;
minimum/resource/unsafe-entry guards fail without publishing that source.

Ctrl+C or SIGTERM stops new claims, cancels active handlers, and settles only still-
owned attempts with the configured retry budget. The embedded HTTP server and worker
stop together if either component fails; storage closes after both stop. Another
live source generation is waited for without invented progress. Real SQLite writer
contention is not counted as a successful heartbeat or new ownership.

Persisted job leases use host wall-clock deadlines, not monotonic elapsed time.
A forward clock jump can make an active attempt expire early; a backward jump
can delay reclamation in real elapsed time and may also make a live worker fail
[readiness](health.md) until the clock catches up. A lease check compares the
current wall clock with the stored deadline; observing expiry does not itself
record a durable fence. If the clock moves backward before reclamation or another
fencing transition, a later check can accept the same lease again. Do not assume
an earlier expired-lease error permanently prevents that owner from publishing.
Use a reliably synchronized host clock, monitor significant clock changes, and
investigate job and attempt history after a discontinuity. Do not edit lease rows
or weaken ownership checks to compensate for a clock change.

Use read-only mounts and appropriate filesystem I/O timeouts. Go contexts cannot
reliably interrupt a stalled kernel filesystem call; container supervisors may need
their configured final stop deadline. Never weaken lease/config fences or edit job
rows to recover a stalled source. Use the administrative cancel/retry APIs.

[Readiness](health.md) checks DB access, required committed worker heartbeats and
recent source observations without probing source mounts from HTTP. For metadata-only
maintenance, explicitly set `worker.embedded: false` and `worker.required: false`;
this never claims a healthy worker or successful ingestion. The CLI worker probe
`healthcheck --worker` needs no listener or web assets and still requires a heartbeat.
Native indexed SIGKILL recovery is covered with the actual compiled worker, fresh
SQLite/WAL databases, and read-only generated inputs. The regression interrupts both
staging-only and multi-source partially published work, closes old connections,
then reopens server/worker processes. Expired attempt history remains failed, the
live successor rejects the killed owner's lease, abandoned staging is superseded,
and already-published logical IDs/revisions remain unchanged without duplicate events.
This is local process-crash evidence, not a storage failure, power-loss or restore drill.

Actual rootless/read-only container ingestion is also covered for embedded and
standalone CLI consumers through TLS/admin APIs, generated read-only PNG/GIF/APNG/WebP mounts and
private tmpfs storage. The test exercises EXIF/UTC, image frames/cycle/plays, SQLite
temporary publication/rename plans,
protected originals/Range, stable logical/revision/album IDs, source outage retention
and restoration, dependency probes and denied source writes. See [deployment tests](../deploy/readme.md).
Complete external metadata remains pending; these native header/index checks do not
complete the source-processing phase or establish production-release acceptance.
