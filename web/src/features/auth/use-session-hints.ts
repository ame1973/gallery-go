import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { watchSessionHints } from './session-signal';

export type SessionHintStatus = 'idle' | 'refreshing' | 'error';

export function useSessionHints() {
  const client = useQueryClient();
  const [status, setStatus] = useState<SessionHintStatus>('idle');
  const retry = useRef<() => void>(() => {});

  useEffect(() => {
    let active = true;
    let generation = 0;
    const refresh = () => {
      const current = ++generation;
      setStatus('refreshing');
      void (async () => {
        await client.cancelQueries();
        if (!active || current !== generation) return;
        client.removeQueries({
          predicate: (query) =>
            query.queryKey.length !== 2 ||
            query.queryKey[0] !== 'auth' ||
            query.queryKey[1] !== 'me',
        });
        // Clear inactive cached identities too; a later protected route must
        // wait for a server read instead of displaying the pre-hint account.
        await client.resetQueries({ queryKey: ['auth', 'me'], exact: true });
      })().then(
        () => {
          if (active && current === generation) setStatus('idle');
        },
        () => {
          if (active && current === generation) setStatus('error');
        },
      );
    };
    retry.current = refresh;
    const unwatch = watchSessionHints(refresh);
    return () => {
      active = false;
      generation++;
      retry.current = () => {};
      unwatch();
    };
  }, [client]);

  return { status, retry: () => retry.current() };
}
