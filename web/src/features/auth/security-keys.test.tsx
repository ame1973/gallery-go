import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, expect, it, vi } from 'vitest';
import { App } from '../../app/App';
import type { components } from '../../lib/api/schema';

const user: components['schemas']['AuthenticatedUser'] = {
  id: 'account-a',
  username: 'owner',
  role: 'admin',
  active: true,
  scope_id: 'scope-a',
  session_id: 'session-a',
  version: 1,
  download_original: false,
};

afterEach(() => vi.unstubAllGlobals());

it('uses distinct security-panel keys for the same authenticated session', async () => {
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.stubGlobal(
    'fetch',
    vi.fn(async (request: Request) =>
      new URL(request.url).pathname.endsWith('/auth/me')
        ? Response.json(user)
        : Response.json(
            { items: [], next_cursor: null, has_more: false },
            {
              headers: {
                'X-GalleryGo-Expected-User': user.id,
                'X-GalleryGo-Expected-Scope': user.scope_id,
              },
            },
          ),
    ),
  );
  try {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={['/settings/security']}>
          <App />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(await screen.findByRole('heading', { name: 'Account security' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Change password' })).toBeInTheDocument();
    expect(errors.mock.calls.flat().join(' ')).not.toContain('same key');
  } finally {
    errors.mockRestore();
  }
});
