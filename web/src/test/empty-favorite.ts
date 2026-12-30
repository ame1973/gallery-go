// Default personal read for gallery tests that exercise other album controls.
export function emptyFavorite(request: Request) {
  const match = /^\/api\/v2\/favorites\/([^/]+)$/.exec(new URL(request.url).pathname);
  if (request.method !== 'GET' || !match) return;
  return Response.json(
    { album_id: match[1], favorited: false, collection_id: null, version: 1, updated_at: null },
    {
      headers: {
        ETag: '"favorite-test"',
        'X-GalleryGo-Expected-User': request.headers.get('X-GalleryGo-Expected-User') ?? '',
        'X-GalleryGo-Expected-Scope': request.headers.get('X-GalleryGo-Expected-Scope') ?? '',
      },
    },
  );
}
