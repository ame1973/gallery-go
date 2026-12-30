import { randomUUID } from 'node:crypto';
import { expect, signIn, test } from './fixtures';
import type { components } from '../../web/src/lib/api/schema';

test('HTTPS personal collections keep owned hierarchy, receipts and favorite assignments separate from grants', async ({
  account,
  administrator,
  page,
  context,
  request,
}, testInfo) => {
  const prefix = `favorite-collections-${testInfo.project.name}`;
  const album = `${prefix}-album`;
  const { api, headers } = administrator;
  const createdGroup = await api.post('/api/v2/admin/groups', {
    headers: { ...headers, 'Idempotency-Key': randomUUID() },
    data: { name: `Collection readers-${randomUUID()}` },
  });
  expect(createdGroup.status()).toBe(201);
  const group = (await createdGroup.json()) as components['schemas']['Group'];
  const path = '/api/v2/favorite-collections';
  type Collection = components['schemas']['FavoriteCollection'];
  type Page = components['schemas']['FavoriteCollectionPage'];
  try {
    expect((await request.get(path)).status()).toBe(401);
    await signIn(page, account);
    for (const grant of [
      `/api/v2/admin/libraries/${prefix}-library/access`,
      `/api/v2/admin/users/${account.user.id}/groups`,
    ]) {
      const current = await api.get(grant);
      expect(current.status()).toBe(200);
      expect(
        (
          await api.put(grant, {
            headers: { ...headers, 'If-Match': current.headers().etag! },
            data: { group_ids: [group.id] },
          })
        ).status(),
      ).toBe(200);
    }
    const csrfResponse = await context.request.get('/api/v2/auth/csrf');
    expect(csrfResponse.status()).toBe(200);
    const csrf = (await csrfResponse.json()) as {
      token: string;
      user_id: string;
      scope_id: string;
      session_id: string;
    };
    let ownHeaders = { Origin: headers.Origin, 'X-CSRF-Token': csrf.token };
    const createKey = randomUUID();
    const rootResponse = await context.request.post(path, {
      headers: { ...ownHeaders, 'Idempotency-Key': createKey },
      data: { name: '  Trips  ' },
    });
    expect(rootResponse.status()).toBe(201);
    expect(rootResponse.headers()['cache-control']).toBe('private, no-store');
    const root = (await rootResponse.json()) as Collection;
    expect(root).toMatchObject({ name: 'Trips', parent_id: null, version: 1 });
    expect(root.created_at).toBe(root.updated_at);
    expect(rootResponse.headers().location).toBe(`${path}/${root.id}`);
    expect((await api.get(`${path}/${root.id}`)).status()).toBe(404);
    const childResponse = await context.request.post(path, {
      headers: { ...ownHeaders, 'Idempotency-Key': randomUUID() },
      data: { name: 'Summer', parent_id: root.id },
    });
    expect(childResponse.status()).toBe(201);
    const child = (await childResponse.json()) as Collection;
    expect(child).toMatchObject({ name: 'Summer', parent_id: root.id, version: 1 });
    await page.goto('/albums');
    const link = page.getByRole('link', { name: 'Collections', exact: true });
    await link.focus();
    await page.keyboard.press('Enter');
    const name = page.getByRole('textbox', { name: 'Collection name' });
    const create = page.getByRole('button', { name: 'Create collection' });
    await expect(page.getByText('Trips', { exact: true })).toBeVisible();
    await expect(page.getByText('Summer', { exact: true })).toHaveCount(0);
    await name.fill('  Trips  ');
    await create.click();
    await expect(page.getByText(/already have a collection/)).toBeVisible();
    await expect(create).toBeDisabled();
    await name.fill('  旅行 & Family  ');
    await name.press('Enter');
    await expect(page.getByText('旅行 & Family', { exact: true })).toBeVisible();
    await expect(name).toHaveValue('');
    await page.reload();
    await expect(page.getByText('旅行 & Family', { exact: true })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(
      false,
    );
    const roots = (await (await context.request.get(`${path}?root=true`)).json()) as Page;
    const secondRoot = roots.items.find((item) => item.name === '旅行 & Family');
    expect(secondRoot).toMatchObject({ parent_id: null, version: 1 });
    expect((await api.get(`${path}/${secondRoot!.id}`)).status()).toBe(404);
    const children = await context.request.get(`${path}?parent_id=${encodeURIComponent(root.id)}`);
    expect(children.status()).toBe(200);
    expect((await children.json()) as Page).toMatchObject({
      items: [{ id: child.id, parent_id: root.id }],
      has_more: false,
      next_cursor: null,
    });
    const first = await context.request.get(`${path}?root=true&limit=1`);
    expect(first.status()).toBe(200);
    const firstPage = (await first.json()) as Page;
    expect(firstPage.items).toHaveLength(1);
    expect(firstPage.next_cursor).not.toBeNull();
    const continued = new URLSearchParams({
      root: 'true',
      limit: '100',
      cursor: firstPage.next_cursor!,
    });
    const last = await context.request.get(`${path}?${continued}`);
    expect(last.status()).toBe(200);
    const lastPage = (await last.json()) as Page;
    expect(lastPage.items).toHaveLength(1);
    expect(lastPage.has_more).toBe(false);
    expect((await api.get(`${path}?${continued}`)).status()).toBe(400);
    expect(
      (
        await context.request.get(
          `${path}?parent_id=${encodeURIComponent(root.id)}&cursor=${encodeURIComponent(firstPage.next_cursor!)}`,
        )
      ).status(),
    ).toBe(400);

    const favoritePath = `/api/v2/favorites/${album}`;
    const initial = await context.request.get(favoritePath);
    expect(initial.status()).toBe(200);
    const albumBefore = await (await context.request.get(`/api/v2/albums/${album}`)).json();
    const favoriteKey = randomUUID();
    const favorite = await context.request.put(favoritePath, {
      headers: {
        ...ownHeaders,
        'If-Match': initial.headers().etag!,
        'Idempotency-Key': favoriteKey,
      },
      data: { collection_id: child.id },
    });
    expect(favorite.status()).toBe(200);
    expect(await favorite.json()).toMatchObject({ favorited: true, collection_id: child.id });
    const albums = async (selector: Record<string, string>) => {
      const query = new URLSearchParams({ library_id: `${prefix}-library`, ...selector });
      const response = await context.request.get(`/api/v2/albums?${query}`);
      expect(response.status()).toBe(200);
      expect(response.headers()['cache-control']).toBe('private, no-store');
      return (await response.json()) as components['schemas']['AlbumPage'];
    };
    expect(
      (await albums({ favorite_collection_id: child.id })).items.map((item) => item.id),
    ).toEqual([album]);
    expect((await albums({ favorite_collection_id: root.id })).items).toEqual([]);
    expect((await albums({ favorite_unfiled: 'true' })).items).toEqual([]);
    expect((await albums({ favorite_collection_id: randomUUID() })).items).toEqual([]);
    expect(
      (
        (await (
          await api.get(`/api/v2/albums?favorite_collection_id=${child.id}`)
        ).json()) as components['schemas']['AlbumPage']
      ).items,
    ).toEqual([]);
    expect(
      (
        await context.request.get(
          `/api/v2/albums?favorite=false&favorite_collection_id=${child.id}`,
        )
      ).status(),
    ).toBe(400);
    const moved = await context.request.put(favoritePath, {
      headers: {
        ...ownHeaders,
        'If-Match': favorite.headers().etag!,
        'Idempotency-Key': randomUUID(),
      },
      data: { collection_id: null },
    });
    expect(moved.status()).toBe(200);
    expect((await albums({ favorite_collection_id: child.id })).items).toEqual([]);
    expect((await albums({ favorite_unfiled: 'true' })).items.map((item) => item.id)).toEqual([
      album,
    ]);
    const returned = await context.request.put(favoritePath, {
      headers: {
        ...ownHeaders,
        'If-Match': moved.headers().etag!,
        'Idempotency-Key': randomUUID(),
      },
      data: { collection_id: child.id },
    });
    expect(returned.status()).toBe(200);
    const favoriteReplay = await context.request.put(favoritePath, {
      headers: {
        ...ownHeaders,
        'If-Match': initial.headers().etag!,
        'Idempotency-Key': favoriteKey,
      },
      data: { collection_id: child.id },
    });
    expect(favoriteReplay.status()).toBe(200);
    expect(await favoriteReplay.json()).toMatchObject({ version: 2, collection_id: child.id });
    expect(await (await context.request.get(favoritePath)).json()).toMatchObject({
      version: 4,
      collection_id: child.id,
    });
    expect(
      (await albums({ favorite_collection_id: child.id })).items.map((item) => item.id),
    ).toEqual([album]);
    const renameKey = randomUUID();
    const renamed = await context.request.patch(`${path}/${root.id}`, {
      headers: {
        ...ownHeaders,
        'If-Match': rootResponse.headers().etag!,
        'Idempotency-Key': renameKey,
      },
      data: { name: 'Journeys' },
    });
    expect(renamed.status()).toBe(200);
    const renamedValue = (await renamed.json()) as Collection;
    expect(renamedValue).toMatchObject({ id: root.id, name: 'Journeys', version: 2 });
    const replay = await context.request.post(path, {
      headers: { ...ownHeaders, 'Idempotency-Key': createKey },
      data: { name: 'Trips', parent_id: null },
    });
    expect(replay.status()).toBe(201);
    expect(await replay.json()).toEqual(root);
    expect(await (await context.request.get(`${path}/${root.id}`)).json()).toEqual(renamedValue);
    expect(await (await context.request.get(favoritePath)).json()).toMatchObject({
      favorited: true,
      collection_id: child.id,
    });
    expect(await (await context.request.get(`/api/v2/albums/${album}`)).json()).toEqual(
      albumBefore,
    );
    expect((await context.request.get(`/api/v2/media/${prefix}-media/original`)).status()).toBe(
      404,
    );
    expect(JSON.stringify({ root, child, renamedValue })).not.toMatch(
      /user_id|album_id|root_path|relative_path|storage_path|source_sha256/,
    );
    const previewPath = `${path}/${root.id}/deletion-preview?action=remove_favorites`;
    const beforeRevokePreview = await context.request.get(previewPath);
    expect(beforeRevokePreview.status()).toBe(200);
    const oldConfirmation =
      (await beforeRevokePreview.json()) as components['schemas']['FavoriteCollectionDeletionPreview'];
    expect(oldConfirmation).toMatchObject({
      action: 'remove_favorites',
      includes_descendants: true,
      hidden_items_may_be_affected: true,
    });
    expect(JSON.stringify(oldConfirmation)).not.toMatch(/user_id|album_id|root_path|source_sha256/);
    const groupResponse = await api.get(`/api/v2/admin/groups/${group.id}`);
    expect(
      (
        await api.delete(`/api/v2/admin/groups/${group.id}`, {
          headers: { ...headers, 'If-Match': groupResponse.headers().etag! },
        })
      ).status(),
    ).toBe(204);
    expect((await context.request.get(favoritePath)).status()).toBe(404);
    expect((await albums({ favorite_collection_id: child.id })).items).toEqual([]);
    expect((await albums({ favorite_unfiled: 'true' })).items).toEqual([]);
    expect((await context.request.get(`${path}/${root.id}`)).status()).toBe(200);
    expect((await context.request.get(`${path}?${continued}`)).status()).toBe(400);
    const staleHeaders = {
      ...ownHeaders,
      'If-Match': renamed.headers().etag!,
      'Idempotency-Key': randomUUID(),
    };
    const staleToken = await context.request.delete(`${path}/${root.id}`, {
      headers: staleHeaders,
      data: { action: 'remove_favorites', confirmation_token: oldConfirmation.confirmation_token },
    });
    expect(staleToken.status()).toBe(403);
    expect(await staleToken.json()).toMatchObject({ code: 'CSRF_REJECTED' });
    const refreshedResponse = await context.request.get('/api/v2/auth/csrf');
    expect(refreshedResponse.status()).toBe(200);
    const refreshed = (await refreshedResponse.json()) as typeof csrf;
    expect(refreshed).toMatchObject({ user_id: account.user.id, session_id: csrf.session_id });
    expect(refreshed.scope_id).not.toBe(csrf.scope_id);
    expect(refreshed.token).not.toBe(csrf.token);
    ownHeaders = { ...ownHeaders, 'X-CSRF-Token': refreshed.token };
    const deleteHeaders = { ...staleHeaders, 'X-CSRF-Token': refreshed.token };
    const staleDelete = await context.request.delete(`${path}/${root.id}`, {
      headers: deleteHeaders,
      data: { action: 'remove_favorites', confirmation_token: oldConfirmation.confirmation_token },
    });
    expect(staleDelete.status()).toBe(409);
    const hiddenPreviewResponse = await context.request.get(previewPath);
    expect(hiddenPreviewResponse.status()).toBe(200);
    const hiddenPreview =
      (await hiddenPreviewResponse.json()) as components['schemas']['FavoriteCollectionDeletionPreview'];
    expect(hiddenPreview.confirmation_token).not.toBe(oldConfirmation.confirmation_token);
    expect(JSON.stringify(hiddenPreview)).not.toContain(album);
    const confirmedBody = {
      action: 'remove_favorites',
      confirmation_token: hiddenPreview.confirmation_token,
    };
    const deleted = await context.request.delete(`${path}/${root.id}`, {
      headers: deleteHeaders,
      data: confirmedBody,
    });
    expect(deleted.status()).toBe(204);
    expect(await deleted.body()).toHaveLength(0);
    expect(deleted.headers()['cache-control']).toBe('private, no-store');
    expect(
      (
        await context.request.delete(`${path}/${root.id}`, {
          headers: deleteHeaders,
          data: confirmedBody,
        })
      ).status(),
    ).toBe(204);
    expect((await context.request.get(`${path}/${root.id}`)).status()).toBe(404);
    expect((await context.request.get(`${path}/${child.id}`)).status()).toBe(404);
    expect((await context.request.get(favoritePath)).status()).toBe(404);

    const replacementResponse = await api.post('/api/v2/admin/groups', {
      headers: { ...headers, 'Idempotency-Key': randomUUID() },
      data: { name: `Collection restore-${randomUUID()}` },
    });
    expect(replacementResponse.status()).toBe(201);
    const replacement = (await replacementResponse.json()) as components['schemas']['Group'];
    try {
      for (const grant of [
        `/api/v2/admin/libraries/${prefix}-library/access`,
        `/api/v2/admin/users/${account.user.id}/groups`,
      ]) {
        const current = await api.get(grant);
        expect(current.status()).toBe(200);
        expect(
          (
            await api.put(grant, {
              headers: { ...headers, 'If-Match': current.headers().etag! },
              data: { group_ids: [replacement.id] },
            })
          ).status(),
        ).toBe(200);
      }
      const restoredCsrfResponse = await context.request.get('/api/v2/auth/csrf');
      expect(restoredCsrfResponse.status()).toBe(200);
      const restoredCsrf = (await restoredCsrfResponse.json()) as typeof csrf;
      expect(restoredCsrf).toMatchObject({ user_id: account.user.id, session_id: csrf.session_id });
      expect(restoredCsrf.scope_id).not.toBe(refreshed.scope_id);
      expect(restoredCsrf.token).not.toBe(refreshed.token);
      ownHeaders = { ...ownHeaders, 'X-CSRF-Token': restoredCsrf.token };
      const restoredFavorite = await context.request.get(favoritePath);
      expect(restoredFavorite.status()).toBe(200);
      expect(await restoredFavorite.json()).toMatchObject({
        favorited: false,
        collection_id: null,
        version: 5,
      });
      const moveFolderResponse = await context.request.post(path, {
        headers: { ...ownHeaders, 'Idempotency-Key': randomUUID() },
        data: { name: 'Move to default' },
      });
      expect(moveFolderResponse.status()).toBe(201);
      const moveFolder = (await moveFolderResponse.json()) as Collection;
      const moveFavorite = await context.request.put(favoritePath, {
        headers: {
          ...ownHeaders,
          'If-Match': restoredFavorite.headers().etag!,
          'Idempotency-Key': randomUUID(),
        },
        data: { collection_id: moveFolder.id },
      });
      expect(moveFavorite.status()).toBe(200);
      const movePreviewResponse = await context.request.get(
        `${path}/${moveFolder.id}/deletion-preview?action=move_to_default`,
      );
      expect(movePreviewResponse.status()).toBe(200);
      const movePreview =
        (await movePreviewResponse.json()) as components['schemas']['FavoriteCollectionDeletionPreview'];
      expect(
        (
          await context.request.delete(`${path}/${moveFolder.id}`, {
            headers: {
              ...ownHeaders,
              'If-Match': moveFolderResponse.headers().etag!,
              'Idempotency-Key': randomUUID(),
            },
            data: { action: 'move_to_default', confirmation_token: movePreview.confirmation_token },
          })
        ).status(),
      ).toBe(204);
      expect(await (await context.request.get(favoritePath)).json()).toMatchObject({
        favorited: true,
        collection_id: null,
        version: 7,
      });

      await page.goto('/collections');
      await name.fill('Weekend');
      await create.click();
      await expect(page.getByText('Weekend', { exact: true })).toBeVisible();
      const openFolder = async (label: string) => {
        const folder = page.getByRole('link', { name: label, exact: true });
        await folder.focus();
        await page.keyboard.press('Enter');
        await expect(page.getByRole('heading', { name: label, exact: true })).toBeVisible();
      };
      await openFolder('Unfiled favorites');
      const card = page.locator(`a.gallery-card[href="/albums/${album}"]`);
      await card.click();
      const move = page.getByRole('button', { name: 'Move favorite' });
      const destination = page.getByRole('combobox', { name: 'Destination' });
      const save = page.getByRole('button', { name: 'Save move' });
      for (const [index, label] of ['旅行 & Family', 'Weekend', 'Unfiled'].entries()) {
        await move.click();
        await expect(save).toBeDisabled();
        await destination.selectOption({ label });
        expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(
          false,
        );
        await save.focus();
        await page.keyboard.press('Enter');
        await expect(page.getByText(`Current collection: ${label}`, { exact: true })).toBeVisible();
        const currentFavorite = (await (
          await context.request.get(favoritePath)
        ).json()) as components['schemas']['AlbumFavorite'];
        expect(currentFavorite).toMatchObject({ favorited: true, version: 8 + index });
        if (index === 0) expect(currentFavorite.collection_id).toBe(secondRoot!.id);
        if (index === 1) expect(currentFavorite.collection_id).not.toBe(secondRoot!.id);
        if (index === 2) expect(currentFavorite.collection_id).toBeNull();
        const selector: Record<string, string> = currentFavorite.collection_id
          ? { favorite_collection_id: currentFavorite.collection_id }
          : { favorite_unfiled: 'true' };
        expect((await albums(selector)).items.map((item) => item.id)).toEqual([album]);
        await page.reload();
        await expect(page.getByText(`Current collection: ${label}`, { exact: true })).toBeVisible();
        await page.getByRole('link', { name: 'Back to albums' }).click();
        await expect(page.getByRole('link', { name: 'Show all albums' })).toBeVisible();
        await expect(card).toHaveCount(0);
        await page.getByRole('link', { name: 'Collections', exact: true }).click();
        await openFolder(index === 2 ? 'Unfiled favorites' : label);
        await page.getByRole('combobox', { name: 'Sort albums' }).selectOption('latest');
        await expect(card).toBeVisible();
        expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(
          false,
        );
        await card.click();
      }

      await move.click();
      await destination.selectOption({ label: 'Weekend' });
      const prior = await context.request.get(favoritePath);
      const concurrent = await context.request.put(favoritePath, {
        headers: {
          ...ownHeaders,
          'If-Match': prior.headers().etag!,
          'Idempotency-Key': randomUUID(),
        },
        data: { collection_id: secondRoot!.id },
      });
      expect(concurrent.status()).toBe(200);
      await save.click();
      await expect(page.getByText(/Your favorite changed elsewhere/)).toBeVisible();
      await page.getByRole('button', { name: 'Reload favorite status' }).click();
      await expect(
        page.getByText('Current collection: 旅行 & Family', { exact: true }),
      ).toBeVisible();
      await move.click();
      await destination.selectOption({ label: 'Unfiled' });
      await page.getByRole('button', { name: 'Cancel move' }).click();
      await expect(destination).toHaveCount(0);
      const assignment = await concurrent.json();
      expect(await (await context.request.get(favoritePath)).json()).toEqual(assignment);

      await page.getByRole('link', { name: 'Collections', exact: true }).click();
      await openFolder('旅行 & Family');
      const rename = page.getByRole('button', { name: 'Rename collection' });
      const saveName = page.getByRole('button', { name: 'Save name' });
      await rename.click();
      await name.fill('Cancelled');
      await page.getByRole('button', { name: 'Cancel', exact: true }).click();
      await rename.click();
      await expect(name).toHaveValue('旅行 & Family');
      await name.fill('Weekend');
      await saveName.click();
      await expect(page.getByText(/already have a collection/)).toBeVisible();
      await name.fill('Stale name');
      const folderPath = `${path}/${secondRoot!.id}`;
      const before = await context.request.get(folderPath);
      const otherEdit = await context.request.patch(folderPath, {
        headers: {
          ...ownHeaders,
          'If-Match': before.headers().etag!,
          'Idempotency-Key': randomUUID(),
        },
        data: { name: 'Second tab' },
      });
      expect(otherEdit.status()).toBe(200);
      await saveName.click();
      await expect(page.getByText(/collection changed elsewhere/)).toBeVisible();
      await page.getByRole('button', { name: 'Reload collection', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Second tab' })).toBeVisible();
      await rename.click();
      await name.fill('  旅行 2026  ');
      await name.press('Enter');
      await expect(page.getByRole('heading', { name: '旅行 2026' })).toBeVisible();
      await page.reload();
      await expect(page.getByRole('heading', { name: '旅行 2026' })).toBeVisible();
      await expect(card).toBeVisible();
      expect(await (await context.request.get(folderPath)).json()).toMatchObject({
        id: secondRoot!.id,
        name: '旅行 2026',
        version: 3,
      });
      expect(await (await context.request.get(favoritePath)).json()).toEqual(assignment);
      expect((await api.get(folderPath)).status()).toBe(404);

      const startDelete = page.getByRole('button', { name: 'Delete collection', exact: true });
      const dialog = page.getByRole('alertdialog');
      const review = async (keep: boolean) => {
        await startDelete.click();
        const check = dialog.getByRole('button', { name: 'Review deletion' });
        await expect(check).toBeDisabled();
        await expect(dialog).toContainText('all subcollections');
        await expect(dialog).toContainText('no longer see');
        await dialog
          .getByRole('radio', { name: keep ? 'Keep favorites as unfiled' : 'Remove favorites' })
          .check();
        await check.click();
        const confirm = dialog.getByRole('button', {
          name: keep ? 'Delete and keep favorites' : 'Delete and remove favorites',
        });
        await expect(confirm).toBeVisible();
        return confirm;
      };
      await review(false);
      await dialog.getByRole('button', { name: 'Cancel' }).click();
      expect(await (await context.request.get(favoritePath)).json()).toEqual(assignment);

      const staleDelete = await review(false);
      const currentTag = (await context.request.get(favoritePath)).headers().etag!;
      const changed = await context.request.put(favoritePath, {
        headers: { ...ownHeaders, 'If-Match': currentTag, 'Idempotency-Key': randomUUID() },
        data: { collection_id: null },
      });
      expect(changed.status()).toBe(200);
      await staleDelete.click();
      await expect(dialog.getByText(/collection or its contents changed/)).toBeVisible();
      expect((await context.request.get(folderPath)).status()).toBe(200);
      const reassigned = await context.request.put(favoritePath, {
        headers: {
          ...ownHeaders,
          'If-Match': changed.headers().etag!,
          'Idempotency-Key': randomUUID(),
        },
        data: { collection_id: secondRoot!.id },
      });
      expect(reassigned.status()).toBe(200);
      await page.reload();
      const keep = await review(true);
      await keep.focus();
      await page.keyboard.press('Enter');
      await expect(page.getByRole('heading', { name: 'Collections', exact: true })).toBeVisible();
      expect((await context.request.get(folderPath)).status()).toBe(404);
      const unfiled = await context.request.get(favoritePath);
      expect(await unfiled.json()).toMatchObject({ favorited: true, collection_id: null });
      const weekend = (
        (await (await context.request.get(`${path}?root=true`)).json()) as Page
      ).items.find((item) => item.name === 'Weekend')!;
      const lastMove = await context.request.put(favoritePath, {
        headers: {
          ...ownHeaders,
          'If-Match': unfiled.headers().etag!,
          'Idempotency-Key': randomUUID(),
        },
        data: { collection_id: weekend.id },
      });
      expect(lastMove.status()).toBe(200);
      await openFolder('Weekend');
      await expect(card).toBeVisible();
      const clear = await review(false);
      await clear.click();
      await expect(page.getByRole('heading', { name: 'Collections', exact: true })).toBeVisible();
      expect((await context.request.get(`${path}/${weekend.id}`)).status()).toBe(404);
      expect(await (await context.request.get(favoritePath)).json()).toMatchObject({
        favorited: false,
        collection_id: null,
      });
      expect(await (await context.request.get(`/api/v2/albums/${album}`)).json()).toEqual(
        albumBefore,
      );
    } finally {
      const current = await api.get(`/api/v2/admin/groups/${replacement.id}`);
      if (current.status() !== 404) {
        expect(
          (
            await api.delete(`/api/v2/admin/groups/${replacement.id}`, {
              headers: { ...headers, 'If-Match': current.headers().etag! },
            })
          ).status(),
        ).toBe(204);
      }
    }
  } finally {
    const current = await api.get(`/api/v2/admin/groups/${group.id}`);
    if (current.status() !== 404) {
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
