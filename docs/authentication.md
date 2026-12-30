# Authentication and session API

GalleryGo has no default administrator, public registration, or environment-password
fallback. Run `gallerygo migrate`, then `gallerygo bootstrap-admin --username owner`
with the same `--config` file. The CLI reads and confirms the password without
terminal echo. `--password-stdin` is an explicit automation option; pass secrets
through a private pipe, never a command argument.

## Known limitations

A delayed logout now expires only the credential it revoked, not a later
login's cookie, even for the same account. This does **not** order all responses.
A delayed login or password change can still install a credential after another
operation. The server refuses access with two credentials or a retained
[conflict marker](#remembering-multiple-credentials). If only one credential
remains and no marker reaches the server, it cannot infer the browser's intent.
A stale page can still display the wrong sign-in state or act on another account
if the client fails to check the displayed identity. A sign-in form alone is not
proof that a shared browser has no active session.

On browsers with Web Locks, cooperating tabs in the same origin and storage
partition take one exclusive lock for sign-in, sign-out and password changes.
A concurrent attempt is rejected before dispatch, not queued or retried. If a
lock request fails, the app does not repeat the operation without a lock.
Browsers without this API retain the previous behavior. For sign-out and password
changes, the app requests cancellation after 30 seconds including CSRF lookup;
if the mutation was sent, reload to check the account before another attempt.
Timers may be delayed and the server may already have committed the operation.

This limits overlapping UI requests only. A closed tab, an aborted request, a
client not using this lock or another origin sharing the same cookie host can
still leave a delayed cookie response. The lock is not an authorization check.

Do not use this build with sensitive accounts or media, or expose it to the Internet.

Session deadlines still depend on the server clock. A successfully persisted
expiry observation now revokes that token across a later clock rollback or database
reopen, but the server cannot infer unobserved elapsed time across arbitrary clock
rollback or downtime. Before confirmation commits, a backward clock adjustment
can still let a concurrent request pass session checks and commit. Failed
persistence cannot promise durable expiry. See [observed expiry](#observed-expiry)
for the bounded guarantee and confirmation gap. This does not fix the authentication-
ordering defects above; cookie flags and CSRF do not fix them either.

## Decision: credential-specific cookie names

A fixed-name expiry cannot compare the browser's current value with the one in
an earlier request. Not expiring the cookie would leave a revoked credential in
the browser. Instead, every login and password rotation issues a new name. Its
suffix is 32 lowercase hex digits derived from the new token with a separate
hash prefix, not the database verifier or session ID. The suffix grants nothing.
Logout, current-session revocation and administrative self-revocation expire
only the cookie presented by that request, after successful server-side action.

**Upgrade:** the old `__Host-gallerygo_session` cookie still works on its own.
Run all pending migrations before starting the new server. Existing sessions
without a logout marker retain their normal expiry. If a browser has a marker,
a session from before `0040` lacks reservation evidence and requires a fresh sign-in.
Update clients that extract a fixed name and proxies that filter or combine
`Set-Cookie` fields **before** rollout.
Use an HTTPS cookie jar; do not rename cookies or log their names or values.
Drain old servers first: older versions do not understand newly issued cookies.

The server will not pick the first, newest or only live token among multiple
session cookies. Protected requests fail with 401. A login with conflicting
cookies returns `409 SESSION_COOKIE_CONFLICT` without creating a session or
changing credentials. Close all tabs for this site, clear **all** of its
cookies together, then sign in explicitly. Clearing cookies is not revocation:
review active sessions for each affected account and revoke any unwanted ones.

### Remembering multiple credentials

A browser can lose one of two credentials before a later session check. To avoid
silently using the survivor, a protected request or login rejected with multiple
parsed session cookie names (including duplicates) sets a single host-only
`__Host-gallerygo_session-conflict=1` cookie. Its reserved suffix cannot name a
credential. It is Secure, HttpOnly, SameSite=Lax, Path=/, with a 30-day maximum
age matching the maximum session lifetime. It contains no identity and does not
revoke or replace credentials. A lone malformed cookie does not set it.

While this marker is present, even with no credentials, protected requests and
sign-in remain blocked. Checks do not renew it. Clear all site cookies together,
never just the marker. A delayed marker can also block a newer login. The server
cannot remember a conflict it never saw, a response the browser did not store,
or a marker that was stripped, lost or expired.

When a protected page receives `401` with `X-GalleryGo-Session-Cookie: conflict`
from `/auth/me`, it closes the page and clears its in-memory query cache.
The recovery page does not poll, submit credentials or change cookies. Use
**Check current session** for an explicit server check, not to reopen the old
page. A missing conflict header cannot distinguish this case from a rejected
single credential. This check does not prevent later cookie expiry or eviction.

## Decision: reject login responses committed before logout

A login response held in transit can install the only credential in a browser
**after** a different session signs out. A cookie name alone cannot distinguish
that case from a fresh login. Migration `0039` indexes session creation events
and adds private logout markers. Logout and explicit current-session revocation
record a marker hash and the committed event position in the same transaction as
revocation. The browser receives a separate `__Host-gallerygo_logout-<suffix>`
marker with Secure, HttpOnly, SameSite=Lax, Path=/, no Domain and a 30-day
lifetime. It cannot authenticate a user. Preserve these cookies across logins.

Migration `0040` records the latest committed journal position in the login rate
reservation, before password verification. With a marker, this position must
already include the logout, and the session creation event must follow the
reservation. A login that started password work first cannot restore access in
that browser by finishing late. Without a shared credential, the server cannot
identify the requesting browser at issuance: the login can still create a
session, but a protected request carrying the marker cannot use it or refresh
its idle time. The comparison uses journal order, not wall time.

Password changes rotate the credential without changing the session's original
login reservation. If a password change commits, another account signs in and
out in the same browser, and the password response arrives last, the retained
logout marker still blocks the rotated credential. The password change itself
is not undone. Use **Check current session**; if signed out, sign in explicitly
with the new password rather than submitting the change again.

Overlapping logout responses use different names; the next
logout expires markers already seen. At most eight are checked. Unknown markers
(for example after restoring an older database) block protected requests and
new sign-ins. Follow the cookie conflict recovery instructions above, clearing
both the credential and marker cookies together. Never remove only the marker.

This protects a cooperating cookie jar, not other browsers or a copied token.
It cannot cover a lost logout response or survive stripping, expiry or eviction
of the marker. Account changes other than explicit session revocation do not issue a
marker. Retain login journal entries for live sessions; missing evidence with a
marker denies access.

### Decision: prepare the sign-in form before submission

The web app calls `GET /api/v2/auth/login-intent` before enabling **Sign in**.
The public response contains only an opaque `intent`. It sets no cookies and
is not a credential or CSRF token. The app keeps it in memory for this form.
A failed or stalled preparation leaves submission disabled; reload the page.
The app schedules a separate 15-second deadline for this read. It never fetches
another intent to complete an earlier submission.

The server seals the journal position and issue time with an ephemeral key.
The snapshot expires after 15 minutes or a server restart. It can only move
`login_reserved_seq` earlier: the stored value is the lesser of the form and
rate reservation positions. The clock limits form lifetime; journal order still
decides which logout came later. No migration or per-form record is needed.

- If the POST carries a logout marker newer than the form, the server rejects it
  with `409 VERSION_CONFLICT` and no credential. An invalid or expired intent
  string has the same result. Reload and sign in explicitly.
- If the POST was already in transit without that marker, it may still issue a
  session. Even if the POST first reaches the server after logout, a browser
  retaining the marker cannot use that session. Check the current session before
  starting a new sign-in. The server does not revoke unrelated browser sessions.
- Older clients can omit `intent` and retain rate reservation ordering only.
  They do **not** have this delayed-request protection. Deploy the web app and
  server together. The snapshot is not proof of a person's identity or the exact
  time they pressed the button, and cannot replace password or session checks.

## Passwords and usernames

Passwords use bcrypt cost 12. New passwords require at least 15 Unicode characters
and at most 72 UTF-8 bytes. Passwords are never trimmed. Oversized login passwords
are rejected instead of relying on bcrypt's comparison behavior beyond 72 bytes.
Usernames are case-insensitive ASCII identifiers of 3..64 letters, digits, dots,
underscores, or hyphens, starting with a letter or digit.

## Browser flow

1. Use the exact HTTPS origin in `base_url` through a trusted TLS reverse proxy.
2. [Prepare the form](#decision-prepare-the-sign-in-form-before-submission), then
   `POST /api/v2/auth/login` with JSON `{username,password,intent}`. The request must have
   that same `Origin`; login does not require an existing session or CSRF token.
3. The response sets `__Host-gallerygo_session-<suffix>` with Secure, HttpOnly,
   SameSite=Lax, Path=/, no Domain, and a random 256-bit value. The database stores
   only a hash. Preserve each `Set-Cookie` separately, including the expiry for a
   previous cookie. See the [cookie compatibility decision](#decision-credential-specific-cookie-names).
4. Read `GET /api/v2/auth/me` to validate the current server-side account.
5. Before an authenticated unsafe request, read `GET /api/v2/auth/csrf`, check its
   account, session and scope against the displayed context, and send its `token` as
   `X-CSRF-Token` together with the same-origin browser request.
6. `POST /api/v2/auth/logout` revokes the current session and expires its cookie.

The browser schedules one 15-second deadline for the login POST and its
confirmation. After a successful POST, the sign-in form makes a fresh `/auth/me`
request before caching a user or opening a protected page. It requires the same
active account, session ID and scope as the POST and uses the confirmed account
data. A missing session, mismatched identity or failed check does not sign the
page in or repeat the POST. If the login POST returns `409 SESSION_COOKIE_CONFLICT`
or the confirmation returns `401` with `X-GalleryGo-Session-Cookie: conflict`,
the form closes and shows cookie recovery instructions without another password
submission. A stale completion cannot redirect a newer known login. A conflict
at confirmation does not undo the server-side login. The check can catch a cookie switch even without a tab
hint, but cannot prevent a later `Set-Cookie` response or detect a stale cookie
that already agrees with the POST. Timer throttling or page suspension can delay
the deadline.
A timeout, transport failure, unrecognized response, or successful response with
an invalid session identity may occur after the server committed the login. The
page reports the result as uncertain and offers **Check current session**; use it
before deciding whether to submit credentials again. That check waits for an
in-flight `/auth/me` revalidation instead of redirecting immediately from a
cached anonymous result. The browser also schedules a 15-second deadline for
session checks; if one times out, the page shows a connection error and offers
**Check again** rather than treating the timeout as a logout. Timer throttling or
page suspension can delay that deadline as well.

Aborting the browser request does not guarantee server cancellation or prevent a
late response from affecting a cookie. These browser deadlines do not change API
server deadlines or impose a timeout on other clients.

Built-in tabs make a best-effort `BroadcastChannel` hint after a successful or
uncertain sign-in and after logout or password-change requests finish. The hint
contains no account information, password, cookie, or token. A receiving tab hides
protected content, cancels reads, discards cached query results, and revalidates
`/auth/me` against the server; the hint itself never authenticates a
user. Pending login, logout, and password completions are fenced against hints.
A failed revalidation shows an error and can be retried. Hints are not durable or
guaranteed: unsupported, suspended, partitioned, or non-cooperating clients can
miss them. They do not prevent delayed cookie responses or solve browser-wide
session ordering.

On protected routes, a persisted `pagehide` removes the private view before the
browser can suspend the document. A persisted `pageshow` triggers a fresh session
check, even if no cross-tab hint arrived. A changed account, session or scope
keeps the old route closed. Select **Check current session** to load account
security separately. A failed check offers a retry; a confirmed signed-out state
returns to sign-in. Unsaved form entries in the removed view are not preserved.

Gallery and administration pages remember the account and session that opened
them. If a session refresh observes a different login, even for the same
account, the page closes instead of loading that login's data. This discards
unsaved input and open confirmations, but cannot undo an already submitted
request. Choose **Check current session**, verify the account and reopen the
page. Check for an existing result before repeating an action.
Permission changes within a continuously visible, unchanged login still refresh
scope-specific data. A switch is not detected until the browser observes it;
the normal 60-second session poll is not a guarantee of immediate detection.

On these pages the browser also saves a randomly salted digest of the account
and non-credential session IDs in the current history entry, not in the URL.
It adds no raw IDs, cookies, CSRF tokens or media to that entry. A reload checks
this marker against the login returned by `/auth/me` before opening the private
view. A mismatch, malformed marker or failure to check or save it leaves the
view closed. Use **Check current session** and reopen the page after verifying
the account. The account security page itself remains the explicit check route.

This marker can only block navigation; it never grants access. It can persist
with browser history and is not a trusted record of identity. A new entry, an
older page without a marker or a browser that discards history state has no
previous login to compare. Normal permission changes within the same login
still rely on fresh server authorization. This does not order cookie responses.

For ordinary tab switches, gallery, administration and account security views
hide when the document reports that it is hidden. They stay hidden while the
browser checks `/auth/me` on return, even if no other tab reported a change.
A matching login and scope can resume a draft or an uncertain rating without
resubmitting it. Gallery queries and the active session list wait for that
check before refreshing. Preview images and session rows are removed while
hidden. Open account, access and session revocation confirmations close; review
the target and open the confirmation again if needed.

A changed account, session or scope blocks the old view, including the old
account security form. Select **Check current session** to open account
security afresh. A failed session check removes the view and its unsaved
state; retry the check before continuing. Requests already sent may still
complete. Hiding a page does not erase its contents from browser memory.
These checks cannot cover missed browser events, later cookie changes or
screenshots of previously displayed content.

The login page captures its known `/auth/me` query and successful-update count when
submitting credentials, then observes query-cache changes until that attempt settles.
Before applying the result, and again after cancelling previous queries, it rejects
known identity changes, including a query that was replaced or changed and restored;
it also validates the returned session identity. The observer is released after the
attempt succeeds or fails, even if the login page unmounts. A mismatch marks the
session query stale, preserves a newer known identity, clears other cached queries if
the known session is unauthenticated, and shows a conflict instead of automatically
retrying. The login may already have succeeded and set a cookie; refresh the session
before choosing what to do. An inactive query may not immediately refetch. If
confirmation fails with no newer known identity, the login page discards its
inactive session query so an explicit check waits for a fresh response. The
confirmation is a point-in-time observation, not a guarantee about later cookies.

The CSRF token is bound to the session and its current authorization scope. It is
stable only until either changes and is never saved in localStorage. An old token
returns `403 CSRF_REJECTED` after a scope change even when the session remains valid;
refresh the account and obtain a fresh token before deciding whether to try again.
Login, `/auth/me`, and a successful password change return a `session_id` identifying
the authenticated session. The CSRF response returns that same non-credential
`session_id`, `user_id`, and `scope_id` with its token. Session IDs are distinct from
cookie tokens and cannot authenticate a request. General administrator account
responses do not include a current session ID. Duplicate session cookies are rejected.

Upgrading from the earlier session-only token format does not revoke existing login
sessions or require a database migration, but previously issued CSRF tokens stop
working immediately. Each client must obtain a new scope-bound token. The database
retains the existing hash of an internal session-derived verifier, not the cookie,
the verifier itself, or the scope-bound CSRF token.

These fields describe the same session snapshot as their accompanying response;
`/auth/me` and `/auth/csrf` do not acquire an additional transaction. Before the
security page signs out, changes a password, or revokes a session, it compares the
CSRF response's user, scope, and session identifiers with the account displayed
when the action began. Missing or changed identity stops the request and triggers
session revalidation. If a different session cookie replaces the one that supplied
the CSRF token after that comparison, normal server-side CSRF validation rejects
the mismatched token.

The album rating control applies the same comparison before each initial write or
retry, and discards its pending command when a known session changes. A mismatch
requires a fresh session and rating read; an earlier uncertain write may already
have succeeded. See [ratings](ratings.md#in-the-album-browser).

The comparison binds the displayed page to the token response. If a scope change
commits after that response but before HTTP authentication, the old token is rejected;
if it commits between authentication and the transaction's authorization snapshot,
the transaction check below rejects the request. The write and a concurrent scope
change are otherwise ordered by SQLite's writer lock. A client that obtains a fresh
token after an identity change without comparing the response to its page may still
act on stale context. Other API clients and future mutation screens may not use this
comparison. These checks do not prevent delayed cookie responses or authenticate an
account by themselves.

When reserving a login attempt, the server records whether the supplied cookie
identifies an unrevoked session, even if it belongs to another account or has
already expired. Successful replacement must revoke that exact session with the
same token. If another login, logout or password change consumes or rotates it
while password verification is pending, replacement fails with `409 VERSION_CONFLICT`
without issuing a cookie or committing another session. Check `/auth/me` before
choosing whether to retry. This does not serialize requests that arrive without a
recognized predecessor, including a request first observed after revocation, or
order responses that have already committed.

That revocation, the previous account's session-delete change and outbox entry,
the `login_session_replaced` audit, and the new session commit together. The audit
attributes the login to the new account and identifies the previous account without
recording either credential. Unknown, malformed or already revoked tokens create no
replacement event. A journal failure rolls back the new session and revocation; the
separately recorded login-attempt rate limit is not rolled back. This does not resolve
the delayed-cookie ordering limitations described above.

Every request rechecks active status, role, revocation, idle expiry, and absolute
expiry. Defaults are a rolling 24-hour idle limit and a 30-day absolute limit.
Administrators may shorten them with `auth.session_idle_timeout` and
`auth.session_absolute_timeout`; neither can exceed the default maximum.

For protected HTTP requests that recheck authorization inside a SQLite transaction,
the session ID, account ID, and scope captured by middleware must match that
transaction's current session. This includes mutations as well as GET and HEAD
reads. If a still-valid session's identity or scope differs, the request returns
`409 VERSION_CONFLICT`; a revoked session or disabled account instead returns 401.
Refresh the session and restart the operation. The transaction independently validates
the session, active account, expiry, role and resource authorization as appropriate.
An already established older committed read snapshot can finish after a later change.
A write transaction holds SQLite's writer lock while authorizing and applying its
mutation, so another scope writer must wait or fail; whichever commits first determines
the order. Media authorization is rechecked before content is served, but not
continuously during an already started stream; file-integrity or transport errors
can still abort it. `/auth/me` and
`/auth/csrf` return the middleware result without an additional transactional read.
The transaction fence begins at middleware authentication; the scope-bound CSRF
token separately covers a scope change after token issuance and before that point.
Neither resolves delayed cookie response ordering.

## Optional read identity expectations

A client displaying account-scoped data can send both `X-GalleryGo-Expected-User`
and `X-GalleryGo-Expected-Scope` on a protected GET or HEAD. Use the account `id`
and `scope_id` returned by `/auth/me`; do not send a session cookie, password, CSRF
value or other credential in these headers. Each value must contain 1..128 printable
non-space ASCII bytes. The server first authenticates the session, then rejects a
missing, duplicate or invalid half with 400 `INVALID_READ_CONTEXT`, or a different
account/scope with 409 `VERSION_CONFLICT`. It does not return the actual account in
that mismatch response. The ordinary transactional authorization and scope checks
still apply afterward.

When the middleware matches both values, it echoes them in response headers with the
same names. A client using this option must require a successful 2xx or expected 304
response and compare both echoed values before using its data. If a proxy strips both
request headers, the request is processed as an unbound read and
no echo is added; missing or mismatched response headers must therefore be treated as
a failed read. Use a trusted TLS proxy. Requests without either header keep their
existing behavior, including ordinary browser media requests. A protected unsafe
request carrying either header is rejected after the usual Origin/CSRF checks; these
read-only expectations do not bind mutations.

These IDs are not credentials or authorization grants, and do not identify a
particular same-account session. They do not solve delayed cookie response ordering,
protect against same-origin script compromise, or continuously reauthorize a stream.
Authentication can still update the session's last-activity timestamp before a
mismatched expected identity is rejected.

## Observed expiry

An authentication check that observes an idle or absolute deadline first aborts any
pending business transaction, then rechecks the token and current account in a
separate SQLite writer transaction. If still expired at the observed instant, it
atomically revokes the session and records a session-delete change, durable outbox
entry, and `session_expired` audit with the reason `idle` or `absolute`. It returns
401 only after that revocation commits. Existing invalid or revoked tokens also
return 401, without creating another expiry journal.

Concurrent activity can extend the idle deadline after an older read snapshot was
opened. If the fresh check sees that extension, it leaves the valid session alone
and returns 409 `VERSION_CONFLICT`; the interrupted request does not continue with
stale authorization. Refresh current state before deciding whether to repeat an
operation. Business writes from the aborted transaction are never committed just
to preserve an expiry marker.

The initial observation is not an instantaneous fence on concurrent requests.
Before the confirmation transaction commits, a backward wall-clock adjustment can
let another request pass session checks and commit a business transaction. For an
idle deadline, that request's activity can also make the confirming check return
`409 VERSION_CONFLICT` instead of revoking the session. Even when confirmation
later revokes the session and returns 401, it does not undo an intervening commit.
Use a reliably synchronized host clock and investigate significant clock changes.

Database failures return a private 500 error, and context cancellation/deadline
failures return 503, rather than reporting successful expiry persistence or allowing
the requested action. No response in this expiry path sets or clears the browser's
session cookie. A successfully committed revocation survives a later clock rollback
and database reopen; a failed write has no such guarantee. This does not infer real
elapsed time that was never observed, change the configured limits, or solve delayed
authentication-response ordering across browser accounts.

## Password changes and sessions

- `POST /api/v2/auth/password` accepts `{old_password,new_password}`. It rotates
  the current cookie, CSRF token, and account scope and revokes other sessions.
  It does not extend the original absolute expiry. If the successful response is
  lost, sign in with the new password to recover.
- `GET /api/v2/auth/sessions?limit=30` returns only this account's active sessions.
  Follow `next_cursor` for subsequent pages. Limits are 1..100; cursors are bound
  to the account and its current scope. The session and account are rechecked in
  the same SQLite snapshot as the list. A revoked or disabled session returns 401.
  If a still-valid session's captured identity or scope no longer matches that
  snapshot, the request returns 409; refresh the session and restart pagination.
  A read already using an earlier committed snapshot can complete while a later
  revocation commits; subsequent reads recheck it.
- `DELETE /api/v2/auth/sessions/{session_id}` revokes one owned session. Hidden or
  nonexistent sessions return 404; revoking the current session expires its cookie.

After a successful password response, the browser checks `/auth/me` before
showing confirmation or accepting the rotated identity. The account and session
must match the form, the scope must have changed, and the active account, session,
scope and account version must agree between both responses. This read runs under
the same Web Lock when available, with a 15-second read deadline and the remaining
30-second action budget. If the receipt matches the action but the session cannot
be confirmed, the browser clears the old private cache and shows a warning without
opening another account. **Check current session** requests the current identity,
not another password change. The password may already have changed.

On confirmation the security page clears the password fields and retains the
confirmation through the expected scope rotation. A later account,
session or scope change clears that confirmation; a new password submission clears
it before sending another request.

Before applying a successful logout completion, the security page checks that the
known account and session still match the action; it checks again after cancelling
queries. If both checks match, the page clears the old private cache and opens a
sign-out check without showing account data. A `204` from `/auth/logout` includes
`X-GalleryGo-Logout-Receipt`, a non-credential digest specific to the new marker.
The app keeps it in memory for this check and sends it as the same request
header on `GET /auth/me` with the usual 15-second deadline. It never places the
receipt in a URL or browser storage. The receipt cannot authorize any request.

Only `401 UNAUTHENTICATED` with `X-GalleryGo-Session-Cookie: absent` and
`X-GalleryGo-Logout-Confirmed: true` for that receipt returns to the sign-in
form automatically. The server must observe the corresponding marker, known
marker history and no session credential. This does not prevent later cookie
changes or marker loss. Proxies must preserve these headers and cookies.
A `conflict` observation shows cookie recovery instructions. A rejected single credential,
a missing receipt or observation, or a failed check leaves sign-out unconfirmed.
**Check again** repeats the read, never the logout. A reload discards the receipt;
a read cannot reconstruct it. If confirmation remains unavailable on a shared
device, close all tabs for the site and clear all its cookies together. Review
other active sessions from a trusted device. If an active session remains, the
page warns without displaying the account. **Check current session** opens the
security page with a fresh read. Cross-tab hints restart the pending check.

Password completions also require the response's account and session to
match, the known scope to be the original or expected new scope, and the known
account version not to be newer. On a mismatch, the page revalidates the current
session read instead of overwriting its cache. If the cached session is already
unauthenticated or revalidation confirms it, the page removes other cached queries.
These are guards against overwriting a **known** newer identity, not a browser-wide
ordering guarantee: a delayed `Set-Cookie` response can still change the actual
cookie before revalidation, and an inactive session query may not immediately refetch.

The security page sends [read identity expectations](#optional-read-identity-expectations)
for each session-list page and requires both matching response echoes. It hides
previous rows and the confirmation dialog during a refresh or revocation, then
re-reads the list after the result without automatically retrying the mutation.
Its cache and forms also reset when a known session ID changes. Reads remain bound
only to account and scope, not to a server-validated expected session. The separate
client-side CSRF identity comparison described above connects the displayed page to
the session-and-scope-bound token. It cannot fix delayed cookie responses, and
other clients must perform their own comparison. The transaction fence and the
same-browser ordering limitations above still apply.

All JSON request bodies are bounded to 16 KiB and reject unknown fields, duplicate
keys, incorrect field casing, explicit null fields, trailing JSON, and excessive
nesting. API responses are private and no-store. No CORS origins are enabled.

## Abuse controls and audit

Failed attempts are limited in persistent 15-minute windows by username (10) and
direct peer IP (50). Four expensive password operations may run concurrently per
process. Successful authentication releases its attempt reservation. Rate-limited
requests return 429 and Retry-After. Unknown and inactive accounts use the same
credential error as a wrong password; unknown accounts still perform bcrypt work.

Forwarded IP headers are not trusted. Behind a reverse proxy, the peer-IP budget
is shared by its clients; per-username limits still apply. Configure trusted-proxy
support only when its explicit boundary is implemented, not by spoofable headers.

Bootstrap, login, logout/session revocation, confirmed expiry, and password changes
have transactional audit records. Business changes and durable outbox records share
the same SQLite transaction. Passwords, raw cookies, and CSRF values are not audit payloads.

Active administrators can create, inspect, update, disable, delete, and reset
accounts, inspect and revoke another account's sessions, and read the audit API.
See [administration.md](administration.md) for version preconditions, idempotent
POSTs, last-active-administrator protection, and immediate online session revocation.
Group/resource ACLs and authorized metadata reads are documented in
[access.md](access.md). Grant changes rotate scope without signing out valid
sessions; account-policy and password changes revoke sessions as described above.
Dedicated administrative screens remain under development. Protected media
GET/HEAD/Range and original-download policy are described in [media.md](media.md).
