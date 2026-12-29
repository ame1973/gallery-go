import { useQuery } from '@tanstack/react-query';
import { useLayoutEffect, useState } from 'react';
import { flushSync } from 'react-dom';
import { FormattedMessage } from 'react-intl';
import { Navigate, Outlet, useLocation } from 'react-router';
import { APIError, currentUser, validSessionActor } from './api';
import type { SessionActor } from './api';
import { useHistoryLogin } from './history-login';
import { SessionMasked } from './session-mask';
import { requestSessionRevalidation } from './session-signal';
import type { SessionHintStatus } from './use-session-hints';

type ReturnCheck = {
  phase: 'suspended' | 'hidden' | 'checking' | 'verify' | 'failed';
  actor: SessionActor | null;
};

function matches(actor: SessionActor | null, current: SessionActor | null | undefined) {
  return (
    actor &&
    current &&
    validSessionActor(actor) &&
    validSessionActor(current) &&
    actor.id === current.id &&
    actor.session_id === current.session_id &&
    actor.scope_id === current.scope_id
  );
}

export function RequireSession({
  externalStatus,
  retryExternal,
}: {
  externalStatus: SessionHintStatus;
  retryExternal: () => void;
}) {
  const { pathname } = useLocation();
  // Account security is the explicit destination for inspecting the current login.
  const pinLogin = !/^\/settings\/security\/*$/i.test(pathname);
  const [restore, setRestore] = useState<ReturnCheck | null>(null);
  const [pageLogin, setPageLogin] = useState<
    Pick<SessionActor, 'id' | 'session_id'> | 'changed' | null
  >(null);
  const masked = restore?.phase === 'hidden' || restore?.phase === 'checking';
  const user = useQuery({
    queryKey: ['auth', 'me'],
    queryFn: ({ signal }) => currentUser(signal),
    retry: false,
    staleTime: 0,
    networkMode: 'always',
    refetchInterval: 60_000,
    refetchOnWindowFocus: !masked,
  });
  const { data, refetch } = user;
  const replaced =
    pinLogin &&
    data &&
    (!validSessionActor(data) ||
      pageLogin === 'changed' ||
      (pageLogin && (pageLogin.id !== data.id || pageLogin.session_id !== data.session_id)));
  const entryMatches = useHistoryLogin(pinLogin && data && !replaced ? data : null);
  useLayoutEffect(() => {
    const actor = restore ? restore.actor : (data ?? null);
    const transition = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      const hidden = event.type === 'pagehide';
      // A persisted transition must remove the view, even if tab masking started first.
      flushSync(() => {
        setRestore({ phase: hidden ? 'suspended' : 'verify', actor });
        if (!hidden) requestSessionRevalidation();
      });
    };
    const visibility = () => {
      if (!masked && (!pinLogin || restore || !actor)) return;
      if (document.visibilityState === 'hidden') {
        flushSync(() => setRestore({ phase: 'hidden', actor }));
      } else if (restore?.phase === 'hidden') {
        const check: ReturnCheck = { phase: 'checking', actor };
        flushSync(() => setRestore(check));
        // Only this return may release its mask. A later hide or history
        // transition supersedes even a read that ignores cancellation.
        void refetch({ throwOnError: true }).then(
          () => setRestore((prior) => (prior === check ? { phase: 'verify', actor } : prior)),
          () => setRestore((prior) => (prior === check ? { phase: 'failed', actor } : prior)),
        );
      }
    };
    document.addEventListener('visibilitychange', visibility);
    window.addEventListener('pagehide', transition);
    window.addEventListener('pageshow', transition);
    return () => {
      document.removeEventListener('visibilitychange', visibility);
      window.removeEventListener('pagehide', transition);
      window.removeEventListener('pageshow', transition);
    };
  }, [data, pinLogin, masked, refetch, restore]);
  if (user.error instanceof APIError && user.error.code === 'SESSION_COOKIE_CONFLICT')
    return <Navigate to="/login/conflict" replace />;
  const loading = (
    <main>
      <p role="status">
        <FormattedMessage id="auth.loading" />
      </p>
    </main>
  );
  if (
    (masked && !pinLogin) ||
    restore?.phase === 'suspended' ||
    externalStatus === 'refreshing' ||
    (externalStatus === 'idle' &&
      (user.isPending || ((restore?.phase === 'verify' || data === null) && user.isFetching)))
  )
    return loading;
  if (externalStatus === 'error' || user.isError || restore?.phase === 'failed')
    return (
      <main>
        <p role="alert">
          <FormattedMessage id="auth.networkError" />
        </p>
        <button
          className="button"
          onClick={() => {
            if (restore) setRestore({ ...restore, phase: 'verify' });
            if (externalStatus === 'error') retryExternal();
            else if (restore) requestSessionRevalidation();
            else void user.refetch();
          }}
        >
          <FormattedMessage id="retry" />
        </button>
      </main>
    );
  if (!data) return <Navigate to="/login" replace />;
  // Keep the first login across refreshes, including a hint that temporarily
  // removes the outlet. A replacement must never mount its own private reads.
  const changed = replaced || entryMatches === false;
  if (changed && pageLogin !== 'changed') setPageLogin('changed');
  if (changed || (restore && !matches(restore.actor, data))) {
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
  if (restore?.phase === 'verify') setRestore(null);
  if (!pinLogin && pageLogin) setPageLogin(null);
  if (pinLogin && !pageLogin) setPageLogin({ id: data.id, session_id: data.session_id });
  if (!pinLogin) return <Outlet context={data} />;
  if (entryMatches === null) return loading;
  // Preserve drafts and uncertain rating retries without exposing them during verification.
  return (
    <SessionMasked value={masked}>
      {masked && loading}
      <div hidden={masked} className={masked ? undefined : 'contents'}>
        <Outlet context={data} />
      </div>
    </SessionMasked>
  );
}
