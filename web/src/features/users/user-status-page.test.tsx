import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../app/App';
import { tabVisibility } from '../../test/tab-visibility';
import type { AuthenticatedUser, User } from '../auth/api';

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
const reader: User = {
  id: 'reader',
  username: 'reader',
  role: 'user',
  active: true,
  scope_id: 'reader-scope',
  version: 3,
  download_original: true,
};
const disabled: User = { ...reader, active: false, scope_id: 'reader-new-scope', version: 4 };
const enabled: User = { ...disabled, active: true, scope_id: 'reader-third-scope', version: 5 };
const echo = {
  'X-GalleryGo-Expected-User': admin.id,
  'X-GalleryGo-Expected-Scope': admin.scope_id,
};

afterEach(() => {
  onlineManager.setOnline(true);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

function setup(options: { account?: User; csrfSession?: string; etag?: string | null } = {}) {
  let current = options.account ?? reader;
  let finish!: (response: Response) => void;
  const fetch = vi.fn((request: Request) => {
    const path = new URL(request.url).pathname;
    if (path === '/api/v2/auth/me') return Promise.resolve(Response.json(admin));
    if (path === '/api/v2/auth/csrf')
      return Promise.resolve(
        Response.json({
          user_id: admin.id,
          scope_id: admin.scope_id,
          session_id: options.csrfSession ?? admin.session_id,
          token: 'a'.repeat(43),
        }),
      );
    if (path === `/api/v2/admin/users/${current.id}` && request.method === 'GET') {
      const etag =
        options.etag === undefined ? `"user:${current.id}:${current.version}"` : options.etag;
      return Promise.resolve(
        Response.json(current, { headers: { ...echo, ...(etag ? { ETag: etag } : {}) } }),
      );
    }
    if (path === `/api/v2/admin/users/${current.id}` && request.method === 'PATCH')
      return new Promise<Response>((resolve) => {
        finish = resolve;
      });
    throw new Error(`Unexpected ${request.method} ${path}`);
  });
  vi.stubGlobal('fetch', fetch);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  const rendered = render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[`/admin/users/${current.id}/details`]}>
        <App />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return {
    client,
    fetch,
    ...rendered,
    writes: () => fetch.mock.calls.filter(([request]) => request.method === 'PATCH'),
    setCurrent(value: User) {
      current = value;
    },
    async finish(response: Response) {
      await act(async () => finish(response));
    },
  };
}
async function confirmDisable() {
  await userEvent.click(await screen.findByRole('button', { name: 'Disable account' }));
  const dialog = await screen.findByRole('alertdialog', { name: 'Disable this account?' });
  await userEvent.click(within(dialog).getByRole('button', { name: 'Confirm disable' }));
}

describe('regular account status page', () => {
  it('requires confirmation, preserves focus on cancel and can disable then enable', async () => {
    const app = setup();
    const trigger = await screen.findByRole('button', { name: 'Disable account' });
    await userEvent.click(trigger);
    let dialog = await screen.findByRole('alertdialog', { name: 'Disable this account?' });
    expect(within(dialog).getByText(/reader.*reader/)).toHaveTextContent(
      /sessions will be revoked/,
    );
    expect(
      within(dialog).getByText(/Group memberships, permissions and stored data remain/),
    ).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(trigger).toHaveFocus();
    expect(app.writes()).toHaveLength(0);
    await confirmDisable();
    await waitFor(() => expect(app.writes()).toHaveLength(1));
    const request = app.writes()[0]![0];
    expect(request.headers.get('If-Match')).toBe('"user:reader:3"');
    expect(await request.clone().json()).toEqual({ active: false });
    app.setCurrent(disabled);
    await app.finish(Response.json(disabled, { headers: { ETag: '"user:reader:4"' } }));
    expect(await screen.findByText(/Account disabled/)).toBeInTheDocument();
    expect(screen.getByText('Inactive')).toBeInTheDocument();
    await userEvent.click(screen.getAllByRole('button', { name: 'Refresh' })[0]!);
    const enable = await screen.findByRole('button', { name: 'Enable account' });
    await userEvent.click(enable);
    dialog = await screen.findByRole('alertdialog', { name: 'Enable this account?' });
    expect(within(dialog).getByText(/may immediately grant access/)).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Confirm enable' }));
    await waitFor(() => expect(app.writes()).toHaveLength(2));
    expect(await app.writes()[1]![0].clone().json()).toEqual({ active: true });
    expect(app.writes()[1]![0].headers.get('If-Match')).toBe('"user:reader:4"');
    app.setCurrent(enabled);
    await app.finish(Response.json(enabled, { headers: { ETag: '"user:reader:5"' } }));
    expect(await screen.findByText(/Account enabled/)).toBeInTheDocument();
    expect(screen.getByText('Active')).toBeInTheDocument();
  });

  it.each([null, 'W/"user:reader:3"', '"user:reader:2"'])(
    'does not enable a write without the exact strong tag: %s',
    async (etag) => {
      const app = setup({ etag });
      expect(await screen.findByRole('button', { name: 'Disable account' })).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Revoke original downloads' })).toBeDisabled();
      expect(screen.getByText(/matching account version/)).toBeInTheDocument();
      expect(app.writes()).toHaveLength(0);
    },
  );

  it('confirms original-download access, warns about metadata, and can revoke it', async () => {
    const before = { ...reader, download_original: false };
    const granted = { ...before, download_original: true, scope_id: 'grant-scope', version: 4 };
    const revoked = { ...granted, download_original: false, scope_id: 'revoke-scope', version: 5 };
    const app = setup({ account: before });
    const allow = await screen.findByRole('button', { name: 'Allow original downloads' });
    await userEvent.click(allow);
    let dialog = await screen.findByRole('alertdialog', { name: 'Allow original downloads?' });
    expect(within(dialog).getByText(/reader.*reader/)).toHaveTextContent(
      /location and other private metadata/,
    );
    expect(within(dialog).getByText(/Existing sessions will be revoked/)).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(allow).toHaveFocus();
    expect(app.writes()).toHaveLength(0);
    await userEvent.click(allow);
    dialog = await screen.findByRole('alertdialog', { name: 'Allow original downloads?' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Confirm original access' }));
    await waitFor(() => expect(app.writes()).toHaveLength(1));
    expect(await app.writes()[0]![0].clone().json()).toEqual({ download_original: true });
    expect(app.writes()[0]![0].headers.get('If-Match')).toBe('"user:reader:3"');
    app.setCurrent(granted);
    await app.finish(Response.json(granted, { headers: { ETag: '"user:reader:4"' } }));
    expect(await screen.findByText(/Original-download permission allowed/)).toBeInTheDocument();
    expect(screen.getByText('Allowed')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Revoke original downloads' }));
    dialog = await screen.findByRole('alertdialog', { name: 'Revoke original downloads?' });
    expect(
      within(dialog).getByText(/Previously downloaded files cannot be recalled/),
    ).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Confirm revocation' }));
    await waitFor(() => expect(app.writes()).toHaveLength(2));
    expect(await app.writes()[1]![0].clone().json()).toEqual({ download_original: false });
    expect(app.writes()[1]![0].headers.get('If-Match')).toBe('"user:reader:4"');
    app.setCurrent(revoked);
    await app.finish(Response.json(revoked, { headers: { ETag: '"user:reader:5"' } }));
    expect(await screen.findByText(/Original-download permission revoked/)).toBeInTheDocument();
    expect(screen.getByText('Not allowed')).toBeInTheDocument();
    expect(screen.getByText('Active')).toBeInTheDocument();
  });
  it('permits explicitly changing original policy while an account is inactive', async () => {
    const before = { ...disabled, download_original: false };
    const app = setup({ account: before });
    await userEvent.click(await screen.findByRole('button', { name: 'Allow original downloads' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Allow original downloads?' });
    expect(within(dialog).getByText(/When active/)).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Confirm original access' }));
    await waitFor(() => expect(app.writes()).toHaveLength(1));
    const after = { ...before, download_original: true, scope_id: 'grant-scope', version: 5 };
    app.setCurrent(after);
    await app.finish(Response.json(after, { headers: { ETag: '"user:reader:5"' } }));
    expect(await screen.findByText(/Original-download permission allowed/)).toBeInTheDocument();
    expect(screen.getByText('Inactive')).toBeInTheDocument();
  });
  it('refuses original permission if the displayed account changes during confirmation', async () => {
    const app = setup({ account: { ...reader, download_original: false } });
    await userEvent.click(await screen.findByRole('button', { name: 'Allow original downloads' }));
    const dialog = await screen.findByRole('alertdialog');
    act(() =>
      app.client.setQueryData(['admin', 'scope', 'admin-user', 'reader'], {
        ...reader,
        download_original: false,
        version: 4,
        scope_id: 'new',
        etag: '"user:reader:4"',
      }),
    );
    await userEvent.click(within(dialog).getByRole('button', { name: 'Confirm original access' }));
    expect(await screen.findByText(/session or account changed/)).toBeInTheDocument();
    expect(app.writes()).toHaveLength(0);
  });
  it('shows an original-download version conflict without replay', async () => {
    const app = setup({ account: { ...reader, download_original: false } });
    await userEvent.click(await screen.findByRole('button', { name: 'Allow original downloads' }));
    const dialog = await screen.findByRole('alertdialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Confirm original access' }));
    await waitFor(() => expect(app.writes()).toHaveLength(1));
    await app.finish(Response.json({ code: 'VERSION_CONFLICT' }, { status: 409 }));
    expect(await screen.findByText(/account changed. Refresh its details/)).toBeInTheDocument();
    expect(app.writes()).toHaveLength(1);
  });
  it('does not relabel a confirmed original grant after a later policy update', async () => {
    const before = { ...reader, download_original: false };
    const granted = { ...before, download_original: true, scope_id: 'grant-scope', version: 4 };
    const app = setup({ account: before });
    await userEvent.click(await screen.findByRole('button', { name: 'Allow original downloads' }));
    const dialog = await screen.findByRole('alertdialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Confirm original access' }));
    await waitFor(() => expect(app.writes()).toHaveLength(1));
    await app.finish(Response.json(granted, { headers: { ETag: '"user:reader:4"' } }));
    expect(await screen.findByText(/Original-download permission allowed/)).toBeInTheDocument();
    act(() =>
      app.client.setQueryData(['admin', 'scope', 'admin-user', 'reader'], {
        ...before,
        scope_id: 'later-scope',
        version: 5,
        etag: '"user:reader:5"',
      }),
    );
    expect(await screen.findByText(/changed after the confirmed update/)).toBeInTheDocument();
    expect(screen.queryByText(/Original-download permission revoked/)).not.toBeInTheDocument();
  });
  it('refuses original permission with a replaced administrator session', async () => {
    const app = setup({ account: { ...reader, download_original: false }, csrfSession: 'other' });
    await userEvent.click(await screen.findByRole('button', { name: 'Allow original downloads' }));
    await userEvent.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', {
        name: 'Confirm original access',
      }),
    );
    expect(await screen.findByText(/session or account changed/)).toBeInTheDocument();
    expect(app.writes()).toHaveLength(0);
  });
  it('does not retry a timed-out original permission change or accept its late response', async () => {
    const before = { ...reader, download_original: false };
    const app = setup({ account: before });
    await userEvent.click(await screen.findByRole('button', { name: 'Allow original downloads' }));
    const dialog = await screen.findByRole('alertdialog');
    vi.useFakeTimers();
    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: 'Confirm original access' }));
      await vi.advanceTimersByTimeAsync(0);
    });
    const request = app.writes()[0]![0];
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(request.signal.aborted).toBe(true);
    vi.useRealTimers();
    expect(await screen.findByText(/change could not be confirmed/)).toBeInTheDocument();
    const late = { ...before, download_original: true, scope_id: 'late', version: 4 };
    await app.finish(Response.json(late, { headers: { ETag: '"user:reader:4"' } }));
    expect(screen.queryByText(/Original-download permission allowed/)).not.toBeInTheDocument();
    expect(app.writes()).toHaveLength(1);
  });
  it('offers original-download confirmations in both Chinese locales', async () => {
    setup({ account: { ...reader, download_original: false } });
    await screen.findByRole('button', { name: 'Allow original downloads' });
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Language' }), 'zh-TW');
    await userEvent.click(screen.getByRole('button', { name: '允許下載原檔' }));
    let dialog = await screen.findByRole('alertdialog', { name: '允許下載原檔？' });
    expect(within(dialog).getByRole('button', { name: '確認授予原檔權限' })).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: '取消' }));
    await userEvent.selectOptions(screen.getByRole('combobox', { name: '語言' }), 'zh-CN');
    await userEvent.click(screen.getByRole('button', { name: '允许下载原文件' }));
    dialog = await screen.findByRole('alertdialog', { name: '允许下载原文件？' });
    expect(within(dialog).getByRole('button', { name: '确认授予原文件权限' })).toBeInTheDocument();
  });
  it('never offers administrator status changes', async () => {
    const app = setup({ account: { ...reader, id: 'other-admin', role: 'admin' } });
    expect(await screen.findByRole('heading', { name: 'reader' })).toBeInTheDocument();
    expect(
      screen.queryByRole('button', {
        name: /Disable account|Enable account|Allow original downloads|Revoke original downloads/,
      }),
    ).not.toBeInTheDocument();
    expect(app.writes()).toHaveLength(0);
  });

  it('does not write when the account changed while confirmation was open', async () => {
    const app = setup();
    await userEvent.click(await screen.findByRole('button', { name: 'Disable account' }));
    const dialog = await screen.findByRole('alertdialog');
    act(() =>
      app.client.setQueryData(['admin', 'scope', 'admin-user', 'reader'], {
        ...reader,
        version: 4,
        scope_id: 'newer',
        etag: '"user:reader:4"',
      }),
    );
    await userEvent.click(within(dialog).getByRole('button', { name: 'Confirm disable' }));
    expect(await screen.findByText(/session or account changed/)).toBeInTheDocument();
    expect(app.writes()).toHaveLength(0);
  });

  it('refuses a silently replaced session before sending the PATCH', async () => {
    const app = setup({ csrfSession: 'different-session' });
    await confirmDisable();
    expect(await screen.findByText(/session or account changed/)).toBeInTheDocument();
    expect(app.writes()).toHaveLength(0);
  });

  it('does not relabel a confirmed disable as an enable after a later account update', async () => {
    const app = setup();
    await confirmDisable();
    await waitFor(() => expect(app.writes()).toHaveLength(1));
    await app.finish(Response.json(disabled, { headers: { ETag: '"user:reader:4"' } }));
    expect(await screen.findByText(/Account disabled/)).toBeInTheDocument();
    act(() =>
      app.client.setQueryData(['admin', 'scope', 'admin-user', 'reader'], {
        ...enabled,
        etag: '"user:reader:5"',
      }),
    );
    expect(await screen.findByText(/changed after the confirmed update/)).toBeInTheDocument();
    expect(screen.queryByText(/Account enabled/)).not.toBeInTheDocument();
  });

  it('keeps a pending update through a same-session background admin check', async () => {
    const app = setup();
    const visibility = tabVisibility();
    await confirmDisable();
    await waitFor(() => expect(app.writes()).toHaveLength(1));
    visibility('hidden');
    expect(screen.getByText('Updating account settings…')).not.toBeVisible();
    visibility('visible');
    await waitFor(() => expect(screen.getByText('Updating account settings…')).toBeVisible());
    expect(app.writes()).toHaveLength(1);
    await app.finish(Response.json(disabled, { headers: { ETag: '"user:reader:4"' } }));
    expect(await screen.findByText(/Account disabled/)).toBeInTheDocument();
  });

  it('keeps manual and reconnect refreshes from hiding an in-flight request', async () => {
    const app = setup();
    await confirmDisable();
    await waitFor(() => expect(app.writes()).toHaveLength(1));
    expect(screen.getByRole('button', { name: 'Refresh' })).toBeDisabled();
    act(() => {
      onlineManager.setOnline(false);
      onlineManager.setOnline(true);
    });
    await act(async () => {});
    expect(
      app.fetch.mock.calls.filter(
        ([request]) =>
          request.method === 'GET' &&
          new URL(request.url).pathname === '/api/v2/admin/users/reader',
      ),
    ).toHaveLength(1);
    expect(screen.getByText('Updating account settings…')).toBeInTheDocument();
    await app.finish(Response.json(disabled, { headers: { ETag: '"user:reader:4"' } }));
    expect(await screen.findByText(/Account disabled/)).toBeInTheDocument();
  });

  it('shows a conflict without automatic replay', async () => {
    const app = setup();
    await confirmDisable();
    await waitFor(() => expect(app.writes()).toHaveLength(1));
    await app.finish(Response.json({ code: 'VERSION_CONFLICT' }, { status: 409 }));
    expect(await screen.findByText(/account changed. Refresh its details/)).toBeInTheDocument();
    expect(app.writes()).toHaveLength(1);
  });

  it.each([{ session_id: 'replacement' }, { scope_id: 'different' }, { id: 'another' }])(
    'closes a background admin confirmation and blocks a changed identity on return %#',
    async (change) => {
      const app = setup();
      const visibility = tabVisibility();
      await userEvent.click(await screen.findByRole('button', { name: 'Disable account' }));
      await screen.findByRole('alertdialog');
      visibility('hidden');
      expect(document.querySelector('[role="alertdialog"]')).toBeNull();
      for (const item of screen.getAllByText(reader.username)) expect(item).not.toBeVisible();
      const before = app.fetch.mock.calls.length;
      app.fetch.mockResolvedValueOnce(Response.json({ ...admin, ...change }));
      visibility('visible');
      expect(await screen.findByRole('alert')).toHaveTextContent('The current account changed');
      expect(screen.queryByText(reader.username)).not.toBeInTheDocument();
      expect(app.fetch.mock.calls.slice(before).map(([req]) => new URL(req.url).pathname)).toEqual([
        '/api/v2/auth/me',
      ]);
      expect(app.writes()).toHaveLength(0);
    },
  );

  it('closes a pending confirmation when the administrator login is replaced', async () => {
    const app = setup();
    await userEvent.click(await screen.findByRole('button', { name: 'Disable account' }));
    await screen.findByRole('alertdialog');
    const before = app.fetch.mock.calls.length;
    act(() => app.client.setQueryData(['auth', 'me'], { ...admin, session_id: 'replacement' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('The current account changed');
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(screen.queryByText(reader.username)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Disable account' })).not.toBeInTheDocument();
    expect(app.fetch.mock.calls).toHaveLength(before);
    expect(app.writes()).toHaveLength(0);
  });

  it('ignores success from an old administrator session', async () => {
    const app = setup();
    await confirmDisable();
    await waitFor(() => expect(app.writes()).toHaveLength(1));
    act(() => app.client.setQueryData(['auth', 'me'], { ...admin, session_id: 'new-session' }));
    await app.finish(Response.json(disabled, { headers: { ETag: '"user:reader:4"' } }));
    expect(screen.queryByText(/Account disabled/)).not.toBeInTheDocument();
    expect(app.writes()).toHaveLength(1);
  });

  it('treats timeout and late success as uncertain, without replay', async () => {
    const app = setup();
    await userEvent.click(await screen.findByRole('button', { name: 'Disable account' }));
    const dialog = await screen.findByRole('alertdialog');
    vi.useFakeTimers();
    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: 'Confirm disable' }));
      await vi.advanceTimersByTimeAsync(0);
    });
    const request = app.writes()[0]![0];
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(request.signal.aborted).toBe(true);
    vi.useRealTimers();
    expect(await screen.findByText(/change could not be confirmed/)).toBeInTheDocument();
    await app.finish(Response.json(disabled, { headers: { ETag: '"user:reader:4"' } }));
    expect(screen.queryByText(/Account disabled/)).not.toBeInTheDocument();
    expect(app.writes()).toHaveLength(1);
  });

  it('offers both Chinese confirmation dialogs', async () => {
    setup();
    await screen.findByRole('button', { name: 'Disable account' });
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Language' }), 'zh-TW');
    await userEvent.click(screen.getByRole('button', { name: '停用帳號' }));
    let dialog = await screen.findByRole('alertdialog', { name: '停用此帳號？' });
    expect(within(dialog).getByRole('button', { name: '確認停用' })).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: '取消' }));
    await userEvent.selectOptions(screen.getByRole('combobox', { name: '語言' }), 'zh-CN');
    await userEvent.click(screen.getByRole('button', { name: '停用账号' }));
    dialog = await screen.findByRole('alertdialog', { name: '停用此账号？' });
    expect(within(dialog).getByRole('button', { name: '确认停用' })).toBeInTheDocument();
  });
});
