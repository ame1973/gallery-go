import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { emptyFavorite } from '../../test/empty-favorite';
import { App } from '../../app/App';
import type { components } from '../../lib/api/schema';
import { choosePreview } from './api';

const user: components['schemas']['AuthenticatedUser'] = {
  id: 'account-a',
  session_id: 'session-a',
  username: 'reader',
  role: 'user',
  active: true,
  scope_id: 'scope-a',
  version: 1,
  download_original: false,
};
const album: components['schemas']['Album'] = {
  id: 'album-one',
  title: 'A family trip',
  library_id: 'library',
  cover_media_id: 'media-one',
  media_count: 1,
  rating_avg: null,
  view_count: 0,
  indexed_at: '2026-11-01T00:00:00Z',
  version: 1,
};
const media: components['schemas']['Media'] = {
  id: 'media-one',
  album_id: 'album-one',
  kind: 'image',
  codec: null,
  file_name: 'photo.png',
  width: 1,
  height: 1,
  duration_ms: null,
  animated: false,
  frame_count: 1,
  loop_count: 1,
  orientation: null,
  capture_at: null,
  revision: 'revision',
  offline_capable: false,
};
const variant: components['schemas']['Variant'] = {
  id: 'variant-one',
  revision_id: 'revision',
  preset_key: 'thumb_320',
  preset_version: 1,
  mime: 'image/png',
  size_bytes: 64,
  sha256: 'a'.repeat(64),
  width: 1,
  height: 1,
  duration_ms: null,
  content_url: 'https://untrusted.example/private',
};

function renderPage(path: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  const view = render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <App />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { client, ...view };
}

function problem(status: number, code: string) {
  return Response.json(
    { code, status, type: 'urn:test', title: 'Test', request_id: 'id', detail: 'private path' },
    { status },
  );
}

function ratingResponse() {
  return Response.json(
    { album_id: 'album-one', rating: null, updated_at: null, version: 1 },
    { headers: { ETag: '"rating-test"' } },
  );
}

function installFetch(handler: (url: URL, request: Request) => Response | Promise<Response>) {
  const fetch = vi.fn(async (request: Request) => {
    const url = new URL(request.url);
    const response = emptyFavorite(request) ?? (await handler(url, request));
    if (
      request.method === 'GET' &&
      (url.pathname.startsWith('/api/v2/albums') ||
        url.pathname === '/api/v2/search/sources' ||
        url.pathname === '/api/v2/people' ||
        url.pathname === '/api/v2/media' ||
        url.pathname.startsWith('/api/v2/media/') ||
        url.pathname.startsWith('/api/v2/favorite-collections/')) &&
      response.ok
    ) {
      for (const name of ['X-GalleryGo-Expected-User', 'X-GalleryGo-Expected-Scope']) {
        const value = request.headers.get(name);
        if (value) response.headers.set(name, value);
      }
    }
    return response;
  });
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

afterEach(() => {
  onlineManager.setOnline(true);
  vi.unstubAllGlobals();
});

describe('album cover', () => {
  function setup(rejection?: number) {
    const writes: Request[] = [];
    const second = { ...media, id: 'second', file_name: 'second.png' };
    const fetch = installFetch(({ pathname }, request) => {
      if (pathname.endsWith('/auth/me')) return Response.json({ ...user, role: 'admin' });
      if (pathname.endsWith('/auth/csrf'))
        return Response.json({
          user_id: user.id,
          scope_id: user.scope_id,
          session_id: user.session_id,
          token: 'a'.repeat(43),
        });
      if (pathname.endsWith('/rating')) return ratingResponse();
      if (pathname.endsWith('/media'))
        return Response.json({
          items: [second, { ...media, id: 'movie', kind: 'video', file_name: 'movie.mp4' }],
          has_more: false,
          next_cursor: null,
        });
      if (pathname.endsWith('/variants')) return Response.json({ items: [] });
      if (pathname.endsWith('/admin/albums/album-one')) {
        const meta = {
          id: album.id,
          version: 1,
          source_name: album.title,
          display_name: null,
          cover_media_id: media.id,
          cover_override_id: 'off-page',
        };
        if (request.method === 'PATCH') {
          writes.push(request);
          if (rejection)
            return problem(rejection, rejection === 422 ? 'VALIDATION_FAILED' : 'VERSION_CONFLICT');
          return request
            .clone()
            .json()
            .then(({ cover_media_id }) =>
              Response.json({
                ...meta,
                version: 2,
                cover_media_id: cover_media_id || media.id,
                cover_override_id: cover_media_id || null,
              }),
            );
        }
        return Response.json(meta, {
          headers: {
            ETag: '"album:album-one:1"',
            'X-GalleryGo-Expected-User': user.id,
            'X-GalleryGo-Expected-Scope': user.scope_id,
          },
        });
      }
      if (pathname.endsWith('/albums/album-one'))
        return Response.json({ ...album, version: writes.length + 1 });
      throw new Error('Unexpected request');
    });
    renderPage('/albums/album-one?cursor=second-page');
    return { fetch, writes };
  }
  async function choose(label: string) {
    await userEvent.click(await screen.findByRole('button', { name: 'Edit cover' }));
    const select = await screen.findByRole('combobox', { name: 'Album cover' });
    expect(screen.getByRole('button', { name: 'Save cover' })).toBeDisabled();
    expect(select).not.toHaveTextContent('off-page');
    expect(select).not.toHaveTextContent('movie.mp4');
    await userEvent.selectOptions(select, screen.getByRole('option', { name: new RegExp(label) }));
    await userEvent.click(screen.getByRole('button', { name: 'Save cover' }));
  }
  it.each([
    ['second.png', 'second'],
    ['Automatic', ''],
  ])(
    'explicitly saves %s without reading off-page preferences or originals',
    async (label, expected) => {
      const { fetch, writes } = setup();
      await choose(label);
      await screen.findByRole('button', { name: 'Edit cover' });
      expect(writes).toHaveLength(1);
      expect(writes[0]!.headers.get('If-Match')).toBe('"album:album-one:1"');
      expect(await writes[0]!.clone().json()).toEqual({ cover_media_id: expected });
      expect(fetch.mock.calls.some(([req]) => /off-page|original/.test(req.url))).toBe(false);
    },
  );
  it.each([422, 409])('does not retry or clear a rejected cover (%i)', async (status) => {
    const { writes } = setup(status);
    await choose('second.png');
    await screen.findByRole('button', { name: 'Reload album' });
    expect(screen.queryByRole('button', { name: 'Retry same edit' })).toBeNull();
    expect(writes).toHaveLength(1);
  });
});

describe('album display name', () => {
  const etag = '"album:album-one:1"';
  function setup(
    options: { tag?: string; session?: string; lost?: boolean; role?: 'admin' | 'user' } = {},
  ) {
    const writes: Request[] = [];
    const fetch = installFetch(({ pathname }, request) => {
      if (pathname.endsWith('/auth/me'))
        return Response.json({ ...user, role: options.role ?? 'admin' });
      if (pathname.endsWith('/auth/csrf'))
        return Response.json({
          user_id: user.id,
          scope_id: user.scope_id,
          session_id: options.session ?? user.session_id,
          token: 'a'.repeat(43),
        });
      if (pathname.endsWith('/rating')) return ratingResponse();
      if (pathname.endsWith('/media'))
        return Response.json({ items: [], has_more: false, next_cursor: null });
      if (pathname.endsWith('/admin/albums/album-one')) {
        const value = {
          id: album.id,
          source_name: 'Trip',
          display_name: album.title,
          version: 1,
          cover_media_id: album.cover_media_id,
          cover_override_id: album.cover_media_id,
        };
        if (request.method === 'PATCH') {
          writes.push(request);
          if (writes.length === 1 && options.lost) throw new Error('Lost reply');
          return Response.json(
            { ...value, display_name: '旅行', version: 2 },
            { headers: { ETag: '"album:album-one:2"' } },
          );
        }
        return Response.json(value, {
          headers: {
            ETag: options.tag ?? etag,
            'X-GalleryGo-Expected-User': user.id,
            'X-GalleryGo-Expected-Scope': user.scope_id,
          },
        });
      }
      if (pathname.endsWith('/albums/album-one'))
        return Response.json(
          writes.length ? { ...album, version: 3, title: 'Latest title' } : album,
        );
      throw new Error('Unexpected album request');
    });
    renderPage('/albums/album-one');
    return { writes, fetch };
  }
  const open = async () =>
    userEvent.click(await screen.findByRole('button', { name: 'Edit album name' }));
  async function enterName() {
    await open();
    const input = await screen.findByRole('textbox', { name: 'Album display name' });
    expect(input).toHaveValue(album.title);
    await userEvent.clear(input);
    expect(screen.getByRole('button', { name: 'Save album name' })).toBeDisabled();
    await userEvent.type(input, ' 旅行 {Enter}');
  }
  it('limits edits to administrators and does not request preferences for readers', async () => {
    const { fetch } = setup({ role: 'user' });
    await screen.findByRole('heading', { name: album.title });
    expect(screen.queryByRole('button', { name: 'Edit album name' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Edit cover' })).toBeNull();
    expect(fetch.mock.calls.some(([req]) => req.url.includes('/admin/'))).toBe(false);
  });
  it.each(['W/"album:album-one:1"', '"album:other:1"', '"album:album-one:2"'])(
    'does not edit with invalid validator %s',
    async (tag) => {
      const { writes } = setup({ tag });
      await open();
      await screen.findByRole('button', { name: 'Reload album' });
      expect(screen.queryByRole('textbox')).toBeNull();
      expect(writes).toHaveLength(0);
    },
  );
  it('refuses a silent session replacement before writing', async () => {
    const { writes } = setup({ session: 'new-session' });
    await enterName();
    await screen.findByRole('alert');
    expect(writes).toHaveLength(0);
    expect(screen.queryByRole('heading', { name: album.title })).toBeNull();
  });
  it('retries only on request with the displayed version and refreshes after a historical receipt', async () => {
    const { writes } = setup({ lost: true });
    await enterName();
    const retry = await screen.findByRole('button', { name: 'Retry same edit' });
    expect(writes).toHaveLength(1);
    await userEvent.click(retry);
    await screen.findByRole('heading', { name: 'Latest title' });
    expect(writes).toHaveLength(2);
    const key = writes[0]!.headers.get('Idempotency-Key');
    expect(key).toBeTruthy();
    for (const request of writes) {
      expect(request.headers.get('If-Match')).toBe(etag);
      expect(request.headers.get('Idempotency-Key')).toBe(key);
      expect(request.headers.get('X-CSRF-Token')).toBe('a'.repeat(43));
      expect(await request.clone().json()).toEqual({ display_name: '旅行' });
    }
  });
});

describe('album scan', () => {
  function setup(role: 'admin' | 'user', reply: Response, session = user.session_id) {
    const fetch = installFetch(({ pathname }) => {
      if (pathname.endsWith('/auth/me')) return Response.json({ ...user, role });
      if (pathname.endsWith('/auth/csrf'))
        return Response.json({
          token: 'a'.repeat(43),
          user_id: user.id,
          scope_id: user.scope_id,
          session_id: session,
        });
      if (pathname.endsWith('/admin/scans')) return reply;
      if (pathname.endsWith('/rating')) return ratingResponse();
      if (pathname.endsWith('/media'))
        return Response.json({ items: [], has_more: false, next_cursor: null });
      if (pathname.endsWith('/albums/album-one')) return Response.json(album);
      throw new Error('Unexpected album request');
    });
    renderPage('/albums/album-one');
    return () => fetch.mock.calls.map(([request]) => request).filter((r) => r.method === 'POST');
  }

  const accepted = { id: 'job-one', kind: 'scan', resource_key: 'album:album-one' };
  it('requests one incremental album scan and links to its accepted job', async () => {
    const posts = setup('admin', Response.json(accepted, { status: 202 }));
    const button = await screen.findByRole('button', { name: 'Scan this album' });
    expect(posts()).toHaveLength(0);
    await userEvent.click(button);
    expect(await screen.findByRole('link', { name: 'View scan job' })).toHaveAttribute(
      'href',
      '/admin/jobs/job-one/details',
    );
    expect(posts()).toHaveLength(1);
    expect(await posts()[0]!.clone().json()).toEqual({ mode: 'incremental', album_id: album.id });
    expect(posts()[0]!.headers.get('Idempotency-Key')).toBeTruthy();
    expect(posts()[0]!.headers.get('X-CSRF-Token')).toBe('a'.repeat(43));
  });

  it('never offers scans to readers', async () => {
    const posts = setup('user', Response.json(accepted, { status: 202 }));
    await screen.findByRole('heading', { name: album.title });
    expect(screen.queryByRole('button', { name: 'Scan this album' })).not.toBeInTheDocument();
    expect(posts()).toHaveLength(0);
  });

  it('blocks a silently replaced session before submitting', async () => {
    const posts = setup('admin', Response.json(accepted, { status: 202 }), 'different');
    await userEvent.click(await screen.findByRole('button', { name: 'Scan this album' }));
    await screen.findByRole('alert');
    expect(posts()).toHaveLength(0);
  });

  it.each([422, 202])(
    'does not broaden or retry an unmapped or mismatched target (%i)',
    async (status) => {
      const posts = setup(
        'admin',
        Response.json(
          status === 422
            ? { code: 'VALIDATION_FAILED' }
            : { ...accepted, resource_key: 'source:other' },
          { status },
        ),
      );
      await userEvent.click(await screen.findByRole('button', { name: 'Scan this album' }));
      expect(await screen.findByRole('alert')).toHaveTextContent(
        status === 422 ? /album.*unavailable/i : /could not be confirmed/,
      );
      expect(screen.queryByRole('link', { name: 'View scan job' })).not.toBeInTheDocument();
      expect(posts()).toHaveLength(1);
    },
  );
});

describe('source filter', () => {
  it('combines source and media type but resets both before searching people', async () => {
    const calls: URL[] = [];
    installFetch((url) => {
      if (url.pathname.endsWith('/auth/me')) return Response.json(user);
      if (url.pathname.endsWith('/search/sources'))
        return Response.json({
          items: [{ id: 'one', library_name: 'Family', example_title: '旅行' }],
          has_more: false,
          next_cursor: null,
        });
      calls.push(url);
      return Response.json({ items: [], has_more: false, next_cursor: null });
    });
    renderPage('/search');
    const scope = await screen.findByRole('combobox', { name: 'Search in' });
    const choose = async () => {
      await userEvent.click(screen.getByRole('checkbox', { name: 'Filter by source' }));
      await userEvent.selectOptions(await screen.findByRole('combobox', { name: 'Source' }), 'one');
    };
    await userEvent.selectOptions(scope, 'files');
    await choose();
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Media type' }), 'video');
    await userEvent.type(screen.getByRole('searchbox'), '陳{Enter}');
    await screen.findByText('No matching files.');
    await userEvent.selectOptions(scope, 'people');
    expect(screen.getByRole('checkbox', { name: 'Filter by source' })).not.toBeChecked();
    expect(calls).toHaveLength(1);
    await choose();
    await userEvent.type(screen.getByRole('searchbox'), '{Enter}');
    await screen.findByText('No matching people.');
    expect(calls.map((url) => [url.pathname, Object.fromEntries(url.searchParams)])).toEqual([
      ['/api/v2/media', { filename_contains: '陳', source_id: 'one', kind: 'video', limit: '30' }],
      ['/api/v2/people', { name_contains: '陳', source_id: 'one', limit: '30' }],
    ]);
  });

  it('only retries the choices after a failed read, even with a draft search', async () => {
    const calls: string[] = [];
    installFetch((url) => {
      if (url.pathname.endsWith('/auth/me')) return Response.json(user);
      calls.push(url.pathname);
      if (calls.length === 1) return problem(503, 'SOURCE_UNAVAILABLE');
      return Response.json({ items: [], has_more: false, next_cursor: null });
    });
    renderPage('/search');
    await userEvent.type(await screen.findByRole('searchbox'), 'holiday');
    await userEvent.click(screen.getByRole('checkbox', { name: 'Filter by source' }));
    expect(await screen.findByRole('alert')).not.toHaveTextContent('private path');
    expect(screen.getByRole('button', { name: 'Search' })).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await screen.findByText('No visible sources on this page.');
    expect(screen.getByRole('button', { name: 'Search' })).toBeDisabled();
    expect(calls).toEqual(['/api/v2/search/sources', '/api/v2/search/sources']);
  });

  it.each(['albums', 'tags'])(
    'pages choices separately from %s results and never silently broadens a search',
    async (kind) => {
      const calls: URL[] = [];
      installFetch((url) => {
        if (url.pathname.endsWith('/auth/me')) return Response.json(user);
        calls.push(url);
        const more = !url.searchParams.has('cursor');
        if (url.pathname === '/api/v2/search/sources')
          return Response.json({
            items: [{ id: more ? 'one' : 'two', library_name: 'Family', example_title: '旅行' }],
            has_more: more,
            next_cursor: more ? 'sources' : null,
          });
        return Response.json({
          items: [{ ...album, cover_media_id: null }],
          has_more: more,
          next_cursor: more ? 'albums' : null,
        });
      });
      renderPage('/search');
      const scope = await screen.findByRole('combobox', { name: 'Search in' });
      await userEvent.selectOptions(scope, kind);
      const input = screen.getByRole('searchbox');
      await userEvent.type(input, '旅');
      expect(calls).toHaveLength(0);
      const toggle = screen.getByRole('checkbox', { name: 'Filter by source' });
      await userEvent.click(toggle);
      await userEvent.click(await screen.findByRole('button', { name: 'More sources' }));
      await screen.findByRole('option', { name: /Family.*旅行.*two/ });
      expect(screen.getByRole('button', { name: 'Search' })).toBeDisabled();
      await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Source' }), 'two');
      await userEvent.type(input, '{Enter}');
      await userEvent.click(await screen.findByRole('button', { name: 'Next page' }));
      await screen.findByText(album.title);
      await userEvent.click(screen.getByRole('button', { name: 'First sources' }));
      await screen.findByRole('option', { name: /Family.*旅行.*one/ });
      expect(screen.queryByText(album.title)).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Search' })).toBeDisabled();
      await userEvent.click(toggle);
      await userEvent.type(input, '{Enter}');
      await screen.findByText(album.title);
      const text = kind === 'tags' ? { tag_contains: '旅' } : { title_contains: '旅' };
      expect(calls.map((url) => [url.pathname, Object.fromEntries(url.searchParams)])).toEqual([
        ['/api/v2/search/sources', { limit: '30' }],
        ['/api/v2/search/sources', { limit: '30', cursor: 'sources' }],
        ['/api/v2/albums', { ...text, source_id: 'two', limit: '30' }],
        ['/api/v2/albums', { ...text, source_id: 'two', limit: '30', cursor: 'albums' }],
        ['/api/v2/search/sources', { limit: '30' }],
        ['/api/v2/albums', { ...text, limit: '30' }],
      ]);
    },
  );
});

describe('filename search', () => {
  it('keeps the media type across pages but resets results and the cursor when it changes', async () => {
    const calls: URL[] = [];
    installFetch((url) => {
      if (url.pathname.endsWith('/auth/me')) return Response.json(user);
      if (url.pathname.endsWith('/variants'))
        return Response.json({ items: [], has_more: false, next_cursor: null });
      calls.push(url);
      const video = url.searchParams.get('kind') === 'video';
      const more = video && !url.searchParams.has('cursor');
      return Response.json({
        items: video
          ? [{ ...media, kind: 'video', file_name: more ? 'clip1.mp4' : 'clip2.mp4' }]
          : [],
        has_more: more,
        next_cursor: more ? 'more' : null,
      });
    });
    renderPage('/search');
    const scope = await screen.findByRole('combobox', { name: 'Search in' });
    await userEvent.selectOptions(scope, 'files');
    const type = screen.getByRole('combobox', { name: 'Media type' });
    expect(type).toHaveValue('');
    await userEvent.selectOptions(type, 'video');
    const input = screen.getByRole('searchbox', { name: 'Filename' });
    await userEvent.type(input, 'clip{Enter}');
    await userEvent.click(await screen.findByRole('button', { name: 'Next page' }));
    await screen.findByText('clip2.mp4');
    await userEvent.selectOptions(type, 'image');
    expect(screen.queryByText('clip2.mp4')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'First page' })).not.toBeInTheDocument();
    expect(input).toHaveValue('clip');
    expect(calls).toHaveLength(2);
    await userEvent.type(input, '{Enter}');
    await screen.findByText('No matching files.');
    await userEvent.selectOptions(scope, 'albums');
    expect(screen.queryByRole('combobox', { name: 'Media type' })).not.toBeInTheDocument();
    await userEvent.type(input, '{Enter}');
    await screen.findByText('No matching albums.');
    await userEvent.selectOptions(scope, 'files');
    expect(screen.getByRole('combobox', { name: 'Media type' })).toHaveValue('');
    expect(calls.map((url) => Object.fromEntries(url.searchParams))).toEqual([
      { filename_contains: 'clip', kind: 'video', limit: '30' },
      { filename_contains: 'clip', kind: 'video', limit: '30', cursor: 'more' },
      { filename_contains: 'clip', kind: 'image', limit: '30' },
      { title_contains: 'clip', limit: '30' },
    ]);
  });

  it('opens a result by media ID, never by filename, and sends the same literal on continuation', async () => {
    const calls: URL[] = [];
    installFetch((url) => {
      if (url.pathname.endsWith('/auth/me')) return Response.json(user);
      if (url.pathname.endsWith('/variants'))
        return Response.json({ items: [], has_more: false, next_cursor: null });
      calls.push(url);
      const first = !url.searchParams.has('cursor');
      return Response.json({
        items: first ? [{ ...media, file_name: '夏 %_&+.png' }] : [],
        has_more: first,
        next_cursor: first ? 'more' : null,
      });
    });
    renderPage('/search');
    await userEvent.selectOptions(
      await screen.findByRole('combobox', { name: 'Search in' }),
      'files',
    );
    await userEvent.type(screen.getByRole('searchbox', { name: 'Filename' }), '夏 %_&+{Enter}');
    expect(await screen.findByRole('link', { name: 'View 夏 %_&+.png details' })).toHaveAttribute(
      'href',
      '/inspect/media-one/details',
    );
    await userEvent.click(screen.getByRole('button', { name: 'Next page' }));
    await screen.findByText('No matching files.');
    expect(calls.map((url) => [url.pathname, Object.fromEntries(url.searchParams)])).toEqual([
      ['/api/v2/media', { filename_contains: '夏 %_&+', limit: '30' }],
      ['/api/v2/media', { filename_contains: '夏 %_&+', limit: '30', cursor: 'more' }],
    ]);
  });
});

describe('tag search', () => {
  it('queries albums, not the tag catalog, and resets pagination when changing type', async () => {
    const calls: URL[] = [];
    installFetch((url) => {
      if (url.pathname.endsWith('/auth/me')) return Response.json(user);
      calls.push(url);
      return Response.json({
        items: [{ ...album, cover_media_id: null }],
        has_more: true,
        next_cursor: 'more',
      });
    });
    renderPage('/search');
    const kind = await screen.findByRole('combobox', { name: 'Search in' });
    await userEvent.selectOptions(kind, 'tags');
    await userEvent.type(screen.getByRole('searchbox', { name: 'Tag name' }), '旅 &{Enter}');
    await screen.findByText(album.title);
    await userEvent.click(screen.getByRole('button', { name: 'Next page' }));
    await screen.findByText(album.title);
    expect(calls.map((url) => [url.pathname, Object.fromEntries(url.searchParams)])).toEqual([
      ['/api/v2/albums', { tag_contains: '旅 &', limit: '30' }],
      ['/api/v2/albums', { tag_contains: '旅 &', limit: '30', cursor: 'more' }],
    ]);
    await userEvent.selectOptions(kind, 'albums');
    expect(screen.queryByText(album.title)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'First page' })).not.toBeInTheDocument();
    expect(calls).toHaveLength(2);
  });
});

describe('title search', () => {
  it('only sends submitted literals and keeps the exact query for the next page', async () => {
    const calls: URL[] = [];
    installFetch((url) => {
      if (url.pathname.endsWith('/auth/me')) return Response.json(user);
      calls.push(url);
      const more = !url.searchParams.has('cursor');
      return Response.json({
        items: [{ ...album, title: more ? '旅行 & 1' : '旅行 & 2', cover_media_id: null }],
        next_cursor: more ? 'next' : null,
        has_more: more,
      });
    });
    renderPage('/search');
    const input = await screen.findByRole('searchbox', { name: 'Album title' });
    const submit = screen.getByRole('button', { name: 'Search' });
    expect(submit).toBeDisabled();
    await userEvent.type(input, '旅行 &');
    expect(calls).toHaveLength(0);
    await userEvent.click(submit);
    await screen.findByText('旅行 & 1');
    await userEvent.click(screen.getByRole('button', { name: 'Next page' }));
    await screen.findByText('旅行 & 2');
    expect(calls.map((url) => Object.fromEntries(url.searchParams))).toEqual([
      { title_contains: '旅行 &', limit: '30' },
      { title_contains: '旅行 &', limit: '30', cursor: 'next' },
    ]);
    await userEvent.clear(input);
    expect(input).toHaveFocus();
    expect(screen.queryByText('旅行 & 2')).not.toBeInTheDocument();
  });
  it('distinguishes an incomplete search from an empty result', async () => {
    installFetch((url) =>
      url.pathname.endsWith('/auth/me') ? Response.json(user) : problem(422, 'SEARCH_LIMIT'),
    );
    renderPage('/search');
    await userEvent.type(await screen.findByRole('searchbox'), 'x{Enter}');
    expect(await screen.findByRole('alert')).toHaveTextContent(/too many albums/i);
    expect(screen.queryByText('private path')).not.toBeInTheDocument();
  });
});

describe('album browsing', () => {
  it('requires the actual session before requesting gallery data', async () => {
    const fetch = installFetch(() => problem(401, 'UNAUTHENTICATED'));
    renderPage('/albums');
    expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeInTheDocument();
    expect(fetch.mock.calls.map(([request]) => new URL(request.url).pathname)).toEqual([
      '/api/v2/auth/me',
      '/api/v2/auth/login-intent',
    ]);
  });

  it('renders an empty page in all three locales without exposing server diagnostics', async () => {
    installFetch((url) =>
      url.pathname.endsWith('/auth/me')
        ? Response.json(user)
        : Response.json({ items: [], next_cursor: null, has_more: false }),
    );
    renderPage('/albums');
    expect(await screen.findByText('No albums are available on this page.')).toBeInTheDocument();
    expect(
      screen.getByText('Ask your administrator to check the sources and access permissions.'),
    ).toBeInTheDocument();
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Language' }), 'zh-TW');
    expect(screen.getByRole('heading', { name: '相簿' })).toBeInTheDocument();
    expect(screen.getByText('此頁面目前沒有可用的相簿。')).toBeInTheDocument();
    await userEvent.selectOptions(screen.getByRole('combobox', { name: '語言' }), 'zh-CN');
    expect(screen.getByRole('heading', { name: '相册' })).toBeInTheDocument();
    expect(screen.queryByText('private path')).not.toBeInTheDocument();
  });

  it('uses bounded scoped pages, supported sorts, and only same-origin preview paths', async () => {
    const calls: URL[] = [];
    installFetch((url) => {
      calls.push(url);
      if (url.pathname.endsWith('/auth/me')) return Response.json(user);
      if (url.pathname.endsWith('/variants'))
        return Response.json({ items: [variant], next_cursor: null, has_more: false });
      if (url.pathname.endsWith('/albums')) {
        return Response.json(
          url.searchParams.has('cursor')
            ? {
                items: [{ ...album, id: 'album-two', title: 'Second album', cover_media_id: null }],
                next_cursor: null,
                has_more: false,
              }
            : { items: [album], next_cursor: 'opaque-page', has_more: true },
        );
      }
      return problem(404, 'NOT_FOUND');
    });
    renderPage('/albums');
    const card = await screen.findByRole('link', { name: /A family trip/ });
    await waitFor(() =>
      expect(card.querySelector('img')).toHaveAttribute(
        'src',
        '/api/v2/media/media-one/variants/variant-one/content?expected_user_id=account-a&expected_scope_id=scope-a&expected_revision_id=revision',
      ),
    );
    expect(calls.some((url) => url.origin === 'https://untrusted.example')).toBe(false);
    expect(calls.find((url) => url.pathname.endsWith('/albums'))?.searchParams.get('limit')).toBe(
      '30',
    );
    await userEvent.click(screen.getByRole('link', { name: 'Next page' }));
    expect(await screen.findByRole('link', { name: /Second album/ })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /A family trip/ })).not.toBeInTheDocument();
    expect(calls.find((url) => url.searchParams.get('cursor') === 'opaque-page')).toBeDefined();
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Sort albums' }), 'popular');
    expect(await screen.findByRole('link', { name: /A family trip/ })).toBeInTheDocument();
    const last = calls.filter((url) => url.pathname.endsWith('/albums')).at(-1)!;
    expect(last.searchParams.get('sort')).toBe('popular');
    expect(last.searchParams.has('cursor')).toBe(false);
  });

  it('filters personal favorites before pagination and restarts when either choice changes', async () => {
    const calls: URL[] = [];
    installFetch((url) => {
      if (url.pathname.endsWith('/auth/me')) return Response.json(user);
      if (!url.pathname.endsWith('/albums')) return problem(404, 'NOT_FOUND');
      calls.push(url);
      const next = url.searchParams.has('cursor') ? null : 'opaque';
      return Response.json({
        items: [{ ...album, cover_media_id: null }],
        next_cursor: next,
        has_more: !!next,
      });
    });
    renderPage('/albums?sort=latest&cursor=old');
    await screen.findByRole('link', { name: /A family trip/ });
    const filter = screen.getByRole('combobox', { name: 'Favorite status' });
    await userEvent.selectOptions(filter, 'true');
    const next = await screen.findByRole('link', { name: 'Next page' });
    expect(Object.fromEntries(calls.at(-1)!.searchParams)).toEqual({
      limit: '30',
      sort: 'latest',
      favorite: 'true',
    });
    await userEvent.click(next);
    expect(await screen.findByRole('link', { name: 'First page' })).toHaveAttribute(
      'href',
      '/albums?sort=latest&favorite=true',
    );
    expect(calls.at(-1)!.searchParams.get('cursor')).toBe('opaque');
    expect(calls.at(-1)!.searchParams.get('favorite')).toBe('true');
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Sort albums' }), 'popular');
    await screen.findByRole('link', { name: 'Next page' });
    expect(Object.fromEntries(calls.at(-1)!.searchParams)).toEqual({
      limit: '30',
      sort: 'popular',
      favorite: 'true',
    });
    await userEvent.selectOptions(filter, 'false');
    await waitFor(() => expect(calls.at(-1)!.searchParams.get('favorite')).toBe('false'));
    await userEvent.selectOptions(filter, '');
    await waitFor(() =>
      expect(Object.fromEntries(calls.at(-1)!.searchParams)).toEqual({
        limit: '30',
        sort: 'popular',
      }),
    );
  });

  it('shows a localized way back to all albums when the favorite filter is empty', async () => {
    installFetch((url) =>
      url.pathname.endsWith('/auth/me')
        ? Response.json(user)
        : Response.json({ items: [], next_cursor: null, has_more: false }),
    );
    renderPage('/albums?sort=latest&favorite=true');
    expect(await screen.findByText('No albums on this page match your filter.')).toBeVisible();
    expect(screen.queryByText(/Ask your administrator/)).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Show all albums' })).toHaveAttribute(
      'href',
      '/albums?sort=latest',
    );
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Language' }), 'zh-TW');
    expect(screen.getByRole('combobox', { name: '收藏狀態' })).toHaveValue('true');
    expect(screen.getByRole('link', { name: '顯示全部相簿' })).toBeVisible();
    await userEvent.selectOptions(screen.getByRole('combobox', { name: '語言' }), 'zh-CN');
    expect(screen.getByRole('combobox', { name: '收藏状态' })).toHaveValue('true');
    expect(screen.getByRole('link', { name: '显示全部相册' })).toBeVisible();
  });

  it('hides previously authorized album information if media access is revoked', async () => {
    let finishMedia!: (response: Response) => void;
    installFetch((url) => {
      if (url.pathname.endsWith('/auth/me')) return Response.json(user);
      if (url.pathname.endsWith('/albums/album-one')) return Response.json(album);
      if (url.pathname.endsWith('/albums/album-one/rating')) return ratingResponse();
      if (url.pathname.endsWith('/albums/album-one/media'))
        return new Promise((resolve) => {
          finishMedia = resolve;
        });
      return problem(404, 'NOT_FOUND');
    });
    renderPage('/albums/album-one');
    expect(await screen.findByRole('heading', { name: 'A family trip' })).toBeInTheDocument();
    finishMedia(problem(404, 'NOT_FOUND'));
    expect(
      await screen.findByText('This album is unavailable or you no longer have access.'),
    ).toBeInTheDocument();
    expect(screen.queryByText('A family trip')).not.toBeInTheDocument();
    expect(screen.queryByText('private path')).not.toBeInTheDocument();
  });

  it('renders authorized media and makes invalid continuation recoverable', async () => {
    installFetch((url) => {
      if (url.pathname.endsWith('/auth/me')) return Response.json(user);
      if (url.pathname.endsWith('/albums/album-one')) return Response.json(album);
      if (url.pathname.endsWith('/albums/album-one/rating')) return ratingResponse();
      if (url.pathname.endsWith('/albums/album-one/media'))
        return Response.json({ items: [media], next_cursor: null, has_more: false });
      if (url.pathname.endsWith('/variants'))
        return Response.json({ items: [variant], next_cursor: null, has_more: false });
      return problem(404, 'NOT_FOUND');
    });
    renderPage('/albums/album-one');
    expect(await screen.findByText('photo.png')).toBeInTheDocument();
    expect(screen.getByText('Image')).toBeInTheDocument();
    expect(
      screen.getByText('Offline downloads and the full media viewer are still under development.'),
    ).toBeInTheDocument();
  });

  it('keeps a collection across paging and sorting, then switches to unfiled and all favorites', async () => {
    const calls: URL[] = [];
    installFetch((url) => {
      if (url.pathname.endsWith('/auth/me')) return Response.json(user);
      if (url.pathname.endsWith('/favorite-collections/folder-one'))
        return Response.json({ id: 'folder-one', name: 'Family trips', parent_id: null });
      if (!url.pathname.endsWith('/albums')) return problem(404, 'NOT_FOUND');
      calls.push(url);
      const next = url.searchParams.has('cursor') ? null : 'opaque';
      return Response.json({
        items: [{ ...album, cover_media_id: null }],
        has_more: !!next,
        next_cursor: next,
      });
    });
    renderPage('/albums?favorite_collection_id=folder-one');
    await userEvent.click(await screen.findByRole('link', { name: 'Next page' }));
    expect(await screen.findByRole('link', { name: 'First page' })).toHaveAttribute(
      'href',
      '/albums?favorite_collection_id=folder-one',
    );
    expect(Object.fromEntries(calls.at(-1)!.searchParams)).toEqual({
      limit: '30',
      favorite_collection_id: 'folder-one',
      cursor: 'opaque',
    });
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Sort albums' }), 'latest');
    await screen.findByRole('link', { name: 'Next page' });
    expect(Object.fromEntries(calls.at(-1)!.searchParams)).toEqual({
      limit: '30',
      favorite_collection_id: 'folder-one',
      sort: 'latest',
    });
    expect(screen.getByText('Family trips')).toBeVisible();
    await userEvent.selectOptions(
      screen.getByRole('combobox', { name: 'Favorite status' }),
      'unfiled',
    );
    await waitFor(() =>
      expect(Object.fromEntries(calls.at(-1)!.searchParams)).toEqual({
        limit: '30',
        favorite_unfiled: 'true',
        sort: 'latest',
      }),
    );
    expect(screen.queryByText('Family trips')).not.toBeInTheDocument();
    await userEvent.selectOptions(
      screen.getByRole('combobox', { name: 'Favorite status' }),
      'true',
    );
    await waitFor(() =>
      expect(Object.fromEntries(calls.at(-1)!.searchParams)).toEqual({
        limit: '30',
        favorite: 'true',
        sort: 'latest',
      }),
    );
  });

  it('does not read albums for a missing or foreign collection', async () => {
    const fetch = installFetch((url) =>
      url.pathname.endsWith('/auth/me') ? Response.json(user) : problem(404, 'NOT_FOUND'),
    );
    renderPage('/albums?favorite_collection_id=other');
    expect(await screen.findByRole('link', { name: 'Back to collections' })).toHaveAttribute(
      'href',
      '/collections',
    );
    expect(fetch.mock.calls.map(([req]) => new URL(req.url).pathname)).toEqual([
      '/api/v2/auth/me',
      '/api/v2/favorite-collections/other',
    ]);
  });

  it.each([
    '/albums?favorite_collection_id=',
    '/albums?favorite_collection_id=%2F',
    '/albums?favorite_collection_id=%20id',
    `/albums?favorite_collection_id=${'旅'.repeat(22)}`,
    '/albums?favorite_collection_id=x&favorite_collection_id=y',
    '/albums?favorite_collection_id=x&favorite_unfiled=true',
    '/albums?favorite_collection_id=x&favorite=false',
    '/albums?favorite_unfiled=false',
    '/albums?favorite_unfiled=true&favorite_unfiled=true',
    '/albums?favorite_unfiled=true&favorite=false',
    '/albums?cursor=',
    '/albums?sort=',
    '/albums?sort=unknown',
    '/albums?cursor=one&cursor=two',
    '/albums?favorite=',
    '/albums?favorite=True',
    '/albums?favorite=0',
    '/albums?favorite=true&favorite=false',
    '/albums?favorite=true&user_id=another',
  ])('rejects unsupported or ambiguous page parameters: %s', async (path) => {
    const fetch = installFetch((url) =>
      url.pathname.endsWith('/auth/me') ? Response.json(user) : problem(400, 'INVALID_CURSOR'),
    );
    renderPage(path);
    expect(
      await screen.findByText(
        'This page link is invalid or expired, or access has changed. Return to the first page.',
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'First page' })).toHaveAttribute('href', '/albums');
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
  });

  it('does not silently ignore an unsupported media filter', async () => {
    const fetch = installFetch((url) => {
      if (url.pathname.endsWith('/auth/me')) return Response.json(user);
      if (url.pathname.endsWith('/albums/album-one')) return Response.json(album);
      if (url.pathname.endsWith('/albums/album-one/rating')) return ratingResponse();
      return problem(404, 'NOT_FOUND');
    });
    renderPage('/albums/album-one?kind=video');
    expect(
      await screen.findByText(
        'This page link is invalid or expired, or access has changed. Return to the first page.',
      ),
    ).toBeInTheDocument();
    expect(
      fetch.mock.calls.some(([request]) => new URL(request.url).pathname.endsWith('/media')),
    ).toBe(false);
  });

  it.each([
    { id: 'account-b', scope_id: 'scope-b' },
    { id: 'account-a', scope_id: 'scope-b' },
  ])('drops prior data when the account or scope changes: $id/$scope_id', async (next) => {
    let current = user;
    installFetch((url) => {
      if (url.pathname.endsWith('/auth/me')) return Response.json(current);
      if (url.pathname.endsWith('/variants'))
        return Response.json({ items: [variant], next_cursor: null, has_more: false });
      if (url.pathname.endsWith('/albums')) {
        const item =
          current.scope_id === user.scope_id
            ? album
            : { ...album, id: 'second-account', title: 'Another account', cover_media_id: null };
        return Response.json({ items: [item], next_cursor: null, has_more: false });
      }
      return problem(404, 'NOT_FOUND');
    });
    const { client } = renderPage('/albums');
    expect(await screen.findByRole('link', { name: /A family trip/ })).toBeInTheDocument();
    current = { ...user, ...next };
    act(() => client.setQueryData(['auth', 'me'], current));
    if (next.id === user.id) {
      expect(await screen.findByRole('link', { name: /Another account/ })).toBeInTheDocument();
    } else {
      expect(await screen.findByRole('alert')).toHaveTextContent('The current account changed');
      expect(screen.queryByText('Another account')).not.toBeInTheDocument();
    }
    expect(screen.queryByText('A family trip')).not.toBeInTheDocument();
  });

  it('hides stale gallery results and rechecks a revoked session', async () => {
    let revoked = false;
    installFetch((url) => {
      if (revoked) return problem(401, 'UNAUTHENTICATED');
      if (url.pathname.endsWith('/auth/me')) return Response.json(user);
      if (url.pathname.endsWith('/variants'))
        return Response.json({ items: [variant], next_cursor: null, has_more: false });
      return Response.json({ items: [album], next_cursor: null, has_more: false });
    });
    const { client } = renderPage('/albums');
    expect(await screen.findByRole('link', { name: /A family trip/ })).toBeInTheDocument();
    revoked = true;
    await act(async () => {
      await client.invalidateQueries({ queryKey: [user.id, user.scope_id, 'albums'] });
    });
    expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeInTheDocument();
    expect(screen.queryByText('A family trip')).not.toBeInTheDocument();
  });

  it('loads preview metadata only as a card approaches the viewport', async () => {
    let reveal: (() => void) | undefined;
    class MockObserver {
      constructor(callback: IntersectionObserverCallback) {
        reveal = () =>
          callback(
            [{ isIntersecting: true } as IntersectionObserverEntry],
            this as unknown as IntersectionObserver,
          );
      }
      observe() {}
      disconnect() {}
    }
    vi.stubGlobal('IntersectionObserver', MockObserver);
    const fetch = installFetch((url) => {
      if (url.pathname.endsWith('/auth/me')) return Response.json(user);
      if (url.pathname.endsWith('/variants'))
        return Response.json({ items: [variant], next_cursor: null, has_more: false });
      return Response.json({ items: [album], next_cursor: null, has_more: false });
    });
    renderPage('/albums');
    const card = await screen.findByRole('link', { name: /A family trip/ });
    await waitFor(() => expect(reveal).toBeDefined());
    expect(
      fetch.mock.calls.some(([request]) => new URL(request.url).pathname.endsWith('/variants')),
    ).toBe(false);
    act(() => reveal!());
    await waitFor(() =>
      expect(card.querySelector('img')).toHaveAttribute(
        'src',
        '/api/v2/media/media-one/variants/variant-one/content?expected_user_id=account-a&expected_scope_id=scope-a&expected_revision_id=revision',
      ),
    );
    expect(fetch.mock.calls.every(([request]) => !request.url.includes('/original'))).toBe(true);
  });

  it('recovers from a server-rejected scoped cursor', async () => {
    installFetch((url) =>
      url.pathname.endsWith('/auth/me') ? Response.json(user) : problem(400, 'INVALID_CURSOR'),
    );
    renderPage('/albums?cursor=old');
    expect(
      await screen.findByText(
        'This page link is invalid or expired, or access has changed. Return to the first page.',
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'First page' })).toHaveAttribute('href', '/albums');
  });

  it.each([
    { page: '/albums', target: '/api/v2/albums', hidden: 'album' },
    { page: '/albums/album-one', target: '/api/v2/albums/album-one', hidden: 'album' },
    { page: '/albums/album-one', target: '/api/v2/albums/album-one/media', hidden: 'media' },
    { page: '/albums/album-one', target: '/api/v2/albums/album-one/rating', hidden: 'rating' },
  ])(
    'hides stale $hidden while $target revalidates after reconnecting',
    async ({ page, target, hidden }) => {
      let reconnecting = false;
      let finish!: (response: Response) => void;
      installFetch((url) => {
        if (url.pathname.endsWith('/auth/me')) return Response.json(user);
        if (url.pathname.endsWith('/variants')) {
          return Response.json({ items: [], next_cursor: null, has_more: false });
        }
        if (reconnecting && url.pathname === target) {
          return new Promise<Response>((resolve) => {
            finish = resolve;
          });
        }
        if (url.pathname === '/api/v2/albums') {
          return Response.json({ items: [album], next_cursor: null, has_more: false });
        }
        if (url.pathname.endsWith('/albums/album-one')) return Response.json(album);
        if (url.pathname.endsWith('/albums/album-one/media')) {
          return Response.json({ items: [media], next_cursor: null, has_more: false });
        }
        if (url.pathname.endsWith('/albums/album-one/rating')) return ratingResponse();
        return problem(404, 'NOT_FOUND');
      });
      renderPage(page);
      if (hidden === 'rating') {
        expect(await screen.findByRole('radio', { name: 'No rating' })).toBeChecked();
      } else if (hidden === 'media') {
        expect(await screen.findByText('photo.png')).toBeInTheDocument();
      } else {
        expect(await screen.findByText('A family trip')).toBeInTheDocument();
      }
      reconnecting = true;
      act(() => {
        onlineManager.setOnline(false);
        onlineManager.setOnline(true);
      });
      await waitFor(() => expect(finish).toBeDefined());
      if (hidden === 'rating') {
        expect(screen.queryByRole('radio', { name: 'No rating' })).not.toBeInTheDocument();
      } else {
        expect(
          screen.queryByText(hidden === 'media' ? 'photo.png' : 'A family trip'),
        ).not.toBeInTheDocument();
      }
      await act(async () => finish(problem(503, 'INTERNAL_ERROR')));
      expect(await screen.findByRole('alert')).toBeInTheDocument();
    },
  );

  it.each(['media', 'rating'] as const)(
    'hides the album when %s loses identity while the album read is pending',
    async (failedRead) => {
      let failing = false;
      let releaseAlbum!: (response: Response) => void;
      installFetch((url) => {
        if (url.pathname.endsWith('/auth/me')) return Response.json(user);
        if (url.pathname.endsWith('/albums/album-one')) {
          return failing
            ? new Promise<Response>((resolve) => {
                releaseAlbum = resolve;
              })
            : Response.json(album);
        }
        if (url.pathname.endsWith('/albums/album-one/media')) {
          return failing && failedRead === 'media'
            ? problem(409, 'VERSION_CONFLICT')
            : Response.json({ items: [media], next_cursor: null, has_more: false });
        }
        if (url.pathname.endsWith('/albums/album-one/rating')) {
          return failing && failedRead === 'rating'
            ? problem(409, 'VERSION_CONFLICT')
            : ratingResponse();
        }
        return Response.json({ items: [], next_cursor: null, has_more: false });
      });
      const { client } = renderPage('/albums/album-one');
      expect(await screen.findByRole('heading', { name: 'A family trip' })).toBeInTheDocument();
      expect(await screen.findByRole('radio', { name: 'No rating' })).toBeChecked();
      failing = true;
      act(() => {
        void client.invalidateQueries({ queryKey: [user.id, user.scope_id, 'album', album.id] });
        void client.invalidateQueries({
          queryKey: [user.id, user.scope_id, `album-${failedRead}`, album.id],
        });
      });
      await waitFor(() => expect(releaseAlbum).toBeDefined());
      expect(await screen.findByRole('alert')).toBeInTheDocument();
      expect(screen.queryByText('A family trip')).not.toBeInTheDocument();
      expect(screen.queryByText('photo.png')).not.toBeInTheDocument();
      expect(screen.queryByRole('radio', { name: 'No rating' })).not.toBeInTheDocument();
      failing = false;
      await act(async () => releaseAlbum(Response.json(album)));
      await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
      expect(await screen.findByRole('heading', { name: 'A family trip' })).toBeInTheDocument();
    },
  );

  it.each(['id', 'scope_id'] as const)(
    'does not send album reads for an invalid account %s',
    async (field) => {
      const fetch = installFetch((url) =>
        url.pathname.endsWith('/auth/me')
          ? Response.json({ ...user, [field]: 'invalid value' })
          : Response.json({ items: [], next_cursor: null, has_more: false }),
      );
      renderPage('/albums');
      expect(await screen.findByRole('alert')).toBeInTheDocument();
      expect(
        fetch.mock.calls.every(([request]) => new URL(request.url).pathname.endsWith('/auth/me')),
      ).toBe(true);
    },
  );

  it('rejects an album response with a different resource ID', async () => {
    installFetch((url) => {
      if (url.pathname.endsWith('/auth/me')) return Response.json(user);
      if (url.pathname.endsWith('/albums/album-one')) {
        return Response.json({ ...album, id: 'different-album' });
      }
      return Response.json({ items: [media], next_cursor: null, has_more: false });
    });
    renderPage('/albums/album-one');
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.queryByText('A family trip')).not.toBeInTheDocument();
    expect(screen.queryByText('photo.png')).not.toBeInTheDocument();
  });

  it('never chooses oversized or non-image variant content as a thumbnail', () => {
    expect(
      choosePreview([
        { ...variant, mime: 'video/mp4' },
        { ...variant, width: 10000 },
        { ...variant, id: '..' },
        { ...variant, id: '../private' },
      ]),
    ).toBeUndefined();
    expect(choosePreview([{ ...variant, preset_key: 'other' }, variant])).toEqual(variant);
  });

  it('chooses display or thumbnail presets independently and keeps bounded fallbacks', () => {
    const thumbnail = { ...variant, id: 'thumb', preset_key: 'thumb_320' };
    const medium = { ...variant, id: 'medium', preset_key: 'thumb_720', width: 720 };
    const display = { ...variant, id: 'display', preset_key: 'display_1920', width: 1920 };
    const candidates = [medium, thumbnail, display];
    expect(choosePreview(candidates, 'thumbnail')).toEqual(thumbnail);
    expect(choosePreview(candidates, 'display')).toEqual(display);
    expect(choosePreview([thumbnail, medium], 'display')).toEqual(medium);
    expect(
      choosePreview([{ ...display, size_bytes: 8 * 1024 * 1024 + 1 }, thumbnail], 'display'),
    ).toEqual(thumbnail);
    expect(choosePreview([{ ...display, mime: 'video/mp4' }], 'display')).toBeUndefined();
  });
});
