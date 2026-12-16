import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../app/App';
import type { components } from '../../lib/api/schema';

type User = components['schemas']['AuthenticatedUser'];

const initialUser: User = {
  id: 'password-owner',
  username: 'owner',
  role: 'user',
  active: true,
  scope_id: 'password-scope-before',
  session_id: 'password-session',
  version: 1,
  download_original: false,
};
const rotatedUser: User = { ...initialUser, scope_id: 'password-scope-after', version: 2 };
const confirmation = 'Password changed. Other sessions have been signed out.';
const oldPassword = 'the original secure password';
const newPassword = 'the replacement secure password';

afterEach(() => vi.unstubAllGlobals());

function setup() {
  let current = initialUser;
  let rejectPassword = false;
  const fetch = vi.fn(async (request: Request) => {
    const path = new URL(request.url).pathname;
    if (path.endsWith('/auth/me')) return Response.json(current);
    if (path.endsWith('/auth/csrf')) {
      return Response.json({
        token: 'a'.repeat(43),
        user_id: current.id,
        scope_id: current.scope_id,
        session_id: current.session_id,
      });
    }
    if (path.endsWith('/auth/password')) {
      if (rejectPassword) return Response.json({ code: 'INVALID_CREDENTIALS' }, { status: 401 });
      current = rotatedUser;
      return Response.json(current);
    }
    if (path.endsWith('/auth/sessions')) {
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
    throw new Error(`Unexpected request: ${request.method} ${path}`);
  });
  vi.stubGlobal('fetch', fetch);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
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
    setCurrent(user: User) {
      current = user;
      act(() => client.setQueryData(['auth', 'me'], user));
    },
    rejectNextPassword() {
      rejectPassword = true;
    },
  };
}

async function submitPassword() {
  await userEvent.type(screen.getByLabelText('Current password', { exact: true }), oldPassword);
  await userEvent.type(screen.getByLabelText('New password', { exact: true }), newPassword);
  await userEvent.type(screen.getByLabelText('Confirm new password', { exact: true }), newPassword);
  await userEvent.click(screen.getByRole('button', { name: /^Change password$/ }));
}

describe('password change confirmation', () => {
  it('retains success after the server rotates scope and clears the password fields', async () => {
    const { client, fetch } = setup();
    await screen.findByRole('heading', { name: 'Account security' });
    await submitPassword();
    expect(await screen.findByText(confirmation)).toBeInTheDocument();
    expect(client.getQueryData(['auth', 'me'])).toEqual(rotatedUser);
    expect(screen.getByLabelText('Current password', { exact: true })).toHaveValue('');
    expect(screen.getByLabelText('New password', { exact: true })).toHaveValue('');
    expect(screen.getByLabelText('Confirm new password', { exact: true })).toHaveValue('');
    expect(fetch.mock.calls.filter(([request]) => request.method === 'POST')).toHaveLength(1);
  });

  it('does not retain a confirmation or password input across a later scope or session change', async () => {
    const { setCurrent } = setup();
    await screen.findByRole('heading', { name: 'Account security' });
    await submitPassword();
    expect(await screen.findByText(confirmation)).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText('Current password', { exact: true }), 'private');
    const otherScope = { ...rotatedUser, scope_id: 'another-scope', version: 3 };
    setCurrent(otherScope);
    await waitFor(() => expect(screen.queryByText(confirmation)).not.toBeInTheDocument());
    expect(screen.getByLabelText('Current password', { exact: true })).toHaveValue('');
    setCurrent(rotatedUser);
    expect(screen.queryByText(confirmation)).not.toBeInTheDocument();
    setCurrent({ ...rotatedUser, session_id: 'another-session' });
    expect(screen.queryByText(confirmation)).not.toBeInTheDocument();
    setCurrent({
      ...rotatedUser,
      id: 'another-account',
      username: 'another',
      scope_id: 'another-account-scope',
      session_id: 'another-account-session',
    });
    expect(screen.queryByText(confirmation)).not.toBeInTheDocument();
    setCurrent(rotatedUser);
    expect(screen.queryByText(confirmation)).not.toBeInTheDocument();
  });

  it('clears the prior confirmation when a later password attempt fails', async () => {
    const { rejectNextPassword } = setup();
    await screen.findByRole('heading', { name: 'Account security' });
    await submitPassword();
    expect(await screen.findByText(confirmation)).toBeInTheDocument();
    rejectNextPassword();
    await submitPassword();
    expect(await screen.findByText('The username or password is incorrect.')).toBeInTheDocument();
    expect(screen.queryByText(confirmation)).not.toBeInTheDocument();
  });
});
