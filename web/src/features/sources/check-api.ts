import { api } from '../../lib/api/client';
import { APIError, sessionSecurityHeaders } from '../auth/api';
import type { SessionActor } from '../auth/api';
import { validSource } from './api';
import type { SourceDetail } from './api';

// The returned observation is a versioned receipt, not proof of a scan or image storage.
export async function checkSource(
  actor: SessionActor,
  snapshot: SourceDetail,
  key: string,
  signal: AbortSignal,
  isCurrent: () => boolean,
): Promise<SourceDetail> {
  if (
    !validSource(snapshot) ||
    snapshot.id.length > 64 ||
    snapshot.version >= Number.MAX_SAFE_INTEGER ||
    snapshot.etag !== `"source:${snapshot.id}:${snapshot.version}"` ||
    !isCurrent()
  )
    throw new APIError('WRITE_CONTEXT_MISMATCH');
  const headers = await sessionSecurityHeaders(actor, signal);
  if (signal.aborted) throw new DOMException('The request was aborted', 'AbortError');
  if (!isCurrent()) throw new APIError('WRITE_CONTEXT_MISMATCH');
  const result = await api.POST('/admin/sources/{source_id}/check', {
    signal,
    params: {
      path: { source_id: snapshot.id },
      header: { ...headers, 'If-Match': snapshot.etag, 'Idempotency-Key': key },
    },
  });
  if (result.response.status === 401) throw new APIError('UNAUTHENTICATED');
  if (
    result.response.status === 403 &&
    ['ADMIN_REQUIRED', 'CSRF_REJECTED', 'ORIGIN_REJECTED'].includes(result.error?.code ?? '')
  )
    throw new APIError(result.error!.code);
  if (result.response.status === 409 && result.error?.code === 'VERSION_CONFLICT')
    throw new APIError('VERSION_CONFLICT');
  const source = result.data;
  const etag = result.response.headers.get('ETag');
  if (
    result.response.status !== 200 ||
    !validSource(source) ||
    source.id !== snapshot.id ||
    source.version !== snapshot.version + 1 ||
    source.config_version !== snapshot.config_version ||
    source.root_name !== snapshot.root_name ||
    source.library_id !== snapshot.library_id ||
    source.active !== snapshot.active ||
    source.configured !== snapshot.configured ||
    source.mapping.album_depth !== snapshot.mapping.album_depth ||
    source.mapping.person_depth !== snapshot.mapping.person_depth ||
    source.minimum_files !== snapshot.minimum_files ||
    source.poll_interval_seconds !== snapshot.poll_interval_seconds ||
    source.full_scan_interval_seconds !== snapshot.full_scan_interval_seconds ||
    source.scan_generation !== snapshot.scan_generation ||
    source.last_full_scan_at !== snapshot.last_full_scan_at ||
    typeof source.last_checked_at !== 'string' ||
    !(
      (source.state === 'healthy' && source.last_error_code === null) ||
      (source.state === 'unavailable' &&
        (source.last_error_code === 'SOURCE_UNAVAILABLE' ||
          source.last_error_code === 'SOURCE_NOT_CONFIGURED'))
    ) ||
    etag !== `"source:${source.id}:${source.version}"`
  )
    throw new APIError('SOURCE_CHECK_UNCERTAIN');
  return { ...source, etag };
}
