import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { FormattedMessage, useIntl } from 'react-intl';
import { Link, useLocation, useOutletContext, useSearchParams } from 'react-router';
import { APIError } from '../auth/api';
import type { AuthenticatedUser } from '../auth/api';
import { RenameCollection } from './RenameCollection';
import { DeleteCollection } from './DeleteCollection';
import { useSessionMasked } from '../auth/session-mask';
import { getCollection, listAlbums } from './api';
import { albumSelection, sorts } from './album-selection';
import {
  GalleryLoading,
  LibraryNavigation,
  PageError,
  PageNavigation,
  usePageFocus,
  useRevalidateReadIdentity,
} from './common';
import { Preview } from './Preview';

export function AlbumsPage() {
  const user = useOutletContext<AuthenticatedUser>();
  const intl = useIntl();
  const location = useLocation();
  const [search, setSearch] = useSearchParams();
  const { selected, status, collectionID, filters, cursor, valid } = albumSelection(search);
  const main = usePageFocus(cursor);
  const masked = useSessionMasked();
  const identity = JSON.stringify([user.id, user.scope_id, user.session_id, collectionID]);
  const [denial, setDenial] = useState<{ identity: string; error: APIError } | null>(null);
  const accessLost = denial?.identity === identity ? denial.error : null;
  useRevalidateReadIdentity(accessLost);
  const collection = useQuery({
    queryKey: [user.id, user.scope_id, 'favorite-collection', collectionID],
    queryFn: ({ signal }) => (collectionID ? getCollection(user, collectionID, signal) : null),
    enabled: valid && !masked && !!collectionID,
    staleTime: 0,
    gcTime: 0,
    retry: false,
    networkMode: 'always',
    refetchOnReconnect: true,
  });
  useRevalidateReadIdentity(collection.error);
  const query = useQuery({
    queryKey: [user.id, user.scope_id, 'albums', filters],
    queryFn: ({ signal }) => listAlbums(user, filters, signal),
    enabled: !masked && valid && (!collectionID || collection.isSuccess),
    staleTime: 0,
    gcTime: 0,
    retry: false,
    networkMode: 'always',
    refetchOnReconnect: true,
  });
  useRevalidateReadIdentity(query.error);
  const firstParams = new URLSearchParams();
  if (selected) firstParams.set('sort', selected);
  const all = `/albums${firstParams.size ? `?${firstParams}` : ''}`;
  if (valid && filters.favorite !== undefined)
    firstParams.set('favorite', String(filters.favorite));
  if (valid && collectionID) firstParams.set('favorite_collection_id', collectionID);
  if (valid && filters.favorite_unfiled) firstParams.set('favorite_unfiled', 'true');
  function changeSelection(key: 'sort' | 'favorite', value: string) {
    const params = new URLSearchParams(firstParams);
    if (key === 'favorite') {
      params.delete('favorite');
      params.delete('favorite_collection_id');
      params.delete('favorite_unfiled');
      if (value === 'unfiled') params.set('favorite_unfiled', 'true');
      else if (value === 'true' || value === 'false') params.set('favorite', value);
    } else if (value) params.set('sort', value);
    else params.delete('sort');
    setSearch(params);
  }
  const first = `/albums${firstParams.size ? `?${firstParams}` : ''}`;
  const nextParams = new URLSearchParams(firstParams);
  if (query.data?.next_cursor) nextParams.set('cursor', query.data.next_cursor);
  const next = query.data?.has_more && query.data.next_cursor ? `/albums?${nextParams}` : null;
  if (accessLost)
    return (
      <main className="gallery-main" ref={main} tabIndex={-1}>
        <LibraryNavigation />
        <h1>
          <FormattedMessage id="collections.title" />
        </h1>
        <PageError
          error={accessLost}
          first="/collections"
          notFoundMessage="collections.missing"
          notFoundLabel="collections.back"
          onRetry={() => {
            setDenial(null);
            void collection.refetch();
            void query.refetch();
          }}
        />
      </main>
    );
  return (
    <main className="gallery-main" ref={main} tabIndex={-1} aria-labelledby="gallery-page-title">
      <LibraryNavigation />
      <div className="gallery-heading">
        <div>
          <h1 id="gallery-page-title">
            {valid &&
            collectionID &&
            collection.isSuccess &&
            !collection.isFetching &&
            !query.isError &&
            collection.data ? (
              <bdi>{collection.data.name}</bdi>
            ) : (
              <FormattedMessage
                id={valid && status === 'unfiled' ? 'collections.unfiled' : 'library.albums'}
              />
            )}
          </h1>
          <p>
            <FormattedMessage id="library.description" />
          </p>
        </div>
        <div className="gallery-controls">
          <label className="gallery-sort">
            <span>
              <FormattedMessage id="library.favoriteStatus" />
            </span>
            <select
              value={valid ? status : ''}
              onChange={(event) => changeSelection('favorite', event.target.value)}
            >
              <option value="">{intl.formatMessage({ id: 'library.allAlbums' })}</option>
              <option value="true">{intl.formatMessage({ id: 'library.favorites' })}</option>
              {valid && collectionID && (
                <option value="collection">
                  {intl.formatMessage({ id: 'collections.direct' })}
                </option>
              )}
              <option value="unfiled">{intl.formatMessage({ id: 'collections.unfiled' })}</option>
              <option value="false">{intl.formatMessage({ id: 'library.notFavorites' })}</option>
            </select>
          </label>
          <label className="gallery-sort">
            <span>
              <FormattedMessage id="library.sort" />
            </span>
            <select
              value={selected}
              onChange={(event) => changeSelection('sort', event.target.value)}
            >
              {sorts.map((option) => (
                <option key={option.value} value={option.value}>
                  {intl.formatMessage({ id: option.label })}
                </option>
              ))}
            </select>
          </label>
        </div>
      </div>
      {valid &&
        collectionID &&
        collection.isSuccess &&
        collection.data?.parent_id === null &&
        collection.data.etag &&
        !query.isError && (
          <div
            className={
              collection.isFetching || query.isFetching || masked ? undefined : 'gallery-controls'
            }
            hidden={collection.isFetching || query.isFetching || masked}
          >
            <RenameCollection
              key={JSON.stringify([identity, collection.data.etag])}
              user={user}
              id={collectionID}
              name={collection.data.name}
              etag={collection.data.etag}
              refresh={async () => (await collection.refetch()).isSuccess}
              onAccessLost={(error) => setDenial({ identity, error })}
            />
            {!masked && !collection.isFetching && !query.isFetching && (
              <DeleteCollection
                key={JSON.stringify([identity, collection.data.etag, location.key])}
                user={user}
                id={collectionID}
                name={collection.data.name}
                etag={collection.data.etag}
                onAccessLost={(error) => setDenial({ identity, error })}
              />
            )}
          </div>
        )}
      {!valid ? (
        <PageError error={new APIError('INVALID_CURSOR')} onRetry={() => {}} first="/albums" />
      ) : collectionID && collection.isError ? (
        <PageError
          error={collection.error}
          first="/collections"
          notFoundMessage="collections.missing"
          notFoundLabel="collections.back"
          onRetry={() => void collection.refetch()}
        />
      ) : (collectionID && (collection.isPending || collection.isFetching)) ||
        query.isPending ||
        query.isFetching ? (
        <GalleryLoading message="library.loading" />
      ) : query.isError ? (
        <PageError error={query.error} onRetry={() => void query.refetch()} first={first} />
      ) : (
        <>
          {query.data.items.length === 0 ? (
            <div className="gallery-message">
              <p>
                <FormattedMessage id={status ? 'library.noMatches' : 'library.noAlbums'} />
              </p>
              {status ? (
                <Link to={all}>
                  <FormattedMessage id="library.showAll" />
                </Link>
              ) : (
                !cursor && (
                  <p>
                    <FormattedMessage id="library.noAlbumsHelp" />
                  </p>
                )
              )}
            </div>
          ) : (
            <ul className="gallery-grid">
              {query.data.items.map((album) => (
                <li key={album.id}>
                  <Link
                    className="gallery-card"
                    to={`/albums/${encodeURIComponent(album.id)}`}
                    state={{ from: location.pathname + location.search }}
                  >
                    <Preview
                      key={`${user.scope_id}:${album.cover_media_id}`}
                      mediaID={album.cover_media_id}
                      user={user}
                    />
                    <strong>{album.title || <FormattedMessage id="library.noTitle" />}</strong>
                    <span>
                      <FormattedMessage
                        id="library.mediaCount"
                        values={{ count: album.media_count }}
                      />
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          )}
          <PageNavigation first={first} next={next} cursor={cursor} />
        </>
      )}
    </main>
  );
}
