import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../app/App';
import type { components } from '../../lib/api/schema';

type User = components['schemas']['AuthenticatedUser'];
const first: User = {
  id: 'first-account',
  username: 'first',
  role: 'user',
  active: true,
  scope_id: 'first-scope',
  session_id: 'first-session',
  version: 1,
  download_original: false,
};
const passwordResult: User = { ...first, scope_id: 'password-scope', version: 2 };
const otherAccount: User = {
  ...first,
  id: 'other-account',
  username: 'other',
  scope_id: 'other-scope',
  session_id: 'other-session',
};
const otherSession: User = { ...first, session_id: 'replacement-session' };
const otherScope: User = { ...first, scope_id: 'later-scope', version: 3 };
const confirmation = 'Password changed. Other sessions have been signed out.';
const marker = ['private-cache', 'newer-identity'];
const receipt = 'a'.repeat(64);
const completedLogout = () =>
  new Response(null, { status: 204, headers: { 'X-GalleryGo-Logout-Receipt': receipt } });

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function setup() {
  let current: User | null = first;
  let finish!: (response: Response) => void;
  const pending = new Promise<Response>((resolve) => {
    finish = resolve;
  });
  const fetch = vi.fn(async (request: Request) => {
    const path = new URL(request.url).pathname;
    if (path.endsWith('/auth/me')) {
      return current
        ? Response.json(current)
        : Response.json(
            { code: 'UNAUTHENTICATED' },
            {
              status: 401,
              headers: {
                'X-GalleryGo-Session-Cookie': 'absent',
                'X-GalleryGo-Logout-Confirmed': 'true',
              },
            },
          );
    }
    if (path.endsWith('/auth/csrf')) {
      if (!current) return new Response(null, { status: 401 });
      return Response.json({
        token: 'a'.repeat(43),
        user_id: current.id,
        scope_id: current.scope_id,
        session_id: current.session_id,
      });
    }
    if (path.endsWith('/auth/sessions')) {
      if (!current) return new Response(null, { status: 401 });
      return Response.json(
        { items: [], next_cursor: null, has_more: false },
        {
          headers: {
            'X-GalleryGo-Expected-User': current.id,
            'X-GalleryGo-Expected-Scope': current.scope_id,
          },
        },
      );
    }
    if (path.endsWith('/auth/logout') || path.endsWith('/auth/password')) return pending;
    throw new Error(`Unexpected request: ${request.method} ${path}`);
  });
  vi.stubGlobal('fetch', fetch);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/settings/security']}>
        <App />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return {
    client,
    fetch,
    setCurrent(user: User | null) {
      current = user;
      act(() => client.setQueryData(['auth', 'me'], user));
    },
    setServer(user: User | null) {
      current = user;
    },
    async finish(response: Response) {
      await act(async () => finish(response));
      await waitFor(() => expect(client.isMutating()).toBe(0));
    },
  };
}

async function startLogout(fetch: ReturnType<typeof setup>['fetch']) {
  await screen.findByRole('heading', { name: 'Account security' });
  await userEvent.click(screen.getByRole('button', { name: /^Sign out$/ }));
  await waitFor(() =>
    expect(fetch.mock.calls.some(([request]) => request.url.endsWith('/auth/logout'))).toBe(true),
  );
}

async function startPassword(fetch: ReturnType<typeof setup>['fetch']) {
  await screen.findByRole('heading', { name: 'Account security' });
  await userEvent.type(screen.getByLabelText('Current password', { exact: true }), 'old password');
  await userEvent.type(
    screen.getByLabelText('New password', { exact: true }),
    'a long new password',
  );
  await userEvent.type(
    screen.getByLabelText('Confirm new password', { exact: true }),
    'a long new password',
  );
  await userEvent.click(screen.getByRole('button', { name: /^Change password$/ }));
  await waitFor(() =>
    expect(fetch.mock.calls.some(([request]) => request.url.endsWith('/auth/password'))).toBe(true),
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

describe('authentication completion identity', () => {
  it.each([otherAccount, otherSession])(
    'warns without opening an unannounced $session_id after logout',
    async (next) => {
      const app = setup();
      await startLogout(app.fetch);
      app.client.setQueryData(marker, 'old private data');
      app.setServer(next);
      await app.finish(completedLogout());
      expect(await screen.findByRole('alert')).toHaveTextContent('This browser is still signed in');
      expect(screen.queryByRole('heading', { name: /^Sign in$/ })).not.toBeInTheDocument();
      expect(screen.queryByText(/Signed in as/)).not.toBeInTheDocument();
      expect(app.client.getQueryData(marker)).toBeUndefined();
      expect(app.client.getQueryData(['auth', 'me'])).not.toEqual(next);
      await userEvent.click(screen.getByRole('link', { name: 'Check current session' }));
      expect(await screen.findByText(`Signed in as ${next.username}`)).toBeInTheDocument();
      expect(app.fetch.mock.calls.filter(([r]) => r.url.endsWith('/auth/logout'))).toHaveLength(1);
    },
  );

  it.each([
    ['another account', otherAccount],
    ['another session of the same account', otherSession],
  ])('does not clear %s after an older logout response', async (_label, next) => {
    const app = setup();
    await startLogout(app.fetch);
    app.setCurrent(next);
    app.client.setQueryData(marker, 'newer private data');
    await app.finish(completedLogout());
    expect(app.client.getQueryData(['auth', 'me'])).toEqual(next);
    expect(app.client.getQueryData(marker)).toBe('newer private data');
    expect(screen.queryByRole('heading', { name: /^Sign in$/ })).not.toBeInTheDocument();
  });

  it.each([
    ['missing observation', {}, 'We could not confirm'],
    [
      'missing marker confirmation',
      { 'X-GalleryGo-Session-Cookie': 'absent' },
      'We could not confirm',
    ],
    [
      'duplicate marker confirmation',
      { 'X-GalleryGo-Session-Cookie': 'absent', 'X-GalleryGo-Logout-Confirmed': 'true, true' },
      'We could not confirm',
    ],
    ['conflict', { 'X-GalleryGo-Session-Cookie': 'conflict' }, 'Conflicting sign-in cookies'],
    [
      'duplicate observation',
      { 'X-GalleryGo-Session-Cookie': 'absent, absent' },
      'We could not confirm',
    ],
  ] as const)('does not assume logout after a 401 with %s', async (_, headers, message) => {
    const app = setup();
    await startLogout(app.fetch);
    app.setServer(null);
    app.fetch.mockResolvedValueOnce(
      Response.json({ code: 'UNAUTHENTICATED' }, { status: 401, headers }),
    );
    await app.finish(completedLogout());
    expect(await screen.findByRole('alert')).toHaveTextContent(message);
    expect(screen.queryByRole('heading', { name: 'Sign in' })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Check again' }));
    expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeInTheDocument();
    expect(app.fetch.mock.calls.filter(([r]) => r.url.endsWith('/auth/logout'))).toHaveLength(1);
    const checks = app.fetch.mock.calls.filter(([r]) =>
      r.headers.has('X-GalleryGo-Logout-Receipt'),
    );
    expect(checks).toHaveLength(2);
    for (const [request] of checks) {
      expect(request.url.endsWith('/auth/me')).toBe(true);
      expect(request.headers.get('X-GalleryGo-Logout-Receipt')).toBe(receipt);
    }
    expect(app.client.getQueryData(['auth', 'logout-receipt'])).toBeUndefined();
  });

  it.each(['', 'bad', `${receipt}, ${receipt}`])(
    'does not trust confirmation without a valid receipt (%#)',
    async (value) => {
      const app = setup();
      await startLogout(app.fetch);
      app.setServer(null);
      await app.finish(
        new Response(null, {
          status: 204,
          headers: value ? { 'X-GalleryGo-Logout-Receipt': value } : {},
        }),
      );
      expect(await screen.findByRole('alert')).toHaveTextContent('We could not confirm');
      expect(app.fetch.mock.calls.some(([r]) => r.headers.has('X-GalleryGo-Logout-Receipt'))).toBe(
        false,
      );
      expect(screen.queryByRole('heading', { name: 'Sign in' })).not.toBeInTheDocument();
    },
  );

  it('revalidates a changed session and clears private data if its cookie is gone', async () => {
    const app = setup();
    await startLogout(app.fetch);
    app.setCurrent(otherSession);
    app.client.setQueryData(marker, 'private data');
    app.setServer(null);
    await app.finish(completedLogout());
    expect(app.client.getQueryData(['auth', 'me'])).toBeNull();
    expect(app.client.getQueryData(marker)).toBeUndefined();
    expect(await screen.findByRole('heading', { name: /^Sign in$/ })).toBeInTheDocument();
  });

  it('clears the current session even if its scope changed during logout', async () => {
    const app = setup();
    await startLogout(app.fetch);
    app.setCurrent(otherScope);
    app.client.setQueryData(marker, 'private data');
    app.setServer(null);
    await app.finish(completedLogout());
    expect(app.client.getQueryData(['auth', 'me'])).toBeNull();
    expect(app.client.getQueryData(marker)).toBeUndefined();
    expect(await screen.findByRole('heading', { name: /^Sign in$/ })).toBeInTheDocument();
  });

  it('rechecks logout identity after query cancellation', async () => {
    const app = setup();
    await startLogout(app.fetch);
    const held = holdCancellation(app.client);
    const completion = app.finish(new Response(null, { status: 204 }));
    await waitFor(() => expect(held.call).toHaveBeenCalled());
    app.setCurrent(otherSession);
    app.client.setQueryData(marker, 'newer private data');
    held.resume();
    await completion;
    expect(app.client.getQueryData(['auth', 'me'])).toEqual(otherSession);
    expect(app.client.getQueryData(marker)).toBe('newer private data');
  });

  it.each([
    ['another account', otherAccount],
    ['another session of the same account', otherSession],
    ['a newer scope of the same session', otherScope],
    ['a newer account version in the same scope', { ...first, version: 3 }],
  ])('does not overwrite %s after an older password response', async (_label, next) => {
    const app = setup();
    await startPassword(app.fetch);
    app.setCurrent(next);
    app.client.setQueryData(marker, 'newer private data');
    await app.finish(Response.json(passwordResult));
    expect(app.client.getQueryData(['auth', 'me'])).toEqual(next);
    expect(app.client.getQueryData(marker)).toBe('newer private data');
    expect(screen.queryByText(confirmation)).not.toBeInTheDocument();
  });

  it('rejects a password response for a different session', async () => {
    const app = setup();
    await startPassword(app.fetch);
    app.client.setQueryData(marker, 'current private data');
    await app.finish(Response.json(otherSession));
    expect(app.client.getQueryData(['auth', 'me'])).toEqual(first);
    expect(app.client.getQueryData(marker)).toBe('current private data');
    expect(screen.queryByText(confirmation)).not.toBeInTheDocument();
  });

  it.each([
    ['another account', otherAccount],
    ['a replacement session', { ...passwordResult, session_id: 'replacement' }],
    ['a newer scope', otherScope],
    ['the previous scope', first],
    ['a different account version', { ...passwordResult, version: 3 }],
    ['an anonymous browser', null],
  ] as const)(
    'does not confirm a password change with %s outside the cache',
    async (_label, effective) => {
      const app = setup();
      await startPassword(app.fetch);
      app.client.setQueryData(marker, 'private data');
      app.setServer(effective);
      await app.finish(Response.json(passwordResult));
      expect(screen.queryByText(confirmation)).not.toBeInTheDocument();
      expect(await screen.findByRole('alert')).toHaveTextContent(
        'could not confirm the current session',
      );
      expect(screen.queryByText(/Signed in as/)).not.toBeInTheDocument();
      expect(screen.queryByLabelText('Current password')).not.toBeInTheDocument();
      expect(app.client.getQueryData(marker)).toBeUndefined();
      expect(app.client.getQueryData(['auth', 'me'])).toBeFalsy();
      await userEvent.click(screen.getByRole('link', { name: 'Check current session' }));
      if (effective)
        expect(await screen.findByText(`Signed in as ${effective.username}`)).toBeInTheDocument();
      else expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeInTheDocument();
      expect(app.fetch.mock.calls.filter(([r]) => r.method === 'POST')).toHaveLength(1);
    },
  );

  it('rechecks password identity after query cancellation', async () => {
    const app = setup();
    await startPassword(app.fetch);
    app.setServer(passwordResult);
    const held = holdCancellation(app.client);
    const completion = app.finish(Response.json(passwordResult));
    await waitFor(() => expect(held.call).toHaveBeenCalled());
    app.setCurrent(otherSession);
    app.client.setQueryData(marker, 'newer private data');
    held.resume();
    await completion;
    expect(app.client.getQueryData(['auth', 'me'])).toEqual(otherSession);
    expect(app.client.getQueryData(marker)).toBe('newer private data');
    expect(screen.queryByText(confirmation)).not.toBeInTheDocument();
  });

  it('retains password confirmation if the expected new scope was already observed', async () => {
    const app = setup();
    await startPassword(app.fetch);
    app.setCurrent(passwordResult);
    await app.finish(Response.json(passwordResult));
    expect(app.client.getQueryData(['auth', 'me'])).toEqual(passwordResult);
    expect(await screen.findByText(confirmation)).toBeInTheDocument();
  });
});
