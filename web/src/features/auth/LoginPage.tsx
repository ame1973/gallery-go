import { useEffect, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { FormattedMessage, useIntl } from 'react-intl';
import { Link, Navigate, useNavigate } from 'react-router';
import { Field } from '../../components/ui/field';
import { APIError, errorMessage, prepareLogin, signIn, validSessionActor } from './api';
import type { components } from '../../lib/api/schema';
import { loginSchema } from './forms';
import { refreshAfterStaleCompletion } from './session-completion';
import { requestSessionRevalidation, sessionHintRevision } from './session-signal';

function authSnapshot(client: QueryClient) {
  const query = client.getQueryCache().find({ queryKey: ['auth', 'me'], exact: true });
  return {
    query,
    updates: query?.state.dataUpdateCount,
    data: query?.state.data,
    hint: sessionHintRevision(),
  };
}

// Observe transitions as well as the final snapshot so an absent -> present ->
// absent query, or a reset back to the original state, cannot hide a change.
function observeAuth(client: QueryClient) {
  const initial = authSnapshot(client);
  let changed = false;
  const same = () => {
    const current = authSnapshot(client);
    return (
      current.query === initial.query &&
      current.updates === initial.updates &&
      current.data === initial.data &&
      current.hint === initial.hint
    );
  };
  const unsubscribe = client.getQueryCache().subscribe(() => {
    if (!same()) changed = true;
  });
  return {
    unchanged: () => !changed && same(),
    hintChanged: () => sessionHintRevision() !== initial.hint,
    dispose: unsubscribe,
  };
}

type LoginAttempt = {
  input: components['schemas']['LoginRequest'];
  observation: ReturnType<typeof observeAuth>;
};

// Prepare before enabling submission, not in the submit handler: even the
// first request carrying credentials may be delayed until after sign-out.
function useLoginIntent() {
  const [intent, setIntent] = useState<string | null>();
  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      controller.abort();
      setIntent(null);
    }, 15_000);
    void prepareLogin(controller.signal)
      .then(
        (value) => {
          if (!controller.signal.aborted) setIntent(value);
        },
        () => {
          if (!controller.signal.aborted) setIntent(null);
        },
      )
      .finally(() => window.clearTimeout(timer));
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, []);
  return intent;
}

export function LoginPage() {
  const intl = useIntl();
  const intent = useLoginIntent();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [contextChanged, setContextChanged] = useState(false);
  const [cookieConflict, setCookieConflict] = useState(false);
  const form = useForm({ resolver: zodResolver(loginSchema) });
  const rejectStale = async (observation: LoginAttempt['observation']) => {
    setContextChanged(true);
    if (observation.hintChanged()) requestSessionRevalidation();
    else await refreshAfterStaleCompletion(queryClient);
  };
  const login = useMutation({
    mutationFn: ({ input }: LoginAttempt) => signIn(input),
    retry: false,
    onError: (error, { observation }) => {
      if (
        error instanceof APIError &&
        (error.code === 'LOGIN_UNCERTAIN' || error.code === 'SESSION_COOKIE_CONFLICT')
      ) {
        if (!observation.unchanged()) {
          void rejectStale(observation);
          return;
        }
        if (error.code === 'SESSION_COOKIE_CONFLICT') {
          // A completion after unmount must not navigate away from a newer page.
          setCookieConflict(true);
          return;
        }
        // An explicit follow-up must not render a cached signed-in identity
        // while waiting for the cookie to be checked again.
        queryClient.removeQueries({ queryKey: ['auth', 'me'], exact: true, type: 'inactive' });
        void queryClient.invalidateQueries({ queryKey: ['auth', 'me'] });
      }
    },
    onSuccess: async (user, { observation }) => {
      const current = () => observation.unchanged();
      if (!validSessionActor(user) || !current()) {
        await rejectStale(observation);
        return;
      }
      // Private query data never survives an accepted account change.
      await queryClient.cancelQueries();
      if (!current()) {
        await rejectStale(observation);
        return;
      }
      queryClient.clear();
      queryClient.setQueryData(['auth', 'me'], user);
      await navigate('/settings/security', { replace: true });
    },
    onSettled: (_user, _error, { observation }) => observation.dispose(),
  });
  if (cookieConflict) return <Navigate to="/login/conflict" replace />;
  const staleForm = login.error instanceof APIError && login.error.code === 'VERSION_CONFLICT';
  const label = (id: string) => intl.formatMessage({ id });

  return (
    <main className="auth-layout">
      <section aria-labelledby="login-heading" className="auth-form-panel">
        <h1 id="login-heading">
          <FormattedMessage id="auth.signIn" />
        </h1>
        <p className="intro">
          <FormattedMessage id="auth.signInDescription" />
        </p>
        <form
          noValidate
          onSubmit={form.handleSubmit((input) => {
            if (!intent || staleForm || login.isPending) return;
            setContextChanged(false);
            login.mutate({ input: { ...input, intent }, observation: observeAuth(queryClient) });
          })}
        >
          <Field
            id="username"
            label={label('auth.username')}
            autoComplete="username"
            autoCapitalize="none"
            spellCheck={false}
            {...form.register('username')}
            error={
              form.formState.errors.username?.message
                ? label(form.formState.errors.username.message)
                : undefined
            }
          />
          <Field
            id="password"
            label={label('auth.password')}
            type="password"
            autoComplete="current-password"
            {...form.register('password')}
            error={
              form.formState.errors.password?.message
                ? label(form.formState.errors.password.message)
                : undefined
            }
          />
          {(login.isError || contextChanged) && (
            <p className="error-message" role="alert">
              {label(
                contextChanged
                  ? 'auth.conflict'
                  : staleForm
                    ? 'auth.staleForm'
                    : errorMessage(login.error),
              )}
              {!contextChanged &&
                login.error instanceof APIError &&
                login.error.code === 'LOGIN_UNCERTAIN' && (
                  <>
                    {' '}
                    <Link to="/settings/security">{label('auth.checkSession')}</Link>
                  </>
                )}
            </p>
          )}
          {intent === null && (
            <p className="error-message" role="alert">
              <FormattedMessage id="auth.prepareFailed" />
            </p>
          )}
          {intent === undefined && (
            <p role="status">
              <FormattedMessage id="auth.preparing" />
            </p>
          )}
          <button
            className="button"
            disabled={!intent || staleForm || login.isPending}
            type="submit"
          >
            <FormattedMessage id={login.isPending ? 'auth.signingIn' : 'auth.signIn'} />
          </button>
        </form>
        <p className="form-note">
          <FormattedMessage id="auth.httpsNote" />
        </p>
      </section>
      <aside className="build-notes">
        <h2>
          <FormattedMessage id="auth.bootstrapTitle" />
        </h2>
        <p>
          <FormattedMessage id="auth.bootstrapNote" />
        </p>
        <code className="setup-command">
          gallerygo bootstrap-admin --config config.yaml --username owner
        </code>
        <Link to="/status" className="text-link">
          <FormattedMessage id="auth.statusLink" />
        </Link>
      </aside>
    </main>
  );
}
