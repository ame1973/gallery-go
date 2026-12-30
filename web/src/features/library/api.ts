import { api } from '../../lib/api/client';
import { checkReadEcho, identityHeaders } from '../../lib/api/read-identity';
import type { ReadActor } from '../../lib/api/read-identity';
import type { components, operations } from '../../lib/api/schema';
import { APIError, sessionSecurityHeaders } from '../auth/api';
import type { SessionActor } from '../auth/api';

type AlbumQuery = NonNullable<operations['listAlbums']['parameters']['query']>;
export type AlbumSort = NonNullable<AlbumQuery['sort']>;
export type Album = components['schemas']['Album'];
export type Media = components['schemas']['Media'];
type Variant = components['schemas']['Variant'];

type Failure = { response: Response; error?: components['schemas']['Problem'] };

function failure(result: Failure): never {
  const code =
    result.response.status === 401
      ? 'UNAUTHENTICATED'
      : result.response.status === 404
        ? 'NOT_FOUND'
        : result.response.status === 400 && result.error?.code === 'INVALID_READ_CONTEXT'
          ? 'READ_CONTEXT_MISMATCH'
          : (result.error?.code ??
            (result.response.status === 403
              ? 'FORBIDDEN'
              : result.response.status === 409
                ? 'VERSION_CONFLICT'
                : undefined));
  throw new APIError(code ?? 'INTERNAL_ERROR', result.error?.request_id);
}

export async function listRootCollections(
  actor: ReadActor,
  cursor: string | null,
  signal: AbortSignal,
) {
  const result = await api.GET('/favorite-collections', {
    signal,
    headers: identityHeaders(actor),
    params: { query: { root: true, limit: 30, ...(cursor && { cursor }) } },
  });
  if (!result.data) return failure(result);
  checkReadEcho(result.response, actor);
  const page = result.data;
  if (
    page.items.length > 30 ||
    page.items.some(
      (item) =>
        !safeID(item.id) ||
        item.parent_id !== null ||
        typeof item.name !== 'string' ||
        !item.name.trim(),
    ) ||
    (page.has_more ? !page.next_cursor || page.next_cursor.length > 512 : page.next_cursor !== null)
  ) {
    throw new APIError('INVALID_COLLECTION_RESPONSE');
  }
  return page;
}

export async function createRootCollection(
  actor: SessionActor,
  command: { name: string; key: string },
  signal: AbortSignal,
) {
  const header = {
    ...(await sessionSecurityHeaders(actor, signal)),
    'Idempotency-Key': command.key,
  };
  const result = await api.POST('/favorite-collections', {
    signal,
    params: { header },
    body: { name: command.name },
  });
  if (!result.data) return failure(result);
  if (
    result.response.status !== 201 ||
    !safeID(result.data.id) ||
    result.data.parent_id !== null ||
    result.data.name !== command.name
  ) {
    throw new APIError('INVALID_COLLECTION_RESPONSE');
  }
}

export async function listSearchSources(
  actor: ReadActor,
  cursor: string | undefined,
  signal: AbortSignal,
) {
  const result = await api.GET('/search/sources', {
    signal,
    headers: identityHeaders(actor),
    params: { query: { limit: 30, ...(cursor && { cursor }) } },
  });
  if (!result.data) return failure(result);
  checkReadEcho(result.response, actor);
  const page = result.data;
  if (
    page.items.length > 30 ||
    page.items.some(
      (item) =>
        !safeID(item.id) ||
        item.id.trim() !== item.id ||
        new TextEncoder().encode(item.id).length > 64 ||
        typeof item.library_name !== 'string' ||
        typeof item.example_title !== 'string',
    ) ||
    (page.has_more ? !page.next_cursor || page.next_cursor.length > 512 : page.next_cursor !== null)
  )
    throw new APIError('INVALID_SOURCE_RESPONSE');
  return page;
}

export async function listAlbums(
  actor: ReadActor,
  filters: Pick<
    AlbumQuery,
    | 'source_id'
    | 'title_contains'
    | 'tag_contains'
    | 'sort'
    | 'favorite'
    | 'favorite_collection_id'
    | 'favorite_unfiled'
    | 'cursor'
  >,
  signal: AbortSignal,
) {
  const result = await api.GET('/albums', {
    signal,
    headers: identityHeaders(actor),
    params: { query: { ...filters, limit: 30 } },
  });
  if (!result.data) return failure(result);
  checkReadEcho(result.response, actor);
  return result.data;
}

export async function getAlbum(actor: ReadActor, id: string, signal: AbortSignal) {
  const result = await api.GET('/albums/{album_id}', {
    signal,
    headers: identityHeaders(actor),
    params: { path: { album_id: id } },
  });
  if (!result.data) return failure(result);
  checkReadEcho(result.response, actor);
  if (result.data.id !== id) throw new APIError('INVALID_ALBUM_RESPONSE');
  return result.data;
}

export async function listPeople(
  actor: ReadActor,
  cursor: string | null,
  signal: AbortSignal,
  name?: string,
) {
  const result = await api.GET('/people', {
    signal,
    headers: identityHeaders(actor),
    params: {
      query: {
        limit: 30,
        ...(cursor && { cursor }),
        ...(name !== undefined && { name_contains: name }),
      },
    },
  });
  if (!result.data) return failure(result);
  checkReadEcho(result.response, actor);
  return result.data;
}

export async function getPerson(actor: ReadActor, id: string, signal: AbortSignal) {
  const result = await api.GET('/people/{person_id}', {
    signal,
    headers: identityHeaders(actor),
    params: { path: { person_id: id } },
  });
  if (!result.data) return failure(result);
  checkReadEcho(result.response, actor);
  if (result.data.id !== id) throw new APIError('INVALID_PERSON_RESPONSE');
  return result.data;
}

export async function listPersonAlbums(
  actor: ReadActor,
  id: string,
  cursor: string | null,
  signal: AbortSignal,
) {
  const result = await api.GET('/people/{person_id}/albums', {
    signal,
    headers: identityHeaders(actor),
    params: { path: { person_id: id }, query: { limit: 30, ...(cursor && { cursor }) } },
  });
  if (!result.data) return failure(result);
  checkReadEcho(result.response, actor);
  return result.data;
}

export type FavoriteSnapshot = { value: components['schemas']['AlbumFavorite']; etag: string };
type FavoriteCommand = { albumID: string; etag: string; key: string } & (
  { add: false } | { add: true; collectionID?: string | null }
);

export async function getCollection(actor: ReadActor, id: string, signal: AbortSignal) {
  const result = await api.GET('/favorite-collections/{collection_id}', {
    signal,
    headers: identityHeaders(actor),
    params: { path: { collection_id: id } },
  });
  if (!result.data) return failure(result);
  checkReadEcho(result.response, actor);
  if (result.data.id !== id || typeof result.data.name !== 'string' || !result.data.name.trim()) {
    throw new APIError('INVALID_COLLECTION_RESPONSE');
  }
  const tag = result.response.headers.get('ETag');
  // A missing validator must not turn an otherwise readable folder into an editable one.
  return { ...result.data, etag: tag && /^"[!#-~]+"$/.test(tag) ? tag : null };
}

export type DeleteChoice = components['schemas']['FavoriteCollectionDeleteAction'];
export type DeletePreview = components['schemas']['FavoriteCollectionDeleteRequest'];

export async function previewCollectionDeletion(
  actor: ReadActor,
  id: string,
  action: DeleteChoice,
  signal: AbortSignal,
): Promise<DeletePreview> {
  const result = await api.GET('/favorite-collections/{collection_id}/deletion-preview', {
    signal,
    headers: identityHeaders(actor),
    params: { path: { collection_id: id }, query: { action } },
  });
  if (!result.data) return failure(result);
  checkReadEcho(result.response, actor);
  const data = result.data;
  if (
    result.response.status !== 200 ||
    data.action !== action ||
    data.includes_descendants !== true ||
    data.hidden_items_may_be_affected !== true ||
    typeof data.confirmation_token !== 'string' ||
    !/^[a-f0-9]{64}$/.test(data.confirmation_token)
  )
    throw new APIError('INVALID_DELETE_PREVIEW');
  return { action, confirmation_token: data.confirmation_token };
}

export async function deleteCollection(
  actor: SessionActor,
  id: string,
  etag: string,
  preview: DeletePreview,
  signal: AbortSignal,
  isCurrent: () => boolean,
) {
  const headers = await sessionSecurityHeaders(actor, signal);
  if (signal.aborted || !isCurrent()) throw new APIError('WRITE_CONTEXT_MISMATCH');
  const result = await api.DELETE('/favorite-collections/{collection_id}', {
    signal,
    params: {
      path: { collection_id: id },
      header: { ...headers, 'If-Match': etag, 'Idempotency-Key': crypto.randomUUID() },
    },
    body: preview,
  });
  if (result.response.status !== 204) return failure(result);
}

export async function renameCollection(
  actor: SessionActor,
  command: { id: string; name: string; etag: string; key: string },
  signal: AbortSignal,
) {
  const header = {
    ...(await sessionSecurityHeaders(actor, signal)),
    'If-Match': command.etag,
    'Idempotency-Key': command.key,
  };
  const result = await api.PATCH('/favorite-collections/{collection_id}', {
    signal,
    params: { path: { collection_id: command.id }, header },
    body: { name: command.name },
  });
  if (!result.data) return failure(result);
  if (
    result.response.status !== 200 ||
    result.data.id !== command.id ||
    result.data.name !== command.name ||
    result.data.parent_id !== null
  )
    throw new APIError('INVALID_COLLECTION_RESPONSE');
}

export async function getFavorite(
  actor: ReadActor,
  albumID: string,
  signal: AbortSignal,
): Promise<FavoriteSnapshot> {
  const result = await api.GET('/favorites/{album_id}', {
    signal,
    headers: identityHeaders(actor),
    params: { path: { album_id: albumID } },
  });
  if (!result.data) return failure(result);
  checkReadEcho(result.response, actor);
  const etag = result.response.headers.get('ETag');
  const value = result.data;
  if (
    !etag ||
    !/^"[!#-~]+"$/.test(etag) ||
    value.album_id !== albumID ||
    typeof value.favorited !== 'boolean' ||
    (value.collection_id !== null && (!value.favorited || !safeID(value.collection_id)))
  )
    throw new APIError('INVALID_FAVORITE_RESPONSE');
  return { value, etag };
}

export async function saveFavorite(
  actor: SessionActor,
  command: FavoriteCommand,
  signal: AbortSignal,
) {
  const header = {
    ...(await sessionSecurityHeaders(actor, signal)),
    'If-Match': command.etag,
    'Idempotency-Key': command.key,
  };
  const options = { signal, params: { path: { album_id: command.albumID }, header } };
  const destination = command.add ? command.collectionID : undefined;
  const result = command.add
    ? await api.PUT('/favorites/{album_id}', {
        ...options,
        body: destination === undefined ? {} : { collection_id: destination },
      })
    : await api.DELETE('/favorites/{album_id}', options);
  if (!result.data) return failure(result);
  // A receipt describes this command, not necessarily the current assignment.
  if (
    result.data.album_id !== command.albumID ||
    result.data.favorited !== command.add ||
    result.data.collection_id !== (destination ?? null)
  )
    throw new APIError('INVALID_FAVORITE_RESPONSE');
}

export type RatingSnapshot = { value: components['schemas']['AlbumRating']; etag: string };
export type RatingCommand = { albumID: string; rating: number | null; etag: string; key: string };

export async function getRating(
  actor: ReadActor,
  albumID: string,
  signal: AbortSignal,
): Promise<RatingSnapshot> {
  const result = await api.GET('/albums/{album_id}/rating', {
    signal,
    headers: identityHeaders(actor),
    params: { path: { album_id: albumID } },
  });
  if (!result.data) return failure(result);
  checkReadEcho(result.response, actor);
  const etag = result.response.headers.get('ETag');
  if (
    !etag?.startsWith('"') ||
    !etag.endsWith('"') ||
    etag.indexOf('"', 1) !== etag.length - 1 ||
    result.data.album_id !== albumID ||
    (result.data.rating !== null &&
      (!Number.isInteger(result.data.rating) || result.data.rating < 1 || result.data.rating > 5))
  ) {
    throw new APIError('INVALID_RATING_RESPONSE');
  }
  return { value: result.data, etag };
}

export async function saveRating(actor: SessionActor, command: RatingCommand, signal: AbortSignal) {
  const header = {
    ...(await sessionSecurityHeaders(actor, signal)),
    'If-Match': command.etag,
    'Idempotency-Key': command.key,
  };
  const options = { signal, params: { path: { album_id: command.albumID }, header } };
  const result =
    command.rating === null
      ? await api.DELETE('/albums/{album_id}/rating', options)
      : await api.PUT('/albums/{album_id}/rating', {
          ...options,
          body: { rating: command.rating },
        });
  if (!result.data) return failure(result);
}

export async function searchMedia(
  actor: ReadActor,
  text: string,
  cursor: string | undefined,
  signal: AbortSignal,
  kind?: Media['kind'],
) {
  const result = await api.GET('/media', {
    signal,
    headers: identityHeaders(actor),
    params: {
      query: {
        filename_contains: text,
        ...(kind && { kind }),
        limit: 30,
        ...(cursor && { cursor }),
      },
    },
  });
  if (!result.data) return failure(result);
  checkReadEcho(result.response, actor);
  if (
    result.data.items.length > 30 ||
    result.data.items.some(
      (item) =>
        (kind !== undefined && item.kind !== kind) ||
        !safeID(item.id) ||
        !safeID(item.album_id) ||
        /[/\\]/u.test(item.file_name),
    )
  ) {
    throw new APIError('INVALID_MEDIA_RESPONSE');
  }
  return result.data;
}

export async function listMedia(
  actor: ReadActor,
  id: string,
  cursor: string | null,
  signal: AbortSignal,
) {
  const result = await api.GET('/albums/{album_id}/media', {
    signal,
    headers: identityHeaders(actor),
    params: { path: { album_id: id }, query: { limit: 30, ...(cursor && { cursor }) } },
  });
  if (!result.data) return failure(result);
  checkReadEcho(result.response, actor);
  if (result.data.items.some((item) => !safeID(item.id) || item.album_id !== id)) {
    throw new APIError('INVALID_MEDIA_RESPONSE');
  }
  return result.data;
}

export async function getMedia(actor: ReadActor, id: string, signal: AbortSignal) {
  const result = await api.GET('/media/{media_id}', {
    signal,
    headers: identityHeaders(actor),
    params: { path: { media_id: id } },
  });
  if (!result.data) return failure(result);
  checkReadEcho(result.response, actor);
  if (result.data.id !== id || !safeID(result.data.album_id)) {
    throw new APIError('INVALID_MEDIA_RESPONSE');
  }
  return result.data;
}

export type PreviewPurpose = 'thumbnail' | 'display';

const preferred: Record<PreviewPurpose, readonly string[]> = {
  thumbnail: ['thumb_320', 'poster_720', 'thumb_720', 'display_1920'],
  display: ['display_1920', 'poster_720', 'thumb_720', 'thumb_320'],
};

export function choosePreview(items: Variant[], purpose: PreviewPurpose = 'thumbnail') {
  const candidates = items.filter(
    (item) =>
      safeID(item.id) &&
      ['image/webp', 'image/jpeg', 'image/png', 'image/avif'].includes(item.mime) &&
      item.width !== null &&
      item.height !== null &&
      item.width > 0 &&
      item.height > 0 &&
      item.width <= 1920 &&
      item.height <= 1920 &&
      item.size_bytes > 0 &&
      item.size_bytes <= 8 * 1024 * 1024,
  );
  for (const preset of preferred[purpose]) {
    const candidate = candidates.find((item) => item.preset_key === preset);
    if (candidate) return candidate;
  }
  return candidates[0];
}

export function safeID(id: string) {
  return (
    typeof id === 'string' &&
    id.length > 0 &&
    id.length <= 128 &&
    id !== '.' &&
    id !== '..' &&
    !/[\\/\p{Cc}\p{Cf}\p{Cs}]/u.test(id)
  );
}

export async function previewURL(
  actor: ReadActor,
  mediaID: string,
  signal: AbortSignal,
  revision?: string | null,
  purpose: PreviewPurpose = 'thumbnail',
) {
  if (!safeID(mediaID) || revision === null) return null;
  const result = await api.GET('/media/{media_id}/variants', {
    signal,
    headers: identityHeaders(actor),
    params: { path: { media_id: mediaID }, query: { limit: 100 } },
  });
  if (!result.data) return failure(result);
  checkReadEcho(result.response, actor);
  const encoder = new TextEncoder();
  const items = result.data.items.filter(
    (item) =>
      safeID(item.revision_id) &&
      encoder.encode(item.revision_id).length <= 128 &&
      (revision === undefined || item.revision_id === revision),
  );
  const candidate = choosePreview(items, purpose);
  if (!candidate) return null;
  const expected = new URLSearchParams({
    expected_user_id: actor.id,
    expected_scope_id: actor.scope_id,
    expected_revision_id: candidate.revision_id,
  });
  // Construct only the documented same-origin route; never navigate to a server-supplied URL.
  return `/api/v2/media/${encodeURIComponent(mediaID)}/variants/${encodeURIComponent(candidate.id)}/content?${expected}`;
}
