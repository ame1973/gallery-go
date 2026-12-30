import { api } from '../../lib/api/client';
import { checkReadEcho, identityHeaders } from '../../lib/api/read-identity';
import { APIError, sessionSecurityHeaders, type AuthenticatedUser } from '../auth/api';
import { sessionHintRevision } from '../auth/session-signal';
import { safeID, type Album } from './api';

function requireAdmin(user: AuthenticatedUser, id: string) {
  if (user.role !== 'admin' || !user.active || !safeID(id)) throw new APIError('FORBIDDEN');
}

function checkAccess(status: number) {
  if (status === 401) throw new APIError('UNAUTHENTICATED');
  if (status === 403) throw new APIError('FORBIDDEN');
  if (status === 404) throw new APIError('NOT_FOUND');
}

export async function getAlbumPreferences(
  user: AuthenticatedUser,
  album: Album,
  signal: AbortSignal,
) {
  requireAdmin(user, album.id);
  const { data, response } = await api.GET('/admin/albums/{album_id}', {
    signal,
    headers: identityHeaders(user),
    params: { path: { album_id: album.id } },
  });
  checkAccess(response.status);
  if (response.status === 400 || response.status === 409)
    throw new APIError('READ_CONTEXT_MISMATCH');
  if (response.status !== 200 || !data) throw new APIError('INVALID_ALBUM_RESPONSE');
  checkReadEcho(response, user);
  const etag = response.headers.get('ETag');
  if (
    data.id !== album.id ||
    !Number.isSafeInteger(data.version) ||
    data.version < 1 ||
    data.version !== album.version ||
    etag !== `"album:${album.id}:${data.version}"` ||
    !/^"[!#-~]+"$/.test(etag) ||
    typeof data.source_name !== 'string' ||
    (data.display_name !== null && typeof data.display_name !== 'string') ||
    (data.display_name ?? data.source_name) !== album.title
  )
    throw new APIError('INVALID_ALBUM_RESPONSE');
  return {
    source: data.source_name,
    override: data.display_name,
    coverPreference: data.cover_override_id,
    etag,
  };
}

export type PreferenceCommand = { id: string; etag: string; key: string } & (
  { name: string } | { cover: string; revision: string | null }
);

export async function saveAlbumPreference(
  user: AuthenticatedUser,
  command: PreferenceCommand,
  signal: AbortSignal,
  isCurrent: () => boolean,
) {
  requireAdmin(user, command.id);
  const hint = sessionHintRevision();
  const headers = await sessionSecurityHeaders(user, signal);
  if (signal.aborted || hint !== sessionHintRevision() || !isCurrent())
    throw new APIError('WRITE_CONTEXT_MISMATCH');
  const { data, response, error } = await api.PATCH('/admin/albums/{album_id}', {
    signal,
    params: {
      path: { album_id: command.id },
      header: { ...headers, 'If-Match': command.etag, 'Idempotency-Key': command.key },
    },
    body: 'cover' in command ? { cover_media_id: command.cover } : { display_name: command.name },
  });
  checkAccess(response.status);
  if ('cover' in command && response.status === 422 && error?.code === 'VALIDATION_FAILED')
    throw new APIError('INVALID_ALBUM_COVER');
  if (response.status === 409)
    throw new APIError(
      error?.code === 'VERSION_CONFLICT' ? 'VERSION_CONFLICT' : 'IDEMPOTENCY_CONFLICT',
    );
  // A matching receipt can be historical. The caller always rereads the visible album.
  if (
    response.status !== 200 ||
    data?.id !== command.id ||
    ('cover' in command
      ? data.cover_override_id !== (command.cover || null)
      : data.display_name !== (command.name || null))
  ) {
    throw new APIError('INVALID_ALBUM_RESPONSE');
  }
}
