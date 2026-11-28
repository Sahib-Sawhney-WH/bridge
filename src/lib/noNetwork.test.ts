import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

const SRC = resolve(__dirname, "..");

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) return sources(p);
    return /\.(ts|tsx|js|mjs)$/.test(n) && !/\.test\.tsx?$/.test(n) ? [p] : [];
  });
}
const files = sources(SRC);
const read = (f: string) => readFileSync(f, "utf8");

test("the guard actually sees the frontend's sources", () => {
  // A wrong root would make every check below pass on nothing.
  expect(files.length).toBeGreaterThan(20);
  expect(files.some((f) => f.endsWith("App.tsx"))).toBe(true);
});

test.each([
  /\bfetch\(/, /XMLHttpRequest/, /new WebSocket\(/, /EventSource\(/, /sendBeacon/, /@tauri-apps\/plugin-(http|updater)/,
  /new Image\(/, /\bsrc=\{?\s*["'`]https?:/, /url\(\s*["'`]?https?:/,
])("the frontend never calls the network on its own (%s)", (pattern) => {
  const hits = files.filter((f) => pattern.test(read(f)));
  expect(hits).toEqual([]);
});

/** Example addresses shown as input hints. Typing over them is the only way they're used. */
const ALLOWED_URLS = [
  'placeholder="https://updates.example.com/bridge.json"',
  'placeholder="https://contoso.crm.dynamics.com"',
  '"https://my-resource.openai.azure.com"',
  '"http://localhost:11434/v1"',
  '"https://api.openai.com/v1"',
];

test("the only web addresses in the sources are input placeholders", () => {
  const found = files.flatMap((f) =>
    [...read(f).matchAll(/(?:\w+=)?["'`][^"'`\n]*https?:\/\/[^"'`\n]*["'`]?/g)].map((m) => m[0]),
  );
  expect(found.filter((u) => !ALLOWED_URLS.includes(u))).toEqual([]);
});

test("styles and the page load nothing remote", () => {
  for (const f of ["styles/app.css", "styles/tokens.css", "../index.html"]) {
    const text = read(resolve(SRC, f));
    expect(text).not.toMatch(/url\(\s*["']?https?:/);
    expect(text).not.toMatch(/@import\s+(url\()?\s*["']?(https?:)?\/\//);
    expect(text).not.toMatch(/<link[^>]+https?:/);
    expect(text).not.toMatch(/<script[^>]+src=["']?(https?:)?\/\//);
  }
});
