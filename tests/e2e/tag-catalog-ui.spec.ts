import { expect, signIn } from './fixtures';
import { isolatedTest } from './isolated-fixtures';

isolatedTest(
  'only administrators can browse and create unassigned tags',
  async ({ account, isolatedServer, page, context }) => {
    await page.goto('/login');
    await page.getByLabel('Username', { exact: true }).fill('e2e-owner');
    await page.getByLabel('Password', { exact: true }).fill(isolatedServer.password);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.getByRole('link', { name: 'Tag catalog' }).press('Enter');
    await expect(page.getByRole('main')).toBeFocused();
    const field = page.getByRole('textbox', { name: 'Tag name' });
    const name = '冬季旅行 & Family';
    await field.fill(` ${name} `);
    await field.press('Enter');
    await expect(page.getByText(/Tag creation confirmed/)).toBeVisible();
    const created = page.getByText(name, { exact: true });
    await expect(created).toBeVisible();
    await field.fill(name);
    await field.press('Enter');
    await expect(page.getByRole('alert')).toContainText('That tag already exists');
    await page.reload();
    await expect(created).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
    const search = await context.request.get(
      `/api/v2/albums?tag_contains=${encodeURIComponent(name)}`,
    );
    expect(search.status()).toBe(200);
    expect(await search.json()).toMatchObject({ items: [] });
    await page.goto('/settings/security');
    await page.getByRole('button', { name: 'Sign out' }).click();
    await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
    await signIn(page, account);
    await expect(page.getByRole('link', { name: 'Tag catalog' })).toHaveCount(0);
    await page.goto('/admin/tags');
    await expect(page.getByRole('alert')).toContainText('Only administrators');
    await expect(created).toHaveCount(0);
    expect((await context.request.get('/api/v2/admin/tags')).status()).toBe(403);
  },
);
