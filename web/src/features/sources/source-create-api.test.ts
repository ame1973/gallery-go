import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSource, listSourceRoots } from './source-create-api';

const actor = { id: 'admin', scope_id: 'scope', session_id: 'session', active: true };
const csrf = {
  user_id: actor.id,
  scope_id: actor.scope_id,
  session_id: actor.session_id,
  token: 'a'.repeat(43),
};
const echo = {
  'X-GalleryGo-Expected-User': actor.id,
  'X-GalleryGo-Expected-Scope': actor.scope_id,
};
const source = {
  id: 'source-one',
  library_id: 'library-one',
  root_name: 'declared',
  mapping: { album_depth: 1, person_depth: 0 },
  active: true,
  configured: true,
  state: 'unknown',
  minimum_files: 1,
  poll_interval_seconds: 60,
  full_scan_interval_seconds: 86_400,
  scan_generation: 0,
  version: 1,
  config_version: 1,
  last_checked_at: null,
  last_healthy_at: null,
  last_full_scan_at: null,
  last_error_code: null,
  created_at: '2026-11-26T00:00:00Z',
  updated_at: '2026-11-26T00:00:00Z',
};

afterEach(() => vi.unstubAllGlobals());

describe('source registration API', () => {
  it('reads bounded root names with matching account and scope echoes', async () => {
    const fetch = vi.fn(async (request: Request) => {
      expect(request.headers.get('X-GalleryGo-Expected-User')).toBe(actor.id);
      expect(request.headers.get('X-GalleryGo-Expected-Scope')).toBe(actor.scope_id);
      expect(new URL(request.url).searchParams.get('limit')).toBe('30');
      return Response.json(
        { items: [{ root_name: 'declared' }], has_more: false, next_cursor: null },
        { headers: echo },
      );
    });
    vi.stubGlobal('fetch', fetch);
    expect((await listSourceRoots(actor, null, new AbortController().signal)).items).toEqual([
      { root_name: 'declared' },
    ]);
  });

  it('rejects a root listing without the expected identity echo', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({ items: [{ root_name: 'declared' }], has_more: false, next_cursor: null }),
      ),
    );
    await expect(listSourceRoots(actor, null, new AbortController().signal)).rejects.toMatchObject({
      code: 'READ_CONTEXT_MISMATCH',
    });
  });

  it.each([
    { items: [{ root_name: 'same' }, { root_name: 'same' }], has_more: false, next_cursor: null },
    { items: [{ root_name: 'bad\nname' }], has_more: false, next_cursor: null },
    { items: [{ root_name: 'x'.repeat(65) }], has_more: false, next_cursor: null },
    { items: [], has_more: true, next_cursor: null },
  ])('rejects malformed root pages', async (page) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json(page, { headers: echo })),
    );
    await expect(listSourceRoots(actor, null, new AbortController().signal)).rejects.toMatchObject({
      code: 'INVALID_ROOTS_RESPONSE',
    });
  });

  it('registers only the selected label with session-bound headers and conservative defaults', async () => {
    const fetch = vi.fn(async (request: Request) => {
      if (request.url.endsWith('/auth/csrf')) return Response.json(csrf);
      expect(new URL(request.url).pathname).toBe('/api/v2/admin/sources');
      expect(request.headers.get('Origin')).toBe(window.location.origin);
      expect(request.headers.get('X-CSRF-Token')).toBe(csrf.token);
      expect(request.headers.get('Idempotency-Key')).toBe('test-key');
      expect(await request.json()).toEqual({
        library_id: 'library-one',
        root_name: 'declared',
        active: true,
        minimum_files: 1,
        poll_interval_seconds: 60,
        full_scan_interval_seconds: 86_400,
      });
      return Response.json(source, { status: 201 });
    });
    vi.stubGlobal('fetch', fetch);
    await expect(
      createSource(
        actor,
        'library-one',
        'declared',
        1,
        'test-key',
        new AbortController().signal,
        () => true,
      ),
    ).resolves.toMatchObject({ id: source.id });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each([
    { ...csrf, user_id: 'other' },
    { ...csrf, scope_id: 'other' },
    { ...csrf, session_id: 'other' },
  ])('refuses a token from a different context', async (identity) => {
    const fetch = vi.fn(async () => Response.json(identity));
    vi.stubGlobal('fetch', fetch);
    await expect(
      createSource(
        actor,
        'library-one',
        'declared',
        1,
        'test-key',
        new AbortController().signal,
        () => true,
      ),
    ).rejects.toMatchObject({ code: 'WRITE_CONTEXT_MISMATCH' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('does not write if the selection changes during the CSRF read', async () => {
    let current = true;
    const fetch = vi.fn(async () => {
      current = false;
      return Response.json(csrf);
    });
    vi.stubGlobal('fetch', fetch);
    await expect(
      createSource(
        actor,
        'library-one',
        'declared',
        1,
        'test-key',
        new AbortController().signal,
        () => current,
      ),
    ).rejects.toMatchObject({ code: 'WRITE_CONTEXT_MISMATCH' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('does not write after an abort-ignoring CSRF response', async () => {
    const controller = new AbortController();
    const fetch = vi.fn(async () => {
      controller.abort();
      return Response.json(csrf);
    });
    vi.stubGlobal('fetch', fetch);
    await expect(
      createSource(actor, 'library-one', 'declared', 1, 'test-key', controller.signal, () => true),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    [409, 'SOURCE_ROOT_IN_USE', 'SOURCE_ROOT_IN_USE'],
    [422, 'VALIDATION_FAILED', 'SOURCE_SELECTION_INVALID'],
    [401, 'UNAUTHENTICATED', 'UNAUTHENTICATED'],
    [403, 'CSRF_REJECTED', 'CSRF_REJECTED'],
    [503, 'INTERNAL_ERROR', 'SOURCE_CREATE_UNCERTAIN'],
  ])('classifies a %i response without exposing details', async (status, code, expected) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (request: Request) =>
        request.url.endsWith('/auth/csrf')
          ? Response.json(csrf)
          : Response.json({ code, detail: '/private/secret' }, { status }),
      ),
    );
    const error = await createSource(
      actor,
      'library-one',
      'declared',
      1,
      'test-key',
      new AbortController().signal,
      () => true,
    ).catch((failure: unknown) => failure);
    expect(error).toMatchObject({ code: expected });
    expect(String(error)).not.toContain('/private/secret');
  });

  it.each([
    { ...source, id: '../unsafe' },
    { ...source, library_id: 'other' },
    { ...source, root_name: 'other' },
    { ...source, minimum_files: 0 },
  ])('treats a mismatched creation response as uncertain', async (value) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (request: Request) =>
        request.url.endsWith('/auth/csrf')
          ? Response.json(csrf)
          : Response.json(value, { status: 201 }),
      ),
    );
    await expect(
      createSource(
        actor,
        'library-one',
        'declared',
        1,
        'test-key',
        new AbortController().signal,
        () => true,
      ),
    ).rejects.toMatchObject({ code: 'SOURCE_CREATE_UNCERTAIN' });
  });
});
