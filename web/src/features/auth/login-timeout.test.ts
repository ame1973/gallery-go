import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { errorMessage, signIn } from './api';

const credentials = { username: 'owner', password: 'a private test password' };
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
  vi.unstubAllGlobals();
});

describe('bounded login request', () => {
  it('returns the confirmed session and clears the shared deadline', async () => {
    const confirmed = { ...user, version: 2 };
    const fetch = vi.fn(async (request: Request) =>
      Response.json(request.method === 'POST' ? user : confirmed),
    );
    vi.stubGlobal('fetch', fetch);
    expect(await signIn(credentials)).toEqual(confirmed);
    expect(fetch.mock.calls.map(([request]) => request.method)).toEqual(['POST', 'GET']);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('includes a stalled confirmation in the original deadline and never repeats the POST', async () => {
    const fetch = vi.fn(async (request: Request) => {
      if (request.method === 'GET') return new Promise<Response>(() => {});
      await new Promise((resolve) => setTimeout(resolve, 10000));
      return Response.json(user);
    });
    vi.stubGlobal('fetch', fetch);
    const result = expect(signIn(credentials)).rejects.toMatchObject({ code: 'LOGIN_UNCERTAIN' });
    await vi.advanceTimersByTimeAsync(15000);
    await result;
    expect(fetch.mock.calls.map(([request]) => request.method)).toEqual(['POST', 'GET']);
    expect(fetch.mock.calls[1]![0].signal.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    [401, 'conflict', 'SESSION_COOKIE_CONFLICT'],
    [401, 'absent', 'LOGIN_UNCERTAIN'],
    [503, 'conflict', 'LOGIN_UNCERTAIN'],
  ])(
    'classifies a %i confirmation with %s without resubmitting credentials',
    async (status, observed, code) => {
      const fetch = vi.fn(async (request: Request) =>
        request.method === 'POST'
          ? Response.json(user)
          : Response.json(
              { code: 'UNAUTHENTICATED' },
              {
                status,
                headers: { 'X-GalleryGo-Session-Cookie': observed },
              },
            ),
      );
      vi.stubGlobal('fetch', fetch);
      await expect(signIn(credentials)).rejects.toMatchObject({ code });
      expect(fetch.mock.calls.map(([request]) => request.method)).toEqual(['POST', 'GET']);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it('preserves a definitive credentials rejection', async () => {
    const fetch = vi.fn(async () =>
      Response.json({ code: 'INVALID_CREDENTIALS' }, { status: 401 }),
    );
    vi.stubGlobal('fetch', fetch);
    await expect(signIn(credentials)).rejects.toMatchObject({ code: 'INVALID_CREDENTIALS' });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('preserves a definitive rate-limit response', async () => {
    const fetch = vi.fn(async () =>
      Response.json({ code: 'RATE_LIMITED', request_id: 'request-test' }, { status: 429 }),
    );
    vi.stubGlobal('fetch', fetch);
    await expect(signIn(credentials)).rejects.toMatchObject({
      code: 'RATE_LIMITED',
      requestID: 'request-test',
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    [400, 'INVALID_JSON'],
    [403, 'ORIGIN_REJECTED'],
    [409, 'VERSION_CONFLICT'],
    [409, 'SESSION_COOKIE_CONFLICT'],
    [413, 'BODY_TOO_LARGE'],
    [415, 'UNSUPPORTED_MEDIA_TYPE'],
    [422, 'VALIDATION_FAILED'],
  ])('preserves the known %i login rejection', async (status, code) => {
    const fetch = vi.fn(async () => Response.json({ code }, { status }));
    vi.stubGlobal('fetch', fetch);
    await expect(signIn(credentials)).rejects.toMatchObject({ code });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    [408, 'REQUEST_TIMEOUT'],
    [401, 'SESSION_COOKIE_CONFLICT'],
    [400, 'UNKNOWN_ERROR'],
    [401, 'UNKNOWN_ERROR'],
  ])('treats an unrecognized %i response as uncertain', async (status, code) => {
    const fetch = vi.fn(async () => Response.json({ code }, { status }));
    vi.stubGlobal('fetch', fetch);
    await expect(signIn(credentials)).rejects.toMatchObject({ code: 'LOGIN_UNCERTAIN' });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('treats a successful response without a valid session identity as uncertain', async () => {
    const fetch = vi.fn(async () => Response.json({ id: 'account', active: true }));
    vi.stubGlobal('fetch', fetch);
    await expect(signIn(credentials)).rejects.toMatchObject({ code: 'LOGIN_UNCERTAIN' });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('treats an empty successful response as uncertain', async () => {
    const fetch = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', fetch);
    await expect(signIn(credentials)).rejects.toMatchObject({ code: 'LOGIN_UNCERTAIN' });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('treats transport failure as an uncertain login without retrying', async () => {
    const fetch = vi.fn(async () => {
      throw new TypeError('private transport detail');
    });
    vi.stubGlobal('fetch', fetch);
    const failure = await signIn(credentials).catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: 'LOGIN_UNCERTAIN' });
    expect(errorMessage(failure)).toBe('auth.loginUncertain');
    expect(String(failure)).not.toContain('private transport detail');
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('treats server failure as uncertain without retrying', async () => {
    const fetch = vi.fn(async () =>
      Response.json({ code: 'INTERNAL_ERROR', request_id: 'request-test' }, { status: 500 }),
    );
    vi.stubGlobal('fetch', fetch);
    await expect(signIn(credentials)).rejects.toMatchObject({
      code: 'LOGIN_UNCERTAIN',
      requestID: 'request-test',
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('classifies an abort-aware transport deadline as uncertain', async () => {
    let observed!: Request;
    const fetch = vi.fn((request: Request) => {
      observed = request;
      return new Promise<Response>((_resolve, reject) => {
        request.signal.addEventListener(
          'abort',
          () => reject(new DOMException('The request was aborted', 'AbortError')),
          { once: true },
        );
      });
    });
    vi.stubGlobal('fetch', fetch);
    const pending = signIn(credentials);
    const result = pending.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await result).toMatchObject({ code: 'LOGIN_UNCERTAIN' });
    expect(observed.signal.aborted).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('aborts and settles an unanswered request even if the transport ignores abort', async () => {
    let finish!: (response: Response) => void;
    let observed!: Request;
    const fetch = vi.fn((request: Request) => {
      observed = request;
      return new Promise<Response>((resolve) => {
        finish = resolve;
      });
    });
    vi.stubGlobal('fetch', fetch);
    const pending = signIn(credentials);
    const rejected = expect(pending).rejects.toMatchObject({ code: 'LOGIN_UNCERTAIN' });
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(15_000);
    await rejected;
    expect(observed.signal.aborted).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    finish(Response.json(user));
    await Promise.resolve();
    await expect(pending).rejects.toMatchObject({ code: 'LOGIN_UNCERTAIN' });
  });
});
