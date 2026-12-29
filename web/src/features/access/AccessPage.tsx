import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import * as AlertDialog from '@radix-ui/react-alert-dialog';
import { FormattedMessage, useIntl } from 'react-intl';
import { Link, useOutletContext } from 'react-router';
import { Field } from '../../components/ui/field';
import { validReadActor } from '../../lib/api/read-identity';
import { APIError, validSessionActor } from '../auth/api';
import type { AuthenticatedUser } from '../auth/api';
import { useAdminConfirmation, useSessionMasked } from '../auth/session-mask';
import { sessionHintRevision } from '../auth/session-signal';
import { listGroups } from '../groups/api';
import { LibraryNavigation, usePageFocus, useRevalidateReadIdentity } from '../library/common';
import { listAdminLibraries, validLibraryName } from '../sources/library-admin-api';
import { listUsers } from '../users/api';
import {
  addGroup,
  createGroup,
  getLibraryGrant,
  getMembership,
  removeLibraryGroup,
  removeUserGroup,
} from './access-api';

type Status =
  | 'ready'
  | 'sending'
  | 'success'
  | 'uncertain'
  | 'changed'
  | 'conflict'
  | 'invalid'
  | 'taken'
  | 'unavailable';
type Removal = {
  kind: 'user';
  groupID: string;
  groupName: string;
  groupVersion: number;
  userID: string;
  username: string;
  userVersion: number;
  snapshot: Awaited<ReturnType<typeof getMembership>>;
  hint: number;
};
type LibraryRemoval = {
  kind: 'library';
  groupID: string;
  groupName: string;
  groupVersion: number;
  libraryID: string;
  libraryName: string;
  libraryVersion: number;
  snapshot: Awaited<ReturnType<typeof getLibraryGrant>>;
  hint: number;
};
const deadline = 15_000;

function AccessFlow({ actor }: { actor: AuthenticatedUser }) {
  const intl = useIntl();
  const client = useQueryClient();
  const main = usePageFocus(null, 'access-setup');
  const [groupCursor, setGroupCursor] = useState<string | null>(null);
  const [userCursor, setUserCursor] = useState<string | null>(null);
  const [libraryCursor, setLibraryCursor] = useState<string | null>(null);
  const [groupID, setGroupID] = useState('');
  const [userID, setUserID] = useState('');
  const [libraryID, setLibraryID] = useState('');
  const [name, setName] = useState('');
  const [status, setStatus] = useState<Status>('ready');
  const [removal, setRemoval] = useAdminConfirmation<Removal>();
  const [libraryRemoval, setLibraryRemoval] = useAdminConfirmation<LibraryRemoval>();
  const removalTrigger = useRef<HTMLButtonElement>(null);
  const libraryRemovalTrigger = useRef<HTMLButtonElement>(null);
  const active = useRef(true);
  const sending = useRef(false);
  const controller = useRef<AbortController | null>(null);
  const masked = useSessionMasked();
  const canRead =
    actor.role === 'admin' && actor.active && validReadActor(actor) && validSessionActor(actor);
  const groupKey = [actor.id, actor.scope_id, 'access-groups', groupCursor] as const;
  const userKey = [actor.id, actor.scope_id, 'access-users', userCursor] as const;
  const libraryKey = [actor.id, actor.scope_id, 'access-libraries', libraryCursor] as const;
  const userSetKey = [actor.id, actor.scope_id, 'access-membership', userID] as const;
  const librarySetKey = [actor.id, actor.scope_id, 'access-library-policy', libraryID] as const;
  const options = { staleTime: 0, gcTime: 0, retry: false, networkMode: 'always' as const };
  const groups = useQuery({
    queryKey: groupKey,
    queryFn: ({ signal }) => listGroups(actor, groupCursor, signal),
    enabled: !masked && canRead,
    ...options,
  });
  const users = useQuery({
    queryKey: userKey,
    queryFn: ({ signal }) => listUsers(actor, userCursor, signal),
    enabled: !masked && canRead,
    ...options,
  });
  const libraries = useQuery({
    queryKey: libraryKey,
    queryFn: ({ signal }) => listAdminLibraries(actor, libraryCursor, signal),
    enabled: !masked && canRead,
    ...options,
  });
  const membership = useQuery({
    queryKey: userSetKey,
    queryFn: ({ signal }) => getMembership(actor, userID, signal),
    enabled: !masked && canRead && !!userID,
    ...options,
  });
  const policy = useQuery({
    queryKey: librarySetKey,
    queryFn: ({ signal }) => getLibraryGrant(actor, libraryID, signal),
    enabled: !masked && canRead && !!libraryID,
    ...options,
  });
  useRevalidateReadIdentity(groups.error);
  useRevalidateReadIdentity(users.error);
  useRevalidateReadIdentity(libraries.error);
  useRevalidateReadIdentity(membership.error);
  useRevalidateReadIdentity(policy.error);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
      controller.current?.abort();
    };
  }, []);

  const selectedGroup = groups.data?.items.find((group) => group.id === groupID);
  const selectedUser = users.data?.items.find(
    (user) => user.id === userID && user.role === 'user' && user.active,
  );
  const selectedLibrary = libraries.data?.items.find(
    (library) => library.id === libraryID && library.active,
  );
  const busy = status !== 'ready';
  const listPending = [groups, users, libraries].some(
    (query) => query.isPending || query.isFetching,
  );
  const listFailed = [groups, users, libraries].some((query) => query.isError);
  const userReady =
    !!selectedUser &&
    !!selectedGroup &&
    !membership.isFetching &&
    !membership.isError &&
    membership.data?.version === selectedUser.version &&
    !membership.data.groups.includes(groupID) &&
    membership.data.groups.length < 100;
  const userRemoveReady =
    !!selectedUser &&
    !!selectedGroup &&
    !membership.isFetching &&
    !membership.isError &&
    membership.data?.version === selectedUser.version &&
    membership.data.groups.includes(groupID);
  const libraryReady =
    !!selectedLibrary &&
    !!selectedGroup &&
    !policy.isFetching &&
    !policy.isError &&
    policy.data?.version === selectedLibrary.version &&
    !policy.data.groups.includes(groupID) &&
    policy.data.groups.length < 100;
  const libraryRemoveReady =
    !!selectedLibrary &&
    !!selectedGroup &&
    !policy.isFetching &&
    !policy.isError &&
    policy.data?.version === selectedLibrary.version &&
    policy.data.groups.includes(groupID);

  async function run(
    kind: 'create' | 'user' | 'library' | 'remove-user' | 'remove-library',
    confirmation?: Removal | LibraryRemoval,
  ) {
    if (!canRead || sending.current || status !== 'ready') return;
    if (listPending || listFailed) {
      if (kind === 'remove-user' || kind === 'remove-library') setStatus('changed');
      return;
    }
    const normalized = name.trim();
    if (kind === 'create' && !validLibraryName(normalized)) {
      setStatus('invalid');
      return;
    }
    if ((kind === 'user' && !userReady) || (kind === 'library' && !libraryReady)) return;
    if (
      kind === 'remove-user' &&
      (confirmation?.kind !== 'user' ||
        !userRemoveReady ||
        selectedUser?.id !== confirmation.userID ||
        selectedUser.username !== confirmation.username ||
        selectedUser.version !== confirmation.userVersion ||
        selectedGroup?.id !== confirmation.groupID ||
        selectedGroup.name !== confirmation.groupName ||
        selectedGroup.version !== confirmation.groupVersion ||
        membership.data !== confirmation.snapshot ||
        sessionHintRevision() !== confirmation.hint)
    ) {
      setStatus('changed');
      void client.invalidateQueries({ queryKey: ['auth', 'me'], exact: true });
      return;
    }
    if (
      kind === 'remove-library' &&
      (confirmation?.kind !== 'library' ||
        !libraryRemoveReady ||
        selectedLibrary?.id !== confirmation.libraryID ||
        selectedLibrary.name !== confirmation.libraryName ||
        selectedLibrary.version !== confirmation.libraryVersion ||
        selectedGroup?.id !== confirmation.groupID ||
        selectedGroup.name !== confirmation.groupName ||
        selectedGroup.version !== confirmation.groupVersion ||
        policy.data !== confirmation.snapshot ||
        sessionHintRevision() !== confirmation.hint)
    ) {
      setStatus('changed');
      void client.invalidateQueries({ queryKey: ['auth', 'me'], exact: true });
      return;
    }
    let key = '';
    if (kind === 'create') {
      try {
        key = crypto.randomUUID();
      } catch {
        setStatus('unavailable');
        return;
      }
    }
    const hint = sessionHintRevision();
    const userSnapshot = membership.data;
    const librarySnapshot = policy.data;
    const isCurrent = () => {
      const user = client.getQueryData<AuthenticatedUser | null>(['auth', 'me']);
      if (
        !active.current ||
        sessionHintRevision() !== hint ||
        user?.id !== actor.id ||
        user.scope_id !== actor.scope_id ||
        user.session_id !== actor.session_id ||
        user.role !== 'admin' ||
        !user.active
      )
        return false;
      if (kind === 'create') return true;
      const currentGroup = client
        .getQueryData<typeof groups.data>(groupKey)
        ?.items.find((item) => item.id === groupID && item.version === selectedGroup?.version);
      if (!currentGroup) return false;
      if (kind === 'user' || kind === 'remove-user')
        return (
          client
            .getQueryData<typeof users.data>(userKey)
            ?.items.some(
              (item) =>
                item.id === userID &&
                item.role === 'user' &&
                item.active &&
                item.version === selectedUser?.version,
            ) === true && client.getQueryData(userSetKey) === userSnapshot
        );
      return (
        client
          .getQueryData<typeof libraries.data>(libraryKey)
          ?.items.some(
            (item) =>
              item.id === libraryID && item.active && item.version === selectedLibrary?.version,
          ) === true && client.getQueryData(librarySetKey) === librarySnapshot
      );
    };
    sending.current = true;
    setStatus('sending');
    const request = new AbortController();
    controller.current = request;
    let timer = 0;
    let cancel = () => {};
    const interrupted = new Promise<never>((_resolve, reject) => {
      cancel = () => reject(new APIError('ACCESS_UNCERTAIN'));
      request.signal.addEventListener('abort', cancel, { once: true });
      timer = window.setTimeout(() => request.abort(), deadline);
    });
    try {
      const operation =
        kind === 'create'
          ? createGroup(actor, normalized, key, request.signal, isCurrent)
          : kind === 'user'
            ? addGroup(actor, 'user', userSnapshot!, groupID, request.signal, isCurrent)
            : kind === 'remove-user'
              ? removeUserGroup(actor, userSnapshot!, groupID, request.signal, isCurrent)
              : kind === 'remove-library'
                ? removeLibraryGroup(actor, librarySnapshot!, groupID, request.signal, isCurrent)
                : addGroup(actor, 'library', librarySnapshot!, groupID, request.signal, isCurrent);
      await Promise.race([operation, interrupted]);
      if (!isCurrent()) {
        if (active.current) setStatus('changed');
        return;
      }
      setStatus('success');
      // A policy change can also rotate this administrator's scope.
      if (kind !== 'create')
        void client.invalidateQueries({ queryKey: ['auth', 'me'], exact: true });
    } catch (error) {
      if (!active.current) return;
      if (
        !isCurrent() ||
        (error instanceof APIError &&
          ['WRITE_CONTEXT_MISMATCH', 'UNAUTHENTICATED', 'ADMIN_REQUIRED', 'CSRF_REJECTED'].includes(
            error.code,
          ))
      ) {
        setStatus('changed');
        void client.invalidateQueries({ queryKey: ['auth', 'me'], exact: true });
      } else if (error instanceof APIError && error.code === 'VERSION_CONFLICT')
        setStatus('conflict');
      else if (error instanceof APIError && error.code === 'GROUP_NAME_TAKEN') setStatus('taken');
      else if (error instanceof APIError && error.code === 'VALIDATION_FAILED')
        setStatus('invalid');
      else setStatus('uncertain');
    } finally {
      window.clearTimeout(timer);
      request.signal.removeEventListener('abort', cancel);
      if (controller.current === request) controller.current = null;
      sending.current = false;
    }
  }

  const pageButtons = (
    cursor: string | null,
    next: string | null | undefined,
    setCursor: (value: string | null) => void,
    clear: () => void,
  ) => (
    <div className="gallery-pagination">
      {cursor && (
        <button
          type="button"
          className="button button-secondary"
          disabled={busy}
          onClick={() => {
            clear();
            setCursor(null);
          }}
        >
          <FormattedMessage id="library.first" />
        </button>
      )}
      {next && (
        <button
          type="button"
          className="button button-secondary"
          disabled={busy}
          onClick={() => {
            clear();
            setCursor(next);
          }}
        >
          <FormattedMessage id="library.next" />
        </button>
      )}
    </div>
  );
  const reload = () => window.location.reload();
  return (
    <main className="gallery-main" ref={main} tabIndex={-1} aria-labelledby="access-title">
      <LibraryNavigation />
      <Link className="gallery-back" to="/admin/groups">
        <FormattedMessage id="groups.back" />
      </Link>
      <div className="gallery-heading">
        <div>
          <h1 id="access-title">
            <FormattedMessage id="access.title" />
          </h1>
          <p>
            <FormattedMessage id="access.description" />
          </p>
        </div>
      </div>
      {!canRead ? (
        <p role="alert">
          <FormattedMessage id="groups.denied" />
        </p>
      ) : listPending ? (
        <p role="status">
          <FormattedMessage id="access.loading" />
        </p>
      ) : listFailed ? (
        <div role="alert">
          <p>
            <FormattedMessage id="access.readError" />
          </p>
          <button className="button button-secondary" onClick={reload}>
            <FormattedMessage id="access.reload" />
          </button>
        </div>
      ) : (
        <>
          <p className="gallery-note">
            <FormattedMessage id="access.warning" />
          </p>
          {status === 'sending' && (
            <p role="status">
              <FormattedMessage id="access.sending" />
            </p>
          )}
          {status !== 'ready' && status !== 'sending' && (
            <div role={status === 'success' ? 'status' : 'alert'}>
              <p>
                <FormattedMessage id={`access.${status}`} />
              </p>
              <button className="button button-secondary" onClick={reload}>
                <FormattedMessage id="access.reload" />
              </button>
            </div>
          )}
          <section className="job-section" aria-labelledby="access-new-group">
            <h2 id="access-new-group">
              <FormattedMessage id="access.createTitle" />
            </h2>
            <p>
              <FormattedMessage id="access.createNote" />
            </p>
            <form
              noValidate
              onSubmit={(event) => {
                event.preventDefault();
                void run('create');
              }}
            >
              <Field
                id="access-group-name"
                maxLength={400}
                label={intl.formatMessage({ id: 'access.groupName' })}
                value={name}
                disabled={busy}
                onChange={(event) => setName(event.target.value)}
              />
              <button type="submit" className="button" disabled={busy}>
                <FormattedMessage id="access.create" />
              </button>
            </form>
          </section>
          <section className="job-section" aria-labelledby="access-select-group">
            <h2 id="access-select-group">
              <FormattedMessage id="access.selectGroup" />
            </h2>
            <label className="gallery-sort" htmlFor="access-group">
              <FormattedMessage id="access.group" />
              <select
                id="access-group"
                value={groupID}
                disabled={busy}
                onChange={(event) => setGroupID(event.target.value)}
              >
                <option value="">—</option>
                {groups.data?.items.map((group) => (
                  <option key={group.id} value={group.id}>
                    {group.name} ({group.id})
                  </option>
                ))}
              </select>
            </label>
            {selectedGroup && (
              <p className="access-identifiers">
                <FormattedMessage id="access.selected" />: {selectedGroup.name} (
                <code>{selectedGroup.id}</code>)
              </p>
            )}
            {groups.data?.items.length === 0 && (
              <p>
                <FormattedMessage id="access.noGroups" />
              </p>
            )}
            {pageButtons(groupCursor, groups.data?.next_cursor, setGroupCursor, () =>
              setGroupID(''),
            )}
          </section>
          <section className="job-section" aria-labelledby="access-add-user">
            <h2 id="access-add-user">
              <FormattedMessage id="access.addUserTitle" />
            </h2>
            <p>
              <FormattedMessage id="access.userWarning" />
            </p>
            <label className="gallery-sort" htmlFor="access-user">
              <FormattedMessage id="access.user" />
              <select
                id="access-user"
                value={userID}
                disabled={busy}
                onChange={(event) => setUserID(event.target.value)}
              >
                <option value="">—</option>
                {users.data?.items
                  .filter((user) => user.role === 'user' && user.active)
                  .map((user) => (
                    <option key={user.id} value={user.id}>
                      {user.username} ({user.id})
                    </option>
                  ))}
              </select>
            </label>
            {selectedUser && (
              <p className="access-identifiers">
                <FormattedMessage id="access.selected" />: {selectedUser.username} (
                <code>{selectedUser.id}</code>)
              </p>
            )}
            {pageButtons(userCursor, users.data?.next_cursor, setUserCursor, () => setUserID(''))}
            {userID &&
              (membership.isFetching ? (
                <p role="status">
                  <FormattedMessage id="access.loading" />
                </p>
              ) : membership.isError ||
                !membership.data ||
                membership.data.version !== selectedUser?.version ? (
                <p role="alert">
                  <FormattedMessage id="access.setChanged" />
                </p>
              ) : (
                <p className="access-identifiers">
                  <FormattedMessage id="access.currentGroups" />:{' '}
                  {membership.data.groups.length
                    ? membership.data.groups.join(', ')
                    : intl.formatMessage({ id: 'access.none' })}
                </p>
              ))}
            {membership.data?.groups.includes(groupID) && groupID && (
              <p>
                <FormattedMessage id="access.already" />
              </p>
            )}
            {membership.data?.groups.length === 100 && (
              <p>
                <FormattedMessage id="access.full" />
              </p>
            )}
            <button
              className="button"
              disabled={busy || !userReady}
              onClick={() => void run('user')}
            >
              <FormattedMessage id="access.addUser" />
            </button>{' '}
            <AlertDialog.Root
              open={removal !== null}
              onOpenChange={(open) => {
                if (!open) setRemoval(null);
              }}
            >
              <AlertDialog.Trigger asChild>
                <button
                  className="button button-secondary"
                  ref={removalTrigger}
                  disabled={busy || !userRemoveReady}
                  onClick={() => {
                    if (selectedGroup && selectedUser && membership.data && userRemoveReady)
                      setRemoval({
                        kind: 'user',
                        groupID: selectedGroup.id,
                        groupName: selectedGroup.name,
                        groupVersion: selectedGroup.version,
                        userID: selectedUser.id,
                        username: selectedUser.username,
                        userVersion: selectedUser.version,
                        snapshot: membership.data,
                        hint: sessionHintRevision(),
                      });
                  }}
                >
                  <FormattedMessage id="access.removeUser" />
                </button>
              </AlertDialog.Trigger>
              <AlertDialog.Portal>
                <AlertDialog.Overlay className="dialog-overlay" />
                <AlertDialog.Content
                  className="dialog-content"
                  onCloseAutoFocus={(event) => {
                    event.preventDefault();
                    if (removalTrigger.current?.isConnected && !removalTrigger.current.disabled)
                      removalTrigger.current.focus();
                    else main.current?.focus();
                  }}
                >
                  <AlertDialog.Title>
                    <FormattedMessage id="access.removeTitle" />
                  </AlertDialog.Title>
                  <AlertDialog.Description className="access-identifiers">
                    <FormattedMessage
                      id="access.removeDescription"
                      values={{
                        username: removal?.username ?? '',
                        userID: removal?.userID ?? '',
                        group: removal?.groupName ?? '',
                        groupID: removal?.groupID ?? '',
                      }}
                    />
                  </AlertDialog.Description>
                  <div className="dialog-actions">
                    <AlertDialog.Cancel asChild>
                      <button className="button button-secondary">
                        <FormattedMessage id="auth.cancel" />
                      </button>
                    </AlertDialog.Cancel>
                    <button
                      className="button"
                      onClick={() => {
                        const selected = removal;
                        setRemoval(null);
                        if (selected) void run('remove-user', selected);
                      }}
                    >
                      <FormattedMessage id="access.removeConfirm" />
                    </button>
                  </div>
                </AlertDialog.Content>
              </AlertDialog.Portal>
            </AlertDialog.Root>
          </section>
          <section className="job-section" aria-labelledby="access-grant-library">
            <h2 id="access-grant-library">
              <FormattedMessage id="access.grantTitle" />
            </h2>
            <p>
              <FormattedMessage id="access.grantWarning" />
            </p>
            <label className="gallery-sort" htmlFor="access-library">
              <FormattedMessage id="access.library" />
              <select
                id="access-library"
                value={libraryID}
                disabled={busy}
                onChange={(event) => setLibraryID(event.target.value)}
              >
                <option value="">—</option>
                {libraries.data?.items
                  .filter((library) => library.active)
                  .map((library) => (
                    <option key={library.id} value={library.id}>
                      {library.name} ({library.id})
                    </option>
                  ))}
              </select>
            </label>
            {selectedLibrary && (
              <p className="access-identifiers">
                <FormattedMessage id="access.selected" />: {selectedLibrary.name} (
                <code>{selectedLibrary.id}</code>)
              </p>
            )}
            {pageButtons(libraryCursor, libraries.data?.next_cursor, setLibraryCursor, () =>
              setLibraryID(''),
            )}
            {libraryID &&
              (policy.isFetching ? (
                <p role="status">
                  <FormattedMessage id="access.loading" />
                </p>
              ) : policy.isError ||
                !policy.data ||
                policy.data.version !== selectedLibrary?.version ? (
                <p role="alert">
                  <FormattedMessage id="access.setChanged" />
                </p>
              ) : (
                <p className="access-identifiers">
                  <FormattedMessage id="access.currentGroups" />:{' '}
                  {policy.data.groups.length
                    ? policy.data.groups.join(', ')
                    : intl.formatMessage({ id: 'access.none' })}
                </p>
              ))}
            {policy.data?.groups.includes(groupID) && groupID && (
              <p>
                <FormattedMessage id="access.already" />
              </p>
            )}
            {policy.data?.groups.length === 100 && (
              <p>
                <FormattedMessage id="access.full" />
              </p>
            )}
            <button
              className="button"
              disabled={busy || !libraryReady}
              onClick={() => void run('library')}
            >
              <FormattedMessage id="access.grant" />
            </button>{' '}
            <AlertDialog.Root
              open={libraryRemoval !== null}
              onOpenChange={(open) => {
                if (!open) setLibraryRemoval(null);
              }}
            >
              <AlertDialog.Trigger asChild>
                <button
                  className="button button-secondary"
                  ref={libraryRemovalTrigger}
                  disabled={busy || !libraryRemoveReady}
                  onClick={() => {
                    if (selectedGroup && selectedLibrary && policy.data && libraryRemoveReady)
                      setLibraryRemoval({
                        kind: 'library',
                        groupID: selectedGroup.id,
                        groupName: selectedGroup.name,
                        groupVersion: selectedGroup.version,
                        libraryID: selectedLibrary.id,
                        libraryName: selectedLibrary.name,
                        libraryVersion: selectedLibrary.version,
                        snapshot: policy.data,
                        hint: sessionHintRevision(),
                      });
                  }}
                >
                  <FormattedMessage id="access.removeLibrary" />
                </button>
              </AlertDialog.Trigger>
              <AlertDialog.Portal>
                <AlertDialog.Overlay className="dialog-overlay" />
                <AlertDialog.Content
                  className="dialog-content"
                  onCloseAutoFocus={(event) => {
                    event.preventDefault();
                    if (
                      libraryRemovalTrigger.current?.isConnected &&
                      !libraryRemovalTrigger.current.disabled
                    )
                      libraryRemovalTrigger.current.focus();
                    else main.current?.focus();
                  }}
                >
                  <AlertDialog.Title>
                    <FormattedMessage id="access.removeLibraryTitle" />
                  </AlertDialog.Title>
                  <AlertDialog.Description className="access-identifiers">
                    <FormattedMessage
                      id="access.removeLibraryDescription"
                      values={{
                        library: libraryRemoval?.libraryName ?? '',
                        libraryID: libraryRemoval?.libraryID ?? '',
                        group: libraryRemoval?.groupName ?? '',
                        groupID: libraryRemoval?.groupID ?? '',
                      }}
                    />
                  </AlertDialog.Description>
                  <div className="dialog-actions">
                    <AlertDialog.Cancel asChild>
                      <button className="button button-secondary">
                        <FormattedMessage id="auth.cancel" />
                      </button>
                    </AlertDialog.Cancel>
                    <button
                      className="button"
                      onClick={() => {
                        const selected = libraryRemoval;
                        setLibraryRemoval(null);
                        if (selected) void run('remove-library', selected);
                      }}
                    >
                      <FormattedMessage id="access.removeLibraryConfirm" />
                    </button>
                  </div>
                </AlertDialog.Content>
              </AlertDialog.Portal>
            </AlertDialog.Root>
          </section>
        </>
      )}
    </main>
  );
}

export function AccessPage() {
  const actor = useOutletContext<AuthenticatedUser>();
  return (
    <AccessFlow key={JSON.stringify([actor.id, actor.scope_id, actor.session_id])} actor={actor} />
  );
}
