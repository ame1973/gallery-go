# Administrative accounts

The Accounts screen lets active administrators list accounts, create regular users,
confirm disabling or re-enabling them, and manage their original-download policy.
The Groups screen provides group metadata and an access setup flow; see [access.md](access.md).
Username and role editing, advanced group management, and audit history are currently
available through the HTTPS API; other mutation screens and the audit screen are not implemented yet. Group
grants and resource ACLs are described in [access.md](access.md), and protected
content serving is described in [media.md](media.md). Durable job history and
cancellation/retry controls are described in [jobs.md](jobs.md); registry-selected
source configuration and reachability checks are in [sources.md](sources.md).
Creating a regular account does not grant access to a library.

Use an HTTPS client with cookie support. Sign in as an active administrator and
obtain the session-and-scope-bound CSRF token as described in
[authentication.md](authentication.md). Refresh the account and token after a
scope change; do not automatically replay a stale action. Send the configured
`Origin` and `X-CSRF-Token` on every mutation. Do not place
passwords or cookie tokens in URLs, command-line arguments, or shell history.

All paths below are relative to `/api/v2`. Responses are private and `no-store`.
Only active administrators can use these endpoints. An ordinary user receives
`403 ADMIN_REQUIRED`; a missing, expired, revoked, or disabled session receives
`401 UNAUTHENTICATED`. Write transactions recheck the administrator's session and
role before changing data.

## Accounts screen

Sign in as an active administrator and choose **Accounts** from the gallery
navigation. The list shows each account's role, active status, and original-download
policy. Select an account to inspect its public account metadata; passwords and
session tokens are never displayed. Use **Next page** or **First page** to navigate
bounded, live pages, and **Refresh** to fetch the current page again. If the account
or scope changes, refresh the session and restart pagination. A cursor belongs to
one account and scope, and does not represent a synchronized snapshot.

The Accounts screen does not edit usernames, roles, administrator accounts, or
passwords; delete accounts; revoke individual sessions; or
display audit events. Use the API below for those operations. Group membership for
active regular accounts can be added or removed in [access setup](access.md#permission-groups-screen). The screen uses the optional
[read identity expectations](authentication.md#optional-read-identity-expectations)
to reject responses with missing or changed account/scope echoes. This is not a
mutation fence and does not fix delayed authentication-cookie ordering.

## Disable or re-enable a regular account

Open a regular account's details and choose **Disable account** or **Enable
account**. The confirmation shows the account name and ID. Cancel leaves the
account unchanged. Administrator accounts and self-administration are not
available through this control; the API continues to enforce the last-active-admin
rule.

Disabling revokes all of the account's sessions and prevents sign-in. It retains
its memberships, library/album grants, original-download policy and stored data.
Re-enabling does not revive old sessions, but retained groups and policies can
immediately grant access after a new login. Review them before confirming.

The screen uses the exact strong ETag returned with the displayed account, and
checks the administrator's account, session and scope against a fresh CSRF token
before sending a single versioned request. A missing/mismatched ETag disables the
control. A stale version is rejected; refresh and review the current account.
After a timeout, navigation, identity change, malformed response or connection
failure, the result can be uncertain: refresh the account before deciding whether
to try again. The screen does not automatically retry. Browser timer throttling
and the existing delayed-cookie ordering limitation remain.

## Allow or revoke original downloads

On a regular account's details, choose **Allow original downloads** or **Revoke
original downloads**, then review and confirm the account name and ID. This control
is available for active or inactive regular accounts; changing the policy does not
activate an account. Administrators and the current account remain API-only here.

Granting this separate permission allows an active account to download originals
only for resources it is otherwise authorized to access. It does not grant a library,
override album restrictions, or create a preview. Originals may contain GPS and
other private metadata. Both granting and revoking a changed policy rotate the
account's scope and revoke all its sessions; the person must sign in again. Revoking
permission cannot recall previously downloaded bytes. Existing library grants,
memberships and stored data remain unchanged.

The same exact-account ETag, session/scope-bound CSRF checks and uncertainty rules
used for account activation apply. On a conflict or an uncertain result, refresh and
inspect the account before making another decision; no automatic retry is performed.

## Create an account

On **Accounts**, choose **Create account**, enter a username and new password, and
confirm the password. The screen creates only active regular users; it does not
create administrators, grant any library access, or allow original downloads. Grant
access separately using the [access setup screen](access.md#permission-groups-screen)
before expecting the user to see a library. Usernames are normalized to lowercase; passwords are not trimmed.
The form validates password length in Unicode characters and UTF-8 bytes. The app
does not persist the password in browser storage or place it in a URL or query
cache. Browser memory and the in-flight request may retain copies; the form clears
its password fields when sending, and a browser password manager may offer to save
them. Transmit credentials to the intended user through a secure channel.

The screen requests a session-bound CSRF token, checks the displayed administrator's
account, session and scope, and sends one creation request with a fresh idempotency
key. It does not automatically retry. If a timeout, session change, transport error,
malformed response, or navigation makes the result uncertain, check the account
list before deciding whether to try again. A scheduled browser deadline can be
delayed when the page is suspended. This does not solve delayed authentication-cookie
ordering; observe the existing security warnings before deploying.

The API also supports account creation with other roles or policies:

`POST /admin/users` accepts:

| Field               | Required | Meaning                                                                                                                              |
| ------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `username`          | Yes      | Case-insensitive 3..64-character ASCII identifier; letters, digits, dots, underscores, and hyphens, starting with a letter or digit. |
| `password`          | Yes      | At least 15 Unicode characters, at most 72 UTF-8 bytes; never trimmed.                                                               |
| `role`              | No       | `user` by default; explicitly choose `admin` to grant management authority.                                                          |
| `active`            | No       | `true` by default; `false` creates an account that cannot sign in.                                                                   |
| `download_original` | No       | `false` by default, including for new administrators. This is the explicit original-download policy, not a library grant.            |

Supply a new `Idempotency-Key`, preferably a UUID, for each intended creation.
The response is `201` with the account JSON, a `Location` URL, and a strong `ETag`.
A duplicate username returns `409 USERNAME_TAKEN`.

Account responses contain `id`, `username`, `role`, `active`, `scope_id`, `version`,
and `download_original`. They never contain password hashes or session tokens.
The scope identifies an authorization epoch; it is not a login capability.

## List and inspect

- `GET /admin/users?limit=30` lists accounts in ascending stable ID order.
- `GET /admin/users/{user_id}` returns one account and its current `ETag`.
- List limits are 1..100, default 30. Follow `next_cursor` while `has_more` is true.
  Cursors are opaque and bound to the calling account's current scope and the
  collection URL. Do not edit them or reuse them for another account or collection.

There are no unbounded list responses or offset-based pages. These live keyset
pages are not an offline synchronization snapshot. If the caller's scope changes
between authentication and the transactional page read, the request returns
`409 VERSION_CONFLICT` rather than issuing a cursor for the earlier scope. Refresh
the session and restart pagination.

## Versioned policy changes

Read the account, then send its exact `ETag` as `If-Match` on:

- `PATCH /admin/users/{user_id}`
- `DELETE /admin/users/{user_id}`
- `POST /admin/users/{user_id}/reset-password`

Tags have the quoted form `"user:<id>:<version>"`. Wildcards, weak tags, multiple
tags, and tags for another account are rejected. Missing `If-Match` returns
`428 PRECONDITION_REQUIRED`; a stale version returns `409 VERSION_CONFLICT`.
Reload the account and resolve the change instead of silently overwriting it.

PATCH accepts one or more of `username`, `role`, `active`, and `download_original`.
Omit unchanged fields; explicit `null`, unknown fields, credentials, scope IDs, and
caller-supplied versions are rejected. A real change increments the version,
rotates the account scope, and revokes **all** of that account's sessions. Editing
your own account therefore signs you out. A no-op preserves the version and
sessions. Reactivating an account never revives its old sessions.

The last **active** administrator cannot be deleted, disabled, or demoted. Such a
request returns `409 LAST_ACTIVE_ADMIN`, including concurrent requests attempting
to remove the remaining administrators. Create and verify another active
administrator before retiring the current one. Disabled administrators do not
satisfy this invariant.

## Reset a password

`POST /admin/users/{user_id}/reset-password` accepts `{ "new_password": "..." }`,
with the same password policy as creation. Supply both `If-Match` and a fresh
`Idempotency-Key`. The target stays active or disabled as before.

The successful response contains the new account version and ETag. Resetting a
password rotates the scope and revokes every target session; resetting your own
password also expires your cookie. Sign in again using the new password. The
administrator does not receive a target session or impersonation capability.

## Retry administrative POSTs safely

Creation and password reset require a 16..128-character idempotency key containing
only ASCII letters, digits, underscores, or hyphens. Never use a credential as the
key. The replay window is **24 hours**, scoped to the calling administrator.

- Retry a lost response with the same operation, body, key, and original `If-Match`.
  The original result is returned without repeating the mutation or its events.
- A reset retry does not revoke sessions created after the original reset.
- Reusing a key for a different operation, body, or precondition returns
  `409 IDEMPOTENCY_CONFLICT`.
- Concurrent first attempts may return `409 IDEMPOTENCY_IN_PROGRESS` with
  `Retry-After: 1`. Retry the identical request with the same key.
- An expired key can be used for a new operation. After the replay window, inspect
  current account state before deciding to repeat a request.

Receipts are stored atomically with the mutation and are pruned on the next
successful receipted mutation after expiry. Password equality on retries uses
bcrypt hashes at the production cost, never plaintext or a fast password digest.
No passwords, cookie capabilities, or CSRF tokens enter audit or change payloads.

## Delete an account

`DELETE /admin/users/{user_id}` requires its current `If-Match` and returns `204`.
This permanently removes the account, sessions, memberships, favorites, favorite
collections, ratings, personal [album views](views.md), playlists, playback progress,
and its sync-operation receipts. Both live and cleared [favorite revisions](favorites.md) are removed;
nested collection ownership cascades atomically without changing another account's
favorites or shared gallery versions. Deleting your own account expires your cookie.

Security audit history remains. Shared libraries, albums, media metadata, and
source files are **not** deleted. Each removed live rating refreshes the album's
SQL average and advances its shared version with the same complete album journal
as ordinary rating writes, even if the account can no longer see that album.
Removing personal views also updates the shared retained-account total. If an album
has both interactions, deletion writes one complete final shared projection.
Cleared vote tombstones do not invent aggregate changes. Deactivation preserves
votes, views and their aggregates; it does not silently remove them. Use account deactivation
instead if the person's private application metadata must remain recoverable.
Deletion is one atomic SQLite write subject to the 10-second metadata deadline. On
slow or busy storage, or sufficiently large histories, it may time out and roll back;
retrying is not guaranteed to succeed until capacity or a resumable cleanup is available.
An API client should obtain
explicit confirmation before submitting a deletion; the API does not silently
turn a stale version into a successful delete.

## Sessions and audit

- `GET /admin/users/{user_id}/sessions` lists that account's active sessions using
  the same bounded pagination. `current` identifies only the calling session.
- `DELETE /admin/users/{user_id}/sessions/{session_id}` revokes the specified
  session and records the administrator as actor. A session belonging to another
  account or an already revoked session returns 404. Revoking your current session
  expires its cookie.
- `GET /admin/audit` returns newest-first keyset pages. Events include account
  creation/changes/deletion, password resets, and administrative session revocation,
  in addition to authentication events. Each event has an opaque string `id`,
  `actor_user_id`, `event_type`, `resource_type`, `resource_id`, `detail`, and UTC
  `created_at`. Nullable references are explicit.

The business change, scope revocation, change log, durable outbox, audit record,
and successful POST replay receipt commit together. A failure rolls all of them
back. An online revocation does not promise deletion of already downloaded bytes
from an offline device; offline downloads are not enabled in this build.
