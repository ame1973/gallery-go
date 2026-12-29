import { act } from '@testing-library/react';
import { vi } from 'vitest';

export function tabVisibility() {
  const state = vi.spyOn(document, 'visibilityState', 'get');
  return (value: 'hidden' | 'visible') => {
    state.mockReturnValue(value);
    act(() => {
      document.dispatchEvent(new Event('visibilitychange', { bubbles: true }));
    });
  };
}
