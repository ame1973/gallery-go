import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { FormattedMessage } from 'react-intl';
import { APIError, type AuthenticatedUser } from '../auth/api';
import type { Album } from './api';
import { getAlbumName, saveAlbumName, type NameCommand } from './album-name-api';
import { collectionName as displayName } from './collection-name';
import { usePersonalCommand } from './use-personal-command';

type Props = {
  user: AuthenticatedUser;
  album: Album;
  refresh: () => Promise<boolean>;
  onAccessLost: (error: APIError) => void;
};

export function AlbumNameEditor(props: Props) {
  const [editing, setEditing] = useState(false);
  if (!editing)
    return (
      <button type="button" className="button button-secondary" onClick={() => setEditing(true)}>
        <FormattedMessage id="albumName.edit" />
      </button>
    );
  return <NameForm {...props} close={() => setEditing(false)} />;
}

function NameForm({ user, album, refresh, close, onAccessLost }: Props & { close: () => void }) {
  const client = useQueryClient();
  const [draft, setDraft] = useState(album.title);
  const [restore, setRestore] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const metadata = useQuery({
    queryKey: [user.id, user.scope_id, user.session_id, 'album-name', album.id, album.version],
    queryFn: ({ signal }) => getAlbumName(user, album, signal),
    gcTime: 0,
    retry: false,
    networkMode: 'always',
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  useEffect(() => {
    if (metadata.isSuccess) input.current?.focus();
  }, [metadata.isSuccess]);
  useEffect(() => {
    const error = metadata.error;
    if (
      error instanceof APIError &&
      ['READ_CONTEXT_MISMATCH', 'UNAUTHENTICATED', 'FORBIDDEN', 'NOT_FOUND'].includes(error.code)
    )
      onAccessLost(error);
  }, [metadata.error, onAccessLost]);
  const reload = () => {
    close();
    return refresh();
  };
  const { status, busy, blocked, submit, retry } = usePersonalCommand<NameCommand>(
    user,
    (actor, command, signal) =>
      saveAlbumName(actor, command, signal, () => {
        const current = client.getQueryData<AuthenticatedUser>(['auth', 'me']);
        const state = client.getQueryState<Album>([actor.id, actor.scope_id, 'album', album.id]);
        return (
          current?.role === 'admin' &&
          current.active &&
          current.id === actor.id &&
          current.scope_id === actor.scope_id &&
          current.session_id === actor.session_id &&
          state?.status === 'success' &&
          state.fetchStatus === 'idle' &&
          state.data?.id === album.id &&
          state.data.version === album.version
        );
      }),
    reload,
    onAccessLost,
  );
  if (metadata.isError || blocked)
    return (
      <div className="rating-recovery" role="alert">
        <p>
          <FormattedMessage
            id={
              retry
                ? 'albumName.uncertain'
                : status === 'conflict'
                  ? 'albumName.stale'
                  : 'albumName.unavailable'
            }
          />
        </p>
        {retry && (
          <button className="button" type="button" onClick={retry}>
            <FormattedMessage id="albumName.retry" />
          </button>
        )}
        <button type="button" className="button button-secondary" onClick={() => void reload()}>
          <FormattedMessage id="albumName.reload" />
        </button>
      </div>
    );
  const cancel = (
    <button type="button" className="button button-secondary" disabled={busy} onClick={close}>
      <FormattedMessage id="collections.cancel" />
    </button>
  );
  if (!metadata.data || metadata.isFetching)
    return (
      <div>
        <p role="status">
          <FormattedMessage id="albumName.loading" />
        </p>
        {cancel}
      </div>
    );
  const { source, override, etag } = metadata.data;
  const { trimmed, invalid } = displayName(draft);
  const disabled = busy || (restore ? override === null : invalid || trimmed === album.title);
  return (
    <form
      className="collection-form"
      autoComplete="off"
      onSubmit={(event) => {
        event.preventDefault();
        if (!disabled) submit((key) => ({ id: album.id, name: restore ? '' : trimmed, etag, key }));
      }}
    >
      <div className="form-field">
        <label htmlFor="album-name">
          <FormattedMessage id="albumName.label" />
        </label>
        <input
          id="album-name"
          ref={input}
          value={restore ? source : draft}
          required
          disabled={busy || restore}
          aria-invalid={!restore && invalid}
          aria-describedby="album-name-help"
          onChange={(event) => setDraft(event.target.value)}
        />
      </div>
      <p className="form-note" id="album-name-help">
        <FormattedMessage id="albumName.hint" />
      </p>
      {override !== null && (
        <label className="search-source-toggle">
          <input
            type="checkbox"
            checked={restore}
            disabled={busy}
            onChange={(event) => setRestore(event.target.checked)}
          />
          <FormattedMessage id="albumName.restore" values={{ name: <bdi>{source}</bdi> }} />
        </label>
      )}
      <button type="submit" className="button" disabled={disabled}>
        <FormattedMessage id="albumName.save" />
      </button>
      {cancel}
      {busy && (
        <p role="status">
          <FormattedMessage id="albumName.saving" />
        </p>
      )}
    </form>
  );
}
