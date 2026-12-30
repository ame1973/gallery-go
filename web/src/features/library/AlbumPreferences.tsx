import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { FormattedMessage } from 'react-intl';
import { APIError, type AuthenticatedUser } from '../auth/api';
import type { Album, Media } from './api';
import {
  getAlbumPreferences,
  saveAlbumPreference,
  type PreferenceCommand,
} from './album-preferences-api';
import { CoverForm } from './CoverForm';
import { collectionName as displayName } from './collection-name';
import { usePersonalCommand } from './use-personal-command';

type Props = {
  user: AuthenticatedUser;
  album: Album;
  items: Media[] | null;
  cursor: string | null;
  refresh: (cover: boolean) => Promise<boolean>;
  onAccessLost: (error: APIError) => void;
};

export function AlbumPreferences(props: Props) {
  const [editing, setEditing] = useState<'name' | 'cover' | null>(null);
  if (!editing)
    return (
      <div className="album-actions">
        <button
          type="button"
          className="button button-secondary"
          onClick={() => setEditing('name')}
        >
          <FormattedMessage id="albumName.edit" />
        </button>
        <button
          type="button"
          className="button button-secondary"
          disabled={!props.items}
          onClick={() => setEditing('cover')}
        >
          <FormattedMessage id="cover.edit" />
        </button>
      </div>
    );
  return <PreferenceForm {...props} cover={editing === 'cover'} close={() => setEditing(null)} />;
}

function PreferenceForm({
  user,
  album,
  items,
  cursor,
  cover,
  refresh,
  close,
  onAccessLost,
}: Props & { cover: boolean; close: () => void }) {
  const client = useQueryClient();
  const [draft, setDraft] = useState(album.title);
  const [restore, setRestore] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const metadata = useQuery({
    queryKey: [
      user.id,
      user.scope_id,
      user.session_id,
      'album-preferences',
      album.id,
      album.version,
    ],
    queryFn: ({ signal }) => getAlbumPreferences(user, album, signal),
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
    return refresh(cover);
  };
  const { status, conflictCode, busy, blocked, submit, retry } =
    usePersonalCommand<PreferenceCommand>(
      user,
      (actor, command, signal) =>
        saveAlbumPreference(actor, command, signal, () => {
          if ('cover' in command && command.cover) {
            const page = client.getQueryState<{ items: Media[] }>([
              actor.id,
              actor.scope_id,
              'album-media',
              album.id,
              cursor,
            ]);
            if (
              page?.status !== 'success' ||
              page.fetchStatus !== 'idle' ||
              !page.data?.items.some(
                (item) =>
                  item.album_id === album.id &&
                  item.kind === 'image' &&
                  item.id === command.cover &&
                  item.revision === command.revision,
              )
            )
              return false;
          }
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
              conflictCode === 'INVALID_ALBUM_COVER'
                ? 'cover.rejected'
                : retry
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
  if (cover && !items) return <div>{cancel}</div>;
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
  if (cover && items)
    return (
      <CoverForm
        user={user}
        items={items}
        preferred={metadata.data.coverPreference}
        busy={busy}
        close={close}
        onAccessLost={onAccessLost}
        save={(item) =>
          submit((key) => ({
            id: album.id,
            etag,
            key,
            cover: item?.id ?? '',
            revision: item?.revision ?? null,
          }))
        }
      />
    );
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
