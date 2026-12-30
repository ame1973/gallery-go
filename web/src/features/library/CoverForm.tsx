import { useEffect, useRef, useState } from 'react';
import { FormattedMessage } from 'react-intl';
import type { APIError, AuthenticatedUser } from '../auth/api';
import type { Media } from './api';
import { Preview } from './Preview';

export function CoverForm({
  user,
  items,
  preferred,
  busy,
  close,
  save,
  onAccessLost,
}: {
  user: AuthenticatedUser;
  items: Media[];
  preferred: string | null;
  busy: boolean;
  close: () => void;
  save: (item: Media | null) => void;
  onAccessLost: (error: APIError) => void;
}) {
  const select = useRef<HTMLSelectElement>(null);
  useEffect(() => select.current?.focus(), []);
  const [choice, setChoice] = useState('');
  const images = items.filter((item) => item.kind === 'image');
  const selected = images.find((item) => `image:${item.id}` === choice);
  const current = images.find((item) => item.id === preferred);
  const disabled = busy || (choice !== 'auto' && !selected);
  return (
    <form
      className="collection-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (!disabled) save(selected ?? null);
      }}
    >
      <div className="album-cover-choice">
        <label className="gallery-sort">
          <FormattedMessage id="cover.label" />
          <select
            ref={select}
            required
            value={choice}
            disabled={busy}
            aria-describedby="cover-hint"
            onChange={(event) => setChoice(event.target.value)}
          >
            <option value="" disabled>
              <FormattedMessage id="cover.choose" />
            </option>
            <option value="auto">
              <FormattedMessage id="cover.auto" />
            </option>
            {images.map((item, index) => (
              <option
                key={item.id}
                value={`image:${item.id}`}
              >{`${index + 1}. ${item.file_name}`}</option>
            ))}
          </select>
        </label>
        {current && (
          <p>
            <FormattedMessage
              id="cover.preferred"
              values={{ name: <bdi>{current.file_name}</bdi> }}
            />
          </p>
        )}
        {selected && (
          <Preview
            key={selected.id}
            user={user}
            mediaID={selected.id}
            revision={selected.revision}
            onAccessLost={onAccessLost}
          />
        )}
      </div>
      <p id="cover-hint" className="form-note">
        <FormattedMessage id="cover.hint" />
      </p>
      <button type="submit" className="button" disabled={disabled}>
        <FormattedMessage id="cover.save" />
      </button>
      <button type="button" className="button button-secondary" disabled={busy} onClick={close}>
        <FormattedMessage id="collections.cancel" />
      </button>
      {busy && (
        <p role="status">
          <FormattedMessage id="cover.saving" />
        </p>
      )}
    </form>
  );
}
