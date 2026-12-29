# Security policy

GalleryGo 2 is under active development and is not yet a production release.
Do not expose development builds to the public Internet or use them to protect
sensitive media before the release security gates have passed.

## Reporting

Do not publish private media, credentials, exploit payloads containing user data,
or unredacted logs in an issue. Use the repository hosting provider's private
vulnerability reporting feature if enabled. If no private contact is available,
open an issue asking for a private reporting channel without disclosing the flaw.

## Security boundaries

- Originals must remain read-only and must never be modified or deleted. Mount
  the source read-only. Do not use real user data for the [local preview](docs/1.0-preview.md).
- Keep the metadata database on separate private local storage. New image
  storage is source-local: image temporaries belong only in that source's private
  `.gallerygo/tmp/`, and validated image variants in its `.gallerygo/variants/`.
  Non-image media artifacts use the separate private cache. Never expose any source
  or artifact directory as a public static mount.
- Preview jobs are opt-in. Only the matching nested `.gallerygo/` bind may be
  writable, with writes restricted to `tmp` and `variants`. Source-local reads
  require the original source and never fall back to the separate cache.
  Migration `0041` withholds pre-existing separate-cache images even after a
  rescan. Eligible cache reads still require a verifiable live original up to
  64 MiB. Migrations `0037` and `0038` withhold unverified source-entry
  media and historical path-derived labels until a safe rescan. This does not
  purge history or prove the provenance of cache files. See
  [protected media](docs/media.md) and [container deployment](deploy/readme.md).
- Keep the database and backups private. The change journal and outbox can
  contain older source-derived metadata. They are not a public or authenticated
  sync feed. Never publish them directly. Administrative audit and job history
  can retain identifiers after an album becomes hidden; these do not grant
  access. Personal ratings, favorites and views require current album visibility,
  including when retrying a previously accepted request.
- Authentication, authorization, CSRF protection, and safe paths are server duties.
- Service workers and browser storage are not an authorization boundary against a
  compromised operating-system account or browser profile.
- Offline revocation cannot be immediate while a device is disconnected. The
  eventual offline implementation must enforce a limited grant lifetime and make
  this limitation explicit.
