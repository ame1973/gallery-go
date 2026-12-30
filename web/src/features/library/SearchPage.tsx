import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { FormattedMessage, useIntl } from 'react-intl';
import { useOutletContext } from 'react-router';
import { APIError } from '../auth/api';
import type { AuthenticatedUser } from '../auth/api';
import { useSessionMasked } from '../auth/session-mask';
import { AlbumGrid } from './AlbumGrid';
import { listAlbums } from './api';
import {
  GalleryLoading,
  LibraryNavigation,
  PageError,
  usePageFocus,
  useRevalidateReadIdentity,
} from './common';

export function SearchPage() {
  const user = useOutletContext<AuthenticatedUser>();
  return (
    <TitleSearch key={JSON.stringify([user.id, user.scope_id, user.session_id])} user={user} />
  );
}

function TitleSearch({ user }: { user: AuthenticatedUser }) {
  const intl = useIntl();
  const masked = useSessionMasked();
  const [draft, setDraft] = useState('');
  // Keep search text and continuation out of route history. Editing drops the old page.
  const [selection, setSelection] = useState<{ title_contains: string; cursor?: string } | null>(
    null,
  );
  const invalid = !draft.trim() || new TextEncoder().encode(draft).length > 256;
  const main = usePageFocus(null);
  function changePage(cursor?: string) {
    setSelection({ title_contains: draft, ...(cursor && { cursor }) });
    main.current?.focus();
  }
  const query = useQuery({
    queryKey: [user.id, user.scope_id, 'title-search', selection],
    queryFn: ({ signal }) => (selection ? listAlbums(user, selection, signal) : null),
    enabled: !masked && !!selection,
    staleTime: 0,
    gcTime: 0,
    retry: false,
    networkMode: 'always',
    refetchOnReconnect: true,
  });
  useRevalidateReadIdentity(query.error);
  const code = query.error instanceof APIError ? query.error.code : '';
  const next = query.data?.has_more && query.data.next_cursor;
  return (
    <main className="gallery-main" ref={main} tabIndex={-1} aria-labelledby="gallery-page-title">
      <LibraryNavigation />
      <h1 id="gallery-page-title">
        <FormattedMessage id="search.title" />
      </h1>
      <form
        role="search"
        className="collection-form"
        onSubmit={(event) => {
          event.preventDefault();
          if (invalid || masked || query.isFetching) return;
          if (selection && !selection.cursor) void query.refetch();
          else setSelection({ title_contains: draft });
        }}
      >
        <div className="form-field">
          <label htmlFor="album-search">
            <FormattedMessage id="search.field" />
          </label>
          <input
            id="album-search"
            type="search"
            autoComplete="off"
            spellCheck={false}
            value={draft}
            aria-describedby="search-help"
            aria-invalid={!!draft && invalid}
            onChange={(event) => {
              setDraft(event.target.value);
              setSelection(null);
            }}
          />
        </div>
        <button type="submit" className="button" disabled={invalid || masked || query.isFetching}>
          <FormattedMessage id="search.action" />
        </button>
        <p className="form-note" id="search-help">
          <FormattedMessage id={draft && invalid ? 'search.invalid' : 'search.help'} />
        </p>
      </form>
      {selection &&
        !masked &&
        (query.isFetching || query.isPending ? (
          <GalleryLoading message="library.loading" />
        ) : code === 'SEARCH_LIMIT' || code === 'INVALID_FILTER' ? (
          <p role="alert">
            <FormattedMessage id={code === 'SEARCH_LIMIT' ? 'search.limit' : 'search.invalid'} />
          </p>
        ) : query.isError || !query.data ? (
          <PageError error={query.error} onRetry={() => void query.refetch()} first="/search" />
        ) : query.data.items.length === 0 ? (
          <p role="status">
            <FormattedMessage id="search.empty" />
          </p>
        ) : (
          <AlbumGrid items={query.data.items} user={user} from="/albums" />
        ))}
      {selection && !masked && !query.isFetching && (selection.cursor || next) && (
        <nav
          className="gallery-pagination"
          aria-label={intl.formatMessage({ id: 'library.pagination' })}
        >
          {selection.cursor && (
            <button className="button button-secondary" onClick={() => changePage()}>
              <FormattedMessage id="library.first" />
            </button>
          )}
          {!query.isError && next && (
            <button className="button button-secondary" onClick={() => changePage(next)}>
              <FormattedMessage id="library.next" />
            </button>
          )}
        </nav>
      )}
    </main>
  );
}
