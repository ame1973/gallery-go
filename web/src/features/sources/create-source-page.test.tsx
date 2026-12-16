import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../app/App';
import type { components } from '../../lib/api/schema';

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
const library = {
  id: 'library-one',
  name: 'Family',
  active: true,
  version: 1,
  created_at: '2026-11-26T00:00:00Z',
};
const source = {
  id: 'source-one',
  library_id: library.id,
  root_name: 'declared',
  mapping: { album_depth: 1, person_depth: 0 },
  active: true,
  configured: true,
  state: 'unknown',
  minimum_files: 1,
  poll_interval_seconds: 60,
  full_scan_interval_seconds: 86_400,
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

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function setup(
  options: {
    user?: User;
    missingEcho?: boolean;
    emptyRoots?: boolean;
    emptyLibraries?: boolean;
    inactiveLibrary?: boolean;
    pages?: boolean;
  } = {},
) {
  let user = options.user ?? admin;
  let csrfUser = user;
  let holdCSRF = false;
  let finishCSRF!: (response: Response) => void;
  let finishPost!: (response: Response) => void;
  const fetch = vi.fn((request: Request) => {
    const url = new URL(request.url);
    if (url.pathname.endsWith('/auth/me')) return Promise.resolve(Response.json(user));
    if (url.pathname.endsWith('/auth/csrf')) {
      if (holdCSRF)
        return new Promise<Response>((resolve) => {
          finishCSRF = resolve;
        });
      return Promise.resolve(
        Response.json({
          token: 'a'.repeat(43),
          user_id: csrfUser.id,
          scope_id: csrfUser.scope_id,
          session_id: csrfUser.session_id,
        }),
      );
    }
    if (url.pathname === '/api/v2/admin/sources' && request.method === 'POST')
      return new Promise<Response>((resolve) => {
        finishPost = resolve;
      });
    if (
      url.pathname === '/api/v2/admin/source-roots' ||
      url.pathname === '/api/v2/admin/libraries'
    ) {
      const headers = options.missingEcho
        ? {}
        : {
            'X-GalleryGo-Expected-User': request.headers.get('X-GalleryGo-Expected-User')!,
            'X-GalleryGo-Expected-Scope': request.headers.get('X-GalleryGo-Expected-Scope')!,
          };
      const more = options.pages && !url.searchParams.has('cursor');
      const isRoot = url.pathname.endsWith('/source-roots');
      const items = isRoot
        ? options.emptyRoots
          ? []
          : [{ root_name: more ? 'first' : 'declared', root_path: '/private/root' }]
        : options.emptyLibraries
          ? []
          : [
              {
                ...library,
                active: !options.inactiveLibrary,
                id: more ? 'first-library' : library.id,
              },
            ];
      return Promise.resolve(
        Response.json(
          { items, has_more: Boolean(more), next_cursor: more ? 'next' : null },
          { headers },
        ),
      );
    }
    throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
  });
  vi.stubGlobal('fetch', fetch);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/admin/sources/new']}>
        <App />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return {
    client,
    fetch,
    setCSRF(value: User) {
      csrfUser = value;
    },
    setUser(value: User) {
      user = value;
      csrfUser = value;
      act(() => client.setQueryData(['auth', 'me'], value));
    },
    holdCSRF() {
      holdCSRF = true;
    },
    async finishCSRF() {
      await act(async () =>
        finishCSRF(
          Response.json({
            token: 'a'.repeat(43),
            user_id: admin.id,
            scope_id: admin.scope_id,
            session_id: admin.session_id,
          }),
        ),
      );
    },
    changeLibrary() {
      act(() =>
        client.setQueryData([admin.id, admin.scope_id, 'source-create-libraries', null], {
          items: [{ ...library, active: false, version: 2 }],
          has_more: false,
          next_cursor: null,
        }),
      );
    },
    async finish(response: Response) {
      await act(async () => finishPost(response));
    },
  };
}

async function select() {
  await userEvent.selectOptions(await screen.findByLabelText('Declared source'), 'declared');
  await userEvent.selectOptions(screen.getByLabelText('Active library'), library.id);
}
async function submit(fetch: ReturnType<typeof setup>['fetch']) {
  await select();
  await userEvent.click(screen.getByRole('button', { name: 'Register source' }));
  await waitFor(() =>
    expect(fetch.mock.calls.some(([request]) => request.method === 'POST')).toBe(true),
  );
}

describe('source registration page', () => {
  it('registers selected declared roots and links to the real source detail', async () => {
    const app = setup();
    await submit(app.fetch);
    const writes = app.fetch.mock.calls
      .map(([request]) => request)
      .filter((request) => request.method === 'POST');
    expect(writes).toHaveLength(1);
    expect(writes[0]!.headers.get('Idempotency-Key')).toBeTruthy();
    expect(writes[0]!.headers.get('X-CSRF-Token')).toBe('a'.repeat(43));
    expect(await writes[0]!.clone().json()).toEqual({
      library_id: library.id,
      root_name: 'declared',
      active: true,
      minimum_files: 1,
      poll_interval_seconds: 60,
      full_scan_interval_seconds: 86_400,
    });
    expect(screen.queryByText('/private/root')).not.toBeInTheDocument();
    await app.finish(Response.json(source, { status: 201 }));
    expect(await screen.findByText(/Source registered/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'View source details' })).toHaveAttribute(
      'href',
      '/admin/sources/source-one/details',
    );
  });

  it('requires selections and a positive minimum before any write', async () => {
    const app = setup();
    await screen.findByLabelText('Declared source');
    await userEvent.click(screen.getByRole('button', { name: 'Register source' }));
    expect(await screen.findByText(/Choose a source and an active library/)).toBeInTheDocument();
    expect(screen.getByLabelText('Declared source')).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByLabelText('Active library')).toHaveAttribute('aria-invalid', 'true');
    await select();
    await userEvent.clear(screen.getByLabelText('Minimum files for a full scan'));
    await userEvent.type(screen.getByLabelText('Minimum files for a full scan'), '0');
    await userEvent.click(screen.getByRole('button', { name: 'Register source' }));
    expect(
      await screen.findByText('Enter a whole number from 1 to 1,000,000,000.'),
    ).toBeInTheDocument();
    expect(screen.getByLabelText('Minimum files for a full scan')).toHaveAttribute(
      'aria-invalid',
      'true',
    );
    expect(app.fetch.mock.calls.filter(([request]) => request.method === 'POST')).toHaveLength(0);
  });

  it('denies non-admins without requesting choices', async () => {
    const app = setup({ user: { ...admin, role: 'user' } });
    expect(
      await screen.findByText('Administrator access is required to view sources.'),
    ).toBeInTheDocument();
    expect(app.fetch.mock.calls.map(([request]) => new URL(request.url).pathname)).toEqual([
      '/api/v2/auth/me',
    ]);
  });

  it('does not show choices without verified read identity', async () => {
    const app = setup({ missingEcho: true });
    expect(await screen.findByText(/Could not load the current choices/)).toBeInTheDocument();
    expect(screen.queryByLabelText('Declared source')).not.toBeInTheDocument();
    expect(app.fetch.mock.calls.filter(([request]) => request.method === 'POST')).toHaveLength(0);
  });

  it('explains when declared roots or active libraries are missing', async () => {
    setup({ emptyRoots: true, emptyLibraries: true });
    expect(await screen.findByText(/No declared sources on this page/)).toBeInTheDocument();
    const message = screen.getByText(/No active libraries on this page/);
    expect(message).toBeInTheDocument();
    expect(within(message).getByRole('link', { name: 'Libraries' })).toHaveAttribute(
      'href',
      '/admin/libraries',
    );
  });

  it('does not offer an inactive library as a source destination', async () => {
    const app = setup({ inactiveLibrary: true });
    expect(await screen.findByText(/No active libraries on this page/)).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: 'Family (library-one)' })).not.toBeInTheDocument();
    expect(app.fetch.mock.calls.filter(([request]) => request.method === 'POST')).toHaveLength(0);
  });

  it('paginates both selection lists without accumulating prior pages', async () => {
    setup({ pages: true });
    const roots = await screen.findByRole('navigation', { name: 'Declared source pages' });
    await userEvent.click(within(roots).getByRole('button', { name: 'Next page' }));
    await waitFor(() =>
      expect(screen.getByRole('option', { name: 'declared' })).toBeInTheDocument(),
    );
    expect(screen.queryByRole('option', { name: 'first' })).not.toBeInTheDocument();
    const libraries = screen.getByRole('navigation', { name: 'Library choice pages' });
    await userEvent.click(within(libraries).getByRole('button', { name: 'Next page' }));
    await waitFor(() =>
      expect(screen.getByRole('option', { name: 'Family (library-one)' })).toBeInTheDocument(),
    );
    expect(
      screen.queryByRole('option', { name: 'Family (first-library)' }),
    ).not.toBeInTheDocument();
  });

  it('does not post using a different browser session', async () => {
    const app = setup();
    await select();
    app.setCSRF({ ...admin, session_id: 'new-session' });
    await userEvent.click(screen.getByRole('button', { name: 'Register source' }));
    expect(await screen.findByText(/The account or selection changed/)).toBeInTheDocument();
    expect(app.fetch.mock.calls.filter(([request]) => request.method === 'POST')).toHaveLength(0);
  });

  it('does not post if the selected library changes during CSRF retrieval', async () => {
    const app = setup();
    await select();
    app.holdCSRF();
    await userEvent.click(screen.getByRole('button', { name: 'Register source' }));
    await waitFor(() =>
      expect(app.fetch.mock.calls.some(([request]) => request.url.endsWith('/auth/csrf'))).toBe(
        true,
      ),
    );
    app.changeLibrary();
    await app.finishCSRF();
    expect(await screen.findByText(/The account or selection changed/)).toBeInTheDocument();
    expect(app.fetch.mock.calls.filter(([request]) => request.method === 'POST')).toHaveLength(0);
  });

  it('ignores old registration responses after the session changes', async () => {
    const app = setup();
    await submit(app.fetch);
    app.setUser({ ...admin, session_id: 'new-session' });
    await app.finish(Response.json(source, { status: 201 }));
    expect(screen.queryByRole('link', { name: 'View source details' })).not.toBeInTheDocument();
    expect(app.fetch.mock.calls.filter(([request]) => request.method === 'POST')).toHaveLength(1);
  });

  it('shows a duplicate root without retrying', async () => {
    const app = setup();
    await submit(app.fetch);
    await app.finish(
      Response.json({ code: 'SOURCE_ROOT_IN_USE', detail: '/private/root' }, { status: 409 }),
    );
    expect(
      await screen.findByText(/This declared source is already registered/),
    ).toBeInTheDocument();
    expect(screen.queryByText('/private/root')).not.toBeInTheDocument();
    expect(app.fetch.mock.calls.filter(([request]) => request.method === 'POST')).toHaveLength(1);
  });

  it('reports a timeout as uncertain and ignores late acceptance', async () => {
    const app = setup();
    await select();
    vi.useFakeTimers();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Register source' }));
      await vi.advanceTimersByTimeAsync(0);
    });
    const writes = app.fetch.mock.calls
      .map(([request]) => request)
      .filter((request) => request.method === 'POST');
    expect(writes).toHaveLength(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(writes[0]!.signal.aborted).toBe(true);
    vi.useRealTimers();
    expect(await screen.findByText(/Registration could not be confirmed/)).toBeInTheDocument();
    await app.finish(Response.json(source, { status: 201 }));
    expect(screen.queryByRole('link', { name: 'View source details' })).not.toBeInTheDocument();
    expect(app.fetch.mock.calls.filter(([request]) => request.method === 'POST')).toHaveLength(1);
  });

  it('supports keyboard submission and both Chinese locales', async () => {
    const app = setup();
    await select();
    const button = screen.getByRole('button', { name: 'Register source' });
    button.focus();
    expect(button).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    await waitFor(() =>
      expect(app.fetch.mock.calls.some(([request]) => request.method === 'POST')).toBe(true),
    );
    await app.finish(Response.json(source, { status: 201 }));
    await screen.findByRole('link', { name: 'View source details' });
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Language' }), 'zh-TW');
    expect(screen.getByRole('link', { name: '查看來源詳情' })).toBeInTheDocument();
    await userEvent.selectOptions(screen.getByRole('combobox', { name: '語言' }), 'zh-CN');
    expect(screen.getByRole('link', { name: '查看来源详情' })).toBeInTheDocument();
  });
});
