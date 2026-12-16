import type { APIRequestContext } from '@playwright/test';
import { withTestOperatorLock } from './operator-serialization.mjs';

type OperatorIdentity = { user_id: string; session_id: string };
type OperatorHeaders = { Origin: string; 'X-CSRF-Token': string };
type RequestOptions = Parameters<APIRequestContext['post']>[1];

// This test operator refreshes CSRF before each administrative write and checks
// its original account/session. Calls are serialized because one fixture write
// can rotate every administrator scope. It never retries a failed request; use
// a raw context when testing deliberately stale or missing CSRF tokens.
export function testOperator(
  raw: APIRequestContext,
  origin: string,
  password: string,
  identity: OperatorIdentity,
  headers: OperatorHeaders,
): APIRequestContext {
  const methods = new Set<PropertyKey>(['get', 'head', 'post', 'put', 'patch', 'delete']);
  const unsafe = new Set<PropertyKey>(['post', 'put', 'patch', 'delete']);
  return new Proxy(raw, {
    get(target, property) {
      const value: unknown = Reflect.get(target, property, target);
      if (typeof value !== 'function') return value;
      if (!methods.has(property)) return value.bind(target);
      return (url: string, options?: RequestOptions) =>
        withTestOperatorLock(origin, password, async () => {
          if (!unsafe.has(property)) return value.call(target, url, options);
          const response = await target.get('/api/v2/auth/csrf');
          if (response.status() !== 200) throw new Error('Test operator CSRF refresh failed');
          const current = (await response.json()) as Partial<OperatorIdentity> & { token?: string };
          if (
            current.user_id !== identity.user_id ||
            current.session_id !== identity.session_id ||
            typeof current.token !== 'string' ||
            current.token.length === 0
          ) {
            throw new Error('Test operator account or session changed');
          }
          headers['X-CSRF-Token'] = current.token;
          return value.call(target, url, {
            ...options,
            headers: { ...options?.headers, 'X-CSRF-Token': current.token },
          });
        });
    },
  });
}
