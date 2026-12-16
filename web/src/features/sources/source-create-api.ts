import { api } from '../../lib/api/client';
import { checkReadEcho, identityHeaders } from '../../lib/api/read-identity';
import type { ReadActor } from '../../lib/api/read-identity';
import { APIError, sessionSecurityHeaders } from '../auth/api';
import type { SessionActor } from '../auth/api';
import { safeID } from '../library/api';
import { validSource } from './api';

function validRootName(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    new TextEncoder().encode(value).length <= 64 &&
    !/[\p{Cc}\p{Cs}]/u.test(value)
  );
}

export async function listSourceRoots(
  actor: ReadActor,
  cursor: string | null,
  signal: AbortSignal,
) {
  const result = await api.GET('/admin/source-roots', {
    signal,
    headers: identityHeaders(actor),
    params: { query: { limit: 30, ...(cursor && { cursor }) } },
  });
  if (!result.data) {
    const code =
      result.response.status === 401
        ? 'UNAUTHENTICATED'
        : result.response.status === 403
          ? 'ADMIN_REQUIRED'
          : result.response.status === 409
            ? 'VERSION_CONFLICT'
            : result.error?.code;
    throw new APIError(code ?? 'INTERNAL_ERROR', result.error?.request_id);
  }
  checkReadEcho(result.response, actor);
  const page = result.data;
  if (
    !Array.isArray(page.items) ||
    page.items.length > 30 ||
    page.items.some((item) => !item || !validRootName(item.root_name)) ||
    new Set(page.items.map((item) => item.root_name)).size !== page.items.length ||
    (page.has_more === false
      ? page.next_cursor !== null
      : page.has_more !== true ||
        typeof page.next_cursor !== 'string' ||
        page.next_cursor.length === 0 ||
        page.next_cursor.length > 512)
  ) {
    throw new APIError('INVALID_ROOTS_RESPONSE');
  }
  return page;
}

export async function createSource(
  actor: SessionActor,
  libraryID: string,
  rootName: string,
  minimum: number,
  key: string,
  signal: AbortSignal,
  isCurrent: () => boolean,
) {
  if (
    !safeID(libraryID) ||
    libraryID.length > 64 ||
    !validRootName(rootName) ||
    !Number.isSafeInteger(minimum) ||
    minimum < 1 ||
    minimum > 1_000_000_000 ||
    !isCurrent()
  ) {
    throw new APIError('WRITE_CONTEXT_MISMATCH');
  }
  const header = await sessionSecurityHeaders(actor, signal);
  if (signal.aborted) throw new DOMException('The request was aborted', 'AbortError');
  if (!isCurrent()) throw new APIError('WRITE_CONTEXT_MISMATCH');
  const result = await api.POST('/admin/sources', {
    signal,
    body: {
      library_id: libraryID,
      root_name: rootName,
      active: true,
      minimum_files: minimum,
      poll_interval_seconds: 60,
      full_scan_interval_seconds: 86_400,
    },
    params: { header: { ...header, 'Idempotency-Key': key } },
  });
  if (result.response.status === 401)
    throw new APIError('UNAUTHENTICATED', result.error?.request_id);
  if (result.response.status === 403) {
    const code = result.error?.code;
    if (code === 'ADMIN_REQUIRED' || code === 'CSRF_REJECTED' || code === 'ORIGIN_REJECTED') {
      throw new APIError(code, result.error?.request_id);
    }
  }
  if (result.response.status === 409 && result.error?.code === 'SOURCE_ROOT_IN_USE') {
    throw new APIError('SOURCE_ROOT_IN_USE', result.error.request_id);
  }
  if (
    result.response.status === 404 ||
    (result.response.status === 422 && result.error?.code === 'VALIDATION_FAILED')
  ) {
    throw new APIError('SOURCE_SELECTION_INVALID', result.error?.request_id);
  }
  if (
    result.response.status !== 201 ||
    !validSource(result.data) ||
    result.data.library_id !== libraryID ||
    result.data.root_name !== rootName ||
    !result.data.active ||
    !result.data.configured ||
    result.data.minimum_files !== minimum ||
    result.data.mapping.album_depth !== 1 ||
    result.data.mapping.person_depth !== 0
  ) {
    throw new APIError('SOURCE_CREATE_UNCERTAIN', result.error?.request_id);
  }
  return result.data;
}
