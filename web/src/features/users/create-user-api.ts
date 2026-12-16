import { api } from '../../lib/api/client';
import { APIError, sessionSecurityHeaders } from '../auth/api';
import type { SessionActor } from '../auth/api';
import { validUser } from './api';

// Normalize before sending so the HTTP byte limit and the returned name agree.
export function normalizeUsername(value: string) {
  const username = value.trim();
  return /^[A-Za-z0-9][A-Za-z0-9._-]{2,63}$/.test(username) ? username.toLowerCase() : null;
}

export function validNewPassword(value: string) {
  return (
    !/[\p{Cs}]/u.test(value) &&
    [...value].length >= 15 &&
    new TextEncoder().encode(value).length <= 72
  );
}

export async function createUser(
  actor: SessionActor,
  username: string,
  password: string,
  key: string,
  signal: AbortSignal,
  isCurrent: () => boolean,
) {
  if (normalizeUsername(username) !== username || !validNewPassword(password) || !isCurrent()) {
    throw new APIError('WRITE_CONTEXT_MISMATCH');
  }
  const headers = await sessionSecurityHeaders(actor, signal);
  if (signal.aborted) throw new DOMException('The request was aborted', 'AbortError');
  if (!isCurrent()) throw new APIError('WRITE_CONTEXT_MISMATCH');
  const result = await api.POST('/admin/users', {
    signal,
    body: { username, password, role: 'user', active: true, download_original: false },
    params: { header: { ...headers, 'Idempotency-Key': key } },
  });
  if (result.response.status === 401) {
    throw new APIError('UNAUTHENTICATED', result.error?.request_id);
  }
  if (result.response.status === 403) {
    const code = result.error?.code;
    if (code === 'ADMIN_REQUIRED' || code === 'CSRF_REJECTED' || code === 'ORIGIN_REJECTED') {
      throw new APIError(code, result.error?.request_id);
    }
  }
  if (result.response.status === 409 && result.error?.code === 'USERNAME_TAKEN') {
    throw new APIError('USERNAME_TAKEN', result.error.request_id);
  }
  if (result.response.status === 422 && result.error?.code === 'VALIDATION_FAILED') {
    throw new APIError('VALIDATION_FAILED', result.error.request_id);
  }
  if (
    result.response.status !== 201 ||
    !validUser(result.data) ||
    result.data.username !== username ||
    result.data.role !== 'user' ||
    !result.data.active ||
    result.data.download_original
  ) {
    throw new APIError('USER_CREATE_UNCERTAIN', result.error?.request_id);
  }
  return result.data;
}
