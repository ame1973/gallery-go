import { afterEach, describe, expect, it, vi } from 'vitest';
import type { components } from '../../lib/api/schema';
import { getSource } from './api';
import type { SourceDetail } from './api';
import { checkSource } from './check-api';

const actor = { id: 'admin', scope_id: 'scope', session_id: 'session', active: true };
const csrf = {
  user_id: actor.id,
  scope_id: actor.scope_id,
  session_id: actor.session_id,
  token: 'a'.repeat(43),
};
const source: SourceDetail = {
  id: 'source-one',
  library_id: 'library-one',
  root_name: 'Source',
  mapping: { album_depth: 1, person_depth: 0 },
  active: true,
  configured: true,
  state: 'unknown',
  minimum_files: 1,
  poll_interval_seconds: 60,
  full_scan_interval_seconds: 3600,
  scan_generation: 0,
  version: 1,
  config_version: 1,
  last_checked_at: null,
  last_healthy_at: null,
  last_full_scan_at: null,
  last_error_code: null,
  created_at: '2026-11-26T00:00:00Z',
  updated_at: '2026-11-26T00:00:00Z',
  etag: '"source:source-one:1"',
};
const checked: components['schemas']['Source'] = {
  ...source,
  state: 'healthy',
  version: 2,
  last_checked_at: '2026-11-26T01:00:00Z',
  last_healthy_at: '2026-11-26T01:00:00Z',
};
const resultTag = '"source:source-one:2"';
const key = 'test-source-check';

afterEach(() => vi.unstubAllGlobals());

describe('source reachability request', () => {
  it.each([null, 'W/"source:source-one:1"', '"source:other:1"', '"source:source-one:2"'])(
    'keeps reads available but refuses an invalid source ETag: %s',
    async (tag) => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () =>
          Response.json(source, {
            headers: {
              'X-GalleryGo-Expected-User': actor.id,
              'X-GalleryGo-Expected-Scope': actor.scope_id,
              ...(tag ? { ETag: tag } : {}),
            },
          }),
        ),
      );
      const detail = await getSource(actor, source.id, new AbortController().signal);
      expect(detail.etag).toBeNull();
      await expect(
        checkSource(actor, detail, key, new AbortController().signal, () => true),
      ).rejects.toMatchObject({ code: 'WRITE_CONTEXT_MISMATCH' });
    },
  );

  it('sends an empty body with the observed strong tag and session-bound CSRF', async () => {
    const requests: Request[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (request: Request) => {
        requests.push(request);
        if (request.url.endsWith('/auth/csrf')) return Response.json(csrf);
        return Response.json(checked, { headers: { ETag: resultTag } });
      }),
    );
    await expect(
      checkSource(actor, source, key, new AbortController().signal, () => true),
    ).resolves.toMatchObject({ state: 'healthy', version: 2, etag: resultTag });
    expect(requests).toHaveLength(2);
    expect(requests[1]!.method).toBe('POST');
    expect(new URL(requests[1]!.url).pathname).toBe('/api/v2/admin/sources/source-one/check');
    expect(requests[1]!.headers.get('If-Match')).toBe(source.etag);
    expect(requests[1]!.headers.get('Idempotency-Key')).toBe(key);
    expect(requests[1]!.headers.get('Origin')).toBe(window.location.origin);
    expect(requests[1]!.headers.get('X-CSRF-Token')).toBe(csrf.token);
    expect(await requests[1]!.clone().text()).toBe('');
  });

  it('accepts an unavailable observation without claiming a scan', async () => {
    const unavailable = {
      ...checked,
      state: 'unavailable',
      last_error_code: 'SOURCE_UNAVAILABLE',
      last_healthy_at: null,
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (request: Request) =>
        request.url.endsWith('/auth/csrf')
          ? Response.json(csrf)
          : Response.json(unavailable, { headers: { ETag: resultTag } }),
      ),
    );
    await expect(
      checkSource(actor, source, key, new AbortController().signal, () => true),
    ).resolves.toMatchObject({ state: 'unavailable', scan_generation: 0, last_full_scan_at: null });
  });

  it.each([
    { ...csrf, user_id: 'other' },
    { ...csrf, scope_id: 'other' },
    { ...csrf, session_id: 'other' },
  ])('does not post with a CSRF token for a changed context', async (reply) => {
    const fetch = vi.fn(async () => Response.json(reply));
    vi.stubGlobal('fetch', fetch);
    await expect(
      checkSource(actor, source, key, new AbortController().signal, () => true),
    ).rejects.toMatchObject({ code: 'WRITE_CONTEXT_MISMATCH' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('does not post when the displayed context changes during the CSRF read', async () => {
    let current = true;
    const fetch = vi.fn(async () => {
      current = false;
      return Response.json(csrf);
    });
    vi.stubGlobal('fetch', fetch);
    await expect(
      checkSource(actor, source, key, new AbortController().signal, () => current),
    ).rejects.toMatchObject({ code: 'WRITE_CONTEXT_MISMATCH' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('does not post when an abort-ignoring CSRF read completes after cancellation', async () => {
    const abort = new AbortController();
    const fetch = vi.fn(async () => {
      abort.abort();
      return Response.json(csrf);
    });
    vi.stubGlobal('fetch', fetch);
    await expect(checkSource(actor, source, key, abort.signal, () => true)).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    [{ ...checked, id: 'other' }, resultTag],
    [{ ...checked, version: 3 }, resultTag],
    [{ ...checked, scan_generation: 1 }, resultTag],
    [{ ...checked, config_version: 2 }, resultTag],
    [{ ...checked, state: 'healthy', last_error_code: 'SOURCE_UNAVAILABLE' }, resultTag],
    [{ ...checked, last_checked_at: null }, resultTag],
    [checked, 'W/"source:source-one:2"'],
  ])('treats an inconsistent receipt as uncertain', async (reply, etag) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (request: Request) =>
        request.url.endsWith('/auth/csrf')
          ? Response.json(csrf)
          : Response.json(reply, { headers: { ETag: etag as string } }),
      ),
    );
    await expect(
      checkSource(actor, source, key, new AbortController().signal, () => true),
    ).rejects.toMatchObject({ code: 'SOURCE_CHECK_UNCERTAIN' });
  });

  it.each([
    [401, 'UNAUTHENTICATED'],
    [403, 'ADMIN_REQUIRED'],
    [403, 'CSRF_REJECTED'],
    [409, 'VERSION_CONFLICT'],
  ])('preserves a known %i rejection without returning internal details', async (status, code) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (request: Request) =>
        request.url.endsWith('/auth/csrf')
          ? Response.json(csrf)
          : Response.json({ code, detail: '/private/path' }, { status: status as number }),
      ),
    );
    const error = await checkSource(
      actor,
      source,
      key,
      new AbortController().signal,
      () => true,
    ).catch((value: unknown) => value);
    expect(error).toMatchObject({ code });
    expect(String(error)).not.toContain('/private/path');
  });
});
