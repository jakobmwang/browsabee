// @ts-check
/**
 * The theme: light, dark, or the system setting (the default). The choice is stored only in this browser and is
 * applied to the page before anything is rendered, so that a dark page never flashes white.
 */

const KEY = "theme";

/** @typedef {"system" | "light" | "dark"} Theme */

/** @returns {Theme} */
export function savedTheme() {
  try {
    const value = localStorage.getItem(KEY);
    return value === "light" || value === "dark" ? value : "system";
  } catch {
    return "system"; // storage may be disabled; the system setting still applies
  }
}

/** @param {Theme} theme */
export function applyTheme(theme) {
  if (theme === "system") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = theme;
}

/** @param {Theme} theme */
export function chooseTheme(theme) {
  applyTheme(theme);
  try {
    if (theme === "system") localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, theme);
  } catch {
    // storage is unavailable, so the theme applies to this page only
  }
}
