# Shared search text profile

[Album title](access.md#album-title-search), [person name](people.md#search-by-name),
[tag](tags.md#find-albums-by-tag) and [filename](media.md#filename-search) searches
use this profile on current SQL-authorized metadata. They do not query the private
filename projection or provide offline search. A normalized string
or token is never an authorization grant.

## Profile `gallerygo-search-v2-u15`

The shared profile uses Unicode 15.0.0 data from the checked-in
`contracts/search-normalization-tables.json`. It applies NFKC, full default case
folding, a second NFKC, and Unicode 15 whitespace trimming, in that order. It is
not locale-specific lowercase. Unicode scalars unassigned in this profile remain
unassigned for classification even if a newer runtime recognizes them.

Both implementations use the pinned Unicode15 decomposition, combining,
composition, and full-fold tables, including arithmetic Hangul and stable canonical
ordering. Go and the browser use the same checked-in data even when their runtime
Unicode versions differ. Neither relies on native browser normalization or x/text's
stream-safe CGJ insertion for long combining runs. Categories and whitespace also
use the pinned profile. An incompatible or malformed profile fails closed.

Inputs must be valid UTF-8, contain no NUL, and be at most 16 KiB. Browser strings
with unpaired UTF-16 surrogates are rejected. Intermediate and normalized text is
limited to 64 KiB. Each normalization stage admits at most six decomposed scalars
per input byte, at most 393,216 scalars overall; the checked-in Unicode15 mappings
are validated against that bound. Query tokenization returns at most 2,048 unique
tokens. Document tokenization has a separate 131,072-token ceiling, twice the
normalized byte budget, so valid bounded source titles are not dropped merely
because they exceed the query budget. With these Unicode15 tables, a separate
expansion-invariant test bounds each normalization intermediate and output for a
4,096-byte source title to 45,056 bytes. This does not establish a complete search
index or an offline authorization grant. These bounds and semantics are versioned;
changing them requires an explicit index migration.

Tokenization retains the normalized text, deduplicated word tokens, individual Han
characters, and adjacent Han bigrams in first-seen order. Punctuation remains in
normalized text and breaks word/Han runs. A word-token match does not by itself
establish a literal punctuation match. These primitives do not yet define ranking,
complete query syntax, filtering, pagination or the online/offline search contract.

## Bounded server literal verification

`internal/search.CompileLiteral` normalizes a nonempty literal and compiles a
reusable prefix table. `ContainsNormalized` then verifies the whole literal against
one already-normalized document in linear byte time, preserving punctuation. It
rejects invalid UTF-8, NUL and documents over the 64 KiB normalized budget; it
cannot verify that the caller used the correct profile or current document revision.
The table uses at most four bytes per normalized query byte, in addition to the
normalization buffers and query string. A compiled pattern may be shared across
concurrent calls. The caller must separately bound the number of candidates and
honor request cancellation between them.

This server-only helper is not an FTS index, endpoint, ranking rule, permission
check, or a complete online/offline query definition. Applying a page limit before
full verification can miss matches. Future integration must filter visibility in
SQL, verify index freshness and account for cancellation and bounded work; it must
not return partial results as complete.

## FTS candidates for one literal

The server-only `LiteralPostingsVersion` projection encodes every normalized Unicode
scalar and adjacent pair, including punctuation, as deduplicated ASCII hex terms.
`CompileLiteralCandidates` selects the single scalar or the first and last adjacent
pairs as **necessary** anchors. Terms are at most 17 ASCII bytes, avoiding SQLite's
long-token truncation; the generated expression must be bound as a MATCH parameter,
not inserted into SQL. The document postings string is bounded to 2,359,296 bytes,
besides normalization buffers and the deduplication map. This is an additional
candidate projection, not the shared word/Han token list used above.

An anchor hit is not a literal hit: candidates can be false positives and the
complete normalized literal must be checked with `ContainsNormalized`. One- and
two-character CJK literals do not rely on trigrams. The encoder alone does not keep
an index current, enforce authorization or revision freshness, define the complete
query/ranking/filter contract, establish online/offline equivalence, or guarantee
performance for broad/adversarial queries. Do not limit before all necessary
verification or present a timed-out partial scan as a complete result.

`make search-candidates-load` runs a synthetic 100,000-document adversarial candidate
scan three times with Go's race detector and a 10-second query deadline, using only
temporary SQLite data. Setup creates about 400 MiB of normalized text outside that
query deadline. The fixture checks all coarse matches before finding one literal;
it does not exercise authorization, index maintenance, ranking, pagination, API,
network or storage latency or the product P95 target.

## Media filename projection storage

Migration `0033` creates empty, private media-document and contentless FTS tables;
it does not backfill existing media. `internal/search.IndexMediaTx` reads the current
filename and version from SQLite, checks the stored postings profile, and writes the
bounded projection in the caller's transaction. It performs no source-file I/O and
is not a reader authorization check. Insert, update and delete triggers maintain the
FTS postings in the same transaction; conflicting `INSERT OR REPLACE` and changes to
an existing document's identity are rejected. Automatically allocated document IDs
are not reused after committed deletions. Explicitly reusing a deleted document ID
through raw SQL is unsupported; callers must use the transaction helper rather than
supplying IDs. Callers must roll back on failure and invoke the writer after their
final media mutation in that transaction.

The scanner and metadata mutation paths do **not** invoke this writer directly.
Until the background worker catches up, a media update can leave a stale document,
and old media can have no document at all. Checking a stored version alone cannot
prove a result set is complete. Profile rebuilds, fresh SQL authorization and an
explicit completeness protocol remain necessary before a search endpoint can use
this storage. It must never silently treat a missing or stale projection as complete.

Migration `0034` records newly inserted media and actual identity, filename or
version changes in a private, transaction-bound dirty table. At most one marker is
kept per media ID; each committed replacement has a newly allocated event ID, so an
old token cannot clear a newer marker. Automatic IDs are required: manually supplying
or resetting event IDs through raw SQL is unsupported. Deletes cascade only on
connections with foreign-key enforcement enabled, as configured by `store.Open`.
The migration does not mark pre-existing media, and an empty table does **not** mean
the index is complete. Markers are neither a search result nor an authorization grant.

`internal/search.IndexDirtyMediaTx` can re-read and index one marked filename and
clear its exact event in the caller's transaction. A missing or superseded event is
a no-op; a malformed stored marker identity fails closed. Errors require rolling
back the whole caller transaction. The caller must apply any live job lease and
progress fences in that same transaction. This private primitive does not start work
or prove that the index is complete.

`make search-dirty-load` compares 100,000-row SQLite writes with and without the
marker triggers and compares sparse marker selection with a synthetic version/name
scan, three times under the race detector. It reports host-dependent elapsed times
and verifies the fixture rows. It does not run the scanner, a concurrent worker, ACL,
a search API, or the product P95 acceptance.

Migration `0035` adds profile-bound enumeration progress for existing media.
`internal/search.EnqueueMediaBackfillTx` marks at most 128 IDs and advances its
cursor in the caller's SQLite writer transaction, leaving existing markers intact.
Empty text IDs are included; null, invalid UTF-8, NUL-containing, BLOB or over-4096-byte
IDs stop the batch rather than being skipped. The caller must roll back on error and
must apply any job lease and progress fences in the same transaction. Inserts and
identity changes behind the cursor rely on migration `0034`'s markers. A completed
scan only means enumeration reached the end: documents may still be missing or stale,
and filename search still reads live, authorized metadata instead. `make search-backfill-load` measures synthetic
100,000-row marker scheduling three times under the race detector; it does not test a
worker, authorization, a search endpoint or the product P95 target.

## Automatic filename maintenance

Migration `0036` records the latest maintenance job without creating work during
migration. Compatible embedded and standalone workers automatically enqueue
`search_media_index` when existing media still need enumeration, a marker is pending,
or a stored profile differs from the supported version. Idle checks are read-only;
the enqueue and latest-job pointer commit with the job's event/outbox/audit under
SQLite's writer. Multiple workers coalesce through the same durable job key. The source
`scheduler.enabled` setting controls scans, not this maintenance. An HTTP-only server
cannot run the worker. No source files are opened.

Each transaction enumerates at most 128 IDs and indexes at most 16 exact dirty events,
with at most 64 KiB of combined selected ID and filename bytes. It checks the same live
lease, attempt, cancellation, resource binding and profile as publication. Backfill
progress, indexed documents/FTS, marker removal and job counts commit or roll back
together. Each batch has a 10-second deadline. After a short interval of bounded
batches, the worker pauses outside the writer to give other SQLite writers an
opportunity; this is not a fairness guarantee. A discovered backfill ID and its
later indexing are separate work units; counts are not unique media counts. After an
empty final transaction, a subsequent media change creates a marker for a new job. Invalid stored text/identity or a profile
mismatch fails instead of silently discarding the marker.

Automatic attempts use the existing bounded retry policy. A terminal failed, dead or
cancelled job pauses automatic dispatch: inspect the safe job history, repair the
underlying problem, and use the [administrative retry or resume control](jobs.md#filename-index-maintenance).
Resume starts a new job without erasing the old history; it is not a full index rebuild.
A successful maintenance job is only an observed empty queue after enumeration, not
proof of FTS integrity, visible-scope completeness, authorization, search API support
or offline readiness. Search, ranking and profile-rebuild support remain unfinished.
`make search-maintenance-load` requires the explicit `GALLERYGO_ENABLE_LARGE_TESTS=1`
opt-in and exercises a synthetic 100,000-media maintenance run and a competing
SQLite writer three times under the race detector. Setup is outside
the timing; it does not measure an authorized search API, network or storage, device or
product P95 acceptance.

## Conformance and changes

`make search-conformance` requires the explicit `GALLERYGO_ENABLE_LARGE_TESTS=1`
opt-in because it checks large fixtures and every valid
Unicode scalar, all five columns from the 19,074 rows of Unicode 15's official
normalization test, additional deterministic Go-generated multi-scalar cases, and
Chromium on desktop and mobile-sized projects. The compressed reference fixture is
`tests/fixtures/unicode15-normalization.txt.gz`; the SHA-256 of its uncompressed
contents is `fb9ac8cc154a80cad6caac9897af55a4e75176af6f4e2bb6edc2bf8b1d57f326`.
Its source is <https://www.unicode.org/Public/15.0.0/ucd/NormalizationTest.txt>.
The additional 537 long-segment and expansion-limit cases in
`tests/fixtures/search-long-unicode15.json.gz` were independently generated with
Python 3.12.3's Unicode 15.0.0 tables; their uncompressed SHA-256 is
`b04087381843c70ff22239bd71e92645318a39c9d2af76d0e6c89077303c04b5`.
`tests/searchconformance/generate_long_reference.py` regenerates those inputs when
run with Unicode15 Python; the Go reference reader checks the digest and result
before browser comparisons. These cases supplement, rather than replace, the
official Unicode conformance data.
The runner uses newly allocated temporary files,
keeps them on failure, and runs the locked local Go toolchain; install the pinned
Go/Node/pnpm toolchains and Playwright Chromium first. This does not test physical
devices or every possible multi-scalar sequence.

The category ranges were generated against Go's Unicode 15 tables. When that exact
runtime data is available, Go tests compare every valid scalar against those ranges;
otherwise that particular comparison is skipped rather than substituting newer
categories. The generator treats the checked-in category ranges as versioned input.
Its `-check` mode can compare newer `x/text` tables for Unicode15-assigned scalars
against the pinned mappings and complete scalar digest; a mismatch fails the check.
Writing regenerated profile tables still requires the exact Unicode15 `x/text` data,
so a newer Go toolchain cannot silently republish different mappings under the old
profile name. Altering the profile requires independently reviewed reference data,
fresh cross-runtime conformance, and an explicit rebuild/version migration of all
online and offline indexes before old and new data are mixed.

The generated profile is derived from Unicode data and the Go and `x/text` tables.
See the accompanying [Unicode license](licenses/UNICODE.txt) and
[Go authors' license](licenses/GO-TEXT.txt). The Unicode 15 release describes its
terms at <https://www.unicode.org/Public/15.0.0/ucd/ReadMe.txt>; the included
Unicode license is from <https://www.unicode.org/license.txt>.
