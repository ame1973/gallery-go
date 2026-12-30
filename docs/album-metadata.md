# Album display and cover preferences

Administrators can override an indexed album's display label and preferred cover
without renaming, copying, deleting or writing any source file. This current online
API is metadata-only: tags, creator/source/library reassignment, access policy,
and batch reprocessing are separate operations.
For explicit durable multi-album cover preferences, use [cover batches](cover-batches.md);
they share the same eligibility/sticky-clear metadata semantics and do not render bytes.

All routes below are relative to `/api/v2`, require a current administrator HTTPS
session, and share active library/source visibility. An unavailable mount does not
prevent indexed metadata edits; an inactive/inconsistent source or library is hidden.
Ordinary users receive 403 and anonymous/expired/disabled/revoked sessions receive 401
before resource existence is revealed. Source health and decoder/READY capability
are not inferred from a successful edit.

## Edit a name in the browser

Open the album as an administrator and choose **Edit album name**. Enter a
name and choose **Save album name**. Everyone with access sees the new title,
including in subsequent title searches. The folder, cover preference, ratings
and favorites stay unchanged. To remove an override, select **Use indexed name**
and save. Deleting the text alone does not reset the name.

If the album changed while the editor was open, choose **Reload album** before
editing again. If the outcome is uncertain, reload to check the current title
or use **Retry same edit** while available. The retry reuses the original
version and command key, then fetches the current title. Nothing is retried
automatically.

## Choose a cover in the browser

As an administrator, open the album page containing the image and choose
**Edit cover**. Select an image from that page and choose **Save cover**.
The picker lists images only, not videos or items from other pages. It can
show a protected thumbnail if one is available; it never downloads the original.
Setting a cover does not create a preview or grant access to an album.

To remove a manual preference, choose **Automatic** and save. The automatic
choice can keep the same image. If the preferred image is not on this page,
the picker does not fetch that image or show its ID. Opening the editor or
cancelling does not change the preference. Version conflicts and manual retries
work as for display names.

## Read preferences

`GET /admin/albums/{album_id}` returns an ETag such as `"album:{id}:7"` and:

```json
{
  "id": "opaque-album-id",
  "source_name": "Indexed folder label",
  "display_name": null,
  "cover_media_id": "opaque-current-media-id",
  "cover_override_id": null,
  "version": 7
}
```

- `source_name` is an indexed display label, never the full relative/root path.
  It is not editable through this endpoint.
- `display_name:null` uses the indexed source label in public album metadata.
- `cover_media_id` is the current visibility-checked album-owned projection, or null.
  A media ID does not establish a READY variant or original-download grant.
- `cover_override_id` is the desired preference, or null for automatic selection.
  It can retain a historical choice while that media temporarily moves away. It is
  not current ownership, permission, a URL or authorization to read another album.

## Versioned command

`PATCH /admin/albums/{album_id}` requires all of:

- the exact resource ETag in `If-Match`;
- an explicit unique `Idempotency-Key` of 16 to 128 ASCII letters/digits/underscores/hyphens;
- the normal same-origin `Origin` and session-bound `X-CSRF-Token`.

For example:

```json
{
  "display_name": "A display override",
  "cover_media_id": "opaque-current-album-media-id"
}
```

Both fields are optional but at least one is required. Omitted means unchanged.
An explicit empty string clears that override; **null is rejected**, not an
ambiguous no-op or implicit clear. Nonempty names use the existing display-label
policy: trim whitespace, then 1 to 100 Unicode characters/at most 400 UTF-8 bytes without
control characters. This is not multilingual search normalization. Source labels,
IDs/associations, permissions and arbitrary extra fields are rejected.

A nonempty cover must currently be same-album, shared-policy-visible, non-archived
eligible media with a consistent indexed source. Foreign/hidden/missing/non-media
or mismatched-source choices receive 422 without disclosing their location. No
source filesystem probe or decoder runs during selection. Clearing the desired
cover restores automatic selection. When a scan recomputes a cover or an
administrator clears the preference, entries marked `invalid` or `unsupported`
rank behind other eligible media. Within each group the previous current cover
wins, then the lowest stable media ID. A valid explicit preference still takes
precedence. An unchanged scan need not recompute a stored cover; clear the
preference to request a fresh selection. Empty albums remain null.

Successful changes atomically write the album metadata/version, complete album
change, outbox, audit and actor-bound receipt. No-op commands preserve the metadata
version and business events, but still save their receipt. A stale new command
receives 409; missing/invalid strong preconditions are rejected. The API never clears
the album's persistent access restriction or changes account scopes/download policy
for a mere display/cover edit.

## Retries, scans and privacy

Retry the **same actor/key/canonical body/original precondition** for a historical
result. A matching receipt returns the original response and ETag even after later
edits or scans; it does not mean that version is still current. GET refreshes current
metadata. Reusing a key for another body/target/precondition conflicts. Receipt
replay still requires a current administrator and never acts as an auth capability.

Healthy scans retain display/desired-cover overrides. A provable folder move can
update the indexed source label while retaining logical album/media identities and
manual preferences. Scan/source changes are still versioned; refresh before making
a new edit. A desired cover that temporarily leaves its album is retained as a
preference, but its foreign bytes are never exposed as a current cover.

Responses are `private, no-store` and contain no source paths, markers or runtime
pins. Original GET/HEAD/Range retains the additional `download_original` policy,
including for administrators. No public media mount, original fallback, automatic
delete, rendering, offline grant or full management-UI acceptance is added here.
