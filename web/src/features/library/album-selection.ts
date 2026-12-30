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
  const cursor = search.get('cursor');
  const valid =
    [...search.keys()].every((key) => key === 'sort' || key === 'favorite' || key === 'cursor') &&
    search.getAll('sort').length <= 1 &&
    (sort === null || selected !== '') &&
    search.getAll('favorite').length <= 1 &&
    (filter === null || favorite !== undefined) &&
    search.getAll('cursor').length <= 1 &&
    (cursor === null || (cursor.length > 0 && cursor.length <= 8192));
  return { selected, favorite, cursor, valid };
}
