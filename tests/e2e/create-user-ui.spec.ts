import { randomBytes, randomUUID } from 'node:crypto';
import { expect, reopenAdminPage } from './fixtures';
import { isolatedTest } from './isolated-fixtures';
import type { components } from '../../web/src/lib/api/schema';

isolatedTest(
  'an administrator creates a regular account without implicit access',
  async ({ administrator, isolatedServer, page }) => {
    isolatedTest.setTimeout(60_000);
    const { api, headers } = administrator;
    const libraryResponse = await api.post('/api/v2/admin/libraries', {
      headers: { ...headers, 'Idempotency-Key': randomUUID() },
      data: { name: 'Private test library', active: true },
    });
    expect(libraryResponse.status()).toBe(201);
    const library = (await libraryResponse.json()) as components['schemas']['Library'];
    const username = `reader-${randomUUID()}`;
    const password = ` ${randomBytes(24).toString('base64url')} `;
    await page.goto('/login');
    await page.getByLabel('Username', { exact: true }).fill('e2e-owner');
    await page.getByLabel('Password', { exact: true }).fill(isolatedServer.password);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.getByRole('link', { name: 'Accounts', exact: true }).click();
    await page.getByRole('link', { name: 'Create account', exact: true }).click();

    const writes: string[] = [];
    page.on('request', (entry) => {
      if (entry.method() === 'POST' && new URL(entry.url()).pathname === '/api/v2/admin/users')
        writes.push(entry.url());
    });
    const fill = async () => {
      await page.getByLabel('Username', { exact: true }).fill(username.toUpperCase());
      await page.getByLabel('Account password', { exact: true }).fill(password);
      await page.getByLabel('Confirm account password').fill(password);
    };
    await fill();
    const replacement = await page.request.post('/api/v2/auth/login', {
      headers: { Origin: isolatedServer.origin },
      data: { username: 'e2e-owner', password: isolatedServer.password },
    });
    expect(replacement.status()).toBe(200);
    const refresh = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === '/api/v2/auth/me' && response.status() === 200,
    );
    await page.getByRole('button', { name: 'Create account' }).click();
    await refresh;
    await reopenAdminPage(page);
    await expect(page.getByLabel('Account password', { exact: true })).toHaveValue('');
    expect(writes).toHaveLength(0);

    await fill();
    const responsePromise = page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        new URL(response.url()).pathname === '/api/v2/admin/users',
    );
    await page.getByRole('button', { name: 'Create account' }).click();
    const response = await responsePromise;
    expect(response.status()).toBe(201);
    const user = (await response.json()) as components['schemas']['User'];
    expect(user).toMatchObject({ username, role: 'user', active: true, download_original: false });
    expect(writes).toHaveLength(1);
    await expect(page.getByText(`Created account ${username}.`)).toBeVisible();
    const groups = await api.get(`/api/v2/admin/users/${user.id}/groups`);
    expect(groups.status()).toBe(200);
    expect(await groups.json()).toMatchObject({ group_ids: [] });

    await page.goto('/login');
    await page.getByLabel('Username', { exact: true }).fill(username);
    await page.getByLabel('Password', { exact: true }).fill(password);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Account security' })).toBeVisible();
    const libraries = await page.request.get('/api/v2/libraries');
    expect(libraries.status()).toBe(200);
    expect(await libraries.json()).toMatchObject({ items: [] });
    expect((await page.request.get(`/api/v2/libraries/${library.id}`)).status()).toBe(404);
    expect((await page.request.get('/api/v2/admin/users')).status()).toBe(403);
  },
);
