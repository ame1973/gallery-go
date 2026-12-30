import { useQuery } from '@tanstack/react-query';
import { FormattedMessage, useIntl } from 'react-intl';
import type { AuthenticatedUser } from '../auth/api';
import { useSessionMasked } from '../auth/session-mask';
import { listSearchSources } from './api';
import { useRevalidateReadIdentity } from './common';

// Only null means all sources. An empty ID requires an explicit choice.
export type SourceChoice = { cursor?: string; id: string } | null;

export function useSearchSources(user: AuthenticatedUser, choice: SourceChoice) {
  const masked = useSessionMasked();
  const cursor = choice?.cursor;
  const query = useQuery({
    queryKey: [user.id, user.scope_id, user.session_id, 'searchSources', cursor],
    queryFn: ({ signal }) => listSearchSources(user, cursor, signal),
    enabled: !masked && choice !== null,
    gcTime: 0,
    retry: false,
    networkMode: 'always',
  });
  useRevalidateReadIdentity(query.error);
  const page = !masked && query.isSuccess && !query.isFetching ? query.data : undefined;
  return {
    page,
    ready: choice === null || !!page?.items.some((item) => item.id === choice.id),
    failed: query.isError && !query.isFetching,
    retry: () => void query.refetch(),
  };
}

export function SearchSourceFilter({
  choice,
  sources,
  onChange,
}: {
  choice: SourceChoice;
  sources: ReturnType<typeof useSearchSources>;
  onChange: (choice: SourceChoice) => void;
}) {
  const intl = useIntl();
  const { page, ready, failed, retry } = sources;
  const next = page?.has_more && page.next_cursor;
  return (
    <>
      <label className="search-source-toggle">
        <input
          type="checkbox"
          checked={choice !== null}
          onChange={(event) => onChange(event.target.checked ? { id: '' } : null)}
        />
        <FormattedMessage id="search.bySource" />
      </label>
      {choice &&
        (failed ? (
          <div role="alert">
            <FormattedMessage id="library.requestError" />{' '}
            <button type="button" className="button button-secondary" onClick={retry}>
              <FormattedMessage id="library.refresh" />
            </button>
          </div>
        ) : !page ? (
          <span role="status">
            <FormattedMessage id="search.loadingSources" />
          </span>
        ) : (
          <>
            {page.items.length === 0 ? (
              <span role="status">
                <FormattedMessage id="search.noSources" />
              </span>
            ) : (
              <label className="gallery-sort search-source-choice">
                <span>
                  <FormattedMessage id="search.source" />
                </span>
                <select
                  required
                  value={ready ? choice.id : ''}
                  onChange={(event) => onChange({ ...choice, id: event.target.value })}
                >
                  <option value="">{intl.formatMessage({ id: 'search.chooseSource' })}</option>
                  {page.items.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.library_name} · {item.example_title} ({item.id})
                    </option>
                  ))}
                </select>
              </label>
            )}
            {choice.cursor && (
              <button
                type="button"
                className="button button-secondary"
                onClick={() => onChange({ id: '' })}
              >
                <FormattedMessage id="search.firstSources" />
              </button>
            )}
            {next && (
              <button
                type="button"
                className="button button-secondary"
                onClick={() => onChange({ cursor: next, id: '' })}
              >
                <FormattedMessage id="search.moreSources" />
              </button>
            )}
          </>
        ))}
    </>
  );
}
