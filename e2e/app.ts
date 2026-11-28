import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { type Browser, chromium, type Page, test } from "@playwright/test";

// package.json is "type": "module", so there is no __dirname. Playwright runs from the repo root.
const EXE = resolve("src-tauri", "target", "debug", "bridge.exe");
const PORT = 9223;

/**
 * Launches the debug build in fake-runner mode and connects to its WebView2 over CDP.
 * Call it at the top level of a spec: it registers that spec's beforeAll/afterAll hooks
 * (hooks in a shared module would only register for the first spec that imports it).
 * Returns a getter, because the page only exists once beforeAll has run. The getter's `home` is
 * the BRIDGE_HOME directory, so a spec can read the files Bridge wrote.
 */
export function launchApp(extraEnv: Record<string, string> = {}): (() => Page) & { home: string } {
  const home = mkdtempSync(join(tmpdir(), "bridge-e2e-"));
  let app: ChildProcess | undefined;
  let browser: Browser | undefined;
  let page: Page | undefined;

  test.beforeAll(async () => {
    // The default theme is System, which follows the machine. Pin dark so screenshots are the same everywhere.
    writeFileSync(join(home, "settings.json"), JSON.stringify({ theme: "dark" }));
    let stderr = "";
    let exited: string | null = null;
    app = spawn(EXE, [], {
      env: {
        ...process.env,
        BRIDGE_FAKE_RUNNER: "1",
        BRIDGE_HOME: home,
        ...extraEnv,
        // Its own WebView2 profile, so another Bridge build running on this machine (with other
        // browser arguments) can't block this one.
        WEBVIEW2_USER_DATA_FOLDER: join(tmpdir(), `${basename(home)}-webview`),
        WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${PORT}`,
      },
      stdio: ["ignore", "ignore", "pipe"],
    });
    app.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < 4096) stderr += chunk.toString("utf8");
    });
    app.once("exit", (code, signal) => {
      exited = `code=${code ?? "null"} signal=${signal ?? "null"}`;
    });
    for (let i = 0; i < 60 && !browser; i++) {
      if (exited) {
        throw new Error(`bridge.exe exited before CDP was ready (${exited})${stderr ? `: ${stderr.trim()}` : ""}`);
      }
      try {
        browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
      } catch {
        await new Promise((r) => setTimeout(r, 500));
      }
    }
    if (!browser) {
      throw new Error(`Could not connect to WebView2 over CDP on port ${PORT}${stderr ? ` (stderr: ${stderr.trim()})` : ""}`);
    }
    const context = browser.contexts()[0];
    if (!context) throw new Error("WebView2 exposed no browser context");
    page = context.pages()[0] ?? (await context.waitForEvent("page"));
    await page.waitForSelector("text=What do you want to do?");
  });

  test.afterAll(async () => {
    await browser?.close();
    app?.kill();
  });

  return Object.assign(
    () => {
      if (!page) throw new Error("launchApp() page requested before beforeAll ran");
      return page;
    },
    { home },
  );
}
