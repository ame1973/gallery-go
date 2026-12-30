import { Link } from 'react-router';
import { FormattedMessage } from 'react-intl';
import type { AuthenticatedUser } from '../auth/api';
import type { Album } from './api';
import { Preview } from './Preview';

export function AlbumGrid({
  user,
  items,
  from,
}: {
  user: AuthenticatedUser;
  items: Album[];
  from: string;
}) {
  return (
    <ul className="gallery-grid">
      {items.map((album) => (
        <li key={album.id}>
          <Link
            className="gallery-card"
            to={`/albums/${encodeURIComponent(album.id)}`}
            state={{ from }}
          >
            <Preview
              key={`${user.scope_id}:${album.cover_media_id}`}
              mediaID={album.cover_media_id}
              user={user}
            />
            <strong>{album.title || <FormattedMessage id="library.noTitle" />}</strong>
            <span>
              <FormattedMessage id="library.mediaCount" values={{ count: album.media_count }} />
            </span>
          </Link>
        </li>
      ))}
    </ul>
  );
}
