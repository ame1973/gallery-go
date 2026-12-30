import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../app/App';

const user = {
  id: 'reader',
  username: 'reader',
  role: 'user',
  active: true,
  scope_id: 'scope',
  session_id: 'login',
  version: 1,
  download_original: false,
};
const echo = { 'X-GalleryGo-Expected-User': user.id, 'X-GalleryGo-Expected-Scope': user.scope_id };
const folder = {
  id: 'one',
  name: '旅行',
  parent_id: null,
  version: 1,
  created_at: '2026-12-01T00:00:00Z',
  updated_at: '2026-12-01T00:00:00Z',
};
const empty = { items: [], has_more: false, next_cursor: null };
function setup(
  reply: (request: Request, url: URL) => Response,
  path = '/collections',
  session = user.session_id,
) {
  const requests: Request[] = [];
  vi.stubGlobal('fetch', async (request: Request) => {
    const url = new URL(request.url);
    if (url.pathname.endsWith('/auth/me')) return Response.json(user);
    if (url.pathname.endsWith('/auth/csrf'))
      return Response.json({
        token: 'a'.repeat(43),
        user_id: user.id,
        scope_id: user.scope_id,
        session_id: session,
      });
    requests.push(request.clone());
    return reply(request, url);
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <App />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return requests;
}
afterEach(() => vi.unstubAllGlobals());

describe('rename a personal collection', () => {
  const path = '/albums?favorite_collection_id=one';
  const detail = '/api/v2/favorite-collections/one';
  const read = (etag: string, name = folder.name) =>
    Response.json({ ...folder, name }, { headers: { ...echo, ETag: etag } });
  it.each(['W/"weak"', '"a", "b"', ''])(
    'does not offer a write without a single strong tag: %s',
    async (etag) => {
      setup(
        (_, url) =>
          url.pathname === detail ? read(etag) : Response.json(empty, { headers: echo }),
        path,
      );
      await screen.findByRole('heading', { name: folder.name });
      expect(screen.queryByRole('button', { name: 'Rename collection' })).not.toBeInTheDocument();
    },
  );

  it('retries the displayed version and name, then shows the current read instead of the receipt', async () => {
    let writes = 0;
    const requests = setup((req, url) => {
      if (url.pathname !== detail) return Response.json(empty, { headers: echo });
      if (req.method === 'GET') return writes ? read('"third"', 'Latest') : read('"first"');
      if (++writes === 1) throw new Error('Lost response');
      return Response.json({ ...folder, name: 'New name', version: 2 });
    }, path);
    await userEvent.click(await screen.findByRole('button', { name: 'Rename collection' }));
    const input = screen.getByRole('textbox', { name: 'Collection name' });
    expect(input).toHaveValue(folder.name);
    const save = screen.getByRole('button', { name: 'Save name' });
    expect(save).toBeDisabled();
    await userEvent.clear(input);
    await userEvent.type(input, '  New name  ');
    await userEvent.click(save);
    const retry = await screen.findByRole('button', { name: 'Retry rename' });
    expect(writes).toBe(1);
    await userEvent.click(retry);
    await screen.findByRole('heading', { name: 'Latest' });
    const commands = requests.filter((req) => req.method === 'PATCH');
    expect(commands).toHaveLength(2);
    const key = commands[0]!.headers.get('Idempotency-Key');
    expect(key).toBeTruthy();
    for (const req of commands) {
      expect(new URL(req.url).pathname).toBe(detail);
      expect(req.headers.get('If-Match')).toBe('"first"');
      expect(req.headers.get('Idempotency-Key')).toBe(key);
      expect(await req.json()).toEqual({ name: 'New name' });
    }
  });
  it('hides the folder and withholds the rename if CSRF belongs to another login', async () => {
    const calls = setup(
      (_, url) =>
        url.pathname === detail ? read('"personal"') : Response.json(empty, { headers: echo }),
      path,
      'other',
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Rename collection' }));
    await userEvent.type(screen.getByRole('textbox', { name: 'Collection name' }), 'x');
    await userEvent.click(screen.getByRole('button', { name: 'Save name' }));
    await screen.findByRole('alert');
    expect(screen.queryByRole('heading', { name: folder.name })).not.toBeInTheDocument();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(calls.every((req) => req.method === 'GET')).toBe(true);
  });
});

describe('personal collections', () => {
  it('lists only bounded roots with account and scope expectations, including the next page', async () => {
    const calls = setup((_, url) =>
      Response.json(
        url.searchParams.has('cursor')
          ? empty
          : { items: [folder], next_cursor: 'opaque', has_more: true },
        { headers: echo },
      ),
    );
    expect(await screen.findByRole('link', { name: folder.name })).toHaveAttribute(
      'href',
      '/albums?favorite_collection_id=one',
    );
    expect(screen.getByRole('link', { name: 'All favorites' })).toHaveAttribute(
      'href',
      '/albums?favorite=true',
    );
    expect(screen.getByRole('link', { name: 'Unfiled favorites' })).toHaveAttribute(
      'href',
      '/albums?favorite_unfiled=true',
    );
    await userEvent.click(screen.getByRole('link', { name: 'Next page' }));
    expect(await screen.findByRole('link', { name: 'First page' })).toHaveAttribute(
      'href',
      '/collections',
    );
    expect(calls).toHaveLength(2);
    for (const [index, req] of calls.entries()) {
      const url = new URL(req.url);
      expect(url.pathname).toBe('/api/v2/favorite-collections');
      expect(Object.fromEntries(url.searchParams)).toEqual({
        limit: '30',
        root: 'true',
        ...(index && { cursor: 'opaque' }),
      });
      for (const [name, value] of Object.entries(echo)) expect(req.headers.get(name)).toBe(value);
    }
  });
  it.each(['?parent_id=one', '?cursor=a&cursor=b', '?cursor='])(
    'refuses unsupported selectors %s',
    async (search) => {
      const calls = setup(() => Response.json(empty), `/collections${search}`);
      expect(await screen.findByRole('link', { name: 'First page' })).toHaveAttribute(
        'href',
        '/collections',
      );
      expect(calls).toHaveLength(0);
    },
  );
  it('validates Unicode names and keeps the draft across both Chinese locales', async () => {
    const calls = setup(() => Response.json(empty, { headers: echo }));
    const input = await screen.findByRole('textbox', { name: 'Collection name' });
    await userEvent.type(input, '   ');
    expect(screen.getByRole('button', { name: 'Create collection' })).toBeDisabled();
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Language' }), 'zh-TW');
    const name = '旅行'.repeat(50);
    await userEvent.type(screen.getByRole('textbox', { name: '收藏夾名稱' }), name);
    expect(screen.getByRole('button', { name: '建立收藏夾' })).toBeEnabled();
    await userEvent.selectOptions(screen.getByRole('combobox', { name: '語言' }), 'zh-CN');
    expect(screen.getByRole('textbox', { name: '收藏夹名称' })).toHaveValue(`   ${name}`);
    await userEvent.type(input, '新');
    expect(screen.getByRole('button', { name: '创建收藏夹' })).toBeDisabled();
    expect(calls).toHaveLength(1);
  });
  it('withholds the list and form on a wrong scope echo', async () => {
    setup(() =>
      Response.json(
        { ...empty, items: [folder] },
        { headers: { ...echo, 'X-GalleryGo-Expected-Scope': 'other' } },
      ),
    );
    await screen.findByRole('alert');
    expect(screen.queryByText(folder.name)).not.toBeInTheDocument();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  });
  it('does not post a name after a silent login change', async () => {
    const calls = setup(
      () => Response.json({ ...empty, items: [folder] }, { headers: echo }),
      '/collections',
      'new-login',
    );
    await userEvent.type(await screen.findByRole('textbox', { name: 'Collection name' }), 'Winter');
    await userEvent.click(screen.getByRole('button', { name: 'Create collection' }));
    await screen.findByRole('alert');
    expect(screen.queryByText(folder.name)).not.toBeInTheDocument();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(calls.every((req) => req.method === 'GET')).toBe(true);
  });
  it('retries only the same command and does not insert a historical result into the live list', async () => {
    let count = 0;
    const calls = setup((req) => {
      if (req.method === 'GET') return Response.json(empty, { headers: echo });
      if (++count === 1) throw new Error('Lost response');
      return Response.json(folder, { status: 201 });
    });
    const input = await screen.findByRole('textbox', { name: 'Collection name' });
    const create = screen.getByRole('button', { name: 'Create collection' });
    await userEvent.type(input, '  旅行  ');
    await userEvent.click(create);
    const retry = await screen.findByRole('button', { name: 'Retry creation' });
    expect(count).toBe(1);
    await userEvent.click(retry);
    await screen.findByText(/Creation confirmed/);
    expect(screen.queryByText(folder.name)).not.toBeInTheDocument();
    const writes = calls.filter((req) => req.method === 'POST');
    expect(writes).toHaveLength(2);
    const key = writes[0]!.headers.get('Idempotency-Key');
    expect(key).toBeTruthy();
    for (const req of writes) {
      expect(req.headers.get('Idempotency-Key')).toBe(key);
      expect(await req.json()).toEqual({ name: folder.name });
    }
    expect(calls.filter((req) => req.method === 'GET')).toHaveLength(2);
  });
});
