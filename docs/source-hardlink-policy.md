# Decision: ambiguous source hard links

**Status:** interim fail-closed protection for original downloads and prepared
still-image inputs, not complete old-index repair or NAS acceptance.

## Context

An indexed path outside a source's `.gallerygo/` can name the same inode as a
private artifact inside that directory. A relative-path or symlink check cannot
identify that relationship. Download permission for an indexed original must not
silently authorize a reserved artifact. Existing indexed metadata and cached
variants for old aliases remain a separate unresolved exposure.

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
preparation. The scanner can still inventory it. Its files, metadata, memberships
and user interactions are not deleted or modified, and GalleryGo does not try to
repair the links. If access to such a file is needed, the storage owner must decide
how to provide an independently single-linked source file without risking their
original data; GalleryGo will not unlink or rewrite it automatically. Ambiguity
detected before a response returns `503 SOURCE_UNAVAILABLE`; a change detected
during streaming interrupts the response. Neither case uses a public copy or a
cache fallback.

## Limits

A reported link count of one is only a conservative point-in-time observation; it
does not prove file provenance, detect historical aliases that have disappeared,
or establish that a NAS reports link counts and change times reliably. It is not a
filesystem-wide alias inventory or an atomic snapshot. Path/mount aliasing outside
the verified namespace, concurrent privileged filesystem changes, network filesystem
semantics and uninterruptible I/O need separate analysis and target-filesystem tests.

This decision does not remove or hide already indexed metadata, old ready cached
variants, retained change records or data already received by clients. Do not expose
sensitive sources or call the old-alias or 1.0 release gate complete on this basis.
A future approach that safely supports ordinary hard links requires explicit source
provenance, race-resistant verification and compatible real-filesystem evidence.
