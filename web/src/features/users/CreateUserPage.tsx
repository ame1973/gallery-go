import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { FormattedMessage, useIntl } from 'react-intl';
import { Link, useOutletContext } from 'react-router';
import { Field } from '../../components/ui/field';
import { validReadActor } from '../../lib/api/read-identity';
import { APIError, validSessionActor } from '../auth/api';
import type { AuthenticatedUser } from '../auth/api';
import { sessionHintRevision } from '../auth/session-signal';
import { LibraryNavigation, usePageFocus } from '../library/common';
import { createUser, normalizeUsername, validNewPassword } from './create-user-api';

type Status = 'ready' | 'sending' | 'created' | 'uncertain' | 'changed' | 'unavailable';
type Errors = { username?: string; password?: string; confirmation?: string; general?: string };
const deadline = 15_000;

function CreateUserFlow({ actor }: { actor: AuthenticatedUser }) {
  const client = useQueryClient();
  const intl = useIntl();
  const main = usePageFocus(null, 'create-user');
  const password = useRef<HTMLInputElement>(null);
  const confirmation = useRef<HTMLInputElement>(null);
  const active = useRef(true);
  const sending = useRef(false);
  const controller = useRef<AbortController | null>(null);
  const [username, setUsername] = useState('');
  const [errors, setErrors] = useState<Errors>({});
  const [status, setStatus] = useState<Status>('ready');
  const [created, setCreated] = useState<{ id: string; username: string } | null>(null);
  const canRead = actor.role === 'admin' && actor.active && validReadActor(actor);
  const permitted = canRead && validSessionActor(actor);

  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
      controller.current?.abort();
    };
  }, []);

  async function submit() {
    if (!permitted || sending.current || status !== 'ready') return;
    const normalized = normalizeUsername(username);
    const secret = password.current?.value ?? '';
    const confirmed = confirmation.current?.value ?? '';
    const invalid: Errors = {};
    if (!normalized) invalid.username = 'users.usernameRule';
    if (!validNewPassword(secret)) invalid.password = 'users.passwordRule';
    if (secret !== confirmed) invalid.confirmation = 'users.passwordMismatch';
    if (Object.keys(invalid).length || !normalized) {
      setErrors(invalid);
      return;
    }
    // Do not place credentials in React state or a mutation cache. The browser
    // and in-flight request can still retain copies until they are released.
    if (password.current) password.current.value = '';
    if (confirmation.current) confirmation.current.value = '';
    let key: string;
    try {
      key = crypto.randomUUID();
    } catch {
      setStatus('unavailable');
      return;
    }
    setErrors({});
    const hint = sessionHintRevision();
    const isCurrent = () => {
      const user = client.getQueryData<AuthenticatedUser | null>(['auth', 'me']);
      return (
        active.current &&
        sessionHintRevision() === hint &&
        user?.id === actor.id &&
        user.scope_id === actor.scope_id &&
        user.session_id === actor.session_id &&
        user.active &&
        user.role === 'admin'
      );
    };
    sending.current = true;
    setStatus('sending');
    const request = new AbortController();
    controller.current = request;
    let timer = 0;
    let cancel = () => {};
    const interrupted = new Promise<never>((_resolve, reject) => {
      cancel = () => reject(new APIError('USER_CREATE_UNCERTAIN'));
      request.signal.addEventListener('abort', cancel, { once: true });
      timer = window.setTimeout(() => request.abort(), deadline);
    });
    try {
      const result = await Promise.race([
        createUser(actor, normalized, secret, key, request.signal, isCurrent),
        interrupted,
      ]);
      if (!isCurrent()) {
        if (active.current) setStatus('changed');
        return;
      }
      setCreated({ id: result.id, username: result.username });
      setStatus('created');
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
      } else if (error instanceof APIError && error.code === 'USERNAME_TAKEN') {
        setErrors({ username: 'users.usernameTaken' });
        setStatus('ready');
      } else if (error instanceof APIError && error.code === 'VALIDATION_FAILED') {
        setErrors({ general: 'users.createValidation' });
        setStatus('ready');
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
    <main className="gallery-main" ref={main} tabIndex={-1} aria-labelledby="create-user-title">
      <LibraryNavigation />
      <Link className="gallery-back" to="/admin/users">
        <FormattedMessage id="users.back" />
      </Link>
      <div className="gallery-heading">
        <div>
          <h1 id="create-user-title">
            <FormattedMessage id="users.createTitle" />
          </h1>
          <p>
            <FormattedMessage id="users.createDescription" />
          </p>
        </div>
      </div>
      {!canRead ? (
        <p role="alert">
          <FormattedMessage id="users.denied" />
        </p>
      ) : status === 'created' && created ? (
        <p role="status">
          <FormattedMessage id="users.created" values={{ username: created.username }} />{' '}
          <Link to={`/admin/users/${encodeURIComponent(created.id)}/details`}>
            <FormattedMessage id="users.createdLink" />
          </Link>
        </p>
      ) : status === 'uncertain' || status === 'changed' || status === 'unavailable' ? (
        <p role="alert">
          <FormattedMessage
            id={
              status === 'changed'
                ? 'users.createChanged'
                : status === 'unavailable'
                  ? 'users.createUnavailable'
                  : 'users.createUncertain'
            }
          />{' '}
          <Link to="/admin/users">
            <FormattedMessage id="users.back" />
          </Link>
        </p>
      ) : !permitted ? (
        <p role="alert">
          <FormattedMessage id="users.createChanged" />
        </p>
      ) : (
        <form
          className="job-section"
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <p>
            <FormattedMessage id="users.createSafety" />
          </p>
          <Field
            id="new-account-username"
            label={intl.formatMessage({ id: 'users.username' })}
            autoComplete="off"
            value={username}
            disabled={status === 'sending'}
            error={errors.username ? intl.formatMessage({ id: errors.username }) : undefined}
            onChange={(event) => {
              setUsername(event.target.value);
              setErrors({});
            }}
          />
          <Field
            id="new-account-password"
            ref={password}
            type="password"
            autoComplete="new-password"
            label={intl.formatMessage({ id: 'users.newPassword' })}
            disabled={status === 'sending'}
            error={errors.password ? intl.formatMessage({ id: errors.password }) : undefined}
            onChange={() => setErrors({})}
          />
          <p className="gallery-note">
            <FormattedMessage id="users.passwordRule" />
          </p>
          <Field
            id="new-account-confirmation"
            ref={confirmation}
            type="password"
            autoComplete="new-password"
            label={intl.formatMessage({ id: 'users.confirmPassword' })}
            disabled={status === 'sending'}
            error={
              errors.confirmation ? intl.formatMessage({ id: errors.confirmation }) : undefined
            }
            onChange={() => setErrors({})}
          />
          {errors.general && (
            <p className="error-message" role="alert">
              <FormattedMessage id={errors.general} />
            </p>
          )}
          <button className="button" type="submit" disabled={status === 'sending'}>
            <FormattedMessage id={status === 'sending' ? 'users.creating' : 'users.createSubmit'} />
          </button>
        </form>
      )}
    </main>
  );
}

export function CreateUserPage() {
  const actor = useOutletContext<AuthenticatedUser>();
  return (
    <CreateUserFlow
      key={JSON.stringify([actor.id, actor.scope_id, actor.session_id])}
      actor={actor}
    />
  );
}
