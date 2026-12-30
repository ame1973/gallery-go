import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../app/App';
import type { components } from '../../lib/api/schema';
import { tabVisibility } from '../../test/tab-visibility';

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
const second: User = {
  ...first,
  id: 'second-account',
  username: 'second',
  scope_id: 'second-scope',
  session_id: 'second-session',
};
const anotherSession: User = { ...first, session_id: 'replacement-session' };
const marker = ['private-cache', 'old-session'];

class Channel {
  static instances: Channel[] = [];
  onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
  constructor() {
    Channel.instances.push(this);
  }
  postMessage() {}
  close() {}
  hint() {
    this.onmessage?.({ data: 'session-may-have-changed' } as MessageEvent<unknown>);
  }
}

beforeEach(() => {
  Channel.instances = [];
  vi.stubGlobal('BroadcastChannel', Channel);
});
afterEach(() => vi.unstubAllGlobals());

function setup(path = '/settings/security') {
  let server: User | null = first;
  let holdReads = false;
  const pendingReads: Array<(response: Response) => void> = [];
  let finishLogin!: (response: Response) => void;
  let finishWrite!: (response: Response) => void;
  const fetch = vi.fn((request: Request) => {
    const pathname = new URL(request.url).pathname;
    if (pathname.endsWith('/auth/me')) {
      if (holdReads) {
        return new Promise<Response>((resolve) => pendingReads.push(resolve));
      }
      return Promise.resolve(server ? Response.json(server) : new Response(null, { status: 401 }));
    }
    if (pathname.endsWith('/auth/sessions')) {
      if (!server) return Promise.resolve(new Response(null, { status: 401 }));
      return Promise.resolve(
        Response.json(
          { items: [], next_cursor: null, has_more: false },
          {
            headers: {
              'X-GalleryGo-Expected-User': server.id,
              'X-GalleryGo-Expected-Scope': server.scope_id,
            },
          },
        ),
      );
    }
    if (pathname.endsWith('/auth/login-intent'))
      return Promise.resolve(Response.json({ intent: 'a'.repeat(59) }));
    if (pathname.endsWith('/auth/login')) {
      return new Promise<Response>((resolve) => {
        finishLogin = resolve;
      });
    }
    if (pathname.endsWith('/auth/csrf')) {
      return Promise.resolve(
        Response.json({
          user_id: first.id,
          scope_id: first.scope_id,
          session_id: first.session_id,
          token: 'a'.repeat(43),
        }),
      );
    }
    if (pathname.endsWith('/auth/logout') || pathname.endsWith('/auth/password')) {
      return new Promise<Response>((resolve) => {
        finishWrite = resolve;
      });
    }
    throw new Error(`Unexpected request: ${pathname}`);
  });
  vi.stubGlobal('fetch', fetch);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <App />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return {
    client,
    fetch,
    pendingReads,
    hold() {
      holdReads = true;
    },
    setServer(user: User | null) {
      server = user;
    },
    hint() {
      act(() => Channel.instances[0]!.hint());
    },
    async finishRead(index: number, response: Response) {
      await act(async () => pendingReads[index]!(response));
    },
    async finishLogin(response: Response) {
      await act(async () => finishLogin(response));
    },
    async finishWrite(response: Response) {
      await act(async () => finishWrite(response));
    },
  };
}

function transition(type: 'pagehide' | 'pageshow', persisted = true) {
  act(() => {
    window.dispatchEvent(new PageTransitionEvent(type, { persisted }));
  });
}

describe('returning to account security', () => {
  it.each([second, anotherSession, { ...first, scope_id: 'new-scope' }])(
    'blocks a different identity without loading its sessions or submitting a draft %#',
    async (next) => {
      const visibility = tabVisibility();
      const app = setup();
      await screen.findByText(/No active sessions/);
      await userEvent.type(screen.getByLabelText('Current password'), 'draft');
      app.fetch.mockClear();
      visibility('hidden');
      app.setServer(next);
      visibility('visible');
      expect(await screen.findByRole('alert')).toHaveTextContent('The current account changed');
      expect(screen.queryByText(/Signed in as/)).not.toBeInTheDocument();
      expect(screen.queryByLabelText('Current password')).not.toBeInTheDocument();
      expect(screen.getByRole('link', { name: 'Check current session' })).toHaveAttribute(
        'href',
        '/settings/security',
      );
      expect(app.fetch.mock.calls.map(([r]) => new URL(r.url).pathname)).toEqual([
        '/api/v2/auth/me',
      ]);
    },
  );

  it('keeps a pending sign-out disabled across a same-login return', async () => {
    const visibility = tabVisibility();
    const app = setup();
    await userEvent.click(await screen.findByRole('button', { name: 'Sign out' }));
    const writes = () => app.fetch.mock.calls.filter(([r]) => r.method === 'POST');
    await waitFor(() => expect(writes()).toHaveLength(1));
    app.hold();
    visibility('hidden');
    visibility('visible');
    await waitFor(() => expect(app.pendingReads).toHaveLength(1));
    await app.finishRead(0, Response.json(first));
    expect(await screen.findByRole('button', { name: 'Signing out…' })).toBeDisabled();
    await app.finishWrite(
      new Response(null, {
        status: 204,
        headers: { 'X-GalleryGo-Logout-Receipt': 'a'.repeat(64) },
      }),
    );
    await waitFor(() => expect(app.pendingReads).toHaveLength(2));
    await app.finishRead(
      1,
      Response.json(
        { code: 'UNAUTHENTICATED' },
        {
          status: 401,
          headers: {
            'X-GalleryGo-Session-Cookie': 'absent',
            'X-GalleryGo-Logout-Confirmed': 'true',
          },
        },
      ),
    );
    expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeVisible();
    expect(writes()).toHaveLength(1);
  });

  it('retries a failed return check without opening the page first', async () => {
    const visibility = tabVisibility();
    const app = setup();
    await screen.findByText(/No active sessions/);
    app.hold();
    visibility('hidden');
    visibility('visible');
    await waitFor(() => expect(app.pendingReads).toHaveLength(1));
    await app.finishRead(0, new Response(null, { status: 503 }));
    expect(await screen.findByRole('alert')).toHaveTextContent('The server could not be reached');
    await userEvent.click(screen.getByRole('button', { name: 'Check again' }));
    await waitFor(() => expect(app.pendingReads).toHaveLength(2));
    expect(screen.queryByText(/Signed in as/)).not.toBeInTheDocument();
    await app.finishRead(1, Response.json(first));
    expect(await screen.findByText('Signed in as first')).toBeVisible();
  });
});

describe('restoring protected pages', () => {
  it('removes private content before suspension and waits for a fresh read on restore', async () => {
    const app = setup();
    await screen.findByText('Signed in as first');
    app.client.setQueryData(marker, 'old private data');
    app.hold();
    transition('pageshow', false);
    expect(screen.getByText('Signed in as first')).toBeInTheDocument();
    transition('pagehide');
    expect(screen.queryByText('Signed in as first')).not.toBeInTheDocument();
    expect(app.pendingReads).toHaveLength(0);
    transition('pageshow');
    await waitFor(() => expect(app.pendingReads).toHaveLength(1));
    expect(screen.getByText('Loading your account…')).toBeInTheDocument();
    expect(app.client.getQueryData(marker)).toBeUndefined();
    await app.finishRead(0, Response.json(first));
    expect(await screen.findByText('Signed in as first')).toBeInTheDocument();
  });

  it.each([second, anotherSession, { ...first, scope_id: 'new-scope' }])(
    'does not reopen a restored page under a different identity %#',
    async (next) => {
      const app = setup();
      await screen.findByText('Signed in as first');
      transition('pagehide');
      app.setServer(next);
      transition('pageshow');
      expect(await screen.findByRole('alert')).toHaveTextContent('The current account changed');
      expect(screen.queryByText(/Signed in as/)).not.toBeInTheDocument();
      expect(screen.getByRole('link', { name: 'Check current session' })).toHaveAttribute(
        'href',
        '/settings/security',
      );
    },
  );

  it('retains the original identity when a hint completes during suspension', async () => {
    const app = setup();
    await screen.findByText('Signed in as first');
    transition('pagehide');
    app.setServer(second);
    app.hint();
    await waitFor(() => expect(app.client.getQueryData(['auth', 'me'])).toEqual(second));
    expect(screen.queryByText(/Signed in as/)).not.toBeInTheDocument();
    app.hold();
    transition('pageshow');
    await waitFor(() => expect(app.pendingReads).toHaveLength(1));
    await app.finishRead(0, Response.json(second));
    expect(await screen.findByRole('alert')).toHaveTextContent('The current account changed');
    expect(screen.queryByText(/Signed in as/)).not.toBeInTheDocument();
  });

  it('keeps restored content hidden after a failed read and retries against the server', async () => {
    const app = setup();
    await screen.findByText('Signed in as first');
    app.hold();
    transition('pageshow');
    await waitFor(() => expect(app.pendingReads).toHaveLength(1));
    await app.finishRead(0, new Response(null, { status: 503 }));
    expect(await screen.findByRole('alert')).toHaveTextContent('The server could not be reached');
    expect(screen.queryByText('Signed in as first')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Check again' }));
    await waitFor(() => expect(app.pendingReads).toHaveLength(2));
    await app.finishRead(1, new Response(null, { status: 401 }));
    expect(await screen.findByRole('heading', { name: /^Sign in$/ })).toBeInTheDocument();
  });
});

describe('cross-tab session revalidation', () => {
  it.each([
    ['another account', second],
    ['another session of the same account', anotherSession],
  ])('hides the old page and revalidates %s', async (_label, next) => {
    const app = setup();
    expect(await screen.findByText('Signed in as first')).toBeInTheDocument();
    app.client.setQueryData(marker, 'old private data');
    app.client.setQueryData(['auth', 'me', 'private'], 'old auth subquery');
    app.setServer(next);
    app.hold();
    app.hint();
    expect(await screen.findByText('Loading your account…')).toBeInTheDocument();
    expect(screen.queryByText('Signed in as first')).not.toBeInTheDocument();
    await waitFor(() => expect(app.pendingReads).toHaveLength(1));
    expect(app.client.getQueryData(marker)).toBeUndefined();
    expect(app.client.getQueryData(['auth', 'me', 'private'])).toBeUndefined();
    await app.finishRead(0, Response.json(next));
    expect(await screen.findByText(`Signed in as ${next.username}`)).toBeInTheDocument();
    expect(app.client.getQueryData(['auth', 'me'])).toEqual(next);
  });

  it('shows an error instead of the old page when revalidation fails', async () => {
    const app = setup();
    expect(await screen.findByText('Signed in as first')).toBeInTheDocument();
    app.hold();
    app.hint();
    await waitFor(() => expect(app.pendingReads).toHaveLength(1));
    await app.finishRead(0, Response.json({ code: 'INTERNAL_ERROR' }, { status: 503 }));
    expect(await screen.findByRole('alert')).toHaveTextContent('The server could not be reached');
    expect(screen.queryByText('Signed in as first')).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: /^Sign in$/ })).not.toBeInTheDocument();
  });

  it('does not reuse an inactive cached identity after a hint on the login page', async () => {
    const app = setup('/login');
    expect(await screen.findByRole('heading', { name: /^Sign in$/ })).toBeInTheDocument();
    app.client.setQueryData(['auth', 'me'], first);
    app.setServer(second);
    app.hold();
    app.hint();
    await waitFor(() => expect(app.client.getQueryData(['auth', 'me'])).toBeUndefined());
    await userEvent.click(screen.getByRole('link', { name: 'GalleryGo' }));
    await waitFor(() => expect(app.pendingReads).toHaveLength(1));
    expect(screen.getByText('Loading your account…')).toBeInTheDocument();
    expect(screen.queryByText('Signed in as first')).not.toBeInTheDocument();
    await app.finishRead(0, Response.json(second));
    expect(await screen.findByText('Signed in as second')).toBeInTheDocument();
  });

  it('redirects only after the server confirms that the session is gone', async () => {
    const app = setup();
    expect(await screen.findByText('Signed in as first')).toBeInTheDocument();
    app.client.setQueryData(marker, 'old private data');
    app.setServer(null);
    app.hold();
    app.hint();
    await waitFor(() => expect(app.pendingReads).toHaveLength(1));
    expect(screen.getByText('Loading your account…')).toBeInTheDocument();
    await app.finishRead(0, new Response(null, { status: 401 }));
    expect(await screen.findByRole('heading', { name: /^Sign in$/ })).toBeInTheDocument();
    expect(app.client.getQueryData(marker)).toBeUndefined();
  });

  it('offers a retry if cache invalidation itself fails', async () => {
    const app = setup();
    expect(await screen.findByText('Signed in as first')).toBeInTheDocument();
    app.setServer(second);
    vi.spyOn(app.client, 'cancelQueries').mockRejectedValueOnce(new Error('cache failure'));
    app.hint();
    expect(await screen.findByRole('alert')).toHaveTextContent('The server could not be reached');
    expect(screen.queryByText('Signed in as first')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Check again' }));
    expect(await screen.findByText('Signed in as second')).toBeInTheDocument();
  });

  it('ignores a late anonymous logout check after another tab changes the session', async () => {
    const app = setup();
    await screen.findByText('Signed in as first');
    await userEvent.click(screen.getByRole('button', { name: /^Sign out$/ }));
    await waitFor(() =>
      expect(app.fetch.mock.calls.some(([r]) => r.url.endsWith('/auth/logout'))).toBe(true),
    );
    app.hold();
    await app.finishWrite(
      new Response(null, {
        status: 204,
        headers: { 'X-GalleryGo-Logout-Receipt': 'a'.repeat(64) },
      }),
    );
    await waitFor(() => expect(app.pendingReads).toHaveLength(1));
    app.hint();
    await waitFor(() => expect(app.pendingReads).toHaveLength(2));
    await app.finishRead(1, Response.json(second));
    await app.finishRead(
      0,
      Response.json(
        { code: 'UNAUTHENTICATED' },
        {
          status: 401,
          headers: {
            'X-GalleryGo-Session-Cookie': 'absent',
            'X-GalleryGo-Logout-Confirmed': 'true',
          },
        },
      ),
    );
    expect(await screen.findByRole('alert')).toHaveTextContent('This browser is still signed in');
    expect(screen.queryByText(/Signed in as/)).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Sign in' })).not.toBeInTheDocument();
  });

  it('waits for the newest hint and ignores an earlier late read', async () => {
    const app = setup();
    expect(await screen.findByText('Signed in as first')).toBeInTheDocument();
    app.setServer(second);
    app.hold();
    app.hint();
    await waitFor(() => expect(app.pendingReads).toHaveLength(1));
    app.hint();
    await waitFor(() => expect(app.pendingReads).toHaveLength(2));
    await app.finishRead(0, Response.json(first));
    expect(screen.getByText('Loading your account…')).toBeInTheDocument();
    expect(screen.queryByText('Signed in as first')).not.toBeInTheDocument();
    await app.finishRead(1, Response.json(second));
    expect(await screen.findByText('Signed in as second')).toBeInTheDocument();
    expect(app.client.getQueryData(['auth', 'me'])).toEqual(second);
  });

  it.each(['logout', 'password'] as const)(
    'does not let an older %s completion cancel a hinted session refresh',
    async (action) => {
      const app = setup();
      expect(await screen.findByText('Signed in as first')).toBeInTheDocument();
      if (action === 'logout') {
        await userEvent.click(screen.getByRole('button', { name: /^Sign out$/ }));
      } else {
        await userEvent.type(screen.getByLabelText('Current password'), 'old password');
        await userEvent.type(screen.getByLabelText('New password'), 'a long new password');
        await userEvent.type(screen.getByLabelText('Confirm new password'), 'a long new password');
        await userEvent.click(screen.getByRole('button', { name: 'Change password' }));
      }
      await waitFor(() =>
        expect(
          app.fetch.mock.calls.some(([request]) => request.url.endsWith(`/auth/${action}`)),
        ).toBe(true),
      );
      app.setServer(second);
      app.hold();
      app.hint();
      await waitFor(() => expect(app.pendingReads).toHaveLength(1));
      await app.finishWrite(
        action === 'logout'
          ? new Response(null, { status: 204 })
          : Response.json({ ...first, scope_id: 'rotated-scope', version: 2 }),
      );
      expect(screen.getByText('Loading your account…')).toBeInTheDocument();
      expect(screen.queryByRole('heading', { name: /^Sign in$/ })).not.toBeInTheDocument();
      await waitFor(() => expect(app.pendingReads).toHaveLength(2));
      await app.finishRead(0, Response.json(first));
      expect(screen.getByText('Loading your account…')).toBeInTheDocument();
      await app.finishRead(1, Response.json(second));
      expect(await screen.findByText('Signed in as second')).toBeInTheDocument();
      expect(app.client.getQueryData(['auth', 'me'])).toEqual(second);
    },
  );

  it('checks again when an older logout finishes after the hinted refresh', async () => {
    const app = setup();
    expect(await screen.findByText('Signed in as first')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /^Sign out$/ }));
    await waitFor(() =>
      expect(app.fetch.mock.calls.some(([request]) => request.url.endsWith('/auth/logout'))).toBe(
        true,
      ),
    );
    app.setServer(second);
    app.hold();
    app.hint();
    await waitFor(() => expect(app.pendingReads).toHaveLength(1));
    await app.finishRead(0, Response.json(second));
    expect(await screen.findByText('Signed in as second')).toBeInTheDocument();
    await app.finishWrite(new Response(null, { status: 204 }));
    await waitFor(() => expect(app.pendingReads).toHaveLength(2));
    expect(screen.getByText('Loading your account…')).toBeInTheDocument();
    await app.finishRead(1, Response.json(second));
    expect(await screen.findByText('Signed in as second')).toBeInTheDocument();
    expect(app.client.getQueryData(['auth', 'me'])).toEqual(second);
  });

  it('rejects a pending login completion when a hint arrives without a cached session', async () => {
    const app = setup('/login');
    expect(await screen.findByRole('heading', { name: /^Sign in$/ })).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText('Username'), 'first');
    await userEvent.type(screen.getByLabelText('Password', { exact: true }), 'a private password');
    await userEvent.click(screen.getByRole('button', { name: /^Sign in$/ }));
    await waitFor(() =>
      expect(app.fetch.mock.calls.some(([request]) => request.url.endsWith('/auth/login'))).toBe(
        true,
      ),
    );
    app.hint();
    await app.finishLogin(Response.json(first));
    expect(
      await screen.findByText('Your account changed during this request. Refresh and try again.'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Account security' })).not.toBeInTheDocument();
  });
});
