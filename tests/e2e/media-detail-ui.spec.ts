import { expect, signIn, test } from './fixtures';
import type { components } from '../../web/src/lib/api/schema';

test('media detail uses current visibility, protected previews, and honest metadata', async ({
  account,
  administrator,
  page,
  request,
}, testInfo) => {
  const prefix = `media-detail-ui-${testInfo.project.name}`;
  const mediaID = `${prefix}-media`;
  const albumID = `${prefix}-album`;
  const detailPath = `/inspect/${mediaID}/details`;
  const mediaAPI = `/api/v2/media/${mediaID}`;
  const preview = `${mediaAPI}/variants/${mediaID}-variant/content`;
  const libraryPolicy = `/api/v2/admin/libraries/${prefix}-library/access`;
  const membership = `/api/v2/admin/users/${account.user.id}/groups`;
  const { api, headers } = administrator;
  const requests: string[] = [];
  const errors: string[] = [];
  page.on('request', (entry) => requests.push(entry.url()));
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (message.text().includes('Content Security Policy')) errors.push(message.text());
  });

  expect((await request.get(mediaAPI)).status()).toBe(401);
  expect((await request.get(preview)).status()).toBe(401);
  await page.goto(detailPath);
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
  await signIn(page, account);
  await page.goto(detailPath);
  await expect(
    page.getByText('This media item is unavailable or you no longer have access.'),
  ).toBeVisible();
  expect((await page.request.get(mediaAPI)).status()).toBe(404);
  await expect(page.getByText('fixture.png')).toHaveCount(0);

  const groupID = `${prefix}-group`;
  try {
    const policy = await api.get(libraryPolicy);
    expect(policy.status()).toBe(200);
    expect(await policy.json()).toMatchObject({ group_ids: [groupID] });
    const initialMembership = await api.get(membership);
    expect(initialMembership.status()).toBe(200);
    expect(await initialMembership.json()).toMatchObject({ group_ids: [] });
    expect(
      (
        await api.put(membership, {
          headers: { ...headers, 'If-Match': initialMembership.headers().etag! },
          data: { group_ids: [groupID] },
        })
      ).status(),
    ).toBe(200);
    const metadataResponse = await page.request.get(mediaAPI);
    expect(metadataResponse.status()).toBe(200);
    const metadata = (await metadataResponse.json()) as components['schemas']['Media'];
    expect(metadata).toMatchObject({
      id: mediaID,
      album_id: albumID,
      kind: 'image',
      file_name: 'fixture.png',
      codec: 'png',
      width: 1,
      height: 1,
      animated: false,
      frame_count: 1,
      loop_count: 1,
      orientation: null,
      capture_at: null,
      offline_capable: false,
    });
    expect(metadata.revision).toBeTruthy();
    const identityResponse = await page.request.get('/api/v2/auth/me');
    expect(identityResponse.status()).toBe(200);
    const identity = (await identityResponse.json()) as components['schemas']['AuthenticatedUser'];
    expect(identity.id).toBe(account.user.id);
    const boundPreview = `${preview}?${new URLSearchParams({
      expected_user_id: identity.id,
      expected_scope_id: identity.scope_id,
      expected_revision_id: metadata.revision!,
    })}`;
    expect((await page.request.get(`${mediaAPI}/original`)).status()).toBe(404);
    await page.goto(`/albums/${albumID}`);
    await expect(page.getByRole('heading', { name: 'Real PNG fixture' })).toBeVisible();
    const card = page.getByRole('link', { name: 'View fixture.png details' });
    await expect(card).toBeVisible();
    const variantsPath = (candidate: URL) => candidate.pathname === `${mediaAPI}/variants`;
    const syntheticThumbnail = `${mediaID}-synthetic-thumbnail`;
    let comparedPresets = false;
    // This fixture seeds a single ready image. Add only a synthetic
    // thumbnail candidate to the real, authorized fixture metadata; the display
    // candidate still loads through the real protected content endpoint.
    await page.route(variantsPath, async (route) => {
      const response = await route.fetch();
      expect(response.status()).toBe(200);
      const body = (await response.json()) as components['schemas']['VariantPage'];
      const actual = body.items.find((item) => item.id === `${mediaID}-variant`);
      expect(actual).toBeDefined();
      comparedPresets = true;
      await route.fulfill({
        response,
        json: {
          ...body,
          items: [
            { ...actual!, id: syntheticThumbnail, preset_key: 'thumb_320' },
            { ...actual!, preset_key: 'display_1920' },
          ],
        },
      });
    });
    try {
      await card.click();
      await expect(page).toHaveURL(new RegExp(`${detailPath}$`));
      await expect(page.getByRole('heading', { name: 'fixture.png' })).toBeVisible();
      await expect(page.getByRole('main')).toBeFocused();
      await page.keyboard.press('Tab');
      await expect(
        page
          .getByRole('navigation', { name: 'Gallery navigation' })
          .getByRole('link', { name: 'Albums' }),
      ).toBeFocused();
      const image = page.getByRole('img', { name: 'Preview of fixture.png' });
      await expect(image).toBeVisible();
      await expect(image).toHaveAttribute('src', boundPreview);
      await expect
        .poll(() => image.evaluate((node: HTMLImageElement) => node.naturalWidth))
        .toBe(1);
      expect(comparedPresets).toBe(true);
      expect(requests.some((entry) => new URL(entry).pathname.includes(syntheticThumbnail))).toBe(
        false,
      );
    } finally {
      await page.unroute(variantsPath);
    }
    // Keep the READY row visible while the protected bytes are temporarily unavailable.
    const unavailable = (url: URL) => url.pathname === preview;
    let failures = 0;
    await page.route(unavailable, async (route) => {
      failures++;
      await route.fulfill({ status: 503, contentType: 'application/problem+json', body: '{}' });
    });
    const retryPreview = page.getByRole('button', { name: 'Retry preview' });
    try {
      await page.reload();
      await expect(retryPreview).toBeVisible();
      await expect(page.getByText('Could not load the preview.')).toBeVisible();
      await expect(page.getByRole('img', { name: 'Preview of fixture.png' })).toHaveCount(0);
      expect(failures).toBeGreaterThan(0);
      expect(failures).toBeLessThanOrEqual(2);
      expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(
        false,
      );
    } finally {
      await page.unroute(unavailable);
    }
    await retryPreview.focus();
    const refreshed = page.waitForResponse(
      (response) => new URL(response.url()).pathname === mediaAPI,
    );
    await page.keyboard.press('Enter');
    expect((await refreshed).status()).toBe(200);
    await expect(page.getByRole('main')).toBeFocused();
    const recovered = page.getByRole('img', { name: 'Preview of fixture.png' });
    await expect(recovered).toHaveAttribute('src', boundPreview);
    await expect
      .poll(() => recovered.evaluate((node: HTMLImageElement) => node.naturalWidth))
      .toBe(1);
    await expect(retryPreview).toHaveCount(0);
    const currentPreview = await page.request.get(boundPreview);
    expect(currentPreview.status()).toBe(200);
    const etag = currentPreview.headers().etag;
    expect(etag).toBeTruthy();
    // Change only the browser cookie without sending a cross-tab hint. Even an
    // administrator who can read this image cannot use the reader's page URL.
    const ownerPassword = process.env.GALLERYGO_TEST_PASSWORD;
    if (!ownerPassword) throw new Error('Missing generated test bootstrap password');
    // Simulate the persisted lifecycle; the browser may elect not to cache this page.
    const cleared = await page.evaluate(() => {
      window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
      return (
        !document.querySelector('.gallery-preview img') &&
        !document.body.textContent?.includes('fixture.png')
      );
    });
    expect(cleared).toBe(true);
    const switched = await page.request.post('/api/v2/auth/login', {
      headers: { Origin: headers.Origin },
      data: { username: 'e2e-owner', password: ownerPassword },
    });
    expect(switched.status()).toBe(200);
    expect((await page.request.get(preview)).status()).toBe(200);
    for (const method of ['get', 'head'] as const) {
      for (const extra of [{}, { Range: 'bytes=0-0' }, { 'If-None-Match': etag! }]) {
        const denied = await page.request[method](boundPreview, { headers: extra });
        expect(denied.status()).toBe(404);
        expect(denied.headers().etag).toBeUndefined();
        expect(denied.headers()['content-range']).toBeUndefined();
      }
    }
    const check = page.waitForResponse((res) => new URL(res.url()).pathname === '/api/v2/auth/me');
    await page.evaluate(() =>
      window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })),
    );
    expect((await check).status()).toBe(200);
    await expect(page.getByRole('alert')).toContainText('The current account changed');
    await expect(page.getByText('fixture.png')).toHaveCount(0);
    await expect(page.locator('.gallery-preview img')).toHaveCount(0);
    // Reloading the old entry must not silently reopen it for the administrator.
    const reloadStart = requests.length;
    await page.reload();
    await expect(page.getByRole('alert')).toContainText('The current account changed');
    await expect(page.getByText('fixture.png')).toHaveCount(0);
    expect(
      requests.slice(reloadStart).some((url) => new URL(url).pathname.startsWith(mediaAPI)),
    ).toBe(false);
    await page.getByRole('link', { name: 'Check current session' }).click();
    await expect(page.getByText('Signed in as e2e-owner')).toBeVisible();

    // A foreground poll must not silently load this route under another authorized login.
    await page.clock.install();
    await page.goto(detailPath);
    await expect(page.getByRole('img', { name: 'Preview of fixture.png' })).toBeVisible();
    expect(await page.evaluate(() => document.visibilityState)).toBe('visible');
    const foregroundLogin = await page.request.post('/api/v2/auth/login', {
      headers: { Origin: headers.Origin },
      data: { username: account.user.username, password: account.password },
    });
    expect(foregroundLogin.status()).toBe(200);
    const start = requests.length;
    const poll = page.waitForResponse((res) => new URL(res.url()).pathname === '/api/v2/auth/me');
    await page.clock.fastForward(60_000);
    expect((await poll).status()).toBe(200);
    await expect(page.getByRole('alert')).toContainText('The current account changed');
    await expect(page.getByText('fixture.png')).toHaveCount(0);
    await expect(page.locator('.gallery-preview img')).toHaveCount(0);
    expect(requests.slice(start).some((url) => new URL(url).pathname.startsWith(mediaAPI))).toBe(
      false,
    );
    await page.getByRole('link', { name: 'Check current session' }).click();
    await expect(page.getByText(`Signed in as ${account.user.username}`)).toBeVisible();

    // A normal tab return must also recheck without a persisted history event or a hint.
    await page.goto(detailPath);
    await expect(page.getByRole('img', { name: 'Preview of fixture.png' })).toBeVisible();
    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
      document.dispatchEvent(new Event('visibilitychange', { bubbles: true }));
    });
    await expect(page.locator('.gallery-preview img')).toHaveCount(0);
    const readerLogin = await page.request.post('/api/v2/auth/login', {
      headers: { Origin: headers.Origin },
      data: { username: account.user.username, password: account.password },
    });
    expect(readerLogin.status()).toBe(200);
    const returning = requests.length;
    const tabCheck = page.waitForResponse(
      (res) => new URL(res.url()).pathname === '/api/v2/auth/me',
    );
    await page.evaluate(() => {
      Reflect.deleteProperty(document, 'visibilityState');
      document.dispatchEvent(new Event('visibilitychange', { bubbles: true }));
    });
    expect((await tabCheck).status()).toBe(200);
    await expect(page.getByRole('alert')).toContainText('The current account changed');
    expect(
      requests.slice(returning).some((url) => new URL(url).pathname.startsWith(mediaAPI)),
    ).toBe(false);
    await expect(page.getByText('fixture.png')).toHaveCount(0);
    await expect(page.locator('.gallery-preview img')).toHaveCount(0);
    await page.getByRole('link', { name: 'Check current session' }).click();
    await expect(page.getByText(`Signed in as ${account.user.username}`)).toBeVisible();
    await page.goto(detailPath);
    await expect(page.getByRole('heading', { name: 'fixture.png' })).toBeVisible();
    expect((await page.request.get(preview)).status()).toBe(200);
    for (const [label, expected] of [
      ['Encoded dimensions', '1 × 1 px'],
      ['Codec', 'png'],
      ['Captured', 'Unknown'],
      ['Orientation code', 'Unknown'],
      ['Animation', 'No'],
      ['Frames', '1'],
      ['Playthroughs', '1'],
      ['Cycle duration', 'Unknown'],
    ]) {
      const row = page.locator('.media-metadata > div').filter({
        has: page.getByText(label!, { exact: true }),
      });
      await expect(row.locator('dd')).toHaveText(expected!);
    }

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
        return ['.gallery-heading h1', '.media-metadata dt', '.media-detail-preview p'].map(
          (selector) => {
            const foreground = luminance(getComputedStyle(document.querySelector(selector)!).color);
            return (
              (Math.max(background, foreground) + 0.05) / (Math.min(background, foreground) + 0.05)
            );
          },
        );
      });
      for (const ratio of contrast) expect(ratio).toBeGreaterThanOrEqual(4.5);
      const back = await page.getByRole('link', { name: 'Back to album' }).boundingBox();
      expect(back?.height).toBeGreaterThanOrEqual(44);
      await page.screenshot({
        path: testInfo.outputPath(`media-detail-${width}-${scheme}.png`),
        fullPage: true,
      });
    }
    await page.getByRole('combobox', { name: 'Language' }).selectOption('zh-TW');
    await expect(page.getByRole('heading', { name: '媒體詳細資料' })).toBeVisible();
    await expect(page.getByText('編碼尺寸')).toBeVisible();
    await page.getByRole('combobox', { name: '語言' }).selectOption('zh-CN');
    await expect(page.getByRole('heading', { name: '媒体详情' })).toBeVisible();
    await expect(page.getByText('编码尺寸')).toBeVisible();
    await page.getByRole('combobox', { name: '语言' }).selectOption('en');

    const meResponse = await page.request.get('/api/v2/auth/me');
    expect(meResponse.status()).toBe(200);
    const me = (await meResponse.json()) as components['schemas']['User'];
    for (const endpoint of [mediaAPI, `${mediaAPI}/variants`]) {
      for (const mode of [
        'stripped-request',
        'partial-request',
        'wrong-echo',
        'wrong-request',
      ] as const) {
        const matches = (candidate: URL) => candidate.pathname === endpoint;
        let observed = false;
        await page.route(matches, async (route) => {
          const requestHeaders = await route.request().allHeaders();
          expect(requestHeaders['x-gallerygo-expected-user']).toBe(me.id);
          expect(requestHeaders['x-gallerygo-expected-scope']).toBe(me.scope_id);
          if (mode === 'stripped-request' || mode === 'partial-request') {
            delete requestHeaders['x-gallerygo-expected-scope'];
            if (mode === 'stripped-request') delete requestHeaders['x-gallerygo-expected-user'];
          } else if (mode === 'wrong-request') {
            requestHeaders['x-gallerygo-expected-user'] = 'different-account';
          }
          const upstream = await route.fetch({ headers: requestHeaders });
          const responseHeaders = upstream.headers();
          if (mode === 'wrong-request' || mode === 'partial-request') {
            expect(upstream.status()).toBe(mode === 'wrong-request' ? 409 : 400);
            expect(await upstream.json()).toMatchObject({
              code: mode === 'wrong-request' ? 'VERSION_CONFLICT' : 'INVALID_READ_CONTEXT',
            });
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
          await page.goto(detailPath);
          await expect(page.getByRole('alert')).toContainText(
            'The current account changed or could not be verified.',
          );
          expect(observed).toBe(true);
          await expect(page.getByRole('heading', { name: 'fixture.png' })).toHaveCount(0);
          await expect(page.getByText('Encoded dimensions')).toHaveCount(0);
          await expect(page.getByRole('img', { name: 'Preview of fixture.png' })).toHaveCount(0);
        } finally {
          await page.unroute(matches);
        }
        await page.getByRole('button', { name: 'Try again' }).click();
        await expect(page.getByRole('heading', { name: 'fixture.png' })).toBeVisible();
        await expect(page.getByRole('img', { name: 'Preview of fixture.png' })).toBeVisible();
      }
    }
    await page.getByRole('link', { name: 'Back to album' }).click();
    await expect(page).toHaveURL(new RegExp(`/albums/${albumID}$`));
    await page.getByRole('link', { name: 'View fixture.png details' }).click();
    await expect(page.getByRole('heading', { name: 'fixture.png' })).toBeVisible();

    const detailPattern = new RegExp(`${mediaAPI}$`);
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route(detailPattern, async (route) => {
      await pending;
      await route.fulfill({
        status: 503,
        contentType: 'application/problem+json',
        body: JSON.stringify({
          code: 'INTERNAL_ERROR',
          status: 503,
          title: 'Unavailable',
          type: 'urn:test',
          request_id: 'test',
          detail: 'private path',
        }),
      });
    });
    try {
      const started = page.waitForRequest((entry) => new URL(entry.url()).pathname === mediaAPI);
      await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')));
      await started;
      await expect(page.getByText('Loading media details…')).toBeVisible();
      await expect(page.getByRole('heading', { name: 'fixture.png' })).toHaveCount(0);
      await expect(page.getByText('Encoded dimensions')).toHaveCount(0);
      release();
      await expect(
        page.getByText('Could not load this page. Check your connection and try again.'),
      ).toBeVisible();
      await expect(page.getByText('fixture.png')).toHaveCount(0);
      await expect(page.getByText('private path')).toHaveCount(0);
    } finally {
      release();
      await page.unroute(detailPattern);
    }
    await page.getByRole('button', { name: 'Try again' }).click();
    await expect(page.getByRole('heading', { name: 'fixture.png' })).toBeVisible();
    await expect(page.getByRole('main')).toBeFocused();

    await page.goto('/status');
    await page.goto(detailPath);
    await expect(page.getByRole('heading', { name: 'fixture.png' })).toBeVisible();
    const variantPattern = new RegExp(`${mediaAPI}/variants(?:\\?.*)?$`);
    await page.route(variantPattern, (route) =>
      route.fulfill({
        status: 404,
        contentType: 'application/problem+json',
        body: JSON.stringify({
          code: 'NOT_FOUND',
          status: 404,
          title: 'Not found',
          type: 'urn:test',
        }),
      }),
    );
    try {
      await page.reload();
      await expect(
        page.getByText('This media item is unavailable or you no longer have access.'),
      ).toBeVisible();
      await expect(page.getByRole('heading', { name: 'fixture.png' })).toHaveCount(0);
      await expect(page.getByText('Encoded dimensions')).toHaveCount(0);
      await expect(
        page.getByRole('alert').getByRole('link', { name: 'Back to albums' }),
      ).toHaveAttribute('href', '/albums');
    } finally {
      await page.unroute(variantPattern);
    }
    let releaseImage!: () => void;
    let imageRequested!: () => void;
    const imageBlocked = new Promise<void>((resolve) => {
      releaseImage = resolve;
    });
    const imageStarted = new Promise<void>((resolve) => {
      imageRequested = resolve;
    });
    const previewPath = (candidate: URL) => candidate.pathname === preview;
    await page.route(previewPath, async (route) => {
      imageRequested();
      await imageBlocked;
      await route.continue();
    });
    try {
      await page.goto('/status');
      await page.goto(detailPath);
      await expect(page.getByRole('heading', { name: 'fixture.png' })).toBeVisible();
      await imageStarted;
      const current = await api.get(membership);
      expect(current.status()).toBe(200);
      expect(
        (
          await api.put(membership, {
            headers: { ...headers, 'If-Match': current.headers().etag! },
            data: { group_ids: [] },
          })
        ).status(),
      ).toBe(200);
      const contentResponse = page.waitForResponse(
        (response) => new URL(response.url()).pathname === preview,
      );
      releaseImage();
      expect((await contentResponse).status()).toBe(404);
      await expect(
        page.getByText('This media item is unavailable or you no longer have access.'),
      ).toBeVisible();
      await expect(page.getByText('fixture.png')).toHaveCount(0);
      await expect(page.getByText('Encoded dimensions')).toHaveCount(0);
    } finally {
      releaseImage();
      await page.unroute(previewPath);
    }
    await page.reload();
    await expect(
      page.getByText('This media item is unavailable or you no longer have access.'),
    ).toBeVisible();
    expect((await page.request.get(mediaAPI)).status()).toBe(404);
    expect((await page.request.get(preview)).status()).toBe(404);
    expect(requests.some((entry) => new URL(entry).pathname.endsWith('/original'))).toBe(false);
    expect(errors).toEqual([]);
  } finally {
    const current = await api.get(membership);
    expect(current.status()).toBe(200);
    expect(
      (
        await api.put(membership, {
          headers: { ...headers, 'If-Match': current.headers().etag! },
          data: { group_ids: [] },
        })
      ).status(),
    ).toBe(200);
  }
});
