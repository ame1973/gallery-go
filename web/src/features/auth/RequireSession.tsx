import { useQuery } from '@tanstack/react-query';
import { useLayoutEffect, useState } from 'react';
import { flushSync } from 'react-dom';
import { FormattedMessage } from 'react-intl';
import { Navigate, Outlet } from 'react-router';
import { currentUser, validSessionActor } from './api';
import type { SessionActor } from './api';
import { requestSessionRevalidation } from './session-signal';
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
  const [restore, setRestore] = useState<{ hidden: boolean; actor: SessionActor | null } | null>(
    null,
  );
  useLayoutEffect(() => {
    const transition = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      const hidden = event.type === 'pagehide';
      // Remove private DOM before the browser can freeze it. Keep the original
      // actor even if a cross-tab hint updates the query during suspension.
      flushSync(() => {
        setRestore((prior) => ({ hidden, actor: prior ? prior.actor : (user.data ?? null) }));
        if (!hidden) requestSessionRevalidation();
      });
    };
    window.addEventListener('pagehide', transition);
    window.addEventListener('pageshow', transition);
    return () => {
      window.removeEventListener('pagehide', transition);
      window.removeEventListener('pageshow', transition);
    };
  }, [user.data]);
  // External changes and cached anonymous results require a fresh session read.
  if (
    restore?.hidden ||
    externalStatus === 'refreshing' ||
    (externalStatus === 'idle' &&
      (user.isPending || ((restore || user.data === null) && user.isFetching)))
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
  if (restore) {
    const { actor } = restore;
    if (
      !actor ||
      !validSessionActor(actor) ||
      !validSessionActor(user.data) ||
      actor.id !== user.data.id ||
      actor.session_id !== user.data.session_id ||
      actor.scope_id !== user.data.scope_id
    ) {
      return (
        <main>
          <p role="alert">
            <FormattedMessage id="auth.readContextChanged" />
          </p>
          <a className="text-link" href="/settings/security">
            <FormattedMessage id="auth.checkSession" />
          </a>
        </main>
      );
    }
    setRestore(null);
  }
  return <Outlet context={user.data} />;
}
