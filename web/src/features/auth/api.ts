import { api } from '../../lib/api/client';
import type { components } from '../../lib/api/schema';
import { publishSessionHint, sessionHintRevision } from './session-signal';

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

const sessionReadDeadline = 15_000;

function checkSessionConflict(response: Response) {
  if (
    response.status === 401 &&
    response.headers.get('X-GalleryGo-Session-Cookie') === 'conflict'
  ) {
    throw new APIError('SESSION_COOKIE_CONFLICT');
  }
}

export async function currentUser(signal?: AbortSignal) {
  const result = await readSession(signal);
  checkSessionConflict(result.response);
  if (result.response.status === 401) return null;
  if (!result.data) throw failure(result.error);
  return result.data;
}

// Do not seed the account cache or open another identity on a logout check.
export async function checkLogout(signal: AbortSignal, receipt: string | undefined) {
  const { response, data, error } = await readSession(signal, receipt);
  if (response.status === 200 && data && validSessionActor(data)) return 'active';
  if (response.status === 401 && error?.code === 'UNAUTHENTICATED') {
    const observed = response.headers.get('X-GalleryGo-Session-Cookie');
    if (observed === 'conflict') return observed;
    if (
      observed === 'absent' &&
      receipt &&
      response.headers.get('X-GalleryGo-Logout-Confirmed') === 'true'
    )
      return 'absent';
  }
  return 'unknown';
}

async function readSession(signal?: AbortSignal, receipt?: string) {
  const abortError = () => new DOMException('The request was aborted', 'AbortError');
  if (signal?.aborted) throw abortError();
  const controller = new AbortController();
  let timer = 0;
  let cancel = () => {};
  // Settle before aborting, even when a transport ignores the abort signal.
  const interrupted = new Promise<never>((_resolve, reject) => {
    cancel = () => {
      reject(abortError());
      controller.abort();
    };
    signal?.addEventListener('abort', cancel, { once: true });
    timer = window.setTimeout(() => {
      reject(new APIError('SESSION_TIMEOUT'));
      controller.abort();
    }, sessionReadDeadline);
  });
  try {
    return await Promise.race([
      api.GET('/auth/me', {
        signal: controller.signal,
        ...(receipt ? { params: { header: { 'X-GalleryGo-Logout-Receipt': receipt } } } : {}),
      }),
      interrupted,
    ]);
  } finally {
    window.clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
  }
}

async function csrfIdentity(signal?: AbortSignal) {
  const { data, error, response } = await api.GET('/auth/csrf', { ...(signal ? { signal } : {}) });
  if (!data) {
    if (response.status === 401) throw new APIError('UNAUTHENTICATED', error?.request_id);
    throw failure(error);
  }
  return data;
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
export async function sessionSecurityHeaders(actor: SessionActor, signal?: AbortSignal) {
  if (!validSessionActor(actor)) throw new APIError('WRITE_CONTEXT_MISMATCH');
  const data = await csrfIdentity(signal);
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

const loginDeadline = 15_000;
// The server emits these rejections before creating a session. Other responses
// may originate from an intermediary and do not establish the login outcome.
const knownLoginRejections: Readonly<Record<number, readonly string[]>> = {
  400: ['INVALID_JSON'],
  401: ['INVALID_CREDENTIALS'],
  403: ['ORIGIN_REJECTED'],
  409: ['VERSION_CONFLICT', 'SESSION_COOKIE_CONFLICT'],
  413: ['BODY_TOO_LARGE'],
  415: ['UNSUPPORTED_MEDIA_TYPE'],
  422: ['VALIDATION_FAILED'],
  429: ['RATE_LIMITED'],
};

// A pending cookie response can race another tab even when both pages check
// session identity. Never queue a second action to run in a later session.
async function sessionChange<T>(send: () => Promise<T>): Promise<T> {
  if (!('locks' in navigator)) return send();
  const hint = sessionHintRevision();
  let started = false;
  try {
    return await navigator.locks.request(
      'gallerygo:session-change:v1',
      { mode: 'exclusive', ifAvailable: true },
      async (lock) => {
        if (!lock) throw new APIError('SESSION_CHANGE_BUSY');
        if (sessionHintRevision() !== hint) throw new APIError('WRITE_CONTEXT_MISMATCH');
        started = true;
        return send();
      },
    );
  } catch (error) {
    if (started || error instanceof APIError) throw error;
    // A rejected lock request must not fall through to a second, unlocked send.
    throw new APIError('SESSION_LOCK_UNAVAILABLE');
  }
}

export async function prepareLogin(signal: AbortSignal) {
  const { data, response } = await api.GET('/auth/login-intent', { signal });
  if (
    response.status !== 200 ||
    typeof data?.intent !== 'string' ||
    !/^[A-Za-z0-9_-]{59}$/.test(data.intent)
  ) {
    throw new APIError('LOGIN_PREPARATION_FAILED');
  }
  return data.intent;
}

export function signIn(body: components['schemas']['LoginRequest']) {
  return sessionChange(() => sendLogin(body));
}

async function sendLogin(body: components['schemas']['LoginRequest']) {
  const controller = new AbortController();
  let timer = 0;
  let mayHaveChanged = true;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = window.setTimeout(() => {
      controller.abort();
      reject(new APIError('LOGIN_UNCERTAIN'));
    }, loginDeadline);
  });
  try {
    const { data, error, response } = await Promise.race([
      api.POST('/auth/login', {
        body,
        signal: controller.signal,
        params: { header: { Origin: window.location.origin } },
      }),
      deadline,
    ]);
    if (!data) {
      const knownRejection = knownLoginRejections[response.status];
      if (!error?.code || !knownRejection?.includes(error.code)) {
        throw new APIError('LOGIN_UNCERTAIN', error?.request_id);
      }
      mayHaveChanged = false;
      throw failure(error);
    }
    if (!validSessionActor(data) || response.status !== 200) throw new APIError('LOGIN_UNCERTAIN');
    // A successful POST does not prove the browser is using its cookie. Check
    // the live identity without seeding the query cache, under the same deadline.
    const confirmed = await Promise.race([
      api.GET('/auth/me', { signal: controller.signal }),
      deadline,
    ]);
    checkSessionConflict(confirmed.response);
    const current = confirmed.data;
    if (
      confirmed.response.status !== 200 ||
      !current ||
      !validSessionActor(current) ||
      current.id !== data.id ||
      current.session_id !== data.session_id ||
      current.scope_id !== data.scope_id
    ) {
      throw new APIError('LOGIN_UNCERTAIN');
    }
    return current;
  } catch (error) {
    if (error instanceof APIError) throw error;
    throw new APIError('LOGIN_UNCERTAIN');
  } finally {
    window.clearTimeout(timer);
    if (mayHaveChanged) publishSessionHint();
  }
}

function protectedSessionChange<T>(
  actor: SessionActor,
  send: (
    header: Awaited<ReturnType<typeof sessionSecurityHeaders>>,
    signal: AbortSignal,
  ) => Promise<T>,
) {
  return sessionChange(async () => {
    // A stalled CSRF read or mutation must not hold every tab's sign-out lock indefinitely.
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 30_000);
    let dispatched = false;
    try {
      const header = await sessionSecurityHeaders(actor, controller.signal);
      if (controller.signal.aborted) throw new APIError('SESSION_TIMEOUT');
      dispatched = true;
      return await send(header, controller.signal);
    } catch (error) {
      if (dispatched && controller.signal.aborted) throw new APIError('SESSION_CHANGE_UNCERTAIN');
      throw error;
    } finally {
      window.clearTimeout(timer);
      if (dispatched) publishSessionHint();
    }
  });
}

export function signOut(actor: SessionActor) {
  return protectedSessionChange(actor, async (header, signal) => {
    const result = await api.POST('/auth/logout', { params: { header }, signal });
    if (!result.response.ok) throw failure(result.error);
    const receipt = result.response.headers.get('X-GalleryGo-Logout-Receipt');
    return result.response.status === 204 && receipt && /^[a-f0-9]{64}$/.test(receipt)
      ? receipt
      : undefined;
  });
}

export function changePassword(
  actor: SessionActor,
  input: components['schemas']['PasswordRequest'],
) {
  return protectedSessionChange(actor, async (header, signal) => {
    const hint = sessionHintRevision();
    const { data, error, response } = await api.POST('/auth/password', {
      body: { old_password: input.old_password, new_password: input.new_password },
      params: { header },
      signal,
    });
    if (!data) throw failure(error);
    // Keep the write receipt separate from the identity observed with the
    // browser's current cookie. Neither read nor write is retried here.
    const unconfirmed = { updated: data, confirmed: null };
    if (
      response.status !== 200 ||
      !validSessionActor(data) ||
      data.id !== actor.id ||
      data.session_id !== actor.session_id ||
      data.scope_id === actor.scope_id ||
      !Number.isSafeInteger(data.version) ||
      data.version < 1 ||
      sessionHintRevision() !== hint
    )
      return unconfirmed;
    try {
      const result = await readSession(signal);
      const current = result.data;
      if (
        result.response.status !== 200 ||
        !current ||
        !validSessionActor(current) ||
        current.id !== data.id ||
        current.session_id !== data.session_id ||
        current.scope_id !== data.scope_id ||
        current.version !== data.version ||
        signal.aborted ||
        sessionHintRevision() !== hint
      )
        return unconfirmed;
      return { updated: data, confirmed: current };
    } catch {
      return unconfirmed;
    }
  });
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
    case 'SESSION_COOKIE_CONFLICT':
      return 'auth.cookieConflict';
    case 'LOGIN_UNCERTAIN':
      return 'auth.loginUncertain';
    case 'SESSION_CHANGE_BUSY':
      return 'auth.sessionBusy';
    case 'SESSION_CHANGE_UNCERTAIN':
      return 'auth.changeUncertain';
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
