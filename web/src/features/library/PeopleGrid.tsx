import { FormattedMessage } from 'react-intl';
import { Link } from 'react-router';
import type { components } from '../../lib/api/schema';
import type { User } from '../auth/api';
import { Preview } from './Preview';

export function PeopleGrid({
  user,
  items,
  from,
}: {
  user: User;
  items: components['schemas']['Person'][];
  from: string;
}) {
  return (
    <ul className="gallery-grid">
      {items.map((person) => (
        <li key={person.id}>
          <Link
            className="gallery-card"
            to={`/people/${encodeURIComponent(person.id)}`}
            state={{ from }}
          >
            <Preview
              key={`${user.id}:${user.scope_id}:${person.cover_media_id}`}
              mediaID={person.cover_media_id}
              user={user}
            />
            <strong>{person.name || <FormattedMessage id="library.noPersonName" />}</strong>
            <span>
              <FormattedMessage id="library.albumCount" values={{ count: person.album_count }} />
            </span>
          </Link>
        </li>
      ))}
    </ul>
  );
}
