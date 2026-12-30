import { expect, isSessionCookie, signIn as login, test } from './fixtures';
import type { Account } from './fixtures';
import type { BrowserContext, Page } from '@playwright/test';

async function submitPassword(page: Page, current: string, next: string) {
  await page.getByLabel('Current password', { exact: true }).fill(current);
  await page.getByLabel('New password', { exact: true }).fill(next);
  await page.getByLabel('Confirm new password', { exact: true }).fill(next);
  await page.getByRole('button', { name: 'Change password', exact: true }).click();
}

async function updatePassword(page: Page, current: string, next: string) {
  await submitPassword(page, current, next);
  await expect(
    page.getByText('Password changed. Other sessions have been signed out.'),
  ).toBeVisible();
}

test('HTTPS login, session revocation, password rotation, and logout work together', async ({
  page,
  context,
  browser,
  account,
}, testInfo) => {
  const violations: string[] = [];
  page.on('pageerror', (error) => violations.push(error.message));
  page.on('console', (message) => {
    if (message.text().includes('Content Security Policy')) violations.push(message.text());
  });
  await login(page, account);
  const cookies = await context.cookies();
  const session = cookies.find(isSessionCookie);
  expect(session?.name).toMatch(/^__Host-gallerygo_session-[0-9a-f]{32}$/);
  expect(session).toMatchObject({ secure: true, httpOnly: true, sameSite: 'Lax', path: '/' });
  expect(await page.evaluate(() => document.cookie)).not.toContain(session!.value);
  const second = await browser.newContext({
    baseURL: 'https://127.0.0.1:4318',
    ignoreHTTPSErrors: true,
  });
  try {
    const otherPage = await second.newPage();
    await login(otherPage, account);
    await page.reload();
    const revoke = page.getByRole('button', { name: 'Revoke session', exact: true });
    await revoke.click();
    const dialog = page.getByRole('alertdialog');
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(revoke).toBeFocused();
    await revoke.click();
    await dialog.getByRole('button', { name: 'Revoke session', exact: true }).click();
    await expect(page.getByText('Session revoked.')).toBeVisible();
    await otherPage.reload();
    await expect(otherPage.getByRole('heading', { name: 'Sign in', exact: true })).toBeVisible();
    await login(otherPage, account);
    await updatePassword(page, account.password, account.password + '-changed');
    const after = (await context.cookies()).find(isSessionCookie);
    expect(after!.value !== session!.value).toBe(true);
    expect(after!.name !== session!.name).toBe(true);
    expect((await context.cookies()).filter(isSessionCookie).length).toBe(1);
    await otherPage.reload();
    await expect(otherPage.getByRole('heading', { name: 'Sign in', exact: true })).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath('account-security.png'), fullPage: true });
    await page.getByRole('button', { name: 'Sign out', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Sign in', exact: true })).toBeVisible();
    expect((await context.cookies()).some(isSessionCookie)).toBe(false);
    const keys = await page.evaluate(() => Object.keys(localStorage));
    expect(keys).toEqual(['gallerygo:locale']);
    expect(violations).toEqual([]);
  } finally {
    await second.close();
  }
});

test('anonymous access, validation, and translated login errors are explicit', async ({
  page,
  account,
}) => {
  await page.goto('/settings/security');
  await expect(page.getByRole('heading', { name: 'Sign in', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('alert')).toHaveCount(2);
  await page.getByRole('combobox', { name: 'Language' }).selectOption('zh-TW');
  await page.getByLabel('使用者名稱').fill(account.user.username);
  await page.getByLabel('密碼', { exact: true }).fill('an incorrect password');
  await page.getByRole('button', { name: '登入', exact: true }).click();
  await expect(page.getByText('使用者名稱或密碼不正確。')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(false);
});

test('a real HTTPS session cannot mutate without same-origin CSRF', async ({
  page,
  context,
  account,
}) => {
  await login(page, account);
  const missing = await context.request.post('/api/v2/auth/logout', {
    headers: { Origin: 'https://127.0.0.1:4318' },
  });
  expect(missing.status()).toBe(403);
  expect(await missing.json()).toMatchObject({ code: 'CSRF_REJECTED' });
  const csrf = await context.request.get('/api/v2/auth/csrf');
  const token = (await csrf.json()) as { token: string };
  const crossSite = await context.request.post('/api/v2/auth/logout', {
    headers: { Origin: 'https://untrusted.example', 'X-CSRF-Token': token.token },
  });
  expect(crossSite.status()).toBe(403);
  expect(await crossSite.json()).toMatchObject({ code: 'ORIGIN_REJECTED' });
  expect((await context.request.get('/api/v2/auth/me')).status()).toBe(200);
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Sign in', exact: true })).toBeVisible();
});

test('an uncertain login offers a fresh session check without automatically retrying', async ({
  page,
  context,
  account,
}) => {
  await page.goto('/settings/security');
  await expect(page.getByRole('heading', { name: 'Sign in', exact: true })).toBeVisible();
  let attempts = 0;
  await page.route('**/api/v2/auth/login', async (route) => {
    attempts += 1;
    await route.abort('failed');
  });
  await page.getByLabel('Username', { exact: true }).fill(account.user.username);
  await page.getByLabel('Password', { exact: true }).fill(account.password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('Sign-in could not be confirmed');
  expect(attempts).toBe(1);

  // A separate real HTTPS login models a session that exists after an uncertain
  // response; it does not claim that the intercepted browser request succeeded.
  const established = await context.request.post('/api/v2/auth/login', {
    headers: { Origin: 'https://127.0.0.1:4318' },
    data: { username: account.user.username, password: account.password },
  });
  expect(established.status()).toBe(200);
  await page.getByRole('link', { name: 'Check current session' }).click();
  await expect(page.getByRole('heading', { name: 'Account security' })).toBeVisible();
  expect(attempts).toBe(1);
});

test('an absent credential without logout confirmation does not finish sign-out', async ({
  page,
  account,
}) => {
  await login(page, account);
  let writes = 0;
  page.on('request', (request) => {
    if (request.url().endsWith('/auth/logout')) writes++;
  });
  // Model a proxy that loses the confirmation header, without changing the cookie jar.
  await page.route(
    '**/api/v2/auth/me',
    async (route) => {
      await route.fulfill({
        status: 401,
        headers: {
          'X-GalleryGo-Session-Cookie': 'absent',
          'Content-Type': 'application/problem+json',
        },
        body: JSON.stringify({ code: 'UNAUTHENTICATED' }),
      });
    },
    { times: 1 },
  );
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('We could not confirm');
  await expect(page.getByRole('heading', { name: 'Sign in', exact: true })).toHaveCount(0);
  const checked = page.waitForResponse('**/api/v2/auth/me');
  await page.getByRole('button', { name: 'Check again' }).click();
  const result = await checked;
  expect(result.status()).toBe(401);
  expect(result.headers()['x-gallerygo-logout-confirmed']).toBe('true');
  await expect(page.getByRole('heading', { name: 'Sign in', exact: true })).toBeVisible();
  expect(writes).toBe(1);
});

test('an interrupted logout check retries the read without repeating sign-out', async ({
  page,
  account,
}) => {
  await login(page, account);
  let writes = 0;
  page.on('request', (request) => {
    if (request.url().endsWith('/auth/logout')) writes++;
  });
  await page.route('**/api/v2/auth/me', (route) => route.abort('failed'), { times: 1 });
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('We could not confirm');
  await expect(page.getByRole('heading', { name: 'Sign in', exact: true })).toHaveCount(0);
  await expect(page.getByText(/Signed in as/)).toHaveCount(0);
  await page.getByRole('button', { name: 'Check again' }).click();
  await expect(page.getByRole('heading', { name: 'Sign in', exact: true })).toBeVisible();
  expect(writes).toBe(1);
});

test('a stalled session check offers a retry without assuming logout', async ({
  page,
  context,
  account,
}) => {
  const established = await context.request.post('/api/v2/auth/login', {
    headers: { Origin: 'https://127.0.0.1:4318' },
    data: { username: account.user.username, password: account.password },
  });
  expect(established.status()).toBe(200);

  let reads = 0;
  let releaseFirst!: () => void;
  const firstRead = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  await page.route('**/api/v2/auth/me', async (route) => {
    reads++;
    if (reads === 1) {
      await firstRead;
      // The page may already have aborted its request at the deadline.
      await route.abort('failed').catch(() => {});
      return;
    }
    await route.continue();
  });
  try {
    await page.clock.install();
    await page.goto('/settings/security');
    await expect(page.getByText('Loading your account…')).toBeVisible();
    await expect.poll(() => reads).toBe(1);
    await page.clock.fastForward(15_000);
    await page.clock.runFor(50);
    await page.clock.resume();
    await expect(page.getByRole('alert')).toContainText('The server could not be reached');
    await expect(page.getByRole('heading', { name: 'Sign in', exact: true })).toHaveCount(0);
    releaseFirst();
    await page.getByRole('button', { name: 'Check again' }).click();
    await expect(page.getByRole('heading', { name: 'Account security' })).toBeVisible();
    expect(reads).toBe(2);
  } finally {
    releaseFirst();
  }
});

test('login waits for the effective cookie and refuses an unannounced replacement session', async ({
  page,
  account,
  context,
}) => {
  let attempts = 0;
  let protectedReads = 0;
  page.on('request', (entry) => {
    const path = new URL(entry.url()).pathname;
    if (path === '/api/v2/auth/login') attempts++;
    if (path === '/api/v2/auth/sessions') protectedReads++;
  });
  await page.goto('/login');
  // Replace the cookie without a Web Lock or tab hint before the confirmation
  // request reaches the server. The account and scope deliberately stay equal.
  let replacement = '';
  await page.route(
    '**/api/v2/auth/me',
    async (route) => {
      const changed = await context.request.post('/api/v2/auth/login', {
        headers: { Origin: 'https://127.0.0.1:4318' },
        data: { username: account.user.username, password: account.password },
      });
      expect(changed.status()).toBe(200);
      replacement = (await changed.json()).session_id;
      const current = await context.request.get('/api/v2/auth/me');
      await route.fulfill({ response: current });
    },
    { times: 1 },
  );
  await page.getByLabel('Username', { exact: true }).fill(account.user.username);
  await page.getByLabel('Password', { exact: true }).fill(account.password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('Sign-in could not be confirmed');
  expect(replacement).toBeTruthy();
  expect(attempts).toBe(1);
  expect(protectedReads).toBe(0);
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
  await page.getByRole('link', { name: 'Check current session' }).click();
  await expect(page.getByRole('heading', { name: 'Account security' })).toBeVisible();
  expect((await (await context.request.get('/api/v2/auth/me')).json()).session_id).toBe(
    replacement,
  );
  expect(attempts).toBe(1);
});

test('password rotation checks the effective cookie before showing success', async ({
  page,
  context,
  account,
  secondAccount,
}) => {
  await login(page, account);
  let writes = 0;
  let switched = false;
  page.on('request', (entry) => {
    if (new URL(entry.url()).pathname === '/api/v2/auth/password') writes++;
  });
  await page.route('**/api/v2/auth/me', async (route) => {
    if (!writes || switched) return route.continue();
    // Replace the actual cookie after the write, without notifying the page cache.
    const changed = await context.request.post('/api/v2/auth/login', {
      headers: { Origin: 'https://127.0.0.1:4318' },
      data: { username: secondAccount.user.username, password: secondAccount.password },
    });
    expect(changed.status()).toBe(200);
    switched = true;
    await route.fulfill({ response: await context.request.get('/api/v2/auth/me') });
  });
  const next = account.password + '-changed';
  await submitPassword(page, account.password, next);
  await expect(page.getByRole('alert')).toContainText('could not confirm the current session');
  expect(switched).toBe(true);
  await expect(page.getByText(/Signed in as|Password changed\./)).toHaveCount(0);
  await expect(page.getByLabel('Current password')).toHaveCount(0);
  await page.getByRole('link', { name: 'Check current session' }).click();
  await expect(page.getByText(`Signed in as ${secondAccount.user.username}`)).toBeVisible();
  expect(writes).toBe(1);
});

test('a delayed login response blocks competing tab sign-ins without queuing them', async ({
  page,
  context,
  account,
  request,
}) => {
  const other = await context.newPage();
  const loginPath = '/api/v2/auth/login';
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let ready = false;
  let competing = 0;
  other.on('request', (entry) => {
    if (new URL(entry.url()).pathname === loginPath) competing++;
  });
  // Use a separate cookie jar for the upstream request. The response and its
  // real Set-Cookie headers must not reach either browser tab until released.
  await page.route('**/api/v2/auth/login', async (route) => {
    const upstream = await request.fetch(route.request());
    expect(upstream.status()).toBe(200);
    ready = true;
    await held;
    await route.fulfill({ response: upstream });
  });
  try {
    for (const tab of [page, other]) {
      await tab.goto('/login');
      await tab.getByLabel('Username', { exact: true }).fill(account.user.username);
      await tab.getByLabel('Password', { exact: true }).fill(account.password);
    }
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect.poll(() => ready).toBe(true);
    expect((await context.request.get('/api/v2/auth/me')).status()).toBe(401);
    await other.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect(other.getByRole('alert')).toContainText('Another session change is in progress');
    expect(competing).toBe(0);
    release();
    await expect(page.getByRole('heading', { name: 'Account security' })).toBeVisible();
    const first = await (await context.request.get('/api/v2/auth/me')).json();
    expect(first.id).toBe(account.user.id);
    expect(competing).toBe(0);
    // An explicit new action after completion is permitted.
    await other.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect(other.getByRole('heading', { name: 'Account security' })).toBeVisible();
    expect(competing).toBe(1);
    const next = await (await context.request.get('/api/v2/auth/me')).json();
    expect(next.id).toBe(first.id);
    expect(next.session_id).not.toBe(first.session_id);
  } finally {
    release();
    await other.close();
  }
});

test('cooperating tabs revalidate after login, password change, and logout', async ({
  page,
  context,
  account,
}) => {
  await login(page, account);
  let reads = 0;
  let releaseFirst!: () => void;
  const firstRead = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  await page.route('**/api/v2/auth/me', async (route) => {
    reads++;
    if (reads === 1) await firstRead;
    await route.continue().catch(() => {});
  });
  const other = await context.newPage();
  try {
    await login(other, account);
    await expect.poll(() => reads).toBeGreaterThan(0);
    await expect(page.getByText('Loading your account…')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Account security' })).toHaveCount(0);
    releaseFirst();
    await expect(page.getByRole('heading', { name: 'Account security' })).toBeVisible();
    const beforePassword = (await (await context.request.get('/api/v2/auth/me')).json()) as {
      scope_id: string;
      session_id: string;
    };
    const refreshed = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === '/api/v2/auth/me' && response.status() === 200,
    );
    await updatePassword(other, account.password, account.password + '-changed');
    const afterPassword = (await (await refreshed).json()) as {
      scope_id: string;
      session_id: string;
    };
    expect(afterPassword.session_id).toBe(beforePassword.session_id);
    expect(afterPassword.scope_id).not.toBe(beforePassword.scope_id);
    await expect(page.getByRole('heading', { name: 'Account security' })).toBeVisible();
    await page.getByRole('button', { name: 'Sign out', exact: true }).click();
    await expect(other.getByRole('heading', { name: 'Sign in', exact: true })).toBeVisible();
  } finally {
    releaseFirst();
    await other.close();
  }
});

test('account security waits for a tab return check before reading sessions', async ({
  page,
  context,
  account,
  secondAccount,
}) => {
  await login(page, account);
  await expect(page.getByText('This session', { exact: true })).toBeVisible();
  const current = page.getByLabel('Current password', { exact: true });
  await current.fill('unsaved draft');
  const requests: string[] = [];
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith('/api/v2/')) requests.push(`${request.method()} ${path}`);
  });
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    document.dispatchEvent(new Event('visibilitychange', { bubbles: true }));
  });
  await expect(current).toBeHidden();
  await expect(page.getByText('This session', { exact: true })).toHaveCount(0);
  const changed = await context.request.post('/api/v2/auth/login', {
    headers: { Origin: 'https://127.0.0.1:4318' },
    data: { username: secondAccount.user.username, password: secondAccount.password },
  });
  expect(changed.status()).toBe(200);
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(
    '**/api/v2/auth/me',
    async (route) => {
      await hold;
      await route.continue();
    },
    { times: 1 },
  );
  try {
    await page.evaluate(() => {
      Reflect.deleteProperty(document, 'visibilityState');
      document.dispatchEvent(new Event('visibilitychange', { bubbles: true }));
    });
    await expect.poll(() => requests).toEqual(['GET /api/v2/auth/me']);
    await expect(page.getByText('Loading your account…')).toBeVisible();
    await expect(page.getByText(/Signed in as/)).toBeHidden();
    await expect(current).toBeHidden();
  } finally {
    release();
  }
  await expect(page.getByRole('alert')).toContainText('The current account changed');
  await expect(current).toHaveCount(0);
  expect(requests).toEqual(['GET /api/v2/auth/me']);
  await page.getByRole('link', { name: 'Check current session' }).click();
  await expect(page.getByText(`Signed in as ${secondAccount.user.username}`)).toBeVisible();
  await expect(current).toHaveValue('');
  await expect(page.getByText('This session', { exact: true })).toBeVisible();
  expect(requests.every((request) => request.startsWith('GET '))).toBe(true);
});

test('a stale security page cannot sign out a newer session of the same account', async ({
  page,
  context,
  account,
}) => {
  await login(page, account);
  const previous = await context.request.get('/api/v2/auth/me');
  expect(previous.status()).toBe(200);
  const priorIdentity = (await previous.json()) as { id: string; session_id: string };
  const newer = await context.request.post('/api/v2/auth/login', {
    headers: { Origin: 'https://127.0.0.1:4318' },
    data: { username: account.user.username, password: account.password },
  });
  expect(newer.status()).toBe(200);
  const newerIdentity = (await newer.json()) as { id: string; session_id: string };
  expect(newerIdentity.id).toBe(priorIdentity.id);
  expect(newerIdentity.session_id).not.toBe(priorIdentity.session_id);

  const logoutRequests: string[] = [];
  page.on('request', (request) => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/v2/auth/logout') {
      logoutRequests.push(request.url());
    }
  });
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(
    page.getByText('Your account changed during this request. Refresh and try again.'),
  ).toBeVisible();
  expect(logoutRequests).toHaveLength(0);
  const current = await context.request.get('/api/v2/auth/me');
  expect(current.status()).toBe(200);
  expect(await current.json()).toMatchObject(newerIdentity);
});

async function signInAndOutWithoutHint(context: BrowserContext, account: Account) {
  const Origin = 'https://127.0.0.1:4318';
  const newer = await context.request.post('/api/v2/auth/login', {
    headers: { Origin },
    data: { username: account.user.username, password: account.password },
  });
  expect(newer.status()).toBe(200);
  const csrf = await (await context.request.get('/api/v2/auth/csrf')).json();
  expect(csrf.user_id).toBe(account.user.id);
  const logout = await context.request.post('/api/v2/auth/logout', {
    headers: { Origin, 'X-CSRF-Token': csrf.token },
  });
  expect(logout.status()).toBe(204);
  const result = await context.request.get('/api/v2/auth/me');
  expect(result.status()).toBe(401);
  expect(result.headers()['x-gallerygo-session-cookie']).toBe('absent');
}

test('a delayed password change cannot restore access after a later logout', async ({
  page,
  context,
  request,
  account,
  secondAccount,
}) => {
  await login(page, account);
  const next = account.password + '-changed';
  const path = '**/api/v2/auth/password';
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let committed = false;
  let writes = 0;
  await page.route(path, async (route) => {
    writes++;
    // Delay delivery, not the server transaction. The browser still has its old cookie.
    const headers = await route.request().allHeaders();
    const upstream = await request.fetch(route.request(), { headers });
    expect(upstream.status()).toBe(200);
    committed = true;
    await held;
    await route.fulfill({ response: upstream });
  });
  try {
    const arrived = page.waitForResponse(path);
    await submitPassword(page, account.password, next);
    await expect.poll(() => committed).toBe(true);
    expect((await context.request.get('/api/v2/auth/me')).status()).toBe(401);
    await signInAndOutWithoutHint(context, secondAccount);
    release();
    expect((await arrived).status()).toBe(200);
    await expect(page.getByRole('alert')).toContainText('could not confirm the current session');
    await expect(page.getByText(/Signed in as|Password changed\./)).toHaveCount(0);
    await expect(page.locator('form')).toHaveCount(0);
    const cookies = await context.cookies();
    expect(cookies.filter(isSessionCookie).length).toBe(1);
    expect(cookies.some(({ name }) => name.startsWith('__Host-gallerygo_logout-'))).toBe(true);
    for (const resource of ['auth/me', 'auth/csrf', 'auth/sessions', 'albums']) {
      expect((await context.request.get(`/api/v2/${resource}`)).status()).toBe(401);
    }
    await page.getByRole('link', { name: 'Check current session' }).click();
    await expect(page.getByRole('heading', { name: 'Sign in', exact: true })).toBeVisible();
    expect(writes).toBe(1);
    await login(page, account, next);
    await expect(page.getByText(`Signed in as ${account.user.username}`)).toBeVisible();
  } finally {
    release();
  }
});

test('a prepared sign-in form must be reopened after another logout', async ({
  page,
  context,
  account,
  secondAccount,
}) => {
  await page.goto('/login');
  const submit = page.getByRole('button', { name: 'Sign in', exact: true });
  await expect(submit).toBeEnabled();
  await signInAndOutWithoutHint(context, secondAccount);
  await page.getByLabel('Username', { exact: true }).fill(account.user.username);
  await page.getByLabel('Password', { exact: true }).fill(account.password);
  const rejected = page.waitForResponse('**/api/v2/auth/login');
  await submit.click();
  expect((await rejected).status()).toBe(409);
  await expect(page.getByRole('alert')).toContainText('Reload this page');
  await expect(submit).toBeDisabled();
  expect((await context.cookies()).filter(isSessionCookie).length).toBe(0);
  await login(page, account);
});

for (const delay of ['request', 'response']) {
  test(`a delayed login cannot restore access after a later logout (${delay})`, async ({
    page,
    context,
    request,
    account,
    secondAccount,
  }) => {
    await page.goto('/login');
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let ready = false;
    await page.route(
      '**/api/v2/auth/login',
      async (route) => {
        // Preserve the submitted request in an independent fixture jar. In the
        // request case even rate reservation happens after the other logout.
        if (delay === 'request') {
          ready = true;
          await held;
        }
        const upstream = await request.fetch(route.request());
        expect(upstream.status()).toBe(200);
        if (delay === 'response') {
          ready = true;
          await held;
        }
        await route.fulfill({ response: upstream });
      },
      { times: 1 },
    );
    try {
      await page.getByLabel('Username', { exact: true }).fill(account.user.username);
      await page.getByLabel('Password', { exact: true }).fill(account.password);
      const arrived = page.waitForResponse('**/api/v2/auth/login');
      await page.getByRole('button', { name: 'Sign in', exact: true }).click();
      await expect.poll(() => ready).toBe(true);
      await signInAndOutWithoutHint(context, secondAccount);
      release();
      expect((await arrived).status()).toBe(200);
      expect((await context.cookies()).filter(isSessionCookie).length).toBe(1);
      for (const path of ['/auth/me', '/auth/csrf', '/albums']) {
        expect((await context.request.get(`/api/v2${path}`)).status()).toBe(401);
      }
      await expect(page.getByRole('alert')).toContainText('Sign-in could not be confirmed');
      await login(page, secondAccount);
      expect((await (await context.request.get('/api/v2/auth/me')).json()).id).toBe(
        secondAccount.user.id,
      );
    } finally {
      release();
    }
  });
}

test('concurrent anonymous logins fail closed and explain cookie recovery', async ({
  page,
  context,
  request,
  account,
  secondAccount,
}) => {
  await page.goto('/login');
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let ready = false;
  await page.route(
    '**/api/v2/auth/login',
    async (route) => {
      const upstream = await request.fetch(route.request());
      expect(upstream.status()).toBe(200);
      ready = true;
      await held;
      await route.fulfill({ response: upstream });
    },
    { times: 1 },
  );
  try {
    const submit = page.getByRole('button', { name: 'Sign in', exact: true });
    await page.getByLabel('Username', { exact: true }).fill(account.user.username);
    await page.getByLabel('Password', { exact: true }).fill(account.password);
    await submit.click();
    await expect.poll(() => ready).toBe(true);
    const other = await context.request.post('/api/v2/auth/login', {
      headers: { Origin: 'https://127.0.0.1:4318' },
      data: { username: secondAccount.user.username, password: secondAccount.password },
    });
    expect(other.status()).toBe(200);
    const submissions: string[] = [];
    page.on('request', (entry) => {
      if (entry.method() === 'POST') submissions.push(new URL(entry.url()).pathname);
    });
    release();
    await expect(page.getByRole('heading', { name: 'Sign-in blocked' })).toBeVisible();
    await expect(page.getByRole('alert')).toContainText('Conflicting sign-in cookies');
    await expect(page.locator('form')).toHaveCount(0);
    expect(submissions).toEqual([]);
    const conflicted = await context.cookies();
    expect(conflicted.filter(isSessionCookie).length).toBe(2);
    const marker = conflicted.find((cookie) => cookie.name === '__Host-gallerygo_session-conflict');
    expect(marker).toMatchObject({
      value: '1',
      secure: true,
      httpOnly: true,
      sameSite: 'Lax',
      path: '/',
    });
    expect((await context.request.get('/api/v2/auth/me')).status()).toBe(401);
    // A protected read should explain the conflict without asking for credentials again.
    await page.goto('/settings/security');
    await expect(page.getByRole('heading', { name: 'Sign-in blocked' })).toBeVisible();
    await expect(page.getByRole('alert')).toContainText('Conflicting sign-in cookies');
    await expect(page.locator('form')).toHaveCount(0);
    const rechecked = page.waitForResponse('**/api/v2/auth/me');
    await page.getByRole('link', { name: 'Check current session' }).click();
    const result = await rechecked;
    expect(result.status()).toBe(401);
    expect(result.headers()['x-gallerygo-session-cookie']).toBe('conflict');
    await expect(page.getByRole('heading', { name: 'Sign-in blocked' })).toBeVisible();
    expect(submissions).toEqual([]);
    expect((await context.cookies()).filter(isSessionCookie).length).toBe(2);

    // Visiting the sign-in form explicitly must also handle a direct 409 rejection.
    await page.goto('/login');
    await page.getByLabel('Username', { exact: true }).fill(account.user.username);
    await page.getByLabel('Password', { exact: true }).fill(account.password);
    const rejected = page.waitForResponse('**/api/v2/auth/login');
    await submit.click();
    expect((await rejected).status()).toBe(409);
    await expect(page.getByRole('heading', { name: 'Sign-in blocked' })).toBeVisible();
    await expect(page.locator('form')).toHaveCount(0);
    expect(submissions).toEqual(['/api/v2/auth/login']);
    expect((await context.cookies()).filter(isSessionCookie).length).toBe(2);
  } finally {
    release();
  }
});

for (const sameAccount of [true, false]) {
  test(`delayed logout preserves a newer ${sameAccount ? 'same-account' : 'cross-account'} login`, async ({
    page,
    context,
    request,
    account,
    secondAccount,
  }) => {
    await login(page, account);
    const me = '/api/v2/auth/me';
    const before = await (await context.request.get(me)).json();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let committed = false;
    await page.route('**/api/v2/auth/logout', async (route) => {
      // Commit using the browser's authenticated request, but keep the expiry
      // response in a separate jar until another login has been confirmed.
      const headers = await route.request().allHeaders();
      const upstream = await request.fetch(route.request(), { headers });
      expect(upstream.status()).toBe(204);
      expect(upstream.headers()['set-cookie']).toContain('Max-Age=0');
      committed = true;
      await held;
      await route.fulfill({ response: upstream });
    });
    try {
      const finished = page.waitForResponse('**/api/v2/auth/logout');
      await page.getByRole('button', { name: 'Sign out', exact: true }).click();
      await expect.poll(() => committed).toBe(true);
      expect((await context.request.get(me)).status()).toBe(401);
      const target = sameAccount ? account : secondAccount;
      const replacement = await context.request.post('/api/v2/auth/login', {
        headers: { Origin: 'https://127.0.0.1:4318' },
        data: { username: target.user.username, password: target.password },
      });
      expect(replacement.status()).toBe(200);
      const current = await replacement.json();
      expect(current.id).toBe(target.user.id);
      expect(current.session_id).not.toBe(before.session_id);
      expect(await (await context.request.get(me)).json()).toEqual(current);
      release();
      expect((await finished).status()).toBe(204);
      const after = await context.request.get(me);
      expect(after.status()).toBe(200);
      expect(await after.json()).toEqual(current);
      await expect(page.getByRole('alert')).toContainText('This browser is still signed in');
      await expect(page.getByRole('heading', { name: 'Sign in', exact: true })).toHaveCount(0);
      await expect(page.getByText(/Signed in as/)).toHaveCount(0);
      await page.getByRole('link', { name: 'Check current session' }).click();
      await expect(page.getByText(`Signed in as ${target.user.username}`)).toBeVisible();
      expect(await (await context.request.get(me)).json()).toEqual(current);
    } finally {
      release();
    }
  });
}
