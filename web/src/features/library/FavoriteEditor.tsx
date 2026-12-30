import type { UseQueryResult } from '@tanstack/react-query';
import { FormattedMessage } from 'react-intl';
import type { APIError, AuthenticatedUser } from '../auth/api';
import { saveFavorite } from './api';
import type { FavoriteSnapshot } from './api';
import { FavoritePlacement } from './FavoritePlacement';
import { usePersonalCommand } from './use-personal-command';

export function FavoriteEditor({
  user,
  favorite,
  onAccessLost,
}: {
  user: AuthenticatedUser;
  favorite: UseQueryResult<FavoriteSnapshot, Error>;
  onAccessLost: (error: APIError) => void;
}) {
  const { status, busy, blocked, submit, retry, reload } = usePersonalCommand(
    user,
    saveFavorite,
    async () => (await favorite.refetch()).isSuccess,
    onAccessLost,
  );
  const snapshot = favorite.data;
  if (blocked || favorite.isError) {
    const message =
      status === 'conflict'
        ? 'favorite.conflict'
        : status === 'uncertain'
          ? 'favorite.uncertain'
          : status === 'cannot-retry' || status === 'expired'
            ? 'favorite.cannotRetry'
            : 'favorite.loadError';
    return (
      <div className="rating-recovery" role="alert">
        <p>
          <FormattedMessage id={message} />
        </p>
        {retry && (
          <button type="button" className="button" onClick={retry}>
            <FormattedMessage id="favorite.retry" />
          </button>
        )}
        <button
          type="button"
          className="button button-secondary"
          disabled={busy}
          onClick={() => void reload()}
        >
          <FormattedMessage id="favorite.reload" />
        </button>
      </div>
    );
  }
  if (!snapshot || favorite.isFetching || status === 'refreshing') {
    return (
      <p role="status">
        <FormattedMessage id="favorite.loading" />
      </p>
    );
  }
  const { album_id, favorited, collection_id } = snapshot.value;
  return (
    <div className="favorite-controls">
      <button
        type="button"
        className="button button-secondary"
        disabled={busy}
        aria-describedby={collection_id ? 'favorite-assignment' : undefined}
        onClick={() =>
          submit((key) => ({ albumID: album_id, add: !favorited, etag: snapshot.etag, key }))
        }
      >
        <FormattedMessage
          id={busy ? 'favorite.saving' : favorited ? 'favorite.remove' : 'favorite.add'}
        />
      </button>
      {collection_id && (
        <span id="favorite-assignment">
          <FormattedMessage id="favorite.filed" />
        </span>
      )}
      {favorited && !busy && (
        <FavoritePlacement
          key={snapshot.etag}
          user={user}
          current={collection_id}
          onAccessLost={onAccessLost}
          onReload={() => void reload()}
          onMove={(collectionID) =>
            submit((key) => ({
              albumID: album_id,
              add: true,
              collectionID,
              etag: snapshot.etag,
              key,
            }))
          }
        />
      )}
      {status === 'saved' && (
        <span role="status">
          <FormattedMessage id={favorited ? 'favorite.present' : 'favorite.absent'} />
        </span>
      )}
    </div>
  );
}
