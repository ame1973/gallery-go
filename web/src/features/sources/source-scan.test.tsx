import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../app/App';
import type { components } from '../../lib/api/schema';

type User = components['schemas']['AuthenticatedUser'];
type Source = components['schemas']['Source'];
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
const source: Source = {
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
};
const job = { id: 'scan-job', kind: 'scan', resource_key: 'source:source-one' };
const responseHeaders = {
  'X-GalleryGo-Expected-User': admin.id,
  'X-GalleryGo-Expected-Scope': admin.scope_id,
};

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function setup(initialSource = source, initialUser = admin) {
  let browserUser = initialUser;
  let csrfUser = initialUser;
  let currentSource = initialSource;
  let holdSource = false;
  let finishSource!: (response: Response) => void;
  let finishPost!: (response: Response) => void;
  const fetch = vi.fn((request: Request) => {
    const path = new URL(request.url).pathname;
    if (path.endsWith('/auth/me')) return Promise.resolve(Response.json(browserUser));
    if (path === '/api/v2/admin/sources/source-one') {
      return holdSource
        ? new Promise<Response>((resolve) => {
            finishSource = resolve;
          })
        : Promise.resolve(
            Response.json(currentSource, {
              headers: {
                'X-GalleryGo-Expected-User': request.headers.get('X-GalleryGo-Expected-User')!,
                'X-GalleryGo-Expected-Scope': request.headers.get('X-GalleryGo-Expected-Scope')!,
              },
            }),
          );
    }
    if (path.endsWith('/auth/csrf')) {
      return Promise.resolve(
        Response.json({
          token: 'a'.repeat(43),
          user_id: csrfUser.id,
          scope_id: csrfUser.scope_id,
          session_id: csrfUser.session_id,
        }),
      );
    }
    if (path === '/api/v2/admin/scans') {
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
    client,
    fetch,
    setBrowser(user: User) {
      browserUser = user;
      csrfUser = user;
      act(() => client.setQueryData(['auth', 'me'], user));
    },
    setCSRF(user: User) {
      csrfUser = user;
    },
    setSource(value: Source) {
      currentSource = value;
      act(() => client.setQueryData([admin.id, admin.scope_id, 'admin-source', source.id], value));
    },
    holdSource() {
      holdSource = true;
    },
    async finishSource() {
      await act(async () =>
        finishSource(Response.json(currentSource, { headers: responseHeaders })),
      );
    },
    async finishPost(response: Response) {
      await act(async () => finishPost(response));
    },
  };
}

async function start(fetch: ReturnType<typeof setup>['fetch']) {
  await userEvent.click(await screen.findByRole('button', { name: 'Start full scan' }));
  await waitFor(() =>
    expect(fetch.mock.calls.some(([request]) => request.url.endsWith('/admin/scans'))).toBe(true),
  );
}

describe('source scan controls', () => {
  it('submits only the chosen mode and keeps the accepted job when changing the next mode', async () => {
    const app = setup();
    const mode = await screen.findByRole('combobox', { name: 'Scan mode' });
    expect(mode).toHaveValue('full');
    await userEvent.selectOptions(mode, 'incremental');
    expect(screen.getByText(/still walks this source/)).toBeInTheDocument();
    const submit = screen.getByRole('button', { name: 'Start incremental scan' });
    const posts = () =>
      app.fetch.mock.calls.map(([request]) => request).filter((r) => r.method === 'POST');
    expect(posts()).toHaveLength(0);
    submit.focus();
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(mode).toBeDisabled();
    expect(await posts()[0]!.clone().json()).toEqual({ mode: 'incremental', source_id: source.id });
    await app.finishPost(Response.json(job, { status: 202 }));
    await screen.findByRole('button', { name: 'Request another incremental scan' });
    await userEvent.selectOptions(mode, 'full');
    expect(screen.getByRole('link', { name: 'View scan job' })).toHaveAttribute(
      'href',
      '/admin/jobs/scan-job/details',
    );
    await userEvent.click(screen.getByRole('button', { name: 'Start full scan' }));
    await waitFor(() => expect(posts()).toHaveLength(2));
    expect(await posts()[1]!.clone().json()).toEqual({ mode: 'full', source_id: source.id });
    expect(posts()[1]!.headers.get('Idempotency-Key')).not.toBe(
      posts()[0]!.headers.get('Idempotency-Key'),
    );
    await app.finishPost(Response.json({ ...job, id: 'second' }, { status: 202 }));
    await screen.findByRole('button', { name: 'Request another full scan' });
  });

  it('does not submit an incremental scan under a replacement session', async () => {
    const app = setup();
    await userEvent.selectOptions(
      await screen.findByRole('combobox', { name: 'Scan mode' }),
      'incremental',
    );
    app.setCSRF({ ...admin, session_id: 'new-session' });
    await userEvent.click(screen.getByRole('button', { name: 'Start incremental scan' }));
    await screen.findByText(/The account or source changed/);
    expect(app.fetch.mock.calls.filter(([request]) => request.method === 'POST')).toHaveLength(0);
  });

  it('queues a single source scan and links to its real job', async () => {
    const app = setup();
    await start(app.fetch);
    expect(screen.getByRole('button', { name: 'Requesting scan…' })).toBeDisabled();
    const writes = app.fetch.mock.calls
      .map(([request]) => request)
      .filter((r) => r.method === 'POST');
    expect(writes).toHaveLength(1);
    expect(writes[0]!.headers.get('Idempotency-Key')).toBeTruthy();
    expect(writes[0]!.headers.get('X-CSRF-Token')).toBe('a'.repeat(43));
    expect(await writes[0]!.clone().json()).toEqual({ mode: 'full', source_id: source.id });
    await app.finishPost(Response.json(job, { status: 202 }));
    expect(await screen.findByText(/Scan request accepted/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'View scan job' })).toHaveAttribute(
      'href',
      '/admin/jobs/scan-job/details',
    );
    expect(screen.queryByRole('button', { name: 'Start full scan' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Request another full scan' })).toBeInTheDocument();
    expect(screen.getByText(/previous scan may still be running/)).toBeInTheDocument();
  });

  it('requests a second scan only on explicit action with a fresh key and CSRF token', async () => {
    const app = setup();
    await start(app.fetch);
    await app.finishPost(Response.json(job, { status: 202 }));
    const repeat = await screen.findByRole('button', { name: 'Request another full scan' });
    repeat.focus();
    expect(repeat).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    await waitFor(() =>
      expect(app.fetch.mock.calls.filter(([request]) => request.method === 'POST')).toHaveLength(2),
    );
    expect(screen.getByRole('button', { name: 'Requesting scan…' })).toBeDisabled();
    const writes = app.fetch.mock.calls
      .map(([request]) => request)
      .filter((r) => r.method === 'POST');
    expect(writes[0]!.headers.get('Idempotency-Key')).not.toBe(
      writes[1]!.headers.get('Idempotency-Key'),
    );
    expect(writes[1]!.headers.get('X-CSRF-Token')).toBe('a'.repeat(43));
    expect(await writes[1]!.clone().json()).toEqual({ mode: 'full', source_id: source.id });
    expect(
      app.fetch.mock.calls.filter(([request]) => request.url.endsWith('/auth/csrf')),
    ).toHaveLength(2);
    await app.finishPost(Response.json({ ...job, id: 'second-scan' }, { status: 202 }));
    expect(await screen.findByRole('link', { name: 'View scan job' })).toHaveAttribute(
      'href',
      '/admin/jobs/second-scan/details',
    );
    expect(app.fetch.mock.calls.filter(([request]) => request.method === 'POST')).toHaveLength(2);
  });

  it.each([
    { ...source, active: false, config_version: 2 },
    { ...source, configured: false, config_version: 2 },
  ])(
    'keeps the old job link but does not offer another scan when the source changes',
    async (value) => {
      const app = setup();
      await start(app.fetch);
      await app.finishPost(Response.json(job, { status: 202 }));
      await screen.findByRole('button', { name: 'Request another full scan' });
      app.setSource(value);
      expect(
        await screen.findByText('Activate and configure this source before starting a scan.'),
      ).toBeInTheDocument();
      expect(
        screen.queryByRole('button', { name: 'Request another full scan' }),
      ).not.toBeInTheDocument();
      expect(screen.getByRole('link', { name: 'View scan job' })).toHaveAttribute(
        'href',
        '/admin/jobs/scan-job/details',
      );
      expect(app.fetch.mock.calls.filter(([request]) => request.method === 'POST')).toHaveLength(1);
    },
  );

  it('refuses a second scan if the administrator session was silently replaced', async () => {
    const app = setup();
    await start(app.fetch);
    await app.finishPost(Response.json(job, { status: 202 }));
    app.setCSRF({ ...admin, session_id: 'new-session' });
    await userEvent.click(await screen.findByRole('button', { name: 'Request another full scan' }));
    expect(await screen.findByText(/The account or source changed/)).toBeInTheDocument();
    expect(app.fetch.mock.calls.filter(([request]) => request.method === 'POST')).toHaveLength(1);
  });

  it('does not replay an uncertain second scan or show its late acceptance', async () => {
    const app = setup();
    await start(app.fetch);
    await app.finishPost(Response.json(job, { status: 202 }));
    const repeat = await screen.findByRole('button', { name: 'Request another full scan' });
    vi.useFakeTimers();
    await act(async () => {
      fireEvent.click(repeat);
      await vi.advanceTimersByTimeAsync(0);
    });
    const writes = app.fetch.mock.calls
      .map(([request]) => request)
      .filter((r) => r.method === 'POST');
    expect(writes).toHaveLength(2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(writes[1]!.signal.aborted).toBe(true);
    vi.useRealTimers();
    expect(await screen.findByText(/The scan request could not be confirmed/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'View jobs' })).toBeInTheDocument();
    await app.finishPost(Response.json({ ...job, id: 'late-scan' }, { status: 202 }));
    expect(screen.queryByRole('link', { name: 'View scan job' })).not.toBeInTheDocument();
    expect(app.fetch.mock.calls.filter(([request]) => request.method === 'POST')).toHaveLength(2);
  });

  it('supports keyboard activation of the scan action', async () => {
    const app = setup();
    const button = await screen.findByRole('button', { name: 'Start full scan' });
    button.focus();
    expect(button).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    await waitFor(() =>
      expect(app.fetch.mock.calls.some(([request]) => request.url.endsWith('/admin/scans'))).toBe(
        true,
      ),
    );
    await app.finishPost(Response.json(job, { status: 202 }));
    expect(await screen.findByRole('link', { name: 'View scan job' })).toBeInTheDocument();
  });

  it('offers the scan action in both Chinese locales', async () => {
    setup();
    await screen.findByRole('button', { name: 'Start full scan' });
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Language' }), 'zh-TW');
    expect(screen.getByRole('button', { name: '開始完整掃描' })).toBeInTheDocument();
    await userEvent.selectOptions(screen.getByRole('combobox', { name: '語言' }), 'zh-CN');
    expect(screen.getByRole('button', { name: '开始完整扫描' })).toBeInTheDocument();
    await userEvent.selectOptions(
      screen.getByRole('combobox', { name: '扫描模式' }),
      'incremental',
    );
    expect(screen.getByRole('button', { name: '开始增量扫描' })).toBeInTheDocument();
    await userEvent.selectOptions(screen.getByRole('combobox', { name: '语言' }), 'zh-TW');
    expect(screen.getByRole('button', { name: '開始增量掃描' })).toBeInTheDocument();
  });

  it('offers the repeat scan action in both Chinese locales', async () => {
    const app = setup();
    await start(app.fetch);
    await app.finishPost(Response.json(job, { status: 202 }));
    await screen.findByRole('button', { name: 'Request another full scan' });
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Language' }), 'zh-TW');
    expect(screen.getByRole('button', { name: '要求再次完整掃描' })).toBeInTheDocument();
    await userEvent.selectOptions(screen.getByRole('combobox', { name: '語言' }), 'zh-CN');
    expect(screen.getByRole('button', { name: '请求再次完整扫描' })).toBeInTheDocument();
  });

  it.each([
    { ...source, active: false },
    { ...source, configured: false },
  ])('does not offer a scan for an inactive or unconfigured source', async (value) => {
    const app = setup(value);
    expect(
      await screen.findByText('Activate and configure this source before starting a scan.'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Start full scan' })).not.toBeInTheDocument();
    expect(app.fetch.mock.calls.every(([request]) => request.method === 'GET')).toBe(true);
  });

  it('requires a complete authenticated session before offering a scan', async () => {
    const app = setup(source, { ...admin, session_id: '' });
    expect(await screen.findByRole('alert')).toHaveTextContent('The current account changed');
    expect(app.fetch.mock.calls).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'Start full scan' })).not.toBeInTheDocument();
    expect(app.fetch.mock.calls.filter(([request]) => request.method === 'POST')).toHaveLength(0);
  });

  it('does not request source details or offer a scan to a non-admin', async () => {
    const app = setup(source, { ...admin, role: 'user' });
    expect(
      await screen.findByText('Administrator access is required to view sources.'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Start full scan' })).not.toBeInTheDocument();
    expect(app.fetch.mock.calls.map(([request]) => new URL(request.url).pathname)).toEqual([
      '/api/v2/auth/me',
    ]);
  });

  it('refuses to post if the browser has changed sessions of the same account', async () => {
    const app = setup();
    await screen.findByRole('button', { name: 'Start full scan' });
    app.setCSRF({ ...admin, session_id: 'new-session' });
    await userEvent.click(screen.getByRole('button', { name: 'Start full scan' }));
    expect(await screen.findByText(/The account or source changed/)).toBeInTheDocument();
    expect(app.fetch.mock.calls.filter(([request]) => request.method === 'POST')).toHaveLength(0);
  });

  it.each([
    { ...admin, id: 'another-admin' },
    { ...admin, scope_id: 'new-scope' },
    { ...admin, session_id: 'new-session' },
  ])('does not apply an old acceptance after the known identity changes', async (next) => {
    const app = setup();
    await start(app.fetch);
    app.setBrowser(next);
    await app.finishPost(Response.json(job, { status: 202 }));
    expect(screen.queryByRole('link', { name: 'View scan job' })).not.toBeInTheDocument();
    expect(app.fetch.mock.calls.filter(([request]) => request.method === 'POST')).toHaveLength(1);
  });

  it('asks to check jobs if the source is deactivated before a response arrives', async () => {
    const app = setup();
    await start(app.fetch);
    app.setSource({ ...source, active: false, config_version: 2 });
    await app.finishPost(Response.json(job, { status: 202 }));
    expect(await screen.findByText(/The account or source changed/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'View jobs' })).toHaveAttribute('href', '/admin/jobs');
    expect(screen.queryByRole('link', { name: 'View scan job' })).not.toBeInTheDocument();
  });

  it('retains an accepted job across a source refresh', async () => {
    const app = setup();
    await start(app.fetch);
    app.holdSource();
    await userEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await screen.findByText('Loading sources…')).toBeInTheDocument();
    await app.finishPost(Response.json(job, { status: 202 }));
    await app.finishSource();
    expect(await screen.findByRole('link', { name: 'View scan job' })).toHaveAttribute(
      'href',
      '/admin/jobs/scan-job/details',
    );
  });

  it('reports an unanswered scan as uncertain without retrying a late response', async () => {
    const app = setup();
    await screen.findByRole('button', { name: 'Start full scan' });
    vi.useFakeTimers();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Start full scan' }));
      await vi.advanceTimersByTimeAsync(0);
    });
    const writes = app.fetch.mock.calls
      .map(([request]) => request)
      .filter((r) => r.method === 'POST');
    expect(writes).toHaveLength(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(writes[0]!.signal.aborted).toBe(true);
    vi.useRealTimers();
    expect(await screen.findByText(/The scan request could not be confirmed/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'View jobs' })).toHaveAttribute('href', '/admin/jobs');
    await app.finishPost(Response.json(job, { status: 202 }));
    expect(screen.queryByRole('link', { name: 'View scan job' })).not.toBeInTheDocument();
    expect(app.fetch.mock.calls.filter(([request]) => request.method === 'POST')).toHaveLength(1);
  });
});
