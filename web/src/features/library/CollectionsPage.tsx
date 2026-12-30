import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { FormattedMessage } from 'react-intl';
import { Link, useOutletContext, useSearchParams } from 'react-router';
import { APIError } from '../auth/api';
import type { AuthenticatedUser } from '../auth/api';
import { useSessionMasked } from '../auth/session-mask';
import { createRootCollection, listRootCollections } from './api';
import {
  GalleryLoading,
  LibraryNavigation,
  PageError,
  PageNavigation,
  usePageFocus,
  useRevalidateReadIdentity,
  validCursorSearch,
} from './common';
import { usePersonalCommand } from './use-personal-command';

export function CollectionsPage() {
  const user = useOutletContext<AuthenticatedUser>();
  const [search] = useSearchParams();
  const cursor = search.get('cursor');
  const main = usePageFocus(cursor);
  const valid = validCursorSearch(search);
  return (
    <main className="gallery-main" ref={main} tabIndex={-1} aria-labelledby="gallery-page-title">
      <LibraryNavigation />
      <div className="gallery-heading">
        <div>
          <h1 id="gallery-page-title">
            <FormattedMessage id="collections.title" />
          </h1>
          <p>
            <FormattedMessage id="collections.description" />
          </p>
        </div>
      </div>
      {!valid ? (
        <PageError error={new APIError('INVALID_CURSOR')} onRetry={() => {}} first="/collections" />
      ) : (
        <CollectionContent
          key={JSON.stringify([user.id, user.scope_id, user.session_id, cursor])}
          user={user}
          cursor={cursor}
        />
      )}
    </main>
  );
}

function CollectionContent({ user, cursor }: { user: AuthenticatedUser; cursor: string | null }) {
  const masked = useSessionMasked();
  const query = useQuery({
    queryKey: [user.id, user.scope_id, 'root-collections', cursor],
    queryFn: ({ signal }) => listRootCollections(user, cursor, signal),
    enabled: !masked,
    staleTime: 0,
    gcTime: 0,
    retry: false,
    networkMode: 'always',
    refetchOnReconnect: true,
  });
  useRevalidateReadIdentity(query.error);
  const next =
    query.data?.has_more && query.data.next_cursor
      ? `/collections?${new URLSearchParams({ cursor: query.data.next_cursor })}`
      : null;
  const [denial, setDenial] = useState<APIError | null>(null);
  const [name, setName] = useState('');
  useRevalidateReadIdentity(denial);
  const { status, submit, reset, busy, blocked, reload, retry } = usePersonalCommand(
    user,
    createRootCollection,
    async () => (await query.refetch()).isSuccess,
    (error) => {
      setName('');
      setDenial(error);
    },
    'COLLECTION_NAME_TAKEN',
  );
  const error = denial ?? query.error;
  if (error)
    return (
      <PageError
        error={error}
        first="/collections"
        notFoundLabel="collections.title"
        onRetry={() => {
          setDenial(null);
          void query.refetch();
        }}
      />
    );
  if (!query.data || query.isFetching) return <GalleryLoading message="collections.loading" />;
  const input = status === 'saved' ? '' : name;
  const trimmed = input.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, '');
  const invalid = !trimmed || [...trimmed].length > 100 || /[\p{Cc}\p{Cs}]/u.test(trimmed);
  const taken = status === 'conflict';
  const locked = busy || (blocked && !taken);
  return (
    <>
      {!cursor && (
        <>
          <form
            className="collection-form"
            autoComplete="off"
            onSubmit={(event) => {
              event.preventDefault();
              if (!invalid && !locked && !taken) submit((key) => ({ name: trimmed, key }));
            }}
          >
            <div className="form-field">
              <label htmlFor="collection-name">
                <FormattedMessage id="collections.name" />
              </label>
              <input
                id="collection-name"
                value={input}
                required
                disabled={locked}
                aria-invalid={taken || (invalid && !!input)}
                aria-describedby="collection-hint"
                onChange={(event) => {
                  reset();
                  setName(event.target.value);
                }}
              />
            </div>
            <button type="submit" className="button" disabled={locked || invalid || taken}>
              <FormattedMessage id="collections.create" />
            </button>
            <div className="form-note" id="collection-hint">
              <FormattedMessage id="collections.hint" />
            </div>
          </form>
          {taken && (
            <p role="alert">
              <FormattedMessage id="collections.taken" />
            </p>
          )}
          {busy && (
            <p role="status">
              <FormattedMessage id="collections.busy" />
            </p>
          )}
          {status === 'saved' && (
            <p role="status">
              <FormattedMessage id="collections.saved" />
            </p>
          )}
          {blocked && !taken && (
            <div className="rating-recovery" role="alert">
              <p>
                <FormattedMessage id={retry ? 'collections.uncertain' : 'collections.recheck'} />
              </p>
              {retry && (
                <button className="button" type="button" onClick={retry}>
                  <FormattedMessage id="collections.retry" />
                </button>
              )}
              <button
                type="button"
                className="button button-secondary"
                onClick={() => void reload()}
              >
                <FormattedMessage id="collections.reload" />
              </button>
            </div>
          )}
        </>
      )}
      <div className="gallery-controls">
        <Link className="button button-secondary" to="/albums?favorite=true">
          <FormattedMessage id="collections.all" />
        </Link>
        <Link className="button button-secondary" to="/albums?favorite_unfiled=true">
          <FormattedMessage id="collections.unfiled" />
        </Link>
      </div>
      {query.data.items.length ? (
        <ul className="collection-list">
          {query.data.items.map((item) => (
            <li key={item.id}>
              <Link to={`/albums?${new URLSearchParams({ favorite_collection_id: item.id })}`}>
                <bdi>{item.name}</bdi>
              </Link>
            </li>
          ))}
        </ul>
      ) : (
        <p>
          <FormattedMessage id="collections.empty" />
        </p>
      )}
      <PageNavigation first="/collections" cursor={cursor} next={next} />
    </>
  );
}
