# Offline database backup and restore

GalleryGo 1.0 requires a recoverable database, not merely a rescan. The database
contains accounts, password hashes, group grants, ratings, favorites, source
configuration, job state, audit history, and other private metadata. A rescan cannot
recreate those changes. This development build is not yet production-ready; the
[main security limitations](../readme.md#security-and-current-limits) still apply.

This procedure is for a **stopped** Linux installation with a local SQLite metadata
filesystem. It is not an online backup, a database repair tool, or a tested
power-loss recovery procedure. Use a separate backup of the originals and of
any TLS keys or other required secrets; this procedure does not copy media. Store
and transfer all backups privately, encrypt them as appropriate, control access,
and periodically verify an isolated restore. Never place backups, databases, keys,
or configs under a source root, `web_root`, a public static mount, or in Git.

## Before backing up

1. Record the exact application build/image identity, the configured absolute
   `database` path and its **entire parent directory**, the configuration file,
   and any separately managed TLS/proxy configuration. Ensure the metadata directory
   is private, dedicated to GalleryGo, and does not contain unrelated files or
   symlinks to locations you do not intend to back up. If the config uses relative
   paths, remember that they resolve relative to the config file.
2. Block external traffic, disable automatic service/container restarts, and stop
   **all** GalleryGo servers, standalone workers, CLI jobs, and other database
   clients. Confirm that they have actually exited before copying. A process that
   can reopen the database during the copy invalidates this procedure.
3. Select an existing private backup parent on appropriate storage, separate from
   all source trees and the running metadata directory. Make sure it has sufficient
   space. Do not use a source root or an unrelated public or shared directory.

For a native development build, set these variables to your own absolute paths. The
metadata directory is the parent of the configured database file, not the media
source. These commands use GNU/Linux `cp` and create a new backup directory; stop
immediately if any command fails and do not use an incomplete copy as a backup.

```sh
LIVE_METADATA_DIR=/absolute/private/gallerygo-metadata
LIVE_CONFIG=/absolute/private/config.yaml
BACKUP_PARENT=/absolute/private/backups
umask 077
test -d "$LIVE_METADATA_DIR" &&
test -f "$LIVE_CONFIG" &&
test -d "$BACKUP_PARENT" &&
BACKUP_DIR=$(mktemp -d "$BACKUP_PARENT/gallerygo-backup-XXXXXXXX") &&
test -n "$BACKUP_DIR" &&
mkdir -m 700 -- "$BACKUP_DIR/metadata" &&
cp -a -- "$LIVE_METADATA_DIR/." "$BACKUP_DIR/metadata/" &&
cp -p -- "$LIVE_CONFIG" "$BACKUP_DIR/config.yaml" &&
printf 'Backup directory: %s\n' "$BACKUP_DIR"
```

Keep the entire copied metadata directory together. SQLite uses WAL mode: a
committed change can live in a `-wal` sidecar, so copying only the main `.db` file
is not a consistent backup. Do not open or modify the retained backup itself. Store
its build identity and separately backed-up secrets securely, then restart the
original installation only after the copy completes. A command succeeding does not
establish that the backup is durable or restorable; verify a separate working copy.

## Restore into an isolated working copy

1. Keep the original backup and current installation untouched. Block incoming
   traffic and stop all processes that might use the restored database. Choose an
   existing private local restore parent outside the backup, live installation,
   source roots, and web root. The restore must not share a database directory with
   the active installation. For a drill, use disposable files and a test-only source.
2. Copy the complete backup into a **new** private working directory:

   ```sh
   BACKUP_DIR=/absolute/private/backups/the-chosen-backup
   RESTORE_PARENT=/absolute/private/restores
   umask 077
   test -d "$BACKUP_DIR/metadata" &&
   test -f "$BACKUP_DIR/config.yaml" &&
   test -d "$RESTORE_PARENT" &&
   RESTORE_DIR=$(mktemp -d "$RESTORE_PARENT/gallerygo-restore-XXXXXXXX") &&
   test -n "$RESTORE_DIR" &&
   mkdir -m 700 -- "$RESTORE_DIR/metadata" &&
   cp -a -- "$BACKUP_DIR/metadata/." "$RESTORE_DIR/metadata/" &&
   cp -p -- "$BACKUP_DIR/config.yaml" "$RESTORE_DIR/config.yaml" &&
   printf 'Restored working directory: %s\n' "$RESTORE_DIR"
   ```

   Stop on any copy error. Check that the actual configured database file and any
   sidecars were copied into the new directory. Do not overwrite a live DB or mix
   files from different backups. Retain the original backup unchanged.

3. Edit **only the copied configuration**. Point `database` to the absolute path of
   the copied database in `$RESTORE_DIR/metadata`; set `cache_root` and `web_root`
   to suitable separate paths outside metadata and all source roots. Use trusted
   web assets from the matching build. Paths, mount markers, source labels, HTTPS
   origin and TLS settings must be appropriate to the isolated environment. Do not
   connect a drill to real media. Temporarily set `worker.embedded: false`,
   `worker.required: false`, and `scheduler.enabled: false`; do not start a
   standalone worker. Keep all general traffic blocked. Pending or running jobs in
   the snapshot are historical and must not run before review.
4. Use the application executable matching the backup's migration history, not an
   arbitrary older or newer binary. First verify that the `database` path actually
   names the copied file. Then run:

   ```sh
   gallerygo doctor --config "$RESTORE_DIR/config.yaml" &&
   gallerygo secure-restored-db --config "$RESTORE_DIR/config.yaml" --confirm-offline &&
   gallerygo doctor --config "$RESTORE_DIR/config.yaml"
   ```

   `doctor` checks migration history and SQLite `quick_check`, not all application
   semantics. `secure-restored-db` requires the explicit confirmation and an existing
   database with matching migrations. In one transaction it revokes all unrevoked
   sessions, rotates every account's authorization scope, increments account
   versions, records scope/user changes and an audit event, and prints JSON counts
   of accounts and previously unrevoked sessions. Expired but unrevoked sessions are
   included. It does not change passwords, memberships, grants, media or source
   originals. The operation has a 30-second cooperative deadline; cancellation or
   failure before commit rolls back its transaction. Filesystem stalls are not
   guaranteed to be interruptible. A failure after commit, such as lost output, may
   leave the result uncertain: inspect the isolated database before deciding whether
   to run it again. Running it again rotates scopes and signs out any new sessions.

   **The confirmation is an operator assertion, not a lock against restarts or new
   logins.** Never run it on a live database or on the only backup copy. A copied
   database path that resolves to the live database is not isolated. Stop and verify
   processes and paths yourself. `doctor` can create an empty DB for a mistyped
   missing path, so verify the target before running it; a fresh empty DB is not a
   valid restore.

5. While access remains restricted to the operator, reconcile the restored state
   against trusted records made **after** the backup. An old snapshot can restore
   deleted/disabled accounts, older passwords, revoked grants, previously visible
   data and old queued jobs. The command cannot know or automatically fix those
   changes. Restore or reset credentials and reapply account disables, memberships,
   library/album restrictions and other policy changes as appropriate **before**
   allowing users back in. Verify an administrator can sign in, authorized users
   retain only intended access and ungranted/disabled users are denied. Inspect
   pending jobs, source registrations, mount markers, user data and logs before
   enabling workers or schedules. Do not rescan as a substitute for this review.
6. Only after verification, arrange an intentional cutover under your deployment's
   change-control procedure; preserve the previous installation and backup until
   recovery is accepted. Apply any later migration only after taking another
   consistent backup and following the normal upgrade process.

The repository's bounded `TestCompiledOfflineBackupRestore` exercises stopped
copies, committed WAL frames left by a stopped fixture writer, the real compiled
CLI, historical sessions, a library grant, a private rating and an ungranted
account with a small local fixture. It demonstrates that a post-backup account
disable is **not** recovered automatically.

## Container recovery drill

Run `python3 -I tests/integration/docker_ingest.py gallerygo:local --recovery`
from the repository root with the built image and a local Docker daemon. This
is a verification fixture, **not** a backup command for an existing installation.
It accepts no volume names or production paths. The fixture uses a generated
admin password, a loopback HTTPS proxy and disposable, read-only originals.

1. Migrate a new local named volume with the image's CLI, bootstrap, scan and
   save a personal rating. Stop the server and start a fresh container on the
   same volume. A [sign-in form](authentication.md#decision-prepare-the-sign-in-form-before-submission)
   prepared before the restart must return `409 VERSION_CONFLICT` without
   setting a cookie. The existing session and rating should still work.
2. Stop the server again. With no worker or server running, use network-disabled
   helpers from the same image to copy the complete metadata directory twice:
   live to backup, then backup to a separate empty working volume. Each input
   mount is read-only. Compare hashes of the database and any sidecars. Preserve
   the test configuration and disable workers and scheduling on the working copy.
3. Run `doctor`, `secure-restored-db --confirm-offline`, then `doctor` against
   the working volume only. Start an isolated HTTP service without a worker.
   Verify that the old session and a form prepared before the backup cannot
   access the rating. Sign in using a new form and check the rotated scope,
   retained rating and source generation **without rescanning**. Check the live
   and backup database hashes again after stopping the restored service.

After a restart or restore, reload any open sign-in page before entering a
password. Do not retry an old submission or clear a working session just because
an old form was rejected. The drill checks HTTP responses, not browser behavior.

A clean stop may leave no WAL file. The native test above separately forces
committed WAL frames. The container drill uses the image's non-root UID and
local named metadata volumes, not a production Compose installation, remote
volume driver, or persistent media cache. It does not test power loss,
custom storage backends, every data type, cross-release upgrades or restoration of lost
originals and previews. Online backup is not implemented.
