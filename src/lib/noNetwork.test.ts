import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) return sources(p);
    return /\.(ts|tsx)$/.test(n) && !/\.test\.tsx?$/.test(n) ? [p] : [];
  });
}

test.each([/\bfetch\(/, /XMLHttpRequest/, /new WebSocket\(/, /EventSource\(/, /sendBeacon/, /@tauri-apps\/plugin-(http|updater)/])(
  "the frontend never calls the network on its own (%s)",
  (pattern) => {
    const hits = sources(resolve(__dirname, "..")).filter((f) => pattern.test(readFileSync(f, "utf8")));
    expect(hits).toEqual([]);
  },
);

test("styles load no remote fonts or images", () => {
  for (const f of ["styles/app.css", "styles/tokens.css", "../index.html"]) {
    expect(readFileSync(resolve(__dirname, "..", f), "utf8")).not.toMatch(/url\(\s*["']?https?:|<link[^>]+https?:/);
  }
});
