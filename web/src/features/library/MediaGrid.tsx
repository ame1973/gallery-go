import { FormattedMessage, useIntl } from 'react-intl';
import { Link } from 'react-router';
import type { AuthenticatedUser } from '../auth/api';
import type { Media } from './api';
import { Preview } from './Preview';

export function MediaGrid({
  user,
  items,
  origin,
}: {
  user: AuthenticatedUser;
  items: Media[];
  origin?: { from: string; albumFrom: string; peopleFrom?: string };
}) {
  const intl = useIntl();
  return (
    <ul className="gallery-grid">
      {items.map((item) => (
        <li key={item.id}>
          <Link
            className="gallery-card gallery-media"
            to={`/inspect/${encodeURIComponent(item.id)}/details`}
            state={origin}
            aria-label={intl.formatMessage({ id: 'media.open' }, { name: item.file_name })}
          >
            <Preview key={`${user.scope_id}:${item.id}`} mediaID={item.id} user={user} />
            <strong>{item.file_name}</strong>
            <span>
              <FormattedMessage id={item.kind === 'video' ? 'library.video' : 'library.image'} />
            </span>
          </Link>
        </li>
      ))}
    </ul>
  );
}
