import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../app/App';
import type { components } from '../../lib/api/schema';

const user: components['schemas']['AuthenticatedUser'] = {
  id: 'account',
  username: 'owner',
  role: 'user',
  active: true,
  scope_id: 'scope',
  session_id: 'session',
  version: 1,
  download_original: false,
};

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function setup() {
  let complete!: (response: Response) => void;
  const response = new Promise<Response>((resolve) => {
    complete = resolve;
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (request: Request) => {
      const path = new URL(request.url).pathname;
      if (path.endsWith('/auth/me')) return response;
      if (path.endsWith('/auth/sessions')) {
        return Response.json(
          { items: [], next_cursor: null, has_more: false },
          {
            headers: {
              'X-GalleryGo-Expected-User': user.id,
              'X-GalleryGo-Expected-Scope': user.scope_id,
            },
          },
        );
      }
      throw new Error(`Unexpected request: ${path}`);
    }),
  );
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  client.setQueryData(['auth', 'me'], null);
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/settings/security']}>
        <App />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return async (result: Response) => {
    await act(async () => complete(result));
  };
}

describe('cached anonymous session revalidation', () => {
  it('waits for a fresh session before displaying a signed-in account', async () => {
    const complete = setup();
    expect(await screen.findByText('Loading your account…')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: /^Sign in$/ })).not.toBeInTheDocument();
    await complete(Response.json(user));
    expect(await screen.findByRole('heading', { name: 'Account security' })).toBeInTheDocument();
  });

  it('redirects after a fresh unauthenticated response', async () => {
    const complete = setup();
    expect(await screen.findByText('Loading your account…')).toBeInTheDocument();
    await complete(new Response(null, { status: 401 }));
    expect(await screen.findByRole('heading', { name: /^Sign in$/ })).toBeInTheDocument();
  });

  it('explains a cookie conflict instead of offering another password submission', async () => {
    const complete = setup();
    await complete(
      Response.json(
        { code: 'UNAUTHENTICATED' },
        {
          status: 401,
          headers: { 'X-GalleryGo-Session-Cookie': 'conflict' },
        },
      ),
    );
    expect(await screen.findByRole('alert')).toHaveTextContent('Conflicting sign-in cookies');
    expect(screen.queryByLabelText('Password', { exact: true })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Check current session' })).toHaveAttribute(
      'href',
      '/settings/security',
    );
    for (const [locale, warning] of [
      ['zh-TW', '登入 Cookie 衝突'],
      ['zh-CN', '登录 Cookie 冲突'],
    ] as const) {
      await userEvent.selectOptions(screen.getByRole('combobox'), locale);
      expect(screen.getByRole('alert')).toHaveTextContent(warning);
    }
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('shows a connection error rather than assuming logout on a failed revalidation', async () => {
    const complete = setup();
    expect(await screen.findByText('Loading your account…')).toBeInTheDocument();
    await complete(Response.json({ code: 'INTERNAL_ERROR' }, { status: 503 }));
    expect(await screen.findByRole('alert')).toHaveTextContent('The server could not be reached');
    expect(screen.queryByRole('heading', { name: /^Sign in$/ })).not.toBeInTheDocument();
  });

  it('offers a retry after a stalled session check without applying its late result', async () => {
    let reads = 0;
    let firstRequest!: Request;
    let completeFirst!: (response: Response) => void;
    vi.stubGlobal(
      'fetch',
      vi.fn((request: Request) => {
        const path = new URL(request.url).pathname;
        if (path.endsWith('/auth/me')) {
          reads++;
          if (reads === 1) {
            firstRequest = request;
            return new Promise<Response>((resolve) => {
              completeFirst = resolve;
            });
          }
          return Promise.resolve(Response.json(user));
        }
        if (path.endsWith('/auth/sessions')) {
          return Promise.resolve(
            Response.json(
              { items: [], next_cursor: null, has_more: false },
              {
                headers: {
                  'X-GalleryGo-Expected-User': user.id,
                  'X-GalleryGo-Expected-Scope': user.scope_id,
                },
              },
            ),
          );
        }
        throw new Error(`Unexpected request: ${path}`);
      }),
    );
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    client.setQueryData(['auth', 'me'], null);
    vi.useFakeTimers();
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={['/settings/security']}>
          <App />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(screen.getByText('Loading your account…')).toBeInTheDocument();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(15_000);
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(firstRequest.signal.aborted).toBe(true);
    vi.useRealTimers();
    expect(await screen.findByRole('alert')).toHaveTextContent('The server could not be reached');
    expect(screen.queryByRole('heading', { name: /^Sign in$/ })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Check again' }));
    expect(await screen.findByRole('heading', { name: 'Account security' })).toBeInTheDocument();
    await act(async () => completeFirst(new Response(null, { status: 401 })));
    expect(client.getQueryData(['auth', 'me'])).toEqual(user);
    expect(screen.getByRole('heading', { name: 'Account security' })).toBeInTheDocument();
    expect(reads).toBe(2);
  });
});
