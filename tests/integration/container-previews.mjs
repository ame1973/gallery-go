// Driven only by docker_ingest.py with a fresh loopback proxy and disposable database.
import { chromium, devices, expect } from '@playwright/test';
import { createHash, randomBytes, X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';

const { origin, certificate, device, password } = JSON.parse(readFileSync(0, 'utf8'));
if (
  !/^https:\/\/127\.0\.0\.1:\d+$/.test(origin) ||
  !['Desktop Chrome', 'Pixel 7'].includes(device)
) {
  throw new Error('Expected an isolated local browser fixture');
}
const key = new X509Certificate(certificate).publicKey.export({ type: 'spki', format: 'der' });
const pin = createHash('sha256').update(key).digest('base64');
const browser = await chromium.launch({
  chromiumSandbox: true,
  // Trust the key of this run's ephemeral certificate, not arbitrary HTTPS errors.
  args: [`--ignore-certificate-errors-spki-list=${pin}`],
});
const errors = [];
async function newPage() {
  const context = await browser.newContext({ ...devices[device], baseURL: origin });
  context.setDefaultTimeout(8000);
  const page = await context.newPage();
  page.on('pageerror', (error) => errors.push(error.message));
  return page;
}
const link = (page, name) => page.getByRole('link', { name, exact: true });
const button = (page, name) => page.getByRole('button', { name, exact: true });
async function login(page, username, secret) {
  await page.goto('/login');
  await page.getByLabel('Username', { exact: true }).fill(username);
  await page.getByLabel('Password', { exact: true }).fill(secret);
  await button(page, 'Sign in').click();
  await expect(page.getByRole('heading', { name: 'Account security' })).toBeVisible();
}
async function logout(page) {
  await page.goto('/settings/security');
  const checked = page.waitForResponse(
    (res) => new URL(res.url()).pathname === '/api/v2/auth/me' && res.status() === 401,
  );
  await button(page, 'Sign out').click();
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
  expect((await checked).headers()['x-gallerygo-session-cookie']).toBe('absent');
  const cookies = await page.context().cookies();
  expect(cookies.length).toBe(1);
  expect(/^__Host-gallerygo_logout-[a-f0-9]{64}$/.test(cookies[0].name)).toBe(true);
  expect(cookies[0]).toMatchObject({ value: '1', secure: true, httpOnly: true, sameSite: 'Lax' });
}

async function changePassword(page, previous) {
  const before = await get(page, '/auth/me');
  const next = randomBytes(24).toString('base64url');
  await page.getByLabel('Current password', { exact: true }).fill(previous);
  await page.getByLabel('New password', { exact: true }).fill(next);
  await page.getByLabel('Confirm new password', { exact: true }).fill(next);
  await button(page, 'Change password').click();
  await expect(
    page.getByText('Password changed. Other sessions have been signed out.'),
  ).toBeVisible();
  const after = await get(page, '/auth/me');
  expect(after.id).toBe(before.id);
  expect(after.session_id).toBe(before.session_id);
  expect(after.scope_id).not.toBe(before.scope_id);
  return next;
}
async function submit(page, label, path, status = 201, method = 'POST') {
  const result = page.waitForResponse(
    (res) => res.request().method() === method && new URL(res.url()).pathname === `/api/v2${path}`,
  );
  await button(page, label).click();
  const response = await result;
  expect(response.status()).toBe(status);
  return response.json();
}
async function get(page, path) {
  return page.evaluate(async (url) => {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`Unexpected read status ${response.status}`);
    return response.json();
  }, `/api/v2${path}`);
}
async function denied(page, path, status) {
  const results = await page.evaluate(async (url) => {
    const responses = [];
    for (const options of [
      {},
      { method: 'HEAD' },
      { headers: { Range: 'bytes=0-3' } },
      { headers: { 'If-None-Match': '*' } },
    ]) {
      const response = await fetch(url, options);
      responses.push([
        response.status,
        response.headers.has('etag'),
        response.headers.has('content-range'),
      ]);
    }
    return responses;
  }, path);
  expect(results).toEqual(Array(4).fill([status, false, false]));
}
async function decoded(image, dimensions) {
  await image.scrollIntoViewIfNeeded();
  await expect(image).toBeVisible();
  const actual = await image.evaluate(async (node) => {
    await node.decode();
    return { url: node.currentSrc, size: [node.naturalWidth, node.naturalHeight] };
  });
  expect(actual.size).toEqual(dimensions);
  return new URL(actual.url);
}
async function browse(page, album, items) {
  const user = await get(page, '/auth/me');
  await link(page, 'Albums').click();
  const cover = page.locator('.gallery-grid').getByRole('link', { name: /Album/ });
  const coverItem = items.find((item) => item.id === album.cover_media_id);
  expect(coverItem).toBeDefined();
  const thumbnail = (item) => (item.file_name === 'first.png' ? [320, 160] : [7, 12]);
  const coverURL = await decoded(cover.locator('img'), thumbnail(coverItem));
  await cover.click();
  const paths = [];
  for (const item of items) {
    const variants = await get(page, `/media/${item.id}/variants`);
    const check = (url, preset) => {
      const variant = variants.items.find((v) => v.preset_key === preset);
      expect(url.origin).toBe(origin);
      expect(url.pathname).toBe(variant.content_url);
      expect(url.searchParams.get('expected_user_id')).toBe(user.id);
      expect(url.searchParams.get('expected_scope_id')).toBe(user.scope_id);
      expect(url.searchParams.get('expected_revision_id')).toBe(item.revision);
      paths.push(url.pathname + url.search);
    };
    if (item === coverItem) check(coverURL, 'thumb_320');
    const card = link(page, `View ${item.file_name} details`);
    check(await decoded(card.locator('img'), thumbnail(item)), 'thumb_320');
    await card.click();
    const image = page.getByRole('img', { name: `Preview of ${item.file_name}` });
    check(
      await decoded(image, item.file_name === 'first.png' ? [480, 240] : [7, 12]),
      'display_1920',
    );
    expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(
      false,
    );
    if (item !== items.at(-1)) await page.goto(`/albums/${album.id}`);
  }
  return paths;
}

try {
  const admin = await newPage();
  await login(admin, 'owner', password);
  await link(admin, 'Libraries').click();
  await admin.getByLabel('Library name').fill('Browser gallery');
  const library = await submit(admin, 'Create library', '/admin/libraries');
  await expect(admin.getByText('Created library Browser gallery.')).toBeVisible();
  await link(admin, 'Sources').click();
  await link(admin, 'Register source').click();
  await admin.getByLabel('Declared source').selectOption('fixture');
  await admin.getByLabel('Active library').selectOption(library.id);
  await submit(admin, 'Register source', '/admin/sources');
  await link(admin, 'View source details').click();
  const scan = await submit(admin, 'Start full scan', '/admin/scans', 202);
  await expect
    .poll(async () => (await get(admin, `/admin/jobs/${scan.id}`)).status, { timeout: 15000 })
    .toBe('succeeded');
  await link(admin, 'View scan job').click();
  await expect(admin.getByText('Succeeded', { exact: true }).first()).toBeVisible();
  await expect
    .poll(
      async () => {
        const jobs = await get(admin, '/admin/jobs');
        return jobs.items.filter((j) => j.kind === 'variant_still').map((j) => j.status);
      },
      { timeout: 15000 },
    )
    .toEqual(Array(4).fill('succeeded'));
  const [album] = (await get(admin, '/albums')).items;
  const { items } = await get(admin, `/albums/${album.id}/media`);
  expect(items.map((item) => item.file_name).sort()).toEqual(['first.png', 'oriented.jpg']);
  const preview = (await browse(admin, album, items)).at(-1);
  const unbound = preview.split('?')[0];
  await logout(admin);
  await denied(admin, preview, 401);

  await login(admin, 'owner', password);
  const other = await newPage();
  await login(other, 'owner', password);
  expect(await other.evaluate(async (url) => (await fetch(url)).status, unbound)).toBe(200);
  const updated = await changePassword(admin, password);
  await denied(other, unbound, 401);
  await other.context().close();
  await logout(admin);
  await login(admin, 'owner', updated);
  await link(admin, 'Accounts').click();
  await link(admin, 'Create account').click();
  const secret = randomBytes(24).toString('base64url');
  await admin.getByLabel('Username', { exact: true }).fill('reader');
  await admin.getByLabel('Account password', { exact: true }).fill(secret);
  await admin.getByLabel('Confirm account password').fill(secret);
  const reader = await submit(admin, 'Create account', '/admin/users');
  const regular = await newPage();
  await login(regular, 'reader', secret);
  await denied(regular, unbound, 404);
  await link(admin, 'Groups').click();
  await link(admin, 'Set up access').click();
  await admin.getByLabel('New group name').fill('Readers');
  const group = await submit(admin, 'Create group', '/admin/groups');
  const select = async (label, value) => {
    await expect(admin.getByText(/Change confirmed/)).toBeVisible();
    await button(admin, 'Refresh access settings').click();
    await admin.getByLabel('Permission group').selectOption(group.id);
    await admin.getByLabel(label).selectOption(value);
  };
  await select('Active regular account', reader.id);
  await submit(admin, 'Add account to group', `/admin/users/${reader.id}/groups`, 200, 'PUT');
  await select('Active library', library.id);
  const policy = `/admin/libraries/${library.id}/access`;
  await submit(admin, 'Grant group library access', policy, 200, 'PUT');
  await regular.reload();
  await denied(regular, preview, 404);
  const paths = await browse(regular, album, items);
  await denied(regular, `/api/v2/media/${items[0].id}/original`, 404);
  await select('Active library', library.id);
  await button(admin, 'Remove group library access').click();
  await submit(admin, 'Remove library grant', policy, 200, 'PUT');
  for (const path of new Set(paths)) await denied(regular, path, 404);
  await denied(regular, unbound, 404);
  await regular.reload();
  await expect(
    regular.getByText('This media item is unavailable or you no longer have access.'),
  ).toBeVisible();
  await expect(regular.locator('.gallery-preview img')).toHaveCount(0);
  await logout(regular);
  await logout(admin);
  expect(errors).toEqual([]);
  console.log(
    `PASS (${device}): setup, scan, decoded cover/thumbnail/display, password rotation, logout, grants and revocation`,
  );
} finally {
  await browser.close();
}
