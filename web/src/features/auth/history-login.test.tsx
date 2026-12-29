import { webcrypto } from 'node:crypto';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../app/App';
import { checkHistoryLogin, LoginHistory } from './history-login';

const actor = {
  id: 'first-user',
  session_id: 'first-login',
  scope_id: 'first-scope',
  username: 'fixture-owner',
  role: 'admin',
  active: true,
};
const router = { idx: 4, key: 'sample', usr: { from: '/albums' } };
const current = () => true;

beforeEach(() => {
  vi.stubGlobal('crypto', webcrypto);
  history.replaceState(router, '');
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  history.replaceState(null, '');
});

function openPage(login = actor) {
  const reads: string[] = [];
  vi.stubGlobal('fetch', async (request: Request) => {
    const path = new URL(request.url).pathname;
    reads.push(path);
    if (path.endsWith('/auth/me')) return Response.json(login);
    return Response.json({ code: 'NOT_FOUND' }, { status: 404 });
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter initialEntries={['/admin/jobs']}>
        <LoginHistory value={history}>
          <App />
        </LoginHistory>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return reads;
}

describe('private browser history entries', () => {
  it('keeps router state and uses a different opaque marker for each entry', async () => {
    expect(await checkHistoryLogin(history, actor, current)).toBe(true);
    const first = history.state.gallerygoLogin;
    expect(first).toMatch(/^[a-f0-9-]{36}:[a-f0-9]{64}$/);
    expect(history.state).toEqual({ ...router, gallerygoLogin: first });
    expect(await checkHistoryLogin(history, actor, current)).toBe(true);
    expect(history.state.gallerygoLogin).toBe(first);
    history.replaceState(router, '');
    expect(await checkHistoryLogin(history, actor, current)).toBe(true);
    expect(history.state.gallerygoLogin).not.toBe(first);
  });

  it('does not overwrite a newer entry or complete a cancelled check', async () => {
    const pending = checkHistoryLogin(history, actor, current);
    history.replaceState({ idx: 5 }, '');
    expect(await pending).toBe(false);
    expect(await checkHistoryLogin(history, actor, () => false)).toBe(false);
    expect(history.state).toEqual({ idx: 5 });
  });

  it.each(['id', 'session_id'])('blocks a changed %s before job reads', async (field) => {
    await checkHistoryLogin(history, actor, current);
    const before = history.state;
    const reads = openPage({ ...actor, [field]: 'replacement' });
    expect(await screen.findByRole('alert')).toHaveTextContent('The current account changed');
    expect(reads).toEqual(['/api/v2/auth/me']);
    expect(history.state).toEqual(before);
  });

  it.each(['invalid marker', 'blocked write', 'unavailable digest'])(
    'fails closed on %s',
    async (failure) => {
      if (failure === 'invalid marker')
        history.replaceState({ ...router, gallerygoLogin: null }, '');
      if (failure === 'blocked write')
        vi.spyOn(history, 'replaceState').mockImplementation(() => {
          throw new Error('blocked');
        });
      if (failure === 'unavailable digest') vi.stubGlobal('crypto', {});
      const reads = openPage();
      expect(await screen.findByRole('alert')).toHaveTextContent('The current account changed');
      expect(screen.getByRole('link', { name: 'Check current session' })).toHaveAttribute(
        'href',
        '/settings/security',
      );
      expect(reads).toEqual(['/api/v2/auth/me']);
    },
  );
});
