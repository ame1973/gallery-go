// Driven only by docker_ingest.py with a fresh loopback proxy and disposable database.
import { chromium, devices, expect } from '@playwright/test';
import { createHash, randomBytes, X509Certificate } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync, renameSync } from 'node:fs';
import { basename, join } from 'node:path';

const {
  origin,
  certificate,
  device,
  username,
  password,
  collections,
  albumID,
  fixtureRoot,
  scanPhase,
  mixed,
  pages,
  storageFailure,
  omitLogoutConfirmation,
} = JSON.parse(readFileSync(0, 'utf8'));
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
async function fillLogin(page, username, secret) {
  await page.goto('/login');
  await page.getByLabel('Username', { exact: true }).fill(username);
  await page.getByLabel('Password', { exact: true }).fill(secret);
}
async function login(page, username, secret) {
  await fillLogin(page, username, secret);
  await button(page, 'Sign in').click();
  await expect(page.getByRole('heading', { name: 'Account security' })).toBeVisible();
}
async function logout(page, whileUnconfirmed) {
  await page.goto('/settings/security');
  const logoutURL = `${origin}/api/v2/auth/logout`;
  let writes = 0;
  const track = (request) => {
    if (request.url() === logoutURL && request.method() === 'POST') writes++;
  };
  page.on('request', track);
  const submitted = page.waitForResponse(logoutURL);
  const check = () =>
    page.waitForResponse(
      (res) => new URL(res.url()).pathname === '/api/v2/auth/me' && res.status() === 401,
    );
  const checked = check();
  await button(page, 'Sign out').click();
  const accepted = await submitted;
  expect(accepted.status()).toBe(204);
  const receipt = accepted.headers()['x-gallerygo-logout-receipt'];
  expect(/^[a-f0-9]{64}$/.test(receipt)).toBe(true);
  const verifyCheck = (response, expected) => {
    // Never print the receipt or request headers, including on failure.
    expect(response.request().headers()['x-gallerygo-logout-receipt'] === receipt).toBe(true);
    expect(response.headers()['x-gallerygo-session-cookie']).toBe('absent');
    expect(response.headers()['x-gallerygo-logout-confirmed']).toBe(expected);
  };
  verifyCheck(await checked, whileUnconfirmed ? undefined : 'true');
  if (whileUnconfirmed) {
    await expect(page.getByRole('alert')).toContainText('We could not confirm');
    await expect(page.getByRole('heading', { name: 'Sign in' })).toHaveCount(0);
    await whileUnconfirmed();
    const retry = check();
    await button(page, 'Check again').click();
    verifyCheck(await retry, 'true');
  }
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
  page.off('request', track);
  expect(writes).toBe(1);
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
async function checkHiddenAlbum(page, album, item, display, status) {
  const albumPath = `/api/v2/albums/${album.id}`;
  const mediaPath = `/api/v2/media/${item.id}`;
  for (const path of [albumPath, `${albumPath}/media`, mediaPath, `${mediaPath}/variants`]) {
    const result = await page.evaluate(async (url) => {
      const response = await fetch(url);
      return [response.status, response.headers.has('etag'), (await response.json()).code];
    }, path);
    expect(result).toEqual([status, false, status === 401 ? 'UNAUTHENTICATED' : 'NOT_FOUND']);
  }
  await denied(page, display, status);
  await denied(page, display.split('?')[0], status);
  await denied(page, `${mediaPath}/original`, status);
}

async function checkStaleOwnerForm(page, album, item, display) {
  const detail = page.url();
  const form = await page.context().newPage();
  form.on('pageerror', (error) => errors.push(error.message));
  try {
    const requests = [];
    form.on('request', (request) => {
      const path = new URL(request.url()).pathname;
      if (path === '/api/v2/auth/login-intent' || request.method() === 'POST') {
        requests.push([request.method(), path]);
      }
    });
    const prepared = form.waitForResponse(`${origin}/api/v2/auth/login-intent`);
    await fillLogin(form, 'owner', password);
    const snapshot = await prepared;
    expect(snapshot.status()).toBe(200);
    expect(snapshot.headers()['cache-control']).toBe('private, no-store');
    const signIn = button(form, 'Sign in');
    await expect(signIn).toBeEnabled();
    const checkPrivateReads = () => checkHiddenAlbum(page, album, item, display, 401);
    await logout(page, omitLogoutConfirmation ? checkPrivateReads : undefined);
    await checkPrivateReads();
    if (omitLogoutConfirmation)
      console.log(
        `PASS (${device}): missing logout confirmation blocked private reads, confirmed by read-only retry`,
      );

    const rejection = await submit(form, 'Sign in', '/auth/login', 409);
    expect(rejection.code).toBe('VERSION_CONFLICT');
    await expect(form.getByRole('alert')).toContainText('Reload this page');
    await expect(signIn).toBeDisabled();
    await checkHiddenAlbum(form, album, item, display, 401);
    expect(requests).toEqual([
      ['GET', '/api/v2/auth/login-intent'],
      ['POST', '/api/v2/auth/login'],
    ]);
  } finally {
    await form.close();
  }
  await login(page, 'owner', password);
  await page.goto(detail);
  const size = item.file_name === 'first.png' ? [480, 240] : [7, 12];
  expect((await decoded(page.locator('.gallery-preview img'), size)).href).toBe(origin + display);
  await link(page, 'Account security').click();
  console.log(
    `PASS (${device}): stale owner form rejected after logout, fresh login decoded the same display`,
  );
}

async function checkDisplayHeaders(page, path) {
  const result = await page.evaluate(async (url) => {
    const head = await fetch(url, { method: 'HEAD' });
    const etag = head.headers.get('etag');
    if (!etag) throw new Error('Missing preview validator');
    const part = await fetch(url, { headers: { Range: 'bytes=0-3', 'If-Range': etag } });
    const unchanged = await fetch(url, { headers: { 'If-None-Match': etag } });
    return {
      statuses: [head.status, part.status, unchanged.status],
      range: part.headers.get('content-range'),
      size: head.headers.get('content-length'),
      prefix: await part.text(),
      private: [head, part, unchanged].every(
        (response) => response.headers.get('cache-control') === 'private, no-store',
      ),
    };
  }, path);
  expect(result.statuses).toEqual([200, 206, 304]);
  expect(result.range).toBe(`bytes 0-3/${result.size}`);
  expect(result.prefix).toBe('RIFF');
  expect(result.private).toBe(true);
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
async function retryMissingDisplay(page, item, path) {
  const variantsPath = `/media/${item.id}/variants`;
  const variants = await get(page, variantsPath);
  const display = variants.items.find((v) => v.preset_key === 'display_1920');
  expect(display.revision_id).toBe(item.revision);
  expect(display.content_url).toBe(path.split('?')[0]);
  expect(display.mime).toBe('image/webp');
  // Only move a verified artifact inside this run's private temporary tree.
  expect(basename(fixtureRoot)).toMatch(/^gallerygo-container-ingest-[a-z0-9_]+$/);
  expect(readFileSync(join(fixtureRoot, 'tls.pem'), 'utf8')).toBe(certificate);
  expect(item.revision).toMatch(/^[a-f0-9-]{36}$/);
  expect(String(display.preset_version)).toMatch(/^[1-9][0-9]*$/);
  expect(display.sha256).toMatch(/^[a-f0-9]{64}$/);
  const file = join(
    fixtureRoot,
    'source/.gallerygo/variants',
    item.revision,
    'display_1920',
    String(display.preset_version),
    `${display.sha256}.webp`,
  );
  expect(realpathSync(file)).toBe(file);
  const before = lstatSync(file);
  expect(before.isFile() && before.nlink === 1 && before.size < 1024 * 1024).toBe(true);
  const digest = () => createHash('sha256').update(readFileSync(file)).digest('hex');
  expect(digest()).toBe(display.sha256);
  const held = `${file}.held`;
  expect(lstatSync(held, { throwIfNoEntry: false })).toBeUndefined();
  const retry = button(page, 'Retry preview');
  const image = page.getByRole('img', { name: `Preview of ${item.file_name}` });
  const originals = [];
  const track = (request) => {
    if (new URL(request.url()).pathname.endsWith('/original')) originals.push(request.method());
  };
  page.on('request', track);
  renameSync(file, held);
  try {
    const missing = page.waitForResponse((response) => response.url() === origin + path);
    await page.reload();
    expect((await missing).status()).toBe(503);
    await expect(retry).toBeVisible();
    await expect(page.getByText('Could not load the preview.')).toBeVisible();
    await expect(image).toHaveCount(0);
    await denied(page, path, 503);
    expect(await get(page, variantsPath)).toEqual(variants);
  } finally {
    expect(lstatSync(file, { throwIfNoEntry: false })).toBeUndefined();
    expect(lstatSync(held).ino).toBe(before.ino);
    renameSync(held, file);
  }
  await retry.focus();
  const restored = page.waitForResponse((response) => response.url() === origin + path);
  await page.keyboard.press('Enter');
  expect((await restored).status()).toBe(200);
  expect((await decoded(image, [display.width, display.height])).href).toBe(origin + path);
  await expect(retry).toHaveCount(0);
  page.off('request', track);
  expect(originals).toEqual([]);
  expect(lstatSync(file).ino).toBe(before.ino);
  expect(digest()).toBe(display.sha256);
}

// Use the browser's pinned test origin and return only the status, without a tab hint.
async function signInWithoutHint(page, username, password) {
  const status = await page.evaluate(
    async ({ url, username, password }) => {
      const response = await fetch(url, {
        method: 'POST',
        mode: 'same-origin',
        redirect: 'error',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password }),
      });
      return response.status;
    },
    { url: `${origin}/api/v2/auth/login`, username, password },
  );
  expect(status).toBe(200);
}

// Headless tabs can remain visible. Simulate the events, not the server responses.
async function setHidden(page, hidden) {
  await page.evaluate((hide) => {
    if (hide)
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    else Reflect.deleteProperty(document, 'visibilityState');
    document.dispatchEvent(new Event('visibilitychange', { bubbles: true }));
  }, hidden);
}

async function checkReaderRevocation(page, reader, secret, item, display) {
  const detail = page.url();
  const size = item.file_name === 'first.png' ? [480, 240] : [7, 12];
  const other = await newPage();
  try {
    await login(other, reader.username, secret);
    await other.goto(detail);
    const image = other.locator('.gallery-preview img');
    expect((await decoded(image, size)).href).toBe(origin + display);
    await page.goto('/settings/security');
    const revoke = button(page, 'Revoke session');
    const dialog = page.getByRole('alertdialog');
    await revoke.click();
    await expect(dialog).toBeVisible();
    const requests = [];
    const track = (request) => {
      const path = new URL(request.url()).pathname;
      if (path.startsWith('/api/v2/')) requests.push([request.method(), path]);
    };
    page.on('request', track);
    await setHidden(page, true);
    await expect(page.locator('[role="alertdialog"]')).toHaveCount(0);
    await expect(page.locator('.session-list')).toHaveCount(0);
    await expect(page.getByText(`Signed in as ${reader.username}`)).toBeHidden();
    await setHidden(page, false);
    await expect(revoke).toBeVisible();
    await expect(dialog).toHaveCount(0);
    page.off('request', track);
    expect(requests).toEqual([
      ['GET', '/api/v2/auth/me'],
      ['GET', '/api/v2/auth/sessions'],
    ]);
    await checkDisplayHeaders(other, display);

    await revoke.click();
    await button(dialog, 'Revoke session').click();
    await expect(page.getByText('Session revoked.')).toBeVisible();
    await expect(revoke).toHaveCount(0);
    await denied(other, display, 401);
    await denied(other, display.split('?')[0], 401);
    await other.reload();
    await expect(other.getByRole('heading', { name: 'Sign in', exact: true })).toBeVisible();
    await expect(image).toHaveCount(0);
    await page.goto(detail);
    expect((await decoded(page.locator('.gallery-preview img'), size)).href).toBe(origin + display);
    console.log(
      `PASS (${device}): tab return dismissed revocation; only the explicitly revoked reader session lost preview access`,
    );
  } finally {
    await other.context().close();
  }
}

async function checkPreviewTab(page, item, display, reader, readerPassword) {
  const detail = page.url();
  const image = page.locator('.gallery-preview img');
  const size = item.file_name === 'first.png' ? [480, 240] : [7, 12];
  const sessionURL = `${origin}/api/v2/auth/me`;
  const before = await get(page, '/auth/me');
  expect(before.id).toBe(reader.id);
  // A real document reload must preserve the entry for the same login, not
  // leave it permanently blocked or fall back to the original image.
  const originals = [];
  const trackOriginal = (request) => {
    if (new URL(request.url()).pathname.endsWith('/original')) originals.push(request.method());
  };
  page.on('request', trackOriginal);
  const [session, preview] = await Promise.all([
    page.waitForResponse(sessionURL),
    page.waitForResponse((response) => response.url() === origin + display),
    page.reload(),
  ]);
  expect(session.status()).toBe(200);
  expect((await session.json()).session_id).toBe(before.session_id);
  expect(preview.status()).toBe(200);
  expect(preview.headers()['content-type']).toBe('image/webp');
  expect((await decoded(image, size)).href).toBe(origin + display);
  page.off('request', trackOriginal);
  expect(originals).toEqual([]);
  for (const replace of [false, true]) {
    await setHidden(page, true);
    await expect(image).toHaveCount(0);
    await expect(page.getByText(item.file_name, { exact: true })).toBeHidden();
    if (replace) await signInWithoutHint(page, reader.username, readerPassword);
    const reads = [];
    const track = (request) => {
      const path = new URL(request.url()).pathname;
      if (path.startsWith('/api/v2/') && path !== '/api/v2/auth/me') reads.push(path);
    };
    page.on('request', track);
    let release;
    const held = new Promise((resolve) => {
      release = resolve;
    });
    await page.route(sessionURL, async (route) => {
      await held;
      await route.continue();
    });
    try {
      const started = page.waitForRequest(sessionURL);
      await setHidden(page, false);
      await started;
      await expect(page.getByText('Loading your account…')).toBeVisible();
      await expect(image).toHaveCount(0);
      expect(reads).toEqual([]);
      const checked = page.waitForResponse(sessionURL);
      release();
      const response = await checked;
      expect(response.status()).toBe(200);
      const current = await response.json();
      expect(current.id).toBe(before.id);
      expect(current.scope_id).toBe(before.scope_id);
      expect(current.session_id !== before.session_id).toBe(replace);
      if (replace) {
        await expect(page.getByRole('alert')).toContainText('The current account changed');
        await expect(image).toHaveCount(0);
        await expect(page.getByText(item.file_name, { exact: true })).toHaveCount(0);
        expect(reads).toEqual([]);
      } else {
        expect((await decoded(image, size)).href).toBe(origin + display);
        expect(reads).toContain(`/api/v2/media/${item.id}`);
        expect(reads).toContain(`/api/v2/media/${item.id}/variants`);
        expect(reads).toContain(display.split('?')[0]);
        expect(reads.some((path) => path.endsWith('/original'))).toBe(false);
      }
    } finally {
      release();
      await page.unroute(sessionURL);
      page.off('request', track);
    }
  }
  await link(page, 'Check current session').click();
  await expect(page.getByText(`Signed in as ${reader.username}`)).toBeVisible();
  await page.goto(detail);
  expect((await decoded(image, size)).href).toBe(origin + display);
  console.log(
    `PASS (${device}): same-login reload, held tab checks and ${item.file_name} recovery`,
  );
}

async function checkLoginConflict(reader, secret, detail, album, item, display) {
  const gallery = await newPage();
  const context = gallery.context();
  const probe = `__Host-gallerygo_session-${'0'.repeat(32)}`;
  // Keep credential names and values out of assertion output.
  const cookieState = async () => {
    const cookies = await context.cookies();
    return {
      probe: cookies.some(({ name }) => name === probe),
      marked: cookies.some(({ name }) => name === '__Host-gallerygo_session-conflict'),
      credentials: cookies.filter(
        ({ name }) => name !== probe && /^__Host-gallerygo_session-[a-f0-9]{32}$/.test(name),
      ).length,
    };
  };
  try {
    await login(gallery, reader.username, secret);
    await gallery.goto(detail);
    const image = gallery.locator('.gallery-preview img');
    const size = item.file_name === 'first.png' ? [480, 240] : [7, 12];
    expect((await decoded(image, size)).href).toBe(origin + display);

    const form = await context.newPage();
    form.on('pageerror', (error) => errors.push(error.message));
    await fillLogin(form, reader.username, secret);
    const session = `${origin}/api/v2/auth/me`;
    // Add only the invalid probe from check_proxy.py, after the server accepts
    // the login. Both tabs must use real server responses for recovery.
    await form.route(
      session,
      async (route) => {
        await context.addCookies([
          {
            url: origin + '/',
            name: probe,
            value: 'probe',
            expires: Math.ceil(Date.now() / 1000) + 5,
            secure: true,
            httpOnly: true,
            sameSite: 'Lax',
          },
        ]);
        await route.continue();
      },
      { times: 1 },
    );
    const writes = [];
    context.on('request', (request) => {
      if (!['GET', 'HEAD'].includes(request.method())) writes.push(new URL(request.url()).pathname);
    });
    const check = async (page) => {
      const result = await page.waitForResponse(session);
      expect(result.status()).toBe(401);
      expect(result.headers()['x-gallerygo-session-cookie']).toBe('conflict');
      await expect(page.getByRole('heading', { name: 'Sign-in blocked' })).toBeVisible();
      await expect(page.getByRole('alert')).toContainText('Conflicting sign-in cookies');
      await expect(page.locator('form')).toHaveCount(0);
    };
    const [accepted] = await Promise.all([
      form.waitForResponse(`${origin}/api/v2/auth/login`),
      check(form),
      check(gallery),
      button(form, 'Sign in').click(),
    ]);
    expect(accepted.status()).toBe(200);
    await expect(image).toHaveCount(0);
    await expect(gallery.getByText(item.file_name, { exact: true })).toHaveCount(0);
    expect(await cookieState()).toEqual({ probe: true, marked: true, credentials: 1 });
    await denied(gallery, display, 401);
    await denied(gallery, display.split('?')[0], 401);

    // Let Chromium expire only the short-lived probe. The server-issued
    // credential and denial marker must still be present on the next check.
    await expect.poll(cookieState, { timeout: 10000 }).toEqual({
      probe: false,
      marked: true,
      credentials: 1,
    });
    await Promise.all([check(form), link(form, 'Check current session').click()]);
    await checkHiddenAlbum(gallery, album, item, display, 401);
    await Promise.all([check(gallery), gallery.goto(detail)]);
    await expect(image).toHaveCount(0);
    await expect(gallery.getByText(item.file_name, { exact: true })).toHaveCount(0);
    expect(writes).toEqual(['/api/v2/auth/login']);
    console.log(
      `PASS (${device}): conflict marker kept gallery and media blocked after probe expiry`,
    );
  } finally {
    await context.close();
  }
}

async function checkLoginReplacement(reader, readerPassword, ownerPassword, album, items) {
  const page = await newPage();
  await page.clock.install();
  const replace = async (username, privateLabel) => {
    expect(await page.evaluate(() => document.visibilityState)).toBe('visible');
    const before = await get(page, '/auth/me');
    expect(before.username).toBe(username);
    await expect(page.locator('main')).toContainText(privateLabel);
    await signInWithoutHint(page, 'owner', ownerPassword);
    const unexpected = [];
    const track = (request) => {
      const path = new URL(request.url()).pathname;
      if (path.startsWith('/api/v2/') && path !== '/api/v2/auth/me') {
        unexpected.push([request.method(), path]);
      }
    };
    page.on('request', track);
    const poll = page.waitForResponse((res) => res.url() === `${origin}/api/v2/auth/me`);
    await page.clock.fastForward(60_000);
    const response = await poll;
    expect(response.status()).toBe(200);
    const current = await response.json();
    expect(current.username).toBe('owner');
    expect(current.session_id).not.toBe(before.session_id);
    const closed = async () => {
      await expect(page.getByRole('alert')).toContainText('The current account changed');
      await expect(page.locator('main')).not.toContainText(privateLabel);
      await expect(page.locator('.gallery-preview img')).toHaveCount(0);
      await expect(page.getByRole('alertdialog')).toHaveCount(0);
      expect(unexpected).toEqual([]);
    };
    await closed();
    // Recreate the document with a fresh query cache. Only the session read
    // should run, even though the replacement can access the resource.
    const [recheck] = await Promise.all([
      page.waitForResponse(`${origin}/api/v2/auth/me`),
      page.reload(),
    ]);
    expect(recheck.status()).toBe(200);
    expect((await recheck.json()).session_id).toBe(current.session_id);
    await closed();
    page.off('request', track);
    await link(page, 'Check current session').click();
    await expect(page.getByText('Signed in as owner')).toBeVisible();
  };

  try {
    await login(page, reader.username, readerPassword);
    const last = device === 'Pixel 7' ? 'oriented.jpg' : 'first.png';
    const ordered = items.at(-1).file_name === last ? items : [...items].reverse();
    const display = (await browse(page, album, ordered)).at(-1);
    await checkPreviewTab(page, ordered.at(-1), display, reader, readerPassword);
    await replace(reader.username, last);
    await denied(page, display, 404);
    expect(
      await page.evaluate(async (url) => (await fetch(url)).status, display.split('?')[0]),
    ).toBe(200);

    await link(page, 'Accounts').click();
    await link(page, `View account ${reader.username}`).click();
    await button(page, 'Disable account').click();
    await expect(page.getByRole('alertdialog')).toContainText(reader.id);
    await replace('owner', reader.id);
    expect(await get(page, `/admin/users/${reader.id}`)).toMatchObject({ active: true });
    await logout(page);
    console.log(
      `PASS (${device}): session replacement on a decoded image and an open confirmation`,
    );
  } finally {
    await page.context().close();
  }
}

async function setAccountActive(admin, reader, active) {
  const action = active ? 'Enable' : 'Disable';
  await button(admin, `${action} account`).click();
  const dialog = admin.getByRole('alertdialog', { name: `${action} this account?` });
  await expect(dialog).toContainText(reader.id);
  const result = await submit(
    admin,
    `Confirm ${action.toLowerCase()}`,
    `/admin/users/${reader.id}`,
    200,
    'PATCH',
  );
  expect(result).toMatchObject({ id: reader.id, active, download_original: false });
  await expect(admin.getByText(active ? /Account enabled/ : /Account disabled/)).toBeVisible();
}

const galleryLabels = {
  en: {
    language: 'Language',
    albums: 'Albums',
    sort: 'Sort albums',
    open: (file) => `View ${file} details`,
    preview: (file) => `Preview of ${file}`,
    details: 'Media details',
    back: 'Back to album',
  },
  'zh-TW': {
    language: '語言',
    account: '帳號安全',
    shortcut: '開啟我的相簿',
    albums: '相簿',
    sort: '相簿排序',
    open: (file) => `檢視 ${file} 的詳細資料`,
    preview: (file) => `${file} 的預覽`,
    details: '媒體詳細資料',
    back: '返回相簿',
  },
  'zh-CN': {
    language: '语言',
    account: '账号安全',
    shortcut: '打开我的相册',
    albums: '相册',
    sort: '相册排序',
    open: (file) => `查看 ${file} 的详情`,
    preview: (file) => `${file} 的预览`,
    details: '媒体详情',
    back: '返回相册',
  },
};

async function fitsViewport(page) {
  const [content, width] = await page.evaluate(() => [
    document.documentElement.scrollWidth,
    innerWidth,
  ]);
  expect(content, new URL(page.url()).pathname).toBeLessThanOrEqual(width);
}

const thumbnailSize = (item) => (item.file_name === 'first.png' ? [320, 160] : [7, 12]);

async function editAlbum(page, album, items) {
  // Change the automatic cover to the other valid image, regardless of initial ID order.
  const next = items.find((item) => item.id !== album.cover_media_id);
  const title = '海邊旅行 & Family';
  const mobile = device === 'Pixel 7';
  const locale = mobile ? 'zh-CN' : 'zh-TW';
  const labels = mobile
    ? ['编辑相册名称', '相册显示名称', '编辑封面', '相册封面', '保存封面']
    : ['編輯相簿名稱', '相簿顯示名稱', '編輯封面', '相簿封面', '儲存封面'];
  const [rename, name, edit, cover, save] = labels;
  const path = `/admin/albums/${album.id}`;
  let originals = 0;
  const track = (request) => {
    if (new URL(request.url()).pathname.endsWith('/original')) originals++;
  };
  page.on('request', track);
  await page.goto(`/albums/${album.id}`);
  await expect(page.getByRole('heading', { name: album.title, exact: true })).toBeVisible();
  await selectLanguage(page, 'en', locale);
  await button(page, rename).press('Enter');
  const field = page.getByRole('textbox', { name });
  await expect(field).toHaveValue(album.title);
  await field.fill(title);
  await fitsViewport(page);
  await field.press('Enter');
  await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible();
  await button(page, edit).press('Enter');
  const picker = page.getByRole('combobox', { name: cover });
  await expect(button(page, save)).toBeDisabled();
  await picker.selectOption(`image:${next.id}`);
  const image = await decoded(page.locator('.album-cover-choice img'), thumbnailSize(next));
  const variants = await get(page, `/media/${next.id}/variants`);
  const thumb = variants.items.find((item) => item.preset_key === 'thumb_320');
  expect(thumb).toMatchObject({ mime: 'image/webp', revision_id: next.revision });
  expect(image.origin).toBe(origin);
  expect(image.pathname).toBe(thumb.content_url);
  expect(image.searchParams.get('expected_revision_id')).toBe(next.revision);
  await fitsViewport(page);
  await button(page, save).press('Enter');
  await expect(button(page, edit)).toBeEnabled();
  await page.reload();
  await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible();
  expect(await get(page, path)).toMatchObject({
    source_name: album.title,
    display_name: title,
    cover_override_id: next.id,
    cover_media_id: next.id,
  });
  const updated = await get(page, `/albums/${album.id}`);
  expect(updated).toMatchObject({ id: album.id, title, cover_media_id: next.id });
  await selectLanguage(page, locale, 'en');
  page.off('request', track);
  expect(originals).toBe(0);
  return { updated, thumbnail: image.pathname, bound: image.href };
}

async function browse(page, album, items, locale = 'en') {
  const labels = galleryLabels[locale];
  const open = async (target) => {
    if (locale === 'en') return target.click();
    await target.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('main')).toBeFocused();
  };
  const user = await get(page, '/auth/me');
  if (labels.shortcut) {
    await link(page, labels.account).click();
    await expect(link(page, labels.shortcut)).toBeVisible();
    await expect(page.locator('a[href^="/admin/"]')).toHaveCount(0);
    await fitsViewport(page);
  }
  await open(link(page, labels.shortcut ?? labels.albums));
  await expect(page.getByRole('heading', { name: labels.albums, exact: true })).toBeVisible();
  await expect(page.getByRole('combobox', { name: labels.sort })).toBeVisible();
  const cover = page.locator('.gallery-grid').getByRole('link', { name: album.title });
  await expect(cover.locator('strong')).toHaveText(album.title);
  const coverItem = items.find((item) => item.id === album.cover_media_id);
  expect(coverItem).toBeDefined();
  const coverURL = await decoded(cover.locator('img'), thumbnailSize(coverItem));
  await fitsViewport(page);
  await open(cover);
  await expect(page.getByRole('heading', { name: album.title, exact: true })).toBeVisible();
  if (user.role !== 'admin') {
    await expect(page.locator('.album-actions')).toHaveCount(0);
  }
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
    const card = link(page, labels.open(item.file_name));
    // Off-screen cards do not mount their lazy preview image until approached.
    await card.scrollIntoViewIfNeeded();
    check(await decoded(card.locator('img'), thumbnailSize(item)), 'thumb_320');
    await fitsViewport(page);
    await open(card);
    const image = page.getByRole('img', { name: labels.preview(item.file_name), exact: true });
    check(
      await decoded(image, item.file_name === 'first.png' ? [480, 240] : [7, 12]),
      'display_1920',
    );
    await expect(page.getByRole('heading', { name: labels.details, exact: true })).toBeVisible();
    await fitsViewport(page);
    if (item !== items.at(-1)) {
      if (locale === 'en') await page.goto(`/albums/${album.id}`);
      else await open(link(page, labels.back));
    }
  }
  return paths;
}

async function selectLanguage(page, current, locale) {
  await page.getByRole('combobox', { name: galleryLabels[current].language }).selectOption(locale);
  await expect(page.locator('html')).toHaveAttribute('lang', locale);
}

async function browseChinese(page, album, items, paths) {
  if (device === 'Pixel 7') await page.setViewportSize({ width: 320, height: 640 });
  let current = 'en';
  for (const locale of ['zh-TW', 'zh-CN']) {
    await selectLanguage(page, current, locale);
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('lang', locale);
    if (device === 'Pixel 7') expect(await page.evaluate(() => innerWidth)).toBe(320);
    expect(await browse(page, album, items, locale)).toEqual(paths);
    current = locale;
  }
  await selectLanguage(page, current, 'en');
  if (device === 'Pixel 7') await page.setViewportSize(devices[device].viewport);
  console.log(`PASS (${device}): zh-TW and zh-CN gallery navigation, focus and protected images`);
}

async function browsePages(page) {
  const titles = page.locator('.gallery-grid strong');
  const first = Array.from({ length: 30 }, (_, i) => `Album ${String(i + 1).padStart(2, '0')}`);
  const sort = page.getByRole('combobox', { name: 'Sort albums' });
  await link(page, 'Albums').click();
  await sort.selectOption('name_asc');
  await expect(page).toHaveURL(`${origin}/albums?sort=name_asc`);
  await expect(titles).toHaveText(first);
  const png = page.locator('.gallery-grid').getByRole('link', { name: /Album 01/ });
  await decoded(png.locator('img'), [11, 7]);

  const next = link(page, 'Next page');
  const nextPage = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return url.pathname === '/api/v2/albums' && url.searchParams.has('cursor');
  });
  await next.focus();
  await page.keyboard.press('Enter');
  const response = await nextPage;
  expect(response.status()).toBe(200);
  const request = new URL(response.url());
  expect(request.searchParams.get('limit')).toBe('30');
  expect(request.searchParams.get('sort')).toBe('name_asc');
  const result = await response.json();
  expect(result).toMatchObject({ has_more: false, next_cursor: null });
  expect(result.items.map((album) => album.title)).toEqual(['Album 31']);
  await expect(titles).toHaveText(['Album 31']);
  await expect(page.getByRole('main')).toBeFocused();
  await expect(next).toHaveCount(0);
  const lastPage = new URL(page.url());
  expect(lastPage.searchParams.get('cursor')).toBe(request.searchParams.get('cursor'));
  await expect(sort).toHaveValue('name_asc');
  const last = page.locator('.gallery-grid').getByRole('link', { name: /Album 31/ });
  const cover = await decoded(last.locator('img'), [7, 12]);
  await last.click();
  const card = link(page, 'View oriented.jpg details');
  await card.scrollIntoViewIfNeeded();
  expect((await decoded(card.locator('img'), [7, 12])).href).toBe(cover.href);
  await card.click();
  const display = await decoded(
    page.getByRole('img', { name: 'Preview of oriented.jpg' }),
    [7, 12],
  );
  expect(display.pathname).not.toBe(cover.pathname);
  // Reload the nested route before following the saved album and list links.
  await page.reload();
  const reloaded = await decoded(
    page.getByRole('img', { name: 'Preview of oriented.jpg' }),
    [7, 12],
  );
  expect(reloaded.href).toBe(display.href);
  await link(page, 'Back to album').click();
  expect((await decoded(card.locator('img'), [7, 12])).href).toBe(cover.href);
  await link(page, 'Back to albums').click();
  await expect(page).toHaveURL(lastPage.href);
  await expect(titles).toHaveText(['Album 31']);
  expect((await decoded(last.locator('img'), [7, 12])).href).toBe(cover.href);
  await link(page, 'First page').click();
  await expect(page).toHaveURL(`${origin}/albums?sort=name_asc`);
  await expect(titles).toHaveText(first);
  await decoded(png.locator('img'), [11, 7]);
  await logout(page);
  expect(await page.evaluate(async (url) => (await fetch(url)).status, response.url())).toBe(401);
  for (const url of [cover, display]) await denied(page, url.pathname + url.search, 401);
  expect(errors).toEqual([]);
  console.log(`PASS (${device}): 31 albums, sorted pages, JPEG return path and post-logout denial`);
}

async function checkStorageFailure(admin) {
  const failed = (await get(admin, '/admin/jobs?status=failed')).items;
  expect(failed).toHaveLength(4);
  expect(failed.every((job) => job.kind === 'variant_still' && job.error_code === 'IO_ERROR')).toBe(
    true,
  );
  const writes = [];
  admin.on('request', (request) => {
    if (!['GET', 'HEAD'].includes(request.method())) writes.push(new URL(request.url()).pathname);
  });
  await link(admin, 'Jobs').click();
  await admin.getByRole('combobox', { name: 'Status' }).selectOption('failed');
  await link(admin, `View job ${failed[0].id}`).click();
  const summary = admin.getByRole('region', { name: `Image preview ${failed[0].id}` });
  await expect(summary).toContainText('IO_ERROR');
  await expect(summary).toContainText('Keep originals read-only');
  await expect(summary).toContainText('request a full scan');
  await fitsViewport(admin);
  await link(admin, 'Review sources').focus();
  await admin.keyboard.press('Enter');
  await expect(admin).toHaveURL(`${origin}/admin/sources`);
  await expect(admin.getByRole('main')).toBeFocused();
  await expect(link(admin, 'Register source')).toBeVisible();
  expect(writes).toEqual([]);
  await logout(admin);
  expect(errors).toEqual([]);
  console.log(
    `PASS (${device}): successful scan, four failed previews and read-only recovery guidance`,
  );
}

const setupLabels = {
  en: {
    name: 'Library name',
    create: 'Create library',
    created: 'Created library Browser gallery.',
    root: 'Declared source',
    library: 'Active library',
    register: 'Register source',
    details: 'View source details',
    scan: 'Start full scan',
  },
  'zh-TW': {
    guide: '設定第一本相簿',
    source: '在圖庫中註冊來源',
    name: '圖庫名稱',
    create: '建立圖庫',
    created: '已建立圖庫 Browser gallery。',
    root: '已宣告的來源',
    library: '啟用的圖庫',
    register: '註冊來源',
    details: '查看來源詳情',
    scan: '開始完整掃描',
    job: '查看掃描工作',
  },
  'zh-CN': {
    guide: '设置第一个相册',
    source: '在图库中注册来源',
    name: '图库名称',
    create: '创建图库',
    created: '已创建图库 Browser gallery。',
    root: '已声明的来源',
    library: '启用的图库',
    register: '注册来源',
    details: '查看来源详情',
    scan: '开始完整扫描',
    job: '查看扫描任务',
  },
};

async function startFirstScan(admin) {
  // The failure and pagination drills retain the English navigation path.
  const locale = mixed || pages || storageFailure ? 'en' : device === 'Pixel 7' ? 'zh-CN' : 'zh-TW';
  const labels = setupLabels[locale];
  const shortcut = async (name) => {
    const guide = admin.locator('details').filter({ hasText: labels.guide });
    await guide.locator('summary').press('Enter');
    await expect(guide.getByRole('link')).toHaveCount(4);
    await fitsViewport(admin);
    await link(guide, name).press('Enter');
    await expect(admin.getByRole('main')).toBeFocused();
  };
  if (labels.guide) {
    await selectLanguage(admin, 'en', locale);
    await shortcut(labels.create);
  } else await link(admin, 'Libraries').click();
  await admin.getByLabel(labels.name).fill('Browser gallery');
  await fitsViewport(admin);
  const library = await submit(admin, labels.create, '/admin/libraries');
  await expect(admin.getByText(labels.created)).toBeVisible();
  if (labels.guide) {
    await link(admin, galleryLabels[locale].account).click();
    await shortcut(labels.source);
  } else {
    await link(admin, 'Sources').click();
    await link(admin, labels.register).click();
  }
  await admin.getByLabel(labels.root).selectOption('fixture');
  await admin.getByLabel(labels.library).selectOption(library.id);
  await fitsViewport(admin);
  await submit(admin, labels.register, '/admin/sources');
  await link(admin, labels.details).click();
  const scan = await submit(admin, labels.scan, '/admin/scans', 202);
  if (labels.guide) {
    await expect(link(admin, labels.job)).toBeVisible();
    await fitsViewport(admin);
    await selectLanguage(admin, locale, 'en');
    console.log(
      `PASS (${device}): ${locale} setup shortcuts, library, source and full scan request`,
    );
  }
  return { library, scan };
}

async function waitForPreviewJobs(page, count) {
  await expect
    .poll(
      async () => {
        const jobs = await get(page, '/admin/jobs?limit=100');
        return jobs.items.filter((j) => j.kind === 'variant_still').map((j) => j.status);
      },
      { timeout: pages ? 45000 : 15000 },
    )
    .toEqual(Array(count).fill(storageFailure ? 'failed' : 'succeeded'));
}

async function checkScanUpdates(page) {
  let originals = 0;
  page.on('request', (request) => {
    if (new URL(request.url()).pathname.endsWith('/original')) originals++;
  });
  const [source] = (await get(page, '/search/sources')).items;
  const sourcePath = `/admin/sources/${source.id}`;
  const initial = await get(page, sourcePath);
  expect(initial.scan_generation).toBe(1);
  expect(initial.last_full_scan_at).toBeTruthy();
  const albums = (await get(page, '/albums')).items;
  expect(albums.map((a) => a.title).sort()).toEqual(['Album', 'Sibling']);
  const target = albums.find((a) => a.title === 'Album');
  const sibling = albums.find((a) => a.title === 'Sibling');
  const media = async (album) => (await get(page, `/albums/${album.id}/media`)).items;
  const first = await media(target);
  const other = await media(sibling);
  expect(first.map((m) => m.file_name)).toEqual(['first.png']);
  expect(other.map((m) => m.file_name)).toEqual(['oriented.jpg']);

  const scan = async (label, kind, id, generation) => {
    const reply = page.waitForResponse(
      (res) => res.request().method() === 'POST' && res.url() === `${origin}/api/v2/admin/scans`,
    );
    await button(page, label).press('Enter');
    const response = await reply;
    expect(response.status()).toBe(202);
    expect(response.request().postDataJSON()).toEqual({ mode: 'incremental', [`${kind}_id`]: id });
    const job = await response.json();
    expect(job.resource_key).toBe(`${kind}:${id}`);
    await expect(link(page, 'View scan job')).toHaveAttribute(
      'href',
      `/admin/jobs/${job.id}/details`,
    );
    await expect
      .poll(async () => (await get(page, `/admin/jobs/${job.id}`)).status, { timeout: 15000 })
      .toBe('succeeded');
    await waitForPreviewJobs(page, 2 * (generation + 1));
    expect(await get(page, sourcePath)).toMatchObject({
      scan_generation: generation,
      last_full_scan_at: initial.last_full_scan_at,
    });
  };
  const preview = async (album, item, size) => {
    await page.goto(`/albums/${album.id}`);
    const card = link(page, galleryLabels.en.open(item.file_name));
    await card.scrollIntoViewIfNeeded();
    const thumb = await decoded(card.locator('img'), size);
    await fitsViewport(page);
    await card.press('Enter');
    const display = await decoded(
      page.getByRole('img', { name: galleryLabels.en.preview(item.file_name) }),
      size,
    );
    const variants = (await get(page, `/media/${item.id}/variants`)).items;
    for (const [url, preset] of [
      [thumb, 'thumb_320'],
      [display, 'display_1920'],
    ]) {
      expect(url.origin).toBe(origin);
      expect(url.searchParams.get('expected_revision_id')).toBe(item.revision);
      expect(variants.find((v) => v.preset_key === preset)).toMatchObject({
        revision_id: item.revision,
        content_url: url.pathname,
        mime: 'image/webp',
      });
    }
    await checkDisplayHeaders(page, display.href);
    return display.href;
  };

  await page.goto(`/albums/${target.id}`);
  await scan('Scan this album', 'album', target.id, 2);
  const updated = await media(target);
  expect(updated).toHaveLength(2);
  expect(updated).toContainEqual(first[0]);
  expect(await media(sibling)).toEqual(other);
  expect((await get(page, '/media?filename_contains=outside.png')).items).toEqual([]);
  const inside = await preview(
    target,
    updated.find((m) => m.file_name === 'inside.png'),
    [17, 9],
  );

  await page.goto(`${sourcePath}/details`);
  const mode = page.getByRole('combobox', { name: 'Scan mode' });
  await expect(mode).toHaveValue('full');
  await mode.selectOption('incremental');
  await scan('Start incremental scan', 'source', source.id, 3);
  const expanded = await media(sibling);
  expect(expanded).toHaveLength(2);
  expect(expanded).toContainEqual(other[0]);
  expect(await media(target)).toEqual(updated);
  const outside = await preview(
    sibling,
    expanded.find((m) => m.file_name === 'outside.png'),
    [23, 9],
  );
  await checkDisplayHeaders(page, inside);
  await logout(page);
  await denied(page, inside, 401);
  await denied(page, outside, 401);
  expect(originals).toBe(0);
  expect(errors).toEqual([]);
  console.log(
    `PASS (${device}): full, album-only and incremental scans, sibling isolation and protected previews`,
  );
}

async function run() {
  let admin = await newPage();
  await login(admin, 'owner', password);
  if (scanPhase === 'update') return checkScanUpdates(admin);
  const { library, scan } = await startFirstScan(admin);
  await expect
    .poll(async () => (await get(admin, `/admin/jobs/${scan.id}`)).status, { timeout: 15000 })
    .toBe(mixed ? 'failed' : 'succeeded');
  await link(admin, 'View scan job').click();
  const summary = admin.getByRole('region', { name: `Scan ${scan.id}` });
  await expect(
    summary.getByText(mixed ? 'Failed' : 'Succeeded', { exact: true }).first(),
  ).toBeVisible();
  if (mixed) {
    const result = await get(admin, `/admin/jobs/${scan.id}`);
    expect(result).toMatchObject({ failed: 2, total_known: true, done: result.total });
    await link(admin, 'View scan diagnostics').focus();
    await admin.keyboard.press('Enter');
    await expect(admin.getByRole('heading', { name: 'Scan diagnostics' })).toBeFocused();
    const issues = admin.getByRole('region', { name: 'Scan diagnostics' }).getByRole('listitem');
    await expect(issues).toHaveCount(2);
    await expect(issues.filter({ hasText: 'Album/broken.jpg' })).toContainText('INVALID_MEDIA');
    await expect(issues.filter({ hasText: 'Album/unsupported.tiff' })).toContainText(
      'CODEC_UNAVAILABLE',
    );
  }
  await waitForPreviewJobs(admin, pages ? 62 : 4);
  if (scanPhase === 'full') {
    await logout(admin);
    expect(errors).toEqual([]);
    return;
  }
  if (storageFailure) return checkStorageFailure(admin);
  if (pages) return browsePages(admin);
  let [album] = (await get(admin, '/albums')).items;
  const media = await get(admin, `/albums/${album.id}/media`);
  const expected = ['first.png', 'oriented.jpg'];
  const items = media.items.filter((item) => expected.includes(item.file_name));
  expect(items.map((item) => item.file_name).sort()).toEqual(expected);
  expect(items.map((item) => item.id)).toContain(album.cover_media_id);
  const rejected = media.items.filter((item) => !expected.includes(item.file_name));
  expect(rejected.map((item) => item.file_name).sort()).toEqual(
    mixed ? ['broken.jpg', 'unsupported.tiff'] : [],
  );
  for (const item of rejected) {
    expect((await get(admin, `/media/${item.id}/variants`)).items).toEqual([]);
  }
  const preview = (await browse(admin, album, items)).at(-1);
  const unbound = preview.split('?')[0];
  await checkStaleOwnerForm(admin, album, items.at(-1), preview);
  const other = await newPage();
  await login(other, 'owner', password);
  expect(await other.evaluate(async (url) => (await fetch(url)).status, unbound)).toBe(200);
  const updated = await changePassword(admin, password);
  await denied(other, unbound, 401);
  await other.context().close();
  await logout(admin);
  // Hand the signed-out browser to the reader. Manage grants from a separate browser.
  const regular = admin;
  admin = await newPage();
  await login(admin, 'owner', updated);
  await link(admin, 'Accounts').click();
  await link(admin, 'Create account').click();
  const secret = randomBytes(24).toString('base64url');
  await admin.getByLabel('Username', { exact: true }).fill('reader');
  await admin.getByLabel('Account password', { exact: true }).fill(secret);
  await admin.getByLabel('Confirm account password').fill(secret);
  const reader = await submit(admin, 'Create account', '/admin/users');
  await login(regular, 'reader', secret);
  await expect(regular.getByText('Signed in as reader')).toBeVisible();
  await expect(link(regular, 'Accounts')).toHaveCount(0);
  expect((await get(regular, '/albums')).items).toEqual([]);
  await checkHiddenAlbum(regular, album, items.at(-1), preview, 404);
  const edited = await editAlbum(admin, album, items);
  album = edited.updated;
  const search = async () =>
    (await get(regular, `/albums?title_contains=${encodeURIComponent('海邊')}`)).items;
  expect(await search()).toEqual([]);
  await denied(regular, edited.thumbnail, 404);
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
  await denied(regular, edited.bound, 404);
  expect(await search()).toMatchObject([
    { id: album.id, title: album.title, cover_media_id: album.cover_media_id },
  ]);
  const paths = await browse(regular, album, items);
  expect(paths.filter((path) => path.split('?')[0] === edited.thumbnail)).toHaveLength(2);
  console.log(
    `PASS (${device}): edited title search and decoded reader cover matched the administrator's selection`,
  );
  await checkDisplayHeaders(regular, paths.at(-1));
  expect(paths.at(-1).split('?')[0]).toBe(unbound);
  console.log(
    `PASS (${device}): signed-out owner browser denied private reads before reader grant, then decoded the same display`,
  );
  if (mixed) {
    const status = await regular.evaluate(
      async (url) => (await fetch(url)).status,
      `/api/v2/admin/jobs/${scan.id}/issues`,
    );
    expect(status).toBe(403);
  }
  await retryMissingDisplay(regular, items.at(-1), paths.at(-1));
  if (!mixed) {
    await checkReaderRevocation(regular, reader, secret, items.at(-1), paths.at(-1));
    await checkLoginConflict(reader, secret, regular.url(), album, items.at(-1), paths.at(-1));
    await browseChinese(regular, album, items, paths);
    await checkLoginReplacement(reader, secret, updated, album, items);
  }
  const original = `/api/v2/media/${items[0].id}/original`;
  await denied(regular, original, 404);

  const before = await get(regular, '/auth/me');
  await link(admin, 'Accounts').click();
  await link(admin, `View account ${reader.username}`).click();
  await setAccountActive(admin, reader, false);
  const oldSessionDenied = async () => {
    for (const path of new Set(paths)) await denied(regular, path, 401);
    await denied(regular, unbound, 401);
    await denied(regular, original, 401);
  };
  await oldSessionDenied();
  await regular.reload();
  await expect(regular.getByRole('heading', { name: 'Sign in' })).toBeVisible();
  await expect(regular.locator('.gallery-preview img')).toHaveCount(0);
  await setAccountActive(admin, reader, true);
  await oldSessionDenied();

  await login(regular, reader.username, secret);
  const after = await get(regular, '/auth/me');
  expect(after.id).toBe(reader.id);
  expect(after.session_id).not.toBe(before.session_id);
  expect(after.scope_id).not.toBe(before.scope_id);
  for (const path of new Set(paths)) await denied(regular, path, 404);
  const restoredPaths = await browse(regular, album, items);
  await denied(regular, original, 404);

  await link(admin, 'Groups').click();
  await link(admin, 'Set up access').click();
  await admin.getByLabel('Permission group').selectOption(group.id);
  await admin.getByLabel('Active library').selectOption(library.id);
  await button(admin, 'Remove group library access').click();
  await submit(admin, 'Remove library grant', policy, 200, 'PUT');
  for (const path of new Set(restoredPaths)) await denied(regular, path, 404);
  await denied(regular, edited.thumbnail, 404);
  expect(await search()).toEqual([]);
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
    `PASS (${device}): setup, ${mixed ? 'mixed scan diagnostics' : 'clean scan'}, decoded cover/thumbnail/display, missing WebP recovery, password rotation, logout, account disable/reactivation, grants and revocation`,
  );
}

// Compose launches this in separate browser processes on either side of recreation.
// Start both phases from a fresh login. Use the scanned folder name, not an
// injected title, and check that it does not match either file's basename.
async function searchCollectionAlbum(page, card) {
  const title = 'Summer 旅行 %_&+';
  const reader = await get(page, '/auth/me');
  const sources = await get(page, '/search/sources');
  expect(sources.items).toHaveLength(1);
  const [source] = sources.items;
  expect(source.example_title).toBe(title);
  const search = async (kind) => {
    await link(page, 'Search').press('Enter');
    await page.getByRole('combobox', { name: 'Search in' }).selectOption(kind);
    await page.getByRole('checkbox', { name: 'Filter by source' }).check();
    await page.getByRole('combobox', { name: 'Source', exact: true }).selectOption(source.id);
  };
  const submitText = async (text) => {
    const input = page.getByRole('searchbox');
    await input.fill(text);
    const response = page.waitForResponse((res) => {
      const url = new URL(res.url());
      return (
        url.searchParams.get('title_contains') === text ||
        url.searchParams.get('filename_contains') === text
      );
    });
    await input.press('Enter');
    const result = await response;
    expect(result.status()).toBe(200);
    const query = new URL(result.url()).searchParams;
    expect(query.get('source_id')).toBe(source.id);
    if (query.has('filename_contains')) expect(query.get('kind')).toBe('image');
    expect(new URL(page.url()).search).toBe('');
  };

  await search('files');
  await page.getByRole('combobox', { name: 'Media type' }).selectOption('image');
  await submitText('旅行');
  await expect(page.getByText('No matching files.')).toBeVisible();
  const file = collections === 'edit' ? 'first.png' : 'oriented.jpg';
  await submitText(file.toUpperCase());
  const item = link(page, galleryLabels.en.open(file));
  const size = file === 'first.png' ? [12, 7] : [7, 12];
  const thumb = await decoded(item.locator('img'), size);
  await item.press('Enter');
  const display = await decoded(
    page.getByRole('img', { name: galleryLabels.en.preview(file) }),
    size,
  );
  const media = await get(page, `/albums/${albumID}/media`);
  const match = media.items.find((entry) => entry.file_name === file);
  const variants = await get(page, `/media/${match.id}/variants`);
  for (const [url, preset] of [
    [thumb, 'thumb_320'],
    [display, 'display_1920'],
  ]) {
    expect(url.origin).toBe(origin);
    expect(url.pathname).toBe(variants.items.find((v) => v.preset_key === preset).content_url);
    expect(url.searchParams.get('expected_user_id')).toBe(reader.id);
    expect(url.searchParams.get('expected_scope_id')).toBe(reader.scope_id);
    expect(url.searchParams.get('expected_revision_id')).toBe(match.revision);
  }

  await search('albums');
  for (const term of ['ＳＵＭＭＥＲ', '旅行 %_&+']) {
    await submitText(term);
    await expect(card).toContainText(title);
    await expect(page.locator('a.gallery-card')).toHaveCount(1);
    await fitsViewport(page);
  }
  await card.press('Enter');
  await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible();
  return display.pathname + display.search;
}

async function collectionFlow() {
  const page = await newPage();
  await login(page, username, password);
  const draft = 'Weekend';
  const retained = '旅行 & Family';
  const name = page.getByRole('textbox', { name: 'Collection name' });
  const card = page.locator(`a.gallery-card[href="/albums/${albumID}"]`);
  const current = (label) => page.getByText(`Current collection: ${label}`, { exact: true });
  const open = async (label) => {
    await link(page, label).press('Enter');
    await expect(page.getByRole('heading', { name: label, exact: true })).toBeVisible();
  };
  const move = async (label) => {
    await button(page, 'Move favorite').click();
    await page.getByRole('combobox', { name: 'Destination' }).selectOption({ label });
    await button(page, 'Save move').press('Enter');
    await expect(current(label)).toBeVisible();
  };
  let originals = 0;
  page.on('request', (request) => {
    if (new URL(request.url()).pathname.endsWith('/original')) originals++;
  });
  await link(page, 'Albums').click();
  const display = await searchCollectionAlbum(page, card);
  if (collections === 'edit') {
    await expect(page.getByRole('radio', { name: 'No rating' })).toBeChecked();
    for (const stars of [2, 4]) {
      await page.getByRole('radio', { name: `${stars} stars` }).check();
      await button(page, 'Save rating').click();
      await expect(page.getByText(`Average rating: ${stars} of 5`)).toBeVisible();
    }
    await button(page, 'Add to favorites').click();
    await expect(current('Unfiled')).toBeVisible();
    await open('Collections');
    for (const label of [draft, 'Family']) {
      await name.fill(label);
      await button(page, 'Create collection').click();
      await expect(link(page, label)).toBeVisible();
    }
    await open('Unfiled favorites');
    await card.click();
    await move(draft);
    await open('Collections');
    await open(draft);
    await expect(card).toBeVisible();
    await button(page, 'Delete collection').click();
    const dialog = page.getByRole('alertdialog');
    await expect(button(dialog, 'Review deletion')).toBeDisabled();
    await dialog.getByRole('radio', { name: 'Keep favorites as unfiled' }).check();
    await button(dialog, 'Review deletion').click();
    await button(dialog, 'Delete and keep favorites').press('Enter');
    await open('Unfiled favorites');
    await card.click();
    await expect(current('Unfiled')).toBeVisible();
    await move('Family');
    await open('Collections');
    await open('Family');
    await button(page, 'Rename collection').click();
    await name.fill(retained);
    await button(page, 'Save name').click();
    await expect(page.getByRole('heading', { name: retained, exact: true })).toBeVisible();
  } else {
    expect(collections).toBe('verify');
    await open('Collections');
    await expect(link(page, retained)).toBeVisible();
    await expect(link(page, draft)).toHaveCount(0);
    await open(retained);
  }
  const album = await get(page, `/albums/${albumID}`);
  const media = await get(page, `/albums/${albumID}/media`);
  const cover = media.items.find((item) => item.id === album.cover_media_id);
  const url = await decoded(
    card.locator('img'),
    cover.file_name === 'first.png' ? [12, 7] : [7, 12],
  );
  const variants = await get(page, `/media/${cover.id}/variants`);
  expect(url.pathname).toBe(
    variants.items.find((item) => item.preset_key === 'thumb_320').content_url,
  );
  await card.click();
  await expect(current(retained)).toBeVisible();
  await expect(page.getByRole('radio', { name: '4 stars' })).toBeChecked();
  await expect(page.getByText('Average rating: 4 of 5')).toBeVisible();
  await fitsViewport(page);
  await logout(page);
  await denied(page, url.pathname + url.search, 401);
  await denied(page, display, 401);
  expect(originals).toBe(0);
  expect(errors).toEqual([]);
}

try {
  if (collections) await collectionFlow();
  else await run();
} finally {
  await browser.close();
}
