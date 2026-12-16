import type { QueryClient } from '@tanstack/react-query';
import type { AuthenticatedUser } from './api';

// Invalidate the session read after a stale completion. If its cached result
// is unauthenticated, discard private queries without touching a newer session.
export async function refreshAfterStaleCompletion(client: QueryClient) {
  await client.invalidateQueries({ queryKey: ['auth', 'me'] });
  if (client.getQueryData<AuthenticatedUser | null>(['auth', 'me']) === null) {
    client.removeQueries({
      predicate: (query) => query.queryKey[0] !== 'auth' || query.queryKey[1] !== 'me',
    });
  }
}
