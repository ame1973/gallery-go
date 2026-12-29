import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { FormattedMessage, useIntl } from 'react-intl';
import { Link, useNavigate, useOutletContext, useSearchParams } from 'react-router';
import { Field } from '../../components/ui/field';
import { validReadActor } from '../../lib/api/read-identity';
import { APIError, validSessionActor } from '../auth/api';
import type { AuthenticatedUser } from '../auth/api';
import { useSessionMasked } from '../auth/session-mask';
import { sessionHintRevision } from '../auth/session-signal';
import {
  LibraryNavigation,
  PageNavigation,
  usePageFocus,
  useRevalidateReadIdentity,
  validCursorSearch,
} from '../library/common';
import { createAdminLibrary, listAdminLibraries, validLibraryName } from './library-admin-api';
import type { AdminLibrary } from './library-admin-api';

type CreateStatus = 'ready' | 'sending' | 'created' | 'uncertain' | 'changed' | 'unavailable';
const deadline = 15_000;

function CreateLibrary({
  actor,
  visible,
  onCreated,
}: {
  actor: AuthenticatedUser;
  visible: boolean;
  onCreated: () => void;
}) {
  const client = useQueryClient();
  const intl = useIntl();
  const [name, setName] = useState('');
  const [invalid, setInvalid] = useState(false);
  const [status, setStatus] = useState<CreateStatus>('ready');
  const [created, setCreated] = useState<AdminLibrary | null>(null);
  const active = useRef(true);
  const sending = useRef(false);
  const controller = useRef<AbortController | null>(null);

  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
      controller.current?.abort();
    };
  }, []);

  if (!visible) return null;
  const permitted = actor.role === 'admin' && validSessionActor(actor);

  async function create() {
    if (!permitted || sending.current || status !== 'ready') return;
    const normalized = name.trim();
    if (!validLibraryName(normalized)) {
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
    const isCurrent = () => {
      const current = client.getQueryData<AuthenticatedUser | null>(['auth', 'me']);
      return (
        active.current &&
        sessionHintRevision() === hint &&
        current?.id === actor.id &&
        current.scope_id === actor.scope_id &&
        current.session_id === actor.session_id &&
        current.role === 'admin' &&
        current.active
      );
    };
    sending.current = true;
    setStatus('sending');
    const request = new AbortController();
    controller.current = request;
    let timer = 0;
    let cancel = () => {};
    const interrupted = new Promise<never>((_resolve, reject) => {
      cancel = () => reject(new APIError('LIBRARY_UNCERTAIN'));
      request.signal.addEventListener('abort', cancel, { once: true });
      timer = window.setTimeout(() => request.abort(), deadline);
    });
    try {
      const result = await Promise.race([
        createAdminLibrary(actor, normalized, key, request.signal, isCurrent),
        interrupted,
      ]);
      if (!isCurrent()) {
        if (active.current) setStatus('changed');
        return;
      }
      setCreated(result);
      setStatus('created');
      onCreated();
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
      } else if (error instanceof APIError && error.code === 'VALIDATION_FAILED') {
        setInvalid(true);
        setStatus('ready');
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
    <section className="job-section" aria-labelledby="create-library-title">
      <h2 id="create-library-title">
        <FormattedMessage id="source.createLibraryTitle" />
      </h2>
      <p>
        <FormattedMessage id="source.createLibraryNote" />
      </p>
      {status === 'created' && created ? (
        <div role="status">
          <p>
            <FormattedMessage id="source.libraryCreated" values={{ name: created.name }} />
          </p>
          <p>
            <FormattedMessage id="source.libraryIdentifier" />: <code>{created.id}</code>
          </p>
          <button
            className="button button-secondary"
            onClick={() => {
              setName('');
              setStatus('ready');
            }}
          >
            <FormattedMessage id="source.libraryAnother" />
          </button>
        </div>
      ) : status === 'uncertain' || status === 'changed' || status === 'unavailable' ? (
        <p role="alert">
          <FormattedMessage
            id={
              status === 'changed'
                ? 'source.libraryChanged'
                : status === 'unavailable'
                  ? 'source.libraryUnavailable'
                  : 'source.libraryUncertain'
            }
          />
        </p>
      ) : !permitted ? (
        <p role="alert">
          <FormattedMessage id="source.libraryChanged" />
        </p>
      ) : (
        <form
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            void create();
          }}
        >
          <Field
            id="library-name"
            maxLength={400}
            label={intl.formatMessage({ id: 'source.libraryName' })}
            value={name}
            onChange={(event) => {
              setName(event.target.value);
              setInvalid(false);
            }}
            disabled={status === 'sending'}
            error={invalid ? intl.formatMessage({ id: 'source.libraryNameRule' }) : undefined}
          />
          <button className="button" disabled={status === 'sending'} type="submit">
            <FormattedMessage
              id={status === 'sending' ? 'source.libraryCreating' : 'source.libraryCreate'}
            />
          </button>
        </form>
      )}
    </section>
  );
}

export function LibrariesPage() {
  const user = useOutletContext<AuthenticatedUser>();
  const navigate = useNavigate();
  const [search] = useSearchParams();
  const cursor = search.get('cursor');
  const valid = validCursorSearch(search);
  const masked = useSessionMasked();
  const canRead = user.role === 'admin' && user.active && validReadActor(user);
  const main = usePageFocus(cursor, 'admin-libraries');
  const query = useQuery({
    queryKey: [user.id, user.scope_id, 'admin-libraries', cursor],
    queryFn: ({ signal }) => listAdminLibraries(user, cursor, signal),
    enabled: !masked && canRead && valid,
    staleTime: 0,
    gcTime: 0,
    retry: false,
    networkMode: 'always',
    refetchOnReconnect: true,
  });
  useRevalidateReadIdentity(query.error);
  const next =
    query.data?.has_more && query.data.next_cursor
      ? `/admin/libraries?${new URLSearchParams({ cursor: query.data.next_cursor })}`
      : null;
  const refresh = () => {
    main.current?.focus();
    void query.refetch();
  };
  const onCreated = () => {
    if (cursor) void navigate('/admin/libraries', { replace: true });
    else void query.refetch();
  };
  const code = query.error instanceof APIError ? query.error.code : '';
  const invalidPage =
    !valid || ['INVALID_CURSOR', 'INVALID_FILTER', 'INVALID_PAGINATION'].includes(code);
  const invalidActor = user.role === 'admin' && user.active && !validReadActor(user);
  return (
    <main className="gallery-main" ref={main} tabIndex={-1} aria-labelledby="admin-libraries-title">
      <LibraryNavigation />
      <div className="gallery-heading">
        <div>
          <h1 id="admin-libraries-title">
            <FormattedMessage id="source.librariesTitle" />
          </h1>
          <p>
            <FormattedMessage id="source.librariesDescription" />
          </p>
        </div>
        {canRead && valid && (
          <button className="button button-secondary" disabled={query.isFetching} onClick={refresh}>
            <FormattedMessage id="source.refresh" />
          </button>
        )}
      </div>
      {!canRead || !valid || query.isError ? (
        <div className="gallery-message" role="alert">
          <p>
            <FormattedMessage
              id={
                invalidActor
                  ? 'auth.readContextChanged'
                  : !canRead
                    ? 'source.librariesDenied'
                    : invalidPage
                      ? 'source.invalidPage'
                      : code === 'READ_CONTEXT_MISMATCH' || code === 'VERSION_CONFLICT'
                        ? 'auth.readContextChanged'
                        : code === 'UNAUTHENTICATED'
                          ? 'auth.sessionExpired'
                          : code === 'ADMIN_REQUIRED'
                            ? 'source.librariesDenied'
                            : 'source.librariesError'
              }
            />
          </p>
          {canRead && invalidPage ? (
            <Link className="button button-secondary" to="/admin/libraries">
              <FormattedMessage id="library.first" />
            </Link>
          ) : canRead && code !== 'ADMIN_REQUIRED' && code !== 'UNAUTHENTICATED' ? (
            <button className="button button-secondary" onClick={refresh}>
              <FormattedMessage id="source.refresh" />
            </button>
          ) : null}
        </div>
      ) : query.isPending || query.isFetching ? (
        <p role="status">
          <FormattedMessage id="source.librariesLoading" />
        </p>
      ) : (
        <>
          {query.data.items.length === 0 ? (
            <p>
              <FormattedMessage id="source.librariesEmpty" />
            </p>
          ) : (
            <ul className="job-list">
              {query.data.items.map((library) => (
                <li key={library.id}>
                  <strong>{library.name}</strong>
                  <p>
                    <FormattedMessage id="source.libraryIdentifier" />: <code>{library.id}</code>
                  </p>
                  <p>
                    <FormattedMessage id={library.active ? 'source.enabled' : 'source.disabled'} />
                  </p>
                </li>
              ))}
            </ul>
          )}
          <PageNavigation first="/admin/libraries" next={next} cursor={cursor} />
        </>
      )}
      <CreateLibrary
        key={JSON.stringify([user.id, user.scope_id, user.session_id])}
        actor={user}
        visible={canRead && valid && query.isSuccess && !query.isFetching}
        onCreated={onCreated}
      />
    </main>
  );
}
