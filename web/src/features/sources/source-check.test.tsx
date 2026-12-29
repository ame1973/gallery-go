import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../app/App';
import type { components } from '../../lib/api/schema';
import type { SourceDetail } from './api';

type User = components['schemas']['AuthenticatedUser'];
const admin: User = {
  id: 'admin',
  username: 'owner',
  role: 'admin',
  active: true,
  scope_id: 'scope',
  session_id: 'session',
  version: 1,
  download_original: false,
};
const initial: SourceDetail = {
  id: 'source-one',
  library_id: 'library-one',
  root_name: 'Test source',
  mapping: { album_depth: 1, person_depth: 0 },
  active: true,
  configured: true,
  state: 'unknown',
  minimum_files: 1,
  poll_interval_seconds: 60,
  full_scan_interval_seconds: 3600,
  scan_generation: 0,
  version: 1,
  config_version: 1,
  last_checked_at: null,
  last_healthy_at: null,
  last_full_scan_at: null,
  last_error_code: null,
  created_at: '2026-11-26T00:00:00Z',
  updated_at: '2026-11-26T00:00:00Z',
  etag: '"source:source-one:1"',
};
const checked: SourceDetail = {
  ...initial,
  state: 'healthy',
  version: 2,
  last_checked_at: '2026-11-26T01:00:00Z',
  last_healthy_at: '2026-11-26T01:00:00Z',
  etag: '"source:source-one:2"',
};

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function setup(options: { tag?: string | null; user?: User } = {}) {
  let browserUser = options.user ?? admin;
  let csrfUser = browserUser;
  let current = initial;
  let holdSource = false;
  let finishRead!: () => void;
  let finishPost!: (response: Response) => void;
  const fetch = vi.fn((request: Request) => {
    const path = new URL(request.url).pathname;
    if (path.endsWith('/auth/me')) return Promise.resolve(Response.json(browserUser));
    if (path === '/api/v2/admin/sources/source-one' && request.method === 'GET') {
      const reply = () => {
        const tag = options.tag === undefined ? current.etag : options.tag;
        return Response.json(current, {
          headers: {
            'X-GalleryGo-Expected-User': request.headers.get('X-GalleryGo-Expected-User')!,
            'X-GalleryGo-Expected-Scope': request.headers.get('X-GalleryGo-Expected-Scope')!,
            ...(tag ? { ETag: tag } : {}),
          },
        });
      };
      if (holdSource)
        return new Promise<Response>((resolve) => {
          finishRead = () => resolve(reply());
        });
      return Promise.resolve(reply());
    }
    if (path.endsWith('/auth/csrf'))
      return Promise.resolve(
        Response.json({
          user_id: csrfUser.id,
          scope_id: csrfUser.scope_id,
          session_id: csrfUser.session_id,
          token: 'a'.repeat(43),
        }),
      );
    if (path === '/api/v2/admin/sources/source-one/check') {
      return new Promise<Response>((resolve) => {
        finishPost = resolve;
      });
    }
    throw new Error(`Unexpected request: ${request.method} ${path}`);
  });
  vi.stubGlobal('fetch', fetch);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/admin/sources/source-one/details']}>
        <App />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return {
    fetch,
    writes: () => fetch.mock.calls.map(([request]) => request).filter((r) => r.method === 'POST'),
    setCSRF(user: User) {
      csrfUser = user;
    },
    setUser(user: User) {
      browserUser = user;
      csrfUser = user;
      act(() => client.setQueryData(['auth', 'me'], user));
    },
    setServerSource(source: SourceDetail) {
      current = source;
    },
    holdSource() {
      holdSource = true;
    },
    async finishSource() {
      await waitFor(() => expect(finishRead).toBeDefined());
      await act(async () => finishRead());
      holdSource = false;
    },
    setSource(source: SourceDetail) {
      current = source;
      act(() => client.setQueryData([admin.id, admin.scope_id, 'admin-source', source.id], source));
    },
    async finish(response: Response) {
      await act(async () => finishPost(response));
    },
  };
}

async function start(app: ReturnType<typeof setup>) {
  await userEvent.click(await screen.findByRole('button', { name: 'Check reachability' }));
  await waitFor(() => expect(app.writes()).toHaveLength(1));
}

describe('source reachability control', () => {
  it('records the real observation and requires an explicit second check with a fresh key', async () => {
    const app = setup();
    await start(app);
    expect(screen.getByRole('button', { name: 'Checking reachability…' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Refresh' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Start full scan' })).not.toBeInTheDocument();
    expect(app.writes()[0]!.headers.get('If-Match')).toBe(initial.etag);
    expect(await app.writes()[0]!.clone().text()).toBe('');
    await app.finish(Response.json(checked, { headers: { ETag: checked.etag! } }));
    expect(await screen.findByText(/Check recorded/)).toBeInTheDocument();
    expect(screen.getByText('Healthy')).toBeInTheDocument();
    expect(
      screen.getByText(/does not scan files, verify image storage, or generate previews/),
    ).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Check reachability' }));
    await waitFor(() => expect(app.writes()).toHaveLength(2));
    expect(app.writes()[1]!.headers.get('If-Match')).toBe(checked.etag);
    expect(app.writes()[1]!.headers.get('Idempotency-Key')).not.toBe(
      app.writes()[0]!.headers.get('Idempotency-Key'),
    );
    await app.finish(
      Response.json(
        { ...checked, version: 3, state: 'unavailable', last_error_code: 'SOURCE_UNAVAILABLE' },
        { headers: { ETag: '"source:source-one:3"' } },
      ),
    );
    expect(await screen.findByText('Unavailable', { exact: true })).toBeInTheDocument();
    expect(screen.getByText('SOURCE_UNAVAILABLE')).toBeInTheDocument();
  });

  it.each([null, 'W/"source:source-one:1"', '"source:other:1"'])(
    'does not offer a write without the exact observed ETag: %s',
    async (tag) => {
      const app = setup({ tag });
      expect(await screen.findByText(/A secure check is unavailable/)).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Check reachability' })).not.toBeInTheDocument();
      expect(app.writes()).toHaveLength(0);
    },
  );

  it('does not request source details or offer a check to a regular account', async () => {
    const app = setup({ user: { ...admin, role: 'user' } });
    expect(
      await screen.findByText('Administrator access is required to view sources.'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Check reachability' })).not.toBeInTheDocument();
    expect(app.fetch.mock.calls.map(([request]) => new URL(request.url).pathname)).toEqual([
      '/api/v2/auth/me',
    ]);
  });

  it('does not offer a check without a complete authenticated session', async () => {
    const app = setup({ user: { ...admin, session_id: '' } });
    expect(await screen.findByRole('alert')).toHaveTextContent('The current account changed');
    expect(app.fetch.mock.calls).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'Check reachability' })).not.toBeInTheDocument();
    expect(app.writes()).toHaveLength(0);
  });

  it('refuses a silently replaced session before posting', async () => {
    const app = setup();
    await screen.findByRole('button', { name: 'Check reachability' });
    app.setCSRF({ ...admin, session_id: 'another-session' });
    await userEvent.click(screen.getByRole('button', { name: 'Check reachability' }));
    expect(await screen.findByText(/The account or source changed/)).toBeInTheDocument();
    expect(app.writes()).toHaveLength(0);
  });

  it('requires a fresh source read after a version conflict', async () => {
    const app = setup();
    await start(app);
    app.setServerSource(checked);
    app.holdSource();
    await app.finish(Response.json({ code: 'VERSION_CONFLICT' }, { status: 409 }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('The source changed');
    expect(screen.queryByRole('button', { name: 'Check reachability' })).not.toBeInTheDocument();
    await userEvent.click(within(alert).getByRole('button', { name: 'Refresh' }));
    expect(await screen.findByText('Loading sources…')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Check reachability' })).not.toBeInTheDocument();
    expect(app.writes()).toHaveLength(1);
    await app.finishSource();
    await userEvent.click(await screen.findByRole('button', { name: 'Check reachability' }));
    await waitFor(() => expect(app.writes()).toHaveLength(2));
    expect(app.writes()[1]!.headers.get('If-Match')).toBe(checked.etag);
    await app.finish(
      Response.json({ ...checked, version: 3 }, { headers: { ETag: '"source:source-one:3"' } }),
    );
  });

  it('ignores a late completion after the displayed source changes', async () => {
    const app = setup();
    await start(app);
    app.setSource({ ...initial, version: 3, etag: '"source:source-one:3"' });
    await app.finish(Response.json(checked, { headers: { ETag: checked.etag! } }));
    expect(await screen.findByText(/The account or source changed/)).toBeInTheDocument();
    expect(screen.queryByText(/Check recorded/)).not.toBeInTheDocument();
  });

  it('closes source details instead of reopening them for another administrator', async () => {
    const app = setup();
    await screen.findByRole('button', { name: 'Check reachability' });
    const before = app.fetch.mock.calls.length;
    app.setUser({ ...admin, id: 'other-admin', session_id: 'other-session' });
    expect(await screen.findByRole('alert')).toHaveTextContent('The current account changed');
    expect(screen.queryByText(initial.root_name)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Start full scan' })).not.toBeInTheDocument();
    expect(app.fetch.mock.calls).toHaveLength(before);
    expect(app.writes()).toHaveLength(0);
  });

  it('does not apply an old completion after a session change', async () => {
    const app = setup();
    await start(app);
    app.setUser({ ...admin, session_id: 'another-session' });
    await app.finish(Response.json(checked, { headers: { ETag: checked.etag! } }));
    expect(screen.queryByText(/Check recorded/)).not.toBeInTheDocument();
    expect(app.writes()).toHaveLength(1);
  });

  it('reports a deadline as uncertain and never retries or applies a late result', async () => {
    const app = setup();
    await screen.findByRole('button', { name: 'Check reachability' });
    vi.useFakeTimers();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Check reachability' }));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(app.writes()).toHaveLength(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(app.writes()[0]!.signal.aborted).toBe(true);
    vi.useRealTimers();
    expect(await screen.findByText(/The check could not be confirmed/)).toBeInTheDocument();
    await app.finish(Response.json(checked, { headers: { ETag: checked.etag! } }));
    expect(screen.queryByText(/Check recorded/)).not.toBeInTheDocument();
    expect(app.writes()).toHaveLength(1);
  });

  it('supports keyboard activation and both Chinese locales', async () => {
    const app = setup();
    const button = await screen.findByRole('button', { name: 'Check reachability' });
    button.focus();
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(app.writes()).toHaveLength(1));
    await app.finish(Response.json(checked, { headers: { ETag: checked.etag! } }));
    await screen.findByText(/Check recorded/);
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Language' }), 'zh-TW');
    expect(screen.getByRole('button', { name: '檢查連線' })).toBeInTheDocument();
    await userEvent.selectOptions(screen.getByRole('combobox', { name: '語言' }), 'zh-CN');
    expect(screen.getByRole('button', { name: '检查连接' })).toBeInTheDocument();
  });
});
