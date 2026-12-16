import { randomUUID } from 'node:crypto';
import { expect, signIn, test } from './fixtures';
import type { components } from '../../web/src/lib/api/schema';

type Csrf = { token: string; user_id: string; scope_id: string; session_id: string };
type Membership = components['schemas']['UserGroups'];
type Group = components['schemas']['Group'];

test('a scope change after CSRF retrieval rejects stale rating and logout requests', async ({
  account,
  administrator,
  page,
  context,
  browser,
}, testInfo) => {
  const prefix = `csrf-scope-ui-${testInfo.project.name}`;
  const albumID = `${prefix}-album`;
  const ratingPath = `/api/v2/albums/${albumID}/rating`;
  const policyPath = `/api/v2/admin/libraries/${prefix}-library/access`;
  const membershipPath = `/api/v2/admin/users/${account.user.id}/groups`;
  const { api, headers } = administrator;
  const groups: Group[] = [];
  const other = await browser.newContext({
    baseURL: 'https://127.0.0.1:4318',
    ignoreHTTPSErrors: true,
  });
  try {
    for (const name of ['Viewer', 'Additional']) {
      const response = await api.post('/api/v2/admin/groups', {
        headers: { ...headers, 'Idempotency-Key': randomUUID() },
        data: { name: `${name} CSRF test-${randomUUID()}` },
      });
      expect(response.status()).toBe(201);
      groups.push((await response.json()) as Group);
    }
    const viewer = groups[0]!;
    const extra = groups[1]!;
    let response = await api.get(policyPath);
    expect(response.status()).toBe(200);
    expect(
      (
        await api.put(policyPath, {
          headers: { ...headers, 'If-Match': response.headers().etag! },
          data: { group_ids: [viewer.id] },
        })
      ).status(),
    ).toBe(200);
    response = await api.get(membershipPath);
    expect(response.status()).toBe(200);
    expect(
      (
        await api.put(membershipPath, {
          headers: { ...headers, 'If-Match': response.headers().etag! },
          data: { group_ids: [viewer.id] },
        })
      ).status(),
    ).toBe(200);
    await signIn(page, account);
    await page.goto(`/albums/${albumID}`);
    await expect(page.getByRole('radio', { name: 'No rating' })).toBeChecked();
    const old = (await (await context.request.get('/api/v2/auth/csrf')).json()) as Csrf;
    expect(
      (
        await other.request.post('/api/v2/auth/login', {
          headers: { Origin: headers.Origin },
          data: { username: account.user.username, password: account.password },
        })
      ).status(),
    ).toBe(200);
    const otherOld = (await (await other.request.get('/api/v2/auth/csrf')).json()) as Csrf;
    expect(otherOld.session_id).not.toBe(old.session_id);
    let rotatedScope = '';
    await page.route(`**${ratingPath}`, async (route) => {
      if (route.request().method() !== 'PUT') return route.continue();
      expect(route.request().headers()['x-csrf-token']).toBe(old.token);
      const membership = await api.get(membershipPath);
      expect(membership.status()).toBe(200);
      const change = await api.put(membershipPath, {
        headers: { ...headers, 'If-Match': membership.headers().etag! },
        data: { group_ids: [viewer.id, extra.id] },
      });
      expect(change.status()).toBe(200);
      rotatedScope = ((await change.json()) as Membership).scope_id;
      expect(rotatedScope).not.toBe(old.scope_id);
      await route.continue();
    });
    const rejected = page.waitForResponse(
      (entry) =>
        new URL(entry.url()).pathname === ratingPath &&
        entry.request().method() === 'PUT' &&
        entry.status() === 403,
    );
    const revalidated = page.waitForResponse(
      (entry) => new URL(entry.url()).pathname === '/api/v2/auth/me' && entry.status() === 200,
    );
    await page.getByRole('radio', { name: '5 stars' }).check();
    await page.getByRole('button', { name: 'Save rating' }).click();
    expect(await (await rejected).json()).toMatchObject({ code: 'CSRF_REJECTED' });
    expect(((await (await revalidated).json()) as Csrf).scope_id).toBe(rotatedScope);
    await page.unroute(`**${ratingPath}`);
    await expect(page.getByRole('radio', { name: 'No rating' })).toBeChecked();
    expect(await (await context.request.get(ratingPath)).json()).toMatchObject({ rating: null });
    expect((await context.request.get('/api/v2/auth/me')).status()).toBe(200);

    const staleLogout = await other.request.post('/api/v2/auth/logout', {
      headers: { Origin: headers.Origin, 'X-CSRF-Token': otherOld.token },
    });
    expect(staleLogout.status()).toBe(403);
    expect(await staleLogout.json()).toMatchObject({ code: 'CSRF_REJECTED' });
    expect((await other.request.get('/api/v2/auth/me')).status()).toBe(200);
    const freshOther = (await (await other.request.get('/api/v2/auth/csrf')).json()) as Csrf;
    expect(freshOther.scope_id).toBe(rotatedScope);
    expect(freshOther.session_id).toBe(otherOld.session_id);
    expect(freshOther.token).not.toBe(otherOld.token);
    expect(
      (
        await other.request.post('/api/v2/auth/logout', {
          headers: { Origin: headers.Origin, 'X-CSRF-Token': freshOther.token },
        })
      ).status(),
    ).toBe(204);
    await page.getByRole('radio', { name: '5 stars' }).check();
    await page.getByRole('button', { name: 'Save rating' }).click();
    await expect(page.getByText('Average rating: 5 of 5')).toBeVisible();
  } finally {
    await other.close();
    for (const group of groups) {
      const current = await api.get(`/api/v2/admin/groups/${group.id}`);
      if (current.status() === 200) {
        expect(
          (
            await api.delete(`/api/v2/admin/groups/${group.id}`, {
              headers: { ...headers, 'If-Match': current.headers().etag! },
            })
          ).status(),
        ).toBe(204);
      }
    }
  }
});
