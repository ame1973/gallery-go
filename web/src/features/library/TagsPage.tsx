import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { FormattedMessage } from 'react-intl';
import { useOutletContext, useSearchParams } from 'react-router';
import { APIError, validSessionActor, type AuthenticatedUser } from '../auth/api';
import { useSessionMasked } from '../auth/session-mask';
import { collectionName as label } from './collection-name';
import {
  GalleryLoading,
  LibraryNavigation,
  PageError,
  PageNavigation,
  usePageFocus,
  useRevalidateReadIdentity,
  validCursorSearch,
} from './common';
import { createTag, listTags, type CreateTag } from './tag-api';
import { usePersonalCommand } from './use-personal-command';

const first = '/admin/tags';

export function TagsPage() {
  const user = useOutletContext<AuthenticatedUser>();
  const [search] = useSearchParams();
  const cursor = search.get('cursor');
  const masked = useSessionMasked();
  const main = usePageFocus(cursor);
  return (
    <main className="gallery-main" ref={main} tabIndex={-1} aria-labelledby="catalog-title">
      <LibraryNavigation />
      <div className="gallery-heading">
        <div>
          <h1 id="catalog-title">
            <FormattedMessage id="tags.title" />
          </h1>
          <p>
            <FormattedMessage id="tags.description" />
          </p>
        </div>
      </div>
      {user.role !== 'admin' || !validSessionActor(user) ? (
        <p role="alert">
          <FormattedMessage id="tags.denied" />
        </p>
      ) : !validCursorSearch(search) ? (
        <PageError error={new APIError('INVALID_CURSOR')} first={first} onRetry={() => {}} />
      ) : (
        !masked && (
          <Catalog
            key={JSON.stringify([user.id, user.scope_id, user.session_id, cursor])}
            user={user}
            cursor={cursor}
          />
        )
      )}
    </main>
  );
}

function Catalog({ user, cursor }: { user: AuthenticatedUser; cursor: string | null }) {
  const client = useQueryClient();
  const [denial, setDenial] = useState<APIError | null>(null);
  const [draft, setDraft] = useState('');
  const queryKey = [user.id, user.scope_id, user.session_id, 'tag-catalog', cursor];
  const query = useQuery({
    queryKey,
    queryFn: ({ signal }) => listTags(user, cursor, signal),
    enabled: !denial,
    staleTime: 0,
    gcTime: 0,
    retry: false,
    networkMode: 'always',
  });
  const error = denial ?? query.error;
  useRevalidateReadIdentity(error);
  const { status, busy, blocked, submit, retry, reset, reload } = usePersonalCommand<CreateTag>(
    user,
    (actor, command, signal) =>
      createTag(actor, command, signal, () => {
        const current = client.getQueryData<AuthenticatedUser>(['auth', 'me']);
        const state = client.getQueryState(queryKey);
        return (
          !cursor &&
          current?.active === true &&
          current.role === 'admin' &&
          current.id === actor.id &&
          current.scope_id === actor.scope_id &&
          current.session_id === actor.session_id &&
          state?.status === 'success' &&
          state.fetchStatus === 'idle'
        );
      }),
    async () => (await query.refetch()).isSuccess,
    (failure) => {
      setDraft('');
      setDenial(failure);
    },
  );
  if (error)
    return (
      <PageError
        error={error}
        first={first}
        notFoundMessage="tags.denied"
        notFoundLabel="tags.title"
        onRetry={() => {
          setDenial(null);
          void query.refetch();
        }}
      />
    );
  if (!query.data || query.isFetching) return <GalleryLoading message="tags.loading" />;
  const next = query.data.next_cursor
    ? `${first}?${new URLSearchParams({ cursor: query.data.next_cursor })}`
    : null;
  const input = status === 'saved' ? '' : draft;
  const { trimmed, invalid } = label(input);
  const taken = status === 'conflict';
  const locked = busy || (blocked && !taken);
  const disabled = locked || invalid || taken;
  return (
    <>
      {!cursor && (
        <>
          <form
            className="collection-form"
            autoComplete="off"
            onSubmit={(event) => {
              event.preventDefault();
              if (!disabled) submit((key) => ({ name: trimmed, key }));
            }}
          >
            <div className="form-field">
              <label htmlFor="tag-name">
                <FormattedMessage id="search.tag" />
              </label>
              <input
                id="tag-name"
                value={input}
                required
                disabled={locked}
                aria-describedby="tag-hint"
                aria-invalid={taken || (invalid && !!input)}
                onChange={(event) => {
                  reset();
                  setDraft(event.target.value);
                }}
              />
            </div>
            <button className="button" type="submit" disabled={disabled}>
              <FormattedMessage id="tags.create" />
            </button>
            <div className="form-note" id="tag-hint">
              <FormattedMessage id="tags.hint" />
            </div>
          </form>
          {taken && (
            <p role="alert">
              <FormattedMessage id="tags.taken" />
            </p>
          )}
          {busy && (
            <p role="status">
              <FormattedMessage id="tags.busy" />
            </p>
          )}
          {status === 'saved' && (
            <p role="status">
              <FormattedMessage id="tags.saved" />
            </p>
          )}
          {blocked && !taken && (
            <div className="rating-recovery" role="alert">
              <p>
                <FormattedMessage id={retry ? 'tags.uncertain' : 'library.requestError'} />
              </p>
              {retry && (
                <button type="button" className="button" onClick={retry}>
                  <FormattedMessage id="tags.retry" />
                </button>
              )}
              <button
                type="button"
                className="button button-secondary"
                onClick={() => void reload()}
              >
                <FormattedMessage id="tags.reload" />
              </button>
            </div>
          )}
        </>
      )}
      {query.data.items.length ? (
        <ul className="job-list">
          {query.data.items.map((tag) => (
            <li key={tag.id}>
              <bdi>{tag.name}</bdi>
            </li>
          ))}
        </ul>
      ) : (
        <p>
          <FormattedMessage id="tags.empty" />
        </p>
      )}
      <PageNavigation first={first} next={next} cursor={cursor} />
    </>
  );
}
