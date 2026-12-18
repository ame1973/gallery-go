import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { FormattedMessage } from 'react-intl';
import { Link } from 'react-router';
import { APIError, validSessionActor } from '../auth/api';
import type { AuthenticatedUser } from '../auth/api';
import { sessionHintRevision } from '../auth/session-signal';
import { jobPath } from '../jobs/common';
import type { Source } from './api';
import { requestSourceScan } from './scan-api';

type Status = 'ready' | 'sending' | 'accepted' | 'uncertain' | 'changed' | 'unavailable';
const requestDeadline = 15_000;

export function ScanSource({
  actor,
  source,
}: {
  actor: AuthenticatedUser;
  source: Source | undefined;
}) {
  const client = useQueryClient();
  const [status, setStatus] = useState<Status>('ready');
  const [jobID, setJobID] = useState<string | null>(null);
  const active = useRef(true);
  const sending = useRef(false);
  const controller = useRef<AbortController | null>(null);

  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
      controller.current?.abort();
    };
  }, []);

  if (!source) return null;
  const permitted = actor.role === 'admin' && validSessionActor(actor);
  const configured = source.active && source.configured;

  async function start() {
    if (
      !source ||
      !permitted ||
      !configured ||
      sending.current ||
      (status !== 'ready' && status !== 'accepted')
    )
      return;
    let key: string;
    try {
      key = crypto.randomUUID();
    } catch {
      setStatus('unavailable');
      return;
    }
    const snapshot = source;
    const hint = sessionHintRevision();
    const isCurrent = () => {
      const user = client.getQueryData<AuthenticatedUser | null>(['auth', 'me']);
      const latest = client.getQueryData<Source>([
        actor.id,
        actor.scope_id,
        'admin-source',
        snapshot.id,
      ]);
      return (
        active.current &&
        sessionHintRevision() === hint &&
        user?.id === actor.id &&
        user.scope_id === actor.scope_id &&
        user.session_id === actor.session_id &&
        user.active &&
        user.role === 'admin' &&
        latest?.id === snapshot.id &&
        latest.config_version === snapshot.config_version &&
        latest.active &&
        latest.configured
      );
    };
    sending.current = true;
    setStatus('sending');
    const request = new AbortController();
    controller.current = request;
    let timer = 0;
    let cancel = () => {};
    const interrupted = new Promise<never>((_resolve, reject) => {
      cancel = () => reject(new APIError('SCAN_UNCERTAIN'));
      request.signal.addEventListener('abort', cancel, { once: true });
      timer = window.setTimeout(() => request.abort(), requestDeadline);
    });
    try {
      const id = await Promise.race([
        requestSourceScan(actor, snapshot.id, key, request.signal, isCurrent),
        interrupted,
      ]);
      if (!isCurrent()) {
        if (active.current) setStatus('changed');
        return;
      }
      setJobID(id);
      setStatus('accepted');
    } catch (error) {
      if (!active.current) return;
      if (
        !isCurrent() ||
        (error instanceof APIError &&
          ['WRITE_CONTEXT_MISMATCH', 'UNAUTHENTICATED', 'ADMIN_REQUIRED', 'CSRF_REJECTED'].includes(
            error.code,
          ))
      ) {
        setStatus('changed');
        void client.invalidateQueries({ queryKey: ['auth', 'me'], exact: true });
      } else if (error instanceof APIError && error.code === 'SCAN_SOURCE_UNAVAILABLE') {
        setStatus('unavailable');
      } else {
        setStatus('uncertain');
      }
    } finally {
      window.clearTimeout(timer);
      request.signal.removeEventListener('abort', cancel);
      if (controller.current === request) controller.current = null;
      sending.current = false;
    }
  }

  return (
    <section className="job-section" aria-labelledby="source-scan-title">
      <h2 id="source-scan-title">
        <FormattedMessage id="source.scanTitle" />
      </h2>
      <p>
        <FormattedMessage id="source.scanDescription" />
      </p>
      {status === 'sending' ? (
        <button className="button" disabled>
          <FormattedMessage id="source.scanSending" />
        </button>
      ) : status === 'accepted' && jobID ? (
        <div>
          <p role="status">
            <FormattedMessage id="source.scanAccepted" />{' '}
            <Link to={jobPath(jobID, null, null)}>
              <FormattedMessage id="source.scanJob" />
            </Link>
          </p>
          {permitted && configured ? (
            <>
              <p className="gallery-note">
                <FormattedMessage id="source.scanAgainNote" />
              </p>
              <button
                type="button"
                className="button button-secondary"
                onClick={() => void start()}
              >
                <FormattedMessage id="source.scanAgain" />
              </button>
            </>
          ) : (
            <p>
              <FormattedMessage
                id={permitted ? 'source.scanNotConfigured' : 'source.scanChanged'}
              />
            </p>
          )}
        </div>
      ) : status !== 'ready' ? (
        <p role="alert">
          <FormattedMessage
            id={
              status === 'changed'
                ? 'source.scanChanged'
                : status === 'unavailable'
                  ? 'source.scanUnavailable'
                  : 'source.scanUncertain'
            }
          />{' '}
          <Link to="/admin/jobs">
            <FormattedMessage id="source.scanJobs" />
          </Link>
        </p>
      ) : !permitted ? (
        <p role="alert">
          <FormattedMessage id="source.scanChanged" />
        </p>
      ) : !configured ? (
        <p>
          <FormattedMessage id="source.scanNotConfigured" />
        </p>
      ) : (
        <button className="button" onClick={() => void start()}>
          <FormattedMessage id="source.scanStart" />
        </button>
      )}
    </section>
  );
}
