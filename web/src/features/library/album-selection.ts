import { safeID } from './api';
import type { AlbumSort } from './api';

export const sorts: { value: AlbumSort | ''; label: string }[] = [
  { value: '', label: 'library.sortId' },
  { value: 'latest', label: 'library.sortLatest' },
  { value: 'oldest', label: 'library.sortOldest' },
  { value: 'name_asc', label: 'library.sortNameAsc' },
  { value: 'name_desc', label: 'library.sortNameDesc' },
  { value: 'popular', label: 'library.sortPopular' },
  { value: 'top_rated', label: 'library.sortRating' },
];

// Apply the same allowlist to direct links and the return path from a detail page.
export function albumSelection(search: URLSearchParams) {
  const sort = search.get('sort');
  const selected = sorts.find((option) => option.value === sort)?.value ?? '';
  const filter = search.get('favorite');
  const favorite = filter === 'true' ? true : filter === 'false' ? false : undefined;
  const collectionID = search.get('favorite_collection_id');
  const unfiled = search.get('favorite_unfiled');
  const cursor = search.get('cursor');
  const allowed = ['sort', 'cursor', 'favorite', 'favorite_collection_id', 'favorite_unfiled'];
  const valid =
    [...search.keys()].every((key) => allowed.includes(key) && search.getAll(key).length === 1) &&
    (sort === null || selected !== '') &&
    (filter === null || favorite !== undefined) &&
    (collectionID === null ||
      (safeID(collectionID) &&
        collectionID.trim() === collectionID &&
        new TextEncoder().encode(collectionID).length <= 64)) &&
    (unfiled === null || (unfiled === 'true' && collectionID === null)) &&
    (favorite !== false || (collectionID === null && unfiled === null)) &&
    (cursor === null || (cursor.length > 0 && cursor.length <= 8192));
  const filters = {
    ...(selected && { sort: selected }),
    ...(cursor && { cursor }),
    ...(favorite !== undefined && { favorite }),
    ...(collectionID && { favorite_collection_id: collectionID }),
    ...(unfiled === 'true' && { favorite_unfiled: true as const }),
  };
  const status = collectionID ? 'collection' : unfiled ? 'unfiled' : (filter ?? '');
  return { selected, status, collectionID, filters, cursor, valid };
}
