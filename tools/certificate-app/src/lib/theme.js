import { useEffect, useState } from 'react';

const QUERY = '(prefers-color-scheme: dark)';

function systemTheme() {
  const media = typeof window !== 'undefined' && window.matchMedia ? window.matchMedia(QUERY) : null;
  return media && media.matches ? 'dark' : 'light';
}

// Light or dark, following Windows
export function useSystemTheme() {
  const [theme, setTheme] = useState(systemTheme);
  useEffect(() => {
    if (!window.matchMedia) return undefined;
    const media = window.matchMedia(QUERY);
    const handler = () => setTheme(systemTheme());
    media.addEventListener('change', handler);
    return () => media.removeEventListener('change', handler);
  }, []);
  return theme;
}

export function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
}

export function applySystemTheme() {
  applyTheme(systemTheme());
}
