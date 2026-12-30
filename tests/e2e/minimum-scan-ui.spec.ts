import { randomUUID } from 'node:crypto';
import {
  link as hardlink,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rmdir,
  stat,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { expect, reopenAdminPage, signIn } from './fixtures';
import { isolatedTest } from './isolated-fixtures';
import type { components } from '../../web/src/lib/api/schema';

isolatedTest.use({ realScan: true });

isolatedTest(
  'a fresh installation scans a read-only source and serves an authorized download',
  async ({ account, administrator, isolatedServer, page, request }) => {
    isolatedTest.setTimeout(90_000);
    const sourcePath = isolatedServer.scanSource;
    if (sourcePath === null) throw new Error('Missing isolated scan source');
    const sourceBefore = await stat(sourcePath, { bigint: true });
    const original = await readFile(sourcePath);
    const artifactPath = join(
      dirname(dirname(sourcePath)),
      '.gallerygo',
      'variants',
      'private.png',
    );
    const artifact = await readFile(artifactPath);
    expect(sourceBefore.mode & 0o777n).toBe(0o400n);
    expect(original).toEqual(
      Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAAEElEQVR4nGKSq9gCCAAA//8CCgFNa0v7mgAAAABJRU5ErkJggg==',
        'base64',
      ),
    );
    const { api, headers } = administrator;
    for (const path of ['/api/v2/admin/libraries', '/api/v2/admin/sources', '/api/v2/albums']) {
      const empty = await api.get(path);
      expect(empty.status()).toBe(200);
      expect(await empty.json()).toMatchObject({ items: [] });
    }
    // A fresh embedded worker may already have scheduled its empty search
    // maintenance pass. No source scan or other user job should exist yet.
    const initialJobs = await api.get('/api/v2/admin/jobs');
    expect(initialJobs.status()).toBe(200);
    const jobPage = (await initialJobs.json()) as components['schemas']['JobPage'];
    expect(jobPage.has_more).toBe(false);
    expect(jobPage.items.every((item) => item.kind === 'search_media_index')).toBe(true);
    const roots = await api.get('/api/v2/admin/source-roots');
    expect(roots.status()).toBe(200);
    expect(await roots.json()).toMatchObject({ items: [{ root_name: 'minimum-flow' }] });
    await page.goto('/login');
    await page.getByLabel('Username', { exact: true }).fill('e2e-owner');
    await page.getByLabel('Password', { exact: true }).fill(isolatedServer.password);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Account security' })).toBeVisible();
    const guide = page.locator('details').filter({ hasText: 'Set up your first album' });
    await guide.locator('summary').focus();
    await page.keyboard.press('Enter');
    await page.keyboard.press('Tab');
    await expect(guide.getByRole('link', { name: 'Create a library' })).toBeFocused();
    await expect
      .poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
      .toBe(true);
    await page.keyboard.press('Enter');
    await expect(page.getByText('No libraries are available on this page.')).toBeVisible();
    await expect(page.getByRole('main')).toBeFocused();
    const libraryWrites: string[] = [];
    page.on('request', (entry) => {
      if (
        entry.method() === 'POST' &&
        new URL(entry.url()).pathname === '/api/v2/admin/libraries'
      ) {
        libraryWrites.push(entry.url());
      }
    });

    // A cookie change without a cooperating-tab hint must not create a library
    // using a different session than the one displayed by the form.
    const replacementForLibrary = await page.request.post('/api/v2/auth/login', {
      headers: { Origin: isolatedServer.origin },
      data: { username: 'e2e-owner', password: isolatedServer.password },
    });
    expect(replacementForLibrary.status()).toBe(200);
    const librarySessionRefresh = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === '/api/v2/auth/me' && response.status() === 200,
    );
    await page.getByLabel('Library name').fill('Isolated real scan');
    await page.getByRole('button', { name: 'Create library', exact: true }).click();
    await librarySessionRefresh;
    await reopenAdminPage(page);
    await expect(page.getByLabel('Library name')).toHaveValue('');
    expect(libraryWrites).toHaveLength(0);

    await page.getByLabel('Library name').fill('Isolated real scan');
    const libraryResponse = page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        new URL(response.url()).pathname === '/api/v2/admin/libraries',
    );
    await page.getByRole('button', { name: 'Create library', exact: true }).click();
    const createdLibrary = await libraryResponse;
    expect(createdLibrary.status()).toBe(201);
    const library = (await createdLibrary.json()) as components['schemas']['Library'];
    expect(libraryWrites).toHaveLength(1);
    await expect(page.getByText('Created library Isolated real scan.')).toBeVisible();
    const policy = await api.get(`/api/v2/admin/libraries/${library.id}/access`);
    expect(policy.status()).toBe(200);
    expect(await policy.json()).toMatchObject({ group_ids: [] });

    await page.getByRole('link', { name: 'Sources', exact: true }).click();
    await page.getByRole('link', { name: 'Register source', exact: true }).click();
    await page.getByLabel('Declared source').selectOption('minimum-flow');
    await page.getByLabel('Active library').selectOption(library.id);
    expect(await page.getByLabel('Minimum files for a full scan').inputValue()).toBe('1');
    const sourceWrites: string[] = [];
    page.on('request', (entry) => {
      if (entry.method() === 'POST' && new URL(entry.url()).pathname === '/api/v2/admin/sources') {
        sourceWrites.push(entry.url());
      }
    });

    // The registration form must not submit after an unannounced session switch.
    const replacementForSource = await page.request.post('/api/v2/auth/login', {
      headers: { Origin: isolatedServer.origin },
      data: { username: 'e2e-owner', password: isolatedServer.password },
    });
    expect(replacementForSource.status()).toBe(200);
    const sourceSessionRefresh = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === '/api/v2/auth/me' && response.status() === 200,
    );
    await page.getByRole('button', { name: 'Register source', exact: true }).click();
    await sourceSessionRefresh;
    await reopenAdminPage(page);
    await expect(page.getByLabel('Declared source')).toBeVisible();
    expect(sourceWrites).toHaveLength(0);

    await page.getByLabel('Declared source').selectOption('minimum-flow');
    await page.getByLabel('Active library').selectOption(library.id);
    const sourceResponse = page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        new URL(response.url()).pathname === '/api/v2/admin/sources',
    );
    await page.getByRole('button', { name: 'Register source', exact: true }).click();
    const registered = await sourceResponse;
    expect(registered.status()).toBe(201);
    const source = (await registered.json()) as components['schemas']['Source'];
    expect(sourceWrites).toHaveLength(1);
    expect(source).toMatchObject({ scan_generation: 0, minimum_files: 1, library_id: library.id });
    await page.getByRole('link', { name: 'View source details' }).click();
    await expect(page.getByRole('button', { name: 'Start full scan' })).toBeVisible();
    const checkPath = `/api/v2/admin/sources/${source.id}/check`;
    const checkWrites: { tag: string; key: string }[] = [];
    page.on('request', (entry) => {
      if (entry.method() === 'POST' && new URL(entry.url()).pathname === checkPath) {
        checkWrites.push({
          tag: entry.headers()['if-match'] ?? '',
          key: entry.headers()['idempotency-key'] ?? '',
        });
      }
    });
    // A competing check advances the version without changing the page's session.
    const beforeCheck = await api.get(`/api/v2/admin/sources/${source.id}`);
    const originalTag = beforeCheck.headers().etag!;
    expect(originalTag).toBeTruthy();
    const competing = await api.post(checkPath, {
      headers: { ...headers, 'If-Match': originalTag, 'Idempotency-Key': randomUUID() },
    });
    expect(competing.status()).toBe(200);
    const conflictResponse = page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' && new URL(response.url()).pathname === checkPath,
    );
    await page.getByRole('button', { name: 'Check reachability' }).click();
    expect((await conflictResponse).status()).toBe(409);
    const checkConflict = page.getByRole('alert').filter({ hasText: 'The source changed.' });
    await expect(checkConflict).toBeVisible();
    expect(checkWrites).toHaveLength(1);
    expect(checkWrites[0]!.tag).toBe(originalTag);
    await checkConflict.getByRole('button', { name: 'Refresh' }).click();
    await expect(page.getByRole('button', { name: 'Check reachability' })).toBeVisible();

    // An unannounced cookie change must not let a stale page send a check.
    const replacementForCheck = await page.request.post('/api/v2/auth/login', {
      headers: { Origin: isolatedServer.origin },
      data: { username: 'e2e-owner', password: isolatedServer.password },
    });
    expect(replacementForCheck.status()).toBe(200);
    const checkSessionRefresh = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === '/api/v2/auth/me' && response.status() === 200,
    );
    await page.getByRole('button', { name: 'Check reachability' }).click();
    await checkSessionRefresh;
    await reopenAdminPage(page);
    await expect(page.getByRole('button', { name: 'Check reachability' })).toBeVisible();
    expect(checkWrites).toHaveLength(1);

    const scanRequests: string[] = [];
    const scanKeys: string[] = [];
    page.on('request', (entry) => {
      if (entry.method() === 'POST' && new URL(entry.url()).pathname === '/api/v2/admin/scans') {
        scanRequests.push(entry.url());
        scanKeys.push(entry.headers()['idempotency-key'] ?? '');
      }
    });

    // A source configuration change rotates the administrator scope. The old
    // page must refresh its identity before it can request the updated source.
    const currentSource = await api.get(`/api/v2/admin/sources/${source.id}`);
    expect(currentSource.status()).toBe(200);
    const changedSource = await api.patch(`/api/v2/admin/sources/${source.id}`, {
      headers: { ...headers, 'If-Match': currentSource.headers().etag! },
      data: { poll_interval_seconds: 70 },
    });
    expect(changedSource.status()).toBe(200);
    const scopeRefresh = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === '/api/v2/auth/me' && response.status() === 200,
    );
    await page.getByRole('button', { name: 'Start full scan' }).click();
    await scopeRefresh;
    await expect(page.getByRole('button', { name: 'Start full scan' })).toBeVisible();
    expect(scanRequests).toHaveLength(0);

    // A direct login changes the cookie without the built-in cross-tab hint.
    // The stale page must still refuse a token from the replacement session.
    const replacement = await page.request.post('/api/v2/auth/login', {
      headers: { Origin: isolatedServer.origin },
      data: { username: 'e2e-owner', password: isolatedServer.password },
    });
    expect(replacement.status()).toBe(200);
    const sessionRefresh = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === '/api/v2/auth/me' && response.status() === 200,
    );
    await page.getByRole('button', { name: 'Start full scan' }).click();
    await sessionRefresh;
    await reopenAdminPage(page);
    await expect(page.getByRole('button', { name: 'Start full scan' })).toBeVisible();
    expect(scanRequests).toHaveLength(0);

    const acceptedResponse = page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        new URL(response.url()).pathname === '/api/v2/admin/scans',
    );
    await page.getByRole('button', { name: 'Start full scan' }).click();
    const accepted = await acceptedResponse;
    expect(accepted.status()).toBe(202);
    const initial = (await accepted.json()) as components['schemas']['Job'];
    expect(scanRequests).toHaveLength(1);
    await expect(page.getByRole('link', { name: 'View scan job' })).toHaveAttribute(
      'href',
      `/admin/jobs/${encodeURIComponent(initial.id)}/details`,
    );
    let job = initial;
    await expect
      .poll(
        async () => {
          const response = await api.get(`/api/v2/admin/jobs/${initial.id}`);
          expect(response.status()).toBe(200);
          job = (await response.json()) as components['schemas']['Job'];
          if (!['queued', 'running', 'succeeded'].includes(job.status)) {
            throw new Error(`Real scan failed: ${job.status} ${job.error_code ?? ''}`);
          }
          return job.status;
        },
        { timeout: 30_000, intervals: [100, 250, 500] },
      )
      .toBe('succeeded');
    expect(job).toMatchObject({
      kind: 'scan',
      attempts: 1,
      total_known: true,
      total: 3,
      done: 3,
      succeeded: 3,
      failed: 0,
      skipped: 0,
      cancelled: 0,
    });
    // A second explicit browser request scans the same source after the first job finishes.
    const beforeAlbumsResponse = await api.get('/api/v2/albums');
    expect(beforeAlbumsResponse.status()).toBe(200);
    const beforeAlbums = (await beforeAlbumsResponse.json()) as components['schemas']['AlbumPage'];
    expect(beforeAlbums.items).toHaveLength(1);
    const beforeMediaResponse = await api.get(`/api/v2/albums/${beforeAlbums.items[0]!.id}/media`);
    expect(beforeMediaResponse.status()).toBe(200);
    const beforeMedia = (await beforeMediaResponse.json()) as components['schemas']['MediaPage'];
    expect(beforeMedia.items).toHaveLength(1);
    const beforeSourceResponse = await api.get(`/api/v2/admin/sources/${source.id}`);
    expect(beforeSourceResponse.status()).toBe(200);
    const beforeSource = (await beforeSourceResponse.json()) as components['schemas']['Source'];
    expect(beforeSource.scan_generation).toBeGreaterThan(0);
    await expect(page.getByText(/previous scan may still be running/)).toBeVisible();
    const repeatResponse = page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        new URL(response.url()).pathname === '/api/v2/admin/scans',
    );
    await page.getByRole('button', { name: 'Request another full scan' }).click();
    const repeated = await repeatResponse;
    expect(repeated.status()).toBe(202);
    const second = (await repeated.json()) as components['schemas']['Job'];
    expect(second.id).not.toBe(initial.id);
    expect(scanRequests).toHaveLength(2);
    expect(scanKeys[0]).toBeTruthy();
    expect(scanKeys[1]).toBeTruthy();
    expect(scanKeys[1]).not.toBe(scanKeys[0]);
    await expect(page.getByRole('link', { name: 'View scan job' })).toHaveAttribute(
      'href',
      `/admin/jobs/${encodeURIComponent(second.id)}/details`,
    );
    await expect
      .poll(
        async () => {
          const response = await api.get(`/api/v2/admin/jobs/${second.id}`);
          expect(response.status()).toBe(200);
          const current = (await response.json()) as components['schemas']['Job'];
          if (!['queued', 'running', 'succeeded'].includes(current.status)) {
            throw new Error(`Repeated scan failed: ${current.status} ${current.error_code ?? ''}`);
          }
          return current.status;
        },
        { timeout: 30_000, intervals: [100, 250, 500] },
      )
      .toBe('succeeded');
    const afterSourceResponse = await api.get(`/api/v2/admin/sources/${source.id}`);
    expect(afterSourceResponse.status()).toBe(200);
    const afterSource = (await afterSourceResponse.json()) as components['schemas']['Source'];
    expect(afterSource.scan_generation).toBeGreaterThan(beforeSource.scan_generation);
    await page.getByRole('link', { name: 'View scan job' }).click();
    await expect(page.getByRole('heading', { name: 'Job details' })).toBeVisible();
    await expect(page.getByText('Succeeded', { exact: true }).first()).toBeVisible();

    const albumsResponse = await api.get('/api/v2/albums');
    expect(albumsResponse.status()).toBe(200);
    const albums = (await albumsResponse.json()) as components['schemas']['AlbumPage'];
    expect(albums.items).toHaveLength(1);
    expect(albums.items[0]!.title).toBe('Album');
    expect(albums.items[0]!.id).toBe(beforeAlbums.items[0]!.id);
    const mediaResponse = await api.get(`/api/v2/albums/${albums.items[0]!.id}/media`);
    expect(mediaResponse.status()).toBe(200);
    const media = (await mediaResponse.json()) as components['schemas']['MediaPage'];
    expect(media.items).toHaveLength(1);
    expect(media.items[0]).toMatchObject({
      file_name: 'photo.png',
      kind: 'image',
      width: 1,
      height: 1,
    });
    expect(await readFile(artifactPath)).toEqual(artifact);
    const mediaID = media.items[0]!.id;
    const revision = media.items[0]!.revision;
    expect(mediaID).toBe(beforeMedia.items[0]!.id);
    expect(revision).toBeTruthy();
    expect(revision).toBe(beforeMedia.items[0]!.revision);
    const originalPath = `/api/v2/media/${mediaID}/original`;
    expect((await request.get(originalPath)).status()).toBe(401);

    // Explicitly enable original downloads through the administrator UI.
    const accountPath = `/api/v2/admin/users/${account.user.id}`;
    await page.getByRole('link', { name: 'Accounts', exact: true }).click();
    await page.getByRole('link', { name: `View account ${account.user.username}` }).click();
    await page.getByRole('button', { name: 'Allow original downloads' }).click();
    const permissionDialog = page.getByRole('alertdialog', { name: 'Allow original downloads?' });
    await expect(permissionDialog).toContainText(account.user.username);
    await expect(permissionDialog).toContainText('location and other private metadata');
    const permissionResponse = page.waitForResponse(
      (response) =>
        response.request().method() === 'PATCH' && new URL(response.url()).pathname === accountPath,
    );
    await permissionDialog.getByRole('button', { name: 'Confirm original access' }).click();
    expect((await permissionResponse).status()).toBe(200);
    await expect(page.getByText(/Original-download permission allowed/)).toBeVisible();
    expect(await (await api.get(accountPath)).json()).toMatchObject({
      active: true,
      download_original: true,
    });
    await signIn(page, account);
    await page.goto('/albums');
    await expect(page.getByText('No albums are available on this page.')).toBeVisible();
    expect((await page.request.get(originalPath)).status()).toBe(404);

    // Configure the required group and library access through browser controls.
    await page.goto('/login');
    await page.getByLabel('Username', { exact: true }).fill('e2e-owner');
    await page.getByLabel('Password', { exact: true }).fill(isolatedServer.password);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.getByRole('link', { name: 'Groups', exact: true }).click();
    await page.getByRole('link', { name: 'Set up access' }).click();
    await page.getByLabel('New group name').fill(`Minimum flow ${randomUUID()}`);
    const createdGroup = page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        new URL(response.url()).pathname === '/api/v2/admin/groups',
    );
    await page.getByRole('button', { name: 'Create group' }).click();
    const groupResponse = await createdGroup;
    expect(groupResponse.status()).toBe(201);
    const group = (await groupResponse.json()) as components['schemas']['Group'];
    await expect(page.getByText(/Change confirmed/)).toBeVisible();
    const memberPath = `/api/v2/admin/users/${account.user.id}/groups`;
    const policyPath = `/api/v2/admin/libraries/${library.id}/access`;
    await page.getByRole('button', { name: 'Refresh access settings' }).click();
    await page.getByLabel('Permission group').selectOption(group.id);
    await page.getByLabel('Active regular account').selectOption(account.user.id);
    const memberResponse = page.waitForResponse(
      (response) =>
        response.request().method() === 'PUT' && new URL(response.url()).pathname === memberPath,
    );
    await page.getByRole('button', { name: 'Add account to group' }).click();
    expect((await memberResponse).status()).toBe(200);
    await expect(page.getByText(/Change confirmed/)).toBeVisible();
    expect(await (await api.get(memberPath)).json()).toMatchObject({ group_ids: [group.id] });
    await page.getByRole('button', { name: 'Refresh access settings' }).click();
    await page.getByLabel('Permission group').selectOption(group.id);
    await page.getByLabel('Active library').selectOption(library.id);
    const grantResponse = page.waitForResponse(
      (response) =>
        response.request().method() === 'PUT' && new URL(response.url()).pathname === policyPath,
    );
    await page.getByRole('button', { name: 'Grant group library access' }).click();
    expect((await grantResponse).status()).toBe(200);
    await expect(page.getByText(/Change confirmed/)).toBeVisible();
    expect(await (await api.get(policyPath)).json()).toMatchObject({ group_ids: [group.id] });
    await signIn(page, account);
    const originalRequests: string[] = [];
    page.on('request', (entry) => {
      if (new URL(entry.url()).pathname === originalPath) originalRequests.push(entry.url());
    });
    await expect(page.locator('a[href^="/admin/"]')).toHaveCount(0);
    await page.getByRole('link', { name: 'Open my albums' }).press('Enter');
    await expect(page.getByRole('main')).toBeFocused();
    await page.locator('.gallery-grid').getByRole('link', { name: /Album/ }).click();
    await expect(page.getByRole('heading', { name: 'Album', exact: true })).toBeVisible();
    const ratingPath = `/api/v2/albums/${albums.items[0]!.id}/rating`;
    const favoritePath = `/api/v2/favorites/${albums.items[0]!.id}`;
    await page.getByRole('radio', { name: '4 stars' }).check();
    await page.getByRole('button', { name: 'Save rating' }).click();
    await expect(
      page.getByText('Rating request completed. Current values are shown.'),
    ).toBeVisible();
    const ratingBefore = await page.request.get(ratingPath);
    expect(ratingBefore.status()).toBe(200);
    expect(await ratingBefore.json()).toMatchObject({ rating: 4 });
    const favoriteBefore = await page.request.get(favoritePath);
    expect(favoriteBefore.status()).toBe(200);
    const targetCSRF = await page.request.get('/api/v2/auth/csrf');
    expect(targetCSRF.status()).toBe(200);
    const token = ((await targetCSRF.json()) as { token: string }).token;
    const favorite = await page.request.put(favoritePath, {
      headers: {
        Origin: isolatedServer.origin,
        'X-CSRF-Token': token,
        'If-Match': favoriteBefore.headers().etag!,
        'Idempotency-Key': randomUUID(),
      },
      data: {},
    });
    expect(favorite.status()).toBe(200);
    expect(await favorite.json()).toMatchObject({ favorited: true });
    const ratingETag = ratingBefore.headers().etag;
    const favoriteETag = favorite.headers().etag;
    expect(ratingETag).toBeTruthy();
    expect(favoriteETag).toBeTruthy();
    await page.getByRole('link', { name: 'View photo.png details' }).click();
    await expect(page.getByRole('heading', { name: 'photo.png' })).toBeVisible();
    await expect(page.getByText('Preview not shown')).toBeVisible();
    const variants = await page.request.get(`/api/v2/media/${mediaID}/variants`);
    expect(variants.status()).toBe(200);
    expect(await variants.json()).toMatchObject({ items: [] });
    expect(originalRequests).toEqual([]);
    const link = page.getByRole('link', { name: 'Download original' });
    const href = await link.getAttribute('href');
    expect(href).toBe(
      `${originalPath}?expected_user_id=${account.user.id}&expected_revision_id=${revision}`,
    );
    const downloadReady = page.waitForEvent('download');
    await link.click();
    const download = await downloadReady;
    expect(await download.failure()).toBeNull();
    expect(download.suggestedFilename()).toBe('photo.png');
    const saved = await download.path();
    expect(saved).not.toBeNull();
    expect(await readFile(saved!)).toEqual(original);
    expect(originalRequests).toHaveLength(1);

    // This fixture owns a fresh temporary source. Preserve the real file while
    // simulating a post-index symlink redirect into the reserved artifact tree.
    const head = await page.request.head(href!);
    expect(head.status()).toBe(200);
    const etag = head.headers().etag;
    expect(etag).toBeTruthy();
    const holding = await mkdtemp(join(dirname(sourcePath), '.redirect-test-'));
    const parked = join(holding, 'original.png');
    const reservedName = `redirect-${randomUUID()}.png`;
    const reservedLink = join(dirname(artifactPath), reservedName);
    try {
      // Identical inode, size, mtime and bytes rule out a stale-stat/hash rejection.
      await hardlink(sourcePath, reservedLink);
      try {
        // Even the ordinary indexed name is ambiguous while a private hard link exists.
        for (const method of ['get', 'head'] as const) {
          const ambiguous = await page.request[method](href!, {
            headers: { Range: 'bytes=0-3', 'If-None-Match': etag! },
          });
          expect(ambiguous.status()).toBe(503);
          expect(ambiguous.headers().etag).toBeUndefined();
          expect(ambiguous.headers()['content-range']).toBeUndefined();
        }
        expect(await readFile(sourcePath)).toEqual(original);
        await rename(sourcePath, parked);
        let redirected = false;
        try {
          await symlink(`../.gallerygo/variants/${reservedName}`, sourcePath);
          redirected = true;
          const denied = await page.request.get(href!, {
            headers: { Range: 'bytes=0-3', 'If-None-Match': etag! },
          });
          expect(denied.status()).toBe(503);
          expect(await denied.json()).toMatchObject({ code: 'SOURCE_UNAVAILABLE' });
          expect(denied.headers().etag).toBeUndefined();
          expect(denied.headers()['content-range']).toBeUndefined();
          expect((await page.request.head(href!)).status()).toBe(503);
        } finally {
          if (redirected) await unlink(sourcePath);
          await rename(parked, sourcePath);
        }
      } finally {
        await unlink(reservedLink);
      }
    } finally {
      await rmdir(holding);
    }
    const restoredOriginal = await page.request.get(href!);
    expect(restoredOriginal.status()).toBe(200);
    expect(await restoredOriginal.body()).toEqual(original);

    // Keep a separate target session to verify the real policy revocation.
    const targetLogin = () =>
      request.post('/api/v2/auth/login', {
        headers: { Origin: isolatedServer.origin },
        data: { username: account.user.username, password: account.password },
      });
    expect((await targetLogin()).status()).toBe(200);
    expect((await request.get(href!)).status()).toBe(200);
    await page.goto('/login');
    await page.getByLabel('Username', { exact: true }).fill('e2e-owner');
    await page.getByLabel('Password', { exact: true }).fill(isolatedServer.password);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Account security' })).toBeVisible({
      timeout: 10_000,
    });

    // Move only this test's marker outside its disposable source; never alter the original.
    const root = dirname(dirname(sourcePath));
    const marker = join(root, '.marker');
    const markerBytes = await readFile(marker);
    const markerBefore = await stat(marker, { bigint: true });
    const markerHolding = await mkdtemp(join(dirname(root), '.marker-loss-'));
    const heldMarker = join(markerHolding, 'marker');
    let markerMoved = false;
    let markerAlias = false;
    try {
      await rename(marker, heldMarker);
      markerMoved = true;
      await symlink('.gallerygo/variants/private.png', marker);
      markerAlias = true;
      await page.goto(`/admin/sources/${source.id}/details`);
      const aliasCheck = page.waitForResponse(
        (response) =>
          response.request().method() === 'POST' && new URL(response.url()).pathname === checkPath,
        { timeout: 10_000 },
      );
      await page.getByRole('button', { name: 'Check reachability' }).click({ timeout: 10_000 });
      const aliasObservation = await aliasCheck;
      expect(aliasObservation.status()).toBe(200);
      const aliasBody = await aliasObservation.json();
      expect(aliasBody).toMatchObject({
        state: 'unavailable',
        last_error_code: 'SOURCE_UNAVAILABLE',
        scan_generation: afterSource.scan_generation,
      });
      expect(JSON.stringify(aliasBody)).not.toContain(root);
      expect(JSON.stringify(aliasBody)).not.toContain('.gallerygo');
      await expect(page.getByText('Unavailable', { exact: true })).toBeVisible();
      expect(await readFile(artifactPath)).toEqual(artifact);
      await unlink(marker);
      markerAlias = false;
      const missingCheck = page.waitForResponse(
        (response) =>
          response.request().method() === 'POST' && new URL(response.url()).pathname === checkPath,
        { timeout: 10_000 },
      );
      await page.getByRole('button', { name: 'Check reachability' }).click({ timeout: 10_000 });
      const missingObservation = await missingCheck;
      expect(missingObservation.status()).toBe(200);
      expect(missingObservation.request().postData()).toBeNull();
      expect(await missingObservation.json()).toMatchObject({
        state: 'unavailable',
        last_error_code: 'SOURCE_UNAVAILABLE',
        scan_generation: afterSource.scan_generation,
      });
      await expect(page.getByText('Unavailable', { exact: true })).toBeVisible();
      const unavailableScan = page.getByRole('button', { name: 'Start full scan' });
      await expect(unavailableScan).toBeVisible({ timeout: 10_000 });
      const unavailableResponse = page.waitForResponse(
        (response) =>
          response.request().method() === 'POST' &&
          new URL(response.url()).pathname === '/api/v2/admin/scans',
        { timeout: 10_000 },
      );
      await unavailableScan.click({ timeout: 10_000 });
      const unavailableRequest = await unavailableResponse;
      expect(unavailableRequest.status()).toBe(202);
      const unavailableJob = (await unavailableRequest.json()) as components['schemas']['Job'];
      await expect
        .poll(
          async () => {
            const response = await api.get(`/api/v2/admin/jobs/${unavailableJob.id}`);
            expect(response.status()).toBe(200);
            const current = (await response.json()) as components['schemas']['Job'];
            if (current.status === 'dead') expect(current.error_code).toBe('SOURCE_UNAVAILABLE');
            return current.status;
          },
          { timeout: 30_000, intervals: [100, 250, 500] },
        )
        .toBe('dead');
      await page.getByRole('link', { name: 'View scan job' }).click();
      await expect(page.getByText('Dead', { exact: true }).first()).toBeVisible();
      await expect(
        page.getByText('The configured source or mount marker is unavailable.').first(),
      ).toBeVisible();
      const unavailableSource = await api.get(`/api/v2/admin/sources/${source.id}`);
      expect(unavailableSource.status()).toBe(200);
      expect(await unavailableSource.json()).toMatchObject({
        state: 'unavailable',
        scan_generation: afterSource.scan_generation,
        last_error_code: 'SOURCE_UNAVAILABLE',
      });
      const preservedAlbum = await request.get(`/api/v2/albums/${albums.items[0]!.id}`);
      expect(preservedAlbum.status()).toBe(200);
      expect(await preservedAlbum.json()).toMatchObject({ id: albums.items[0]!.id });
      const preservedMedia = await request.get(`/api/v2/media/${mediaID}`);
      expect(preservedMedia.status()).toBe(200);
      expect(await preservedMedia.json()).toMatchObject({ id: mediaID, revision });
      const preservedRating = await request.get(ratingPath);
      expect(preservedRating.status()).toBe(200);
      expect(await preservedRating.json()).toMatchObject({ rating: 4 });
      expect(preservedRating.headers().etag).toBe(ratingETag);
      const preservedFavorite = await request.get(favoritePath);
      expect(preservedFavorite.status()).toBe(200);
      expect(await preservedFavorite.json()).toMatchObject({ favorited: true });
      expect(preservedFavorite.headers().etag).toBe(favoriteETag);
      const missingOriginal = await request.get(href!);
      expect(missingOriginal.status()).toBe(503);
      expect(await missingOriginal.json()).toMatchObject({ code: 'SOURCE_UNAVAILABLE' });
      expect(missingOriginal.headers().etag).toBeUndefined();
      expect((await request.head(href!)).status()).toBe(503);
      expect(await readFile(sourcePath)).toEqual(original);
    } finally {
      if (markerAlias) await unlink(marker);
      if (markerMoved) await rename(heldMarker, marker);
      await rmdir(markerHolding);
    }
    expect(await readFile(marker)).toEqual(markerBytes);
    const markerAfter = await stat(marker, { bigint: true });
    expect(markerAfter.mode).toBe(markerBefore.mode);
    expect(markerAfter.size).toBe(markerBefore.size);
    expect(markerAfter.mtimeNs).toBe(markerBefore.mtimeNs);
    await page.goto(`/admin/sources/${source.id}/details`);
    const restoredCheck = page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' && new URL(response.url()).pathname === checkPath,
      { timeout: 10_000 },
    );
    await page.getByRole('button', { name: 'Check reachability' }).click({ timeout: 10_000 });
    const restoredObservation = await restoredCheck;
    expect(restoredObservation.status()).toBe(200);
    expect(await restoredObservation.json()).toMatchObject({
      state: 'healthy',
      scan_generation: afterSource.scan_generation,
    });
    await expect(page.getByText('Healthy', { exact: true })).toBeVisible();
    expect(checkWrites).toHaveLength(4);
    expect(new Set(checkWrites.map((entry) => entry.key)).size).toBe(4);
    expect(checkWrites.every((entry) => entry.tag && entry.key)).toBe(true);
    const recoveryScan = page.getByRole('button', { name: 'Start full scan' });
    await expect(recoveryScan).toBeVisible({ timeout: 10_000 });
    const recoveryResponse = page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        new URL(response.url()).pathname === '/api/v2/admin/scans',
      { timeout: 10_000 },
    );
    await recoveryScan.click({ timeout: 10_000 });
    const recoveryRequest = await recoveryResponse;
    expect(recoveryRequest.status()).toBe(202);
    const recoveryJob = (await recoveryRequest.json()) as components['schemas']['Job'];
    await expect
      .poll(
        async () => {
          const response = await api.get(`/api/v2/admin/jobs/${recoveryJob.id}`);
          expect(response.status()).toBe(200);
          const current = (await response.json()) as components['schemas']['Job'];
          if (!['queued', 'running', 'succeeded'].includes(current.status)) {
            throw new Error(`Recovery scan failed: ${current.status} ${current.error_code ?? ''}`);
          }
          return current.status;
        },
        { timeout: 30_000, intervals: [100, 250, 500] },
      )
      .toBe('succeeded');
    await page.getByRole('link', { name: 'View scan job' }).click();
    await expect(page.getByText('Succeeded', { exact: true }).first()).toBeVisible();
    const recoveredSource = await api.get(`/api/v2/admin/sources/${source.id}`);
    expect(recoveredSource.status()).toBe(200);
    const recovered = (await recoveredSource.json()) as components['schemas']['Source'];
    expect(recovered.state).toBe('healthy');
    expect(recovered.scan_generation).toBeGreaterThan(afterSource.scan_generation);
    const recoveredMedia = await request.get(`/api/v2/media/${mediaID}`);
    expect(recoveredMedia.status()).toBe(200);
    expect(await recoveredMedia.json()).toMatchObject({ id: mediaID, revision });
    const recoveredRating = await request.get(ratingPath);
    expect(recoveredRating.status()).toBe(200);
    expect(await recoveredRating.json()).toMatchObject({ rating: 4 });
    expect(recoveredRating.headers().etag).toBe(ratingETag);
    const recoveredFavorite = await request.get(favoritePath);
    expect(recoveredFavorite.status()).toBe(200);
    expect(await recoveredFavorite.json()).toMatchObject({ favorited: true });
    expect(recoveredFavorite.headers().etag).toBe(favoriteETag);
    const recoveredOriginal = await request.get(href!);
    expect(recoveredOriginal.status()).toBe(200);
    expect(await recoveredOriginal.body()).toEqual(original);

    // Simulate a new arrival in the disposable fixture without replacing the original.
    const arrival = join(dirname(sourcePath), 'arrival.png');
    await writeFile(arrival, original, { flag: 'wx', mode: 0o400 });
    const addedBefore = await stat(arrival, { bigint: true });
    await page.goto(`/admin/sources/${source.id}/details`);
    const mode = page.getByRole('combobox', { name: 'Scan mode' });
    await expect(mode).toHaveValue('full');
    await mode.selectOption('incremental');
    const incrementalResponse = page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        new URL(response.url()).pathname === '/api/v2/admin/scans',
      { timeout: 10_000 },
    );
    await page.getByRole('button', { name: 'Start incremental scan' }).press('Enter');
    const incremental = await incrementalResponse;
    expect(incremental.status()).toBe(202);
    expect(incremental.request().postDataJSON()).toEqual({
      mode: 'incremental',
      source_id: source.id,
    });
    const incrementalJob = (await incremental.json()) as components['schemas']['Job'];
    expect(incrementalJob.id).not.toBe(recoveryJob.id);
    await expect(page.getByRole('link', { name: 'View scan job' })).toHaveAttribute(
      'href',
      `/admin/jobs/${incrementalJob.id}/details`,
    );
    await expect
      .poll(
        async () => {
          const response = await api.get(`/api/v2/admin/jobs/${incrementalJob.id}`);
          expect(response.status()).toBe(200);
          return ((await response.json()) as components['schemas']['Job']).status;
        },
        { timeout: 15_000, intervals: [100, 250, 500] },
      )
      .toBe('succeeded');
    const updated = (await (
      await api.get(`/api/v2/admin/sources/${source.id}`)
    ).json()) as components['schemas']['Source'];
    expect(updated.scan_generation).toBeGreaterThan(recovered.scan_generation);
    expect(recovered.last_full_scan_at).toBeTruthy();
    expect(updated.last_full_scan_at).toBe(recovered.last_full_scan_at);
    const refreshed = await request.get(`/api/v2/albums/${albums.items[0]!.id}/media`);
    expect(refreshed.status()).toBe(200);
    const current = (await refreshed.json()) as components['schemas']['MediaPage'];
    expect(current.items).toHaveLength(2);
    expect(current.items.find((item) => item.file_name === 'photo.png')).toMatchObject({
      id: mediaID,
      revision,
    });
    expect(current.items.find((item) => item.file_name === 'arrival.png')).toMatchObject({
      kind: 'image',
      width: 1,
      height: 1,
    });
    expect((await request.get(ratingPath)).headers().etag).toBe(ratingETag);
    expect((await request.get(favoritePath)).headers().etag).toBe(favoriteETag);
    expect(await readFile(arrival)).toEqual(original);
    expect(await stat(arrival, { bigint: true })).toMatchObject({
      ino: addedBefore.ino,
      mode: addedBefore.mode,
      mtimeNs: addedBefore.mtimeNs,
    });
    // A sibling folder is visible to the inventory walk but outside the requested update.
    const sibling = join(root, 'Sibling');
    await mkdir(sibling);
    const outside = join(sibling, 'outside.png');
    const inside = join(dirname(sourcePath), 'inside.png');
    for (const path of [inside, outside])
      await writeFile(path, original, { flag: 'wx', mode: 0o400 });
    const targetID = albums.items[0]!.id;
    await page.goto(`/albums/${targetID}`);
    const edit = page.getByRole('button', { name: 'Edit album name' });
    const title = page.getByRole('textbox', { name: 'Album display name' });
    await edit.press('Enter');
    await expect(title).toHaveValue('Album');
    await title.fill('Cancelled');
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await edit.click();
    await expect(title).toHaveValue('Album');
    const metadataPath = `/api/v2/admin/albums/${targetID}`;
    const metadata = await api.get(metadataPath);
    const changed = await api.patch(metadataPath, {
      headers: {
        ...headers,
        'If-Match': metadata.headers().etag!,
        'Idempotency-Key': randomUUID(),
      },
      data: { display_name: 'Concurrent name' },
    });
    expect(changed.status()).toBe(200);
    await title.fill('Stale edit');
    await title.press('Enter');
    await expect(page.getByRole('alert')).toContainText('The album changed elsewhere');
    await page.getByRole('button', { name: 'Reload album' }).click();
    await expect(page.getByRole('heading', { name: 'Concurrent name' })).toBeVisible();
    await edit.press('Enter');
    const displayName = '冬季旅行 & Family';
    await title.fill(displayName);
    await title.press('Enter');
    await expect(page.getByRole('heading', { name: displayName })).toBeVisible();
    const searchResult = await request.get(
      `/api/v2/albums?title_contains=${encodeURIComponent('冬季')}`,
    );
    expect(searchResult.status()).toBe(200);
    expect(await searchResult.json()).toMatchObject({
      items: [{ id: targetID, title: displayName }],
    });
    const editCover = page.getByRole('button', { name: 'Edit cover' });
    const choice = page.getByRole('combobox', { name: 'Album cover' });
    const saveCover = page.getByRole('button', { name: 'Save cover' });
    const arrivalID = current.items.find((item) => item.file_name === 'arrival.png')!.id;
    await editCover.press('Enter');
    await choice.selectOption(`image:${arrivalID}`);
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    expect(await (await api.get(metadataPath)).json()).toMatchObject({ cover_override_id: null });
    await editCover.click();
    await expect(saveCover).toBeDisabled();
    await choice.selectOption(`image:${arrivalID}`);
    await saveCover.press('Enter');
    await expect(editCover).toBeEnabled();
    expect(await (await request.get(`/api/v2/albums/${targetID}`)).json()).toMatchObject({
      title: displayName,
      cover_media_id: arrivalID,
    });
    const targetReply = page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        new URL(response.url()).pathname === '/api/v2/admin/scans',
      { timeout: 10_000 },
    );
    await page.getByRole('button', { name: 'Scan this album' }).press('Enter');
    const target = await targetReply;
    expect(target.status()).toBe(202);
    expect(target.request().postDataJSON()).toEqual({ mode: 'incremental', album_id: targetID });
    const targetJob = (await target.json()) as components['schemas']['Job'];
    expect(targetJob.resource_key).toBe(`album:${targetID}`);
    await expect(page.getByRole('link', { name: 'View scan job' })).toHaveAttribute(
      'href',
      `/admin/jobs/${targetJob.id}/details`,
    );
    await expect
      .poll(
        async () => {
          const response = await api.get(`/api/v2/admin/jobs/${targetJob.id}`);
          expect(response.status()).toBe(200);
          return ((await response.json()) as components['schemas']['Job']).status;
        },
        { timeout: 15_000, intervals: [100, 250, 500] },
      )
      .toBe('succeeded');
    await page.reload();
    await expect(page.getByRole('heading', { name: displayName })).toBeVisible();
    await edit.click();
    await page.getByRole('checkbox', { name: 'Use indexed name: Album' }).check();
    await expect(title).toHaveValue('Album');
    await page.getByRole('button', { name: 'Save album name' }).press('Enter');
    await expect(page.getByRole('heading', { name: 'Album', exact: true })).toBeVisible();
    expect(await (await api.get(metadataPath)).json()).toMatchObject({
      source_name: 'Album',
      display_name: null,
      cover_override_id: arrivalID,
    });
    await editCover.click();
    await expect(page.getByText('Preferred image: arrival.png')).toBeVisible();
    await choice.selectOption('auto');
    await saveCover.press('Enter');
    await expect(editCover).toBeEnabled();
    expect(await (await api.get(metadataPath)).json()).toMatchObject({
      cover_override_id: null,
      cover_media_id: arrivalID,
      display_name: null,
    });
    const selected = await api.get(`/api/v2/albums/${targetID}/media`);
    expect(selected.status()).toBe(200);
    const items = ((await selected.json()) as components['schemas']['MediaPage']).items;
    expect(items.map((item) => item.file_name).sort()).toEqual([
      'arrival.png',
      'inside.png',
      'photo.png',
    ]);
    expect(items.find((item) => item.id === mediaID)?.revision).toBe(revision);
    const outsideResults = await api.get('/api/v2/media?filename_contains=outside.png');
    expect(outsideResults.status()).toBe(200);
    expect(await outsideResults.json()).toMatchObject({ items: [], has_more: false });
    expect((await request.get(ratingPath)).headers().etag).toBe(ratingETag);
    expect((await request.get(favoritePath)).headers().etag).toBe(favoriteETag);
    for (const path of [inside, outside]) expect(await readFile(path)).toEqual(original);
    await page.getByRole('link', { name: 'Accounts', exact: true }).click();
    await page.getByRole('link', { name: `View account ${account.user.username}` }).click();
    await page.getByRole('button', { name: 'Revoke original downloads' }).click();
    const revokeDialog = page.getByRole('alertdialog', { name: 'Revoke original downloads?' });
    await expect(revokeDialog).toContainText('Previously downloaded files cannot be recalled');
    const revokeOriginal = page.waitForResponse(
      (response) =>
        response.request().method() === 'PATCH' && new URL(response.url()).pathname === accountPath,
    );
    await revokeDialog.getByRole('button', { name: 'Confirm revocation' }).click();
    expect((await revokeOriginal).status()).toBe(200);
    await expect(page.getByText(/Original-download permission revoked/)).toBeVisible();
    expect((await request.get(`/api/v2/libraries/${library.id}`)).status()).toBe(401);
    expect((await targetLogin()).status()).toBe(200);
    expect((await request.get(`/api/v2/libraries/${library.id}`)).status()).toBe(200);
    for (const method of ['get', 'head'] as const) {
      for (const requestHeaders of [{}, { Range: 'bytes=0-0' }, { 'If-None-Match': etag! }]) {
        const denied = await request[method](href!, { headers: requestHeaders });
        expect(denied.status()).toBe(404);
        expect(denied.headers().etag).toBeUndefined();
        expect(denied.headers()['content-range']).toBeUndefined();
      }
    }
    const membership = await api.get(memberPath);
    expect(membership.status()).toBe(200);
    const revoked = await api.put(memberPath, {
      headers: { ...headers, 'If-Match': membership.headers().etag! },
      data: { group_ids: [] },
    });
    expect(revoked.status()).toBe(200);
    expect((await request.get(`/api/v2/libraries/${library.id}`)).status()).toBe(404);
    const sourceAfter = await stat(sourcePath, { bigint: true });
    expect(sourceAfter.mode).toBe(sourceBefore.mode);
    expect(sourceAfter.size).toBe(sourceBefore.size);
    expect(sourceAfter.mtimeNs).toBe(sourceBefore.mtimeNs);
    expect(await readFile(sourcePath)).toEqual(original);
  },
);
