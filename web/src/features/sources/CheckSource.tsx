import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { FormattedMessage } from 'react-intl';
import { APIError, validSessionActor } from '../auth/api';
import type { AuthenticatedUser } from '../auth/api';
import { sessionHintRevision } from '../auth/session-signal';
import type { SourceDetail } from './api';
import { checkSource } from './check-api';

type Status = 'ready' | 'sending' | 'success' | 'conflict' | 'changed' | 'uncertain';
const deadline = 15_000;

export function CheckSource({
  actor,
  source,
  refresh,
  onBusyChange,
}: {
  actor: AuthenticatedUser;
  source: SourceDetail;
  refresh: () => void;
  onBusyChange: (busy: boolean) => void;
}) {
  const client = useQueryClient();
  const [status, setStatus] = useState<Status>('ready');
  const active = useRef(true);
  const sending = useRef(false);
  const controller = useRef<AbortController | null>(null);
  const detailKey = [actor.id, actor.scope_id, 'admin-source', source.id] as const;
  const permitted =
    actor.role === 'admin' &&
    validSessionActor(actor) &&
    source.version < Number.MAX_SAFE_INTEGER &&
    source.etag === `"source:${source.id}:${source.version}"`;

  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
      controller.current?.abort();
      onBusyChange(false);
    };
  }, [onBusyChange]);

  async function submit() {
    if (!permitted || sending.current || (status !== 'ready' && status !== 'success')) return;
    let key: string;
    try {
      key = crypto.randomUUID();
    } catch {
      setStatus('uncertain');
      return;
    }
    const snapshot = source;
    const hint = sessionHintRevision();
    const isCurrent = () => {
      const user = client.getQueryData<AuthenticatedUser | null>(['auth', 'me']);
      const detail = client.getQueryState(detailKey);
      return (
        active.current &&
        sessionHintRevision() === hint &&
        user?.id === actor.id &&
        user.scope_id === actor.scope_id &&
        user.session_id === actor.session_id &&
        user.active &&
        user.role === 'admin' &&
        detail?.status === 'success' &&
        detail.fetchStatus === 'idle' &&
        client.getQueryData(detailKey) === snapshot
      );
    };
    sending.current = true;
    onBusyChange(true);
    setStatus('sending');
    const request = new AbortController();
    controller.current = request;
    let timer = 0;
    let cancel = () => {};
    const interrupted = new Promise<never>((_resolve, reject) => {
      cancel = () => reject(new APIError('SOURCE_CHECK_UNCERTAIN'));
      request.signal.addEventListener('abort', cancel, { once: true });
      timer = window.setTimeout(() => request.abort(), deadline);
    });
    try {
      const checked = await Promise.race([
        checkSource(actor, snapshot, key, request.signal, isCurrent),
        interrupted,
      ]);
      if (!isCurrent()) {
        if (active.current) setStatus('changed');
        return;
      }
      client.setQueryData(detailKey, checked);
      void client.invalidateQueries({ queryKey: [actor.id, actor.scope_id, 'admin-sources'] });
      setStatus('success');
    } catch (error) {
      if (!active.current) return;
      if (
        !isCurrent() ||
        (error instanceof APIError &&
          [
            'WRITE_CONTEXT_MISMATCH',
            'UNAUTHENTICATED',
            'ADMIN_REQUIRED',
            'CSRF_REJECTED',
            'ORIGIN_REJECTED',
          ].includes(error.code))
      ) {
        setStatus('changed');
        void client.invalidateQueries({ queryKey: ['auth', 'me'], exact: true });
      } else if (error instanceof APIError && error.code === 'VERSION_CONFLICT') {
        setStatus('conflict');
      } else {
        setStatus('uncertain');
      }
    } finally {
      window.clearTimeout(timer);
      request.signal.removeEventListener('abort', cancel);
      if (controller.current === request) controller.current = null;
      sending.current = false;
      if (active.current) onBusyChange(false);
    }
  }

  return (
    <section className="job-section" aria-labelledby="source-check-title">
      <h2 id="source-check-title">
        <FormattedMessage id="source.checkTitle" />
      </h2>
      <p>
        <FormattedMessage id="source.checkDescription" />
      </p>
      {status === 'success' && (
        <p role="status">
          <FormattedMessage id="source.checkComplete" />
        </p>
      )}
      {status === 'conflict' || status === 'changed' || status === 'uncertain' ? (
        <div role="alert">
          <p>
            <FormattedMessage
              id={
                status === 'conflict'
                  ? 'source.checkConflict'
                  : status === 'changed'
                    ? 'source.checkChanged'
                    : 'source.checkUncertain'
              }
            />
          </p>
          <button type="button" className="button button-secondary" onClick={refresh}>
            <FormattedMessage id="source.refresh" />
          </button>
        </div>
      ) : !permitted ? (
        <p role="alert">
          <FormattedMessage id="source.checkUnavailable" />
        </p>
      ) : (
        <button
          type="button"
          className="button button-secondary"
          disabled={status === 'sending'}
          onClick={() => void submit()}
        >
          <FormattedMessage
            id={status === 'sending' ? 'source.checkSending' : 'source.checkAction'}
          />
        </button>
      )}
    </section>
  );
}
