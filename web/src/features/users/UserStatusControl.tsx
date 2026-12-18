import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import * as AlertDialog from '@radix-ui/react-alert-dialog';
import { FormattedMessage } from 'react-intl';
import { APIError, validSessionActor } from '../auth/api';
import type { AuthenticatedUser } from '../auth/api';
import { sessionHintRevision } from '../auth/session-signal';
import type { UserDetail } from './api';
import { setRegularAccountActive } from './status-api';

type Status = 'ready' | 'sending' | 'success' | 'conflict' | 'changed' | 'uncertain';
type Confirmation = { snapshot: UserDetail; hint: number };
const deadline = 15_000;

export function UserStatusControl({
  actor,
  account,
  refresh,
  focusPage,
  onBusyChange,
}: {
  actor: AuthenticatedUser;
  account: UserDetail;
  refresh: () => void;
  focusPage: () => void;
  onBusyChange: (busy: boolean) => void;
}) {
  const client = useQueryClient();
  const [status, setStatus] = useState<Status>('ready');
  const [completed, setCompleted] = useState<{ active: boolean; version: number } | null>(null);
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const active = useRef(true);
  const sending = useRef(false);
  const controller = useRef<AbortController | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const detailKey = [actor.id, actor.scope_id, 'admin-user', account.id] as const;
  const permitted =
    actor.role === 'admin' &&
    validSessionActor(actor) &&
    account.role === 'user' &&
    account.id !== actor.id &&
    account.version < Number.MAX_SAFE_INTEGER &&
    account.etag === `"user:${account.id}:${account.version}"`;

  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
      controller.current?.abort();
      onBusyChange(false);
    };
  }, [onBusyChange]);

  async function submit(selected: Confirmation) {
    if (!permitted || sending.current || status !== 'ready') return;
    const isCurrent = () => {
      const user = client.getQueryData<AuthenticatedUser | null>(['auth', 'me']);
      return (
        active.current &&
        sessionHintRevision() === selected.hint &&
        user?.id === actor.id &&
        user.scope_id === actor.scope_id &&
        user.session_id === actor.session_id &&
        user.active &&
        user.role === 'admin' &&
        client.getQueryState(detailKey)?.fetchStatus === 'idle' &&
        client.getQueryData(detailKey) === selected.snapshot
      );
    };
    if (!isCurrent()) {
      setStatus('changed');
      void client.invalidateQueries({ queryKey: ['auth', 'me'], exact: true });
      return;
    }
    sending.current = true;
    onBusyChange(true);
    setStatus('sending');
    const request = new AbortController();
    controller.current = request;
    let timer = 0;
    let cancel = () => {};
    const interrupted = new Promise<never>((_resolve, reject) => {
      cancel = () => reject(new APIError('USER_STATUS_UNCERTAIN'));
      request.signal.addEventListener('abort', cancel, { once: true });
      timer = window.setTimeout(() => request.abort(), deadline);
    });
    try {
      const updated = await Promise.race([
        setRegularAccountActive(actor, selected.snapshot, request.signal, isCurrent),
        interrupted,
      ]);
      if (!isCurrent()) {
        if (active.current) setStatus('changed');
        return;
      }
      client.setQueryData(detailKey, updated);
      void client.invalidateQueries({ queryKey: [actor.id, actor.scope_id, 'admin-users'] });
      setCompleted({ active: updated.active, version: updated.version });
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
    <div className="account-status-control">
      {status === 'success' && (
        <p role="status">
          <FormattedMessage
            id={
              completed?.version !== account.version || completed.active !== account.active
                ? 'users.statusUpdatedElsewhere'
                : completed.active
                  ? 'users.enabledSuccess'
                  : 'users.disabledSuccess'
            }
          />
        </p>
      )}
      {status === 'sending' && (
        <p role="status">
          <FormattedMessage id="users.statusSending" />
        </p>
      )}
      {status === 'conflict' || status === 'changed' || status === 'uncertain' ? (
        <div role="alert">
          <p>
            <FormattedMessage
              id={
                status === 'conflict'
                  ? 'users.statusConflict'
                  : status === 'changed'
                    ? 'users.statusChanged'
                    : 'users.statusUncertain'
              }
            />
          </p>
          <button type="button" className="button button-secondary" onClick={refresh}>
            <FormattedMessage id="users.refresh" />
          </button>
        </div>
      ) : (
        <>
          {!permitted && (
            <p role="alert">
              <FormattedMessage id="users.statusUnavailable" />
            </p>
          )}
          <AlertDialog.Root
            open={confirmation !== null}
            onOpenChange={(open) => {
              if (!open) setConfirmation(null);
            }}
          >
            <AlertDialog.Trigger asChild>
              <button
                ref={trigger}
                type="button"
                className="button button-secondary"
                disabled={!permitted || (status !== 'ready' && status !== 'success')}
                onClick={() => {
                  setStatus('ready');
                  setConfirmation({ snapshot: account, hint: sessionHintRevision() });
                }}
              >
                <FormattedMessage
                  id={account.active ? 'users.disableAction' : 'users.enableAction'}
                />
              </button>
            </AlertDialog.Trigger>
            <AlertDialog.Portal>
              <AlertDialog.Overlay className="dialog-overlay" />
              <AlertDialog.Content
                className="dialog-content"
                onCloseAutoFocus={(event) => {
                  event.preventDefault();
                  if (trigger.current?.isConnected && !trigger.current.disabled)
                    trigger.current.focus();
                  else focusPage();
                }}
              >
                <AlertDialog.Title>
                  <FormattedMessage
                    id={confirmation?.snapshot.active ? 'users.disableTitle' : 'users.enableTitle'}
                  />
                </AlertDialog.Title>
                <AlertDialog.Description className="access-identifiers">
                  <FormattedMessage
                    id={
                      confirmation?.snapshot.active ? 'users.disableWarning' : 'users.enableWarning'
                    }
                    values={{
                      username: confirmation?.snapshot.username ?? '',
                      userID: confirmation?.snapshot.id ?? '',
                    }}
                  />
                </AlertDialog.Description>
                <div className="dialog-actions">
                  <AlertDialog.Cancel asChild>
                    <button type="button" className="button button-secondary">
                      <FormattedMessage id="auth.cancel" />
                    </button>
                  </AlertDialog.Cancel>
                  <button
                    type="button"
                    className="button"
                    onClick={() => {
                      const selected = confirmation;
                      setConfirmation(null);
                      if (selected) void submit(selected);
                    }}
                  >
                    <FormattedMessage
                      id={
                        confirmation?.snapshot.active
                          ? 'users.disableConfirm'
                          : 'users.enableConfirm'
                      }
                    />
                  </button>
                </div>
              </AlertDialog.Content>
            </AlertDialog.Portal>
          </AlertDialog.Root>
        </>
      )}
    </div>
  );
}
