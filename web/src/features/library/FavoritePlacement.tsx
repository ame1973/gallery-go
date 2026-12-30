import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { FormattedMessage, useIntl } from 'react-intl';
import { Link } from 'react-router';
import { APIError } from '../auth/api';
import type { AuthenticatedUser } from '../auth/api';
import { useSessionMasked } from '../auth/session-mask';
import { getCollection, listRootCollections } from './api';

type Props = {
  user: AuthenticatedUser;
  current: string | null;
  onMove: (id: string | null) => void;
  onAccessLost: (error: APIError) => void;
  onReload: () => void;
};

export function FavoritePlacement({ user, current, onMove, onAccessLost, onReload }: Props) {
  const masked = useSessionMasked();
  const [open, setOpen] = useState(false);
  const [cursor, setCursor] = useState<string | null>(null);
  const settings = { staleTime: 0, gcTime: 0, retry: false, networkMode: 'always' } as const;
  const assigned = useQuery({
    ...settings,
    enabled: !masked && current !== null,
    queryKey: [user.id, user.scope_id, 'favorite-collection', current],
    queryFn: ({ signal }) => (current ? getCollection(user, current, signal) : null),
  });
  const roots = useQuery({
    ...settings,
    enabled: !masked && open,
    queryKey: [user.id, user.scope_id, 'root-collections', cursor],
    queryFn: ({ signal }) => listRootCollections(user, cursor, signal),
  });
  const denial = [assigned.error, roots.error].find(
    (error): error is APIError =>
      error instanceof APIError &&
      ['UNAUTHENTICATED', 'FORBIDDEN', 'VERSION_CONFLICT', 'READ_CONTEXT_MISMATCH'].includes(
        error.code,
      ),
  );
  useEffect(() => {
    if (denial) onAccessLost(denial);
  }, [denial, onAccessLost]);
  if (masked || denial) return null;
  if (assigned.isError || (open && roots.isError))
    return (
      <div className="rating-recovery" role="alert">
        <p>
          <FormattedMessage id="favorite.loadError" />
        </p>
        <button type="button" className="button button-secondary" onClick={onReload}>
          <FormattedMessage id="favorite.reload" />
        </button>
      </div>
    );
  if (current && (!assigned.data || assigned.isFetching))
    return (
      <span role="status">
        <FormattedMessage id="collections.loading" />
      </span>
    );
  return (
    <div className="favorite-placement">
      <p role="status">
        <FormattedMessage
          id="favorite.current"
          values={{
            name: assigned.data ? (
              <bdi>{assigned.data.name}</bdi>
            ) : (
              <FormattedMessage id="favorite.unfiled" />
            ),
          }}
        />
      </p>
      <button
        type="button"
        className="button button-secondary"
        aria-expanded={open}
        onClick={() => {
          setCursor(null);
          setOpen(!open);
        }}
      >
        <FormattedMessage id={open ? 'favorite.cancel' : 'favorite.move'} />
      </button>
      {open &&
        (roots.isFetching || !roots.data ? (
          <p role="status">
            <FormattedMessage id="collections.loading" />
          </p>
        ) : (
          <>
            {!cursor && !roots.data.items.length && (
              <p>
                <Link to="/collections">
                  <FormattedMessage id="favorite.noFolders" />
                </Link>
              </p>
            )}
            {(current || roots.data.items.length > 0) && (
              <MoveForm
                key={cursor ?? ''}
                current={current}
                onMove={onMove}
                items={roots.data.items}
              />
            )}
            {cursor && (
              <button
                type="button"
                className="button button-secondary"
                onClick={() => setCursor(null)}
              >
                <FormattedMessage id="favorite.first" />
              </button>
            )}
            {roots.data.next_cursor && (
              <button
                type="button"
                className="button button-secondary"
                onClick={() => setCursor(roots.data.next_cursor)}
              >
                <FormattedMessage id="favorite.next" />
              </button>
            )}
          </>
        ))}
    </div>
  );
}

// A page change or a fresh list read discards the previous selection.
function MoveForm({
  current,
  items,
  onMove,
}: Pick<Props, 'current' | 'onMove'> & { items: { id: string; name: string }[] }) {
  const intl = useIntl();
  const [choice, setChoice] = useState('');
  const target =
    choice === 'unfiled' ? null : items.find((item) => `folder:${item.id}` === choice)?.id;
  const valid = target !== undefined && target !== current;
  return (
    <form
      className="collection-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (valid) onMove(target);
      }}
    >
      <label className="gallery-sort">
        <span>
          <FormattedMessage id="favorite.destination" />
        </span>
        <select value={choice} onChange={(event) => setChoice(event.target.value)}>
          <option value="">{intl.formatMessage({ id: 'favorite.choose' })}</option>
          <option value="unfiled" disabled={!current}>
            {intl.formatMessage({ id: 'favorite.unfiled' })}
          </option>
          <optgroup label={intl.formatMessage({ id: 'favorite.roots' })}>
            {items.map((item) => (
              <option key={item.id} disabled={item.id === current} value={`folder:${item.id}`}>
                {item.name}
              </option>
            ))}
          </optgroup>
        </select>
      </label>
      <button type="submit" className="button" disabled={!valid}>
        <FormattedMessage id="favorite.saveMove" />
      </button>
    </form>
  );
}
