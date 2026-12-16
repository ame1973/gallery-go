import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { currentUser } from './api';

const user = {
  id: 'account',
  username: 'owner',
  role: 'user',
  active: true,
  scope_id: 'scope',
  session_id: 'session',
  version: 1,
  download_original: false,
};

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('bounded current-session read', () => {
  it('returns the session and releases its timer and cancellation listener', async () => {
    const parent = new AbortController();
    const remove = vi.spyOn(parent.signal, 'removeEventListener');
    let observed!: Request;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (request: Request) => {
        observed = request;
        return Response.json(user);
      }),
    );
    expect(await currentUser(parent.signal)).toEqual(user);
    expect(vi.getTimerCount()).toBe(0);
    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
    parent.abort();
    expect(observed.signal.aborted).toBe(false);
  });

  it('still treats a 401 as an anonymous session', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 401 })),
    );
    await expect(currentUser()).resolves.toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('preserves a server failure rather than treating it as anonymous', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ code: 'INTERNAL_ERROR' }, { status: 503 })),
    );
    await expect(currentUser()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('aborts and settles an unanswered read even if the transport ignores abort', async () => {
    const parent = new AbortController();
    const remove = vi.spyOn(parent.signal, 'removeEventListener');
    let finish!: (response: Response) => void;
    let observed!: Request;
    const fetch = vi.fn((request: Request) => {
      observed = request;
      return new Promise<Response>((resolve) => {
        finish = resolve;
      });
    });
    vi.stubGlobal('fetch', fetch);
    const pending = currentUser(parent.signal);
    const rejected = expect(pending).rejects.toMatchObject({ code: 'SESSION_TIMEOUT' });
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(15_000);
    await rejected;
    expect(observed.signal.aborted).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
    finish(Response.json(user));
    await Promise.resolve();
    await expect(pending).rejects.toMatchObject({ code: 'SESSION_TIMEOUT' });
  });

  it('reports a timeout when the transport rejects upon abort', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (request: Request) =>
          new Promise<Response>((_resolve, reject) => {
            request.signal.addEventListener(
              'abort',
              () => reject(new DOMException('The request was aborted', 'AbortError')),
              { once: true },
            );
          }),
      ),
    );
    const pending = currentUser();
    const rejected = expect(pending).rejects.toMatchObject({ code: 'SESSION_TIMEOUT' });
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(15_000);
    await rejected;
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not start a read whose caller is already cancelled', async () => {
    const parent = new AbortController();
    parent.abort();
    const fetch = vi.fn(async () => Response.json(user));
    vi.stubGlobal('fetch', fetch);
    await expect(currentUser(parent.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetch).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('settles on caller cancellation even when the transport ignores abort', async () => {
    const parent = new AbortController();
    const remove = vi.spyOn(parent.signal, 'removeEventListener');
    let observed!: Request;
    let finish!: (response: Response) => void;
    vi.stubGlobal(
      'fetch',
      vi.fn((request: Request) => {
        observed = request;
        return new Promise<Response>((resolve) => {
          finish = resolve;
        });
      }),
    );
    const pending = currentUser(parent.signal);
    const rejected = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(vi.getTimerCount()).toBe(1);
    parent.abort();
    await rejected;
    expect(observed.signal.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
    finish(Response.json(user));
    await Promise.resolve();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });
});
