import { api } from '../../lib/api/client';
import { APIError, sessionSecurityHeaders } from '../auth/api';
import type { SessionActor } from '../auth/api';
import { validUser } from './api';
import type { UserDetail } from './api';

// Only regular accounts are managed here; administrator/self changes remain API-only.
export function setRegularAccountActive(
  actor: SessionActor,
  snapshot: UserDetail,
  signal: AbortSignal,
  isCurrent: () => boolean,
) {
  return updateRegularAccount(actor, snapshot, 'active', signal, isCurrent);
}

export function setRegularOriginalDownloads(
  actor: SessionActor,
  snapshot: UserDetail,
  signal: AbortSignal,
  isCurrent: () => boolean,
) {
  return updateRegularAccount(actor, snapshot, 'download_original', signal, isCurrent);
}

async function updateRegularAccount(
  actor: SessionActor,
  snapshot: UserDetail,
  field: 'active' | 'download_original',
  signal: AbortSignal,
  isCurrent: () => boolean,
): Promise<UserDetail> {
  if (
    !validUser(snapshot) ||
    snapshot.role !== 'user' ||
    snapshot.id === actor.id ||
    snapshot.version >= Number.MAX_SAFE_INTEGER ||
    snapshot.etag !== `"user:${snapshot.id}:${snapshot.version}"` ||
    !isCurrent()
  )
    throw new APIError('WRITE_CONTEXT_MISMATCH');
  const headers = await sessionSecurityHeaders(actor, signal);
  if (signal.aborted) throw new DOMException('The request was aborted', 'AbortError');
  if (!isCurrent()) throw new APIError('WRITE_CONTEXT_MISMATCH');
  const result = await api.PATCH('/admin/users/{user_id}', {
    signal,
    body:
      field === 'active'
        ? { active: !snapshot.active }
        : { download_original: !snapshot.download_original },
    params: { path: { user_id: snapshot.id }, header: { ...headers, 'If-Match': snapshot.etag } },
  });
  if (result.response.status === 401) throw new APIError('UNAUTHENTICATED');
  if (
    result.response.status === 403 &&
    ['ADMIN_REQUIRED', 'CSRF_REJECTED', 'ORIGIN_REJECTED'].includes(result.error?.code ?? '')
  )
    throw new APIError(result.error!.code);
  if (result.response.status === 409 && result.error?.code === 'VERSION_CONFLICT')
    throw new APIError('VERSION_CONFLICT');
  const user = result.data;
  const etag = result.response.headers.get('ETag');
  if (
    result.response.status !== 200 ||
    !validUser(user) ||
    user.id !== snapshot.id ||
    user.username !== snapshot.username ||
    user.role !== 'user' ||
    (field === 'active'
      ? user.active === snapshot.active || user.download_original !== snapshot.download_original
      : user.active !== snapshot.active || user.download_original === snapshot.download_original) ||
    user.scope_id === snapshot.scope_id ||
    user.version !== snapshot.version + 1 ||
    etag !== `"user:${user.id}:${user.version}"`
  )
    throw new APIError('USER_STATUS_UNCERTAIN');
  return { ...user, etag };
}
