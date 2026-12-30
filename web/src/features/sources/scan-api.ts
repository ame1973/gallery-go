import { api } from '../../lib/api/client';
import { APIError, sessionSecurityHeaders } from '../auth/api';
import type { SessionActor } from '../auth/api';
import { safeID } from '../library/api';

export type ScanMode = import('../../lib/api/schema').components['schemas']['ScanRequest']['mode'];

export async function requestSourceScan(
  actor: SessionActor,
  sourceID: string,
  key: string,
  signal: AbortSignal,
  isCurrent: () => boolean,
  mode: ScanMode = 'full',
) {
  if (!safeID(sourceID) || sourceID.length > 64 || !isCurrent()) {
    throw new APIError('WRITE_CONTEXT_MISMATCH');
  }
  const header = await sessionSecurityHeaders(actor, signal);
  if (signal.aborted) throw new DOMException('The request was aborted', 'AbortError');
  if (!isCurrent()) throw new APIError('WRITE_CONTEXT_MISMATCH');
  const result = await api.POST('/admin/scans', {
    signal,
    body: { mode, source_id: sourceID },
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
  if (result.response.status === 404) {
    throw new APIError('SCAN_SOURCE_UNAVAILABLE', result.error?.request_id);
  }
  if (
    result.response.status !== 202 ||
    !result.data ||
    !safeID(result.data.id) ||
    result.data.kind !== 'scan' ||
    result.data.resource_key !== `source:${sourceID}`
  ) {
    throw new APIError('SCAN_UNCERTAIN', result.error?.request_id);
  }
  return result.data.id;
}
