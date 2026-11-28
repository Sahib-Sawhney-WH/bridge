import type { Theme } from "./schema";

export type Resolved = "light" | "dark";

const listeners = new Set<(t: Resolved) => void>();
let lastNotified: Resolved | null = null;
let stopFollowing: (() => void) | null = null;

export function resolveTheme(theme: Theme, prefersDark: boolean): Resolved {
  if (theme === "system") return prefersDark ? "dark" : "light";
  return theme;
}

export function onThemeChange(cb: (t: Resolved) => void): () => void {
  listeners.add(cb);
  return () => void listeners.delete(cb);
}

function set(resolved: Resolved) {
  document.documentElement.dataset.theme = resolved;
  if (resolved === lastNotified) return;
  lastNotified = resolved;
  listeners.forEach((cb) => cb(resolved));
}

/** Sets <html data-theme>, follows the OS while theme is "system", and notifies listeners. Returns a cleanup. */
export function applyTheme(theme: Theme): () => void {
  stopFollowing?.();
  stopFollowing = null;
  if (theme !== "system") {
    set(theme);
    return () => {};
  }
  const mql = window.matchMedia("(prefers-color-scheme: dark)");
  const onChange = (e: { matches: boolean }) => set(resolveTheme("system", e.matches));
  mql.addEventListener("change", onChange);
  const stop = () => {
    mql.removeEventListener("change", onChange);
    if (stopFollowing === stop) stopFollowing = null;
  };
  stopFollowing = stop;
  set(resolveTheme("system", mql.matches));
  return stop;
}
