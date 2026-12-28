import { useEffect, useState } from 'react';
import { FormattedMessage } from 'react-intl';
import { Link, useNavigate } from 'react-router';
import { checkLogout } from './api';
import { watchSessionHints } from './session-signal';

type Status = 'checking' | 'active' | 'conflict' | 'unknown';

export function LogoutCheck() {
  const navigate = useNavigate();
  const [status, setStatus] = useState<Status>('checking');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    const unwatch = watchSessionHints(() => {
      controller.abort();
      setStatus('checking');
      setAttempt((n) => n + 1);
    });
    void checkLogout(controller.signal).then(
      (result) => {
        if (controller.signal.aborted) return;
        if (result === 'absent') void navigate('/login', { replace: true });
        else setStatus(result);
      },
      () => {
        if (!controller.signal.aborted) setStatus('unknown');
      },
    );
    return () => {
      controller.abort();
      unwatch();
    };
  }, [attempt, navigate]);

  return (
    <main>
      <h1>
        <FormattedMessage id="auth.logoutCheck" />
      </h1>
      {status === 'checking' ? (
        <p role="status">
          <FormattedMessage id="auth.loading" />
        </p>
      ) : (
        <>
          <p role="alert">
            <FormattedMessage
              id={
                status === 'active'
                  ? 'auth.logoutActive'
                  : status === 'conflict'
                    ? 'auth.cookieConflict'
                    : 'auth.logoutUnknown'
              }
            />
          </p>
          {status === 'active' ? (
            <Link className="text-link" to="/settings/security" replace>
              <FormattedMessage id="auth.checkSession" />
            </Link>
          ) : (
            <button
              className="button"
              onClick={() => {
                setStatus('checking');
                setAttempt((n) => n + 1);
              }}
            >
              <FormattedMessage id="retry" />
            </button>
          )}
        </>
      )}
    </main>
  );
}
