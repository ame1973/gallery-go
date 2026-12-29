import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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
const reader = {
  ...admin,
  id: 'reader',
  username: 'reader',
  role: 'user',
  scope_id: 'reader-scope',
  session_id: 'reader-session',
  version: 3,
};
const group = { id: 'group', name: 'Readers', version: 1, created_at: '2026-12-01T00:00:00Z' };
const library = {
  id: 'library',
  name: 'Family',
  active: true,
  version: 4,
  created_at: '2026-12-01T00:00:00Z',
};
const echo = { 'X-GalleryGo-Expected-User': 'admin', 'X-GalleryGo-Expected-Scope': 'scope' };
const page = (items: unknown[]) => ({ items, next_cursor: null, has_more: false });
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  localStorage.clear();
});

function setup(
  options: {
    user?: AuthenticatedUser;
    csrfSession?: string;
    missingEcho?: boolean;
    staleVersion?: boolean;
    pages?: boolean;
    memberGroups?: string[];
    libraryGroups?: string[];
  } = {},
) {
  const user = options.user ?? admin;
  let finish!: (response: Response) => void;
  const fetch = vi.fn((request: Request) => {
    const url = new URL(request.url);
    const path = url.pathname;
    if (path.endsWith('/auth/me')) return Promise.resolve(Response.json(user));
    if (path.endsWith('/auth/csrf'))
      return Promise.resolve(
        Response.json({
          user_id: user.id,
          scope_id: user.scope_id,
          session_id: options.csrfSession ?? user.session_id,
          token: 'a'.repeat(43),
        }),
      );
    if (request.method === 'PUT' || request.method === 'POST')
      return new Promise<Response>((resolve) => {
        finish = resolve;
      });
    const headers = options.missingEcho ? {} : echo;
    if (path === '/api/v2/admin/groups')
      return Promise.resolve(
        Response.json(
          options.pages && !url.searchParams.has('cursor')
            ? { items: [group], next_cursor: 'next', has_more: true }
            : options.pages
              ? page([{ ...group, id: 'next-group', name: 'Other group' }])
              : page([group]),
          { headers },
        ),
      );
    if (path === '/api/v2/admin/users')
      return Promise.resolve(Response.json(page([reader]), { headers }));
    if (path === '/api/v2/admin/libraries')
      return Promise.resolve(Response.json(page([library]), { headers }));
    if (path === '/api/v2/admin/users/reader/groups')
      return Promise.resolve(
        Response.json(
          {
            user_id: 'reader',
            version: options.staleVersion ? 2 : 3,
            scope_id: 'reader-scope',
            group_ids: options.memberGroups ?? ['old'],
          },
          { headers: { ...headers, ETag: `"user:reader:${options.staleVersion ? 2 : 3}"` } },
        ),
      );
    if (path === '/api/v2/admin/libraries/library/access')
      return Promise.resolve(
        Response.json(
          { library_id: 'library', version: 4, group_ids: options.libraryGroups ?? ['old'] },
          { headers: { ...headers, ETag: '"library:library:4"' } },
        ),
      );
    throw new Error(`Unexpected ${path}`);
  });
  vi.stubGlobal('fetch', fetch);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  const rendered = render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/admin/access']}>
        <App />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return {
    client,
    fetch,
    ...rendered,
    async finish(response: Response) {
      await act(async () => finish(response));
    },
  };
}
async function selectMembership() {
  await userEvent.selectOptions(await screen.findByLabelText('Permission group'), 'group');
  await userEvent.selectOptions(screen.getByLabelText('Active regular account'), 'reader');
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Add account to group' })).toBeEnabled(),
  );
}

async function selectRemoval() {
  await userEvent.selectOptions(await screen.findByLabelText('Permission group'), 'group');
  await userEvent.selectOptions(screen.getByLabelText('Active regular account'), 'reader');
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Remove account from group' })).toBeEnabled(),
  );
}

async function selectLibraryRemoval() {
  await userEvent.selectOptions(await screen.findByLabelText('Permission group'), 'group');
  await userEvent.selectOptions(screen.getByLabelText('Active library'), 'library');
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Remove group library access' })).toBeEnabled(),
  );
}

describe('access setup page', () => {
  it('requires an active administrator', async () => {
    const app = setup({ user: { ...admin, role: 'user' } });
    expect(
      await screen.findByText('Administrator access is required to view groups.'),
    ).toBeInTheDocument();
    expect(app.fetch.mock.calls.map(([request]) => new URL(request.url).pathname)).toEqual([
      '/api/v2/auth/me',
    ]);
  });
  it('hides data after a missing account/scope echo', async () => {
    const app = setup({ missingEcho: true });
    expect(await screen.findByText(/Access settings could not be loaded/)).toBeInTheDocument();
    expect(screen.queryByLabelText('Permission group')).not.toBeInTheDocument();
    expect(app.fetch.mock.calls.filter(([request]) => request.method !== 'GET')).toHaveLength(0);
  });
  it('creates a group without automatically adding grants', async () => {
    const app = setup();
    await userEvent.type(await screen.findByLabelText('New group name'), ' New group ');
    await userEvent.click(screen.getByRole('button', { name: 'Create group' }));
    await waitFor(() =>
      expect(app.fetch.mock.calls.filter(([request]) => request.method === 'POST')).toHaveLength(1),
    );
    const write = app.fetch.mock.calls.find(([request]) => request.method === 'POST')![0];
    expect(await write.clone().json()).toEqual({ name: 'New group' });
    expect(write.headers.get('Idempotency-Key')).toBeTruthy();
    await app.finish(Response.json({ ...group, name: 'New group' }, { status: 201 }));
    expect(await screen.findByText(/Change confirmed/)).toBeInTheDocument();
    expect(app.fetch.mock.calls.filter(([request]) => request.method === 'PUT')).toHaveLength(0);
  });
  it('adds a membership without removing previously displayed groups', async () => {
    const app = setup();
    await selectMembership();
    await userEvent.click(screen.getByRole('button', { name: 'Add account to group' }));
    await waitFor(() =>
      expect(app.fetch.mock.calls.filter(([request]) => request.method === 'PUT')).toHaveLength(1),
    );
    const write = app.fetch.mock.calls.find(([request]) => request.method === 'PUT')![0];
    expect(write.headers.get('If-Match')).toBe('"user:reader:3"');
    expect(await write.clone().json()).toEqual({ group_ids: ['group', 'old'] });
    await app.finish(
      Response.json(
        {
          user_id: 'reader',
          version: 4,
          scope_id: 'reader-new-scope',
          group_ids: ['group', 'old'],
        },
        { headers: { ETag: '"user:reader:4"' } },
      ),
    );
    expect(await screen.findByText(/Change confirmed/)).toBeInTheDocument();
  });
  it('adds a library grant without removing previously displayed groups', async () => {
    const app = setup();
    await userEvent.selectOptions(await screen.findByLabelText('Permission group'), 'group');
    await userEvent.selectOptions(screen.getByLabelText('Active library'), 'library');
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Grant group library access' })).toBeEnabled(),
    );
    await userEvent.click(screen.getByRole('button', { name: 'Grant group library access' }));
    await waitFor(() =>
      expect(app.fetch.mock.calls.filter(([request]) => request.method === 'PUT')).toHaveLength(1),
    );
    const write = app.fetch.mock.calls.find(([request]) => request.method === 'PUT')![0];
    expect(write.headers.get('If-Match')).toBe('"library:library:4"');
    expect(await write.clone().json()).toEqual({ group_ids: ['group', 'old'] });
    await app.finish(
      Response.json(
        { library_id: 'library', version: 5, group_ids: ['group', 'old'] },
        { headers: { ETag: '"library:library:5"' } },
      ),
    );
    expect(await screen.findByText(/Change confirmed/)).toBeInTheDocument();
  });
  it('pages groups independently and clears the prior selection', async () => {
    setup({ pages: true });
    const select = await screen.findByLabelText('Permission group');
    await userEvent.selectOptions(select, 'group');
    const section = screen.getByRole('region', { name: '2. Select a group' });
    await userEvent.click(within(section).getByRole('button', { name: 'Next page' }));
    await waitFor(() =>
      expect(screen.getByRole('option', { name: /Other group/ })).toBeInTheDocument(),
    );
    expect(screen.getByLabelText('Permission group')).toHaveValue('');
    expect(
      within(screen.getByRole('region', { name: '2. Select a group' })).getByRole('button', {
        name: 'First page',
      }),
    ).toBeEnabled();
  });
  it('ignores a late response after the known session changes', async () => {
    const app = setup();
    await selectMembership();
    await userEvent.click(screen.getByRole('button', { name: 'Add account to group' }));
    await waitFor(() =>
      expect(app.fetch.mock.calls.filter(([request]) => request.method === 'PUT')).toHaveLength(1),
    );
    act(() => app.client.setQueryData(['auth', 'me'], { ...admin, session_id: 'new-session' }));
    await app.finish(
      Response.json(
        {
          user_id: 'reader',
          version: 4,
          scope_id: 'reader-new-scope',
          group_ids: ['group', 'old'],
        },
        { headers: { ETag: '"user:reader:4"' } },
      ),
    );
    expect(screen.queryByText(/Change confirmed/)).not.toBeInTheDocument();
    expect(app.fetch.mock.calls.filter(([request]) => request.method === 'PUT')).toHaveLength(1);
  });

  it.each([
    ['Remove account from group', selectRemoval],
    ['Remove group library access', selectLibraryRemoval],
  ] as const)('dismisses the background admin dialog for %s', async (name, select) => {
    const app = setup({ libraryGroups: ['group'], memberGroups: ['group'] });
    const visibility = tabVisibility();
    await select();
    await userEvent.click(screen.getByRole('button', { name }));
    await screen.findByRole('alertdialog');
    visibility('hidden');
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    visibility('visible');
    expect(await screen.findByRole('button', { name })).toBeEnabled();
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(app.fetch.mock.calls.filter(([request]) => request.method === 'PUT')).toHaveLength(0);
  });

  it('confirms the exact library grant and restores focus on cancel', async () => {
    const app = setup({ libraryGroups: ['group', 'old'] });
    await selectLibraryRemoval();
    const trigger = screen.getByRole('button', { name: 'Remove group library access' });
    await userEvent.click(trigger);
    const dialog = await screen.findByRole('alertdialog', { name: 'Remove this library grant?' });
    expect(within(dialog).getByText(/Readers.*group.*Family.*library/)).toBeInTheDocument();
    expect(within(dialog).getByText(/empty grant list denies regular users/)).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(trigger).toHaveFocus();
    expect(app.fetch.mock.calls.filter(([request]) => request.method === 'PUT')).toHaveLength(0);
  });
  it.each([
    [['group', 'old'], ['old']],
    [['group'], []],
  ])(
    'removes only the selected grant and preserves the remaining policy',
    async (before, after) => {
      const app = setup({ libraryGroups: before });
      await selectLibraryRemoval();
      await userEvent.click(screen.getByRole('button', { name: 'Remove group library access' }));
      await userEvent.click(
        within(await screen.findByRole('alertdialog')).getByRole('button', {
          name: 'Remove library grant',
        }),
      );
      await waitFor(() =>
        expect(app.fetch.mock.calls.filter(([request]) => request.method === 'PUT')).toHaveLength(
          1,
        ),
      );
      const request = app.fetch.mock.calls.find(([entry]) => entry.method === 'PUT')![0];
      expect(new URL(request.url).pathname).toBe('/api/v2/admin/libraries/library/access');
      expect(request.headers.get('If-Match')).toBe('"library:library:4"');
      expect(await request.clone().json()).toEqual({ group_ids: after });
      await app.finish(
        Response.json(
          { library_id: 'library', version: 5, group_ids: after },
          { headers: { ETag: '"library:library:5"' } },
        ),
      );
      expect(await screen.findByText(/Change confirmed/)).toBeInTheDocument();
    },
  );
  it('refuses a library policy changed while confirmation was open', async () => {
    const app = setup({ libraryGroups: ['group', 'old'] });
    await selectLibraryRemoval();
    await userEvent.click(screen.getByRole('button', { name: 'Remove group library access' }));
    const dialog = await screen.findByRole('alertdialog');
    act(() =>
      app.client.setQueryData(['admin', 'scope', 'access-library-policy', 'library'], {
        id: 'library',
        version: 5,
        etag: '"library:library:5"',
        groups: ['group', 'old', 'new'],
      }),
    );
    await userEvent.click(within(dialog).getByRole('button', { name: 'Remove library grant' }));
    expect(await screen.findByText(/session or context changed/)).toBeInTheDocument();
    expect(app.fetch.mock.calls.filter(([request]) => request.method === 'PUT')).toHaveLength(0);
  });
  it('refuses a changed library identity while confirmation was open', async () => {
    const app = setup({ libraryGroups: ['group', 'old'] });
    await selectLibraryRemoval();
    await userEvent.click(screen.getByRole('button', { name: 'Remove group library access' }));
    const dialog = await screen.findByRole('alertdialog');
    act(() =>
      app.client.setQueryData(
        ['admin', 'scope', 'access-libraries', null],
        page([{ ...library, name: 'Renamed', version: 5 }]),
      ),
    );
    await userEvent.click(within(dialog).getByRole('button', { name: 'Remove library grant' }));
    expect(await screen.findByText(/session or context changed/)).toBeInTheDocument();
    expect(app.fetch.mock.calls.filter(([request]) => request.method === 'PUT')).toHaveLength(0);
  });
  it('does not remove a library grant with a replaced administrator session', async () => {
    const app = setup({ libraryGroups: ['group'], csrfSession: 'different' });
    await selectLibraryRemoval();
    await userEvent.click(screen.getByRole('button', { name: 'Remove group library access' }));
    await userEvent.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', {
        name: 'Remove library grant',
      }),
    );
    expect(await screen.findByText(/session or context changed/)).toBeInTheDocument();
    expect(app.fetch.mock.calls.filter(([request]) => request.method === 'PUT')).toHaveLength(0);
  });
  it('reports stale library-grant conflicts without replay', async () => {
    const app = setup({ libraryGroups: ['group'] });
    await selectLibraryRemoval();
    await userEvent.click(screen.getByRole('button', { name: 'Remove group library access' }));
    await userEvent.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', {
        name: 'Remove library grant',
      }),
    );
    await waitFor(() =>
      expect(app.fetch.mock.calls.filter(([request]) => request.method === 'PUT')).toHaveLength(1),
    );
    await app.finish(Response.json({ code: 'VERSION_CONFLICT' }, { status: 409 }));
    expect(
      await screen.findByText(/changed before the request could be applied/),
    ).toBeInTheDocument();
    expect(app.fetch.mock.calls.filter(([request]) => request.method === 'PUT')).toHaveLength(1);
  });
  it('treats a late library-grant removal as uncertain', async () => {
    const app = setup({ libraryGroups: ['group'] });
    await selectLibraryRemoval();
    await userEvent.click(screen.getByRole('button', { name: 'Remove group library access' }));
    const dialog = await screen.findByRole('alertdialog');
    vi.useFakeTimers();
    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: 'Remove library grant' }));
      await vi.advanceTimersByTimeAsync(0);
    });
    const request = app.fetch.mock.calls.find(([entry]) => entry.method === 'PUT')![0];
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(request.signal.aborted).toBe(true);
    vi.useRealTimers();
    expect(await screen.findByText(/result could not be confirmed/)).toBeInTheDocument();
    await app.finish(
      Response.json(
        { library_id: 'library', version: 5, group_ids: [] },
        { headers: { ETag: '"library:library:5"' } },
      ),
    );
    expect(screen.queryByText(/Change confirmed/)).not.toBeInTheDocument();
    expect(app.fetch.mock.calls.filter(([entry]) => entry.method === 'PUT')).toHaveLength(1);
  });
  it('offers library-grant confirmation in both Chinese locales', async () => {
    setup({ libraryGroups: ['group'] });
    await selectLibraryRemoval();
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Language' }), 'zh-TW');
    await userEvent.click(screen.getByRole('button', { name: '移除群組圖庫存取權' }));
    let dialog = await screen.findByRole('alertdialog', { name: '移除此圖庫授權？' });
    expect(within(dialog).getByRole('button', { name: '移除圖庫授權' })).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: '取消' }));
    await userEvent.selectOptions(screen.getByRole('combobox', { name: '語言' }), 'zh-CN');
    await userEvent.click(screen.getByRole('button', { name: '移除群组图库访问权' }));
    dialog = await screen.findByRole('alertdialog', { name: '移除此图库授权？' });
    expect(within(dialog).getByRole('button', { name: '移除图库授权' })).toBeInTheDocument();
  });
  it('requires confirmation and returns focus after cancellation', async () => {
    const app = setup({ memberGroups: ['group', 'old'] });
    await selectRemoval();
    const trigger = screen.getByRole('button', { name: 'Remove account from group' });
    await userEvent.click(trigger);
    const dialog = await screen.findByRole('alertdialog', { name: 'Remove this membership?' });
    expect(within(dialog).getByText(/reader.*reader.*Readers.*group/)).toBeInTheDocument();
    expect(
      within(dialog).getByText(/Other memberships and stored data are not removed/),
    ).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(trigger).toHaveFocus();
    expect(app.fetch.mock.calls.filter(([request]) => request.method === 'PUT')).toHaveLength(0);
  });
  it('offers both Chinese confirmation dialogs', async () => {
    setup({ memberGroups: ['group', 'old'] });
    await selectRemoval();
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Language' }), 'zh-TW');
    await userEvent.click(screen.getByRole('button', { name: '將帳號移出群組' }));
    let dialog = await screen.findByRole('alertdialog', { name: '移除此群組成員資格？' });
    expect(within(dialog).getByRole('button', { name: '移除成員資格' })).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: '取消' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    await userEvent.selectOptions(screen.getByRole('combobox', { name: '語言' }), 'zh-CN');
    await userEvent.click(screen.getByRole('button', { name: '将账号移出群组' }));
    dialog = await screen.findByRole('alertdialog', { name: '移除此群组成员资格？' });
    expect(within(dialog).getByRole('button', { name: '移除成员资格' })).toBeInTheDocument();
  });
  it('removes only the confirmed group and keeps the remaining membership', async () => {
    const app = setup({ memberGroups: ['group', 'old'] });
    await selectRemoval();
    await userEvent.click(screen.getByRole('button', { name: 'Remove account from group' }));
    const dialog = await screen.findByRole('alertdialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Remove membership' }));
    await waitFor(() =>
      expect(app.fetch.mock.calls.filter(([request]) => request.method === 'PUT')).toHaveLength(1),
    );
    const request = app.fetch.mock.calls.find(([entry]) => entry.method === 'PUT')![0];
    expect(request.headers.get('If-Match')).toBe('"user:reader:3"');
    expect(await request.clone().json()).toEqual({ group_ids: ['old'] });
    await app.finish(
      Response.json(
        { user_id: 'reader', version: 4, scope_id: 'reader-new', group_ids: ['old'] },
        { headers: { ETag: '"user:reader:4"' } },
      ),
    );
    expect(await screen.findByText(/Change confirmed/)).toBeInTheDocument();
  });
  it('does not remove a membership changed while the confirmation was open', async () => {
    const app = setup({ memberGroups: ['group', 'old'] });
    await selectRemoval();
    await userEvent.click(screen.getByRole('button', { name: 'Remove account from group' }));
    const dialog = await screen.findByRole('alertdialog');
    act(() =>
      app.client.setQueryData(['admin', 'scope', 'access-membership', 'reader'], {
        id: 'reader',
        version: 4,
        etag: '"user:reader:4"',
        groups: ['group', 'old', 'other'],
      }),
    );
    await userEvent.click(within(dialog).getByRole('button', { name: 'Remove membership' }));
    expect(await screen.findByText(/session or context changed/)).toBeInTheDocument();
    expect(app.fetch.mock.calls.filter(([request]) => request.method === 'PUT')).toHaveLength(0);
  });
  it('reports a stale membership removal without automatic replay', async () => {
    const app = setup({ memberGroups: ['group', 'old'] });
    await selectRemoval();
    await userEvent.click(screen.getByRole('button', { name: 'Remove account from group' }));
    await userEvent.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', {
        name: 'Remove membership',
      }),
    );
    await waitFor(() =>
      expect(app.fetch.mock.calls.filter(([request]) => request.method === 'PUT')).toHaveLength(1),
    );
    await app.finish(Response.json({ code: 'VERSION_CONFLICT' }, { status: 409 }));
    expect(
      await screen.findByText(/changed before the request could be applied/),
    ).toBeInTheDocument();
    expect(app.fetch.mock.calls.filter(([request]) => request.method === 'PUT')).toHaveLength(1);
  });
  it('does not remove a membership using a silently replaced session', async () => {
    const app = setup({ memberGroups: ['group', 'old'], csrfSession: 'other-session' });
    await selectRemoval();
    await userEvent.click(screen.getByRole('button', { name: 'Remove account from group' }));
    await userEvent.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', {
        name: 'Remove membership',
      }),
    );
    expect(await screen.findByText(/session or context changed/)).toBeInTheDocument();
    expect(app.fetch.mock.calls.filter(([request]) => request.method === 'PUT')).toHaveLength(0);
  });
  it('shows a version conflict without automatic replay', async () => {
    const app = setup();
    await selectMembership();
    expect(screen.getByText(/every permission already granted/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Add account to group' }));
    await waitFor(() =>
      expect(app.fetch.mock.calls.filter(([request]) => request.method === 'PUT')).toHaveLength(1),
    );
    await app.finish(Response.json({ code: 'VERSION_CONFLICT' }, { status: 409 }));
    expect(
      await screen.findByText(/changed before the request could be applied/),
    ).toBeInTheDocument();
    expect(app.fetch.mock.calls.filter(([request]) => request.method === 'PUT')).toHaveLength(1);
  });
  it('does not enable a write when the account and membership versions differ', async () => {
    const app = setup({ staleVersion: true });
    await userEvent.selectOptions(await screen.findByLabelText('Permission group'), 'group');
    await userEvent.selectOptions(screen.getByLabelText('Active regular account'), 'reader');
    expect(await screen.findByText(/could not be verified or changed/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add account to group' })).toBeDisabled();
    expect(app.fetch.mock.calls.filter(([request]) => request.method === 'PUT')).toHaveLength(0);
  });
  it('does not write with a silently replaced session', async () => {
    const app = setup({ csrfSession: 'different' });
    await selectMembership();
    await userEvent.click(screen.getByRole('button', { name: 'Add account to group' }));
    expect(await screen.findByText(/session or context changed/)).toBeInTheDocument();
    expect(app.fetch.mock.calls.filter(([request]) => request.method === 'PUT')).toHaveLength(0);
  });
  it('reports a timeout as uncertain and ignores late success', async () => {
    const app = setup();
    await selectMembership();
    vi.useFakeTimers();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Add account to group' }));
      await vi.advanceTimersByTimeAsync(0);
    });
    const write = app.fetch.mock.calls.find(([request]) => request.method === 'PUT')![0];
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(write.signal.aborted).toBe(true);
    vi.useRealTimers();
    expect(await screen.findByText(/result could not be confirmed/)).toBeInTheDocument();
    await app.finish(
      Response.json(
        {
          user_id: 'reader',
          version: 4,
          scope_id: 'reader-scope-new',
          group_ids: ['group', 'old'],
        },
        { headers: { ETag: '"user:reader:4"' } },
      ),
    );
    expect(screen.queryByText(/Change confirmed/)).not.toBeInTheDocument();
    expect(app.fetch.mock.calls.filter(([request]) => request.method === 'PUT')).toHaveLength(1);
  });
  it('offers keyboard navigation and both Chinese languages', async () => {
    setup();
    const input = await screen.findByLabelText('New group name');
    input.focus();
    expect(input).toHaveFocus();
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Language' }), 'zh-TW');
    expect(screen.getByRole('heading', { name: '設定圖庫存取權限' })).toBeInTheDocument();
    await userEvent.selectOptions(screen.getByRole('combobox', { name: '語言' }), 'zh-CN');
    expect(screen.getByRole('heading', { name: '设置图库访问权限' })).toBeInTheDocument();
  });
});
