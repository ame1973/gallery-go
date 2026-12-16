import { api } from '../../lib/api/client';
import { checkReadEcho, identityHeaders } from '../../lib/api/read-identity';
import type { ReadActor } from '../../lib/api/read-identity';
import type { components } from '../../lib/api/schema';
import { APIError, sessionSecurityHeaders } from '../auth/api';
import type { SessionActor } from '../auth/api';
import { safeID } from '../library/api';

export type AdminLibrary = components['schemas']['Library'];

export function validLibraryName(value: string) {
  const trimmed = value.trim();
  return (
    trimmed.length > 0 &&
    [...trimmed].length <= 100 &&
    new TextEncoder().encode(trimmed).length <= 400 &&
    !/[\p{Cc}\p{Cs}]/u.test(trimmed)
  );
}

function validLibrary(value: unknown): value is AdminLibrary {
  if (!value || typeof value !== 'object') return false;
  const library = value as Partial<AdminLibrary>;
  return (
    typeof library.id === 'string' &&
    safeID(library.id) &&
    typeof library.name === 'string' &&
    validLibraryName(library.name) &&
    typeof library.active === 'boolean' &&
    Number.isSafeInteger(library.version) &&
    (library.version ?? 0) >= 1 &&
    typeof library.created_at === 'string' &&
    library.created_at.length <= 64 &&
    Number.isFinite(Date.parse(library.created_at))
  );
}

export async function listAdminLibraries(
  actor: ReadActor,
  cursor: string | null,
  signal: AbortSignal,
) {
  const result = await api.GET('/admin/libraries', {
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
    page.items.some((item) => !validLibrary(item)) ||
    new Set(page.items.map((item) => item.id)).size !== page.items.length ||
    (page.has_more === false
      ? page.next_cursor !== null
      : page.has_more !== true ||
        typeof page.next_cursor !== 'string' ||
        page.next_cursor.length === 0 ||
        page.next_cursor.length > 512)
  ) {
    throw new APIError('INVALID_LIBRARIES_RESPONSE');
  }
  return page;
}

export async function createAdminLibrary(
  actor: SessionActor,
  name: string,
  key: string,
  signal: AbortSignal,
  isCurrent: () => boolean,
) {
  if (!validLibraryName(name) || name !== name.trim()) throw new APIError('VALIDATION_FAILED');
  if (!isCurrent()) throw new APIError('WRITE_CONTEXT_MISMATCH');
  const header = await sessionSecurityHeaders(actor, signal);
  if (signal.aborted) throw new DOMException('The request was aborted', 'AbortError');
  if (!isCurrent()) throw new APIError('WRITE_CONTEXT_MISMATCH');
  const result = await api.POST('/admin/libraries', {
    signal,
    body: { name, active: true },
    params: { header: { ...header, 'Idempotency-Key': key } },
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
  if (result.response.status === 422 && result.error?.code === 'VALIDATION_FAILED') {
    throw new APIError('VALIDATION_FAILED', result.error.request_id);
  }
  if (
    result.response.status !== 201 ||
    !validLibrary(result.data) ||
    result.data.name !== name ||
    !result.data.active
  ) {
    throw new APIError('LIBRARY_UNCERTAIN', result.error?.request_id);
  }
  return result.data;
}
