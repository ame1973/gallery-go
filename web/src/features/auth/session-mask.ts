import { createContext, useContext, useState } from 'react';

export const SessionMasked = createContext(false);

export function useSessionMasked() {
  return useContext(SessionMasked);
}

// Dialog portals live outside the hidden outlet. Discard their snapshots
// before rendering children; returning to the same login must not reopen them.
export function useAdminConfirmation<T>() {
  const masked = useContext(SessionMasked);
  const [confirmation, setConfirmation] = useState<T | null>(null);
  if (masked && confirmation !== null) setConfirmation(null);
  return [confirmation, setConfirmation] as const;
}
