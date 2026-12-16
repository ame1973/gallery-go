import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAdminLibrary, listAdminLibraries, validLibraryName } from './library-admin-api';

const actor = { id: 'admin', scope_id: 'scope', session_id: 'session', active: true };
const csrf = {
  user_id: actor.id,
  scope_id: actor.scope_id,
  session_id: actor.session_id,
  token: 'a'.repeat(43),
};
const library = {
  id: 'library-one',
  name: 'Family',
  active: true,
  version: 1,
  created_at: '2026-11-26T00:00:00Z',
};
const echo = {
  'X-GalleryGo-Expected-User': actor.id,
  'X-GalleryGo-Expected-Scope': actor.scope_id,
};

afterEach(() => vi.unstubAllGlobals());

describe('administrative library API', () => {
  it('bounds and verifies the account and scope of library pages', async () => {
    const fetch = vi.fn(async (request: Request) => {
      expect(request.headers.get('X-GalleryGo-Expected-User')).toBe(actor.id);
      expect(request.headers.get('X-GalleryGo-Expected-Scope')).toBe(actor.scope_id);
      expect(new URL(request.url).searchParams.get('limit')).toBe('30');
      return Response.json(
        { items: [library], has_more: false, next_cursor: null },
        { headers: echo },
      );
    });
    vi.stubGlobal('fetch', fetch);
    expect((await listAdminLibraries(actor, null, new AbortController().signal)).items).toEqual([
      library,
    ]);
  });

  it('rejects library data without the expected response identity', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ items: [library], has_more: false, next_cursor: null })),
    );
    await expect(
      listAdminLibraries(actor, null, new AbortController().signal),
    ).rejects.toMatchObject({ code: 'READ_CONTEXT_MISMATCH' });
  });

  it.each([
    { items: [library, library], has_more: false, next_cursor: null },
    { items: [{ ...library, id: '../bad' }], has_more: false, next_cursor: null },
    { items: [library], has_more: true, next_cursor: null },
  ])('rejects malformed library pages', async (page) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json(page, { headers: echo })),
    );
    await expect(
      listAdminLibraries(actor, null, new AbortController().signal),
    ).rejects.toMatchObject({ code: 'INVALID_LIBRARIES_RESPONSE' });
  });

  it('validates a bounded Unicode name without controls', () => {
    expect(validLibraryName(' Family ')).toBe(true);
    expect(validLibraryName('圖庫😀')).toBe(true);
    expect(validLibraryName('😀'.repeat(100))).toBe(true);
    expect(validLibraryName('😀'.repeat(101))).toBe(false);
    expect(validLibraryName('  ')).toBe(false);
    expect(validLibraryName('Bad\nName')).toBe(false);
    expect(validLibraryName('\ud800')).toBe(false);
  });

  it('creates an active library with a session-bound token and idempotency key', async () => {
    const fetch = vi.fn(async (request: Request) => {
      if (request.url.endsWith('/auth/csrf')) return Response.json(csrf);
      expect(request.method).toBe('POST');
      expect(request.headers.get('Origin')).toBe(window.location.origin);
      expect(request.headers.get('X-CSRF-Token')).toBe(csrf.token);
      expect(request.headers.get('Idempotency-Key')).toBe('test-key');
      expect(await request.json()).toEqual({ name: 'Family', active: true });
      return Response.json(library, { status: 201 });
    });
    vi.stubGlobal('fetch', fetch);
    await expect(
      createAdminLibrary(actor, 'Family', 'test-key', new AbortController().signal, () => true),
    ).resolves.toEqual(library);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each([
    { ...csrf, user_id: 'other' },
    { ...csrf, scope_id: 'other' },
    { ...csrf, session_id: 'other' },
  ])('rejects a token from a changed session context', async (identity) => {
    const fetch = vi.fn(async () => Response.json(identity));
    vi.stubGlobal('fetch', fetch);
    await expect(
      createAdminLibrary(actor, 'Family', 'test-key', new AbortController().signal, () => true),
    ).rejects.toMatchObject({ code: 'WRITE_CONTEXT_MISMATCH' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('does not write if the context changes while obtaining CSRF', async () => {
    let current = true;
    const fetch = vi.fn(async () => {
      current = false;
      return Response.json(csrf);
    });
    vi.stubGlobal('fetch', fetch);
    await expect(
      createAdminLibrary(actor, 'Family', 'test-key', new AbortController().signal, () => current),
    ).rejects.toMatchObject({ code: 'WRITE_CONTEXT_MISMATCH' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('does not write after an abort-ignoring CSRF read', async () => {
    const controller = new AbortController();
    const fetch = vi.fn(async () => {
      controller.abort();
      return Response.json(csrf);
    });
    vi.stubGlobal('fetch', fetch);
    await expect(
      createAdminLibrary(actor, 'Family', 'test-key', controller.signal, () => true),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    [401, 'UNAUTHENTICATED', 'UNAUTHENTICATED'],
    [403, 'ADMIN_REQUIRED', 'ADMIN_REQUIRED'],
    [403, 'CSRF_REJECTED', 'CSRF_REJECTED'],
    [422, 'VALIDATION_FAILED', 'VALIDATION_FAILED'],
    [503, 'INTERNAL_ERROR', 'LIBRARY_UNCERTAIN'],
  ])('classifies a %i write response without exposing details', async (status, code, expected) => {
    const fetch = vi.fn(async (request: Request) =>
      request.url.endsWith('/auth/csrf')
        ? Response.json(csrf)
        : Response.json({ code, detail: '/private/secret' }, { status }),
    );
    vi.stubGlobal('fetch', fetch);
    const error = await createAdminLibrary(
      actor,
      'Family',
      'test-key',
      new AbortController().signal,
      () => true,
    ).catch((failure: unknown) => failure);
    expect(error).toMatchObject({ code: expected });
    expect(String(error)).not.toContain('/private/secret');
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each([
    { ...library, id: '../bad' },
    { ...library, name: 'Different' },
    { ...library, active: false },
  ])('treats an invalid creation response as uncertain', async (data) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (request: Request) =>
        request.url.endsWith('/auth/csrf')
          ? Response.json(csrf)
          : Response.json(data, { status: 201 }),
      ),
    );
    await expect(
      createAdminLibrary(actor, 'Family', 'test-key', new AbortController().signal, () => true),
    ).rejects.toMatchObject({ code: 'LIBRARY_UNCERTAIN' });
  });
});
