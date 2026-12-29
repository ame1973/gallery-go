import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { FormattedMessage, useIntl } from 'react-intl';
import { Link, useOutletContext } from 'react-router';
import { Field } from '../../components/ui/field';
import { validReadActor } from '../../lib/api/read-identity';
import { APIError, validSessionActor } from '../auth/api';
import type { AuthenticatedUser } from '../auth/api';
import { useSessionMasked } from '../auth/session-mask';
import { sessionHintRevision } from '../auth/session-signal';
import { LibraryNavigation, usePageFocus, useRevalidateReadIdentity } from '../library/common';
import { listAdminLibraries } from './library-admin-api';
import { createSource, listSourceRoots } from './source-create-api';

type Status =
  'ready' | 'sending' | 'created' | 'uncertain' | 'changed' | 'root-in-use' | 'unavailable';
const deadline = 15_000;

function CreateSourceFlow({ actor }: { actor: AuthenticatedUser }) {
  const client = useQueryClient();
  const intl = useIntl();
  const main = usePageFocus(null, 'create-source');
  const [rootCursor, setRootCursor] = useState<string | null>(null);
  const [libraryCursor, setLibraryCursor] = useState<string | null>(null);
  const [root, setRoot] = useState('');
  const [libraryID, setLibraryID] = useState('');
  const [minimum, setMinimum] = useState('1');
  const [invalid, setInvalid] = useState(false);
  const [status, setStatus] = useState<Status>('ready');
  const [sourceID, setSourceID] = useState<string | null>(null);
  const active = useRef(true);
  const sending = useRef(false);
  const controller = useRef<AbortController | null>(null);
  const masked = useSessionMasked();
  const canRead = actor.role === 'admin' && actor.active && validReadActor(actor);
  const rootKey = [actor.id, actor.scope_id, 'source-create-roots', rootCursor] as const;
  const libraryKey = [actor.id, actor.scope_id, 'source-create-libraries', libraryCursor] as const;
  const roots = useQuery({
    queryKey: rootKey,
    queryFn: ({ signal }) => listSourceRoots(actor, rootCursor, signal),
    enabled: !masked && canRead,
    staleTime: 0,
    gcTime: 0,
    retry: false,
    networkMode: 'always',
    refetchOnReconnect: true,
  });
  const libraries = useQuery({
    queryKey: libraryKey,
    queryFn: ({ signal }) => listAdminLibraries(actor, libraryCursor, signal),
    enabled: !masked && canRead,
    staleTime: 0,
    gcTime: 0,
    retry: false,
    networkMode: 'always',
    refetchOnReconnect: true,
  });
  useRevalidateReadIdentity(roots.error);
  useRevalidateReadIdentity(libraries.error);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
      controller.current?.abort();
    };
  }, []);

  const pending =
    roots.isPending || roots.isFetching || libraries.isPending || libraries.isFetching;
  const failed = roots.isError || libraries.isError;
  const selectedLibrary = libraries.data?.items.find(
    (item) => item.id === libraryID && item.active,
  );
  const selectedRoot = roots.data?.items.find((item) => item.root_name === root);
  const permitted = canRead && validSessionActor(actor);
  const numericMinimum = /^\d{1,10}$/.test(minimum) ? Number(minimum) : NaN;
  const minimumValid =
    Number.isSafeInteger(numericMinimum) && numericMinimum >= 1 && numericMinimum <= 1_000_000_000;

  async function submit() {
    if (!permitted || pending || failed || sending.current || status !== 'ready') return;
    if (!selectedLibrary || !selectedRoot || !minimumValid) {
      setInvalid(true);
      return;
    }
    let key: string;
    try {
      key = crypto.randomUUID();
    } catch {
      setStatus('unavailable');
      return;
    }
    setInvalid(false);
    const hint = sessionHintRevision();
    const libraryVersion = selectedLibrary.version;
    const isCurrent = () => {
      const user = client.getQueryData<AuthenticatedUser | null>(['auth', 'me']);
      const latestLibraries = client.getQueryData<typeof libraries.data>(libraryKey);
      const latestRoots = client.getQueryData<typeof roots.data>(rootKey);
      return (
        active.current &&
        sessionHintRevision() === hint &&
        user?.id === actor.id &&
        user.scope_id === actor.scope_id &&
        user.session_id === actor.session_id &&
        user.active &&
        user.role === 'admin' &&
        Boolean(
          latestLibraries?.items.some(
            (item) => item.id === libraryID && item.active && item.version === libraryVersion,
          ),
        ) &&
        Boolean(latestRoots?.items.some((item) => item.root_name === root))
      );
    };
    sending.current = true;
    setStatus('sending');
    const request = new AbortController();
    controller.current = request;
    let timer = 0;
    let cancel = () => {};
    const interrupted = new Promise<never>((_resolve, reject) => {
      cancel = () => reject(new APIError('SOURCE_CREATE_UNCERTAIN'));
      request.signal.addEventListener('abort', cancel, { once: true });
      timer = window.setTimeout(() => request.abort(), deadline);
    });
    try {
      const result = await Promise.race([
        createSource(actor, libraryID, root, numericMinimum, key, request.signal, isCurrent),
        interrupted,
      ]);
      if (!isCurrent()) {
        if (active.current) setStatus('changed');
        return;
      }
      setSourceID(result.id);
      setStatus('created');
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
      } else if (error instanceof APIError && error.code === 'SOURCE_ROOT_IN_USE') {
        setStatus('root-in-use');
      } else if (error instanceof APIError && error.code === 'SOURCE_SELECTION_INVALID') {
        setStatus('changed');
      } else {
        setStatus('uncertain');
      }
    } finally {
      window.clearTimeout(timer);
      request.signal.removeEventListener('abort', cancel);
      if (controller.current === request) controller.current = null;
      sending.current = false;
    }
  }

  return (
    <main className="gallery-main" ref={main} tabIndex={-1} aria-labelledby="create-source-title">
      <LibraryNavigation />
      <Link className="gallery-back" to="/admin/sources">
        <FormattedMessage id="source.back" />
      </Link>
      <div className="gallery-heading">
        <div>
          <h1 id="create-source-title">
            <FormattedMessage id="source.registerTitle" />
          </h1>
          <p>
            <FormattedMessage id="source.registerDescription" />
          </p>
        </div>
      </div>
      {!canRead ? (
        <p role="alert">
          <FormattedMessage id="source.denied" />
        </p>
      ) : pending ? (
        <p role="status">
          <FormattedMessage id="source.registerLoading" />
        </p>
      ) : failed ? (
        <div role="alert">
          <p>
            <FormattedMessage id="source.registerReadError" />
          </p>
          <button
            className="button button-secondary"
            onClick={() => {
              setRoot('');
              setLibraryID('');
              if (rootCursor) setRootCursor(null);
              else void roots.refetch();
              if (libraryCursor) setLibraryCursor(null);
              else void libraries.refetch();
            }}
          >
            <FormattedMessage id="source.registerReload" />
          </button>
        </div>
      ) : status === 'created' && sourceID ? (
        <p role="status">
          <FormattedMessage id="source.registered" />{' '}
          <Link to={`/admin/sources/${encodeURIComponent(sourceID)}/details`}>
            <FormattedMessage id="source.registeredLink" />
          </Link>
        </p>
      ) : status === 'uncertain' ||
        status === 'changed' ||
        status === 'root-in-use' ||
        status === 'unavailable' ? (
        <p role="alert">
          <FormattedMessage
            id={
              status === 'changed'
                ? 'source.registerChanged'
                : status === 'root-in-use'
                  ? 'source.registerRootInUse'
                  : status === 'unavailable'
                    ? 'source.registerUnavailable'
                    : 'source.registerUncertain'
            }
          />{' '}
          <Link to="/admin/sources">
            <FormattedMessage id="source.back" />
          </Link>
        </p>
      ) : !permitted ? (
        <p role="alert">
          <FormattedMessage id="source.registerChanged" />
        </p>
      ) : (
        <form
          className="job-section"
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <p>
            <FormattedMessage id="source.registerSafety" />
          </p>
          <label className="gallery-sort" htmlFor="source-root">
            <FormattedMessage id="source.registerRoot" />
            <select
              id="source-root"
              aria-invalid={invalid && !selectedRoot}
              aria-describedby={
                invalid && !selectedRoot ? 'source-register-selection-error' : undefined
              }
              value={root}
              disabled={status === 'sending'}
              onChange={(event) => {
                setRoot(event.target.value);
                setInvalid(false);
              }}
            >
              <option value="">{intl.formatMessage({ id: 'source.registerChooseRoot' })}</option>
              {roots.data?.items.map((item) => (
                <option key={item.root_name} value={item.root_name}>
                  {item.root_name}
                </option>
              ))}
            </select>
          </label>
          {roots.data?.items.length === 0 && (
            <p>
              <FormattedMessage id="source.registerNoRoots" />
            </p>
          )}
          {(rootCursor || roots.data?.has_more) && (
            <nav
              className="gallery-pagination"
              aria-label={intl.formatMessage({ id: 'source.registerRootPages' })}
            >
              {rootCursor && (
                <button
                  type="button"
                  className="button button-secondary"
                  disabled={status === 'sending'}
                  onClick={() => {
                    setRoot('');
                    setRootCursor(null);
                  }}
                >
                  <FormattedMessage id="library.first" />
                </button>
              )}
              {roots.data?.next_cursor && (
                <button
                  type="button"
                  className="button button-secondary"
                  disabled={status === 'sending'}
                  onClick={() => {
                    setRoot('');
                    setRootCursor(roots.data!.next_cursor);
                  }}
                >
                  <FormattedMessage id="library.next" />
                </button>
              )}
            </nav>
          )}
          <label className="gallery-sort" htmlFor="source-library">
            <FormattedMessage id="source.registerLibrary" />
            <select
              id="source-library"
              aria-invalid={invalid && !selectedLibrary}
              aria-describedby={
                invalid && !selectedLibrary ? 'source-register-selection-error' : undefined
              }
              value={libraryID}
              disabled={status === 'sending'}
              onChange={(event) => {
                setLibraryID(event.target.value);
                setInvalid(false);
              }}
            >
              <option value="">{intl.formatMessage({ id: 'source.registerChooseLibrary' })}</option>
              {libraries.data?.items
                .filter((item) => item.active)
                .map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name} ({item.id})
                  </option>
                ))}
            </select>
          </label>
          {!libraries.data?.items.some((item) => item.active) && (
            <p>
              <FormattedMessage id="source.registerNoLibraries" />{' '}
              <Link to="/admin/libraries">
                <FormattedMessage id="source.libraryNavigation" />
              </Link>
            </p>
          )}
          {(libraryCursor || libraries.data?.has_more) && (
            <nav
              className="gallery-pagination"
              aria-label={intl.formatMessage({ id: 'source.registerLibraryPages' })}
            >
              {libraryCursor && (
                <button
                  type="button"
                  className="button button-secondary"
                  disabled={status === 'sending'}
                  onClick={() => {
                    setLibraryID('');
                    setLibraryCursor(null);
                  }}
                >
                  <FormattedMessage id="library.first" />
                </button>
              )}
              {libraries.data?.next_cursor && (
                <button
                  type="button"
                  className="button button-secondary"
                  disabled={status === 'sending'}
                  onClick={() => {
                    setLibraryID('');
                    setLibraryCursor(libraries.data!.next_cursor);
                  }}
                >
                  <FormattedMessage id="library.next" />
                </button>
              )}
            </nav>
          )}
          <Field
            id="source-minimum"
            type="number"
            min={1}
            max={1_000_000_000}
            step={1}
            label={intl.formatMessage({ id: 'source.registerMinimum' })}
            value={minimum}
            disabled={status === 'sending'}
            error={
              invalid && !minimumValid
                ? intl.formatMessage({ id: 'source.registerMinimumRule' })
                : undefined
            }
            onChange={(event) => {
              setMinimum(event.target.value);
              setInvalid(false);
            }}
          />
          {invalid && (!selectedRoot || !selectedLibrary) && (
            <p id="source-register-selection-error" className="error-message" role="alert">
              <FormattedMessage id="source.registerValidation" />
            </p>
          )}
          <button className="button" type="submit" disabled={status === 'sending'}>
            <FormattedMessage
              id={status === 'sending' ? 'source.registerSending' : 'source.registerSubmit'}
            />
          </button>
        </form>
      )}
    </main>
  );
}

export function CreateSourcePage() {
  const actor = useOutletContext<AuthenticatedUser>();
  return (
    <CreateSourceFlow
      key={JSON.stringify([actor.id, actor.scope_id, actor.session_id])}
      actor={actor}
    />
  );
}
