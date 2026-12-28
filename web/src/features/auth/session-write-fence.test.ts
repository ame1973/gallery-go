import { afterEach, describe, expect, it, vi } from 'vitest';
import { APIError, changePassword, revokeSession, signOut } from './api';
import type { SessionActor } from './api';

const actor: SessionActor = {
  id: 'account-a',
  scope_id: 'scope-a',
  session_id: 'session-a',
  active: true,
};
const csrf = {
  token: 'a'.repeat(43),
  user_id: actor.id,
  scope_id: actor.scope_id,
  session_id: actor.session_id,
};
const actions = [
  { name: 'logout', method: 'POST', path: '/auth/logout', run: () => signOut(actor) },
  {
    name: 'password change',
    method: 'POST',
    path: '/auth/password',
    run: () =>
      changePassword(actor, { old_password: 'current password', new_password: 'new password' }),
  },
  {
    name: 'session revocation',
    method: 'DELETE',
    path: '/auth/sessions/session-b',
    run: () => revokeSession(actor, 'session-b'),
  },
];

afterEach(() => vi.unstubAllGlobals());

describe('security action session identity', () => {
  it.each(actions)('sends $name with the matching session-bound CSRF token', async (action) => {
    const fetch = vi.fn(async (request: Request) => {
      if (new URL(request.url).pathname.endsWith('/auth/csrf')) return Response.json(csrf);
      if (request.url.endsWith('/auth/me')) {
        expect(action.name).toBe('password change');
        expect(request.method).toBe('GET');
        return Response.json({ ...actor, scope_id: 'rotated', version: 2 });
      }
      expect(request.method).toBe(action.method);
      expect(new URL(request.url).pathname).toBe(`/api/v2${action.path}`);
      expect(request.headers.get('X-CSRF-Token')).toBe(csrf.token);
      if (action.name === 'password change') {
        expect(await request.json()).toEqual({
          old_password: 'current password',
          new_password: 'new password',
        });
      }
      return action.name === 'password change'
        ? Response.json({
            ...actor,
            scope_id: 'rotated',
            username: 'owner',
            role: 'admin',
            version: 2,
            download_original: false,
          })
        : new Response(null, { status: 204 });
    });
    vi.stubGlobal('fetch', fetch);
    await action.run();
    expect(fetch).toHaveBeenCalledTimes(action.name === 'password change' ? 3 : 2);
  });

  const mismatches = [
    { name: 'different account', value: { ...csrf, user_id: 'account-b' } },
    { name: 'different scope', value: { ...csrf, scope_id: 'scope-b' } },
    { name: 'different session for the same account', value: { ...csrf, session_id: 'session-b' } },
    { name: 'missing session', value: { ...csrf, session_id: undefined } },
    { name: 'missing token', value: { ...csrf, token: undefined } },
    { name: 'malformed token', value: { ...csrf, token: 'bad-token' } },
  ];
  for (const action of actions) {
    it.each(mismatches)(`rejects $name before ${action.name}`, async ({ value }) => {
      const fetch = vi.fn(async (request: Request) => {
        expect(request.method).toBe('GET');
        return Response.json(value);
      });
      vi.stubGlobal('fetch', fetch);
      await expect(action.run()).rejects.toMatchObject({ code: 'WRITE_CONTEXT_MISMATCH' });
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(new URL(fetch.mock.calls[0]![0].url).pathname).toBe('/api/v2/auth/csrf');
    });
  }

  it.each([
    { ...actor, active: false },
    { ...actor, session_id: '' },
    { ...actor, session_id: 'bad session' },
    { ...actor, scope_id: 'x'.repeat(129) },
  ])('refuses an invalid originating identity before making any request', async (invalid) => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    await expect(signOut(invalid)).rejects.toMatchObject({ code: 'WRITE_CONTEXT_MISMATCH' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('does not retry if the server rejects a token after a later cookie switch', async () => {
    const fetch = vi.fn(async (request: Request) =>
      new URL(request.url).pathname.endsWith('/auth/csrf')
        ? Response.json(csrf)
        : Response.json({ code: 'CSRF_REJECTED' }, { status: 403 }),
    );
    vi.stubGlobal('fetch', fetch);
    await expect(signOut(actor)).rejects.toBeInstanceOf(APIError);
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
