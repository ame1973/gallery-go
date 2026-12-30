import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { FormattedMessage, useIntl } from 'react-intl';
import { useOutletContext } from 'react-router';
import { APIError } from '../auth/api';
import type { AuthenticatedUser } from '../auth/api';
import { useSessionMasked } from '../auth/session-mask';
import { AlbumGrid } from './AlbumGrid';
import { PeopleGrid } from './PeopleGrid';
import { SearchSourceFilter, useSearchSources, type SourceChoice } from './SearchSourceFilter';
import { MediaGrid } from './MediaGrid';
import { listAlbums, listPeople, searchMedia, type Media } from './api';
import {
  GalleryLoading,
  LibraryNavigation,
  PageError,
  usePageFocus,
  useRevalidateReadIdentity,
} from './common';

const searchKinds = {
  albums: {
    field: 'search.field',
    help: 'search.help',
    empty: 'search.empty',
    limit: 'search.limit',
    loading: 'library.loading',
  },
  people: {
    field: 'search.person',
    help: 'search.help',
    empty: 'search.peopleEmpty',
    limit: 'search.peopleLimit',
    loading: 'library.loadingPeople',
  },
  tags: {
    field: 'search.tag',
    help: 'search.tagHelp',
    empty: 'search.empty',
    limit: 'search.tagLimit',
    loading: 'library.loading',
  },
  files: {
    field: 'search.filename',
    help: 'search.filesHelp',
    empty: 'search.filesEmpty',
    limit: 'search.filesLimit',
    loading: 'library.loadingMedia',
  },
} as const;

export function SearchPage() {
  const user = useOutletContext<AuthenticatedUser>();
  return (
    <GallerySearch key={JSON.stringify([user.id, user.scope_id, user.session_id])} user={user} />
  );
}

function GallerySearch({ user }: { user: AuthenticatedUser }) {
  const intl = useIntl();
  const masked = useSessionMasked();
  const [draft, setDraft] = useState('');
  // Keep search text and continuation out of route history. Editing drops the old page.
  const [kind, setKind] = useState<keyof typeof searchKinds>('albums');
  const [mediaKind, setMediaKind] = useState<Media['kind'] | ''>('');
  const [source, setSource] = useState<SourceChoice>(null);
  const sources = useSearchSources(user, source);
  const labels = searchKinds[kind];
  const [selection, setSelection] = useState<{ text: string; cursor?: string } | null>(null);
  const invalid = !draft.trim() || new TextEncoder().encode(draft).length > 256;
  const blocked = invalid || masked || !sources.ready;
  const main = usePageFocus(null);
  function changePage(cursor?: string) {
    setSelection({ text: draft, ...(cursor && { cursor }) });
    main.current?.focus();
  }
  const query = useQuery({
    queryKey: [user.id, user.scope_id, 'search', kind, mediaKind, source?.id, selection],
    queryFn: async ({ signal }) => {
      if (!selection) return null;
      const { text, cursor } = selection;
      const sourceFilter = source ? { source_id: source.id } : {};
      if (kind === 'files')
        return {
          ...(await searchMedia(
            user,
            {
              filename_contains: text,
              ...sourceFilter,
              ...(mediaKind && { kind: mediaKind }),
              ...(cursor && { cursor }),
            },
            signal,
          )),
          kind: 'files' as const,
        };
      if (kind === 'people')
        return {
          kind: 'people' as const,
          ...(await listPeople(user, cursor ?? null, signal, {
            name_contains: text,
            ...sourceFilter,
          })),
        };
      const literal = kind === 'tags' ? { tag_contains: text } : { title_contains: text };
      return {
        kind: 'albums' as const,
        ...(await listAlbums(
          user,
          { ...literal, ...sourceFilter, ...(cursor && { cursor }) },
          signal,
        )),
      };
    },
    enabled: !blocked && !!selection,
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
          if (blocked || query.isFetching) return;
          if (selection && !selection.cursor) void query.refetch();
          else setSelection({ text: draft });
        }}
      >
        <label className="gallery-sort">
          <span>
            <FormattedMessage id="search.kind" />
          </span>
          <select
            value={kind}
            onChange={(event) => {
              const value = event.target.value;
              setKind(
                value === 'people' || value === 'tags' || value === 'files' ? value : 'albums',
              );
              setMediaKind('');
              setSource(null);
              setSelection(null);
            }}
          >
            <option value="albums">{intl.formatMessage({ id: 'library.albums' })}</option>
            <option value="people">{intl.formatMessage({ id: 'library.people' })}</option>
            <option value="tags">{intl.formatMessage({ id: 'search.tags' })}</option>
            <option value="files">{intl.formatMessage({ id: 'search.files' })}</option>
          </select>
        </label>
        <SearchSourceFilter
          choice={source}
          sources={sources}
          onChange={(choice) => {
            setSource(choice);
            setSelection(null);
          }}
        />
        {kind === 'files' && (
          <label className="gallery-sort">
            <span>
              <FormattedMessage id="search.mediaKind" />
            </span>
            <select
              value={mediaKind}
              onChange={(event) => {
                const value = event.target.value;
                setMediaKind(value === 'image' || value === 'video' ? value : '');
                setSelection(null);
              }}
            >
              <option value="">{intl.formatMessage({ id: 'search.allKinds' })}</option>
              <option value="image">{intl.formatMessage({ id: 'library.image' })}</option>
              <option value="video">{intl.formatMessage({ id: 'library.video' })}</option>
            </select>
          </label>
        )}
        <div className="form-field">
          <label htmlFor="gallery-search">
            <FormattedMessage id={labels.field} />
          </label>
          <input
            id="gallery-search"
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
        <button type="submit" className="button" disabled={blocked || query.isFetching}>
          <FormattedMessage id="search.action" />
        </button>
        <p className="form-note" id="search-help">
          <FormattedMessage id={draft && invalid ? 'search.invalid' : labels.help} />
        </p>
      </form>
      {selection &&
        !blocked &&
        (query.isFetching || query.isPending ? (
          <GalleryLoading message={labels.loading} />
        ) : code === 'SEARCH_LIMIT' || code === 'INVALID_FILTER' ? (
          <p role="alert">
            <FormattedMessage id={code === 'INVALID_FILTER' ? 'search.invalid' : labels.limit} />
          </p>
        ) : query.isError || !query.data ? (
          <PageError error={query.error} onRetry={() => void query.refetch()} first="/search" />
        ) : query.data.items.length === 0 ? (
          <p role="status">
            <FormattedMessage id={labels.empty} />
          </p>
        ) : query.data.kind === 'files' ? (
          <MediaGrid items={query.data.items} user={user} />
        ) : query.data.kind === 'people' ? (
          <PeopleGrid items={query.data.items} user={user} from="/people" />
        ) : (
          <AlbumGrid items={query.data.items} user={user} from="/albums" />
        ))}
      {selection && !blocked && !query.isFetching && (selection.cursor || next) && (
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
