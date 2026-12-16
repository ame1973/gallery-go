import { useQuery } from '@tanstack/react-query';
import { FormattedMessage } from 'react-intl';
import { Navigate, Outlet } from 'react-router';
import { currentUser } from './api';
import type { SessionHintStatus } from './use-session-hints';

export function RequireSession({
  externalStatus,
  retryExternal,
}: {
  externalStatus: SessionHintStatus;
  retryExternal: () => void;
}) {
  const user = useQuery({
    queryKey: ['auth', 'me'],
    queryFn: ({ signal }) => currentUser(signal),
    retry: false,
    staleTime: 0,
    networkMode: 'always',
    refetchInterval: 60_000,
  });
  // External changes and cached anonymous results require a fresh session read.
  if (
    externalStatus === 'refreshing' ||
    (externalStatus === 'idle' && (user.isPending || (user.data === null && user.isFetching)))
  )
    return (
      <main>
        <p role="status">
          <FormattedMessage id="auth.loading" />
        </p>
      </main>
    );
  if (externalStatus === 'error' || user.isError)
    return (
      <main>
        <p role="alert">
          <FormattedMessage id="auth.networkError" />
        </p>
        <button
          className="button"
          onClick={() => {
            if (externalStatus === 'error') retryExternal();
            else void user.refetch();
          }}
        >
          <FormattedMessage id="retry" />
        </button>
      </main>
    );
  if (!user.data) return <Navigate to="/login" replace />;
  return <Outlet context={user.data} />;
}
