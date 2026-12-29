import { randomUUID } from 'node:crypto';
import { expect, reopenAdminPage } from './fixtures';
import { isolatedTest } from './isolated-fixtures';
import type { components } from '../../web/src/lib/api/schema';

isolatedTest(
  'an administrator confirms regular-account disable and reactivation',
  async ({ account, administrator, isolatedServer, page, request }) => {
    isolatedTest.setTimeout(90_000);
    const { api, headers } = administrator;
    const groupResponse = await api.post('/api/v2/admin/groups', {
      headers: { ...headers, 'Idempotency-Key': randomUUID() },
      data: { name: 'Restored reader permissions' },
    });
    expect(groupResponse.status()).toBe(201);
    const group = (await groupResponse.json()) as components['schemas']['Group'];
    const libraryResponse = await api.post('/api/v2/admin/libraries', {
      headers: { ...headers, 'Idempotency-Key': randomUUID() },
      data: { name: 'Private test library', active: true },
    });
    expect(libraryResponse.status()).toBe(201);
    const library = (await libraryResponse.json()) as components['schemas']['Library'];
    const userPath = `/api/v2/admin/users/${account.user.id}`;
    const membershipPath = `${userPath}/groups`;
    const policyPath = `/api/v2/admin/libraries/${library.id}/access`;
    for (const path of [membershipPath, policyPath]) {
      const before = await api.get(path);
      expect(before.status()).toBe(200);
      const result = await api.put(path, {
        headers: { ...headers, 'If-Match': before.headers().etag! },
        data: { group_ids: [group.id] },
      });
      expect(result.status()).toBe(200);
    }

    await page.goto('/login');
    await page.getByLabel('Username', { exact: true }).fill('e2e-owner');
    await page.getByLabel('Password', { exact: true }).fill(isolatedServer.password);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.getByRole('link', { name: 'Accounts', exact: true }).click();
    await page.getByRole('link', { name: `View account ${account.user.username}` }).click();
    const writes: string[] = [];
    page.on('request', (entry) => {
      if (entry.method() === 'PATCH' && new URL(entry.url()).pathname === userPath)
        writes.push(entry.url());
    });
    const disable = page.getByRole('button', { name: 'Disable account' });
    await expect(disable).toBeEnabled();
    await disable.click();
    let dialog = page.getByRole('alertdialog', { name: 'Disable this account?' });
    await expect(dialog).toContainText(account.user.username);
    await expect(dialog).toContainText(account.user.id);
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(disable).toBeFocused();
    expect(writes).toHaveLength(0);

    // Another same-account login replaces the cookie while this confirmation is open.
    await disable.click();
    dialog = page.getByRole('alertdialog', { name: 'Disable this account?' });
    const replacement = await page.request.post('/api/v2/auth/login', {
      headers: { Origin: isolatedServer.origin },
      data: { username: 'e2e-owner', password: isolatedServer.password },
    });
    expect(replacement.status()).toBe(200);
    const sessionRefresh = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === '/api/v2/auth/me' && response.status() === 200,
    );
    await dialog.getByRole('button', { name: 'Confirm disable' }).click();
    await sessionRefresh;
    await reopenAdminPage(page);
    expect(writes).toHaveLength(0);
    await expect(disable).toBeEnabled();
    expect(await (await api.get(userPath)).json()).toMatchObject({ active: true });

    // Simulate a tab switch without a hint. The confirmation portal must close
    // immediately, before the new login or a periodic session poll.
    await disable.click();
    await expect(dialog).toBeVisible();
    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
      document.dispatchEvent(new Event('visibilitychange', { bubbles: true }));
    });
    await expect(page.locator('[role="alertdialog"]')).toHaveCount(0);
    await expect(page.getByText(account.user.username, { exact: true })).toBeHidden();
    const whileHidden = await page.request.post('/api/v2/auth/login', {
      headers: { Origin: isolatedServer.origin },
      data: { username: 'e2e-owner', password: isolatedServer.password },
    });
    expect(whileHidden.status()).toBe(200);
    const tabCheck = page.waitForResponse(
      (response) => new URL(response.url()).pathname === '/api/v2/auth/me',
      { timeout: 8_000 },
    );
    await page.evaluate(() => {
      Reflect.deleteProperty(document, 'visibilityState');
      document.dispatchEvent(new Event('visibilitychange', { bubbles: true }));
    });
    expect((await tabCheck).status()).toBe(200);
    await expect(page.getByRole('alert')).toContainText('The current account changed');
    await expect(page.getByText(account.user.username, { exact: true })).toHaveCount(0);
    await reopenAdminPage(page);
    expect(writes).toHaveLength(0);
    await expect(disable).toBeEnabled();

    // A reload before the first poll must detect a new login even for the same administrator.
    const replaced = await page.request.post('/api/v2/auth/login', {
      headers: { Origin: isolatedServer.origin },
      data: { username: 'e2e-owner', password: isolatedServer.password },
    });
    expect(replaced.status()).toBe(200);
    const detailReads: string[] = [];
    const track = (entry: { url(): string }) => {
      if (new URL(entry.url()).pathname === userPath) detailReads.push(userPath);
    };
    page.on('request', track);
    await page.reload();
    await expect(page.getByRole('alert')).toContainText('The current account changed');
    await expect(disable).toHaveCount(0);
    page.off('request', track);
    expect(detailReads).toEqual([]);
    expect(writes).toEqual([]);
    await reopenAdminPage(page);
    await expect(disable).toBeEnabled();

    // A versioned change after confirmation opens must reject the stale action.
    await disable.click();
    dialog = page.getByRole('alertdialog', { name: 'Disable this account?' });
    const before = await api.get(userPath);
    expect(before.status()).toBe(200);
    const concurrent = await api.patch(userPath, {
      headers: { ...headers, 'If-Match': before.headers().etag! },
      data: { download_original: true },
    });
    expect(concurrent.status()).toBe(200);
    const staleResponse = page.waitForResponse(
      (response) =>
        response.request().method() === 'PATCH' && new URL(response.url()).pathname === userPath,
    );
    await dialog.getByRole('button', { name: 'Confirm disable' }).click();
    expect((await staleResponse).status()).toBe(409);
    await expect(page.getByText(/account changed. Refresh its details/)).toBeVisible();
    expect(writes).toHaveLength(1);
    expect(await (await api.get(userPath)).json()).toMatchObject({
      active: true,
      download_original: true,
    });

    const login = () =>
      request.post('/api/v2/auth/login', {
        headers: { Origin: isolatedServer.origin },
        data: { username: account.user.username, password: account.password },
      });
    expect((await login()).status()).toBe(200);
    expect((await request.get(`/api/v2/libraries/${library.id}`)).status()).toBe(200);
    await page.getByRole('alert').getByRole('button', { name: 'Refresh' }).click();
    await expect(disable).toBeEnabled();
    await disable.click();
    dialog = page.getByRole('alertdialog', { name: 'Disable this account?' });
    expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(
      false,
    );
    const disabledResponse = page.waitForResponse(
      (response) =>
        response.request().method() === 'PATCH' && new URL(response.url()).pathname === userPath,
    );
    await dialog.getByRole('button', { name: 'Confirm disable' }).click();
    expect((await disabledResponse).status()).toBe(200);
    await expect(page.getByText(/Account disabled/)).toBeVisible();
    expect(writes).toHaveLength(2);
    expect((await request.get(`/api/v2/libraries/${library.id}`)).status()).toBe(401);
    expect((await login()).status()).toBe(401);
    expect(await (await api.get(userPath)).json()).toMatchObject({
      active: false,
      download_original: true,
    });
    expect(await (await api.get(membershipPath)).json()).toMatchObject({ group_ids: [group.id] });
    expect(await (await api.get(policyPath)).json()).toMatchObject({ group_ids: [group.id] });

    await page.getByRole('button', { name: 'Enable account' }).click();
    dialog = page.getByRole('alertdialog', { name: 'Enable this account?' });
    await expect(dialog).toContainText('may immediately grant access');
    const enabledResponse = page.waitForResponse(
      (response) =>
        response.request().method() === 'PATCH' && new URL(response.url()).pathname === userPath,
    );
    await dialog.getByRole('button', { name: 'Confirm enable' }).click();
    expect((await enabledResponse).status()).toBe(200);
    await expect(page.getByText(/Account enabled/)).toBeVisible();
    expect(writes).toHaveLength(3);
    expect((await request.get(`/api/v2/libraries/${library.id}`)).status()).toBe(401);
    expect((await login()).status()).toBe(200);
    expect((await request.get(`/api/v2/libraries/${library.id}`)).status()).toBe(200);
    expect(await (await api.get(membershipPath)).json()).toMatchObject({ group_ids: [group.id] });

    // Revoking original downloads preserves library access but signs out existing sessions.
    await page.getByRole('button', { name: 'Revoke original downloads' }).click();
    dialog = page.getByRole('alertdialog', { name: 'Revoke original downloads?' });
    await expect(dialog).toContainText('Previously downloaded files cannot be recalled');
    const revokeOriginal = page.waitForResponse(
      (response) =>
        response.request().method() === 'PATCH' && new URL(response.url()).pathname === userPath,
    );
    await dialog.getByRole('button', { name: 'Confirm revocation' }).click();
    expect((await revokeOriginal).status()).toBe(200);
    await expect(page.getByText(/Original-download permission revoked/)).toBeVisible();
    expect(writes).toHaveLength(4);
    expect((await request.get(`/api/v2/libraries/${library.id}`)).status()).toBe(401);
    expect((await login()).status()).toBe(200);
    expect(await (await request.get('/api/v2/auth/me')).json()).toMatchObject({
      download_original: false,
    });
    expect((await request.get(`/api/v2/libraries/${library.id}`)).status()).toBe(200);
    expect(await (await api.get(membershipPath)).json()).toMatchObject({ group_ids: [group.id] });
    expect(await (await api.get(policyPath)).json()).toMatchObject({ group_ids: [group.id] });
  },
);
