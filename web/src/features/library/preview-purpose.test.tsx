import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import { IntlProvider } from 'react-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { components } from '../../lib/api/schema';
import { Preview } from './Preview';
import { previewURL } from './api';

const user: components['schemas']['User'] = {
  id: 'reader',
  username: 'reader',
  role: 'user',
  active: true,
  scope_id: 'scope',
  version: 1,
  download_original: false,
};
const thumbnail: components['schemas']['Variant'] = {
  id: 'thumb',
  revision_id: 'revision',
  preset_key: 'thumb_320',
  preset_version: 1,
  mime: 'image/png',
  size_bytes: 64,
  sha256: 'a'.repeat(64),
  width: 320,
  height: 240,
  duration_ms: null,
  content_url: 'https://untrusted.example/thumbnail',
};
const display = {
  ...thumbnail,
  id: 'display',
  preset_key: 'display_1920',
  width: 1920,
  height: 1440,
  content_url: 'https://untrusted.example/display',
};

afterEach(() => vi.unstubAllGlobals());

describe('preview purposes', () => {
  it('keeps thumbnail and display queries distinct for the same media and revision', async () => {
    vi.stubGlobal('IntersectionObserver', undefined);
    const fetch = vi.fn(async (request: Request) => {
      expect(new URL(request.url).pathname).toBe('/api/v2/media/media/variants');
      expect(request.headers.get('X-GalleryGo-Expected-User')).toBe(user.id);
      expect(request.headers.get('X-GalleryGo-Expected-Scope')).toBe(user.scope_id);
      return Response.json(
        {
          items: [{ ...display, id: 'old', revision_id: 'old-revision' }, thumbnail, display],
          next_cursor: null,
          has_more: false,
        },
        {
          headers: {
            'X-GalleryGo-Expected-User': user.id,
            'X-GalleryGo-Expected-Scope': user.scope_id,
          },
        },
      );
    });
    vi.stubGlobal('fetch', fetch);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    render(
      <QueryClientProvider client={client}>
        <IntlProvider
          locale="en"
          messages={{ 'library.loadingPreview': 'Loading', 'library.noPreview': 'Not available' }}
        >
          <Preview mediaID="media" user={user} revision="revision" alt="Thumbnail" />
          <Preview
            mediaID="media"
            user={user}
            revision="revision"
            purpose="display"
            alt="Display"
          />
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect(await screen.findByRole('img', { name: 'Thumbnail' })).toHaveAttribute(
      'src',
      '/api/v2/media/media/variants/thumb/content?expected_user_id=reader&expected_scope_id=scope&expected_revision_id=revision',
    );
    expect(await screen.findByRole('img', { name: 'Display' })).toHaveAttribute(
      'src',
      '/api/v2/media/media/variants/display/content?expected_user_id=reader&expected_scope_id=scope&expected_revision_id=revision',
    );
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('skips unsafe or oversized revision IDs before choosing a fallback', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json(
          {
            items: [
              { ...thumbnail, revision_id: '../unsafe' },
              { ...thumbnail, id: 'large', revision_id: '圖'.repeat(43) },
              display,
            ],
            next_cursor: null,
            has_more: false,
          },
          {
            headers: {
              'X-GalleryGo-Expected-User': user.id,
              'X-GalleryGo-Expected-Scope': user.scope_id,
            },
          },
        ),
      ),
    );
    expect(await previewURL(user, 'media', new AbortController().signal)).toBe(
      '/api/v2/media/media/variants/display/content?expected_user_id=reader&expected_scope_id=scope&expected_revision_id=revision',
    );
  });
});
