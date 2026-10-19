import { applyTheme, onThemeChange, resolveTheme } from "./theme";

type Listener = (e: { matches: boolean }) => void;
function mockMedia(dark: boolean) {
  const listeners: Listener[] = [];
  const mql = {
    matches: dark,
    addEventListener: (_: string, cb: Listener) => listeners.push(cb),
    removeEventListener: (_: string, cb: Listener) => {
      const i = listeners.indexOf(cb);
      if (i >= 0) listeners.splice(i, 1);
    },
  };
  vi.stubGlobal("matchMedia", vi.fn(() => mql));
  return (next: boolean) => {
    mql.matches = next;
    [...listeners].forEach((cb) => cb({ matches: next }));
  };
}

afterEach(() => vi.unstubAllGlobals());

test("resolveTheme", () => {
  expect(resolveTheme("light", true)).toBe("light");
  expect(resolveTheme("dark", false)).toBe("dark");
  expect(resolveTheme("system", true)).toBe("dark");
  expect(resolveTheme("system", false)).toBe("light");
});

test("applyTheme sets data-theme and notifies", () => {
  mockMedia(true);
  const seen: string[] = [];
  const off = onThemeChange((t) => seen.push(t));
  const cleanup = applyTheme("light");
  expect(document.documentElement.dataset.theme).toBe("light");
  applyTheme("dark")();
  expect(document.documentElement.dataset.theme).toBe("dark");
  expect(seen).toEqual(["light", "dark"]);
  off();
  cleanup();
});

test("system_follows_media_query_changes", () => {
  const flip = mockMedia(false);
  const cleanup = applyTheme("system");
  expect(document.documentElement.dataset.theme).toBe("light");
  flip(true);
  expect(document.documentElement.dataset.theme).toBe("dark");
  cleanup();
  flip(false);
  expect(document.documentElement.dataset.theme).toBe("dark"); // no longer following after cleanup
});

test("in System mode, an OS flip notifies theme listeners", () => {
  const flip = mockMedia(false);
  const cleanup = applyTheme("system");
  const seen: string[] = [];
  const off = onThemeChange((t) => seen.push(t));
  flip(true);
  flip(false);
  expect(seen).toEqual(["dark", "light"]);
  off();
  cleanup();
});
