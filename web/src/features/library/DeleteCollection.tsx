import { useEffect, useRef, useState } from 'react';
import * as AlertDialog from '@radix-ui/react-alert-dialog';
import { useQueryClient } from '@tanstack/react-query';
import { FormattedMessage } from 'react-intl';
import { useNavigate } from 'react-router';
import { APIError } from '../auth/api';
import type { AuthenticatedUser } from '../auth/api';
import { sessionHintRevision } from '../auth/session-signal';
import { deleteCollection, previewCollectionDeletion } from './api';
import type { DeleteChoice, DeletePreview } from './api';

type Step =
  'closed' | 'choose' | 'loading' | 'review' | 'sending' | 'failed' | 'changed' | 'unknown';

// Unmount on a hidden page, revalidation or changed collection snapshot. A
// confirmation is local to this dialog; it never enters the query cache.
export function DeleteCollection({
  user,
  id,
  name,
  etag,
  onAccessLost,
}: {
  user: AuthenticatedUser;
  id: string;
  name: string;
  etag: string;
  onAccessLost: (error: APIError) => void;
}) {
  const client = useQueryClient();
  const navigate = useNavigate();
  const [step, setStep] = useState<Step>('closed');
  const [choice, setChoice] = useState<DeleteChoice | null>(null);
  const [preview, setPreview] = useState<DeletePreview | null>(null);
  const request = useRef<AbortController | null>(null);
  const hint = useRef(sessionHintRevision());
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(
    () => () => {
      request.current?.abort();
      request.current = null;
    },
    [],
  );
  useEffect(() => {
    if (step === 'review') cancel.current?.focus();
  }, [step]);

  function current() {
    const actor = client.getQueryData<AuthenticatedUser>(['auth', 'me']);
    const key = [user.id, user.scope_id, 'favorite-collection', id];
    const folder = client.getQueryData<{ etag: string; name: string }>(key);
    return (
      actor?.active === true &&
      actor.id === user.id &&
      actor.scope_id === user.scope_id &&
      actor.session_id === user.session_id &&
      hint.current === sessionHintRevision() &&
      client.getQueryState(key)?.fetchStatus === 'idle' &&
      folder?.etag === etag &&
      folder.name === name
    );
  }
  function changeOpen(open: boolean) {
    if (step === 'sending') return;
    request.current?.abort();
    request.current = null;
    setChoice(null);
    setPreview(null);
    if (open) hint.current = sessionHintRevision();
    setStep(open ? 'choose' : 'closed');
  }
  async function run() {
    if (request.current || !choice || (step !== 'choose' && step !== 'review')) return;
    if (!current()) {
      onAccessLost(new APIError('WRITE_CONTEXT_MISMATCH'));
      return;
    }
    const deleting = step === 'review';
    if (deleting && preview?.action !== choice) return;
    const controller = new AbortController();
    request.current = controller;
    const isCurrent = () =>
      request.current === controller && !controller.signal.aborted && current();
    setStep(deleting ? 'sending' : 'loading');
    setPreview(null);
    const timer = window.setTimeout(() => {
      if (request.current !== controller) return;
      request.current = null;
      controller.abort();
      setStep(deleting ? 'unknown' : 'failed');
    }, 15000);
    try {
      if (deleting && preview) {
        await deleteCollection(user, id, etag, preview, controller.signal, isCurrent);
        if (isCurrent()) void navigate('/collections', { replace: true });
        else if (!controller.signal.aborted) onAccessLost(new APIError('WRITE_CONTEXT_MISMATCH'));
      } else {
        const result = await previewCollectionDeletion(user, id, choice, controller.signal);
        if (controller.signal.aborted) return;
        if (!isCurrent()) {
          onAccessLost(new APIError('WRITE_CONTEXT_MISMATCH'));
          return;
        }
        setPreview(result);
        setStep('review');
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      if (!isCurrent()) onAccessLost(new APIError('WRITE_CONTEXT_MISMATCH'));
      else if (
        error instanceof APIError &&
        [
          'UNAUTHENTICATED',
          'FORBIDDEN',
          'CSRF_REJECTED',
          'READ_CONTEXT_MISMATCH',
          'WRITE_CONTEXT_MISMATCH',
          'NOT_FOUND',
        ].includes(error.code)
      )
        onAccessLost(error);
      else if (error instanceof APIError && error.code === 'VERSION_CONFLICT') setStep('changed');
      else setStep(deleting ? 'unknown' : 'failed');
    } finally {
      window.clearTimeout(timer);
      if (request.current === controller) request.current = null;
    }
  }
  const error =
    step === 'failed'
      ? 'collections.previewFailed'
      : step === 'changed'
        ? 'collections.deleteChanged'
        : step === 'unknown'
          ? 'collections.deleteUnknown'
          : null;
  return (
    <AlertDialog.Root open={step !== 'closed'} onOpenChange={changeOpen}>
      <AlertDialog.Trigger asChild>
        <button type="button" className="button button-secondary">
          <FormattedMessage id="collections.delete" />
        </button>
      </AlertDialog.Trigger>
      <AlertDialog.Portal>
        <AlertDialog.Overlay className="dialog-overlay" />
        <AlertDialog.Content className="dialog-content collection-deletion">
          <AlertDialog.Title>
            <FormattedMessage id="collections.delete" />
          </AlertDialog.Title>
          <AlertDialog.Description>
            <FormattedMessage id="collections.warning" values={{ name: <bdi>{name}</bdi> }} />
          </AlertDialog.Description>
          {step === 'choose' &&
            (['move_to_default', 'remove_favorites'] as const).map((action) => (
              <label key={action}>
                <input
                  type="radio"
                  name="delete-choice"
                  checked={choice === action}
                  onChange={() => setChoice(action)}
                />
                <FormattedMessage
                  id={action === 'move_to_default' ? 'collections.keep' : 'collections.clear'}
                />
              </label>
            ))}
          {step === 'review' && preview && (
            <p role="status">
              <strong>
                <FormattedMessage
                  id={
                    preview.action === 'move_to_default' ? 'collections.keep' : 'collections.clear'
                  }
                />
              </strong>
            </p>
          )}
          {(step === 'loading' || step === 'sending') && (
            <p role="status">
              <FormattedMessage id="collections.busy" />
            </p>
          )}
          {error && (
            <p role="alert">
              <FormattedMessage id={error} />
            </p>
          )}
          <div className="dialog-actions">
            <AlertDialog.Cancel asChild>
              <button
                ref={cancel}
                type="button"
                className="button button-secondary"
                disabled={step === 'sending'}
              >
                <FormattedMessage id="collections.cancel" />
              </button>
            </AlertDialog.Cancel>
            {step === 'choose' && (
              <button
                type="button"
                className="button"
                disabled={!choice}
                onClick={() => void run()}
              >
                <FormattedMessage id="collections.review" />
              </button>
            )}
            {step === 'review' && preview && (
              <button type="button" className="button" onClick={() => void run()}>
                <FormattedMessage
                  id={
                    preview.action === 'move_to_default'
                      ? 'collections.confirmKeep'
                      : 'collections.confirmClear'
                  }
                />
              </button>
            )}
            {error && step !== 'failed' && (
              <button
                type="button"
                className="button"
                onClick={() => void navigate('/collections', { replace: true })}
              >
                <FormattedMessage id="collections.back" />
              </button>
            )}
          </div>
        </AlertDialog.Content>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
}
