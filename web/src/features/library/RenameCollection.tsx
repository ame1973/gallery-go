import { useState } from 'react';
import { FormattedMessage } from 'react-intl';
import type { AuthenticatedUser, APIError } from '../auth/api';
import { renameCollection } from './api';
import { collectionName } from './collection-name';
import { usePersonalCommand } from './use-personal-command';

export function RenameCollection({
  user,
  id,
  name,
  etag,
  refresh,
  onAccessLost,
}: {
  user: AuthenticatedUser;
  id: string;
  name: string;
  etag: string;
  refresh: () => Promise<boolean>;
  onAccessLost: (error: APIError) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const { status, conflictCode, busy, blocked, submit, reset, reload, retry } = usePersonalCommand(
    user,
    renameCollection,
    refresh,
    onAccessLost,
  );
  if (draft === null || status === 'saved')
    return (
      <button
        type="button"
        className="button button-secondary"
        onClick={() => {
          reset();
          setDraft(name);
        }}
      >
        <FormattedMessage id="collections.rename" />
      </button>
    );
  const taken = status === 'conflict' && conflictCode === 'COLLECTION_NAME_TAKEN';
  if (blocked && !taken)
    return (
      <div className="rating-recovery" role="alert">
        <p>
          <FormattedMessage
            id={
              retry
                ? 'collections.renameUnknown'
                : status === 'conflict'
                  ? 'collections.stale'
                  : 'collections.recheck'
            }
          />
        </p>
        {retry && (
          <button className="button" type="button" onClick={retry}>
            <FormattedMessage id="collections.retryRename" />
          </button>
        )}
        <button className="button button-secondary" type="button" onClick={() => void reload()}>
          <FormattedMessage id="collections.reloadOne" />
        </button>
      </div>
    );
  const { trimmed, invalid } = collectionName(draft);
  const disabled = busy || taken || invalid || trimmed === name;
  return (
    <>
      <form
        className="collection-form"
        autoComplete="off"
        onSubmit={(event) => {
          event.preventDefault();
          if (!disabled) submit((key) => ({ id, name: trimmed, etag, key }));
        }}
      >
        <div className="form-field">
          <label htmlFor="rename-collection">
            <FormattedMessage id="collections.name" />
          </label>
          <input
            id="rename-collection"
            required
            value={draft}
            disabled={busy}
            aria-invalid={invalid || taken}
            aria-describedby="rename-hint"
            onChange={(event) => {
              reset();
              setDraft(event.target.value);
            }}
          />
        </div>
        <button className="button" type="submit" disabled={disabled}>
          <FormattedMessage id="collections.saveName" />
        </button>
        <button
          className="button button-secondary"
          type="button"
          disabled={busy}
          onClick={() => {
            reset();
            setDraft(null);
          }}
        >
          <FormattedMessage id="collections.cancel" />
        </button>
        <div className="form-note" id="rename-hint">
          <FormattedMessage id="collections.hint" />
        </div>
      </form>
      {taken && (
        <p role="alert">
          <FormattedMessage id="collections.taken" />
        </p>
      )}
      {busy && (
        <p role="status">
          <FormattedMessage id="collections.busy" />
        </p>
      )}
    </>
  );
}
