import { api } from '../../lib/api/client';
import { checkReadEcho, identityHeaders } from '../../lib/api/read-identity';
import type { components } from '../../lib/api/schema';
import {
  APIError,
  sessionSecurityHeaders,
  validSessionActor,
  type AuthenticatedUser,
} from '../auth/api';
import { sessionHintRevision } from '../auth/session-signal';
import { safeID } from './api';
import { collectionName as label } from './collection-name';

function validTag(tag: components['schemas']['Tag']) {
  return (
    safeID(tag?.id) &&
    Number.isSafeInteger(tag.version) &&
    tag.version > 0 &&
    typeof tag.name === 'string' &&
    !label(tag.name).invalid &&
    label(tag.name).trimmed === tag.name
  );
}

function checkAccess(status: number) {
  if (status === 401) throw new APIError('UNAUTHENTICATED');
  if (status === 403) throw new APIError('FORBIDDEN');
}

export async function listTags(
  actor: AuthenticatedUser,
  cursor: string | null,
  signal: AbortSignal,
) {
  if (actor.role !== 'admin' || !validSessionActor(actor)) throw new APIError('FORBIDDEN');
  const { data, error, response } = await api.GET('/admin/tags', {
    signal,
    headers: identityHeaders(actor),
    params: { query: { limit: 30, ...(cursor && { cursor }) } },
  });
  checkAccess(response.status);
  if (response.status === 409 || error?.code === 'INVALID_READ_CONTEXT')
    throw new APIError('READ_CONTEXT_MISMATCH');
  if (!data) throw new APIError(error?.code ?? 'INTERNAL_ERROR');
  checkReadEcho(response, actor);
  if (
    response.status !== 200 ||
    !Array.isArray(data.items) ||
    data.items.length > 30 ||
    data.items.some((item) => !validTag(item)) ||
    new Set(data.items.map((item) => item.id)).size !== data.items.length ||
    (data.has_more === false
      ? data.next_cursor !== null
      : data.has_more !== true ||
        typeof data.next_cursor !== 'string' ||
        !data.next_cursor ||
        data.next_cursor.length > 512 ||
        data.next_cursor === cursor)
  )
    throw new APIError('INVALID_TAG_PAGE');
  return data;
}

export type CreateTag = { name: string; key: string };

export async function createTag(
  actor: AuthenticatedUser,
  command: CreateTag,
  signal: AbortSignal,
  isCurrent: () => boolean,
) {
  const { trimmed, invalid } = label(command.name);
  if (actor.role !== 'admin' || invalid || trimmed !== command.name || !isCurrent())
    throw new APIError('WRITE_CONTEXT_MISMATCH');
  const hint = sessionHintRevision();
  const header = await sessionSecurityHeaders(actor, signal);
  if (signal.aborted || hint !== sessionHintRevision() || !isCurrent())
    throw new APIError('WRITE_CONTEXT_MISMATCH');
  const { data, error, response } = await api.POST('/admin/tags', {
    signal,
    params: { header: { ...header, 'Idempotency-Key': command.key } },
    body: { name: command.name },
  });
  checkAccess(response.status);
  if (response.status === 409)
    throw new APIError(
      error?.code === 'TAG_NAME_TAKEN' ? 'TAG_NAME_TAKEN' : 'IDEMPOTENCY_CONFLICT',
    );
  if (response.status !== 201 || !data || !validTag(data) || data.name !== command.name)
    throw new APIError('TAG_UNCERTAIN');
}
