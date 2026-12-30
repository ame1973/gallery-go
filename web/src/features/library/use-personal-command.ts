import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { APIError } from '../auth/api';
import type { AuthenticatedUser } from '../auth/api';
import { useSessionMasked } from '../auth/session-mask';

type Pending<C> = { command: C; startedAt: number; startedTick: number };
type Status =
  | 'ready'
  | 'saving'
  | 'refreshing'
  | 'saved'
  | 'uncertain'
  | 'conflict'
  | 'expired'
  | 'cannot-retry'
  | 'refresh-error';

// Keep an uncertain command only in memory and retry well inside the 24-hour receipt window.
const retryAge = 15 * 60 * 1000;
const requestTimeout = 15_000;

function expired(command: Pending<unknown>) {
  const wall = Date.now() - command.startedAt;
  const elapsed = performance.now() - command.startedTick;
  return wall < 0 || elapsed < 0 || wall >= retryAge || elapsed >= retryAge;
}

// Key the owning editor by account, scope, login and target resource.
export function usePersonalCommand<C>(
  user: AuthenticatedUser,
  write: (actor: AuthenticatedUser, command: C, signal: AbortSignal) => Promise<void>,
  refresh: () => Promise<boolean>,
  onAccessLost: (error: APIError) => void,
) {
  const [conflictCode, setConflictCode] = useState<string>();
  const masked = useSessionMasked();
  const client = useQueryClient();
  const [status, setStatus] = useState<Status>('ready');
  const [pending, setPending] = useState<Pending<C> | null>(null);
  const inFlight = useRef(false);
  const active = useRef(true);
  const controller = useRef<AbortController | null>(null);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
      controller.current?.abort();
    };
  }, []);

  function currentAccount() {
    const current = client.getQueryData<AuthenticatedUser | null>(['auth', 'me']);
    return (
      active.current &&
      current?.id === user.id &&
      current.scope_id === user.scope_id &&
      current.session_id === user.session_id
    );
  }

  async function readCurrent() {
    try {
      return await refresh();
    } catch {
      return false;
    }
  }

  async function reload() {
    if (inFlight.current || masked || !currentAccount()) return;
    inFlight.current = true;
    const previous = status;
    setStatus('refreshing');
    try {
      const ok = await readCurrent();
      if (!currentAccount()) return;
      if (ok) {
        setPending(null);
        setStatus('ready');
      } else {
        setStatus(pending ? previous : 'refresh-error');
      }
    } finally {
      inFlight.current = false;
    }
  }

  async function execute(attempt: Pending<C>) {
    if (inFlight.current || masked || !currentAccount()) return;
    if (expired(attempt)) {
      setStatus('expired');
      return;
    }
    inFlight.current = true;
    setPending(attempt);
    setStatus('saving');
    const request = new AbortController();
    controller.current = request;
    const timer = window.setTimeout(() => request.abort(), requestTimeout);
    try {
      try {
        await write(user, attempt.command, request.signal);
      } catch (error) {
        if (!currentAccount()) return;
        if (
          error instanceof APIError &&
          [
            'NOT_FOUND',
            'FORBIDDEN',
            'UNAUTHENTICATED',
            'WRITE_CONTEXT_MISMATCH',
            'CSRF_REJECTED',
          ].includes(error.code)
        ) {
          setPending(null);
          setStatus('ready');
          onAccessLost(
            error.code === 'CSRF_REJECTED' ? new APIError('WRITE_CONTEXT_MISMATCH') : error,
          );
        } else if (
          error instanceof APIError &&
          [
            'VERSION_CONFLICT',
            'COLLECTION_NAME_TAKEN',
            'INVALID_ALBUM_COVER',
            'TAG_NAME_TAKEN',
          ].includes(error.code)
        ) {
          setPending(null);
          setConflictCode(error.code);
          setStatus('conflict');
        } else if (error instanceof APIError && error.code === 'IDEMPOTENCY_CONFLICT') {
          setPending(null);
          setStatus('cannot-retry');
        } else {
          setStatus('uncertain');
        }
        return;
      } finally {
        window.clearTimeout(timer);
        controller.current = null;
      }
      if (!currentAccount()) return;
      setPending(null);
      setStatus('refreshing');
      const ok = await readCurrent();
      if (currentAccount()) setStatus(ok ? 'saved' : 'refresh-error');
    } finally {
      inFlight.current = false;
    }
  }

  function submit(create: (key: string) => C) {
    if (inFlight.current || masked || !currentAccount()) return;
    try {
      void execute({
        command: create(crypto.randomUUID()),
        startedAt: Date.now(),
        startedTick: performance.now(),
      });
    } catch {
      setStatus('cannot-retry');
    }
  }

  const busy = status === 'saving' || status === 'refreshing';
  const blocked = ['uncertain', 'conflict', 'expired', 'cannot-retry', 'refresh-error'].includes(
    status,
  );
  const retry = status === 'uncertain' && pending ? () => void execute(pending) : null;
  return {
    status,
    conflictCode,
    busy,
    blocked,
    submit,
    reload,
    retry,
    reset: () => setStatus('ready'),
  };
}
