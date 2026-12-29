import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../app/App';
import { tabVisibility } from '../../test/tab-visibility';
import type { AuthenticatedUser } from '../auth/api';

const admin: AuthenticatedUser = {
  id: 'admin',
  username: 'owner',
  role: 'admin',
  active: true,
  scope_id: 'scope',
  session_id: 'session',
  version: 1,
  download_original: false,
};
const created = {
  id: 'reader',
  username: 'reader',
  role: 'user',
  active: true,
  scope_id: 'reader-scope',
  version: 1,
  download_original: false,
};
const password = ' sample password long enough ';

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  localStorage.clear();
});

function setup(options: { user?: AuthenticatedUser; path?: string; anonymous?: boolean } = {}) {
  let user = options.user ?? admin;
  let csrfUser = user;
  let finishPost!: (response: Response) => void;
  const fetch = vi.fn((request: Request) => {
    const url = new URL(request.url);
    if (url.pathname.endsWith('/auth/me'))
      return Promise.resolve(
        options.anonymous ? new Response(null, { status: 401 }) : Response.json(user),
      );
    if (url.pathname.endsWith('/auth/csrf'))
      return Promise.resolve(
        Response.json({
          token: 'a'.repeat(43),
          user_id: csrfUser.id,
          scope_id: csrfUser.scope_id,
          session_id: csrfUser.session_id,
        }),
      );
    if (url.pathname === '/api/v2/admin/users' && request.method === 'POST')
      return new Promise<Response>((resolve) => {
        finishPost = resolve;
      });
    if (url.pathname === '/api/v2/admin/users')
      return Promise.resolve(
        Response.json(
          { items: [], has_more: false, next_cursor: null },
          {
            headers: {
              'X-GalleryGo-Expected-User': user.id,
              'X-GalleryGo-Expected-Scope': user.scope_id,
            },
          },
        ),
      );
    throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
  });
  vi.stubGlobal('fetch', fetch);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  const rendered = render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[options.path ?? '/admin/users/new']}>
        <App />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return {
    client,
    fetch,
    ...rendered,
    setCSRF(value: AuthenticatedUser) {
      csrfUser = value;
    },
    setUser(value: AuthenticatedUser) {
      user = value;
      csrfUser = value;
      act(() => client.setQueryData(['auth', 'me'], value));
    },
    async finish(response: Response) {
      await act(async () => finishPost(response));
    },
  };
}

async function fillForm() {
  await userEvent.type(await screen.findByLabelText('Username'), ' Reader ');
  await userEvent.type(screen.getByLabelText('Account password', { exact: true }), password);
  await userEvent.type(screen.getByLabelText('Confirm account password'), password);
}
async function submit(fetch: ReturnType<typeof setup>['fetch']) {
  await fillForm();
  await userEvent.click(screen.getByRole('button', { name: 'Create account' }));
  await waitFor(() =>
    expect(fetch.mock.calls.filter(([request]) => request.method === 'POST')).toHaveLength(1),
  );
}

describe('create regular account page', () => {
  it('keeps a background admin draft hidden until the same login is confirmed', async () => {
    const app = setup();
    const visibility = tabVisibility();
    const input = await screen.findByLabelText('Username');
    await userEvent.type(input, 'draft');
    visibility('hidden');
    expect(input).not.toBeVisible();
    let finish!: (response: Response) => void;
    app.fetch.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          finish = resolve;
        }),
    );
    visibility('visible');
    expect(input).not.toBeVisible();
    await act(async () => finish(Response.json(admin)));
    await waitFor(() => expect(input).toBeVisible());
    expect(input).toHaveValue('draft');
    expect(app.fetch.mock.calls.every(([req]) => req.method === 'GET')).toBe(true);
  });

  it('links from the bounded accounts directory', async () => {
    setup({ path: '/admin/users' });
    expect(await screen.findByRole('link', { name: 'Create account' })).toHaveAttribute(
      'href',
      '/admin/users/new',
    );
  });

  it('clears password fields when sending and shows a validated result', async () => {
    const app = setup();
    expect(await screen.findByText(/New accounts have no library access/)).toBeInTheDocument();
    await submit(app.fetch);
    expect(screen.getByLabelText('Account password', { exact: true })).toHaveValue('');
    expect(screen.getByLabelText('Confirm account password')).toHaveValue('');
    const request = app.fetch.mock.calls
      .map(([value]) => value)
      .find((value) => value.method === 'POST')!;
    expect(await request.clone().json()).toEqual({
      username: 'reader',
      password,
      role: 'user',
      active: true,
      download_original: false,
    });
    expect(request.headers.get('Idempotency-Key')).toBeTruthy();
    expect(JSON.stringify(app.client.getMutationCache().getAll())).not.toContain(password);
    expect(JSON.stringify(localStorage)).not.toContain(password);
    await app.finish(Response.json(created, { status: 201 }));
    expect(await screen.findByText(/Created account reader/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'View account details' })).toHaveAttribute(
      'href',
      '/admin/users/reader/details',
    );
  });

  it('validates username, password length and confirmation before any write', async () => {
    const app = setup();
    await screen.findByLabelText('Username');
    await userEvent.click(screen.getByRole('button', { name: 'Create account' }));
    expect(screen.getByText(/Use 3–64 ASCII/)).toBeInTheDocument();
    expect(screen.getAllByText(/Use at least 15 characters/)).toHaveLength(2);
    await userEvent.type(screen.getByLabelText('Username'), 'reader');
    await userEvent.type(screen.getByLabelText('Account password', { exact: true }), password);
    await userEvent.type(screen.getByLabelText('Confirm account password'), 'different password');
    await userEvent.click(screen.getByRole('button', { name: 'Create account' }));
    expect(screen.getByText('The passwords do not match.')).toBeInTheDocument();
    expect(app.fetch.mock.calls.filter(([request]) => request.method === 'POST')).toHaveLength(0);
  });

  it('denies non-administrators without fetching a CSRF token', async () => {
    const app = setup({ user: { ...admin, role: 'user' } });
    expect(
      await screen.findByText('Administrator access is required to view accounts.'),
    ).toBeInTheDocument();
    expect(screen.queryByLabelText('Account password')).not.toBeInTheDocument();
    expect(app.fetch.mock.calls.map(([request]) => new URL(request.url).pathname)).toEqual([
      '/api/v2/auth/me',
    ]);
  });

  it('requires a session before showing the creation form', async () => {
    const app = setup({ anonymous: true });
    expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeInTheDocument();
    expect(screen.queryByLabelText('Account password')).not.toBeInTheDocument();
    expect(app.fetch.mock.calls.map(([request]) => new URL(request.url).pathname)).toEqual([
      '/api/v2/auth/me',
    ]);
  });

  it('does not write after a silent change of session', async () => {
    const app = setup();
    await fillForm();
    app.setCSRF({ ...admin, session_id: 'different' });
    await userEvent.click(screen.getByRole('button', { name: 'Create account' }));
    expect(await screen.findByText(/The session or account changed/)).toBeInTheDocument();
    expect(app.fetch.mock.calls.filter(([request]) => request.method === 'POST')).toHaveLength(0);
  });

  it.each([
    [409, 'USERNAME_TAKEN', /already in use/],
    [422, 'VALIDATION_FAILED', /details were rejected/],
  ])(
    'reports known %i rejections without retaining the password or retrying',
    async (status, code, message) => {
      const app = setup();
      await submit(app.fetch);
      await app.finish(Response.json({ code, detail: '/private/secret' }, { status }));
      expect(await screen.findByText(message)).toBeInTheDocument();
      expect(screen.getByLabelText('Account password', { exact: true })).toHaveValue('');
      expect(document.body.textContent).not.toContain('/private/secret');
      expect(app.fetch.mock.calls.filter(([request]) => request.method === 'POST')).toHaveLength(1);
    },
  );

  it('uses a new key after a confirmed duplicate and requires the password again', async () => {
    const app = setup();
    await submit(app.fetch);
    const first = app.fetch.mock.calls
      .map(([request]) => request)
      .find((request) => request.method === 'POST')!;
    await app.finish(Response.json({ code: 'USERNAME_TAKEN' }, { status: 409 }));
    expect(await screen.findByText(/already in use/)).toBeInTheDocument();
    await userEvent.clear(screen.getByLabelText('Username'));
    await userEvent.type(screen.getByLabelText('Username'), 'reader2');
    await userEvent.type(screen.getByLabelText('Account password', { exact: true }), password);
    await userEvent.type(screen.getByLabelText('Confirm account password'), password);
    await userEvent.click(screen.getByRole('button', { name: 'Create account' }));
    await waitFor(() =>
      expect(app.fetch.mock.calls.filter(([request]) => request.method === 'POST')).toHaveLength(2),
    );
    const second = app.fetch.mock.calls.filter(([request]) => request.method === 'POST')[1]![0];
    expect(second.headers.get('Idempotency-Key')).not.toBe(first.headers.get('Idempotency-Key'));
    await app.finish(Response.json({ ...created, username: 'reader2' }, { status: 201 }));
    expect(await screen.findByText(/Created account reader2/)).toBeInTheDocument();
  });

  it('aborts when leaving and does not handle a late completion', async () => {
    const app = setup();
    await submit(app.fetch);
    const write = app.fetch.mock.calls
      .map(([request]) => request)
      .find((request) => request.method === 'POST')!;
    app.unmount();
    expect(write.signal.aborted).toBe(true);
    await app.finish(Response.json(created, { status: 201 }));
    expect(app.fetch.mock.calls.filter(([request]) => request.method === 'POST')).toHaveLength(1);
  });

  it('ignores a late result after the known session changes', async () => {
    const app = setup();
    await submit(app.fetch);
    app.setUser({ ...admin, session_id: 'new-session' });
    await app.finish(Response.json(created, { status: 201 }));
    expect(screen.queryByText(/Created account reader/)).not.toBeInTheDocument();
    expect(app.fetch.mock.calls.filter(([request]) => request.method === 'POST')).toHaveLength(1);
  });

  it('reports an aborted timeout as uncertain and ignores a late success without retrying', async () => {
    const app = setup();
    await fillForm();
    vi.useFakeTimers();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Create account' }));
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
    expect(await screen.findByText(/Account creation could not be confirmed/)).toBeInTheDocument();
    await app.finish(Response.json(created, { status: 201 }));
    expect(screen.queryByText(/Created account reader/)).not.toBeInTheDocument();
    expect(app.fetch.mock.calls.filter(([request]) => request.method === 'POST')).toHaveLength(1);
  });

  it('supports keyboard submission and both Chinese locales', async () => {
    const app = setup();
    await fillForm();
    screen.getByRole('button', { name: 'Create account' }).focus();
    await userEvent.keyboard('{Enter}');
    await waitFor(() =>
      expect(app.fetch.mock.calls.filter(([request]) => request.method === 'POST')).toHaveLength(1),
    );
    await app.finish(Response.json(created, { status: 201 }));
    await screen.findByText(/Created account reader/);
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Language' }), 'zh-TW');
    expect(screen.getByRole('link', { name: '檢視帳號詳情' })).toBeInTheDocument();
    await userEvent.selectOptions(screen.getByRole('combobox', { name: '語言' }), 'zh-CN');
    expect(screen.getByRole('link', { name: '查看账号详情' })).toBeInTheDocument();
  });
});
