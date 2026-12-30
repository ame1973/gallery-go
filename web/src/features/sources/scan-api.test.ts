import { afterEach, describe, expect, it, vi } from 'vitest';
import { requestScan } from './scan-api';

const source = { kind: 'source', id: 'source-one', mode: 'full' } as const;

const actor = { id: 'admin', scope_id: 'scope', session_id: 'session', active: true };
const csrf = {
  user_id: actor.id,
  scope_id: actor.scope_id,
  session_id: actor.session_id,
  token: 'a'.repeat(43),
};
const accepted = { id: 'scan-job', kind: 'scan', resource_key: 'source:source-one' };
const key = 'scan-test-key';

afterEach(() => vi.unstubAllGlobals());

describe('scan request security', () => {
  it('sends a full scan for only the displayed source with session-bound headers', async () => {
    const fetch = vi.fn(async (request: Request) => {
      if (request.url.endsWith('/auth/csrf')) return Response.json(csrf);
      expect(request.method).toBe('POST');
      expect(new URL(request.url).pathname).toBe('/api/v2/admin/scans');
      expect(request.headers.get('Origin')).toBe(window.location.origin);
      expect(request.headers.get('X-CSRF-Token')).toBe(csrf.token);
      expect(request.headers.get('Idempotency-Key')).toBe(key);
      expect(await request.json()).toEqual({ mode: 'full', source_id: 'source-one' });
      return Response.json(accepted, { status: 202 });
    });
    vi.stubGlobal('fetch', fetch);
    await expect(
      requestScan(actor, source, key, new AbortController().signal, () => true),
    ).resolves.toBe('scan-job');
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each([
    { ...csrf, user_id: 'another-admin' },
    { ...csrf, scope_id: 'another-scope' },
    { ...csrf, session_id: 'another-session' },
  ])('refuses a CSRF token belonging to a changed context', async (reply) => {
    const fetch = vi.fn(async () => Response.json(reply));
    vi.stubGlobal('fetch', fetch);
    await expect(
      requestScan(actor, source, key, new AbortController().signal, () => true),
    ).rejects.toMatchObject({ code: 'WRITE_CONTEXT_MISMATCH' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('does not post if the displayed context changes during the CSRF read', async () => {
    let current = true;
    const fetch = vi.fn(async () => {
      current = false;
      return Response.json(csrf);
    });
    vi.stubGlobal('fetch', fetch);
    await expect(
      requestScan(actor, source, key, new AbortController().signal, () => current),
    ).rejects.toMatchObject({ code: 'WRITE_CONTEXT_MISMATCH' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('does not post if cancellation occurs during an abort-ignoring CSRF read', async () => {
    const request = new AbortController();
    const fetch = vi.fn(async () => {
      request.abort();
      return Response.json(csrf);
    });
    vi.stubGlobal('fetch', fetch);
    await expect(requestScan(actor, source, key, request.signal, () => true)).rejects.toMatchObject(
      { name: 'AbortError' },
    );
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    { ...accepted, id: '../bad' },
    { ...accepted, kind: 'other' },
    { ...accepted, resource_key: 'source:another' },
  ])('treats a malformed acceptance as uncertain', async (job) => {
    const fetch = vi.fn(async (request: Request) =>
      request.url.endsWith('/auth/csrf')
        ? Response.json(csrf)
        : Response.json(job, { status: 202 }),
    );
    vi.stubGlobal('fetch', fetch);
    await expect(
      requestScan(actor, source, key, new AbortController().signal, () => true),
    ).rejects.toMatchObject({ code: 'SCAN_UNCERTAIN' });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each([
    [401, 'UNAUTHENTICATED', 'UNAUTHENTICATED'],
    [403, 'ADMIN_REQUIRED', 'ADMIN_REQUIRED'],
    [403, 'CSRF_REJECTED', 'CSRF_REJECTED'],
    [404, 'NOT_FOUND', 'SCAN_SOURCE_UNAVAILABLE'],
  ])('preserves a definitive %i security rejection', async (status, code, expected) => {
    const fetch = vi.fn(async (request: Request) =>
      request.url.endsWith('/auth/csrf')
        ? Response.json(csrf)
        : Response.json({ code, detail: '/private/secret' }, { status }),
    );
    vi.stubGlobal('fetch', fetch);
    const failure = await requestScan(
      actor,
      source,
      key,
      new AbortController().signal,
      () => true,
    ).catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: expected });
    expect(String(failure)).not.toContain('/private/secret');
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each([
    { ...source, id: '../outside' },
    { kind: 'album', mode: 'incremental', id: '' },
    { kind: 'album', mode: 'incremental', id: '../outside' },
    { kind: 'album', mode: 'incremental', id: '圖'.repeat(22) },
  ] as const)('rejects an invalid $kind ID before fetching a token', async (target) => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    await expect(
      requestScan(actor, target, key, new AbortController().signal, () => true),
    ).rejects.toMatchObject({ code: 'WRITE_CONTEXT_MISMATCH' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('treats a server failure after posting as uncertain', async () => {
    const fetch = vi.fn(async (request: Request) =>
      request.url.endsWith('/auth/csrf')
        ? Response.json(csrf)
        : Response.json({ code: 'INTERNAL_ERROR' }, { status: 503 }),
    );
    vi.stubGlobal('fetch', fetch);
    await expect(
      requestScan(actor, source, key, new AbortController().signal, () => true),
    ).rejects.toMatchObject({ code: 'SCAN_UNCERTAIN' });
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
