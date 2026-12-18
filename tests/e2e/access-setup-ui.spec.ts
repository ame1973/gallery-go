import { randomBytes, randomUUID } from 'node:crypto';
import { expect } from './fixtures';
import { isolatedTest } from './isolated-fixtures';
import type { components } from '../../web/src/lib/api/schema';

isolatedTest(
  'an administrator safely grants and revokes a regular user’s group access',
  async ({ account, administrator, isolatedServer, page, request }) => {
    isolatedTest.setTimeout(90_000);
    const { api, headers } = administrator;
    const createGroup = async (name: string) => {
      const response = await api.post('/api/v2/admin/groups', {
        headers: { ...headers, 'Idempotency-Key': randomUUID() },
        data: { name },
      });
      expect(response.status()).toBe(201);
      return (await response.json()) as components['schemas']['Group'];
    };
    const old = await createGroup('Existing members');
    const oldGrant = await createGroup('Existing library grant');
    const concurrent = await createGroup('Concurrent readers');
    const concurrentRemoval = await createGroup('Concurrent removal');
    const concurrentGrant = await createGroup('Concurrent library grant');
    const libraryResponse = await api.post('/api/v2/admin/libraries', {
      headers: { ...headers, 'Idempotency-Key': randomUUID() },
      data: { name: 'Private test library', active: true },
    });
    expect(libraryResponse.status()).toBe(201);
    const library = (await libraryResponse.json()) as components['schemas']['Library'];
    const membershipPath = `/api/v2/admin/users/${account.user.id}/groups`;
    const policyPath = `/api/v2/admin/libraries/${library.id}/access`;
    const putGroups = async (path: string, groups: string[]) => {
      const current = await api.get(path);
      expect(current.status()).toBe(200);
      const result = await api.put(path, {
        headers: { ...headers, 'If-Match': current.headers().etag! },
        data: { group_ids: groups },
      });
      expect(result.status()).toBe(200);
    };
    await putGroups(membershipPath, [old.id]);
    await putGroups(policyPath, [oldGrant.id]);

    const outsiderPassword = randomBytes(24).toString('base64url');
    const outsiderName = `outsider-${randomUUID()}`;
    const outsiderCreated = await api.post('/api/v2/admin/users', {
      headers: { ...headers, 'Idempotency-Key': randomUUID() },
      data: { username: outsiderName, password: outsiderPassword },
    });
    expect(outsiderCreated.status()).toBe(201);
    const firstLogin = await request.post('/api/v2/auth/login', {
      headers: { Origin: isolatedServer.origin },
      data: { username: account.user.username, password: account.password },
    });
    expect(firstLogin.status()).toBe(200);
    expect((await request.get(`/api/v2/libraries/${library.id}`)).status()).toBe(404);

    await page.goto('/login');
    await page.getByLabel('Username', { exact: true }).fill('e2e-owner');
    await page.getByLabel('Password', { exact: true }).fill(isolatedServer.password);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.getByRole('link', { name: 'Groups', exact: true }).click();
    await page.getByRole('link', { name: 'Set up access' }).click();
    await page.getByLabel('New group name').fill('New readers');
    const groupResponse = page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        new URL(response.url()).pathname === '/api/v2/admin/groups',
    );
    await page.getByRole('button', { name: 'Create group' }).click();
    const group = (await (await groupResponse).json()) as components['schemas']['Group'];
    await expect(page.getByText(/Change confirmed/)).toBeVisible();
    expect(await (await api.get(membershipPath)).json()).toMatchObject({ group_ids: [old.id] });
    expect(await (await api.get(policyPath)).json()).toMatchObject({ group_ids: [oldGrant.id] });

    await page.getByRole('button', { name: 'Refresh access settings' }).click();
    await page.getByLabel('Permission group').selectOption(group.id);
    await page.getByLabel('Active regular account').selectOption(account.user.id);
    await expect(page.getByRole('button', { name: 'Add account to group' })).toBeEnabled();
    expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(
      false,
    );
    // Another administrator adds a membership after this page's versioned read.
    await putGroups(membershipPath, [old.id, concurrent.id]);
    const conflictResponse = page.waitForResponse(
      (response) =>
        response.request().method() === 'PUT' &&
        new URL(response.url()).pathname === membershipPath,
    );
    await page.getByRole('button', { name: 'Add account to group' }).click();
    expect((await conflictResponse).status()).toBe(409);
    await expect(page.getByText(/changed before the request could be applied/)).toBeVisible();
    expect((await (await api.get(membershipPath)).json()).group_ids.sort()).toEqual(
      [old.id, concurrent.id].sort(),
    );

    await page.getByRole('button', { name: 'Refresh access settings' }).click();
    await page.getByLabel('Permission group').selectOption(group.id);
    await page.getByLabel('Active regular account').selectOption(account.user.id);
    await expect(page.getByRole('button', { name: 'Add account to group' })).toBeEnabled();
    const membershipResponse = page.waitForResponse(
      (response) =>
        response.request().method() === 'PUT' &&
        new URL(response.url()).pathname === membershipPath,
    );
    await page.getByRole('button', { name: 'Add account to group' }).click();
    expect((await membershipResponse).status()).toBe(200);
    await expect(page.getByText(/Change confirmed/)).toBeVisible();
    expect((await (await api.get(membershipPath)).json()).group_ids.sort()).toEqual(
      [old.id, concurrent.id, group.id].sort(),
    );
    expect((await request.get(`/api/v2/libraries/${library.id}`)).status()).toBe(404);

    await page.getByRole('button', { name: 'Refresh access settings' }).click();
    await page.getByLabel('Permission group').selectOption(group.id);
    await page.getByLabel('Active library').selectOption(library.id);
    await expect(page.getByRole('button', { name: 'Grant group library access' })).toBeEnabled();
    expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(
      false,
    );
    const grantResponse = page.waitForResponse(
      (response) =>
        response.request().method() === 'PUT' && new URL(response.url()).pathname === policyPath,
    );
    await page.getByRole('button', { name: 'Grant group library access' }).click();
    expect((await grantResponse).status()).toBe(200);
    await expect(page.getByText(/Change confirmed/)).toBeVisible();
    expect((await (await api.get(policyPath)).json()).group_ids.sort()).toEqual(
      [oldGrant.id, group.id].sort(),
    );
    expect((await request.get(`/api/v2/libraries/${library.id}`)).status()).toBe(200);

    // Cancel a library grant removal, then reject a concurrent policy change.
    await page.getByRole('button', { name: 'Refresh access settings' }).click();
    await page.getByLabel('Permission group').selectOption(group.id);
    await page.getByLabel('Active library').selectOption(library.id);
    const removeGrant = page.getByRole('button', { name: 'Remove group library access' });
    await expect(removeGrant).toBeEnabled();
    await removeGrant.click();
    let grantDialog = page.getByRole('alertdialog', { name: 'Remove this library grant?' });
    await expect(grantDialog).toContainText(group.name);
    await expect(grantDialog).toContainText(library.name);
    await expect(grantDialog).toContainText('empty grant list denies regular users');
    await grantDialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(removeGrant).toBeFocused();
    expect((await request.get(`/api/v2/libraries/${library.id}`)).status()).toBe(200);

    await removeGrant.click();
    grantDialog = page.getByRole('alertdialog', { name: 'Remove this library grant?' });
    await putGroups(policyPath, [oldGrant.id, concurrentGrant.id, group.id]);
    const staleGrantRemoval = page.waitForResponse(
      (response) =>
        response.request().method() === 'PUT' && new URL(response.url()).pathname === policyPath,
    );
    await grantDialog.getByRole('button', { name: 'Remove library grant' }).click();
    expect((await staleGrantRemoval).status()).toBe(409);
    await expect(page.getByText(/changed before the request could be applied/)).toBeVisible();
    expect((await (await api.get(policyPath)).json()).group_ids.sort()).toEqual(
      [oldGrant.id, concurrentGrant.id, group.id].sort(),
    );
    expect((await request.get(`/api/v2/libraries/${library.id}`)).status()).toBe(200);

    await page.getByRole('button', { name: 'Refresh access settings' }).click();
    await page.getByLabel('Permission group').selectOption(group.id);
    await page.getByLabel('Active library').selectOption(library.id);
    await expect(removeGrant).toBeEnabled();
    await removeGrant.click();
    grantDialog = page.getByRole('alertdialog', { name: 'Remove this library grant?' });
    expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(
      false,
    );
    const grantRemovalResponse = page.waitForResponse(
      (response) =>
        response.request().method() === 'PUT' && new URL(response.url()).pathname === policyPath,
    );
    await grantDialog.getByRole('button', { name: 'Remove library grant' }).click();
    expect((await grantRemovalResponse).status()).toBe(200);
    await expect(page.getByText(/Change confirmed/)).toBeVisible();
    expect((await (await api.get(policyPath)).json()).group_ids.sort()).toEqual(
      [oldGrant.id, concurrentGrant.id].sort(),
    );
    expect((await (await api.get(membershipPath)).json()).group_ids.sort()).toEqual(
      [old.id, concurrent.id, group.id].sort(),
    );
    expect((await request.get(`/api/v2/libraries/${library.id}`)).status()).toBe(404);

    // Restore this grant to keep exercising independent membership revocation.
    await page.getByRole('button', { name: 'Refresh access settings' }).click();
    await page.getByLabel('Permission group').selectOption(group.id);
    await page.getByLabel('Active library').selectOption(library.id);
    const regrant = page.waitForResponse(
      (response) =>
        response.request().method() === 'PUT' && new URL(response.url()).pathname === policyPath,
    );
    await page.getByRole('button', { name: 'Grant group library access' }).click();
    expect((await regrant).status()).toBe(200);
    await expect(page.getByText(/Change confirmed/)).toBeVisible();
    expect((await request.get(`/api/v2/libraries/${library.id}`)).status()).toBe(200);

    await page.getByRole('button', { name: 'Refresh access settings' }).click();
    await page.getByLabel('Permission group').selectOption(group.id);
    await page.getByLabel('Active regular account').selectOption(account.user.id);
    const remove = page.getByRole('button', { name: 'Remove account from group' });
    await expect(remove).toBeEnabled();
    await remove.click();
    let dialog = page.getByRole('alertdialog', { name: 'Remove this membership?' });
    await expect(dialog).toContainText(account.user.username);
    await expect(dialog).toContainText(group.name);
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).not.toBeVisible();
    expect((await request.get(`/api/v2/libraries/${library.id}`)).status()).toBe(200);

    // A concurrent membership change must reject the stale confirmed removal.
    await remove.click();
    dialog = page.getByRole('alertdialog', { name: 'Remove this membership?' });
    await expect(dialog).toBeVisible();
    await putGroups(membershipPath, [old.id, concurrent.id, concurrentRemoval.id, group.id]);
    const staleRemoval = page.waitForResponse(
      (response) =>
        response.request().method() === 'PUT' &&
        new URL(response.url()).pathname === membershipPath,
    );
    await dialog.getByRole('button', { name: 'Remove membership' }).click();
    expect((await staleRemoval).status()).toBe(409);
    await expect(page.getByText(/changed before the request could be applied/)).toBeVisible();
    expect((await (await api.get(membershipPath)).json()).group_ids.sort()).toEqual(
      [old.id, concurrent.id, concurrentRemoval.id, group.id].sort(),
    );
    expect((await request.get(`/api/v2/libraries/${library.id}`)).status()).toBe(200);

    await page.getByRole('button', { name: 'Refresh access settings' }).click();
    await page.getByLabel('Permission group').selectOption(group.id);
    await page.getByLabel('Active regular account').selectOption(account.user.id);
    await expect(remove).toBeEnabled();
    await remove.click();
    dialog = page.getByRole('alertdialog', { name: 'Remove this membership?' });
    const removalResponse = page.waitForResponse(
      (response) =>
        response.request().method() === 'PUT' &&
        new URL(response.url()).pathname === membershipPath,
    );
    await dialog.getByRole('button', { name: 'Remove membership' }).click();
    expect((await removalResponse).status()).toBe(200);
    await expect(page.getByText(/Change confirmed/)).toBeVisible();
    expect((await (await api.get(membershipPath)).json()).group_ids.sort()).toEqual(
      [old.id, concurrent.id, concurrentRemoval.id].sort(),
    );
    expect((await (await api.get(policyPath)).json()).group_ids.sort()).toEqual(
      [oldGrant.id, concurrentGrant.id, group.id].sort(),
    );
    expect((await request.get(`/api/v2/libraries/${library.id}`)).status()).toBe(404);
    const outsiderLogin = await request.post('/api/v2/auth/login', {
      headers: { Origin: isolatedServer.origin },
      data: { username: outsiderName, password: outsiderPassword },
    });
    expect(outsiderLogin.status()).toBe(200);
    expect((await request.get(`/api/v2/libraries/${library.id}`)).status()).toBe(404);

    await page.goto('/login');
    await page.getByLabel('Username', { exact: true }).fill(account.user.username);
    await page.getByLabel('Password', { exact: true }).fill(account.password);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Account security' })).toBeVisible();
    expect((await page.request.get(`/api/v2/libraries/${library.id}`)).status()).toBe(404);
    expect((await page.request.get('/api/v2/admin/users')).status()).toBe(403);
  },
);
