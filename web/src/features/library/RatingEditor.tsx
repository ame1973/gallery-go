import { useId, useState } from 'react';
import { usePersonalCommand } from './use-personal-command';
import type { UseQueryResult } from '@tanstack/react-query';
import { FormattedMessage, useIntl } from 'react-intl';
import type { APIError, AuthenticatedUser } from '../auth/api';
import { saveRating } from './api';
import type { Album, RatingSnapshot } from './api';

export function RatingEditor({
  album,
  user,
  rating,
  average,
  onAccessLost,
}: {
  album: Album;
  user: AuthenticatedUser;
  rating: UseQueryResult<RatingSnapshot, Error>;
  average: UseQueryResult<Album, Error>;
  onAccessLost: (error: APIError) => void;
}) {
  const intl = useIntl();
  const { status, busy, blocked, submit, reload, retry, reset } = usePersonalCommand(
    user,
    saveRating,
    refresh,
    onAccessLost,
  );

  async function refresh() {
    const [personal, shared] = await Promise.all([rating.refetch(), average.refetch()]);
    return personal.isSuccess && shared.isSuccess;
  }

  function save(value: number | null) {
    const snapshot = rating.data;
    if (!snapshot) return;
    submit((key) => ({ albumID: album.id, rating: value, etag: snapshot.etag, key }));
  }

  const displayed = average.data && average.data.version >= album.version ? average.data : album;
  const message = {
    uncertain: 'rating.uncertain',
    conflict: 'rating.conflict',
    expired: 'rating.expired',
    'cannot-retry': 'rating.cannotRetry',
    'refresh-error': 'rating.refreshError',
  } as const;

  return (
    <section className="rating-panel" aria-labelledby="rating-heading">
      <h2 id="rating-heading">
        <FormattedMessage id="rating.sectionTitle" />
      </h2>
      <p>
        <FormattedMessage id="rating.description" />
      </p>
      {average.isFetching ? (
        <p role="status">
          <FormattedMessage id="rating.averageLoading" />
        </p>
      ) : average.isError ? (
        <p role="alert">
          <FormattedMessage id="rating.averageError" />
        </p>
      ) : (
        <p>
          {displayed.rating_avg === null ? (
            <FormattedMessage id="rating.noAverage" />
          ) : (
            <FormattedMessage
              id="rating.average"
              values={{
                average: intl.formatNumber(displayed.rating_avg, { maximumFractionDigits: 2 }),
              }}
            />
          )}
        </p>
      )}
      {busy && (
        <p role="status">
          <FormattedMessage id={status === 'saving' ? 'rating.saving' : 'rating.refreshing'} />
        </p>
      )}
      {status === 'saved' && (
        <p role="status">
          <FormattedMessage id="rating.saved" />
        </p>
      )}
      {blocked ? (
        <div className="rating-recovery" role="alert">
          <p>
            <FormattedMessage id={message[status as keyof typeof message]} />
          </p>
          {retry && (
            <button className="button" type="button" onClick={retry}>
              <FormattedMessage id="rating.retry" />
            </button>
          )}
          <button className="button button-secondary" type="button" onClick={() => void reload()}>
            <FormattedMessage id="rating.reload" />
          </button>
        </div>
      ) : rating.isPending || (rating.isFetching && !rating.data) ? (
        <p role="status">
          <FormattedMessage id="rating.loading" />
        </p>
      ) : rating.isError || !rating.data ? (
        <div className="rating-recovery" role="alert">
          <p>
            <FormattedMessage id="rating.loadError" />
          </p>
          <button className="button button-secondary" type="button" onClick={() => void reload()}>
            <FormattedMessage id="rating.reload" />
          </button>
        </div>
      ) : (
        <>
          {rating.isFetching && (
            <p role="status">
              <FormattedMessage id="rating.loading" />
            </p>
          )}
          {/* Preserve a draft only while its personal version still matches. */}
          <div hidden={rating.isFetching}>
            <RatingForm
              key={rating.data.etag}
              snapshot={rating.data}
              disabled={busy || rating.isFetching}
              onEdit={reset}
              onSave={save}
            />
          </div>
        </>
      )}
    </section>
  );
}

function RatingForm({
  snapshot,
  disabled,
  onEdit,
  onSave,
}: {
  snapshot: RatingSnapshot;
  disabled: boolean;
  onEdit: () => void;
  onSave: (value: number | null) => void;
}) {
  const name = useId();
  const [value, setValue] = useState<number | null>(snapshot.value.rating);
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        if (!disabled) onSave(value);
      }}
    >
      <fieldset className="rating-fieldset" disabled={disabled}>
        <legend>
          <FormattedMessage id="rating.title" />
        </legend>
        <div className="rating-choices">
          {[null, 1, 2, 3, 4, 5].map((choice) => (
            <label className="rating-choice" key={choice ?? 'none'}>
              <input
                type="radio"
                name={name}
                checked={value === choice}
                onChange={() => {
                  setValue(choice);
                  onEdit();
                }}
              />
              {choice === null ? (
                <FormattedMessage id="rating.none" />
              ) : (
                <FormattedMessage id="rating.stars" values={{ count: choice }} />
              )}
            </label>
          ))}
        </div>
        <button className="button" type="submit" disabled={value === snapshot.value.rating}>
          <FormattedMessage id="rating.save" />
        </button>
      </fieldset>
    </form>
  );
}
