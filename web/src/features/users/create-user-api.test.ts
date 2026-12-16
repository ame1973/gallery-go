import { afterEach, describe, expect, it, vi } from 'vitest';
import { createUser, normalizeUsername, validNewPassword } from './create-user-api';

const actor = { id: 'admin', scope_id: 'scope', session_id: 'session', active: true };
const csrf = {
  user_id: actor.id,
  scope_id: actor.scope_id,
  session_id: actor.session_id,
  token: 'a'.repeat(43),
};
const user = {
  id: 'reader',
  username: 'reader',
  role: 'user',
  active: true,
  scope_id: 'reader-scope',
  version: 1,
  download_original: false,
};
const password = ' a sufficiently long password ';
const signal = () => new AbortController().signal;

afterEach(() => vi.unstubAllGlobals());

describe('create regular account API', () => {
  it('normalizes only safe ASCII usernames and validates Unicode password limits', () => {
    expect(normalizeUsername('  Reader.Name-1  ')).toBe('reader.name-1');
    expect(normalizeUsername('_bad')).toBeNull();
    expect(normalizeUsername('us')).toBeNull();
    expect(normalizeUsername('a'.repeat(65))).toBeNull();
    expect(normalizeUsername('naïve')).toBeNull();
    expect(validNewPassword('a'.repeat(14))).toBe(false);
    expect(validNewPassword('a'.repeat(15))).toBe(true);
    expect(validNewPassword('😀'.repeat(18))).toBe(true);
    expect(validNewPassword('😀'.repeat(19))).toBe(false);
    expect(validNewPassword('a'.repeat(15) + '\ud800')).toBe(false);
  });

  it('uses the session token, a fresh key and explicit least-privilege defaults', async () => {
    const fetch = vi.fn(async (request: Request) => {
      if (request.url.endsWith('/auth/csrf')) return Response.json(csrf);
      expect(request.method).toBe('POST');
      expect(request.headers.get('Origin')).toBe(window.location.origin);
      expect(request.headers.get('X-CSRF-Token')).toBe(csrf.token);
      expect(request.headers.get('Idempotency-Key')).toBe('independent-key');
      expect(await request.json()).toEqual({
        username: 'reader',
        password,
        role: 'user',
        active: true,
        download_original: false,
      });
      return Response.json(user, { status: 201 });
    });
    vi.stubGlobal('fetch', fetch);
    await expect(
      createUser(actor, 'reader', password, 'independent-key', signal(), () => true),
    ).resolves.toEqual(user);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each([
    { ...csrf, user_id: 'other' },
    { ...csrf, scope_id: 'other' },
    { ...csrf, session_id: 'other' },
  ])('does not submit with a mismatched CSRF identity', async (identity) => {
    const fetch = vi.fn(async () => Response.json(identity));
    vi.stubGlobal('fetch', fetch);
    await expect(
      createUser(actor, 'reader', password, 'key', signal(), () => true),
    ).rejects.toMatchObject({ code: 'WRITE_CONTEXT_MISMATCH' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('does not submit if the session changes during CSRF retrieval', async () => {
    let current = true;
    const fetch = vi.fn(async () => {
      current = false;
      return Response.json(csrf);
    });
    vi.stubGlobal('fetch', fetch);
    await expect(
      createUser(actor, 'reader', password, 'key', signal(), () => current),
    ).rejects.toMatchObject({ code: 'WRITE_CONTEXT_MISMATCH' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('does not submit after an abort-ignoring CSRF read', async () => {
    const controller = new AbortController();
    const fetch = vi.fn(async () => {
      controller.abort();
      return Response.json(csrf);
    });
    vi.stubGlobal('fetch', fetch);
    await expect(
      createUser(actor, 'reader', password, 'key', controller.signal, () => true),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    [401, 'UNAUTHENTICATED', 'UNAUTHENTICATED'],
    [403, 'ADMIN_REQUIRED', 'ADMIN_REQUIRED'],
    [403, 'CSRF_REJECTED', 'CSRF_REJECTED'],
    [409, 'USERNAME_TAKEN', 'USERNAME_TAKEN'],
    [422, 'VALIDATION_FAILED', 'VALIDATION_FAILED'],
    [503, 'INTERNAL_ERROR', 'USER_CREATE_UNCERTAIN'],
    [409, 'IDEMPOTENCY_IN_PROGRESS', 'USER_CREATE_UNCERTAIN'],
  ])('classifies %i responses without exposing details', async (status, code, expected) => {
    const fetch = vi.fn(async (request: Request) =>
      request.url.endsWith('/auth/csrf')
        ? Response.json(csrf)
        : Response.json({ code, detail: '/private/secret' }, { status }),
    );
    vi.stubGlobal('fetch', fetch);
    const error = await createUser(actor, 'reader', password, 'key', signal(), () => true).catch(
      (failure: unknown) => failure,
    );
    expect(error).toMatchObject({ code: expected });
    expect(String(error)).not.toContain('/private/secret');
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each([
    { ...user, id: '../bad' },
    { ...user, username: 'another' },
    { ...user, role: 'admin' },
    { ...user, active: false },
    { ...user, download_original: true },
  ])('treats an unsafe or malformed success response as uncertain', async (data) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (request: Request) =>
        request.url.endsWith('/auth/csrf')
          ? Response.json(csrf)
          : Response.json(data, { status: 201 }),
      ),
    );
    await expect(
      createUser(actor, 'reader', password, 'key', signal(), () => true),
    ).rejects.toMatchObject({ code: 'USER_CREATE_UNCERTAIN' });
  });
});
