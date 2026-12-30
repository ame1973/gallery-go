import { randomUUID } from 'node:crypto';
import { expect, signIn, test } from './fixtures';
import type { components } from '../../web/src/lib/api/schema';

test('authenticated album browsing uses private previews, scoped pages, and current permissions', async ({
  account,
  administrator,
  page,
  request,
}, testInfo) => {
  const prefix = `browse-ui-${testInfo.project.name}`;
  const path = `/api/v2/admin/libraries/${prefix}-library/access`;
  const memberPath = `/api/v2/admin/users/${account.user.id}/groups`;
  const { api, headers } = administrator;
  const requests: string[] = [];
  const scriptErrors: string[] = [];
  page.on('request', (entry) => requests.push(entry.url()));
  page.on('pageerror', (error) => scriptErrors.push(error.message));
  page.on('console', (message) => {
    if (message.text().includes('Content Security Policy')) scriptErrors.push(message.text());
  });

  await page.goto('/albums');
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
  await signIn(page, account);
  await page
    .getByRole('navigation', { name: 'Gallery navigation' })
    .getByRole('link', { name: 'Albums' })
    .click();
  await expect(page.getByText('No albums are available on this page.')).toBeVisible();

  const searchLink = page.getByRole('link', { name: 'Search', exact: true });
  const search = async (value: string) => {
    const input = page.getByRole('searchbox', { name: 'Album title' });
    await input.fill(value);
    await input.press('Enter');
    expect(new URL(page.url()).search).toBe('');
  };
  await searchLink.click();
  await search('Real PNG');
  await expect(page.getByText('No matching albums.')).toBeVisible();
  const filterSource = page.getByRole('checkbox', { name: 'Filter by source' });
  const source = page.getByRole('combobox', { name: 'Source', exact: true });
  await filterSource.check();
  await expect(page.getByText('No visible sources on this page.')).toBeVisible();
  await expect(source).toHaveCount(0);
  const mediaType = page.getByRole('combobox', { name: 'Media type' });
  const findFile = async () => {
    await searchLink.click();
    await page.getByRole('combobox', { name: 'Search in' }).selectOption('files');
    const input = page.getByRole('searchbox', { name: 'Filename' });
    await mediaType.selectOption('image');
    await input.fill('ＦＩＸＴＵＲＥ.png');
    await input.press('Enter');
    expect(new URL(page.url()).search).toBe('');
  };
  await findFile();
  await expect(page.getByText('No matching files.')).toBeVisible();
  await page.getByRole('link', { name: 'Albums', exact: true }).click();
  const created = await api.post('/api/v2/admin/groups', {
    headers: { ...headers, 'Idempotency-Key': randomUUID() },
    data: { name: `Browse UI-${randomUUID()}` },
  });
  expect(created.status()).toBe(201);
  const group = (await created.json()) as components['schemas']['Group'];
  try {
    for (const target of [path, memberPath]) {
      const current = await api.get(target);
      expect(current.status()).toBe(200);
      const changed = await api.put(target, {
        headers: { ...headers, 'If-Match': current.headers().etag! },
        data: { group_ids: [group.id] },
      });
      expect(changed.status()).toBe(200);
    }
    await page.reload();
    await expect(page.getByRole('main')).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(
      page
        .getByRole('navigation', { name: 'Gallery navigation' })
        .getByRole('link', { name: 'Albums' }),
    ).toBeFocused();
    const card = page.getByRole('link', { name: /Real PNG fixture/ });
    await expect(card).toBeVisible();
    await expect(card.locator('img')).toBeVisible();
    await expect
      .poll(() => card.locator('img').evaluate((image: HTMLImageElement) => image.naturalWidth))
      .toBe(1);
    await expect(page.getByText('Hidden private album')).toHaveCount(0);
    await searchLink.click();
    await search('hidden');
    await expect(page.getByText('No matching albums.')).toBeVisible();
    await filterSource.press('Space');
    await expect(source.getByRole('option')).toHaveCount(2);
    await expect(source).toContainText('Real PNG fixture');
    await source.selectOption(`${prefix}-source`);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    ).toBe(true);
    await search('ＰＡＧＥＤ');
    await expect(page.locator('a.gallery-card')).toHaveCount(30);
    await page.getByRole('button', { name: 'Next page' }).click();
    await expect(page.locator('a.gallery-card')).toHaveCount(2);
    await expect(page.getByText('Paged album 31')).toBeVisible();
    const paged = requests
      .map((entry) => new URL(entry))
      .filter((url) => url.searchParams.get('title_contains') === 'ＰＡＧＥＤ');
    expect(paged.map((url) => url.searchParams.get('source_id'))).toEqual([
      `${prefix}-source`,
      `${prefix}-source`,
    ]);
    await search('旅行 %_&+');
    await expect(page.locator('a.gallery-card')).toHaveCount(1);
    await page.getByRole('link', { name: /旅行/ }).press('Enter');
    await expect(page.getByRole('heading', { name: 'Paged album 30 · 旅行 %_&+' })).toBeVisible();
    await searchLink.click();
    await expect(page.getByRole('searchbox')).toHaveValue('');
    await search('png');
    await expect(card.locator('img')).toBeVisible();
    await findFile();
    const match = page.getByRole('link', { name: 'View fixture.png details' });
    await expect(match.locator('img')).toBeVisible();
    const filename = page.getByRole('searchbox', { name: 'Filename' });
    await filename.fill('ＦＩＸＴＵＲＥ');
    await filterSource.check();
    await source.selectOption(`${prefix}-source`);
    await mediaType.selectOption('video');
    await filename.press('Enter');
    const clip = page.getByRole('link', { name: 'View fixture.mp4 details' });
    await expect(clip).toBeVisible();
    const videoRequest = requests
      .map((entry) => new URL(entry))
      .find(
        (url) =>
          url.searchParams.get('kind') === 'video' && url.searchParams.has('filename_contains'),
      );
    expect(videoRequest?.searchParams.get('source_id')).toBe(`${prefix}-source`);
    await expect(match).toHaveCount(0);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    ).toBe(true);
    await mediaType.selectOption('image');
    await expect(clip).toHaveCount(0);
    await filename.press('Enter');
    await expect(match.locator('img')).toBeVisible();
    await expect(clip).toHaveCount(0);
    await match.press('Enter');
    await expect(page.getByRole('heading', { name: 'fixture.png' })).toBeVisible();
    await expect(page.getByRole('img', { name: 'Preview of fixture.png' })).toBeVisible();
    await page.getByRole('link', { name: 'Albums', exact: true }).click();
    await expect(card).toBeVisible();
    const url = `/api/v2/media/${prefix}-media/variants/${prefix}-media-variant/content`;
    expect((await request.get(url)).status()).toBe(401);

    for (const [width, height, scheme] of [
      [375, 812, 'light'],
      [768, 1024, 'dark'],
      [1280, 800, 'light'],
    ] as const) {
      await page.setViewportSize({ width, height });
      await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
      expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(
        false,
      );
      const contrast = await page.evaluate(() => {
        const luminance = (color: string) => {
          const values =
            color
              .match(/\d+(?:\.\d+)?/g)
              ?.slice(0, 3)
              .map(Number) ?? [];
          const linear = values.map((value) => {
            const channel = value / 255;
            return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
          });
          return 0.2126 * linear[0]! + 0.7152 * linear[1]! + 0.0722 * linear[2]!;
        };
        const background = luminance(getComputedStyle(document.body).backgroundColor);
        return ['.gallery-heading h1', '.gallery-heading p'].map((selector) => {
          const foreground = luminance(getComputedStyle(document.querySelector(selector)!).color);
          return (
            (Math.max(background, foreground) + 0.05) / (Math.min(background, foreground) + 0.05)
          );
        });
      });
      for (const ratio of contrast) expect(ratio).toBeGreaterThanOrEqual(4.5);
      const sortBox = await page.getByRole('combobox', { name: 'Sort albums' }).boundingBox();
      expect(sortBox?.height).toBeGreaterThanOrEqual(44);
      await page.screenshot({
        path: testInfo.outputPath(`album-grid-${width}-${scheme}.png`),
        fullPage: true,
      });
    }
    await page.getByRole('combobox', { name: 'Language' }).selectOption('zh-TW');
    await expect(page.getByRole('heading', { name: '相簿', exact: true })).toBeVisible();
    await page.getByRole('combobox', { name: '語言' }).selectOption('en');

    await page.getByRole('link', { name: 'Next page' }).click();
    await expect(page.getByRole('main')).toBeFocused();
    await expect(page.getByText('Paged album 31')).toBeVisible();
    await expect(page.getByText('Hidden private album')).toHaveCount(0);
    await page.getByRole('link', { name: 'First page' }).click();
    await card.click();
    await expect(page.getByRole('main')).toBeFocused();
    await expect(page.getByRole('heading', { name: 'Real PNG fixture' })).toBeVisible();
    await expect(page.getByText('fixture.png', { exact: true })).toBeVisible();
    await expect(page.getByText('other.png', { exact: true })).toBeVisible();
    await expect(
      page.getByText('Offline downloads and the full media viewer are still under development.'),
    ).toBeVisible();
    await expect.poll(() => page.locator('.gallery-media img').count()).toBeGreaterThan(0);
    await page.screenshot({ path: testInfo.outputPath('album-detail.png'), fullPage: true });

    const meResponse = await page.request.get('/api/v2/auth/me');
    expect(meResponse.status()).toBe(200);
    const me = (await meResponse.json()) as components['schemas']['User'];
    const albumAPI = `/api/v2/albums/${prefix}-album`;
    for (const [urlPath, endpoint] of [
      ['/albums', '/api/v2/albums'],
      [`/albums/${prefix}-album`, albumAPI],
      [`/albums/${prefix}-album`, `${albumAPI}/media`],
      [`/albums/${prefix}-album`, `${albumAPI}/rating`],
    ] as const) {
      for (const mode of ['stripped-request', 'wrong-echo', 'wrong-request'] as const) {
        const matches = (candidate: URL) => candidate.pathname === endpoint;
        let observed = false;
        await page.route(matches, async (route) => {
          const requestHeaders = await route.request().allHeaders();
          expect(requestHeaders['x-gallerygo-expected-user']).toBe(me.id);
          expect(requestHeaders['x-gallerygo-expected-scope']).toBe(me.scope_id);
          if (mode === 'stripped-request') {
            delete requestHeaders['x-gallerygo-expected-user'];
            delete requestHeaders['x-gallerygo-expected-scope'];
          } else if (mode === 'wrong-request') {
            requestHeaders['x-gallerygo-expected-user'] = 'different-account';
          }
          const upstream = await route.fetch({ headers: requestHeaders });
          const responseHeaders = upstream.headers();
          if (mode === 'wrong-request') {
            expect(upstream.status()).toBe(409);
            expect(await upstream.json()).toMatchObject({ code: 'VERSION_CONFLICT' });
          } else if (mode === 'stripped-request') {
            expect(upstream.status()).toBe(200);
            expect(responseHeaders['x-gallerygo-expected-user']).toBeUndefined();
            expect(responseHeaders['x-gallerygo-expected-scope']).toBeUndefined();
          } else {
            expect(upstream.status()).toBe(200);
            expect(responseHeaders['x-gallerygo-expected-user']).toBe(me.id);
            expect(responseHeaders['x-gallerygo-expected-scope']).toBe(me.scope_id);
            responseHeaders['x-gallerygo-expected-scope'] = 'different-scope';
          }
          observed = true;
          await route.fulfill({ response: upstream, headers: responseHeaders });
        });
        try {
          await page.goto(urlPath);
          await expect(page.getByRole('alert')).toContainText(
            'The current account changed or could not be verified.',
          );
          expect(observed).toBe(true);
          await expect(page.getByText('Real PNG fixture')).toHaveCount(0);
          await expect(page.getByText('fixture.png', { exact: true })).toHaveCount(0);
          await expect(page.getByRole('radio', { name: 'No rating' })).toHaveCount(0);
        } finally {
          await page.unroute(matches);
        }
        await page.getByRole('button', { name: 'Try again' }).click();
        await expect(page.getByText('Real PNG fixture')).toBeVisible();
      }
    }
    await page.goto(`/albums/${prefix}-album`);
    await expect(page.getByRole('heading', { name: 'Real PNG fixture' })).toBeVisible();

    const current = await api.get(path);
    expect(current.status()).toBe(200);
    const revoked = await api.put(path, {
      headers: { ...headers, 'If-Match': current.headers().etag! },
      data: { group_ids: [] },
    });
    expect(revoked.status()).toBe(200);
    await page.reload();
    await expect(
      page.getByText('This album is unavailable or you no longer have access.'),
    ).toBeVisible();
    await expect(page.getByText('Real PNG fixture')).toHaveCount(0);
    expect((await page.request.get(url)).status()).toBe(404);
    await findFile();
    await expect(page.getByText('No matching files.')).toBeVisible();
    expect(requests.some((entry) => new URL(entry).pathname.endsWith('/original'))).toBe(false);
    expect(scriptErrors).toEqual([]);
  } finally {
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
});
