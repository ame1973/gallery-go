import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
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

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function setup(
  options: {
    user?: User;
    missingEcho?: boolean;
    pages?: boolean;
    route?: string;
    rejectCursor?: boolean;
  } = {},
) {
  let user = options.user ?? admin;
  let csrfUser = user;
  let libraries: (typeof library)[] = [];
  let finishPost!: (response: Response) => void;
  const fetch = vi.fn((request: Request) => {
    const url = new URL(request.url);
    if (url.pathname.endsWith('/auth/me')) return Promise.resolve(Response.json(user));
    if (url.pathname.endsWith('/auth/csrf'))
      return Promise.resolve(
        Response.json({
          token: 'a'.repeat(43),
          user_id: csrfUser.id,
          scope_id: csrfUser.scope_id,
          session_id: csrfUser.session_id,
        }),
      );
    if (url.pathname === '/api/v2/admin/libraries' && request.method === 'POST')
      return new Promise<Response>((resolve) => {
        finishPost = resolve;
      });
    if (url.pathname === '/api/v2/admin/libraries') {
      if (options.rejectCursor && url.searchParams.has('cursor')) {
        return Promise.resolve(Response.json({ code: 'INVALID_CURSOR' }, { status: 400 }));
      }
      const headers = options.missingEcho
        ? {}
        : {
            'X-GalleryGo-Expected-User': request.headers.get('X-GalleryGo-Expected-User')!,
            'X-GalleryGo-Expected-Scope': request.headers.get('X-GalleryGo-Expected-Scope')!,
          };
      const hasMore = options.pages && !url.searchParams.has('cursor');
      return Promise.resolve(
        Response.json(
          {
            items: hasMore ? [library] : libraries,
            has_more: Boolean(hasMore),
            next_cursor: hasMore ? 'next' : null,
          },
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
      <MemoryRouter initialEntries={[options.route ?? '/admin/libraries']}>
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
    async finish(response: Response, saved = false) {
      if (saved) libraries = [library];
      await act(async () => finishPost(response));
    },
  };
}

async function submit(fetch: ReturnType<typeof setup>['fetch']) {
  await userEvent.type(await screen.findByLabelText('Library name'), 'Family');
  await userEvent.click(screen.getByRole('button', { name: 'Create library' }));
  await waitFor(() =>
    expect(fetch.mock.calls.some(([request]) => request.method === 'POST')).toBe(true),
  );
}

describe('administrator library page', () => {
  it('creates a private library and refreshes its bounded list', async () => {
    const app = setup();
    expect(await screen.findByText('No libraries are available on this page.')).toBeInTheDocument();
    expect(screen.getByText(/New libraries have no regular-user grants/)).toBeInTheDocument();
    await submit(app.fetch);
    const writes = app.fetch.mock.calls
      .map(([request]) => request)
      .filter((request) => request.method === 'POST');
    expect(writes).toHaveLength(1);
    expect(writes[0]!.headers.get('Idempotency-Key')).toBeTruthy();
    expect(await writes[0]!.clone().json()).toEqual({ name: 'Family', active: true });
    await app.finish(Response.json(library, { status: 201 }), true);
    expect(await screen.findByText('Created library Family.')).toBeInTheDocument();
    expect(screen.getAllByText('library-one').length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: 'Create another library' })).toBeInTheDocument();
  });

  it('blocks empty and oversized names before any write', async () => {
    const app = setup();
    const input = await screen.findByLabelText('Library name');
    await userEvent.click(screen.getByRole('button', { name: 'Create library' }));
    expect(await screen.findByText(/Use 1–100 characters/)).toBeInTheDocument();
    await userEvent.type(input, 'x'.repeat(101));
    await userEvent.click(screen.getByRole('button', { name: 'Create library' }));
    expect(await screen.findByText(/Use 1–100 characters/)).toBeInTheDocument();
    expect(app.fetch.mock.calls.filter(([request]) => request.method === 'POST')).toHaveLength(0);
  });

  it('reports a server validation rejection without automatically retrying', async () => {
    const app = setup();
    await submit(app.fetch);
    await app.finish(Response.json({ code: 'VALIDATION_FAILED' }, { status: 422 }));
    expect(await screen.findByText(/Use 1–100 characters/)).toBeInTheDocument();
    expect(screen.getByLabelText('Library name')).toHaveValue('Family');
    expect(app.fetch.mock.calls.filter(([request]) => request.method === 'POST')).toHaveLength(1);
  });

  it('requires administrator access before loading or writing libraries', async () => {
    const app = setup({ user: { ...admin, role: 'user' } });
    expect(
      await screen.findByText('Administrator access is required to view libraries.'),
    ).toBeInTheDocument();
    expect(screen.queryByLabelText('Library name')).not.toBeInTheDocument();
    expect(app.fetch.mock.calls.map(([request]) => new URL(request.url).pathname)).toEqual([
      '/api/v2/auth/me',
    ]);
  });

  it('does not show library data or the form without an identity echo', async () => {
    const app = setup({ missingEcho: true, pages: true });
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The current account changed or could not be verified',
    );
    expect(screen.queryByText('Family')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Library name')).not.toBeInTheDocument();
    expect(app.fetch.mock.calls.filter(([request]) => request.method === 'POST')).toHaveLength(0);
  });

  it('paginates the list without changing the source list cursor', async () => {
    setup({ pages: true });
    expect(await screen.findByText('Family')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('link', { name: 'Next page' }));
    expect(await screen.findByText('No libraries are available on this page.')).toBeInTheDocument();
  });

  it.each([
    { route: '/admin/libraries?cursor=a&cursor=b' },
    { route: '/admin/libraries?cursor=stale', rejectCursor: true },
  ])('offers the first page for an invalid or expired cursor', async (options) => {
    setup(options);
    expect(await screen.findByText('This page link is invalid or expired.')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'First page' })).toHaveAttribute(
      'href',
      '/admin/libraries',
    );
    expect(screen.queryByLabelText('Library name')).not.toBeInTheDocument();
  });

  it('does not submit after a silent change to another session', async () => {
    const app = setup();
    await screen.findByLabelText('Library name');
    app.setCSRF({ ...admin, session_id: 'other-session' });
    await userEvent.type(screen.getByLabelText('Library name'), 'Family');
    await userEvent.click(screen.getByRole('button', { name: 'Create library' }));
    expect(await screen.findByText(/The account changed/)).toBeInTheDocument();
    expect(app.fetch.mock.calls.filter(([request]) => request.method === 'POST')).toHaveLength(0);
  });

  it('ignores a late accepted result after the known account changes', async () => {
    const app = setup();
    await submit(app.fetch);
    app.setUser({ ...admin, session_id: 'new-session' });
    await app.finish(Response.json(library, { status: 201 }));
    expect(screen.queryByText('Created library Family.')).not.toBeInTheDocument();
    expect(app.fetch.mock.calls.filter(([request]) => request.method === 'POST')).toHaveLength(1);
  });

  it('reports a timed-out request as uncertain and does not retry it', async () => {
    const app = setup();
    await userEvent.type(await screen.findByLabelText('Library name'), 'Family');
    vi.useFakeTimers();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Create library' }));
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
    expect(await screen.findByText(/The request could not be confirmed/)).toBeInTheDocument();
    await app.finish(Response.json(library, { status: 201 }));
    expect(screen.queryByText('Created library Family.')).not.toBeInTheDocument();
    expect(app.fetch.mock.calls.filter(([request]) => request.method === 'POST')).toHaveLength(1);
  });

  it('supports keyboard submission and both Chinese locales', async () => {
    const app = setup();
    const name = await screen.findByLabelText('Library name');
    await userEvent.type(name, 'Family');
    const button = screen.getByRole('button', { name: 'Create library' });
    button.focus();
    expect(button).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    await waitFor(() =>
      expect(app.fetch.mock.calls.some(([request]) => request.method === 'POST')).toBe(true),
    );
    await app.finish(Response.json(library, { status: 201 }), true);
    await screen.findByText('Created library Family.');
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Language' }), 'zh-TW');
    expect(screen.getByRole('button', { name: '建立另一個圖庫' })).toBeInTheDocument();
    await userEvent.selectOptions(screen.getByRole('combobox', { name: '語言' }), 'zh-CN');
    expect(screen.getByRole('button', { name: '创建另一个图库' })).toBeInTheDocument();
  });
});
