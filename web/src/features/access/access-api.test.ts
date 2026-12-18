import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  addGroup,
  createGroup,
  getLibraryGrant,
  getMembership,
  removeLibraryGroup,
  removeUserGroup,
} from './access-api';

const actor = { id: 'admin', scope_id: 'scope', session_id: 'session', active: true };
const csrf = { user_id: 'admin', scope_id: 'scope', session_id: 'session', token: 'a'.repeat(43) };
const echo = { 'X-GalleryGo-Expected-User': 'admin', 'X-GalleryGo-Expected-Scope': 'scope' };
const member = { user_id: 'reader', version: 4, scope_id: 'reader-scope', group_ids: ['existing'] };
const policy = { library_id: 'library', version: 7, group_ids: ['existing'] };
const group = { id: 'new-group', name: 'Readers', version: 1, created_at: '2026-12-01T00:00:00Z' };
const signal = () => new AbortController().signal;
afterEach(() => vi.unstubAllGlobals());

describe('versioned access administration', () => {
  it('validates bound membership and policy reads and exact strong tags', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (request: Request) =>
        request.url.includes('/users/')
          ? Response.json(member, { headers: { ...echo, ETag: '"user:reader:4"' } })
          : Response.json(policy, { headers: { ...echo, ETag: '"library:library:7"' } }),
      ),
    );
    expect(await getMembership(actor, 'reader', signal())).toEqual({
      id: 'reader',
      version: 4,
      etag: '"user:reader:4"',
      groups: ['existing'],
    });
    expect(await getLibraryGrant(actor, 'library', signal())).toEqual({
      id: 'library',
      version: 7,
      etag: '"library:library:7"',
      groups: ['existing'],
    });
  });
  it.each([
    [
      { ...member, user_id: 'other' },
      { ...echo, ETag: '"user:reader:4"' },
    ],
    [
      { ...member, group_ids: ['a', 'a'] },
      { ...echo, ETag: '"user:reader:4"' },
    ],
    [
      { ...member, group_ids: ['../bad'] },
      { ...echo, ETag: '"user:reader:4"' },
    ],
    [member, { ...echo, ETag: 'W/"user:reader:4"' }],
    [member, { ...echo, ETag: '"user:reader:5"' }],
  ])('refuses malformed membership data or version tags', async (data, headers) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json(data, { headers })),
    );
    await expect(getMembership(actor, 'reader', signal())).rejects.toMatchObject({
      code: 'INVALID_ACCESS_RESPONSE',
    });
  });
  it('refuses a missing read identity echo', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json(policy, { headers: { ETag: '"library:library:7"' } })),
    );
    await expect(getLibraryGrant(actor, 'library', signal())).rejects.toMatchObject({
      code: 'READ_CONTEXT_MISMATCH',
    });
  });
  it('creates a group with a session token and separate idempotency key', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (request: Request) => {
        if (request.url.endsWith('/auth/csrf')) return Response.json(csrf);
        expect(request.headers.get('Idempotency-Key')).toBe('key');
        expect(await request.json()).toEqual({ name: 'Readers' });
        return Response.json(group, { status: 201 });
      }),
    );
    await expect(createGroup(actor, 'Readers', 'key', signal(), () => true)).resolves.toEqual(
      group,
    );
  });
  it.each(['user', 'library'] as const)(
    'preserves existing %s groups and uses the displayed version',
    async (kind) => {
      const snapshot =
        kind === 'user'
          ? { id: 'reader', version: 4, etag: '"user:reader:4"', groups: ['existing'] }
          : { id: 'library', version: 7, etag: '"library:library:7"', groups: ['existing'] };
      const fetch = vi.fn(async (request: Request) => {
        if (request.url.endsWith('/auth/csrf')) return Response.json(csrf);
        expect(request.method).toBe('PUT');
        expect(request.headers.get('If-Match')).toBe(snapshot.etag);
        expect(request.headers.get('X-CSRF-Token')).toBe(csrf.token);
        expect(await request.json()).toEqual({ group_ids: ['existing', 'new-group'] });
        return kind === 'user'
          ? Response.json(
              { ...member, version: 5, group_ids: ['existing', 'new-group'] },
              { headers: { ETag: '"user:reader:5"' } },
            )
          : Response.json(
              { ...policy, version: 8, group_ids: ['existing', 'new-group'] },
              { headers: { ETag: '"library:library:8"' } },
            );
      });
      vi.stubGlobal('fetch', fetch);
      expect(
        (await addGroup(actor, kind, snapshot, 'new-group', signal(), () => true)).groups,
      ).toEqual(['existing', 'new-group']);
      expect(fetch).toHaveBeenCalledTimes(2);
    },
  );
  it.each([
    { ...csrf, user_id: 'other' },
    { ...csrf, scope_id: 'other' },
    { ...csrf, session_id: 'other' },
  ])('refuses a changed CSRF identity without writing', async (reply) => {
    const fetch = vi.fn(async () => Response.json(reply));
    vi.stubGlobal('fetch', fetch);
    const snapshot = { id: 'reader', version: 4, etag: '"user:reader:4"', groups: [] };
    await expect(
      addGroup(actor, 'user', snapshot, 'new-group', signal(), () => true),
    ).rejects.toMatchObject({ code: 'WRITE_CONTEXT_MISMATCH' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it('does not write after the context changes during the CSRF read', async () => {
    let current = true;
    const fetch = vi.fn(async () => {
      current = false;
      return Response.json(csrf);
    });
    vi.stubGlobal('fetch', fetch);
    await expect(
      createGroup(actor, 'Readers', 'key', signal(), () => current),
    ).rejects.toMatchObject({ code: 'WRITE_CONTEXT_MISMATCH' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it('does not write after an abort-ignoring CSRF read', async () => {
    const controller = new AbortController();
    const fetch = vi.fn(async () => {
      controller.abort();
      return Response.json(csrf);
    });
    vi.stubGlobal('fetch', fetch);
    await expect(
      createGroup(actor, 'Readers', 'key', controller.signal, () => true),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it.each([
    [409, 'VERSION_CONFLICT', 'VERSION_CONFLICT'],
    [422, 'VALIDATION_FAILED', 'VALIDATION_FAILED'],
    [503, 'INTERNAL_ERROR', 'ACCESS_UNCERTAIN'],
  ])('reports a %i policy write without retrying', async (status, code, expected) => {
    const fetch = vi.fn(async (request: Request) =>
      request.url.endsWith('/auth/csrf')
        ? Response.json(csrf)
        : Response.json({ code, detail: '/secret' }, { status }),
    );
    vi.stubGlobal('fetch', fetch);
    const error = await addGroup(
      actor,
      'library',
      { id: 'library', version: 7, etag: '"library:library:7"', groups: [] },
      'new-group',
      signal(),
      () => true,
    ).catch((failure: unknown) => failure);
    expect(error).toMatchObject({ code: expected });
    expect(String(error)).not.toContain('/secret');
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it('treats a mismatched write response as uncertain', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (request: Request) =>
        request.url.endsWith('/auth/csrf')
          ? Response.json(csrf)
          : Response.json(
              { ...policy, version: 8, group_ids: [] },
              { headers: { ETag: '"library:library:8"' } },
            ),
      ),
    );
    await expect(
      addGroup(
        actor,
        'library',
        { id: 'library', version: 7, etag: '"library:library:7"', groups: ['existing'] },
        'new-group',
        signal(),
        () => true,
      ),
    ).rejects.toMatchObject({ code: 'ACCESS_UNCERTAIN' });
  });
  it.each([
    [['existing', 'new-group'], ['existing']],
    [['new-group'], []],
  ])(
    'removes only the confirmed membership while preserving the remaining set',
    async (before, after) => {
      const fetch = vi.fn(async (request: Request) => {
        if (request.url.endsWith('/auth/csrf')) return Response.json(csrf);
        expect(new URL(request.url).pathname).toBe('/api/v2/admin/users/reader/groups');
        expect(request.method).toBe('PUT');
        expect(request.headers.get('If-Match')).toBe('"user:reader:4"');
        expect(await request.json()).toEqual({ group_ids: after });
        return Response.json(
          { ...member, version: 5, scope_id: 'new-scope', group_ids: after },
          { headers: { ETag: '"user:reader:5"' } },
        );
      });
      vi.stubGlobal('fetch', fetch);
      const result = await removeUserGroup(
        actor,
        { id: 'reader', version: 4, etag: '"user:reader:4"', groups: before },
        'new-group',
        signal(),
        () => true,
      );
      expect(result.groups).toEqual(after);
      expect(fetch).toHaveBeenCalledTimes(2);
    },
  );
  it.each([
    [['existing', 'new-group'], ['existing']],
    [['new-group'], []],
  ])(
    'removes only the confirmed library grant, including the last grant',
    async (before, after) => {
      const fetch = vi.fn(async (request: Request) => {
        if (request.url.endsWith('/auth/csrf')) return Response.json(csrf);
        expect(new URL(request.url).pathname).toBe('/api/v2/admin/libraries/library/access');
        expect(request.method).toBe('PUT');
        expect(request.headers.get('If-Match')).toBe('"library:library:7"');
        expect(await request.json()).toEqual({ group_ids: after });
        return Response.json(
          { ...policy, version: 8, group_ids: after },
          { headers: { ETag: '"library:library:8"' } },
        );
      });
      vi.stubGlobal('fetch', fetch);
      const result = await removeLibraryGroup(
        actor,
        { id: 'library', version: 7, etag: '"library:library:7"', groups: before },
        'new-group',
        signal(),
        () => true,
      );
      expect(result.groups).toEqual(after);
      expect(fetch).toHaveBeenCalledTimes(2);
    },
  );
  it.each([
    { id: 'library', version: 7, etag: '"library:library:7"', groups: ['existing'] },
    { id: 'library', version: 7, etag: 'W/"library:library:7"', groups: ['new-group'] },
    { id: 'library', version: 7, etag: '"library:library:7"', groups: ['new-group', 'new-group'] },
  ])(
    'refuses an absent, stale or duplicate library grant before requesting CSRF',
    async (snapshot) => {
      const fetch = vi.fn();
      vi.stubGlobal('fetch', fetch);
      await expect(
        removeLibraryGroup(actor, snapshot, 'new-group', signal(), () => true),
      ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
      expect(fetch).not.toHaveBeenCalled();
    },
  );
  it('refuses a replaced session before removing a library grant', async () => {
    const fetch = vi.fn(async () => Response.json({ ...csrf, session_id: 'other' }));
    vi.stubGlobal('fetch', fetch);
    await expect(
      removeLibraryGroup(
        actor,
        { id: 'library', version: 7, etag: '"library:library:7"', groups: ['new-group'] },
        'new-group',
        signal(),
        () => true,
      ),
    ).rejects.toMatchObject({ code: 'WRITE_CONTEXT_MISMATCH' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it('reports a stale library grant without retrying', async () => {
    const fetch = vi.fn(async (request: Request) =>
      request.url.endsWith('/auth/csrf')
        ? Response.json(csrf)
        : Response.json({ code: 'VERSION_CONFLICT' }, { status: 409 }),
    );
    vi.stubGlobal('fetch', fetch);
    await expect(
      removeLibraryGroup(
        actor,
        { id: 'library', version: 7, etag: '"library:library:7"', groups: ['new-group'] },
        'new-group',
        signal(),
        () => true,
      ),
    ).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it('treats loss of another library grant as an uncertain response', async () => {
    const fetch = vi.fn(async (request: Request) =>
      request.url.endsWith('/auth/csrf')
        ? Response.json(csrf)
        : Response.json(
            { ...policy, version: 8, group_ids: [] },
            { headers: { ETag: '"library:library:8"' } },
          ),
    );
    vi.stubGlobal('fetch', fetch);
    await expect(
      removeLibraryGroup(
        actor,
        {
          id: 'library',
          version: 7,
          etag: '"library:library:7"',
          groups: ['existing', 'new-group'],
        },
        'new-group',
        signal(),
        () => true,
      ),
    ).rejects.toMatchObject({ code: 'ACCESS_UNCERTAIN' });
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it('does not remove a group that was absent or fetch a token', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    await expect(
      removeUserGroup(
        actor,
        { id: 'reader', version: 4, etag: '"user:reader:4"', groups: ['existing'] },
        'new-group',
        signal(),
        () => true,
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(fetch).not.toHaveBeenCalled();
  });
  it('rejects a changed session before removing any membership', async () => {
    const fetch = vi.fn(async () => Response.json({ ...csrf, session_id: 'other' }));
    vi.stubGlobal('fetch', fetch);
    await expect(
      removeUserGroup(
        actor,
        { id: 'reader', version: 4, etag: '"user:reader:4"', groups: ['existing', 'new-group'] },
        'new-group',
        signal(),
        () => true,
      ),
    ).rejects.toMatchObject({ code: 'WRITE_CONTEXT_MISMATCH' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it('surfaces a version conflict without retrying a removal', async () => {
    const fetch = vi.fn(async (request: Request) =>
      request.url.endsWith('/auth/csrf')
        ? Response.json(csrf)
        : Response.json({ code: 'VERSION_CONFLICT', detail: '/private/secret' }, { status: 409 }),
    );
    vi.stubGlobal('fetch', fetch);
    const error = await removeUserGroup(
      actor,
      { id: 'reader', version: 4, etag: '"user:reader:4"', groups: ['new-group'] },
      'new-group',
      signal(),
      () => true,
    ).catch((failure: unknown) => failure);
    expect(error).toMatchObject({ code: 'VERSION_CONFLICT' });
    expect(String(error)).not.toContain('/private/secret');
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it('treats a response that loses another group as uncertain', async () => {
    const fetch = vi.fn(async (request: Request) =>
      request.url.endsWith('/auth/csrf')
        ? Response.json(csrf)
        : Response.json(
            { ...member, version: 5, group_ids: [] },
            { headers: { ETag: '"user:reader:5"' } },
          ),
    );
    vi.stubGlobal('fetch', fetch);
    await expect(
      removeUserGroup(
        actor,
        { id: 'reader', version: 4, etag: '"user:reader:4"', groups: ['existing', 'new-group'] },
        'new-group',
        signal(),
        () => true,
      ),
    ).rejects.toMatchObject({ code: 'ACCESS_UNCERTAIN' });
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it('refuses duplicate or full replacement sets before fetching a token', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    await expect(
      addGroup(
        actor,
        'library',
        { id: 'library', version: 7, etag: '"library:library:7"', groups: ['new-group'] },
        'new-group',
        signal(),
        () => true,
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    await expect(
      addGroup(
        actor,
        'library',
        {
          id: 'library',
          version: 7,
          etag: '"library:library:7"',
          groups: Array.from({ length: 100 }, (_, i) => `group-${i}`),
        },
        'new-group',
        signal(),
        () => true,
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(fetch).not.toHaveBeenCalled();
  });
});
