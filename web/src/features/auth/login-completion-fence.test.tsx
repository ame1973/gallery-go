import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../app/App';
import type { components } from '../../lib/api/schema';

type User = components['schemas']['AuthenticatedUser'];
const original: User = {
  id: 'original-account',
  username: 'original',
  role: 'user',
  active: true,
  scope_id: 'original-scope',
  session_id: 'original-session',
  version: 1,
  download_original: false,
};
const replacement: User = {
  ...original,
  id: 'replacement-account',
  username: 'replacement',
  scope_id: 'replacement-scope',
  session_id: 'replacement-session',
};
const sameAccount: User = { ...original, session_id: 'replacement-session' };
const marker = ['private-cache', 'newer-login'];
const conflict = 'Your account changed during this request. Refresh and try again.';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function setup(
  initial?: User | null,
  prepare = async () => Response.json({ intent: 'a'.repeat(59) }),
) {
  let server: User | null = original;
  const pending: Array<(response: Response) => void> = [];
  const fetch = vi.fn(async (request: Request) => {
    const path = new URL(request.url).pathname;
    if (path.endsWith('/auth/login-intent')) return prepare();
    if (path.endsWith('/auth/login')) {
      return new Promise<Response>((resolve) => pending.push(resolve));
    }
    if (path.endsWith('/auth/me')) {
      return server ? Response.json(server) : new Response(null, { status: 401 });
    }
    if (path.endsWith('/auth/sessions')) {
      if (!server) return new Response(null, { status: 401 });
      return Response.json(
        { items: [], next_cursor: null, has_more: false },
        {
          headers: {
            'X-GalleryGo-Expected-User': server.id,
            'X-GalleryGo-Expected-Scope': server.scope_id,
          },
        },
      );
    }
    throw new Error(`Unexpected request: ${request.method} ${path}`);
  });
  vi.stubGlobal('fetch', fetch);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  if (initial !== undefined) client.setQueryData(['auth', 'me'], initial);
  const view = render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/login']}>
        <App />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  const release = (response: Response) => {
    const resolve = pending.shift();
    if (!resolve) throw new Error('No pending login');
    resolve(response);
  };
  return {
    client,
    fetch,
    unmount: view.unmount,
    release,
    setCurrent(user: User | null) {
      server = user;
      act(() => client.setQueryData(['auth', 'me'], user));
    },
    setServer(user: User | null) {
      server = user;
    },
    async finish(response: Response) {
      await act(async () => release(response));
      await waitFor(() => expect(client.isMutating()).toBe(0));
    },
  };
}

async function startLogin(fetch: ReturnType<typeof setup>['fetch'], count = 1) {
  await screen.findByRole('heading', { name: /^Sign in$/ });
  const username = screen.getByLabelText('Username');
  const password = screen.getByLabelText('Password', { exact: true });
  await userEvent.clear(username);
  await userEvent.clear(password);
  await userEvent.type(username, 'original');
  await userEvent.type(password, 'a private login password');
  await userEvent.click(screen.getByRole('button', { name: /^Sign in$/ }));
  await waitFor(() =>
    expect(
      fetch.mock.calls.filter(([request]) => request.url.endsWith('/auth/login')),
    ).toHaveLength(count),
  );
}

function holdCancellation(client: QueryClient) {
  const real = client.cancelQueries.bind(client);
  let resume!: () => void;
  const held = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const call = vi.spyOn(client, 'cancelQueries').mockImplementation(async (...args) => {
    await real(...args);
    await held;
  });
  return { call, resume };
}

describe('login completion identity', () => {
  it('does not submit credentials while preparation is pending or after a timeout', async () => {
    vi.useFakeTimers();
    let finish!: (response: Response) => void;
    const app = setup(
      null,
      () =>
        new Promise<Response>((resolve) => {
          finish = resolve;
        }),
    );
    await act(async () => {
      await import('./LoginPage');
    });
    const button = screen.getByRole('button', { name: 'Sign in' });
    expect(button).toBeDisabled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(screen.getByRole('alert')).toHaveTextContent('Could not prepare sign-in');
    await act(async () => finish(Response.json({ intent: 'a'.repeat(59) })));
    expect(button).toBeDisabled();
    expect(app.fetch.mock.calls.map(([req]) => req.method)).toEqual(['GET']);
    expect(app.fetch.mock.calls[0]![0].signal.aborted).toBe(true);
  });

  it('does not fall back to legacy login when the form value is missing', async () => {
    const app = setup(null, async () => Response.json({}));
    expect(await screen.findByRole('alert')).toHaveTextContent('Reload this page');
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeDisabled();
    expect(app.fetch.mock.calls.map(([req]) => req.method)).toEqual(['GET']);
  });

  it('accepts an ordinary login when the known session has not changed', async () => {
    const app = setup();
    await startLogin(app.fetch);
    const post = app.fetch.mock.calls.find(([request]) => request.method === 'POST')![0];
    expect((await post.clone().json()).intent).toBe('a'.repeat(59));
    await app.finish(Response.json(original));
    expect(await screen.findByRole('heading', { name: 'Account security' })).toBeInTheDocument();
    expect(app.client.getQueryData(['auth', 'me'])).toEqual(original);
  });

  it.each([
    ['another account', replacement],
    ['another session of the same account', sameAccount],
  ])('does not overwrite %s after an older login response', async (_label, next) => {
    const app = setup();
    await startLogin(app.fetch);
    app.setCurrent(next);
    app.client.setQueryData(marker, 'newer private data');
    await app.finish(Response.json(original));
    expect(await screen.findByText(conflict)).toBeInTheDocument();
    expect(app.client.getQueryData(['auth', 'me'])).toEqual(next);
    expect(app.client.getQueryData(marker)).toBe('newer private data');
    expect(screen.queryByRole('heading', { name: 'Account security' })).not.toBeInTheDocument();
  });

  it.each([
    ['a different account', replacement],
    ['a different session', sameAccount],
    ['a changed scope', { ...original, scope_id: 'changed-scope' }],
    ['a missing session', null],
  ] as const)(
    'does not enter a protected page after an unannounced switch to %s',
    async (_label, next) => {
      const app = setup(original);
      await startLogin(app.fetch);
      app.setServer(next);
      await app.finish(Response.json(original));
      expect(await screen.findByRole('alert')).toHaveTextContent('Sign-in could not be confirmed');
      expect(screen.getByRole('link', { name: 'Check current session' })).toBeInTheDocument();
      expect(app.client.getQueryData(['auth', 'me'])).toBeUndefined();
      expect(app.fetch.mock.calls.map(([request]) => new URL(request.url).pathname)).toEqual([
        '/api/v2/auth/login-intent',
        '/api/v2/auth/login',
        '/api/v2/auth/me',
      ]);
    },
  );

  it.each(['login', 'confirmation'])(
    'closes the form on a cookie conflict during %s',
    async (stage) => {
      const app = setup(original);
      app.client.setQueryData(marker, 'old private data');
      await startLogin(app.fetch);
      if (stage === 'confirmation') {
        app.fetch.mockResolvedValueOnce(
          Response.json(
            { code: 'UNAUTHENTICATED' },
            {
              status: 401,
              headers: { 'X-GalleryGo-Session-Cookie': 'conflict' },
            },
          ),
        );
        await app.finish(Response.json(original));
      } else {
        await app.finish(Response.json({ code: 'SESSION_COOKIE_CONFLICT' }, { status: 409 }));
      }
      expect(await screen.findByRole('heading', { name: 'Sign-in blocked' })).toBeVisible();
      expect(screen.getByRole('alert')).toHaveTextContent('Conflicting sign-in cookies');
      expect(screen.queryByLabelText('Password', { exact: true })).not.toBeInTheDocument();
      expect(app.client.getQueryData(['auth', 'me'])).toBeUndefined();
      expect(app.client.getQueryData(marker)).toBeUndefined();
      expect(app.fetch.mock.calls.map(([req]) => req.method)).toEqual(
        stage === 'confirmation' ? ['GET', 'POST', 'GET'] : ['GET', 'POST'],
      );
    },
  );

  it('does not clear a newer login when a stale confirmation reports a cookie conflict', async () => {
    const app = setup();
    await startLogin(app.fetch);
    app.fetch.mockImplementationOnce(async () => {
      app.setCurrent(replacement);
      app.client.setQueryData(marker, 'newer private data');
      return Response.json(
        { code: 'UNAUTHENTICATED' },
        {
          status: 401,
          headers: { 'X-GalleryGo-Session-Cookie': 'conflict' },
        },
      );
    });
    await app.finish(Response.json(original));
    expect(await screen.findByText(conflict)).toBeInTheDocument();
    expect(app.client.getQueryData(['auth', 'me'])).toEqual(replacement);
    expect(app.client.getQueryData(marker)).toBe('newer private data');
  });

  it('clears private queries if the newer known state is logged out', async () => {
    const app = setup();
    await startLogin(app.fetch);
    app.setCurrent(null);
    app.client.setQueryData(marker, 'private data');
    await app.finish(Response.json(original));
    expect(await screen.findByText(conflict)).toBeInTheDocument();
    expect(app.client.getQueryData(['auth', 'me'])).toBeNull();
    expect(app.client.getQueryData(marker)).toBeUndefined();
  });

  it('rejects a result after the known identity changes away and back', async () => {
    const app = setup(original);
    await startLogin(app.fetch);
    app.setCurrent(replacement);
    app.setCurrent(original);
    app.client.setQueryData(marker, 'newer private data');
    await app.finish(Response.json(original));
    expect(await screen.findByText(conflict)).toBeInTheDocument();
    expect(app.client.getQueryData(marker)).toBe('newer private data');
  });

  it('rejects a result when the cached query was replaced with equivalent data', async () => {
    const app = setup(original);
    await startLogin(app.fetch);
    act(() => {
      app.client.removeQueries({ queryKey: ['auth', 'me'], exact: true });
      app.client.setQueryData(['auth', 'me'], original);
    });
    app.client.setQueryData(marker, 'newer private data');
    await app.finish(Response.json(original));
    expect(await screen.findByText(conflict)).toBeInTheDocument();
    expect(app.client.getQueryData(marker)).toBe('newer private data');
  });

  it('rejects a result if a previously absent auth query appears and disappears', async () => {
    const app = setup();
    await startLogin(app.fetch);
    app.setCurrent(replacement);
    act(() => app.client.removeQueries({ queryKey: ['auth', 'me'], exact: true }));
    app.client.setQueryData(marker, 'newer private data');
    await app.finish(Response.json(original));
    expect(await screen.findByText(conflict)).toBeInTheDocument();
    expect(app.client.getQueryData(marker)).toBe('newer private data');
  });

  it('rejects a result if the same query is reset and returns to its initial count', async () => {
    const app = setup(original);
    await startLogin(app.fetch);
    app.setCurrent(replacement);
    await act(async () => app.client.resetQueries({ queryKey: ['auth', 'me'], exact: true }));
    app.setCurrent(original);
    app.client.setQueryData(marker, 'newer private data');
    await app.finish(Response.json(original));
    expect(await screen.findByText(conflict)).toBeInTheDocument();
    expect(app.client.getQueryData(marker)).toBe('newer private data');
  });

  it.each([
    ['success', () => Response.json(original), false],
    ['failure', () => Response.json({ code: 'INVALID_CREDENTIALS' }, { status: 401 }), false],
    ['stale completion', () => Response.json(original), true],
  ])('releases the query-cache observer after login %s', async (_label, response, stale) => {
    const app = setup();
    const cache = app.client.getQueryCache();
    const originalSubscribe = cache.subscribe.bind(cache);
    let active = 0;
    const observe = vi.spyOn(cache, 'subscribe').mockImplementation((listener) => {
      active++;
      const unsubscribe = originalSubscribe(listener);
      return () => {
        active--;
        unsubscribe();
      };
    });
    await startLogin(app.fetch);
    expect(observe).toHaveBeenCalledTimes(1);
    expect(active).toBe(1);
    if (stale) app.setCurrent(replacement);
    await app.finish(response());
    await waitFor(() => expect(active).toBe(0));
  });

  it('rechecks the known session after cancelling prior queries', async () => {
    const app = setup();
    await startLogin(app.fetch);
    const held = holdCancellation(app.client);
    await act(async () => app.release(Response.json(original)));
    await waitFor(() => expect(held.call).toHaveBeenCalled());
    app.setCurrent(replacement);
    app.client.setQueryData(marker, 'newer private data');
    await act(async () => held.resume());
    await waitFor(() => expect(app.client.isMutating()).toBe(0));
    expect(await screen.findByText(conflict)).toBeInTheDocument();
    expect(app.client.getQueryData(['auth', 'me'])).toEqual(replacement);
    expect(app.client.getQueryData(marker)).toBe('newer private data');
  });

  it('keeps observing after the login page unmounts and releases the observer', async () => {
    const app = setup();
    const cache = app.client.getQueryCache();
    const originalSubscribe = cache.subscribe.bind(cache);
    let active = 0;
    vi.spyOn(cache, 'subscribe').mockImplementation((listener) => {
      active++;
      const unsubscribe = originalSubscribe(listener);
      return () => {
        active--;
        unsubscribe();
      };
    });
    await startLogin(app.fetch);
    app.unmount();
    app.setCurrent(replacement);
    app.client.setQueryData(marker, 'newer private data');
    await app.finish(Response.json(original));
    expect(app.client.getQueryData(['auth', 'me'])).toEqual(replacement);
    expect(app.client.getQueryData(marker)).toBe('newer private data');
    await waitFor(() => expect(active).toBe(0));
  });

  it('rejects a login response with an incomplete session identity', async () => {
    const app = setup();
    await startLogin(app.fetch);
    app.client.setQueryData(marker, 'private data');
    await app.finish(Response.json({ ...original, session_id: '' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Sign-in could not be confirmed');
    expect(screen.getByRole('link', { name: 'Check current session' })).toBeInTheDocument();
    expect(app.client.getQueryData(marker)).toBe('private data');
  });

  it('replaces a previous conflict with a later invalid-credentials error', async () => {
    const app = setup();
    await startLogin(app.fetch);
    app.setCurrent(replacement);
    await app.finish(Response.json(original));
    expect(await screen.findByText(conflict)).toBeInTheDocument();
    await startLogin(app.fetch, 2);
    await app.finish(Response.json({ code: 'INVALID_CREDENTIALS' }, { status: 401 }));
    expect(await screen.findByText('The username or password is incorrect.')).toBeInTheDocument();
    expect(screen.queryByText(conflict)).not.toBeInTheDocument();
  });

  it('releases its observer even if session revalidation is still pending', async () => {
    const app = setup();
    const cache = app.client.getQueryCache();
    const originalSubscribe = cache.subscribe.bind(cache);
    let active = 0;
    vi.spyOn(cache, 'subscribe').mockImplementation((listener) => {
      active++;
      const unsubscribe = originalSubscribe(listener);
      return () => {
        active--;
        unsubscribe();
      };
    });
    const refresh = vi
      .spyOn(app.client, 'invalidateQueries')
      .mockImplementation(() => new Promise<void>(() => {}));
    await startLogin(app.fetch);
    await app.finish(Response.json({ code: 'INTERNAL_ERROR' }, { status: 500 }));
    expect(refresh).toHaveBeenCalled();
    expect(active).toBe(0);
    expect(await screen.findByRole('link', { name: 'Check current session' })).toBeInTheDocument();
  });

  it('bounds an unanswered login and lets the user check a session that may exist', async () => {
    const app = setup(null);
    const cache = app.client.getQueryCache();
    const originalSubscribe = cache.subscribe.bind(cache);
    let active = 0;
    vi.spyOn(cache, 'subscribe').mockImplementation((listener) => {
      active++;
      const unsubscribe = originalSubscribe(listener);
      return () => {
        active--;
        unsubscribe();
      };
    });
    await screen.findByRole('heading', { name: /^Sign in$/ });
    await userEvent.type(screen.getByLabelText('Username'), 'original');
    await userEvent.type(
      screen.getByLabelText('Password', { exact: true }),
      'a private login password',
    );
    vi.useFakeTimers();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /^Sign in$/ }));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(
      app.fetch.mock.calls.filter(([request]) => request.url.endsWith('/auth/login')),
    ).toHaveLength(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
      await vi.advanceTimersByTimeAsync(50);
    });
    const timedRequest = app.fetch.mock.calls.find(([request]) =>
      request.url.endsWith('/auth/login'),
    );
    expect(timedRequest?.[0].signal.aborted).toBe(true);
    vi.useRealTimers();
    expect(
      await screen.findByText(
        'Sign-in could not be confirmed and may have succeeded. Check the current session before trying again.',
      ),
    ).toBeInTheDocument();
    const requests = app.fetch.mock.calls.filter(([request]) =>
      request.url.endsWith('/auth/login'),
    );
    expect(requests).toHaveLength(1);
    expect(requests[0]![0].signal.aborted).toBe(true);
    await waitFor(() => expect(active).toBe(0));
    await act(async () => app.release(Response.json(original)));
    expect(screen.getByRole('heading', { name: /^Sign in$/ })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('link', { name: 'Check current session' }));
    expect(await screen.findByRole('heading', { name: 'Account security' })).toBeInTheDocument();
    expect(app.client.getQueryData(['auth', 'me'])).toEqual(original);
    expect(
      app.fetch.mock.calls.filter(([request]) => request.url.endsWith('/auth/login')),
    ).toHaveLength(1);
  });

  it('allows a deliberate retry after the known identity changed', async () => {
    const app = setup();
    await startLogin(app.fetch);
    app.setCurrent(replacement);
    await app.finish(Response.json(original));
    expect(await screen.findByText(conflict)).toBeInTheDocument();
    app.setServer(original);
    await startLogin(app.fetch, 2);
    await app.finish(Response.json(original));
    expect(await screen.findByRole('heading', { name: 'Account security' })).toBeInTheDocument();
    expect(app.client.getQueryData(['auth', 'me'])).toEqual(original);
  });
});
