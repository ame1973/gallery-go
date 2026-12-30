# Groups, resource grants, and metadata API

Library and album access are deny-by-default and enforced in SQL, not by hiding
links in the frontend. A basic session-protected album and media-metadata browser is
available at `/albums`; some catalog and permission-management screens remain
under development. Indexed metadata can also be queried through the APIs described
here; inventory scanning is documented in [sources.md](sources.md).

## Basic album browser

After signing in, select **Albums** or open `/albums`. This view requests at most
30 currently visible albums per page and offers the server's existing ID, indexed
creation time, literal-name, rating and popularity orders. Open an album for its
bounded media-metadata pages. Names use exact binary ordering, not locale-aware
sorting. These are live pages, not frozen snapshots: an expired or changed-scope
cursor must be restarted from the first page. The album list location is retained
when following its detail link. The browser sends [account and scope expectations](authentication.md#optional-read-identity-expectations)
for album lists, details, media, personal ratings and favorites. It rejects
missing or mismatched response echoes and rechecks the session on an identity error.
These album read headers do not bind image-content requests or mutations. Preview
URLs separately carry optional account/scope/revision expectations; their limits and
the unresolved delayed-cookie issue are described in [media browsing](media.md#in-the-gallery-browser).

Only near-viewport cards request ready preview metadata. The browser selects a
bounded image variant and constructs the documented same-origin protected content
route; it never opens a source path, substitutes an original download, or treats
an unavailable preview as proof that a source is absent. JPEG and PNG preview generation
is opt-in and requires the [source-local storage layout](../deploy/readme.md).
The browser keeps request data only in account/scope-keyed memory and hides a failed
request's previous results; all server authorization remains authoritative. On an
album detail, the online personal rating controls and shared average use the separate
[rating rules](ratings.md). Opening the album detail does not yet record an explicit
view. The [favorite controls and filter](favorites.md#in-the-album-browser) use
only the current account's memberships. [Collections](favorites.md#your-collections)
lists and creates personal top-level folders without changing grants. Full home
recommendations, other metadata filters, full-size media viewing and offline mode
are separate unfinished features.

## Library administration screen

An active administrator can choose **Libraries** or open `/admin/libraries` to
browse a bounded, live list of libraries and create an active library. New
libraries have **no regular-user grants** and contain no files until a source is
registered and scanned. Use **Groups → Set up access** to create a group, add an
active regular account, and grant that group library access. Pagination is
account-and-scope bound; return to the first page after a scope change.

The browser checks account and scope echoes for library reads and compares the
current account, scope and session with the CSRF response before creating a
library. It uses a new idempotency key for the request and does not automatically
retry. If the response is uncertain or the page is left during submission, the
library may already exist: check all library pages before starting another request.
Its scheduled 15-second deadline can be delayed by browser throttling or page
suspension, and aborting the request does not guarantee server cancellation. These
checks do not fix delayed cookie ordering; do not use sensitive data in this build.

## Permission groups screen

An active administrator can choose **Groups** or open `/admin/groups` to view a
bounded, live list of permission groups and inspect each group's ID, version and
creation time. Pagination cursors belong to the current account and scope; after a
scope change, refresh the session and return to the first page. The list is not a
synchronized snapshot. Reads use the optional
[account and scope expectations](authentication.md#optional-read-identity-expectations)
and reject missing or mismatched response echoes before displaying group data.

Choose **Set up access** to create a group, add or remove an active regular
account's group membership, and add or remove a group's active-library grant. These are separate
operations, not an atomic workflow. Each selection is limited to a 30-item page;
use **Next page** and **First page** within the relevant section to find further
items. Current membership and policy IDs are displayed before writing. A setting
containing 100 groups cannot accept another group. Group renaming, deletion,
and album restriction management still require the API.

To revoke an account's membership, select the account and group, choose **Remove
account from group**, review the confirmation, and select **Remove membership**.
Only that membership is removed; other memberships and stored data remain. The
account may lose access to multiple resources granted through that group, but other
groups can still grant access. A membership change rotates the account's scope;
valid sessions remain signed in and the next authorized read uses the current grants.

To revoke a library grant, select the group and active library, choose **Remove
group library access**, review the group and library identities, and confirm
**Remove library grant**. This removes only the selected group from that library;
other library grants, memberships and stored data remain. Members of the removed
group may lose access, although another group may still grant it. An empty library
grant list denies all regular users; it does not make the library public. Existing
bytes already retained by a client are not retracted.

**Review the group before granting access:** adding an account to a group may give
it access to other resources already granted to that group; granting the group a
library may grant it to every current and future group member. Album restrictions
and original-download policy still apply. These steps do not bypass either rule.

The page checks account/scope read echoes and compares the current account, session
and scope against its CSRF response before each write. The group-creation request
uses a fresh idempotency key. Membership and library writes use the exact strong
ETag read for the displayed setting; a concurrent change is rejected rather than
overwritten. Both removal confirmations freeze their selected identities and the
displayed setting and refuse a known change before submission. There is no automatic retry. If the page resets, a session changes, a
request times out, or its result is otherwise uncertain, refresh and inspect current
settings before trying again. A browser deadline may be delayed by throttling or
suspension, and aborting does not guarantee server cancellation. These protections
do not resolve delayed authentication-cookie ordering.

## Authorization rules

Every request requires a valid server-side session and an active account. Resource
reads also require an active library and internally consistent source/library
relationships. Inactive libraries remain manageable through the administrative
API but are hidden from all content-facing reads, including administrators.

For a regular user, the rule is:

```text
allow = library_granted AND (not album_restricted OR matching_album_group)
```

A group membership can satisfy any matching library grant, and any membership can
satisfy an album restriction; the two matches need not come from the same group.
An album grant never replaces the mandatory library grant. A user without groups
cannot read a private library. A library without grants does not become public.

Administrators bypass resource group grants, but not inactive-library or source
consistency checks. Original download policy remains a separate requirement for
administrators as well as regular users. [Protected media streaming](media.md)
uses the same predicate for GET, HEAD, Range, and conditional requests; no public
media filesystem mount exists.

## Configure access safely

All paths below are relative to `/api/v2`. Sign in as an active administrator and
send the exact configured `Origin` and session-bound `X-CSRF-Token` on mutations.
See [authentication.md](authentication.md) and [administration.md](administration.md).
JSON is strict, UTF-8, and bounded to 16 KiB; null and unknown fields are rejected.

1. Create a library in the **Libraries** screen, or use `POST /admin/libraries`
   with `{ "name": "..." }` and an `Idempotency-Key`. It starts active unless
   `active:false` is supplied through the API, but has **no grants**. Creating a
   library does not import any files.
2. Create a group in **Groups → Set up access**, or use `POST /admin/groups` with
   `{ "name": "..." }` and a new idempotency key. Names are trimmed, 1..100 Unicode characters and at most 400
   UTF-8 bytes, without control characters. Group names are unique and case-sensitive.
3. Add an active regular account on the setup screen, or read
   `GET /admin/users/{user_id}/groups` and its user ETag. Replace memberships
   using `PUT` on the same URL with an explicit `{ "group_ids": [...] }` array and
   that tag in `If-Match`.
4. Grant a group access on the setup screen, or read
   `GET /admin/libraries/{library_id}/access` and its library ETag. Replace the
   library grants using `PUT` on the same URL with `{ "group_ids": [...] }` and
   `If-Match`. An empty array denies every regular user.
5. Optionally read `GET /admin/albums/{album_id}/access` and use its album ETag to
   explicitly set additional restrictions with `PUT` on the same URL.

All group replacement sets are unique arrays of at most 100 existing group IDs.
Unknown groups, duplicate IDs, missing arrays, or null arrays are rejected. The
server sorts IDs consistently; sending the same set in a different order is a
no-op and does not rotate scope or increment the version.

### Album restriction states

| Request body                                   | Meaning                                                                  |
| ---------------------------------------------- | ------------------------------------------------------------------------ |
| `{ "restricted": false, "group_ids": [] }`     | Any user who already has the library grant may read the album.           |
| `{ "restricted": true, "group_ids": ["..."] }` | A library grant and at least one matching album group are both required. |
| `{ "restricted": true, "group_ids": [] }`      | No regular user may read the album; it remains explicitly restricted.    |

Both fields are mandatory. `restricted:false` with nonempty groups is rejected
instead of silently discarding contradictory policy data.

Deleting the last group on an album **does not** make it unrestricted. A durable
restriction flag stays set even when the relation table becomes empty. Only an
explicit authorized `restricted:false` policy write can clear that flag. Migration
backfills the flag for existing restricted albums, and new group edges latch it.

## Versions, retries, and revocation

Read the current resource ETag and send it unchanged as `If-Match` for every PATCH,
DELETE, and group/policy PUT:

- Groups use `"group:<id>:<version>"`.
- Memberships share the account's `"user:<id>:<version>"` tag.
- Library settings and grants share `"library:<id>:<version>"`.
- Album metadata and restrictions share `"album:<id>:<version>"`. Real personal
  rating changes, explicit views and removal of an account's votes/views also advance
  this shared version and journal current aggregates. Personal rating and view
  states use separate account-and-album-bound ETags; see [rating rules](ratings.md)
  and [view rules](views.md).
- [Personal favorites](favorites.md) use a separate account-and-album-bound
  favorite validator. Owned collections use an account-and-collection-bound
  validator. Neither changes shared album versions, rating averages, authorization
  scopes or another account's personal state.

Missing preconditions return 428; malformed/foreign/weak/list/wildcard tags return
400; stale versions return `409 VERSION_CONFLICT`. A lost PUT response should be
reconciled by reading the current set and version, not by blindly overwriting it.

Group and library creation use the same actor-scoped, 24-hour idempotency ledger
as administrative account creation/reset. Reusing a key across different commands
returns `409 IDEMPOTENCY_CONFLICT`. Equivalent normalized names and omitted defaults
are treated as the same creation request. Use a new key for each intended command.

Membership and resource-policy changes rotate the authorization scope and advance
the affected account versions. They leave old-scope revoke events with durable
outbox rows, atomically with the policy and audit. Account scopes are opaque strings;
do not parse their encoding or length. Valid login sessions remain usable, but the
next resource request uses current grants. Old account/scope-bound pagination
cursors return `400 INVALID_CURSOR` after an epoch change.

This does not claim immediate deletion of already downloaded offline bytes.
Offline downloads are not enabled in this build; eventual offline access remains
bounded by its grant expiry, not by a promise of instant remote wipe.

## Group and library management

| Endpoint                               | Behavior                                                                     |
| -------------------------------------- | ---------------------------------------------------------------------------- |
| `GET /admin/groups`                    | Paginated groups in stable ID order.                                         |
| `GET /admin/groups/{group_id}`         | Group metadata and current ETag.                                             |
| `PATCH /admin/groups/{group_id}`       | Rename with `{ "name": "..." }`; grant edges do not change.                  |
| `DELETE /admin/groups/{group_id}`      | Remove memberships/grants transactionally; preserve album restriction state. |
| `GET /admin/libraries`                 | Paginated management list, including inactive libraries.                     |
| `GET /admin/libraries/{library_id}`    | Management metadata and current ETag.                                        |
| `PATCH /admin/libraries/{library_id}`  | Change `name` and/or `active`; active-state changes revoke affected scopes.  |
| `DELETE /admin/libraries/{library_id}` | Delete an empty library only; never delete source files.                     |

A library with sources or albums returns `409 LIBRARY_NOT_EMPTY` on deletion.
Deactivate it instead. Source reconciliation, quarantine, explicit metadata purge,
and source configuration are separate features; this API never erases indexed
content or original files just to satisfy a foreign key.

Group deletion advances versions of linked library/album policies, so a stale edit
cannot restore a removed group unnoticed. Audit events identify the actor, resource,
old/new grant sets for policy writes, and affected-account counts without passwords,
CSRF tokens, session capabilities, or source filesystem paths.

## Authorized metadata reads

- `GET /libraries`, `GET /libraries/{library_id}` return active, visible libraries.
- `GET /albums`, `GET /albums/{album_id}` return visible albums with display titles,
  library IDs, authorized media counts/covers, rating averages, first-indexed times,
  and resource versions.
- Missing or unauthorized single-resource IDs return the same 404. Anonymous,
  disabled, expired, and revoked sessions receive 401. Administration requires the
  administrator role.

### Random home sample

`GET /home/random-albums` returns `{"items":[...]}` with up to 100 current,
visible album cards. `limit` is the only optional query parameter, from 1 to 100
(default 30); there is no cursor, total count or pagination claim. An empty visible
corpus returns
`{"items":[]}`. Each request draws a new SQLite random ordering, but consecutive
samples may repeat; this is neither a fairness nor a cryptographic guarantee.

The session, album visibility and cards use one deferred SQLite read snapshot.
Library grants and album restrictions are applied **before** the bounded sample;
covers and media counts are the same authorized projections as album detail. A
revocation committed after a snapshot begins does not retroactively change that
sample; the next request rechecks. Authentication middleware can update session
activity before this read, so an entire HTTP request is not guaranteed to avoid
waiting for a concurrent writer.

Sampling scans candidate album rows to check visibility and uses temporary random
ordering. The server materializes at most 100 selected IDs before computing their
cards, rather than loading the full corpus into application memory. Its cost still
grows with the indexed library; it is not an indexed shuffle, stable cursor or
offline snapshot. Reading a sample performs no source filesystem I/O, records no
view and grants no media or original-download permission. The complete home screen
and its other rails remain separate work.

### Album title search

Choose **Search** in the gallery or open `/search`. Submit part of the title,
for example `旅行` or `Family`. The browser shows 30 results at a time in album
ID order. Editing the input clears the current results. Leaving the page clears
the search; the application does not put search text in the page URL or save
search history. The **API request URL contains the query**. Do not log query
strings in proxies or monitoring tools.

`GET /api/v2/albums?title_contains=旅行` accepts one nonblank literal of at most
256 UTF-8 bytes, without NUL. URL-encode punctuation (for example `%2B` for `+`).
The [shared profile](search-normalization.md) normalizes both the query and the
effective album title. A display override replaces the source name for matching.
A single Chinese character can match; `%`, `_`, quotes and spaces inside a phrase
are literal, not wildcards or operators. There is no relevance ranking.

This is a bounded live scan, not an indexed title lookup. The server streams
visible albums in the requested order from one authorized read transaction,
including any other [album selectors](#album-collection-selection). Only matches
count toward the page and its extra lookahead item. If checking 4,096 visible
candidates after the cursor is insufficient, `422 SEARCH_LIMIT` replaces the
entire result. A timeout can occur earlier. Restrict the API selection (for
example by `source_id`) or use normal browsing. Keep the exact original search
text and filters on continuation, even for normalized equivalents.

### Search by source

For **Albums**, **Tags**, **People** or **Files**, check **Filter by source**. Pick
one source, then submit your search. Choices show the library, an example album
and the source ID so you can distinguish similar sources. The example can change
when titles or access change. Browse choices 30 at a time, separately from result
pages. Changing the source clears the results but keeps the text. Uncheck the
filter to search across all accessible albums, including those without a source.

`GET /api/v2/search/sources` accepts only `limit` (default 30, maximum 100) and
`cursor`. Each active source with a currently visible album appears once, ordered
by source ID. Each item contains `id`, `library_name` and `example_title` (the
effective title of the first visible album by ID). No root label, path, health
or mapping settings are returned. This reads the index, not live storage.
Supply the ID as `source_id` on a title, tag, person name or filename search.
Use one exact ID (1–64 UTF-8 bytes, no surrounding whitespace, path separators,
control or format characters). Repeat it on each page. Hidden and unknown IDs
both yield no results. Each search checks current access independently; the
choice itself grants no access.

### Album collection selection

For [tag name search](tags.md#find-albums-by-tag), use `tag_contains` instead of
`tag_id` or `title_contains`. It matches individual labels on visible albums
and returns distinct album cards, not the global catalog.

`GET /albums` accepts these optional **single exact IDs**, combined by AND with
an optional personal favorite filter:

| Parameter    | Selection                                                               |
| ------------ | ----------------------------------------------------------------------- |
| `library_id` | The album's current active, visible library.                            |
| `source_id`  | Its current consistent active indexed source, not a root name/path.     |
| `person_id`  | Its effective creator, with a concrete indexed path in the same source. |
| `tag_id`     | An existing album-tag edge, not a label search or global catalog read.  |

For example, `GET /api/v2/albums?source_id=<id>&person_id=<id>&tag_id=<id>&limit=30`
returns the intersection in ascending album-ID order. Omitted selectors leave the
visible corpus unchanged. Each supplied value must be nonempty, at most 64 UTF-8
bytes, without leading/trailing whitespace, path separators, control or format
characters. IDs are literal: no trimming, case folding, label resolution or Unicode
normalization. Repeated, empty and unknown parameters return `400 INVALID_FILTER`;
unsupported `q` and `sort` values are not silently ignored. Use the documented
`limit` and `cursor` pagination parameters. `favorite=true` selects only the current
account's live favorites across all collections; `favorite=false` includes cleared
and never-favorited albums. Omitting all favorite filters does not restrict favorite
state. Other users'
favorites have no effect; only lowercase `true` and `false` are accepted. Add
`favorite_collection_id=<id>` for live favorites assigned directly to one owned
folder, or add `favorite_include_descendants=true` to include its owned descendants.
Use `favorite_unfiled=true` for live default favorites. The folder and default
selectors are mutually exclusive, imply `favorite=true` and reject `favorite=false`.
The descendant flag requires a folder ID; only `true` is accepted. A missing or foreign
collection ID returns an empty page. See
[personal favorites](favorites.md#filter-visible-albums) for live-page and workload boundaries.

Unknown, unauthorized, inactive and contradictory resource selectors return `200` with
`{"items":[],"next_cursor":null,"has_more":false}`. This does not disclose whether
any global private resource exists. In contrast, single-resource routes and
`GET /people/{person_id}/albums` retain their missing/hidden-parent 404 behavior.
Person selection uses the effective creator ID, not the mapped fallback or display
label, and excludes cross-source or unclassified/root-path associations. Equal
creator labels do not merge identities. A tag selector never exposes unused/private
tag names or makes the administrative tag catalog available to ordinary users.

Every card retains the same title, version, authorized media count, cover and rating
average as album detail. Filters select albums, not a different media-count subset;
empty albums are retained and an invalid cover is null. Selection performs no
source filesystem probes or metadata/permission writes. Source reachability alone
does not hide otherwise authorized indexed metadata; inactive or inconsistent
sources still fail closed.

### Album chronological ordering

The common album DTO includes `indexed_at`: the immutable first-indexed **server**
instant in RFC3339 UTC, with millisecond precision (years 0001..9999). This is when
healthy inventory first published that logical album, not a camera capture time,
folder or file modification time, or a recent display/tag/creator/cover edit. Proven folder
moves and no-op scans preserve it; list/detail/PersonAlbums use the same value.
The complete canonical album journal also retains it. Existing history is not
rewritten by the index-only migration.

`GET /albums` accepts optional `sort=latest` or `sort=oldest` together with any
of the resource selectors:

| Sort     | Primary order           | Tie-break order     |
| -------- | ----------------------- | ------------------- |
| omitted  | Album ID ascending      | ID is unique        |
| `latest` | `indexed_at` descending | Album ID descending |
| `oldest` | `indexed_at` ascending  | Album ID ascending  |

Chronological cursors freeze the last returned public UTC-millisecond key and
album ID. A continuation does not look up that anchor again, even if it was
removed or changed; both tuple components reverse together. First-index time is
always known for valid stored albums, so there is no synthetic unknown-time key
or capture/mtime fallback. ID-only cursors reject an unrelated time position, and
chronological cursors reject missing, noncanonical or out-of-range keys with
`400 INVALID_CURSOR`. Treat cursors as opaque rather than constructing their JSON.
The [title filter](#album-title-search) does not change the selected ordering.
Unsupported sort values fail explicitly; they never become relevance ranks.

### Album literal name ordering

`sort=name_asc` and `sort=name_desc` compare the **exact public title**, followed by
album ID in the same direction. The title is the nonempty display override, or the
indexed source name when no override is set. SQLite `BINARY` compares its UTF-8 bytes:
uppercase/lowercase, composed/decomposed Unicode and leading/trailing source-name
spacing stay distinct; `10` precedes `2`. This is not a language-aware, natural
numeric, case-insensitive, NFKC or full-fold comparison. It does not implement or
substitute for the separately required normalized online/offline search behavior.

Public titles are valid UTF-8 and bounded to 4096 bytes, including empty stored
source-title values. Display overrides retain their existing smaller 100-character/
400-byte write bound. The larger public bound preserves source mapping's path-based
limit instead of silently assuming a 255-byte filesystem component on every host.
Names are never cropped or hashed into a different lexical order.

Name cursors freeze the **entire public title** and ID. An internal canonical
encoding distinguishes empty titles from missing positions and prevents JSON
control/HTML escaping from making a valid maximal key unfollowable. Only `GET /albums`
uses the dedicated `AlbumCursor` limit of 8192 characters; other list endpoints keep
512-character cursors and 32-byte sort positions. Invalid, noncanonical or overlong
keys fail with `400 INVALID_CURSOR`. No response emits a continuation beyond its
endpoint's bound. Treat all cursors as opaque, not URLs or download capabilities.
Reverse proxies must allow at least 16 KiB request lines/headers for maximal album
continuations plus selectors; do not configure a shorter URI limit that rejects
valid protected API pages.

Expression indexes use the same effective-title/BINARY tuple as the public card.
Real metadata override/clear and source rename transactions update those keys
atomically without a separate cache or source probe. A returned continuation does
not reread its anchor after a rename/deletion. These remain live pages: concurrent
title changes can move records across the boundary or repeat/skip a record compared
with an earlier view; immutable offline snapshots are not enabled.

### Album high-rating ordering

`sort=top_rated` compares the same public native SQLite arithmetic mean as
`rating_avg`, descending, then album ID descending. Unrated nulls come last; their
internal zero seek key is never exposed as a real zero average. Equal means tie
by ID even when their voter counts differ. There is no Bayesian score, hidden
vote-count weight, display rounding or popularity surrogate.

Migration0025 backfills a nullable native-AVG projection without changing shared
resource versions, indexed times, preferences or historical events. Three SQL
triggers maintain it within actual vote insert/update/clear/move/delete transactions,
including account cascades. The existing rating and account-deletion services still
own business versions and the single complete album journal; triggers do not invent
separate audit/change writers. All readers and the journal use the same mean.

Four expression indexes share the exact `COALESCE(rating_avg,0),id` comparator,
with library/source/person prefixes. Shared authorization and literal selectors
still run in SQL before LIMIT; tag selection uses its indexed edge. No whole-
catalog sort, temporary rank table, asynchronous stale result or source probe is
needed. Average recomputation reads the indexed votes of affected albums only.

Cursors freeze the entire published float64 mean and ID, using a canonical
round-trippable position, not rounded star text or a mutable anchor lookup. Null
has one encoding; nonfinite, noncanonical, out-of-range, missing and overlong keys
return `400 INVALID_CURSOR`. Rating positions fit the existing 32-byte numeric
bound; the album-only 8192-character envelope and other endpoints' 512-character
limits are unchanged. Real re-rating, clearing and account deletion can move
records across live pages; an issued anchor remains frozen, but this is not an
immutable offline snapshot. [View-count popularity](#album-popularity-ordering) is
a separate order, not a substitute for a rating average.

### Album popularity ordering

`sort=popular` uses the actual shared `view_count` shown on each authorized album,
descending, followed by album ID descending. Albums with no recorded views remain
in the result with a zero count after positive counts. The count is the sum of
explicit views retained for current accounts; account deletion removes its own
contribution, so a total can decrease. It is not a count of downloads, a lifetime
anonymous score, a time-decayed rank or a personalized value. See [view rules](views.md).

Four SQLite indexes seek the `(view_count,id)` tuple globally or under a library,
source or creator. Existing visibility, tag and personal favorite/folder selectors
are applied in SQL before the bounded page; no full-catalog memory sort, source
probe, content grant or offline snapshot is implied. Migration0031 adds indexes
without rewriting the existing view counters or historical events.

The cursor freezes the complete nonnegative integer count and ID, even when the
anchor's views change or the anchor is deleted. Noncanonical, negative, overflowing
or foreign-order positions return `400 INVALID_CURSOR`. Concurrent view changes or
account deletion can still move other records between live pages. Treat cursors as
opaque and recheck current authorization on every continuation.

Lists use the standard `{items,next_cursor,has_more}` envelope, default limit 30,
maximum 100, and stable indexed keyset order. Visibility and selection run in SQL
before LIMIT, using finite library/source/person/time/title/rating/view-count indexes and tag
edges rather than loading/sorting the whole catalog in memory. Cursors bind the current
account, scope, collection and literal selectors/sort; query key order/URL encoding
is canonicalized, but changing a selector or sort requires a new first page. Every
continuation rechecks current grants.
Counts/covers use the same media predicate. Invalid cross-source relationships or
a cover pointing to another album cannot leak an otherwise hidden media ID or count.
No absolute source or cache path is included.

These are live metadata pages, not immutable offline snapshots; concurrent edits
can move records between pages. Full text search, alternative album orderings,
media processing, full browsing and management flows, and offline synchronization
are still being built.
All responses are private and `no-store`; no service worker globally caches the API.
