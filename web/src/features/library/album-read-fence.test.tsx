import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../app/App';
import type { components } from '../../lib/api/schema';

const user: components['schemas']['AuthenticatedUser'] = {
  id: 'account-a',
  username: 'reader',
  role: 'user',
  active: true,
  scope_id: 'scope-a',
  session_id: 'session-a',
  version: 1,
  download_original: false,
};
const album: components['schemas']['Album'] = {
  id: 'album-b',
  title: 'Private album B',
  library_id: 'library-b',
  cover_media_id: null,
  media_count: 1,
  rating_avg: 5,
  view_count: 0,
  indexed_at: '2026-11-26T00:00:00Z',
  version: 1,
};
const media: components['schemas']['Media'] = {
  id: 'media-b',
  album_id: 'album-b',
  kind: 'image',
  codec: null,
  file_name: 'Private photo B.png',
  width: 1,
  height: 1,
  duration_ms: null,
  animated: false,
  frame_count: 1,
  loop_count: 1,
  orientation: null,
  capture_at: null,
  revision: 'revision-b',
  offline_capable: false,
};
const headers = {
  'X-GalleryGo-Expected-User': user.id,
  'X-GalleryGo-Expected-Scope': user.scope_id,
};
const emptyPage = { items: [], has_more: false, next_cursor: null };
const routes = [
  { name: 'album list', page: '/albums', endpoint: '/api/v2/albums' },
  { name: 'album details', page: '/albums/album-b', endpoint: '/api/v2/albums/album-b' },
  { name: 'album media', page: '/albums/album-b', endpoint: '/api/v2/albums/album-b/media' },
  { name: 'personal favorite', page: '/albums/album-b', endpoint: '/api/v2/favorites/album-b' },
  { name: 'personal rating', page: '/albums/album-b', endpoint: '/api/v2/albums/album-b/rating' },
] as const;

type Mode = 'valid' | 'missing' | 'wrong-user' | 'wrong-scope';

function response(body: unknown, mode: Mode, extra: Record<string, string> = {}) {
  const echo: Record<string, string> = { ...extra, ...(mode === 'missing' ? {} : headers) };
  if (mode === 'wrong-user') echo['X-GalleryGo-Expected-User'] = 'account-b';
  if (mode === 'wrong-scope') echo['X-GalleryGo-Expected-Scope'] = 'scope-b';
  return Response.json(body, { headers: echo });
}

function renderPage(path: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <App />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return client;
}

function installFetch(
  target: string,
  mode: Mode | (() => Mode),
  intercept?: (request: Request, path: string) => Response | undefined,
) {
  const fetch = vi.fn(async (request: Request) => {
    const path = new URL(request.url).pathname;
    const override = intercept?.(request, path);
    if (override) return override;
    if (path.endsWith('/auth/me')) return Response.json(user);
    if (path.endsWith('/auth/csrf'))
      return Response.json({
        token: 'a'.repeat(43),
        user_id: user.id,
        scope_id: user.scope_id,
        session_id: user.session_id,
      });
    const selected = path === target ? (typeof mode === 'function' ? mode() : mode) : 'valid';
    if (path === '/api/v2/albums') return response({ ...emptyPage, items: [album] }, selected);
    if (path === '/api/v2/albums/album-b') return response(album, selected);
    if (path === '/api/v2/albums/album-b/media') {
      return response({ ...emptyPage, items: [media] }, selected);
    }
    if (path === '/api/v2/favorites/album-b') {
      return response(
        { album_id: album.id, favorited: false, collection_id: null, version: 1, updated_at: null },
        selected,
        { ETag: '"favorite-test"' },
      );
    }
    if (path === '/api/v2/albums/album-b/rating') {
      return response({ album_id: album.id, rating: 5, version: 1, updated_at: null }, selected, {
        ETag: '"rating-test"',
      });
    }
    return response(emptyPage, 'valid');
  });
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

afterEach(() => vi.unstubAllGlobals());

describe('personal favorite actions', () => {
  const path = '/api/v2/favorites/album-b';
  const value = {
    album_id: album.id,
    favorited: true,
    collection_id: null,
    version: 2,
    updated_at: '2026-11-26T00:00:00Z',
  };

  it.each(['W/"weak"', '"one", "two"', '*', '""'])(
    'does not edit a favorite with invalid validator %s',
    async (etag) => {
      installFetch(path, 'valid', (_, url) =>
        url === path ? response(value, 'valid', { ETag: etag }) : undefined,
      );
      renderPage('/albums/album-b');
      expect(await screen.findByRole('button', { name: 'Reload favorite status' })).toBeEnabled();
      expect(
        screen.queryByRole('button', { name: 'Remove from favorites' }),
      ).not.toBeInTheDocument();
    },
  );

  it('does not send a favorite write when the CSRF session changed', async () => {
    const fetch = installFetch(path, 'valid', (_, url) =>
      url.endsWith('/auth/csrf')
        ? Response.json({
            token: 'a'.repeat(43),
            user_id: user.id,
            scope_id: user.scope_id,
            session_id: 'changed',
          })
        : undefined,
    );
    renderPage('/albums/album-b');
    await userEvent.click(await screen.findByRole('button', { name: 'Add to favorites' }));
    await screen.findByRole('alert');
    expect(screen.queryByText(album.title)).not.toBeInTheDocument();
    expect(fetch.mock.calls.every(([req]) => req.method === 'GET')).toBe(true);
  });

  it('retries only on request and reads current state instead of restoring a historical favorite', async () => {
    const writes: Request[] = [];
    let reads = 0;
    installFetch(path, 'valid', (req, url) => {
      if (url !== path) return;
      if (req.method === 'GET') {
        reads++;
        if (reads > 1)
          return response({ ...value, favorited: false, version: 3 }, 'valid', {
            ETag: '"cleared"',
          });
        return;
      }
      writes.push(req.clone());
      if (writes.length === 1) throw new Error('Lost response');
      return Response.json(value);
    });
    renderPage('/albums/album-b');
    await userEvent.click(await screen.findByRole('button', { name: 'Add to favorites' }));
    const retry = await screen.findByRole('button', { name: 'Retry favorite request' });
    expect(writes).toHaveLength(1);
    await userEvent.click(retry);
    expect(await screen.findByText('Not in your favorites.')).toBeVisible();
    expect(reads).toBe(2);
    expect(writes).toHaveLength(2);
    const key = writes[0]!.headers.get('Idempotency-Key');
    expect(key).toBeTruthy();
    for (const req of writes) {
      expect(req.method).toBe('PUT');
      expect(req.headers.get('If-Match')).toBe('"favorite-test"');
      expect(req.headers.get('Idempotency-Key')).toBe(key);
      expect(await req.json()).toEqual({});
    }
  });

  it('pages through destinations without writing and retries the exact selected assignment', async () => {
    const writes: Request[] = [];
    const folder = { id: 'trips', name: 'Trips', parent_id: null };
    const fetch = installFetch(path, 'valid', (req, url) => {
      if (url === '/api/v2/favorite-collections') {
        const next = new URL(req.url).searchParams.get('cursor');
        return response(
          next
            ? { ...emptyPage, items: [folder] }
            : {
                items: [{ ...folder, id: 'one', name: 'Other' }],
                has_more: true,
                next_cursor: 'next',
              },
          'valid',
        );
      }
      if (url === '/api/v2/favorite-collections/trips') return response(folder, 'valid');
      if (url !== path) return;
      const moved = { ...value, collection_id: folder.id, version: 3 };
      if (req.method === 'GET')
        return response(writes.length ? moved : value, 'valid', {
          ETag: writes.length ? '"moved"' : '"initial"',
        });
      writes.push(req.clone());
      if (writes.length === 1) throw new Error('Lost response');
      return Response.json(moved);
    });
    renderPage('/albums/album-b');
    await userEvent.click(await screen.findByRole('button', { name: 'Move favorite' }));
    await userEvent.selectOptions(
      await screen.findByRole('combobox', { name: 'Destination' }),
      'Other',
    );
    await userEvent.click(screen.getByRole('button', { name: 'Next collections' }));
    await screen.findByRole('option', { name: 'Trips' });
    expect(screen.getByRole('button', { name: 'Save move' })).toBeDisabled();
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Destination' }), 'Trips');
    expect(writes).toHaveLength(0);
    await userEvent.click(screen.getByRole('button', { name: 'Save move' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Retry favorite request' }));
    expect(await screen.findByText('Trips')).toBeVisible();
    expect(writes).toHaveLength(2);
    for (const req of writes) {
      expect(req.method).toBe('PUT');
      expect(req.headers.get('If-Match')).toBe('"initial"');
      expect(req.headers.get('Idempotency-Key')).toBe(writes[0]!.headers.get('Idempotency-Key'));
      expect(await req.json()).toEqual({ collection_id: 'trips' });
    }
    const reads = fetch.mock.calls
      .map(([req]) => req)
      .filter((req) => req.url.includes('favorite-collections'));
    expect(reads).toHaveLength(3);
    for (const req of reads)
      expect(req.headers.get('X-GalleryGo-Expected-Scope')).toBe(user.scope_id);
  });

  it.each(['list', 'current'])(
    'hides the album on a mismatched %s collection echo',
    async (target) => {
      const fetch = installFetch(path, 'valid', (_, url) => {
        if (url === path)
          return response(
            { ...value, collection_id: target === 'current' ? 'one' : null },
            'valid',
            { ETag: '"personal"' },
          );
        const folder = { id: 'one', name: 'Private folder', parent_id: null };
        if (url.startsWith('/api/v2/favorite-collections'))
          return response(
            target === 'list' ? { ...emptyPage, items: [folder] } : folder,
            'wrong-user',
          );
      });
      renderPage('/albums/album-b');
      if (target === 'list')
        await userEvent.click(await screen.findByRole('button', { name: 'Move favorite' }));
      await waitFor(() => expect(screen.queryByText(album.title)).not.toBeInTheDocument());
      await screen.findByRole('alert');
      expect(screen.queryByText('Private folder')).not.toBeInTheDocument();
      expect(screen.queryByText(album.title)).not.toBeInTheDocument();
      expect(fetch.mock.calls.every(([req]) => req.method === 'GET')).toBe(true);
    },
  );

  it('warns about the collection and hides private data on denied removal', async () => {
    const writes: Request[] = [];
    installFetch(path, 'valid', (req, url) => {
      if (url === '/api/v2/favorite-collections/trips')
        return response({ id: 'trips', name: 'Trips', parent_id: null }, 'valid');
      if (url !== path) return;
      if (req.method === 'GET')
        return response({ ...value, collection_id: 'trips' }, 'valid', { ETag: '"filed"' });
      writes.push(req.clone());
      return Response.json({ code: 'NOT_FOUND' }, { status: 404 });
    });
    renderPage('/albums/album-b');
    const remove = await screen.findByRole('button', { name: 'Remove from favorites' });
    expect(remove).toHaveAccessibleDescription(/also removes it from its collection/);
    await userEvent.click(remove);
    await screen.findByRole('alert');
    expect(screen.queryByText(album.title)).not.toBeInTheDocument();
    expect(writes).toHaveLength(1);
    expect(writes[0]!.method).toBe('DELETE');
    expect(writes[0]!.headers.get('If-Match')).toBe('"filed"');
    expect(await writes[0]!.text()).toBe('');
  });
});

describe('album read identity', () => {
  for (const { name, page, endpoint } of routes) {
    it.each(['missing', 'wrong-user', 'wrong-scope'] as const)(
      `does not display ${name} when its response echo is %s`,
      async (mode) => {
        installFetch(endpoint, mode);
        renderPage(page);
        expect(await screen.findByRole('alert')).toBeInTheDocument();
        expect(screen.queryByText('Private album B')).not.toBeInTheDocument();
        expect(screen.queryByText('Private photo B.png')).not.toBeInTheDocument();
        expect(screen.queryByRole('radio', { name: '5 stars' })).not.toBeInTheDocument();
      },
    );
    it(`sends the expected account and scope on ${name}`, async () => {
      const fetch = installFetch(endpoint, 'valid');
      renderPage(page);
      if (name === 'album list') {
        expect(await screen.findByRole('link', { name: /Private album B/ })).toBeInTheDocument();
      } else if (name === 'album media') {
        expect(await screen.findByText('Private photo B.png')).toBeInTheDocument();
      } else if (name === 'personal favorite') {
        expect(await screen.findByRole('button', { name: 'Add to favorites' })).toBeEnabled();
      } else if (name === 'personal rating') {
        expect(await screen.findByRole('radio', { name: '5 stars' })).toBeChecked();
      } else {
        expect(await screen.findByRole('heading', { name: 'Private album B' })).toBeInTheDocument();
      }
      const request = fetch.mock.calls
        .map(([item]) => item)
        .find((item) => new URL(item.url).pathname === endpoint);
      expect(request?.headers.get('X-GalleryGo-Expected-User')).toBe(user.id);
      expect(request?.headers.get('X-GalleryGo-Expected-Scope')).toBe(user.scope_id);
    });

    it(`hides stale ${name} and revalidates the session after a changed echo`, async () => {
      let mode: Mode = 'valid';
      const fetch = installFetch(endpoint, () => mode);
      const client = renderPage(page);
      if (name === 'album list') {
        expect(await screen.findByRole('link', { name: /Private album B/ })).toBeInTheDocument();
      } else {
        expect(await screen.findByRole('radio', { name: '5 stars' })).toBeChecked();
        expect(await screen.findByText('Private photo B.png')).toBeInTheDocument();
      }
      mode = 'wrong-scope';
      const key =
        name === 'album list'
          ? 'albums'
          : name === 'album details'
            ? 'album'
            : name === 'album media'
              ? 'album-media'
              : name === 'personal favorite'
                ? 'album-favorite'
                : 'album-rating';
      await act(async () => {
        await client.invalidateQueries({ queryKey: [user.id, user.scope_id, key] });
      });
      expect(await screen.findByRole('alert')).toBeInTheDocument();
      expect(screen.queryByText('Private album B')).not.toBeInTheDocument();
      expect(screen.queryByText('Private photo B.png')).not.toBeInTheDocument();
      expect(screen.queryByRole('radio', { name: '5 stars' })).not.toBeInTheDocument();
      await waitFor(() =>
        expect(
          fetch.mock.calls.filter(([request]) => new URL(request.url).pathname.endsWith('/auth/me'))
            .length,
        ).toBeGreaterThan(1),
      );
      mode = 'valid';
      await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
      if (name === 'album list') {
        expect(await screen.findByRole('link', { name: /Private album B/ })).toBeInTheDocument();
      } else {
        expect(await screen.findByRole('radio', { name: '5 stars' })).toBeChecked();
        expect(await screen.findByText('Private photo B.png')).toBeInTheDocument();
      }
    });
  }

  it('hides the editor when the shared-average refresh has the wrong scope', async () => {
    let mode: Mode = 'valid';
    const fetch = installFetch('/api/v2/albums/album-b', () => mode);
    renderPage('/albums/album-b');
    expect(await screen.findByRole('radio', { name: '5 stars' })).toBeChecked();
    mode = 'wrong-scope';
    await userEvent.click(screen.getByRole('radio', { name: '4 stars' }));
    await userEvent.click(screen.getByRole('button', { name: 'Save rating' }));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.queryByText('Private album B')).not.toBeInTheDocument();
    expect(screen.queryByRole('radio', { name: '5 stars' })).not.toBeInTheDocument();
    const mutation = fetch.mock.calls.map(([request]) => request).find((r) => r.method === 'PUT');
    expect(mutation).toBeDefined();
    expect(mutation?.headers.get('X-GalleryGo-Expected-User')).toBeNull();
    expect(mutation?.headers.get('X-GalleryGo-Expected-Scope')).toBeNull();
  });
});
