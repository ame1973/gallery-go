import { afterEach, expect, it, vi } from 'vitest';
import { changePassword, signIn, signOut } from './api';
import { requestSessionRevalidation } from './session-signal';

const actor = { active: true, id: 'account', session_id: 'session', scope_id: 'scope' };
const login = () => signIn({ username: 'reader', password: 'fixture only password' });
const password = () => changePassword(actor, { old_password: 'before', new_password: 'after' });
const csrf = { ...actor, user_id: actor.id, token: 'a'.repeat(43) };

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function locks() {
  let busy = false;
  const request = vi.fn(
    async (name: string, _options: LockOptions, callback: LockGrantedCallback<unknown>) => {
      if (busy) return callback(null);
      busy = true;
      try {
        return await callback({ name, mode: 'exclusive' });
      } finally {
        busy = false;
      }
    },
  );
  vi.stubGlobal('navigator', { locks: { request } });
  return request;
}

it('refuses competing operations before CSRF and holds the same lock through the response', async () => {
  const request = locks();
  let finish!: (response: Response) => void;
  const fetch = vi.fn(async (req: Request) => {
    if (req.url.endsWith('/csrf')) return Response.json(csrf);
    return new Promise<Response>((resolve) => {
      finish = resolve;
    });
  });
  vi.stubGlobal('fetch', fetch);
  const pending = signOut(actor);
  await expect(login()).rejects.toMatchObject({ code: 'SESSION_CHANGE_BUSY' });
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
  await expect(password()).rejects.toMatchObject({ code: 'SESSION_CHANGE_BUSY' });
  await expect(signOut(actor)).rejects.toMatchObject({ code: 'SESSION_CHANGE_BUSY' });
  finish(new Response(null, { status: 204 }));
  await pending;
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(request).toHaveBeenCalledTimes(4);
  for (const [name, options] of request.mock.calls) {
    expect(name).toBe('gallerygo:session-change:v1');
    expect(options).toEqual({ mode: 'exclusive', ifAvailable: true });
  }
});

it('never dispatches unlocked on a lock error or after a hint before the callback', async () => {
  const request = locks();
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  request.mockRejectedValueOnce(new Error('private lock details'));
  await expect(login()).rejects.toMatchObject({ code: 'SESSION_LOCK_UNAVAILABLE' });
  request.mockImplementationOnce(async (name, _options, callback) => {
    requestSessionRevalidation();
    return callback({ name, mode: 'exclusive' });
  });
  await expect(login()).rejects.toMatchObject({ code: 'WRITE_CONTEXT_MISMATCH' });
  expect(fetch).not.toHaveBeenCalled();
});

it('holds the lock during password confirmation and releases it on a stalled read', async () => {
  vi.useFakeTimers();
  locks();
  const fetch = vi.fn(async (req: Request) => {
    if (req.url.endsWith('/csrf')) return Response.json(csrf);
    if (req.url.endsWith('/password'))
      return Response.json({ ...actor, scope_id: 'new', version: 2 });
    if (req.url.endsWith('/logout')) return new Response(null, { status: 204 });
    return new Promise<Response>(() => {});
  });
  vi.stubGlobal('fetch', fetch);
  const pending = password();
  await vi.advanceTimersByTimeAsync(0);
  expect(fetch).toHaveBeenCalledTimes(3);
  await expect(signOut(actor)).rejects.toMatchObject({ code: 'SESSION_CHANGE_BUSY' });
  await vi.advanceTimersByTimeAsync(15000);
  await expect(pending).resolves.toMatchObject({ confirmed: null });
  await signOut(actor);
  expect(fetch.mock.calls.filter(([r]) => r.url.endsWith('/password'))).toHaveLength(1);
  expect(vi.getTimerCount()).toBe(0);
});

it('aborts a stalled password request without replaying it and allows a new action', async () => {
  vi.useFakeTimers();
  locks();
  const fetch = vi.fn(async (req: Request) => {
    if (req.url.endsWith('/csrf')) return Response.json(csrf);
    if (req.url.endsWith('/logout')) return new Response(null, { status: 204 });
    return new Promise<Response>((_, reject) => {
      req.signal.addEventListener('abort', () => reject(req.signal.reason), { once: true });
    });
  });
  vi.stubGlobal('fetch', fetch);
  const result = expect(password()).rejects.toMatchObject({ code: 'SESSION_CHANGE_UNCERTAIN' });
  await vi.advanceTimersByTimeAsync(30000);
  await result;
  await signOut(actor);
  expect(fetch).toHaveBeenCalledTimes(4);
  expect(vi.getTimerCount()).toBe(0);
});
