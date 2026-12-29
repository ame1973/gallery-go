# Decision: ambiguous source hard links

**Status:** interim fail-closed protection for originals, variant content and
prepared still-image inputs, not complete old-index repair or storage validation.

## Context

An indexed path outside a source's `.gallerygo/` can name the same inode as a
private artifact inside that directory. A relative-path or symlink check cannot
identify that relationship. Download permission for an indexed original must not
silently authorize a reserved artifact. A valid cache digest alone says nothing
about whether the indexed source is an alias into private storage.

## Decision and compatibility

On the supported Linux source-open path, require the opened regular media file's
kernel-reported hard-link count to be exactly one. Missing stat information, zero,
or any count above one is refused. Check the opened source before its hash and
validator, recheck on the named source and on each original read/seek, and recheck
prepared still inputs after work. The existing source-root, marker, symlink,
no-cross-mount, revision, digest, lease and authorization checks remain. Unsupported
source-open platforms and kernels have no weaker fallback.

A multiply linked file may be a perfectly legitimate original with no link to
`.gallerygo/`; it is nevertheless unavailable for original download and still-input
preparation. The scanner can still inventory it but does not publish it as
visible media. GalleryGo does not repair links or delete retained user data. If access to such a file is needed, the storage owner must decide
how to provide an independently single-linked source file without risking their
original data; GalleryGo will not unlink or rewrite it automatically. Ambiguity
detected while opening a still-visible original returns `503 SOURCE_UNAVAILABLE`; a change detected
during streaming interrupts the response. Neither case uses a public copy or a
cache fallback.

### Upgrade and scan evidence

Migration `0037` defaults existing source entries and staged files to unverified.
Old paths alone cannot distinguish safe files from reserved aliases. Rather than
guess or delete data, exclude unverified entries from the shared media predicate
for all viewers, including administrators. This returns 404 for direct reads and
omits those items from counts and projected covers. Manual media without source
entries are not classified by this rule.

Migration `0038` also withholds existing path-derived albums and people until
scan publication confirms their mapping. A visible album with a manual creator
association does not validate that creator's label. Missing mappings remain
hidden, not deleted. Current administrative metadata and retries mask unverified
cover IDs without clearing the stored choice. Metadata retries require current
resource visibility before returning historical labels.

An album still awaiting verification after upgrade stays hidden if its only
image is multiply linked. A full scan that maps an independent, eligible image
in the same folder can restore the album and its saved ratings, favorites and
views. The linked item remains unavailable and the scan can still report
`UNSAFE_ENTRY`. This is different from an already verified album whose visible
media count later falls to zero. Do not remove links to force a scan to pass.

Run a full scan per source. The private manifest now records single-link evidence,
checked again during manifest verification. Only a committed scan can publish this
evidence. A previously unverified entry cannot be adopted by a hash-only rename;
review moves separately. The evidence can go stale between scans, so live content
checks still apply. See [scan behavior](sources.md#inventory-processing-boundaries).

### Legacy cache compatibility

Previously a READY cache file could be read while the source was unavailable.
Without the live source the server cannot exclude an indexed alias. Prefer a
recoverable `503 VARIANT_UNAVAILABLE` over disclosing those bytes or validators.
Require a healthy, current source and recheck its marker, confined original and
full revision hash within the same 64 MiB input budget as still previews. This
also blocks larger legacy inputs and records without an indexed source entry.
Require a single link on the cached representation too. Migration `0041`
additionally [withholds pre-existing separate-cache images](media.md#private-source-local-staging)
even after source recovery. Neither a single link nor a fresh source digest
proves how a cached image was created. The files and READY rows are retained.
No new download authority or cache conversion is involved.

## Limits

A reported link count of one is only a conservative point-in-time observation; it
does not prove file provenance, detect historical aliases that have disappeared,
or establish that a filesystem reports link counts and change times reliably. It is not a
filesystem-wide alias inventory or an atomic snapshot. Path/mount aliasing outside
the verified namespace, concurrent privileged filesystem changes, network filesystem
semantics and uninterruptible I/O need separate analysis and target-filesystem tests.

This decision does not establish how historical cache files were produced or
erase retained changes or prior client copies. Do not expose
sensitive sources or call the old-alias or 1.0 release gate complete on this basis.
A future approach that safely supports ordinary hard links requires explicit source
provenance, race-resistant verification and compatible real-filesystem evidence.
