import { afterEach, describe, expect, it, vi } from 'vitest';
import { getUser } from './api';
import { setRegularAccountActive, setRegularOriginalDownloads } from './status-api';

const actor = { id: 'admin', scope_id: 'scope', session_id: 'session', active: true };
const account = {
  id: 'reader',
  username: 'reader',
  role: 'user' as const,
  active: true,
  scope_id: 'reader-scope',
  version: 3,
  download_original: true,
  etag: '"user:reader:3"',
};
const csrf = { user_id: 'admin', scope_id: 'scope', session_id: 'session', token: 'a'.repeat(43) };
const echo = { 'X-GalleryGo-Expected-User': 'admin', 'X-GalleryGo-Expected-Scope': 'scope' };
const updated = { ...account, active: false, scope_id: 'new-scope', version: 4 };
const signal = () => new AbortController().signal;
const problem = (status: number, code: string) =>
  Response.json({ status, code, request_id: 'id' }, { status });
afterEach(() => vi.unstubAllGlobals());

describe('regular account status API', () => {
  it('retains only the exact strong ETag on a bound detail response', async () => {
    let tag = account.etag;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json(account, { headers: { ...echo, ETag: tag } })),
    );
    expect((await getUser(actor, 'reader', signal())).etag).toBe(account.etag);
    for (tag of ['', 'W/"user:reader:3"', '"user:reader:4"', '"user:other:3"'])
      expect((await getUser(actor, 'reader', signal())).etag).toBeNull();
  });

  it('sends only the active flag with the displayed ETag and a matching session token', async () => {
    const requests: Request[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (request: Request) => {
        requests.push(request);
        return request.method === 'GET'
          ? Response.json(csrf)
          : Response.json(updated, { headers: { ETag: '"user:reader:4"' } });
      }),
    );
    const result = await setRegularAccountActive(actor, account, signal(), () => true);
    expect(result).toMatchObject({ active: false, scope_id: 'new-scope', etag: '"user:reader:4"' });
    expect(requests).toHaveLength(2);
    expect(requests[1]!.method).toBe('PATCH');
    expect(requests[1]!.headers.get('If-Match')).toBe(account.etag);
    expect(requests[1]!.headers.get('X-CSRF-Token')).toBe(csrf.token);
    expect(await requests[1]!.clone().json()).toEqual({ active: false });
    expect(requests[1]!.headers.get('Idempotency-Key')).toBeNull();
  });

  it('enables a disabled regular account only after the same fences', async () => {
    const disabled = { ...updated, etag: '"user:reader:4"' };
    const enabled = { ...updated, active: true, scope_id: 'third-scope', version: 5 };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (request: Request) =>
        request.method === 'GET'
          ? Response.json(csrf)
          : Response.json(enabled, { headers: { ETag: '"user:reader:5"' } }),
      ),
    );
    expect(await setRegularAccountActive(actor, disabled, signal(), () => true)).toMatchObject({
      active: true,
    });
  });

  it.each([
    { ...account, etag: null },
    { ...account, etag: 'W/"user:reader:3"' },
    { ...account, etag: '"user:reader:2"' },
    { ...account, id: 'admin', etag: '"user:admin:3"' },
    { ...account, role: 'admin' as const },
    {
      ...account,
      version: Number.MAX_SAFE_INTEGER,
      etag: `"user:reader:${Number.MAX_SAFE_INTEGER}"`,
    },
  ])('refuses invalid or prohibited account snapshots before requesting a token', async (bad) => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    await expect(setRegularAccountActive(actor, bad, signal(), () => true)).rejects.toMatchObject({
      code: 'WRITE_CONTEXT_MISMATCH',
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    'updates only original-download permission for active=%s',
    async (active) => {
      const before = { ...account, active, download_original: false };
      const after = { ...before, download_original: true, scope_id: 'new-scope', version: 4 };
      const fetch = vi.fn(async (request: Request) => {
        if (request.method === 'GET') return Response.json(csrf);
        expect(request.method).toBe('PATCH');
        expect(request.headers.get('If-Match')).toBe('"user:reader:3"');
        expect(await request.json()).toEqual({ download_original: true });
        return Response.json(after, { headers: { ETag: '"user:reader:4"' } });
      });
      vi.stubGlobal('fetch', fetch);
      expect(await setRegularOriginalDownloads(actor, before, signal(), () => true)).toMatchObject({
        active,
        download_original: true,
        scope_id: 'new-scope',
        etag: '"user:reader:4"',
      });
      expect(fetch).toHaveBeenCalledTimes(2);
    },
  );
  it('revokes original-download permission without modifying account status', async () => {
    const after = { ...account, download_original: false, scope_id: 'new-scope', version: 4 };
    const fetch = vi.fn(async (request: Request) => {
      if (request.method === 'GET') return Response.json(csrf);
      expect(await request.json()).toEqual({ download_original: false });
      return Response.json(after, { headers: { ETag: '"user:reader:4"' } });
    });
    vi.stubGlobal('fetch', fetch);
    expect(await setRegularOriginalDownloads(actor, account, signal(), () => true)).toMatchObject({
      active: true,
      download_original: false,
    });
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it.each([
    { ...account, role: 'admin' as const },
    { ...account, id: 'admin', etag: '"user:admin:3"' },
    { ...account, etag: null },
    { ...account, etag: 'W/"user:reader:3"' },
  ])('rejects invalid original-download targets without sending a request', async (snapshot) => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    await expect(
      setRegularOriginalDownloads(actor, snapshot, signal(), () => true),
    ).rejects.toMatchObject({ code: 'WRITE_CONTEXT_MISMATCH' });
    expect(fetch).not.toHaveBeenCalled();
  });
  it.each([
    { ...account, active: false, download_original: false, scope_id: 'new', version: 4 },
    { ...account, active: true, download_original: true, scope_id: 'new', version: 4 },
    { ...account, active: true, download_original: false, scope_id: account.scope_id, version: 4 },
  ])('treats a mismatched original-download response as uncertain', async (bad) => {
    const fetch = vi.fn(async (request: Request) =>
      request.method === 'GET'
        ? Response.json(csrf)
        : Response.json(bad, { headers: { ETag: '"user:reader:4"' } }),
    );
    vi.stubGlobal('fetch', fetch);
    await expect(
      setRegularOriginalDownloads(actor, account, signal(), () => true),
    ).rejects.toMatchObject({ code: 'USER_STATUS_UNCERTAIN' });
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it('refuses an original-download change after the session is replaced', async () => {
    const fetch = vi.fn(async () => Response.json({ ...csrf, session_id: 'other' }));
    vi.stubGlobal('fetch', fetch);
    await expect(
      setRegularOriginalDownloads(actor, account, signal(), () => true),
    ).rejects.toMatchObject({ code: 'WRITE_CONTEXT_MISMATCH' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it('refuses a replaced session and a context change while fetching CSRF', async () => {
    const fetch = vi.fn(async () => Response.json({ ...csrf, session_id: 'different' }));
    vi.stubGlobal('fetch', fetch);
    await expect(
      setRegularAccountActive(actor, account, signal(), () => true),
    ).rejects.toMatchObject({ code: 'WRITE_CONTEXT_MISMATCH' });
    expect(fetch).toHaveBeenCalledTimes(1);
    fetch.mockImplementation(async () => Response.json(csrf));
    let calls = 0;
    await expect(
      setRegularAccountActive(actor, account, signal(), () => ++calls === 1),
    ).rejects.toMatchObject({ code: 'WRITE_CONTEXT_MISMATCH' });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each([
    [409, 'VERSION_CONFLICT', 'VERSION_CONFLICT'],
    [401, 'UNAUTHENTICATED', 'UNAUTHENTICATED'],
    [403, 'CSRF_REJECTED', 'CSRF_REJECTED'],
    [403, 'ORIGIN_REJECTED', 'ORIGIN_REJECTED'],
    [503, 'INTERNAL_ERROR', 'USER_STATUS_UNCERTAIN'],
  ])('does not retry a %i response (%s)', async (status, code, expected) => {
    const fetch = vi.fn(async (request: Request) =>
      request.method === 'GET' ? Response.json(csrf) : problem(status, code),
    );
    vi.stubGlobal('fetch', fetch);
    await expect(
      setRegularAccountActive(actor, account, signal(), () => true),
    ).rejects.toMatchObject({ code: expected });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each([
    [{ ...updated, id: 'other' }, '"user:other:4"'],
    [{ ...updated, role: 'admin' }, '"user:reader:4"'],
    [{ ...updated, active: true }, '"user:reader:4"'],
    [{ ...updated, scope_id: account.scope_id }, '"user:reader:4"'],
    [{ ...updated, download_original: false }, '"user:reader:4"'],
    [{ ...updated, version: 3 }, '"user:reader:3"'],
    [updated, 'W/"user:reader:4"'],
  ])('treats unexpected success as uncertain without a retry', async (bad, etag) => {
    const fetch = vi.fn(async (request: Request) =>
      request.method === 'GET'
        ? Response.json(csrf)
        : Response.json(bad, { headers: { ETag: etag } }),
    );
    vi.stubGlobal('fetch', fetch);
    await expect(
      setRegularAccountActive(actor, account, signal(), () => true),
    ).rejects.toMatchObject({ code: 'USER_STATUS_UNCERTAIN' });
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
