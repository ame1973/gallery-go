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

- NAS originals must remain read-only and must never be modified or deleted. For
  the current development build, mount the entire source read-only.
- Keep the metadata database on separate private local storage. The intended image
  storage is source-local: image temporaries belong only in that source's private
  `.gallerygo/tmp/`, and validated image variants in its `.gallerygo/variants/`.
  Non-image media artifacts use the separate private cache. Never expose any source
  or artifact directory as a public static mount.
- The intended source-local image producer and its narrowly writable deployment
  are not implemented or verified yet. The current development build uses the
  separate cache for private staging and existing ready-variant serving; this is
  not a source-local publisher. Keep using disposable development media only; see
  [protected media](docs/media.md) and [container deployment](deploy/readme.md).
- Authentication, authorization, CSRF protection, and safe paths are server duties.
- Service workers and browser storage are not an authorization boundary against a
  compromised operating-system account or browser profile.
- Offline revocation cannot be immediate while a device is disconnected. The
  eventual offline implementation must enforce a limited grant lifetime and make
  this limitation explicit.
