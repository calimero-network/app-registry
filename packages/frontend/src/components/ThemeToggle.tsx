import { useCallback, useEffect, useState } from 'react';

/**
 * Light / dark toggle, an icon button in the header on every page.
 *
 * Brand book v1.5: LIGHT IS THE DEFAULT and dark is an option the visitor
 * picks. `prefers-color-scheme` is deliberately NOT consulted: following the
 * OS would silently restyle every visitor whose desktop is set to dark, so
 * the default is a decision, not a preference read. A stored choice wins
 * over the default; the toggle is the way to dark.
 *
 * Deliberately the same shape as calimero.network's theme.js and
 * `apps/mero-sheets/app/src/theme.ts`: a `data-theme` attribute on `<html>`,
 * CSS custom properties that flip under it, the choice persisted in
 * localStorage. The palette itself lives in index.css.
 */

export type ThemeMode = 'light' | 'dark';

/**
 * ⚠️ A NEW KEY, AND THE OLD ONE IS DISCARDED ON SIGHT.
 *
 * `registry:theme` was written on every mount, not on every press — so the
 * theme the old build resolved from the OS was persisted as though the
 * visitor had chosen it. Anyone who has ever opened the registry on a dark
 * desktop has `dark` sitting in that key, a stored choice beats the default,
 * and the light default would therefore have reached nobody but a brand-new
 * browser. The two cases are indistinguishable inside that key — a real
 * press and an automatic write look identical — so the key is abandoned
 * rather than migrated. Someone who genuinely wanted a theme presses the toggle
 * once more.
 */
const STORAGE_KEY = 'registry:theme:choice';
const LEGACY_KEY = 'registry:theme';

export const DEFAULT_THEME: ThemeMode = 'light';

export function getStoredTheme(): ThemeMode {
  try {
    // Best-effort, and deliberately unconditional: leaving it behind means
    // every debugging session from here on has two theme keys to reason
    // about, one of which means nothing.
    localStorage.removeItem(LEGACY_KEY);
    const stored = localStorage.getItem(STORAGE_KEY);
    if (stored === 'light' || stored === 'dark') return stored;
    return DEFAULT_THEME;
  } catch {
    // Private browsing: no stored choice is readable, so this is the default
    // path rather than an error path.
    return DEFAULT_THEME;
  }
}

/**
 * Set the attribute on `<html>` so the vars resolve.
 *
 * Exported and called from main.tsx BEFORE render: applying it in an effect
 * paints one frame in the default palette first, which reads as a flash on
 * every load for a dark-mode user. Also keeps the browser bar in step.
 */
export function applyTheme(mode: ThemeMode): void {
  if (typeof document !== 'undefined') {
    document.documentElement.dataset.theme = mode;
    document
      .querySelector('meta[name="theme-color"]')
      ?.setAttribute('content', mode === 'dark' ? '#131215' : '#F6F6F2');
  }
}

export function ThemeToggle() {
  const [theme, setTheme] = useState<ThemeMode>(getStoredTheme);

  // Applying only. ⚠️ PERSISTING HERE IS WHAT BROKE THE DEFAULT: this effect
  // runs on mount as well as on a change, so merely loading the page recorded
  // a choice the visitor never made. Storage is written by the press below,
  // and nowhere else.
  useEffect(() => {
    applyTheme(theme);
  }, [theme]);

  const toggle = useCallback(() => {
    const next: ThemeMode = theme === 'dark' ? 'light' : 'dark';
    setTheme(next);
    try {
      localStorage.setItem(STORAGE_KEY, next);
    } catch {
      /* private browsing — the toggle still works for this session */
    }
  }, [theme]);

  const dark = theme === 'dark';

  return (
    <button
      type='button'
      onClick={toggle}
      data-testid='theme-toggle'
      aria-label={dark ? 'Switch to light mode' : 'Switch to dark mode'}
      aria-pressed={dark}
      title={dark ? 'Light mode' : 'Dark mode'}
      // ⚠️ THE LABEL IS GONE FROM THE FACE OF IT, NOT FROM THE CONTROL.
      // `aria-label` and `title` still say which way it goes, because an icon
      // that toggles between a sun and a moon is ambiguous about whether it
      // shows the current state or the one it switches to.
      className='inline-flex h-11 w-11 flex-shrink-0 items-center justify-center rounded-full border border-line-strong text-neutral-100 transition-colors duration-150 hover:border-neutral-100'
    >
      {dark ? <SunIcon /> : <MoonIcon />}
    </button>
  );
}

/** Shown in dark mode: the thing you would switch TO. */
function SunIcon() {
  return (
    <svg
      viewBox='0 0 24 24'
      className='h-[18px] w-[18px] flex-shrink-0'
      fill='none'
      stroke='currentColor'
      strokeWidth={2}
      strokeLinecap='round'
      aria-hidden='true'
    >
      <circle cx='12' cy='12' r='4.2' />
      <path d='M12 2.6v2.2M12 19.2v2.2M2.6 12h2.2M19.2 12h2.2M5.4 5.4l1.6 1.6M17 17l1.6 1.6M18.6 5.4 17 7M7 17l-1.6 1.6' />
    </svg>
  );
}

function MoonIcon() {
  return (
    <svg
      viewBox='0 0 24 24'
      className='h-[18px] w-[18px] flex-shrink-0'
      fill='none'
      stroke='currentColor'
      strokeWidth={2}
      strokeLinecap='round'
      strokeLinejoin='round'
      aria-hidden='true'
    >
      <path d='M20.2 14.2A8.4 8.4 0 1 1 9.8 3.8a6.6 6.6 0 0 0 10.4 10.4Z' />
    </svg>
  );
}
