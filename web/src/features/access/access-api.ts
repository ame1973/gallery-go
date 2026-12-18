import { api } from '../../lib/api/client';
import { checkReadEcho, identityHeaders, identityValue } from '../../lib/api/read-identity';
import type { ReadActor } from '../../lib/api/read-identity';
import { APIError, sessionSecurityHeaders } from '../auth/api';
import type { SessionActor } from '../auth/api';
import { validGroup } from '../groups/api';
import { safeID } from '../library/api';
import { validLibraryName } from '../sources/library-admin-api';

type Sets = { id: string; version: number; etag: string; groups: string[] };
function validIDs(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= 100 &&
    value.every(
      (id) => typeof id === 'string' && safeID(id) && new TextEncoder().encode(id).length <= 64,
    ) &&
    new Set(value).size === value.length
  );
}
function parseSet(kind: 'user' | 'library', id: string, value: unknown, response: Response): Sets {
  if (!value || typeof value !== 'object') throw new APIError('INVALID_ACCESS_RESPONSE');
  const data = value as {
    user_id?: unknown;
    library_id?: unknown;
    version?: unknown;
    group_ids?: unknown;
    scope_id?: unknown;
  };
  const version = data.version;
  if (
    (kind === 'user' ? data.user_id : data.library_id) !== id ||
    !Number.isSafeInteger(version) ||
    (version as number) < 1 ||
    !validIDs(data.group_ids) ||
    (kind === 'user' && !identityValue(data.scope_id))
  )
    throw new APIError('INVALID_ACCESS_RESPONSE');
  const etag = `"${kind}:${id}:${version}"`;
  if (response.headers.get('ETag') !== etag) throw new APIError('INVALID_ACCESS_RESPONSE');
  return { id, version: version as number, etag, groups: data.group_ids };
}
function failure(status: number, code: string | undefined): never {
  if (status === 401) throw new APIError('UNAUTHENTICATED');
  if (status === 403 && ['ADMIN_REQUIRED', 'CSRF_REJECTED', 'ORIGIN_REJECTED'].includes(code ?? ''))
    throw new APIError(code!);
  if (status === 409 && (code === 'VERSION_CONFLICT' || code === 'GROUP_NAME_TAKEN'))
    throw new APIError(code);
  if (status === 422 && code === 'VALIDATION_FAILED') throw new APIError(code);
  throw new APIError('ACCESS_UNCERTAIN');
}
export async function getMembership(actor: ReadActor, id: string, signal: AbortSignal) {
  const result = await api.GET('/admin/users/{user_id}/groups', {
    signal,
    headers: identityHeaders(actor),
    params: { path: { user_id: id } },
  });
  if (!result.data) return failure(result.response.status, result.error?.code);
  checkReadEcho(result.response, actor);
  return parseSet('user', id, result.data, result.response);
}
export async function getLibraryGrant(actor: ReadActor, id: string, signal: AbortSignal) {
  const result = await api.GET('/admin/libraries/{library_id}/access', {
    signal,
    headers: identityHeaders(actor),
    params: { path: { library_id: id } },
  });
  if (!result.data) return failure(result.response.status, result.error?.code);
  checkReadEcho(result.response, actor);
  return parseSet('library', id, result.data, result.response);
}
async function security(actor: SessionActor, signal: AbortSignal, isCurrent: () => boolean) {
  if (!isCurrent()) throw new APIError('WRITE_CONTEXT_MISMATCH');
  const headers = await sessionSecurityHeaders(actor, signal);
  if (signal.aborted) throw new DOMException('The request was aborted', 'AbortError');
  if (!isCurrent()) throw new APIError('WRITE_CONTEXT_MISMATCH');
  return headers;
}
export async function createGroup(
  actor: SessionActor,
  name: string,
  key: string,
  signal: AbortSignal,
  isCurrent: () => boolean,
) {
  if (!validLibraryName(name) || name !== name.trim()) throw new APIError('VALIDATION_FAILED');
  const headers = await security(actor, signal, isCurrent);
  const result = await api.POST('/admin/groups', {
    signal,
    body: { name },
    params: { header: { ...headers, 'Idempotency-Key': key } },
  });
  if (result.response.status !== 201 || !validGroup(result.data) || result.data.name !== name)
    return failure(result.response.status, result.error?.code);
  return result.data;
}
export async function addGroup(
  actor: SessionActor,
  kind: 'user' | 'library',
  snapshot: Sets,
  groupID: string,
  signal: AbortSignal,
  isCurrent: () => boolean,
) {
  return updateGroup(actor, kind, snapshot, groupID, signal, isCurrent, 'add');
}

export async function removeUserGroup(
  actor: SessionActor,
  snapshot: Sets,
  groupID: string,
  signal: AbortSignal,
  isCurrent: () => boolean,
) {
  return updateGroup(actor, 'user', snapshot, groupID, signal, isCurrent, 'remove');
}

export async function removeLibraryGroup(
  actor: SessionActor,
  snapshot: Sets,
  groupID: string,
  signal: AbortSignal,
  isCurrent: () => boolean,
) {
  return updateGroup(actor, 'library', snapshot, groupID, signal, isCurrent, 'remove');
}

async function updateGroup(
  actor: SessionActor,
  kind: 'user' | 'library',
  snapshot: Sets,
  groupID: string,
  signal: AbortSignal,
  isCurrent: () => boolean,
  operation: 'add' | 'remove',
) {
  if (
    !safeID(snapshot.id) ||
    !safeID(groupID) ||
    !validIDs(snapshot.groups) ||
    (operation === 'add' && (snapshot.groups.length >= 100 || snapshot.groups.includes(groupID))) ||
    (operation === 'remove' && !snapshot.groups.includes(groupID)) ||
    snapshot.etag !== `"${kind}:${snapshot.id}:${snapshot.version}"`
  )
    throw new APIError('VALIDATION_FAILED');
  const groups = (
    operation === 'add'
      ? [...snapshot.groups, groupID]
      : snapshot.groups.filter((id) => id !== groupID)
  ).sort();
  const headers = await security(actor, signal, isCurrent);
  const result =
    kind === 'user'
      ? await api.PUT('/admin/users/{user_id}/groups', {
          signal,
          body: { group_ids: groups },
          params: {
            path: { user_id: snapshot.id },
            header: { ...headers, 'If-Match': snapshot.etag },
          },
        })
      : await api.PUT('/admin/libraries/{library_id}/access', {
          signal,
          body: { group_ids: groups },
          params: {
            path: { library_id: snapshot.id },
            header: { ...headers, 'If-Match': snapshot.etag },
          },
        });
  if (result.response.status !== 200 || !result.data)
    return failure(result.response.status, result.error?.code);
  const updated = parseSet(kind, snapshot.id, result.data, result.response);
  if (
    updated.version !== snapshot.version + 1 ||
    updated.groups.length !== groups.length ||
    updated.groups.some((id) => !groups.includes(id))
  )
    throw new APIError('ACCESS_UNCERTAIN');
  return updated;
}
