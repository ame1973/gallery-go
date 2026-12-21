import { readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { expect } from './fixtures';
import { isolatedTest } from './isolated-fixtures';
import type { components } from '../../web/src/lib/api/schema';

// Give this source-mutating scenario a separate worker-local server from other scans.
const diagnosticsTest = isolatedTest.extend<object, { diagnosticsWorker: void }>({
  diagnosticsWorker: [
    async ({}, use) => {
      await use(undefined);
    },
    { scope: 'worker', auto: true },
  ],
});
diagnosticsTest.use({ realScan: true });

// A 12x7 JPEG generated using Go's standard image/jpeg encoder.
const plainJPEG = Buffer.from(
  '/9j/2wCEAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDIBCQkJDAsMGA0NGDIhHCEyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMv/AABEIAAcADAMBIgACEQEDEQH/xAGiAAABBQEBAQEBAQAAAAAAAAAAAQIDBAUGBwgJCgsQAAIBAwMCBAMFBQQEAAABfQECAwAEEQUSITFBBhNRYQcicRQygZGhCCNCscEVUtHwJDNicoIJChYXGBkaJSYnKCkqNDU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2drh4uPk5ebn6Onq8fLz9PX29/j5+gEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoLEQACAQIEBAMEBwUEBAABAncAAQIDEQQFITEGEkFRB2FxEyIygQgUQpGhscEJIzNS8BVictEKFiQ04SXxFxgZGiYnKCkqNTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqCg4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2dri4+Tl5ufo6ery8/T19vf4+fr/2gAMAwEAAhEDEQA/APn+iiigD//Z',
  'base64',
);

function jpegWithOrientation(): Buffer {
  const tiff = Buffer.alloc(26);
  tiff.write('II', 0, 'ascii');
  tiff.writeUInt16LE(42, 2);
  tiff.writeUInt32LE(8, 4);
  tiff.writeUInt16LE(1, 8);
  tiff.writeUInt16LE(0x0112, 10);
  tiff.writeUInt16LE(3, 12);
  tiff.writeUInt32LE(1, 14);
  tiff.writeUInt16LE(6, 18);
  const payload = Buffer.concat([Buffer.from('Exif\0\0', 'binary'), tiff]);
  const marker = Buffer.from([0xff, 0xe1, 0, 0]);
  marker.writeUInt16BE(payload.length + 2, 2);
  return Buffer.concat([plainJPEG.subarray(0, 2), marker, payload, plainJPEG.subarray(2)]);
}

diagnosticsTest(
  'real scans expose corrupt JPEG diagnostics without modifying the source',
  async ({ account, administrator, isolatedServer, page, request }) => {
    diagnosticsTest.setTimeout(75_000);
    const pngPath = isolatedServer.scanSource;
    if (pngPath === null) throw new Error('Missing isolated scan source');
    const jpegPath = join(dirname(pngPath), 'oriented.jpg');
    const corruptPath = join(dirname(pngPath), 'broken.jpg');
    const jpeg = jpegWithOrientation();
    const corrupt = Buffer.from('not a valid JPEG');
    await writeFile(jpegPath, jpeg, { flag: 'wx', mode: 0o400 });
    await writeFile(corruptPath, corrupt, { flag: 'wx', mode: 0o400 });
    const png = await readFile(pngPath);
    const before = await Promise.all(
      [pngPath, jpegPath, corruptPath].map((name) => stat(name, { bigint: true })),
    );
    const { api } = administrator;

    await page.goto('/login');
    await page.getByLabel('Username', { exact: true }).fill('e2e-owner');
    await page.getByLabel('Password', { exact: true }).fill(isolatedServer.password);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Account security' })).toBeVisible();
    await page.getByRole('link', { name: 'Libraries', exact: true }).click();
    await page.getByLabel('Library name').fill('Input diagnostics');
    const libraryResponse = page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        new URL(response.url()).pathname === '/api/v2/admin/libraries',
      { timeout: 10_000 },
    );
    await page.getByRole('button', { name: 'Create library', exact: true }).click();
    const created = await libraryResponse;
    expect(created.status()).toBe(201);
    const library = (await created.json()) as components['schemas']['Library'];
    await page.getByRole('link', { name: 'Sources', exact: true }).click();
    await page.getByRole('link', { name: 'Register source', exact: true }).click();
    await page.getByLabel('Declared source').selectOption('minimum-flow');
    await page.getByLabel('Active library').selectOption(library.id);
    const sourceResponse = page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        new URL(response.url()).pathname === '/api/v2/admin/sources',
      { timeout: 10_000 },
    );
    await page.getByRole('button', { name: 'Register source', exact: true }).click();
    expect((await sourceResponse).status()).toBe(201);
    await page.getByRole('link', { name: 'View source details' }).click();
    const scan = page.getByRole('button', { name: 'Start full scan' });
    await expect(scan).toBeVisible({ timeout: 10_000 });
    const scanResponse = page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        new URL(response.url()).pathname === '/api/v2/admin/scans',
      { timeout: 10_000 },
    );
    await scan.click({ timeout: 10_000 });
    const accepted = await scanResponse;
    expect(accepted.status()).toBe(202);
    const job = (await accepted.json()) as components['schemas']['Job'];
    let result = job;
    await expect
      .poll(
        async () => {
          const response = await api.get(`/api/v2/admin/jobs/${job.id}`);
          expect(response.status()).toBe(200);
          result = (await response.json()) as components['schemas']['Job'];
          return result.status;
        },
        { timeout: 25_000, intervals: [100, 250, 500] },
      )
      .toBe('failed');
    expect(result.failed).toBeGreaterThan(0);
    expect(result.total_known).toBe(true);
    await page.getByRole('link', { name: 'View scan job' }).click();
    await expect(page.getByText('Failed', { exact: true }).first()).toBeVisible();
    const issues = page
      .locator('section')
      .filter({ has: page.getByRole('heading', { name: 'Scan diagnostics' }) });
    await expect(issues.getByText('Album/broken.jpg')).toBeVisible();
    await expect(issues.getByText('INVALID_MEDIA')).toBeVisible();
    await expect(issues.getByText('The input media could not be validated.')).toBeVisible();
    await expect(issues).not.toContainText(dirname(dirname(pngPath)));

    const issuesPath = `/api/v2/admin/jobs/${job.id}/issues`;
    expect((await request.get(issuesPath)).status()).toBe(401);
    const albumsResponse = await api.get('/api/v2/albums');
    expect(albumsResponse.status()).toBe(200);
    const albums = (await albumsResponse.json()) as components['schemas']['AlbumPage'];
    expect(albums.items).toHaveLength(1);
    const mediaResponse = await api.get(`/api/v2/albums/${albums.items[0]!.id}/media`);
    expect(mediaResponse.status()).toBe(200);
    const media = (await mediaResponse.json()) as components['schemas']['MediaPage'];
    const pngItem = media.items.find((item) => item.file_name === 'photo.png');
    const jpegItem = media.items.find((item) => item.file_name === 'oriented.jpg');
    expect(pngItem).toMatchObject({ kind: 'image', width: 1, height: 1, codec: 'png' });
    expect(jpegItem).toMatchObject({
      kind: 'image',
      width: 12,
      height: 7,
      codec: 'jpeg',
      orientation: 6,
    });
    if (!jpegItem) throw new Error('JPEG metadata is missing');
    expect((await request.get(`/api/v2/media/${jpegItem.id}`)).status()).toBe(401);
    expect(
      (
        await request.post('/api/v2/auth/login', {
          headers: { Origin: isolatedServer.origin },
          data: { username: account.user.username, password: account.password },
        })
      ).status(),
    ).toBe(200);
    expect((await request.get(issuesPath)).status()).toBe(403);
    expect((await request.get(`/api/v2/media/${jpegItem.id}`)).status()).toBe(404);

    await page.goto(`/inspect/${jpegItem.id}/details`);
    await expect(page.getByRole('heading', { name: 'oriented.jpg' })).toBeVisible();
    await expect(page.getByText('12 × 7 px')).toBeVisible();
    await expect(page.getByText('Preview not shown')).toBeVisible();
    const variants = await api.get(`/api/v2/media/${jpegItem.id}/variants`);
    expect(variants.status()).toBe(200);
    expect(await variants.json()).toMatchObject({ items: [] });

    for (const [index, entry] of [
      { path: pngPath, bytes: png },
      { path: jpegPath, bytes: jpeg },
      { path: corruptPath, bytes: corrupt },
    ].entries()) {
      const after = await stat(entry.path, { bigint: true });
      expect(after.mode).toBe(before[index]!.mode);
      expect(after.size).toBe(before[index]!.size);
      expect(after.mtimeNs).toBe(before[index]!.mtimeNs);
      expect(await readFile(entry.path)).toEqual(entry.bytes);
    }
  },
);
