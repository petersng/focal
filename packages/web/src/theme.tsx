import { useEffect, useState } from "react";
import { localStore } from "./storage.js";

type Theme = "light" | "dark";

const THEME_KEY = "focal.theme";
const DARK_QUERY = "(prefers-color-scheme: dark)";

/** The theme the user picked, or null when they never picked one. */
function savedTheme(): Theme | null {
  const saved = localStore.get(THEME_KEY);
  return saved === "light" || saved === "dark" ? saved : null;
}

const systemTheme = (): Theme => (window.matchMedia?.(DARK_QUERY).matches ? "dark" : "light");

/** The remembered theme, else the system's. */
export function initialTheme(): Theme {
  return savedTheme() ?? systemTheme();
}

/** Sets the page theme, which `styles.css` reads from `<html data-theme>`. */
export function applyTheme(theme: Theme): void {
  document.documentElement.dataset.theme = theme;
}

/**
 * Header button that switches between light and dark mode and remembers the choice. Until the user picks one,
 * the page follows system theme changes.
 */
export function ThemeToggle() {
  const [theme, setTheme] = useState(initialTheme);
  useEffect(() => applyTheme(theme), [theme]);
  useEffect(() => {
    const media = window.matchMedia?.(DARK_QUERY);
    const follow = () => {
      if (!savedTheme()) setTheme(systemTheme());
    };
    media?.addEventListener("change", follow);
    return () => media?.removeEventListener("change", follow);
  }, []);

  const toggle = () => {
    const next = theme === "dark" ? "light" : "dark";
    setTheme(next);
    localStore.set(THEME_KEY, next);
  };

  const label = theme === "dark" ? "Switch to light mode" : "Switch to dark mode";
  return (
    <button type="button" className="theme" aria-label={label} title={label} onClick={toggle}>
      {theme === "dark" ? "☀" : "☾"}
    </button>
  );
}
