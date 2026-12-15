import { api } from '../../lib/api/client';
import type { components } from '../../lib/api/schema';

export type User = components['schemas']['User'];
export type AuthenticatedUser = components['schemas']['AuthenticatedUser'];
export type SessionActor = Pick<AuthenticatedUser, 'id' | 'scope_id' | 'session_id' | 'active'>;
export type Session = components['schemas']['Session'];
type Problem = components['schemas']['Problem'];

export class APIError extends Error {
  constructor(
    public readonly code: string,
    public readonly requestID?: string,
  ) {
    super(code);
  }
}

function failure(problem?: Problem) {
  return new APIError(problem?.code ?? 'INTERNAL_ERROR', problem?.request_id);
}

export async function currentUser(signal?: AbortSignal) {
  const result = await api.GET('/auth/me', { ...(signal ? { signal } : {}) });
  if (result.response.status === 401) return null;
  if (!result.data) throw failure(result.error);
  return result.data;
}

async function csrfIdentity(signal?: AbortSignal) {
  const { data, error, response } = await api.GET('/auth/csrf', { ...(signal ? { signal } : {}) });
  if (!data) {
    if (response.status === 401) throw new APIError('UNAUTHENTICATED', error?.request_id);
    throw failure(error);
  }
  return data;
}

export async function securityHeaders(signal?: AbortSignal) {
  const data = await csrfIdentity(signal);
  return { Origin: window.location.origin, 'X-CSRF-Token': data.token };
}

function identityValue(value: unknown): value is string {
  return typeof value === 'string' && /^[\x21-\x7e]{1,128}$/.test(value);
}

export function validSessionActor(actor: SessionActor) {
  return (
    actor.active === true &&
    identityValue(actor.id) &&
    identityValue(actor.scope_id) &&
    identityValue(actor.session_id)
  );
}

// CSRF is bound to the cookie session. Compare the token's accompanying
// identity to the page that initiated the action before sending any mutation.
async function sessionSecurityHeaders(actor: SessionActor) {
  if (!validSessionActor(actor)) throw new APIError('WRITE_CONTEXT_MISMATCH');
  const data = await csrfIdentity();
  if (
    data.user_id !== actor.id ||
    data.scope_id !== actor.scope_id ||
    data.session_id !== actor.session_id ||
    typeof data.token !== 'string' ||
    !/^[A-Za-z0-9_-]{43}$/.test(data.token)
  ) {
    throw new APIError('WRITE_CONTEXT_MISMATCH');
  }
  return { Origin: window.location.origin, 'X-CSRF-Token': data.token };
}

export async function signIn(body: components['schemas']['LoginRequest']) {
  const { data, error } = await api.POST('/auth/login', {
    body,
    params: { header: { Origin: window.location.origin } },
  });
  if (!data) throw failure(error);
  return data;
}

export async function signOut(actor: SessionActor) {
  const result = await api.POST('/auth/logout', {
    params: { header: await sessionSecurityHeaders(actor) },
  });
  if (!result.response.ok) throw failure(result.error);
}

export async function changePassword(
  actor: SessionActor,
  input: components['schemas']['PasswordRequest'],
) {
  const { data, error } = await api.POST('/auth/password', {
    body: { old_password: input.old_password, new_password: input.new_password },
    params: { header: await sessionSecurityHeaders(actor) },
  });
  if (!data) throw failure(error);
  return data;
}

export async function revokeSession(actor: SessionActor, id: string) {
  const result = await api.DELETE('/auth/sessions/{session_id}', {
    params: { path: { session_id: id }, header: await sessionSecurityHeaders(actor) },
  });
  if (!result.response.ok) {
    if (result.response.status === 401)
      throw new APIError('UNAUTHENTICATED', result.error?.request_id);
    if (result.response.status === 403 && !result.error?.code) throw new APIError('FORBIDDEN');
    throw failure(result.error);
  }
}

export function errorMessage(error: unknown) {
  if (!(error instanceof APIError)) return 'auth.networkError';
  switch (error.code) {
    case 'INVALID_CREDENTIALS':
      return 'auth.invalidCredentials';
    case 'RATE_LIMITED':
      return 'auth.rateLimited';
    case 'ORIGIN_REJECTED':
      return 'auth.originRejected';
    case 'CSRF_REJECTED':
      return 'auth.csrfRejected';
    case 'UNAUTHENTICATED':
      return 'auth.sessionExpired';
    case 'VALIDATION_FAILED':
      return 'auth.passwordRule';
    case 'WRITE_CONTEXT_MISMATCH':
    case 'VERSION_CONFLICT':
      return 'auth.conflict';
    default:
      return 'auth.requestFailed';
  }
}
