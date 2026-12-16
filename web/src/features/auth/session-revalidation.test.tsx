import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen } from '@testing-library/react';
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

afterEach(() => vi.unstubAllGlobals());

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

  it('shows a connection error rather than assuming logout on a failed revalidation', async () => {
    const complete = setup();
    expect(await screen.findByText('Loading your account…')).toBeInTheDocument();
    await complete(Response.json({ code: 'INTERNAL_ERROR' }, { status: 503 }));
    expect(await screen.findByRole('alert')).toHaveTextContent('The server could not be reached');
    expect(screen.queryByRole('heading', { name: /^Sign in$/ })).not.toBeInTheDocument();
  });
});
