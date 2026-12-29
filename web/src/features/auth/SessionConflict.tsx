import { useLayoutEffect } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { FormattedMessage } from 'react-intl';

// Outside RequireSession: a later poll must not silently reopen the private route
// if a conflicting cookie expires. Only an explicit check reads the session again.
export function SessionConflict() {
  const client = useQueryClient();
  useLayoutEffect(() => {
    client.clear();
  }, [client]);
  return (
    <main>
      <h1>
        <FormattedMessage id="auth.cookieConflictTitle" />
      </h1>
      <p role="alert">
        <FormattedMessage id="auth.cookieConflict" />
      </p>
      <a className="text-link" href="/settings/security">
        <FormattedMessage id="auth.checkSession" />
      </a>
    </main>
  );
}
