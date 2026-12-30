import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, expect, it, vi } from 'vitest';
import { App } from '../../app/App';

const admin = {
  id: 'admin',
  role: 'admin',
  username: 'owner',
  active: true,
  version: 1,
  scope_id: 'scope',
  session_id: 'session',
  download_original: false,
};
const tag = { id: 'tag-one', name: '旅行', version: 1 };
const echo = {
  'X-GalleryGo-Expected-User': admin.id,
  'X-GalleryGo-Expected-Scope': admin.scope_id,
};

afterEach(() => vi.unstubAllGlobals());

function setup(
  options: {
    reader?: boolean;
    route?: string;
    stale?: boolean;
    noEcho?: boolean;
    paged?: boolean;
    lost?: boolean;
    duplicate?: boolean;
  } = {},
) {
  const reads: URL[] = [];
  const writes: Request[] = [];
  vi.stubGlobal('fetch', async (request: Request) => {
    const url = new URL(request.url);
    if (url.pathname.endsWith('/auth/me'))
      return Response.json(options.reader ? { ...admin, role: 'user' } : admin);
    if (url.pathname.endsWith('/auth/csrf'))
      return Response.json({
        user_id: admin.id,
        scope_id: admin.scope_id,
        session_id: options.stale ? 'replaced' : admin.session_id,
        token: 'a'.repeat(43),
      });
    if (url.pathname !== '/api/v2/admin/tags') throw new Error('Unexpected request');
    if (request.method === 'POST') {
      writes.push(request);
      if (options.duplicate) return Response.json({ code: 'TAG_NAME_TAKEN' }, { status: 409 });
      if (options.lost && writes.length === 1) throw new Error('Lost reply');
      return Response.json(tag, { status: 201 });
    }
    reads.push(url);
    const more = options.paged && !url.searchParams.has('cursor');
    return Response.json(
      {
        items: more ? [tag] : [{ ...tag, name: 'Updated label' }],
        has_more: !!more,
        next_cursor: more ? 'next+page' : null,
      },
      { headers: options.noEcho ? {} : echo },
    );
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[options.route ?? '/admin/tags']}>
        <App />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { reads, writes };
}

it.each([{ reader: true }, { route: '/admin/tags?cursor=' }, { route: '/admin/tags?filter=all' }])(
  'does not read the catalog for an invalid page or reader %j',
  async (options) => {
    const { reads } = setup(options);
    await screen.findByRole('heading', { name: 'Tag catalog' });
    expect(screen.getByRole('alert')).toBeVisible();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(reads).toHaveLength(0);
  },
);

it('requires the expected read identity before showing labels or creating a tag', async () => {
  setup({ noEcho: true });
  await screen.findByRole('alert');
  expect(screen.queryByText('Updated label')).toBeNull();
  expect(screen.queryByRole('textbox')).toBeNull();
});

it('uses bounded pages and offers creation on the first page only', async () => {
  const { reads } = setup({ paged: true });
  await screen.findByText('旅行');
  expect(screen.getByRole('textbox')).toBeVisible();
  await userEvent.click(screen.getByRole('link', { name: 'Next page' }));
  await screen.findByText('Updated label');
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(reads.map((url) => url.searchParams.get('limit'))).toEqual(['30', '30']);
  expect(reads[1]!.searchParams.get('cursor')).toBe('next+page');
});

async function create() {
  const input = await screen.findByRole('textbox', { name: 'Tag name' });
  await userEvent.type(input, ' 旅行 {Enter}');
}

it('blocks a changed session before POST', async () => {
  const { writes } = setup({ stale: true });
  await create();
  await screen.findByRole('alert');
  expect(writes).toHaveLength(0);
  expect(screen.queryByText('Updated label')).toBeNull();
});

it('requires a different name after a duplicate', async () => {
  const { writes } = setup({ duplicate: true });
  await create();
  await screen.findByText('That tag already exists.');
  expect(screen.getByRole('button', { name: 'Create tag' })).toBeDisabled();
  await userEvent.type(screen.getByRole('textbox'), '2');
  expect(screen.getByRole('button', { name: 'Create tag' })).toBeEnabled();
  expect(writes).toHaveLength(1);
});

it('manually retries the identical creation and shows the live page, not the historical receipt', async () => {
  const { reads, writes } = setup({ lost: true });
  await create();
  const retry = await screen.findByRole('button', { name: 'Retry same creation' });
  expect(writes).toHaveLength(1);
  await userEvent.click(retry);
  await screen.findByText(/Tag creation confirmed/);
  expect(reads).toHaveLength(2);
  expect(screen.getByText('Updated label')).toBeVisible();
  expect(screen.queryByText('旅行')).toBeNull();
  expect(writes).toHaveLength(2);
  const key = writes[0]!.headers.get('Idempotency-Key');
  expect(key).toBeTruthy();
  for (const req of writes) {
    expect(await req.clone().json()).toEqual({ name: '旅行' });
    expect(req.headers.get('Idempotency-Key')).toBe(key);
    expect(req.headers.get('X-CSRF-Token')).toBe('a'.repeat(43));
  }
});
