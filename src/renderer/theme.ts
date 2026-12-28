import { useCallback, useEffect, useState } from 'react';

export type ThemeMode = 'system' | 'light' | 'dark';
const KEY = 'theme';
const read = (): ThemeMode => { try { const v = localStorage.getItem(KEY); return v === 'light' || v === 'dark' ? v : 'system'; } catch { return 'system'; } };

/** 'system' follows the OS (CSS media query); light/dark force it via <html data-theme>. Stored per machine, not in the ledger. */
export function useTheme(): [ThemeMode, () => void] {
  const [mode, setMode] = useState<ThemeMode>(read);
  useEffect(() => {
    const el = document.documentElement;
    if (mode === 'system') el.removeAttribute('data-theme'); else el.setAttribute('data-theme', mode);
    try { if (mode === 'system') localStorage.removeItem(KEY); else localStorage.setItem(KEY, mode); } catch { /* storage may be unavailable */ }
  }, [mode]);
  const cycle = useCallback(() => setMode((m) => (m === 'system' ? 'light' : m === 'light' ? 'dark' : 'system')), []);
  return [mode, cycle];
}
export const themeIcon = (m: ThemeMode) => (m === 'system' ? '◐' : m === 'light' ? '☀' : '☾');
