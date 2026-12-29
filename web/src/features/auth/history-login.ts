import { createContext, useContext, useLayoutEffect, useState } from 'react';
import { useLocation } from 'react-router';
import type { SessionActor } from './api';

// Provided alongside BrowserRouter. In-memory routers have no document history.
export const LoginHistory = createContext<History | null>(null);
const field = 'gallerygoLogin';

type Login = Pick<SessionActor, 'id' | 'session_id'>;

// This is a denial-only hint, never a credential or evidence of authorization.
// Salt each entry separately and leave router state and the URL untouched.
export async function checkHistoryLogin(history: History, login: Login, current: () => boolean) {
  const state = history.state;
  if (state !== null && (typeof state !== 'object' || Array.isArray(state))) return false;
  const exists = state !== null && Object.hasOwn(state, field);
  const prior: unknown = state?.[field];
  if (exists && (typeof prior !== 'string' || !/^[a-f0-9-]{36}:[a-f0-9]{64}$/.test(prior)))
    return false;
  const salt = typeof prior === 'string' ? prior.slice(0, 36) : crypto.randomUUID();
  const bytes = new TextEncoder().encode(JSON.stringify([salt, login.id, login.session_id]));
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  const marker = `${salt}:${Array.from(hash, (b) => b.toString(16).padStart(2, '0')).join('')}`;
  // A transition may have selected another entry while the digest was pending.
  if (!current() || history.state !== state) return false;
  if (exists) return prior === marker;
  history.replaceState({ ...state, [field]: marker }, '');
  return history.state?.[field] === marker;
}

export function useHistoryLogin(login: Login | null) {
  const history = useContext(LoginHistory);
  const location = useLocation();
  // Check each history entry, but keep the same verified view mounted on a
  // fragment jump so the browser can move keyboard focus to the target.
  const view = location.pathname + location.search;
  const id = login?.id;
  const session = login?.session_id;
  const [result, setResult] = useState<{
    view: string;
    id: string;
    session: string;
    matches: boolean;
  } | null>(null);
  useLayoutEffect(() => {
    if (!history || !id || !session) return;
    let active = true;
    void checkHistoryLogin(history, { id, session_id: session }, () => active)
      .catch(() => false)
      .then((matches) => {
        if (active) setResult({ view, id, session, matches });
      });
    return () => {
      active = false;
    };
  }, [location, view, history, id, session]);
  if (!history || !login) return true;
  return result?.view === view && result.id === id && result.session === session
    ? result.matches
    : null;
}
