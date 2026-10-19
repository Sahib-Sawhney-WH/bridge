# Bridge MVP Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship the Bridge MVP: a Tauri 2 desktop app where an admin presses Ctrl+K, finds an `az` or `pac` command, fills a generated form with a live command preview, and runs it in an embedded terminal.

**Architecture:** A Rust core owns the catalog (generated from the installed CLIs and cached per version), a PTY runner, context detection and SQLite history. A React UI talks to it only through `src/lib/ipc.ts`. The form produces an argv array with one pure TS function (`buildCommand`), and the same array drives both the preview and the run, so what you see is what runs.

**Tech Stack:** Tauri 2, Rust (tokio, portable-pty, sqlx/SQLite, serde, thiserror, regex), React 18, TypeScript strict, Vite, Tailwind v4, Radix primitives, TanStack Query, Zustand, xterm.js, fuzzysort, react-resizable-panels, Phosphor icons, Geist fonts, Vitest, Playwright.

**Spec:** `docs/superpowers/specs/2026-10-18-bridge-mvp-design.md` (read it first; this plan argues from it). `CLAUDE.md` holds the product principles and conventions.

## Global Constraints

- Windows 11 is the only MVP platform. Paths below assume it.
- React **18** (not 19). TypeScript `strict: true`. No `any` without a comment explaining why.
- Rust: `cargo clippy -- -D warnings` clean, errors via `thiserror`, **no `unwrap()`/`expect()` outside tests**.
- All IPC goes through `src/lib/ipc.ts`. Components never import `@tauri-apps/api` directly.
- Never build a command string by concatenation for execution. Argv arrays end to end. Never start `az.cmd`/`pac.cmd`; launch `python.exe -IBm azure.cli` and `pac.launcher.exe` directly.
- Never log or store a raw command; everything persisted goes through `redact::redact`.
- `CommandSchema`/`ParamSchema` match `CLAUDE.md` exactly. A change touches the TS type, the Rust struct and `tests/fixtures/catalog/` in the same commit.
- Tests that need real CLIs: Rust `#[ignore]`, TS `test.skip` unless `BRIDGE_LIVE=1`.
- UI copy: plain English, second person, **no em dashes or en dashes** anywhere in UI strings, and the flag name is shown next to every friendly label.
- Theme tokens (dark, Graphite) from spec section 5, including the corrected `--text-muted: #9a9ea6` and `--text-faint: #858a93`. One accent (`#3fb8a3`). Radius 6 px for controls, 10 px for floating layers.
- Fonts: Geist and Geist Mono via `@fontsource-variable/*` (self-hosted). Icons: `@phosphor-icons/react` only, weight `regular`.
- Motion only where the spec names it, all disabled under `prefers-reduced-motion`.
- Commit after every task. Messages end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## File map

```
package.json, vite.config.ts, tsconfig.json, eslint.config.js, index.html, playwright.config.ts
src/
  main.tsx                      React root, QueryClient
  App.tsx                       layout, global shortcuts, exit-event wiring
  styles/tokens.css             CSS variables + Tailwind @theme mapping
  styles/app.css                base styles, xterm overrides
  test/setup.ts                 jest-dom, ResizeObserver polyfill
  lib/schema.ts                 shared TS types (mirror of Rust)
  lib/argv.ts                   buildCommand, displayTokens, formatForDisplay, argvToValues, tokenize
  lib/labels.ts                 friendlyLabel
  lib/validate.ts               validate, firstError
  lib/format.ts                 formatDuration, formatCount
  lib/ipc.ts                    typed invoke/listen wrappers
  lib/store.ts                  Zustand store
  features/palette/search.ts    expandQuery, prepareTargets, search, recentCommands
  features/palette/Palette.tsx
  features/form/FormPane.tsx    empty state or CommandForm
  features/form/CommandForm.tsx
  features/form/Field.tsx
  features/form/Preview.tsx
  features/terminal/terminalBus.ts
  features/terminal/runInTerminal.ts
  features/terminal/TerminalPane.tsx
  features/terminal/StatusStrip.tsx
  features/contexts/ContextBar.tsx
  features/contexts/AzSegment.tsx
  features/contexts/PacSegment.tsx
src-tauri/
  Cargo.toml, tauri.conf.json, build.rs, capabilities/default.json
  scripts/az_dump_commands.py
  resources/catalog/            bundled snapshot (generated)
  src/main.rs, lib.rs, error.rs, paths.rs, ipc.rs
  src/catalog/{mod,schema,risk,adapter,az,pac,overlay,cache,service}.rs
  src/redact.rs
  src/runner/{mod,pty,utf8}.rs
  src/history.rs
  src/contexts/{mod,az,pac}.rs
  src/bin/catalog_build.rs      pnpm catalog:build
  src/bin/fake_cli.rs           e2e stand-in for az/pac
catalog/overlays/{az,pac}.yaml
tests/fixtures/catalog/         keyvault-secret-set.json, az-raw-sample.json, snapshot/, pac/*.txt
tests/fixtures/contexts/        az-account-show.json, az-account-list.json, pac-auth-list.txt, pac-env-who.txt
e2e/app.ts, e2e/smoke.spec.ts, e2e/screens.spec.ts
```

---

### Task 1: Scaffold Tauri + React + Tailwind with the Graphite tokens

**Files:**
- Create: everything produced by `create-tauri-app`, then `package.json`, `vite.config.ts`, `tsconfig.json`, `eslint.config.js`, `index.html`, `src/main.tsx`, `src/App.tsx`, `src/styles/tokens.css`, `src/styles/app.css`, `src/test/setup.ts`, `src/App.test.tsx`, `src/styles/tokens.test.ts`
- Modify: `src-tauri/Cargo.toml`, `src-tauri/tauri.conf.json`, `src-tauri/src/main.rs`, `src-tauri/src/lib.rs`, `.gitignore`

**Interfaces:**
- Produces: CSS tokens and Tailwind classes used by every UI task: `bg-bg bg-sunken bg-raised bg-chrome border-line border-line-strong text-fg text-muted text-faint bg-accent text-accent-fg text-on-accent bg-danger-bg text-danger text-warn rounded-ctl rounded-pop font-sans font-mono`. Rust crate lib name `bridge_lib`.

- [ ] **Step 1: Generate the scaffold in a temp folder and move it into the repo root**

Run from `J:\Microsoft Admin Portal` (PowerShell):
```powershell
pnpm create tauri-app bridge-scaffold --template react-ts --manager pnpm --identifier dev.bridge.desktop --yes
Get-ChildItem bridge-scaffold -Force | Where-Object { $_.Name -notin @('.gitignore','README.md') } | Move-Item -Destination . -Force
Remove-Item bridge-scaffold -Recurse -Force
```
Expected: `package.json`, `src/`, `src-tauri/` now sit in the repo root. If `--yes` isn't accepted by the installed create-tauri-app version, run it interactively with the same answers (name `bridge-scaffold`, TypeScript, pnpm, React, TypeScript).

- [ ] **Step 2: Replace dependencies with the project's stack**

```powershell
pnpm remove @tauri-apps/plugin-opener
pnpm add react@18.3.1 react-dom@18.3.1 @tauri-apps/api@^2 zustand@^5 @tanstack/react-query@^5 @radix-ui/react-dialog @radix-ui/react-popover @radix-ui/react-tooltip @radix-ui/react-collapsible @xterm/xterm @xterm/addon-fit @xterm/addon-web-links fuzzysort@^3 react-resizable-panels@^2 @phosphor-icons/react@^2 @fontsource-variable/geist @fontsource-variable/geist-mono
pnpm add -D @tauri-apps/cli@^2 typescript@^5 vite@^6 @vitejs/plugin-react tailwindcss@^4 @tailwindcss/vite@^4 vitest@^3 jsdom @testing-library/react@^16 @testing-library/user-event@^14 @testing-library/jest-dom@^6 @types/react@^18 @types/react-dom@^18 eslint@^9 @eslint/js typescript-eslint@^8 eslint-plugin-react-hooks@^5 globals @playwright/test
```
Then remove the opener plugin from Rust: delete the `tauri-plugin-opener` line in `src-tauri/Cargo.toml` and `.plugin(tauri_plugin_opener::init())` in `src-tauri/src/lib.rs`, and `"opener:default"` from `src-tauri/capabilities/default.json`.

- [ ] **Step 3: Write `package.json` scripts**

Replace the `"scripts"` block in `package.json` with:
```json
"scripts": {
  "dev": "vite",
  "build": "tsc --noEmit -p tsconfig.json && vite build",
  "tauri": "tauri",
  "test": "vitest run",
  "test:watch": "vitest",
  "typecheck": "tsc --noEmit -p tsconfig.json",
  "lint": "eslint .",
  "e2e": "playwright test",
  "catalog:build": "cargo run --manifest-path src-tauri/Cargo.toml --release --bin catalog-build"
}
```
Also set `"name": "bridge"`.

- [ ] **Step 4: Write `tsconfig.json`** (delete any `tsconfig.node.json`/`tsconfig.app.json` the scaffold created)

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "lib": ["ES2022", "DOM", "DOM.Iterable"],
    "module": "ESNext",
    "moduleResolution": "bundler",
    "jsx": "react-jsx",
    "strict": true,
    "noUncheckedIndexedAccess": true,
    "noUnusedLocals": true,
    "noUnusedParameters": true,
    "noFallthroughCasesInSwitch": true,
    "isolatedModules": true,
    "skipLibCheck": true,
    "resolveJsonModule": true,
    "types": ["vitest/globals", "@testing-library/jest-dom"]
  },
  "include": ["src", "vite.config.ts", "tests/fixtures/**/*.json"]
}
```

- [ ] **Step 5: Write `vite.config.ts`**

```ts
/// <reference types="vitest/config" />
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

// Tauri expects a fixed port and must not have Vite clear its logs.
export default defineConfig({
  plugins: [react(), tailwindcss()],
  clearScreen: false,
  server: { port: 1420, strictPort: true, watch: { ignored: ["**/src-tauri/**"] } },
  test: {
    environment: "jsdom",
    globals: true,
    setupFiles: ["src/test/setup.ts"],
    include: ["src/**/*.test.{ts,tsx}"],
  },
});
```

- [ ] **Step 6: Write `eslint.config.js`**

```js
import js from "@eslint/js";
import tseslint from "typescript-eslint";
import reactHooks from "eslint-plugin-react-hooks";
import globals from "globals";

export default tseslint.config(
  { ignores: ["dist", "src-tauri/target", "node_modules"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["**/*.{ts,tsx}"],
    languageOptions: { globals: globals.browser },
    plugins: { "react-hooks": reactHooks },
    rules: {
      ...reactHooks.configs.recommended.rules,
      "no-restricted-imports": ["error", {
        patterns: [{ group: ["@tauri-apps/api/*"], message: "Use src/lib/ipc.ts instead." }],
      }],
    },
  },
  { files: ["src/lib/ipc.ts"], rules: { "no-restricted-imports": "off" } },
);
```

- [ ] **Step 7: Write the tokens and base styles**

`src/styles/tokens.css`:
```css
/* Graphite (dark). A light theme later only redefines these variables under [data-theme="light"]. */
:root {
  color-scheme: dark;
  --bg: #16171a;
  --bg-sunken: #0f1012;
  --bg-raised: #1d1f23;
  --chrome: #111214;
  --border: #26282d;
  --border-strong: #2c2f35;
  --text: #e7e8ea;
  --text-muted: #9a9ea6;
  --text-faint: #858a93;
  --accent: #3fb8a3;
  --accent-text: #5fd0bb;
  --on-accent: #0b1f1b;
  --danger-bg: #3a1a1c;
  --danger: #f2a7a5;
  --warn: #e0b45c;
  --shadow-pop: 0 18px 48px rgb(5 6 7 / 0.55);
}

@theme inline {
  --color-bg: var(--bg);
  --color-sunken: var(--bg-sunken);
  --color-raised: var(--bg-raised);
  --color-chrome: var(--chrome);
  --color-line: var(--border);
  --color-line-strong: var(--border-strong);
  --color-fg: var(--text);
  --color-muted: var(--text-muted);
  --color-faint: var(--text-faint);
  --color-accent: var(--accent);
  --color-accent-fg: var(--accent-text);
  --color-on-accent: var(--on-accent);
  --color-danger-bg: var(--danger-bg);
  --color-danger: var(--danger);
  --color-warn: var(--warn);
  --font-sans: "Geist Variable", "Segoe UI Variable", system-ui, sans-serif;
  --font-mono: "Geist Mono Variable", "Cascadia Mono", Consolas, monospace;
  --radius-ctl: 6px;
  --radius-pop: 10px;
  --shadow-pop: var(--shadow-pop);
}
```

`src/styles/app.css`:
```css
@import "tailwindcss";
@import "./tokens.css";
@import "@fontsource-variable/geist";
@import "@fontsource-variable/geist-mono";
@import "@xterm/xterm/css/xterm.css";

html, body, #root { height: 100%; }
body {
  margin: 0;
  background: var(--bg);
  color: var(--text);
  font-family: var(--font-sans);
  font-size: 13px;
  -webkit-font-smoothing: antialiased;
}
:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
::selection { background: rgb(63 184 163 / 0.3); }
.xterm .xterm-viewport { background: transparent !important; }
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { animation-duration: 0s !important; transition-duration: 0s !important; }
}
```

- [ ] **Step 8: Write `index.html`, `src/main.tsx`, `src/App.tsx`, `src/test/setup.ts`**

`index.html`:
```html
<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Bridge</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/src/main.tsx"></script>
  </body>
</html>
```

`src/main.tsx`:
```tsx
import React from "react";
import ReactDOM from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { App } from "./App";
import "./styles/app.css";

const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: 1, refetchOnWindowFocus: false } },
});

const root = document.getElementById("root");
if (!root) throw new Error("Missing #root element");
ReactDOM.createRoot(root).render(
  <React.StrictMode>
    <QueryClientProvider client={queryClient}>
      <App />
    </QueryClientProvider>
  </React.StrictMode>,
);
```

`src/App.tsx` (placeholder shell, replaced in Task 11):
```tsx
export function App() {
  return (
    <main className="flex h-dvh items-center justify-center bg-bg font-sans text-fg">
      <h1 className="text-base font-semibold">Bridge</h1>
    </main>
  );
}
```

`src/test/setup.ts`:
```ts
import "@testing-library/jest-dom/vitest";

// jsdom lacks ResizeObserver, which react-resizable-panels needs.
class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
globalThis.ResizeObserver ??= ResizeObserverStub as unknown as typeof ResizeObserver;
```

Delete the scaffold's `src/App.css`, `src/assets/`, `src/vite-env.d.ts` if they conflict (keep `vite-env.d.ts` if present; it is harmless).

- [ ] **Step 9: Write failing tests (smoke and contrast)**

`src/App.test.tsx`:
```tsx
import { render, screen } from "@testing-library/react";
import { App } from "./App";

test("renders the app name", () => {
  render(<App />);
  expect(screen.getByRole("heading", { name: "Bridge" })).toBeInTheDocument();
});
```

`src/styles/tokens.test.ts` (keeps every text/background pair at WCAG AA):
```ts
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const css = readFileSync(resolve(__dirname, "tokens.css"), "utf8");
function token(name: string): string {
  const m = css.match(new RegExp(`--${name}:\\s*(#[0-9a-fA-F]{6})`));
  if (!m?.[1]) throw new Error(`token --${name} not found`);
  return m[1];
}
function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const lin = (c: number) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * lin(r!) + 0.7152 * lin(g!) + 0.0722 * lin(b!);
}
function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

const pairs: [string, string][] = [
  ["text", "bg"], ["text-muted", "bg"], ["text-faint", "bg"],
  ["text-faint", "bg-raised"], ["text-muted", "bg-raised"], ["text", "bg-sunken"],
  ["accent-text", "bg-sunken"], ["on-accent", "accent"], ["danger", "danger-bg"],
  ["warn", "chrome"], ["text-muted", "chrome"],
];

test.each(pairs)("%s on %s meets WCAG AA (4.5:1)", (fg, bg) => {
  expect(contrast(token(fg), token(bg))).toBeGreaterThanOrEqual(4.5);
});
```

- [ ] **Step 10: Run tests**

Run: `pnpm test`
Expected: PASS (smoke plus 11 contrast cases). If any contrast case fails, adjust only that token's value in `tokens.css` and the spec table, never the threshold.

- [ ] **Step 11: Configure Rust crate and window**

In `src-tauri/Cargo.toml` set:
```toml
[package]
name = "bridge"
version = "0.1.0"
edition = "2021"

[lib]
name = "bridge_lib"
crate-type = ["staticlib", "cdylib", "rlib"]

[[bin]]
name = "bridge"
path = "src/main.rs"

[build-dependencies]
tauri-build = { version = "2", features = [] }

[dependencies]
tauri = { version = "2", features = [] }
serde = { version = "1", features = ["derive"] }
serde_json = "1"
serde_yaml = "0.9"
thiserror = "2"
tokio = { version = "1", features = ["rt-multi-thread", "macros", "sync", "time"] }
portable-pty = "0.9"
sqlx = { version = "0.8", default-features = false, features = ["runtime-tokio", "sqlite"] }
regex = "1"
dirs = "6"

[dev-dependencies]
tempfile = "3"
```
`src-tauri/src/main.rs`:
```rust
// Prevents an extra console window on Windows in release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    bridge_lib::run();
}
```
`src-tauri/src/lib.rs`:
```rust
pub fn run() {
    if let Err(err) = tauri::Builder::default().run(tauri::generate_context!()) {
        eprintln!("Bridge failed to start: {err}");
    }
}
```
In `src-tauri/tauri.conf.json` set `"productName": "Bridge"`, and replace the `app.windows` entry with:
```json
{ "title": "Bridge", "width": 1360, "height": 860, "minWidth": 960, "minHeight": 600, "center": true }
```

- [ ] **Step 12: Verify the Rust side builds and the window opens**

Run: `cargo build --manifest-path src-tauri/Cargo.toml` → Expected: `Finished`.
Run: `pnpm tauri dev` → Expected: a window titled "Bridge" with "Bridge" centred on graphite. Close it.

- [ ] **Step 13: Lint, typecheck, commit**

Run: `pnpm lint; pnpm typecheck` → Expected: no errors.
```powershell
git add -A
git commit -m "chore: scaffold Tauri 2 + React 18 + Tailwind v4 with Graphite tokens" -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 2: `CommandSchema` in Rust and TypeScript, risk heuristic, shared fixture

**Files:**
- Create: `src-tauri/src/error.rs`, `src-tauri/src/paths.rs`, `src-tauri/src/catalog/mod.rs`, `src-tauri/src/catalog/schema.rs`, `src-tauri/src/catalog/risk.rs`, `src/lib/schema.ts`, `src/lib/schema.test.ts`, `tests/fixtures/catalog/keyvault-secret-set.json`
- Modify: `src-tauri/src/lib.rs`

**Interfaces:**
- Produces (Rust): `catalog::schema::{CommandSchema, ParamSchema, ParamType, Risk, Status, Cli, Source, GeneratedFrom, Example, IndexEntry}`; `Cli::program(&self) -> &'static str`, `Cli::from_program(&str) -> Option<Cli>`; `catalog::risk::risk_for_verb(&str) -> Risk`; `error::{AppError, AppResult}`; `paths::{bridge_home() -> PathBuf, find_on_path(&[&str]) -> Option<PathBuf>, fixtures_dir() -> PathBuf}`.
- Produces (TS): `src/lib/schema.ts` types `Cli, Risk, CommandStatus, ParamType, CommandSchema, ParamSchema, IndexEntry` (more types are appended by later tasks).

- [ ] **Step 1: Write the shared fixture** `tests/fixtures/catalog/keyvault-secret-set.json`

```json
{
  "id": "az keyvault secret set",
  "cli": "az",
  "path": ["keyvault", "secret", "set"],
  "summary": "Create a secret (if one doesn't exist) or update a secret in a KeyVault.",
  "examples": [
    { "title": "Create or update a secret", "command": "az keyvault secret set --vault-name Contoso --name SecretName --value hVFkk965BuUv" }
  ],
  "risk": "medium",
  "status": "ga",
  "supportsJsonOutput": true,
  "params": [
    { "name": "--name", "aliases": ["-n"], "type": "string", "required": true, "help": "Name of the secret." },
    { "name": "--vault-name", "aliases": [], "type": "string", "required": true, "help": "Name of the Key Vault." },
    { "name": "--value", "aliases": [], "type": "string", "required": false, "help": "Plain text secret value.", "secret": true },
    { "name": "--disabled", "aliases": [], "type": "enum", "required": false, "choices": ["false", "true"], "help": "Create secret in disabled state.", "group": "Attributes" },
    { "name": "--tags", "aliases": [], "type": "list", "required": false, "help": "Space-separated tags: key[=value].", "group": "Attributes" },
    { "name": "--expires", "aliases": [], "type": "string", "required": false, "help": "Expiration UTC datetime.", "group": "Attributes" }
  ],
  "source": { "generatedFrom": "knack", "cliVersion": "2.81.0" }
}
```

- [ ] **Step 2: Write the Rust error and paths modules**

`src-tauri/src/error.rs`:
```rust
use serde::{Serialize, Serializer};

#[derive(Debug, thiserror::Error)]
pub enum AppError {
    #[error("{0} is not installed")]
    CliMissing(String),
    #[error("{0}")]
    Process(String),
    #[error("{0}")]
    Invalid(String),
    #[error("not found: {0}")]
    NotFound(String),
    #[error(transparent)]
    Io(#[from] std::io::Error),
    #[error(transparent)]
    Json(#[from] serde_json::Error),
    #[error(transparent)]
    Yaml(#[from] serde_yaml::Error),
    #[error(transparent)]
    Db(#[from] sqlx::Error),
}

// Tauri commands send errors to the UI as plain strings.
impl Serialize for AppError {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.serialize_str(&self.to_string())
    }
}

pub type AppResult<T> = Result<T, AppError>;

pub fn poisoned<T>(_: T) -> AppError {
    AppError::Process("internal state lock was poisoned".into())
}
```

`src-tauri/src/paths.rs`:
```rust
use std::path::PathBuf;

/// `~/.bridge`, overridable with `BRIDGE_HOME` (tests and e2e use a temp dir).
pub fn bridge_home() -> PathBuf {
    if let Some(dir) = std::env::var_os("BRIDGE_HOME") {
        return PathBuf::from(dir);
    }
    dirs::home_dir().unwrap_or_else(|| PathBuf::from(".")).join(".bridge")
}

/// First file named one of `names` in any PATH directory.
pub fn find_on_path(names: &[&str]) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    std::env::split_paths(&path)
        .flat_map(|dir| names.iter().map(move |n| dir.join(n)))
        .find(|candidate| candidate.is_file())
}

/// Repo-level `tests/fixtures` (dev and tests only).
pub fn fixtures_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..").join("tests").join("fixtures")
}
```

- [ ] **Step 3: Write the failing Rust tests** in `src-tauri/src/catalog/schema.rs` and `risk.rs`

`src-tauri/src/catalog/schema.rs`:
```rust
use serde::{Deserialize, Serialize};

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[serde(rename_all = "lowercase")]
pub enum Cli {
    Az,
    Pac,
}

impl Cli {
    pub const ALL: [Cli; 2] = [Cli::Az, Cli::Pac];

    pub fn program(&self) -> &'static str {
        match self {
            Cli::Az => "az",
            Cli::Pac => "pac",
        }
    }

    pub fn from_program(program: &str) -> Option<Cli> {
        Cli::ALL.into_iter().find(|c| c.program() == program)
    }
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Risk {
    Low,
    Medium,
    High,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Status {
    Ga,
    Preview,
    Experimental,
    Deprecated,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ParamType {
    String,
    Int,
    Bool,
    Enum,
    Json,
    File,
    List,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum GeneratedFrom {
    Knack,
    Help,
    Openapi,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Example {
    pub title: String,
    pub command: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Source {
    pub generated_from: GeneratedFrom,
    pub cli_version: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub overlay: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ParamSchema {
    pub name: String,
    #[serde(default)]
    pub aliases: Vec<String>,
    #[serde(rename = "type")]
    pub kind: ParamType,
    pub required: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub choices: Option<Vec<String>>,
    pub help: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub secret: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolver: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CommandSchema {
    pub id: String,
    pub cli: Cli,
    pub path: Vec<String>,
    pub summary: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default)]
    pub examples: Vec<Example>,
    pub risk: Risk,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<Status>,
    pub supports_json_output: bool,
    pub params: Vec<ParamSchema>,
    pub source: Source,
}

/// What the palette needs to search, without the heavy params.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct IndexEntry {
    pub id: String,
    pub cli: Cli,
    pub summary: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<Status>,
    pub risk: Risk,
}

impl From<&CommandSchema> for IndexEntry {
    fn from(c: &CommandSchema) -> Self {
        IndexEntry { id: c.id.clone(), cli: c.cli, summary: c.summary.clone(), status: c.status, risk: c.risk }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::paths::fixtures_dir;

    #[test]
    fn fixture_round_trips() {
        let path = fixtures_dir().join("catalog").join("keyvault-secret-set.json");
        let text = std::fs::read_to_string(path).unwrap();
        let schema: CommandSchema = serde_json::from_str(&text).unwrap();
        assert_eq!(schema.cli, Cli::Az);
        assert_eq!(schema.params.len(), 6);
        assert_eq!(schema.params[2].secret, Some(true));
        let back: serde_json::Value = serde_json::to_value(&schema).unwrap();
        let original: serde_json::Value = serde_json::from_str(&text).unwrap();
        assert_eq!(back, original);
    }

    #[test]
    fn program_names() {
        assert_eq!(Cli::from_program("pac"), Some(Cli::Pac));
        assert_eq!(Cli::from_program("powershell"), None);
        assert_eq!(Cli::Az.program(), "az");
    }
}
```

`src-tauri/src/catalog/risk.rs`:
```rust
use super::schema::Risk;

const HIGH: [&str; 7] = ["delete", "purge", "remove", "reset", "restore", "revoke", "disable"];
const MEDIUM: [&str; 5] = ["create", "update", "set", "assign", "add"];

/// Base risk from the command's last path segment. pac verbs are hyphenated
/// ("delete-billing-policy"), so the first word decides.
pub fn risk_for_verb(verb: &str) -> Risk {
    let lower = verb.to_ascii_lowercase();
    let first = lower.split('-').next().unwrap_or(&lower);
    if HIGH.contains(&first) {
        Risk::High
    } else if MEDIUM.contains(&first) {
        Risk::Medium
    } else {
        Risk::Low
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_verbs() {
        assert_eq!(risk_for_verb("delete"), Risk::High);
        assert_eq!(risk_for_verb("delete-billing-policy"), Risk::High);
        assert_eq!(risk_for_verb("purge"), Risk::High);
        assert_eq!(risk_for_verb("set"), Risk::Medium);
        assert_eq!(risk_for_verb("create-service-principal"), Risk::Medium);
        assert_eq!(risk_for_verb("list"), Risk::Low);
        assert_eq!(risk_for_verb("show"), Risk::Low);
        assert_eq!(risk_for_verb("who"), Risk::Low);
    }
}
```

`src-tauri/src/catalog/mod.rs`:
```rust
pub mod risk;
pub mod schema;
```
`src-tauri/src/lib.rs` add at top:
```rust
pub mod catalog;
pub mod error;
pub mod paths;
```

- [ ] **Step 4: Run Rust tests**

Run: `cargo test --manifest-path src-tauri/Cargo.toml catalog`
Expected: PASS (`fixture_round_trips`, `program_names`, `classifies_verbs`). If the round-trip fails on field order or on `default`/`null`, fix the serde attributes, never the fixture's shape (it's the `CLAUDE.md` contract).

- [ ] **Step 5: Write the TS types** `src/lib/schema.ts`

```ts
// Mirror of src-tauri/src/catalog/schema.rs. Change both, plus tests/fixtures/catalog, together.
export type Cli = "az" | "pac";
export type Risk = "low" | "medium" | "high";
export type CommandStatus = "ga" | "preview" | "experimental" | "deprecated";
export type ParamType = "string" | "int" | "bool" | "enum" | "json" | "file" | "list";

export type CommandSchema = {
  id: string;
  cli: Cli;
  path: string[];
  summary: string;
  description?: string;
  examples: { title: string; command: string }[];
  risk: Risk;
  status?: CommandStatus;
  supportsJsonOutput: boolean;
  params: ParamSchema[];
  source: { generatedFrom: "knack" | "help" | "openapi"; cliVersion: string; overlay?: string };
};

export type ParamSchema = {
  name: string;
  aliases: string[];
  type: ParamType;
  required: boolean;
  default?: unknown;
  choices?: string[];
  help: string;
  secret?: boolean;
  resolver?: string;
  group?: string;
};

export type IndexEntry = { id: string; cli: Cli; summary: string; status?: CommandStatus; risk: Risk };
```

`src/lib/schema.test.ts`:
```ts
import fixture from "../../tests/fixtures/catalog/keyvault-secret-set.json";
import type { CommandSchema } from "./schema";

test("fixture satisfies CommandSchema", () => {
  const schema: CommandSchema = fixture as CommandSchema;
  expect(schema.params.find((p) => p.name === "--value")?.secret).toBe(true);
});
```

- [ ] **Step 6: Run TS tests and typecheck**

Run: `pnpm test; pnpm typecheck` → Expected: PASS, no type errors.

- [ ] **Step 7: Commit**

```powershell
git add -A
git commit -m "feat(catalog): CommandSchema contract in Rust and TS, risk heuristic" -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 3: `argv.ts`, labels and validation (the "what you see is what runs" contract)

**Files:**
- Create: `src/lib/argv.ts`, `src/lib/argv.test.ts`, `src/lib/labels.ts`, `src/lib/labels.test.ts`, `src/lib/validate.ts`, `src/lib/validate.test.ts`, `src/lib/format.ts`, `src/lib/format.test.ts`

**Interfaces:**
- Consumes: `CommandSchema`, `ParamSchema` from `src/lib/schema.ts`.
- Produces:
  - `type FormValue = string | boolean; type FormValues = Record<string, FormValue>`
  - `type ArgKind = "program" | "path" | "flag" | "value" | "secret"`
  - `type BuiltCommand = { argv: string[]; kinds: ArgKind[] }`
  - `buildCommand(schema, values): BuiltCommand`
  - `displayTokens(built): { text: string; kind: ArgKind }[]`
  - `formatForDisplay(built, secretText?: string): string`
  - `quotePowerShell(s: string): string`, `SECRET_MASK = "••••"`
  - `tokenize(command: string): string[]`
  - `argvToValues(schema, argv): FormValues`
  - `exampleToValues(schema, command: string): FormValues | null`
  - `friendlyLabel(flag: string): string`
  - `type FieldErrors = Record<string, string>`, `validate(schema, values): FieldErrors`, `firstError(schema, errors): string | null`
  - `formatDuration(ms: number): string`, `formatCount(n: number): string`

- [ ] **Step 1: Write the failing tests** `src/lib/argv.test.ts`

```ts
import fixture from "../../tests/fixtures/catalog/keyvault-secret-set.json";
import type { CommandSchema } from "./schema";
import {
  argvToValues, buildCommand, displayTokens, exampleToValues, formatForDisplay,
  quotePowerShell, SECRET_MASK, tokenize,
} from "./argv";

const schema = fixture as CommandSchema;
const boolSchema: CommandSchema = {
  ...schema,
  params: [{ name: "--async", aliases: [], type: "bool", required: false, help: "" }],
};

describe("buildCommand", () => {
  test("starts with program and path, skips empty values", () => {
    const b = buildCommand(schema, { "--name": "sql-conn", "--vault-name": "", "--expires": "  " });
    expect(b.argv).toEqual(["az", "keyvault", "secret", "set", "--name", "sql-conn"]);
    expect(b.kinds).toEqual(["program", "path", "path", "path", "flag", "value"]);
  });

  test("keeps param order from the schema, not from input order", () => {
    const b = buildCommand(schema, { "--vault-name": "kv1", "--name": "s1" });
    expect(b.argv.slice(4)).toEqual(["--name", "s1", "--vault-name", "kv1"]);
  });

  test("marks secret values", () => {
    const b = buildCommand(schema, { "--name": "s", "--value": "p@ss word" });
    expect(b.argv.at(-1)).toBe("p@ss word");
    expect(b.kinds.at(-1)).toBe("secret");
  });

  test("bool true emits only the flag, false emits nothing", () => {
    expect(buildCommand(boolSchema, { "--async": true }).argv).toEqual(["az", "keyvault", "secret", "set", "--async"]);
    expect(buildCommand(boolSchema, { "--async": false }).argv).toHaveLength(4);
  });

  test("list values split on whitespace into separate argv items", () => {
    const b = buildCommand(schema, { "--tags": "env=prod  team=ops" });
    expect(b.argv.slice(4)).toEqual(["--tags", "env=prod", "team=ops"]);
    expect(b.kinds.slice(4)).toEqual(["flag", "value", "value"]);
  });

  test("never trims or splits a secret or string value", () => {
    const b = buildCommand(schema, { "--name": " a b " });
    expect(b.argv.at(-1)).toBe(" a b ");
  });
});

describe("display", () => {
  test("masks secrets and quotes unsafe values for PowerShell", () => {
    const b = buildCommand(schema, { "--name": "my secret", "--value": "x" });
    expect(formatForDisplay(b)).toBe(`az keyvault secret set --name 'my secret' --value ${SECRET_MASK}`);
    expect(formatForDisplay(b, "'<secret>'")).toContain("--value '<secret>'");
    expect(displayTokens(b).map((t) => t.kind)).toEqual(["program", "path", "path", "path", "flag", "value", "flag", "secret"]);
  });

  test("quotePowerShell", () => {
    expect(quotePowerShell("kv-prod.01")).toBe("kv-prod.01");
    expect(quotePowerShell("it's")).toBe("'it''s'");
    expect(quotePowerShell("a,b")).toBe("'a,b'");
    expect(quotePowerShell("$env:X")).toBe("'$env:X'");
    expect(quotePowerShell("@splat")).toBe("'@splat'");
    expect(quotePowerShell("")).toBe("''");
  });
});

describe("parsing back", () => {
  test("tokenize handles quotes", () => {
    expect(tokenize(`az x --a "hello world" --b 'it' --c plain`)).toEqual(["az", "x", "--a", "hello world", "--b", "it", "--c", "plain"]);
  });

  test("argvToValues inverts buildCommand, resolving aliases", () => {
    const values = { "--name": "s1", "--vault-name": "kv1", "--tags": "a=1 b=2" };
    const b = buildCommand(schema, values);
    expect(argvToValues(schema, b.argv)).toEqual(values);
    expect(argvToValues(schema, ["az", "keyvault", "secret", "set", "-n", "s2"])).toEqual({ "--name": "s2" });
  });

  test("argvToValues drops redacted secrets", () => {
    expect(argvToValues(schema, ["az", "keyvault", "secret", "set", "--value", "***"])).toEqual({});
  });

  test("exampleToValues fills from an example and rejects other commands", () => {
    expect(exampleToValues(schema, schema.examples[0]!.command)).toEqual({
      "--vault-name": "Contoso", "--name": "SecretName", "--value": "hVFkk965BuUv",
    });
    expect(exampleToValues(schema, "az group list")).toBeNull();
  });
});
```

- [ ] **Step 2: Run to verify failure**

Run: `pnpm vitest run src/lib/argv.test.ts` → Expected: FAIL ("Failed to resolve import ./argv").

- [ ] **Step 3: Implement** `src/lib/argv.ts`

```ts
import type { CommandSchema, ParamSchema } from "./schema";

export type FormValue = string | boolean;
export type FormValues = Record<string, FormValue>;
export type ArgKind = "program" | "path" | "flag" | "value" | "secret";
export type BuiltCommand = { argv: string[]; kinds: ArgKind[] };

export const SECRET_MASK = "••••";
const REDACTED = new Set(["***", SECRET_MASK]);
// Characters PowerShell treats as plain inside a bare argument.
const SAFE = /^[A-Za-z0-9_\-./:=+%\\]+$/;

export function buildCommand(schema: CommandSchema, values: FormValues): BuiltCommand {
  const argv: string[] = [schema.cli, ...schema.path];
  const kinds: ArgKind[] = ["program", ...schema.path.map((): ArgKind => "path")];
  const push = (text: string, kind: ArgKind) => {
    argv.push(text);
    kinds.push(kind);
  };
  for (const p of schema.params) {
    const v = values[p.name];
    if (v === undefined || v === false) continue;
    if (p.type === "bool") {
      if (v === true) push(p.name, "flag");
      continue;
    }
    const raw = String(v);
    if (raw.trim() === "") continue;
    push(p.name, "flag");
    if (p.type === "list") {
      for (const item of raw.trim().split(/\s+/)) push(item, "value");
    } else {
      push(raw, p.secret ? "secret" : "value");
    }
  }
  return { argv, kinds };
}

export function quotePowerShell(s: string): string {
  return s !== "" && SAFE.test(s) ? s : `'${s.replace(/'/g, "''")}'`;
}

export function displayTokens(built: BuiltCommand): { text: string; kind: ArgKind }[] {
  return built.argv.map((arg, i) => {
    const kind = built.kinds[i] ?? "value";
    if (kind === "secret") return { text: SECRET_MASK, kind };
    return { text: kind === "value" ? quotePowerShell(arg) : arg, kind };
  });
}

export function formatForDisplay(built: BuiltCommand, secretText: string = SECRET_MASK): string {
  return displayTokens(built)
    .map((t) => (t.kind === "secret" ? secretText : t.text))
    .join(" ");
}

export function tokenize(command: string): string[] {
  const out: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let inToken = false;
  for (const ch of command) {
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
    } else if (/\s/.test(ch)) {
      if (inToken) out.push(current);
      current = "";
      inToken = false;
    } else {
      current += ch;
      inToken = true;
    }
  }
  if (inToken) out.push(current);
  return out;
}

function paramFor(schema: CommandSchema, token: string): ParamSchema | undefined {
  return schema.params.find((p) => p.name === token || p.aliases.includes(token));
}

export function argvToValues(schema: CommandSchema, argv: string[]): FormValues {
  const values: FormValues = {};
  const rest = argv.slice(1 + schema.path.length);
  for (let i = 0; i < rest.length; i++) {
    const p = paramFor(schema, rest[i]!);
    if (!p) continue;
    if (p.type === "bool") {
      values[p.name] = true;
      continue;
    }
    const items: string[] = [];
    while (i + 1 < rest.length && !paramFor(schema, rest[i + 1]!)) {
      items.push(rest[++i]!);
      if (p.type !== "list") break;
    }
    const value = items.join(" ");
    if (value !== "" && !REDACTED.has(value)) values[p.name] = value;
  }
  return values;
}

export function exampleToValues(schema: CommandSchema, command: string): FormValues | null {
  const tokens = tokenize(command);
  const prefix = [schema.cli, ...schema.path];
  if (!prefix.every((part, i) => tokens[i] === part)) return null;
  return argvToValues(schema, tokens);
}
```

- [ ] **Step 4: Run argv tests**

Run: `pnpm vitest run src/lib/argv.test.ts` → Expected: PASS.

- [ ] **Step 5: Write failing tests for labels, validation and format**

`src/lib/labels.test.ts`:
```ts
import { friendlyLabel } from "./labels";

test.each([
  ["--vault-name", "Vault name"],
  ["--resource-group", "Resource group"],
  ["--applicationId", "Application ID"],
  ["--clientSecret", "Client secret"],
  ["--url", "URL"],
  ["--deviceCode", "Device code"],
  ["--sku", "SKU"],
])("%s → %s", (flag, label) => {
  expect(friendlyLabel(flag)).toBe(label);
});
```

`src/lib/validate.test.ts`:
```ts
import fixture from "../../tests/fixtures/catalog/keyvault-secret-set.json";
import type { CommandSchema } from "./schema";
import { firstError, validate } from "./validate";

const schema = fixture as CommandSchema;
const typed: CommandSchema = {
  ...schema,
  params: [
    { name: "--count", aliases: [], type: "int", required: false, help: "" },
    { name: "--body", aliases: [], type: "json", required: false, help: "" },
    { name: "--sku", aliases: [], type: "enum", required: false, choices: ["Basic", "Standard"], help: "" },
  ],
};

test("required fields", () => {
  const errors = validate(schema, { "--name": "x" });
  expect(errors).toEqual({ "--vault-name": "Enter a value for Vault name." });
  expect(firstError(schema, errors)).toBe("Vault name: Enter a value for Vault name.");
  expect(validate(schema, { "--name": "x", "--vault-name": "kv" })).toEqual({});
});

test("typed fields", () => {
  expect(validate(typed, { "--count": "3", "--body": "{\"a\":1}", "--sku": "Basic" })).toEqual({});
  expect(validate(typed, { "--count": "3.5" })["--count"]).toBe("Enter a whole number.");
  expect(validate(typed, { "--body": "{a" })["--body"]).toBe("Enter valid JSON.");
  expect(validate(typed, { "--sku": "Gold" })["--sku"]).toBe("Pick one of: Basic, Standard.");
  expect(firstError(typed, {})).toBeNull();
});
```

`src/lib/format.test.ts`:
```ts
import { formatCount, formatDuration } from "./format";

test("formatDuration", () => {
  expect(formatDuration(340)).toBe("340 ms");
  expect(formatDuration(1830)).toBe("1.8 s");
  expect(formatDuration(125_000)).toBe("2 min 5 s");
});

test("formatCount", () => {
  expect(formatCount(6003)).toBe("6,003");
});
```

- [ ] **Step 6: Run to verify failure**

Run: `pnpm vitest run src/lib` → Expected: FAIL (missing modules).

- [ ] **Step 7: Implement labels, validation and format**

`src/lib/labels.ts`:
```ts
const ACRONYMS: Record<string, string> = {
  id: "ID", url: "URL", uri: "URI", ip: "IP", dns: "DNS", sku: "SKU", vm: "VM", vnet: "VNet",
  api: "API", json: "JSON", dlp: "DLP", ssl: "SSL", tls: "TLS", http: "HTTP", https: "HTTPS",
  cpu: "CPU", gpu: "GPU", rbac: "RBAC", aks: "AKS", acr: "ACR", sql: "SQL", oauth: "OAuth",
};

/** "--vault-name" → "Vault name", "--applicationId" → "Application ID". */
export function friendlyLabel(flag: string): string {
  const words = flag
    .replace(/^-+/, "")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((w) => w.toLowerCase());
  return words
    .map((w, i) => ACRONYMS[w] ?? (i === 0 ? w.charAt(0).toUpperCase() + w.slice(1) : w))
    .join(" ");
}
```

`src/lib/validate.ts`:
```ts
import type { FormValues } from "./argv";
import { friendlyLabel } from "./labels";
import type { CommandSchema } from "./schema";

export type FieldErrors = Record<string, string>;

export function validate(schema: CommandSchema, values: FormValues): FieldErrors {
  const errors: FieldErrors = {};
  for (const p of schema.params) {
    if (p.type === "bool") continue;
    const raw = values[p.name];
    const text = typeof raw === "string" ? raw.trim() : "";
    if (text === "") {
      if (p.required) errors[p.name] = `Enter a value for ${friendlyLabel(p.name)}.`;
      continue;
    }
    if (p.type === "int" && !/^-?\d+$/.test(text)) errors[p.name] = "Enter a whole number.";
    if (p.type === "json") {
      try {
        JSON.parse(text);
      } catch {
        errors[p.name] = "Enter valid JSON.";
      }
    }
    if (p.type === "enum" && p.choices?.length && !p.choices.includes(text)) {
      errors[p.name] = `Pick one of: ${p.choices.join(", ")}.`;
    }
  }
  return errors;
}

export function firstError(schema: CommandSchema, errors: FieldErrors): string | null {
  const p = schema.params.find((param) => errors[param.name]);
  return p ? `${friendlyLabel(p.name)}: ${errors[p.name]}` : null;
}
```

`src/lib/format.ts`:
```ts
export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1000);
  return `${minutes} min ${seconds} s`;
}

export function formatCount(n: number): string {
  return new Intl.NumberFormat("en-US").format(n);
}
```

- [ ] **Step 8: Run all TS tests, typecheck, commit**

Run: `pnpm test; pnpm typecheck` → Expected: PASS.
```powershell
git add -A
git commit -m "feat(form): argv builder, display quoting, labels, validation" -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 4: Redaction (Rust)

**Files:**
- Create: `src-tauri/src/redact.rs`
- Modify: `src-tauri/src/lib.rs` (add `pub mod redact;`)

**Interfaces:**
- Consumes: `CommandSchema`, `ParamSchema`.
- Produces: `redact::REDACTED: &str = "***"`, `redact::is_secret_flag(flag: &str, path: &[String]) -> bool`, `redact::redact(argv: &[String], schema: Option<&CommandSchema>) -> Vec<String>`.

- [ ] **Step 1: Write the module with failing tests**

`src-tauri/src/redact.rs`:
```rust
//! The only way a command reaches history or logs. Secret values become "***".
use crate::catalog::schema::CommandSchema;

pub const REDACTED: &str = "***";
const SECRET_FLAGS: [&str; 8] = [
    "--password", "--client-secret", "--clientsecret", "--secret", "--certificatepassword",
    "--certificate-password", "--token", "--sas-token",
];

/// Flag-name heuristic, used when the schema doesn't say (or isn't known).
pub fn is_secret_flag(flag: &str, path: &[String]) -> bool {
    let f = flag.to_ascii_lowercase();
    if SECRET_FLAGS.contains(&f.as_str()) || f.ends_with("-key") || f.ends_with("-password") {
        return true;
    }
    // `az keyvault secret set --value` carries the secret itself.
    f == "--value" && path.iter().any(|p| p == "secret")
}

pub fn redact(argv: &[String], schema: Option<&CommandSchema>) -> Vec<String> {
    let path: Vec<String> = argv.iter().skip(1).take_while(|a| !a.starts_with('-')).cloned().collect();
    let secret = |flag: &str| -> bool {
        let from_schema = schema.and_then(|s| {
            s.params
                .iter()
                .find(|p| p.name == flag || p.aliases.iter().any(|a| a == flag))
                .map(|p| p.secret.unwrap_or(false))
        });
        from_schema.unwrap_or(false) || is_secret_flag(flag, &path)
    };
    let mut out = Vec::with_capacity(argv.len());
    let mut mask_next = false;
    for arg in argv {
        if mask_next && !arg.starts_with("--") {
            out.push(REDACTED.to_string());
            mask_next = false;
            continue;
        }
        mask_next = false;
        if let Some((flag, _)) = arg.split_once('=').filter(|(f, _)| f.starts_with('-')) {
            if secret(flag) {
                out.push(format!("{flag}={REDACTED}"));
                continue;
            }
        }
        if arg.starts_with('-') && secret(arg) {
            mask_next = true;
        }
        out.push(arg.clone());
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::paths::fixtures_dir;

    fn v(items: &[&str]) -> Vec<String> {
        items.iter().map(|s| s.to_string()).collect()
    }

    fn fixture() -> CommandSchema {
        let path = fixtures_dir().join("catalog").join("keyvault-secret-set.json");
        serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
    }

    #[test]
    fn masks_schema_secret() {
        let argv = v(&["az", "keyvault", "secret", "set", "--name", "s", "--value", "hunter2"]);
        let out = redact(&argv, Some(&fixture()));
        assert_eq!(out, v(&["az", "keyvault", "secret", "set", "--name", "s", "--value", "***"]));
    }

    #[test]
    fn masks_by_flag_name_without_schema() {
        let argv = v(&["pac", "auth", "create", "--clientSecret", "abc", "--tenant", "t1"]);
        assert_eq!(redact(&argv, None), v(&["pac", "auth", "create", "--clientSecret", "***", "--tenant", "t1"]));
        let argv = v(&["az", "storage", "account", "keys", "renew", "--account-key", "k"]);
        assert_eq!(redact(&argv, None).last().unwrap(), "***");
    }

    #[test]
    fn masks_equals_form_and_leaves_others() {
        let argv = v(&["az", "login", "--password=pw", "--tenant", "t"]);
        assert_eq!(redact(&argv, None), v(&["az", "login", "--password=***", "--tenant", "t"]));
    }

    #[test]
    fn value_outside_secret_commands_is_kept() {
        let argv = v(&["az", "appconfig", "kv", "set", "--value", "hello"]);
        assert_eq!(redact(&argv, None).last().unwrap(), "hello");
    }
}
```
Add `pub mod redact;` to `src-tauri/src/lib.rs`.

- [ ] **Step 2: Run tests**

Run: `cargo test --manifest-path src-tauri/Cargo.toml redact` → Expected: PASS (4 tests).

- [ ] **Step 3: Commit**

```powershell
git add -A
git commit -m "feat(redact): mask secret argv values for history and logs" -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 5: Adapter interface and the `az` adapter (dump script + mapping)

**Files:**
- Create: `src-tauri/src/catalog/adapter.rs`, `src-tauri/src/catalog/az.rs`, `src-tauri/scripts/az_dump_commands.py`, `tests/fixtures/catalog/az-raw-sample.json`
- Modify: `src-tauri/src/catalog/mod.rs`

**Interfaces:**
- Consumes: schema types, `risk_for_verb`, `redact::is_secret_flag`, `paths::find_on_path`.
- Produces:
  - `adapter::Launcher { program: PathBuf, prefix_args: Vec<String>, env: Vec<(String, String)> }`
  - `adapter::DumpResult { commands: Vec<CommandSchema>, skipped: Vec<String> }`
  - `trait adapter::CliAdapter: Send + Sync { fn cli(&self) -> Cli; fn locate(&self) -> Option<Launcher>; fn version(&self, l: &Launcher) -> AppResult<String>; fn dump(&self, l: &Launcher, version: &str) -> AppResult<DumpResult>; }`
  - `adapter::run_capture(program: &Path, args: &[String], env: &[(String, String)]) -> AppResult<(i32, String, String)>` (exit code, stdout, stderr; no console window)
  - `az::AzAdapter::new(script: PathBuf) -> AzAdapter`, `az::map_dump(raw: RawDump, version: &str) -> DumpResult`, `az::RawDump`

- [ ] **Step 1: Write the dump script** `src-tauri/scripts/az_dump_commands.py`

```python
"""Dump az's full command table (core + installed extensions) as JSON on stdout.

Run with az's own interpreter in isolated mode:
    "<CLI2>\\python.exe" -I az_dump_commands.py
Output: {"commands": [...], "skipped": ["<command>: <error>", ...]}
"""
import argparse
import contextlib
import io
import json
import sys
import warnings

warnings.filterwarnings("ignore")


def text(value):
    if value is None:
        return None
    value = str(value).strip()
    return value or None


def option_strings(settings):
    out = []
    for opt in settings.get("options_list") or []:
        # Deprecated options are wrapper objects that keep the real flag in .target
        out.append(str(getattr(opt, "target", opt)))
    return [o for o in out if o.startswith("-")]


def dump_arg(dest, arg, help_params):
    settings = arg.type.settings
    if settings.get("help") == argparse.SUPPRESS:
        return None
    options = option_strings(settings)
    if not options:
        return None
    hp = help_params.get(max(options, key=len))
    choices = settings.get("choices")
    action = settings.get("action")
    default = settings.get("default")
    if not isinstance(default, (str, int, float, bool, type(None))):
        default = None
    return {
        "dest": dest,
        "options": options,
        "required": bool(settings.get("required") or getattr(hp, "required", False)),
        "choices": [str(c) for c in choices] if choices else None,
        "default": default,
        "help": text(getattr(hp, "short_summary", None)) or text(settings.get("help")) or "",
        "nargs": text(settings.get("nargs")),
        "action": text(action if isinstance(action, str) else getattr(action, "__name__", None)),
        "type_name": getattr(settings.get("type"), "__name__", None),
        "group": text(getattr(hp, "group_name", None)) or text(settings.get("arg_group")),
    }


def dump_command(name, cmd, help_file):
    help_params = {}
    for p in getattr(help_file, "parameters", None) or []:
        for token in str(getattr(p, "name", "")).split():
            help_params[token] = p
    args = [a for a in (dump_arg(d, arg, help_params) for d, arg in cmd.arguments.items()) if a]
    examples = []
    for ex in getattr(help_file, "examples", None) or []:
        title = text(getattr(ex, "short_summary", None) or getattr(ex, "name", None))
        command = text(getattr(ex, "command", None) or getattr(ex, "text", None))
        if title and command:
            examples.append({"title": title, "command": command})
    return {
        "name": name,
        "summary": text(getattr(help_file, "short_summary", None)),
        "description": text(getattr(help_file, "long_summary", None)),
        "examples": examples,
        "preview": bool(getattr(cmd, "preview_info", None)),
        "experimental": bool(getattr(cmd, "experimental_info", None)),
        "deprecated": bool(getattr(cmd, "deprecate_info", None)),
        "args": args,
    }


def main():
    from azure.cli.core import get_default_cli
    from azure.cli.core.file_util import create_invoker_and_load_cmds_and_args, get_all_help

    cli = get_default_cli()
    skipped = []
    with contextlib.redirect_stdout(io.StringIO()):
        create_invoker_and_load_cmds_and_args(cli)
        try:
            help_files = get_all_help(cli)
        except Exception as ex:  # summaries are nice to have; the table is what matters
            skipped.append(f"(help): {ex}")
            help_files = []
    table = cli.invocation.commands_loader.command_table
    helps = {getattr(h, "command", None): h for h in help_files}
    commands = []
    for name in sorted(table):
        try:
            commands.append(dump_command(name, table[name], helps.get(name)))
        except Exception as ex:  # one broken command must not sink the dump
            skipped.append(f"{name}: {ex}")
    sys.stdout.reconfigure(encoding="utf-8")
    json.dump({"commands": commands, "skipped": skipped}, sys.stdout)


if __name__ == "__main__":
    main()
```

- [ ] **Step 2: Smoke-run the script and check its output shape**

```powershell
$py = "C:\Program Files (x86)\Microsoft SDKs\Azure\CLI2\python.exe"
& $py -I src-tauri\scripts\az_dump_commands.py 2>$null > $env:TEMP\az-dump.json
$d = Get-Content $env:TEMP\az-dump.json -Raw | ConvertFrom-Json
"commands: $($d.commands.Count) skipped: $($d.skipped.Count)"
$d.commands | Where-Object name -eq 'keyvault secret set' | ConvertTo-Json -Depth 5
```
Expected: about 6,000 commands, and the `keyvault secret set` entry has a non-empty `summary`, at least one example and `--vault-name` among `args[].options`. If `summary` is null for every command, check the help-file attribute names: run `& $py -I -c "from azure.cli.core import get_default_cli; from azure.cli.core.file_util import create_invoker_and_load_cmds_and_args, get_all_help; c=get_default_cli(); create_invoker_and_load_cmds_and_args(c); h=[x for x in get_all_help(c) if x.command=='keyvault secret set'][0]; print(vars(h).keys()); print(vars(h.parameters[0]).keys()); print(vars(h.examples[0]).keys())"` and adjust the `getattr` names in the script to match. Note the elapsed time, because it goes into the status message.

- [ ] **Step 3: Write the raw fixture** `tests/fixtures/catalog/az-raw-sample.json`

```json
{
  "commands": [
    {
      "name": "keyvault secret set",
      "summary": "Create a secret (if one doesn't exist) or update a secret in a KeyVault.",
      "description": null,
      "examples": [{ "title": "Create or update a secret", "command": "az keyvault secret set --vault-name Contoso --name SecretName --value hVFkk965BuUv" }],
      "preview": false, "experimental": false, "deprecated": false,
      "args": [
        { "dest": "name", "options": ["--name", "-n"], "required": true, "choices": null, "default": null, "help": "Name of the secret.", "nargs": null, "action": null, "type_name": null, "group": null },
        { "dest": "vault_base_url", "options": ["--vault-name"], "required": true, "choices": null, "default": null, "help": "Name of the Key Vault.", "nargs": null, "action": null, "type_name": null, "group": null },
        { "dest": "value", "options": ["--value"], "required": false, "choices": null, "default": null, "help": "Plain text secret value.", "nargs": null, "action": null, "type_name": null, "group": null },
        { "dest": "disabled", "options": ["--disabled"], "required": false, "choices": ["false", "true"], "default": null, "help": "Create secret in disabled state.", "nargs": null, "action": null, "type_name": null, "group": "Attributes" },
        { "dest": "tags", "options": ["--tags"], "required": false, "choices": null, "default": null, "help": "Space-separated tags: key[=value].", "nargs": "*", "action": null, "type_name": null, "group": "Attributes" },
        { "dest": "file_path", "options": ["--file", "-f"], "required": false, "choices": null, "default": null, "help": "Source file for secret.", "nargs": null, "action": null, "type_name": null, "group": null }
      ]
    },
    {
      "name": "group delete",
      "summary": "Delete a resource group.",
      "description": null, "examples": [],
      "preview": false, "experimental": false, "deprecated": false,
      "args": [
        { "dest": "resource_group_name", "options": ["--name", "-n", "--resource-group", "-g"], "required": true, "choices": null, "default": null, "help": "Name of resource group.", "nargs": null, "action": null, "type_name": null, "group": null },
        { "dest": "yes", "options": ["--yes", "-y"], "required": false, "choices": null, "default": false, "help": "Do not prompt for confirmation.", "nargs": null, "action": "store_true", "type_name": null, "group": null },
        { "dest": "force_deletion_types", "options": ["--force-deletion-types", "-f"], "required": false, "choices": ["Microsoft.Compute/virtualMachines"], "default": null, "help": "The resource types you want to force delete.", "nargs": null, "action": null, "type_name": null, "group": null }
      ]
    },
    {
      "name": "vm list",
      "summary": "List details of Virtual Machines.",
      "description": "For more information on querying information about Virtual Machines, see https://learn.microsoft.com.",
      "examples": [], "preview": true, "experimental": false, "deprecated": false,
      "args": [
        { "dest": "top", "options": ["--top"], "required": false, "choices": null, "default": null, "help": "Maximum number of results.", "nargs": null, "action": null, "type_name": "int", "group": null }
      ]
    }
  ],
  "skipped": ["storage account create: 'NoneType' object has no attribute 'data'"]
}
```

- [ ] **Step 4: Write `adapter.rs`**

```rust
use std::path::{Path, PathBuf};
use std::process::Command;

use super::schema::{Cli, CommandSchema};
use crate::error::{AppError, AppResult};

/// How to start a CLI without going through a .cmd shim (and so without cmd.exe quoting).
#[derive(Clone, Debug, PartialEq)]
pub struct Launcher {
    pub program: PathBuf,
    pub prefix_args: Vec<String>,
    pub env: Vec<(String, String)>,
}

#[derive(Debug, Default)]
pub struct DumpResult {
    pub commands: Vec<CommandSchema>,
    pub skipped: Vec<String>,
}

pub trait CliAdapter: Send + Sync {
    fn cli(&self) -> Cli;
    fn locate(&self) -> Option<Launcher>;
    fn version(&self, launcher: &Launcher) -> AppResult<String>;
    fn dump(&self, launcher: &Launcher, version: &str) -> AppResult<DumpResult>;
}

/// Run a process to completion, hidden, capturing output. Returns (exit code, stdout, stderr).
pub fn run_capture(program: &Path, args: &[String], env: &[(String, String)]) -> AppResult<(i32, String, String)> {
    let mut cmd = Command::new(program);
    cmd.args(args);
    for (k, v) in env {
        cmd.env(k, v);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let out = cmd
        .output()
        .map_err(|e| AppError::Process(format!("could not start {}: {e}", program.display())))?;
    Ok((
        out.status.code().unwrap_or(-1),
        String::from_utf8_lossy(&out.stdout).into_owned(),
        String::from_utf8_lossy(&out.stderr).into_owned(),
    ))
}
```

- [ ] **Step 5: Write `az.rs` with failing tests**

```rust
use std::path::PathBuf;

use serde::Deserialize;

use super::adapter::{run_capture, CliAdapter, DumpResult, Launcher};
use super::risk::risk_for_verb;
use super::schema::{Cli, CommandSchema, Example, GeneratedFrom, ParamSchema, ParamType, Source, Status};
use crate::error::{AppError, AppResult};
use crate::paths::find_on_path;
use crate::redact::is_secret_flag;

#[derive(Deserialize)]
pub struct RawDump {
    pub commands: Vec<RawCommand>,
    #[serde(default)]
    pub skipped: Vec<String>,
}

#[derive(Deserialize)]
pub struct RawCommand {
    pub name: String,
    pub summary: Option<String>,
    pub description: Option<String>,
    #[serde(default)]
    pub examples: Vec<Example>,
    #[serde(default)]
    pub preview: bool,
    #[serde(default)]
    pub experimental: bool,
    #[serde(default)]
    pub deprecated: bool,
    #[serde(default)]
    pub args: Vec<RawArg>,
}

#[derive(Deserialize)]
pub struct RawArg {
    pub options: Vec<String>,
    #[serde(default)]
    pub required: bool,
    pub choices: Option<Vec<String>>,
    pub default: Option<serde_json::Value>,
    #[serde(default)]
    pub help: String,
    pub nargs: Option<String>,
    pub action: Option<String>,
    pub type_name: Option<String>,
    pub group: Option<String>,
}

pub struct AzAdapter {
    script: PathBuf,
}

impl AzAdapter {
    pub fn new(script: PathBuf) -> Self {
        AzAdapter { script }
    }
}

const INSTALL_DIRS: [&str; 2] = [
    r"C:\Program Files\Microsoft SDKs\Azure\CLI2",
    r"C:\Program Files (x86)\Microsoft SDKs\Azure\CLI2",
];

impl CliAdapter for AzAdapter {
    fn cli(&self) -> Cli {
        Cli::Az
    }

    fn locate(&self) -> Option<Launcher> {
        // az.cmd lives in <CLI2>\wbin and runs "<CLI2>\python.exe -IBm azure.cli %*".
        let from_path = find_on_path(&["az.cmd"])
            .and_then(|cmd| cmd.parent()?.parent().map(|dir| dir.join("python.exe")));
        from_path
            .into_iter()
            .chain(INSTALL_DIRS.iter().map(|d| PathBuf::from(d).join("python.exe")))
            .find(|p| p.is_file())
            .map(|python| Launcher {
                program: python,
                prefix_args: vec!["-IBm".into(), "azure.cli".into()],
                env: vec![("AZ_INSTALLER".into(), "MSI".into())],
            })
    }

    fn version(&self, launcher: &Launcher) -> AppResult<String> {
        let args = ["-I", "-c", "import azure.cli.core as c; print(c.__version__)"].map(String::from);
        let (code, out, err) = run_capture(&launcher.program, &args, &launcher.env)?;
        let version = out.trim().to_string();
        if code != 0 || version.is_empty() {
            return Err(AppError::Process(format!("could not read the az version: {}", err.trim())));
        }
        Ok(version)
    }

    fn dump(&self, launcher: &Launcher, version: &str) -> AppResult<DumpResult> {
        let args = vec!["-I".to_string(), self.script.to_string_lossy().into_owned()];
        let (code, out, err) = run_capture(&launcher.program, &args, &launcher.env)?;
        if code != 0 {
            let last = err.lines().last().unwrap_or("unknown error");
            return Err(AppError::Process(format!("az catalog dump failed: {last}")));
        }
        let raw: RawDump = serde_json::from_str(&out)?;
        Ok(map_dump(raw, version))
    }
}

pub fn map_dump(raw: RawDump, version: &str) -> DumpResult {
    let commands = raw.commands.into_iter().map(|c| map_command(c, version)).collect();
    DumpResult { commands, skipped: raw.skipped }
}

fn map_command(raw: RawCommand, version: &str) -> CommandSchema {
    let path: Vec<String> = raw.name.split(' ').map(String::from).collect();
    let verb = path.last().cloned().unwrap_or_default();
    let status = if raw.deprecated {
        Status::Deprecated
    } else if raw.preview {
        Status::Preview
    } else if raw.experimental {
        Status::Experimental
    } else {
        Status::Ga
    };
    let params = raw.args.iter().map(|a| map_arg(a, &path)).collect();
    CommandSchema {
        id: format!("az {}", raw.name),
        cli: Cli::Az,
        summary: raw.summary.unwrap_or_else(|| raw.name.clone()),
        description: raw.description,
        examples: raw.examples,
        risk: risk_for_verb(&verb),
        status: Some(status),
        supports_json_output: true,
        params,
        source: Source { generated_from: GeneratedFrom::Knack, cli_version: version.to_string(), overlay: None },
        path,
    }
}

fn map_arg(a: &RawArg, path: &[String]) -> ParamSchema {
    let long: Vec<&String> = a.options.iter().filter(|o| o.starts_with("--")).collect();
    let name = long
        .iter()
        .max_by_key(|o| o.len())
        .map(|o| o.to_string())
        .unwrap_or_else(|| a.options.first().cloned().unwrap_or_default());
    let aliases = a.options.iter().filter(|o| **o != name).cloned().collect();
    let kind = param_type(a);
    let secret = a.options.iter().any(|o| is_secret_flag(o, path));
    ParamSchema {
        name,
        aliases,
        kind,
        required: a.required,
        default: if kind == ParamType::Bool { None } else { a.default.clone().filter(|d| !d.is_null()) },
        choices: a.choices.clone().filter(|c| !c.is_empty()),
        help: a.help.clone(),
        secret: secret.then_some(true),
        resolver: None,
        group: a.group.clone(),
    }
}

fn param_type(a: &RawArg) -> ParamType {
    let action = a.action.as_deref().unwrap_or("");
    if action.contains("store_true") || action.contains("store_false") {
        ParamType::Bool
    } else if a.choices.as_ref().is_some_and(|c| !c.is_empty()) {
        ParamType::Enum
    } else if matches!(a.nargs.as_deref(), Some("+") | Some("*")) {
        ParamType::List
    } else if a.type_name.as_deref() == Some("int") {
        ParamType::Int
    } else if a.options.iter().any(|o| o == "--file" || o.ends_with("-file")) {
        ParamType::File
    } else {
        ParamType::String
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::catalog::schema::Risk;
    use crate::paths::fixtures_dir;

    fn sample() -> DumpResult {
        let text = std::fs::read_to_string(fixtures_dir().join("catalog").join("az-raw-sample.json")).unwrap();
        map_dump(serde_json::from_str(&text).unwrap(), "2.81.0")
    }

    fn find<'a>(r: &'a DumpResult, id: &str) -> &'a CommandSchema {
        r.commands.iter().find(|c| c.id == id).unwrap()
    }

    #[test]
    fn maps_to_the_shared_fixture() {
        let r = sample();
        let expected: CommandSchema = serde_json::from_str(
            &std::fs::read_to_string(fixtures_dir().join("catalog").join("keyvault-secret-set.json")).unwrap(),
        )
        .unwrap();
        let mut got = find(&r, "az keyvault secret set").clone();
        // The raw sample also has --file; the shared fixture has --expires instead.
        got.params.retain(|p| p.name != "--file");
        let mut want = expected.clone();
        want.params.retain(|p| p.name != "--expires");
        assert_eq!(got, want);
    }

    #[test]
    fn infers_types_risk_and_status() {
        let r = sample();
        let del = find(&r, "az group delete");
        assert_eq!(del.risk, Risk::High);
        assert_eq!(del.params[0].name, "--resource-group");
        assert_eq!(del.params[0].aliases, vec!["--name", "-n", "-g"]);
        assert_eq!(del.params[1].kind, ParamType::Bool);
        assert_eq!(del.params[1].default, None);
        assert_eq!(del.params[2].kind, ParamType::Enum);
        let vm = find(&r, "az vm list");
        assert_eq!(vm.status, Some(Status::Preview));
        assert_eq!(vm.params[0].kind, ParamType::Int);
        let kv = find(&r, "az keyvault secret set");
        assert_eq!(kv.params.iter().find(|p| p.name == "--file").unwrap().kind, ParamType::File);
        assert_eq!(kv.params.iter().find(|p| p.name == "--tags").unwrap().kind, ParamType::List);
        assert_eq!(r.skipped.len(), 1);
    }

    #[test]
    #[ignore = "needs a real az install; run with BRIDGE_LIVE=1 cargo test -- --ignored"]
    fn live_dump() {
        let script = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("scripts").join("az_dump_commands.py");
        let adapter = AzAdapter::new(script);
        let launcher = adapter.locate().expect("az installed");
        let version = adapter.version(&launcher).unwrap();
        let r = adapter.dump(&launcher, &version).unwrap();
        assert!(r.commands.len() > 3000);
        let kv = r.commands.iter().find(|c| c.id == "az keyvault secret set").unwrap();
        assert!(kv.summary.to_lowercase().contains("secret"));
        assert!(kv.params.iter().any(|p| p.name == "--vault-name" && p.required));
    }
}
```
Update `src-tauri/src/catalog/mod.rs`:
```rust
pub mod adapter;
pub mod az;
pub mod risk;
pub mod schema;
```

- [ ] **Step 6: Run tests (unit, then live)**

Run: `cargo test --manifest-path src-tauri/Cargo.toml catalog::az` → Expected: PASS (2 tests, 1 ignored).
Run: `cargo test --manifest-path src-tauri/Cargo.toml catalog::az -- --ignored` → Expected: PASS (`live_dump`). If `maps_to_the_shared_fixture` fails, fix the mapping, not the fixture.

- [ ] **Step 7: Clippy and commit**

Run: `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings` → Expected: no warnings.
```powershell
git add -A
git commit -m "feat(catalog): az adapter via bundled Python dump script" -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 6: The `pac` adapter (help text parser and recursive walk)

**Files:**
- Create: `src-tauri/src/catalog/pac.rs`, `tests/fixtures/catalog/pac/root.txt`, `tests/fixtures/catalog/pac/admin.txt`, `tests/fixtures/catalog/pac/auth-create.txt`, `tests/fixtures/catalog/pac/admin-assign-user.txt`
- Modify: `src-tauri/src/catalog/mod.rs` (add `pub mod pac;`)

**Interfaces:**
- Consumes: adapter types, schema, `risk_for_verb`, `is_secret_flag`, `run_capture`.
- Produces: `pac::PacAdapter::new() -> PacAdapter`, `pac::parse_help(text: &str) -> PacHelp`, `pac::PacHelp::{Group(Vec<ListingItem>), Leaf(Vec<PacFlag>)}`, `pac::walk(run: &(dyn Fn(&[String]) -> AppResult<String> + Sync), version: &str) -> DumpResult`.

- [ ] **Step 1: Record real pac help into fixtures**

Redirect inside `cmd` so Windows PowerShell 5.1 doesn't wrap stderr lines in ErrorRecord noise:
```powershell
$pac = "$env:LOCALAPPDATA\Microsoft\PowerAppsCLI\pac.launcher.exe"
$dir = "tests\fixtures\catalog\pac"
New-Item -ItemType Directory -Force $dir | Out-Null
function Save-PacHelp([string]$args_, [string]$file) { cmd /d /c "`"$pac`" $args_ > `"$dir\$file`" 2>&1" }
Save-PacHelp "help" "root.txt"
Save-PacHelp "admin --help" "admin.txt"
Save-PacHelp "auth create --help" "auth-create.txt"
Save-PacHelp "admin assign-user --help" "admin-assign-user.txt"
```
Expected: four non-empty files. `auth-create.txt` contains `--cloud` followed by an indented `Values: Public, UsGov, ...` line, and `admin-assign-user.txt` contains `Usage: pac admin assign-user [--environment] --user --role ...`. (These shapes were confirmed on pac 2.13.1.)

- [ ] **Step 2: Write `pac.rs` with failing tests**

```rust
use std::collections::HashSet;
use std::path::PathBuf;

use regex::Regex;

use super::adapter::{run_capture, CliAdapter, DumpResult, Launcher};
use super::risk::risk_for_verb;
use super::schema::{Cli, CommandSchema, GeneratedFrom, ParamSchema, ParamType, Source, Status};
use crate::error::{AppError, AppResult};
use crate::redact::is_secret_flag;

#[derive(Debug, Clone, PartialEq)]
pub struct ListingItem {
    pub name: String,
    pub summary: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct PacFlag {
    pub name: String,
    pub alias: Option<String>,
    pub help: String,
    pub required: bool,
    pub choices: Option<Vec<String>>,
}

#[derive(Debug, PartialEq)]
pub enum PacHelp {
    Group(Vec<ListingItem>),
    Leaf(Vec<PacFlag>),
}

/// Flags pac documents as switches (they take no value). The help text doesn't say so.
const SWITCH_NAMES: [&str; 10] = [
    "--async", "--deviceCode", "--managedIdentity", "--githubFederated", "--azureDevOpsFederated",
    "--overwrite", "--force", "--json", "--verbose", "--wait",
];
const SWITCH_PREFIXES: [&str; 10] = [
    "use ", "enable ", "disable ", "skip ", "include ", "overwrite", "force", "indicates ",
    "if specified", "do not ",
];

pub fn parse_help(text: &str) -> PacHelp {
    let entry = Regex::new(r"^  (\S+)\s{2,}(.*)$").expect("static regex");
    let continuation = Regex::new(r"^\s{6,}(\S.*)$").expect("static regex");
    let alias = Regex::new(r"\s*\(alias: (-[^)\s]+)\)\s*$").expect("static regex");

    let mut required: HashSet<String> = HashSet::new();
    let mut items = Vec::new();
    let mut flags: Vec<PacFlag> = Vec::new();
    let mut seen_usage = false;
    for line in text.lines() {
        let line = line.trim_end();
        if let Some(usage) = line.trim_start().strip_prefix("Usage:") {
            seen_usage = true;
            required = usage.split_whitespace().filter(|t| t.starts_with("--")).map(String::from).collect();
            continue;
        }
        if !seen_usage {
            continue;
        }
        if let Some(c) = entry.captures(line) {
            let name = c[1].to_string();
            let mut help = c[2].trim().to_string();
            if name.starts_with("--") {
                let alias_value = alias.captures(&help).map(|a| a[1].to_string());
                help = alias.replace(&help, "").trim().to_string();
                flags.push(PacFlag { required: required.contains(&name), name, alias: alias_value, help, choices: None });
            } else {
                items.push(ListingItem { name, summary: help });
            }
        } else if let (Some(c), Some(last)) = (continuation.captures(line), flags.last_mut()) {
            let extra = c[1].trim();
            if let Some(values) = extra.strip_prefix("Values:") {
                last.choices = Some(values.split(',').map(|v| v.trim().to_string()).filter(|v| !v.is_empty()).collect());
            } else {
                last.help = format!("{} {extra}", last.help);
            }
        }
    }
    if items.is_empty() { PacHelp::Leaf(flags) } else { PacHelp::Group(items) }
}

fn looks_like_switch(flag: &PacFlag) -> bool {
    let help = flag.help.trim_start_matches("Optional:").trim().to_ascii_lowercase();
    SWITCH_NAMES.contains(&flag.name.as_str()) || SWITCH_PREFIXES.iter().any(|p| help.starts_with(p))
}

fn strip_preview(summary: &str) -> (String, bool) {
    match summary.strip_prefix("(Preview)") {
        Some(rest) => (rest.trim().to_string(), true),
        None => (summary.trim().to_string(), false),
    }
}

fn to_schema(path: &[String], summary: &str, flags: Vec<PacFlag>, version: &str) -> CommandSchema {
    let (summary, preview) = strip_preview(summary);
    let params = flags
        .into_iter()
        .map(|f| {
            let deprecated = f.help.starts_with("(deprecated)");
            let kind = if f.choices.is_some() {
                ParamType::Enum
            } else if looks_like_switch(&f) {
                ParamType::Bool
            } else {
                ParamType::String
            };
            ParamSchema {
                secret: is_secret_flag(&f.name, path).then_some(true),
                aliases: f.alias.clone().into_iter().collect(),
                kind,
                required: f.required,
                default: None,
                choices: f.choices,
                help: f.help.trim_start_matches("Optional:").trim().to_string(),
                resolver: None,
                group: deprecated.then(|| "Deprecated".to_string()),
                name: f.name,
            }
        })
        .collect();
    CommandSchema {
        id: format!("pac {}", path.join(" ")),
        cli: Cli::Pac,
        path: path.to_vec(),
        summary,
        description: None,
        examples: vec![],
        risk: risk_for_verb(path.last().map(String::as_str).unwrap_or("")),
        status: Some(if preview { Status::Preview } else { Status::Ga }),
        supports_json_output: false,
        params,
        source: Source { generated_from: GeneratedFrom::Help, cli_version: version.to_string(), overlay: None },
    }
}

/// Walk pac's help tree. `run(path)` returns the help text for `pac <path...>`
/// (`pac help` for the empty path). Branches that fail are reported in `skipped`.
pub fn walk(run: &(dyn Fn(&[String]) -> AppResult<String> + Sync), version: &str) -> DumpResult {
    let mut result = DumpResult::default();
    let root = match run(&[]) {
        Ok(text) => text,
        Err(e) => {
            result.skipped.push(format!("pac help: {e}"));
            return result;
        }
    };
    let PacHelp::Group(nouns) = parse_help(&root) else { return result };
    let nouns: Vec<ListingItem> = nouns.into_iter().filter(|n| n.name != "help").collect();
    // pac starts a .NET process per call, so walk a few top-level groups at a time.
    for chunk in nouns.chunks(6) {
        let partials: Vec<DumpResult> = std::thread::scope(|s| {
            let handles: Vec<_> = chunk
                .iter()
                .map(|noun| s.spawn(move || walk_node(run, vec![noun.name.clone()], &noun.summary, version)))
                .collect();
            handles.into_iter().filter_map(|h| h.join().ok()).collect()
        });
        for p in partials {
            result.commands.extend(p.commands);
            result.skipped.extend(p.skipped);
        }
    }
    result.commands.sort_by(|a, b| a.id.cmp(&b.id));
    result
}

fn walk_node(run: &(dyn Fn(&[String]) -> AppResult<String> + Sync), path: Vec<String>, summary: &str, version: &str) -> DumpResult {
    let mut result = DumpResult::default();
    match run(&path).map(|t| parse_help(&t)) {
        Err(e) => result.skipped.push(format!("pac {}: {e}", path.join(" "))),
        Ok(PacHelp::Leaf(flags)) => result.commands.push(to_schema(&path, summary, flags, version)),
        Ok(PacHelp::Group(children)) => {
            for child in children {
                let mut child_path = path.clone();
                child_path.push(child.name.clone());
                let sub = walk_node(run, child_path, &child.summary, version);
                result.commands.extend(sub.commands);
                result.skipped.extend(sub.skipped);
            }
        }
    }
    result
}

pub struct PacAdapter;

impl PacAdapter {
    pub fn new() -> Self {
        PacAdapter
    }
}

impl Default for PacAdapter {
    fn default() -> Self {
        Self::new()
    }
}

impl CliAdapter for PacAdapter {
    fn cli(&self) -> Cli {
        Cli::Pac
    }

    fn locate(&self) -> Option<Launcher> {
        // pac.cmd is a one-line shim around pac.launcher.exe in the same folder.
        let from_path = crate::paths::find_on_path(&["pac.cmd"]).and_then(|c| c.parent().map(|d| d.join("pac.launcher.exe")));
        let default = dirs::data_local_dir().map(|d| d.join("Microsoft").join("PowerAppsCLI").join("pac.launcher.exe"));
        from_path
            .into_iter()
            .chain(default)
            .find(|p: &PathBuf| p.is_file())
            .map(|program| Launcher { program, prefix_args: vec![], env: vec![] })
    }

    fn version(&self, launcher: &Launcher) -> AppResult<String> {
        // `pac` with no arguments prints the banner ("Version: 2.13.1+g251dee1 ...") and exits non-zero.
        let (_, out, _) = run_capture(&launcher.program, &[], &launcher.env)?;
        out.lines()
            .find_map(|l| l.trim().strip_prefix("Version:"))
            .and_then(|v| v.split_whitespace().next())
            .map(String::from)
            .ok_or_else(|| AppError::Process("could not read the pac version".into()))
    }

    fn dump(&self, launcher: &Launcher, version: &str) -> AppResult<DumpResult> {
        let run = |path: &[String]| -> AppResult<String> {
            let mut args: Vec<String> = path.to_vec();
            args.push(if path.is_empty() { "help".into() } else { "--help".into() });
            // pac exits non-zero for --help but still prints usage, so the exit code is ignored.
            let (_, out, err) = run_capture(&launcher.program, &args, &launcher.env)?;
            Ok(if out.trim().is_empty() { err } else { out })
        };
        Ok(walk(&run, version))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::paths::fixtures_dir;
    use std::collections::HashMap;

    fn fixture(name: &str) -> String {
        std::fs::read_to_string(fixtures_dir().join("catalog").join("pac").join(name)).unwrap()
    }

    #[test]
    fn parses_group_listing() {
        let PacHelp::Group(items) = parse_help(&fixture("admin.txt")) else { panic!("expected group") };
        assert!(items.iter().any(|i| i.name == "list" && i.summary.contains("environments")));
        assert!(items.iter().any(|i| i.name == "application"));
    }

    #[test]
    fn parses_leaf_flags_aliases_choices() {
        let PacHelp::Leaf(flags) = parse_help(&fixture("auth-create.txt")) else { panic!("expected leaf") };
        let cloud = flags.iter().find(|f| f.name == "--cloud").unwrap();
        assert_eq!(cloud.alias.as_deref(), Some("-ci"));
        assert_eq!(cloud.choices.as_ref().unwrap()[0], "Public");
        assert!(!cloud.help.contains("alias"));
        assert!(flags.iter().all(|f| !f.required));
    }

    #[test]
    fn required_flags_come_from_usage() {
        let PacHelp::Leaf(flags) = parse_help(&fixture("admin-assign-user.txt")) else { panic!("expected leaf") };
        let req: Vec<&str> = flags.iter().filter(|f| f.required).map(|f| f.name.as_str()).collect();
        assert_eq!(req, vec!["--user", "--role"]);
    }

    #[test]
    fn schema_types_and_secrets() {
        let PacHelp::Leaf(flags) = parse_help(&fixture("auth-create.txt")) else { panic!() };
        let s = to_schema(&["auth".into(), "create".into()], "Create and store authentication profiles.", flags, "2.13.1");
        let by = |n: &str| s.params.iter().find(|p| p.name == n).unwrap();
        assert_eq!(by("--deviceCode").kind, ParamType::Bool);
        assert_eq!(by("--cloud").kind, ParamType::Enum);
        assert_eq!(by("--username").kind, ParamType::String);
        assert_eq!(by("--clientSecret").secret, Some(true));
        assert_eq!(by("--url").group.as_deref(), Some("Deprecated"));
        assert_eq!(s.risk, crate::catalog::schema::Risk::Medium);
    }

    #[test]
    fn walk_recurses_and_reports_failures() {
        let mut pages: HashMap<String, String> = HashMap::new();
        pages.insert("".into(), "Usage: pac [auth] [admin]\n\n  auth     Manage auth.\n  admin    (Preview) Admin things.\n".into());
        pages.insert("auth".into(), "Usage: pac auth [create]\n\n  create     Create a profile.\n".into());
        pages.insert("auth create".into(), fixture("auth-create.txt"));
        let run = |path: &[String]| -> AppResult<String> {
            pages.get(&path.join(" ")).cloned().ok_or_else(|| AppError::Process("no page".into()))
        };
        let r = walk(&run, "2.13.1");
        assert_eq!(r.commands.len(), 1);
        assert_eq!(r.commands[0].id, "pac auth create");
        assert_eq!(r.commands[0].summary, "Create a profile.");
        assert_eq!(r.skipped.len(), 1);
        assert!(r.skipped[0].starts_with("pac admin"));
    }

    #[test]
    #[ignore = "needs a real pac install; run with BRIDGE_LIVE=1 cargo test -- --ignored"]
    fn live_dump() {
        let a = PacAdapter::new();
        let l = a.locate().expect("pac installed");
        let v = a.version(&l).unwrap();
        let r = a.dump(&l, &v).unwrap();
        assert!(r.commands.len() > 150, "got {}", r.commands.len());
        assert!(r.commands.iter().any(|c| c.id == "pac env list"));
    }
}
```

- [ ] **Step 3: Run tests (unit, then live)**

Run: `cargo test --manifest-path src-tauri/Cargo.toml catalog::pac` → Expected: PASS (5 tests, 1 ignored).
Run: `cargo test --manifest-path src-tauri/Cargo.toml catalog::pac::tests::live_dump -- --ignored --nocapture` → Expected: PASS. Note how long it takes (it's expected to be minutes, not seconds).

- [ ] **Step 4: Clippy and commit**

```powershell
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
git add -A
git commit -m "feat(catalog): pac adapter parsing help text recursively" -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 7: Overlays, cache, catalog service, IPC and the bundled snapshot

**Files:**
- Create: `src-tauri/src/catalog/overlay.rs`, `src-tauri/src/catalog/cache.rs`, `src-tauri/src/catalog/service.rs`, `src-tauri/src/bin/catalog_build.rs`, `src-tauri/src/bin/fake_cli.rs`, `src-tauri/src/ipc.rs`, `catalog/overlays/pac.yaml`, `catalog/overlays/az.yaml`, `tests/fixtures/catalog/snapshot/az-fixture.json`
- Modify: `src-tauri/src/catalog/mod.rs`, `src-tauri/src/lib.rs`, `src-tauri/tauri.conf.json`

**Interfaces:**
- Consumes: adapters from Tasks 5 and 6.
- Produces:
  - `overlay::load_dir(dir: &Path) -> AppResult<Vec<(String, OverlayFile)>>`, `overlay::apply(commands: &mut [CommandSchema], overlays: &[(String, OverlayFile)])`
  - `cache::CatalogFile { cli, version, generated_at: u64, commands, skipped }`, `cache::write(dir, &CatalogFile) -> AppResult<PathBuf>`, `cache::read(path) -> AppResult<CatalogFile>`, `cache::find(dirs: &[PathBuf], cli, version: Option<&str>) -> Option<PathBuf>`, `cache::now_ms() -> u64`
  - `service::{CatalogService, CatalogStatus, CatalogState}`; `CatalogService::new(adapters, cache_dir, snapshot_dir, overlay_dir)`, `.load_cached()`, `.refresh(on_change: &dyn Fn(Vec<CatalogStatus>))`, `.statuses()`, `.index() -> Vec<IndexEntry>`, `.command(id) -> Option<CommandSchema>`, `.launcher(cli) -> Option<Launcher>`
  - Tauri commands `search_index`, `get_command`, `catalog_status`; event `catalog://updated` (payload `CatalogStatus[]`)
  - TS (appended to `schema.ts`): `CatalogState`, `CatalogStatus`

- [ ] **Step 1: Write the overlays** `catalog/overlays/pac.yaml` and `catalog/overlays/az.yaml`

`catalog/overlays/pac.yaml`:
```yaml
# Curated corrections on top of generated pac data. Never required for a command to work.
commands:
  "pac auth create":
    summary: Sign in to Power Platform and save the sign-in as a profile.
    params:
      "--deviceCode": { type: bool }
      "--managedIdentity": { type: bool }
      "--password": { secret: true }
      "--certificatePassword": { secret: true }
  "pac env select":
    summary: Choose the default environment for the active profile.
  "pac env who":
    summary: Show which environment you're connected to.
```
`catalog/overlays/az.yaml`:
```yaml
commands:
  "az login":
    summary: Sign in to Azure.
  "az account set":
    summary: Choose the subscription your commands run against.
  "az keyvault secret set":
    summary: Save a secret to a key vault, or add a new version if it exists.
```

- [ ] **Step 2: Write `overlay.rs` and `cache.rs` with failing tests**

`src-tauri/src/catalog/overlay.rs`:
```rust
use std::collections::HashMap;
use std::path::Path;

use serde::Deserialize;

use super::schema::{CommandSchema, ParamType, Risk};
use crate::error::AppResult;

#[derive(Deserialize, Default, Debug)]
pub struct OverlayFile {
    #[serde(default)]
    pub commands: HashMap<String, CommandOverlay>,
}

#[derive(Deserialize, Default, Debug)]
pub struct CommandOverlay {
    pub summary: Option<String>,
    pub description: Option<String>,
    pub risk: Option<Risk>,
    #[serde(default)]
    pub params: HashMap<String, ParamOverlay>,
}

#[derive(Deserialize, Default, Debug)]
pub struct ParamOverlay {
    #[serde(rename = "type")]
    pub kind: Option<ParamType>,
    pub secret: Option<bool>,
    pub help: Option<String>,
    pub group: Option<String>,
}

/// Every `*.yaml` in `dir`, as (file name, parsed overlay). A missing dir is not an error.
pub fn load_dir(dir: &Path) -> AppResult<Vec<(String, OverlayFile)>> {
    let Ok(entries) = std::fs::read_dir(dir) else { return Ok(vec![]) };
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) == Some("yaml") {
            let parsed: OverlayFile = serde_yaml::from_str(&std::fs::read_to_string(&path)?)?;
            out.push((entry.file_name().to_string_lossy().into_owned(), parsed));
        }
    }
    Ok(out)
}

pub fn apply(commands: &mut [CommandSchema], overlays: &[(String, OverlayFile)]) {
    for (file, overlay) in overlays {
        for cmd in commands.iter_mut() {
            let Some(o) = overlay.commands.get(&cmd.id) else { continue };
            if let Some(s) = &o.summary {
                cmd.summary = s.clone();
            }
            if let Some(d) = &o.description {
                cmd.description = Some(d.clone());
            }
            if let Some(r) = o.risk {
                cmd.risk = r;
            }
            for p in cmd.params.iter_mut() {
                let Some(po) = o.params.get(&p.name) else { continue };
                if let Some(k) = po.kind {
                    p.kind = k;
                }
                if let Some(s) = po.secret {
                    p.secret = Some(s);
                }
                if let Some(h) = &po.help {
                    p.help = h.clone();
                }
                if let Some(g) = &po.group {
                    p.group = Some(g.clone());
                }
            }
            cmd.source.overlay = Some(file.clone());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::paths::fixtures_dir;

    #[test]
    fn applies_summary_and_param_overrides() {
        let mut cmd: CommandSchema = serde_json::from_str(
            &std::fs::read_to_string(fixtures_dir().join("catalog").join("keyvault-secret-set.json")).unwrap(),
        )
        .unwrap();
        let yaml = r#"
commands:
  "az keyvault secret set":
    summary: Save a secret.
    risk: high
    params:
      "--tags": { type: string, group: Tags }
"#;
        let overlay: OverlayFile = serde_yaml::from_str(yaml).unwrap();
        apply(std::slice::from_mut(&mut cmd), &[("az.yaml".into(), overlay)]);
        assert_eq!(cmd.summary, "Save a secret.");
        assert_eq!(cmd.risk, Risk::High);
        let tags = cmd.params.iter().find(|p| p.name == "--tags").unwrap();
        assert_eq!(tags.kind, ParamType::String);
        assert_eq!(tags.group.as_deref(), Some("Tags"));
        assert_eq!(cmd.source.overlay.as_deref(), Some("az.yaml"));
    }

    #[test]
    fn repo_overlays_parse() {
        let dir = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..").join("catalog").join("overlays");
        assert!(load_dir(&dir).unwrap().len() >= 2);
    }
}
```

`src-tauri/src/catalog/cache.rs`:
```rust
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use super::schema::{Cli, CommandSchema};
use crate::error::AppResult;

#[derive(Serialize, Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct CatalogFile {
    pub cli: Cli,
    pub version: String,
    pub generated_at: u64,
    pub commands: Vec<CommandSchema>,
    #[serde(default)]
    pub skipped: Vec<String>,
}

pub fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

fn file_name(cli: Cli, version: &str) -> String {
    let safe: String = version.chars().map(|c| if c.is_ascii_alphanumeric() || c == '.' { c } else { '_' }).collect();
    format!("{}-{safe}.json", cli.program())
}

/// Write atomically (temp file, then rename) so a crash never leaves half a catalog.
pub fn write(dir: &Path, file: &CatalogFile) -> AppResult<PathBuf> {
    std::fs::create_dir_all(dir)?;
    let path = dir.join(file_name(file.cli, &file.version));
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, serde_json::to_vec(file)?)?;
    std::fs::rename(&tmp, &path)?;
    Ok(path)
}

pub fn read(path: &Path) -> AppResult<CatalogFile> {
    Ok(serde_json::from_slice(&std::fs::read(path)?)?)
}

/// The cache file for `cli` at `version`, or (with `None`) the newest file for `cli`, across `dirs` in order.
pub fn find(dirs: &[PathBuf], cli: Cli, version: Option<&str>) -> Option<PathBuf> {
    if let Some(v) = version {
        return dirs.iter().map(|d| d.join(file_name(cli, v))).find(|p| p.is_file());
    }
    let prefix = format!("{}-", cli.program());
    dirs.iter()
        .filter_map(|d| std::fs::read_dir(d).ok())
        .flat_map(|entries| entries.flatten())
        .filter(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            name.starts_with(&prefix) && name.ends_with(".json")
        })
        .max_by_key(|e| e.metadata().and_then(|m| m.modified()).ok())
        .map(|e| e.path())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample(version: &str) -> CatalogFile {
        CatalogFile { cli: Cli::Pac, version: version.into(), generated_at: 1, commands: vec![], skipped: vec![] }
    }

    #[test]
    fn writes_reads_and_finds() {
        let dir = tempfile::tempdir().unwrap();
        let path = write(dir.path(), &sample("2.13.1+g251dee1")).unwrap();
        assert!(path.ends_with("pac-2.13.1_g251dee1.json"));
        assert_eq!(read(&path).unwrap().version, "2.13.1+g251dee1");
        let dirs = vec![dir.path().to_path_buf()];
        assert_eq!(find(&dirs, Cli::Pac, Some("2.13.1+g251dee1")), Some(path.clone()));
        assert_eq!(find(&dirs, Cli::Pac, None), Some(path));
        assert_eq!(find(&dirs, Cli::Az, None), None);
        assert_eq!(find(&dirs, Cli::Pac, Some("9.9.9")), None);
    }
}
```

- [ ] **Step 3: Write `service.rs` with failing tests**

```rust
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, RwLock};

use serde::Serialize;

use super::adapter::{CliAdapter, Launcher};
use super::cache::{self, CatalogFile};
use super::overlay;
use super::schema::{Cli, CommandSchema, IndexEntry};

#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum CatalogState {
    Ready,
    Building,
    Missing,
    Error,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CatalogStatus {
    pub cli: Cli,
    pub state: CatalogState,
    pub version: Option<String>,
    pub commands: usize,
    pub generated_at: Option<u64>,
    pub skipped: Vec<String>,
    pub message: Option<String>,
}

#[derive(Clone)]
struct Entry {
    status: CatalogStatus,
    commands: Arc<Vec<CommandSchema>>,
    launcher: Option<Launcher>,
}

pub struct CatalogService {
    adapters: Vec<Arc<dyn CliAdapter>>,
    cache_dir: PathBuf,
    snapshot_dir: Option<PathBuf>,
    overlay_dir: Option<PathBuf>,
    entries: RwLock<HashMap<Cli, Entry>>,
}

impl CatalogService {
    pub fn new(adapters: Vec<Arc<dyn CliAdapter>>, cache_dir: PathBuf, snapshot_dir: Option<PathBuf>, overlay_dir: Option<PathBuf>) -> Self {
        let entries = adapters
            .iter()
            .map(|a| {
                let status = CatalogStatus {
                    cli: a.cli(),
                    state: CatalogState::Building,
                    version: None,
                    commands: 0,
                    generated_at: None,
                    skipped: vec![],
                    message: None,
                };
                (a.cli(), Entry { status, commands: Arc::new(vec![]), launcher: None })
            })
            .collect();
        CatalogService { adapters, cache_dir, snapshot_dir, overlay_dir, entries: RwLock::new(entries) }
    }

    fn dirs(&self) -> Vec<PathBuf> {
        std::iter::once(self.cache_dir.clone()).chain(self.snapshot_dir.clone()).collect()
    }

    fn set(&self, cli: Cli, update: impl FnOnce(&mut Entry)) {
        if let Ok(mut entries) = self.entries.write() {
            if let Some(e) = entries.get_mut(&cli) {
                update(e);
            }
        }
    }

    fn install(&self, file: CatalogFile, state: CatalogState) {
        self.set(file.cli, |e| {
            e.status.state = state;
            e.status.version = Some(file.version.clone());
            e.status.commands = file.commands.len();
            e.status.generated_at = Some(file.generated_at);
            e.status.skipped = file.skipped.clone();
            e.status.message = None;
            e.commands = Arc::new(file.commands);
        });
    }

    /// Fast startup path: newest cache or bundled snapshot per CLI, no process launches.
    pub fn load_cached(&self) {
        for a in &self.adapters {
            if let Some(file) = cache::find(&self.dirs(), a.cli(), None).and_then(|p| cache::read(&p).ok()) {
                self.install(file, CatalogState::Building);
            }
        }
    }

    /// Slow path (run off the UI thread): locate each CLI, check its version, rebuild if needed.
    pub fn refresh(&self, on_change: &dyn Fn(Vec<CatalogStatus>)) {
        let overlays = self.overlay_dir.as_deref().map(overlay::load_dir).transpose().unwrap_or_default().unwrap_or_default();
        for a in &self.adapters {
            let cli = a.cli();
            let Some(launcher) = a.locate() else {
                self.set(cli, |e| {
                    e.status.state = CatalogState::Missing;
                    e.status.message = Some(format!("{} not found", cli.program()));
                    e.status.commands = 0;
                    e.commands = Arc::new(vec![]);
                    e.launcher = None;
                });
                on_change(self.statuses());
                continue;
            };
            self.set(cli, |e| e.launcher = Some(launcher.clone()));
            let version = match a.version(&launcher) {
                Ok(v) => v,
                Err(err) => {
                    self.set(cli, |e| {
                        e.status.state = CatalogState::Error;
                        e.status.message = Some(err.to_string());
                    });
                    on_change(self.statuses());
                    continue;
                }
            };
            let current = self.entries.read().ok().and_then(|m| m.get(&cli).and_then(|e| e.status.version.clone()));
            if current.as_deref() == Some(version.as_str()) {
                self.set(cli, |e| e.status.state = CatalogState::Ready);
                on_change(self.statuses());
                continue;
            }
            if let Some(file) = cache::find(&self.dirs(), cli, Some(&version)).and_then(|p| cache::read(&p).ok()) {
                self.install(file, CatalogState::Ready);
                on_change(self.statuses());
                continue;
            }
            self.set(cli, |e| e.status.state = CatalogState::Building);
            on_change(self.statuses());
            match a.dump(&launcher, &version) {
                Ok(mut dump) => {
                    overlay::apply(&mut dump.commands, &overlays);
                    let file = CatalogFile { cli, version, generated_at: cache::now_ms(), commands: dump.commands, skipped: dump.skipped };
                    let write_error = cache::write(&self.cache_dir, &file).err();
                    self.install(file, CatalogState::Ready);
                    if let Some(err) = write_error {
                        self.set(cli, |e| e.status.message = Some(format!("Catalog not saved: {err}")));
                    }
                }
                Err(err) => self.set(cli, |e| {
                    e.status.state = CatalogState::Error;
                    e.status.message = Some(err.to_string());
                }),
            }
            on_change(self.statuses());
        }
    }

    pub fn statuses(&self) -> Vec<CatalogStatus> {
        let Ok(entries) = self.entries.read() else { return vec![] };
        Cli::ALL.iter().filter_map(|c| entries.get(c).map(|e| e.status.clone())).collect()
    }

    pub fn index(&self) -> Vec<IndexEntry> {
        let Ok(entries) = self.entries.read() else { return vec![] };
        entries.values().flat_map(|e| e.commands.iter().map(IndexEntry::from)).collect()
    }

    pub fn command(&self, id: &str) -> Option<CommandSchema> {
        let entries = self.entries.read().ok()?;
        entries.values().find_map(|e| e.commands.iter().find(|c| c.id == id).cloned())
    }

    pub fn launcher(&self, cli: Cli) -> Option<Launcher> {
        self.entries.read().ok()?.get(&cli)?.launcher.clone()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::catalog::adapter::DumpResult;
    use crate::catalog::schema::*;
    use crate::error::{AppError, AppResult};
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct Fake {
        version: &'static str,
        present: bool,
        dumps: AtomicUsize,
    }

    fn cmd(id: &str) -> CommandSchema {
        CommandSchema {
            id: id.into(),
            cli: Cli::Az,
            path: id.split(' ').skip(1).map(String::from).collect(),
            summary: "Thing".into(),
            description: None,
            examples: vec![],
            risk: Risk::Low,
            status: None,
            supports_json_output: true,
            params: vec![],
            source: Source { generated_from: GeneratedFrom::Knack, cli_version: "1".into(), overlay: None },
        }
    }

    impl CliAdapter for Fake {
        fn cli(&self) -> Cli {
            Cli::Az
        }
        fn locate(&self) -> Option<Launcher> {
            self.present.then(|| Launcher { program: "python.exe".into(), prefix_args: vec![], env: vec![] })
        }
        fn version(&self, _: &Launcher) -> AppResult<String> {
            Ok(self.version.into())
        }
        fn dump(&self, _: &Launcher, _: &str) -> AppResult<DumpResult> {
            self.dumps.fetch_add(1, Ordering::SeqCst);
            if self.version == "broken" {
                return Err(AppError::Process("boom".into()));
            }
            Ok(DumpResult { commands: vec![cmd("az group list")], skipped: vec!["x: y".into()] })
        }
    }

    fn service(fake: Arc<Fake>, dir: &std::path::Path) -> CatalogService {
        CatalogService::new(vec![fake], dir.to_path_buf(), None, None)
    }

    #[test]
    fn builds_once_then_uses_cache() {
        let dir = tempfile::tempdir().unwrap();
        let fake = Arc::new(Fake { version: "2.81.0", present: true, dumps: AtomicUsize::new(0) });
        let s = service(fake.clone(), dir.path());
        s.refresh(&|_| {});
        assert_eq!(fake.dumps.load(Ordering::SeqCst), 1);
        assert_eq!(s.statuses()[0].state, CatalogState::Ready);
        assert_eq!(s.statuses()[0].skipped.len(), 1);
        assert_eq!(s.index()[0].id, "az group list");
        assert!(s.command("az group list").is_some());
        assert!(s.launcher(Cli::Az).is_some());

        let s2 = service(fake.clone(), dir.path());
        s2.load_cached();
        assert_eq!(s2.index().len(), 1);
        s2.refresh(&|_| {});
        assert_eq!(fake.dumps.load(Ordering::SeqCst), 1, "same version must not rebuild");
    }

    #[test]
    fn missing_cli_is_reported() {
        let dir = tempfile::tempdir().unwrap();
        let s = service(Arc::new(Fake { version: "1", present: false, dumps: AtomicUsize::new(0) }), dir.path());
        s.refresh(&|_| {});
        assert_eq!(s.statuses()[0].state, CatalogState::Missing);
        assert_eq!(s.statuses()[0].message.as_deref(), Some("az not found"));
    }

    #[test]
    fn failed_dump_keeps_previous_commands() {
        let dir = tempfile::tempdir().unwrap();
        let good = Arc::new(Fake { version: "1", present: true, dumps: AtomicUsize::new(0) });
        service(good, dir.path()).refresh(&|_| {});
        let s = service(Arc::new(Fake { version: "broken", present: true, dumps: AtomicUsize::new(0) }), dir.path());
        s.load_cached();
        s.refresh(&|_| {});
        assert_eq!(s.statuses()[0].state, CatalogState::Error);
        assert_eq!(s.index().len(), 1);
    }
}
```
Update `src-tauri/src/catalog/mod.rs`:
```rust
pub mod adapter;
pub mod az;
pub mod cache;
pub mod overlay;
pub mod pac;
pub mod risk;
pub mod schema;
pub mod service;
```

- [ ] **Step 4: Run tests**

Run: `cargo test --manifest-path src-tauri/Cargo.toml catalog` → Expected: PASS for overlay, cache and service tests.

- [ ] **Step 5: Write the snapshot builder** `src-tauri/src/bin/catalog_build.rs`

```rust
//! `pnpm catalog:build`: regenerate the bundled snapshot from the installed CLIs.
use std::path::PathBuf;

use bridge_lib::catalog::adapter::CliAdapter;
use bridge_lib::catalog::az::AzAdapter;
use bridge_lib::catalog::cache::{self, CatalogFile};
use bridge_lib::catalog::overlay;
use bridge_lib::catalog::pac::PacAdapter;

fn main() {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let out_dir = root.join("resources").join("catalog");
    let overlays = overlay::load_dir(&root.join("..").join("catalog").join("overlays")).unwrap_or_default();
    let adapters: Vec<Box<dyn CliAdapter>> = vec![
        Box::new(AzAdapter::new(root.join("scripts").join("az_dump_commands.py"))),
        Box::new(PacAdapter::new()),
    ];
    let mut failed = false;
    for a in adapters {
        let name = a.cli().program();
        let Some(launcher) = a.locate() else {
            eprintln!("{name}: not installed, skipped");
            continue;
        };
        let result = a.version(&launcher).and_then(|v| a.dump(&launcher, &v).map(|d| (v, d)));
        match result {
            Ok((version, mut dump)) => {
                overlay::apply(&mut dump.commands, &overlays);
                // Keep one snapshot per CLI in the bundle.
                if let Ok(entries) = std::fs::read_dir(&out_dir) {
                    for e in entries.flatten() {
                        if e.file_name().to_string_lossy().starts_with(&format!("{name}-")) {
                            let _ = std::fs::remove_file(e.path());
                        }
                    }
                }
                let count = dump.commands.len();
                let file = CatalogFile { cli: a.cli(), version: version.clone(), generated_at: cache::now_ms(), commands: dump.commands, skipped: dump.skipped };
                match cache::write(&out_dir, &file) {
                    Ok(p) => println!("{name} {version}: {count} commands -> {}", p.display()),
                    Err(e) => {
                        eprintln!("{name}: write failed: {e}");
                        failed = true;
                    }
                }
            }
            Err(e) => {
                eprintln!("{name}: {e}");
                failed = true;
            }
        }
    }
    if failed {
        std::process::exit(1);
    }
}
```

- [ ] **Step 6: Write the fixture snapshot for e2e** `tests/fixtures/catalog/snapshot/az-fixture.json`

```json
{
  "cli": "az",
  "version": "fixture",
  "generatedAt": 1792300000000,
  "skipped": [],
  "commands": [
    {
      "id": "az keyvault secret set", "cli": "az", "path": ["keyvault", "secret", "set"],
      "summary": "Save a secret to a key vault, or add a new version if it exists.",
      "examples": [{ "title": "Create or update a secret", "command": "az keyvault secret set --vault-name Contoso --name SecretName --value hVFkk965BuUv" }],
      "risk": "medium", "status": "ga", "supportsJsonOutput": true,
      "params": [
        { "name": "--name", "aliases": ["-n"], "type": "string", "required": true, "help": "Name of the secret." },
        { "name": "--vault-name", "aliases": [], "type": "string", "required": true, "help": "Name of the Key Vault." },
        { "name": "--value", "aliases": [], "type": "string", "required": false, "help": "Plain text secret value.", "secret": true }
      ],
      "source": { "generatedFrom": "knack", "cliVersion": "fixture" }
    },
    {
      "id": "az group list", "cli": "az", "path": ["group", "list"],
      "summary": "List resource groups.", "examples": [], "risk": "low", "status": "ga", "supportsJsonOutput": true,
      "params": [{ "name": "--tag", "aliases": [], "type": "string", "required": false, "help": "A single tag in 'key[=value]' format." }],
      "source": { "generatedFrom": "knack", "cliVersion": "fixture" }
    },
    {
      "id": "az group delete", "cli": "az", "path": ["group", "delete"],
      "summary": "Delete a resource group.", "examples": [], "risk": "high", "status": "ga", "supportsJsonOutput": true,
      "params": [
        { "name": "--resource-group", "aliases": ["-g", "--name", "-n"], "type": "string", "required": true, "help": "Name of resource group." },
        { "name": "--yes", "aliases": ["-y"], "type": "bool", "required": false, "help": "Do not prompt for confirmation." }
      ],
      "source": { "generatedFrom": "knack", "cliVersion": "fixture" }
    }
  ]
}
```

- [ ] **Step 7: Write `ipc.rs` (catalog part) and wire up `lib.rs`**

`src-tauri/src/ipc.rs`:
```rust
use std::sync::Arc;

use tauri::State;

use crate::catalog::schema::{CommandSchema, IndexEntry};
use crate::catalog::service::{CatalogService, CatalogStatus};
use crate::error::{AppError, AppResult};

pub struct AppState {
    pub catalog: Arc<CatalogService>,
}

#[tauri::command]
pub fn search_index(state: State<'_, AppState>) -> Vec<IndexEntry> {
    state.catalog.index()
}

#[tauri::command]
pub fn get_command(state: State<'_, AppState>, id: String) -> AppResult<CommandSchema> {
    state.catalog.command(&id).ok_or(AppError::NotFound(id))
}

#[tauri::command]
pub fn catalog_status(state: State<'_, AppState>) -> Vec<CatalogStatus> {
    state.catalog.statuses()
}
```

`src-tauri/src/lib.rs`:
```rust
pub mod catalog;
pub mod error;
pub mod ipc;
pub mod paths;
pub mod redact;

use std::path::PathBuf;
use std::sync::Arc;

use catalog::adapter::{CliAdapter, Launcher};
use catalog::az::AzAdapter;
use catalog::pac::PacAdapter;
use catalog::service::CatalogService;
use tauri::{Emitter, Manager};

/// `BRIDGE_FAKE_RUNNER=1` (e2e only): fixture catalog and an echo "CLI".
pub fn fake_mode() -> bool {
    std::env::var("BRIDGE_FAKE_RUNNER").is_ok_and(|v| v == "1")
}

/// Dev builds read straight from the repo; release builds from bundled resources.
fn resource(app: &tauri::App, bundled: &str, dev: &str) -> PathBuf {
    if cfg!(debug_assertions) {
        return PathBuf::from(env!("CARGO_MANIFEST_DIR")).join(dev);
    }
    app.path().resource_dir().map(|d| d.join(bundled)).unwrap_or_else(|_| PathBuf::from(bundled))
}

struct FakeAdapter;

impl CliAdapter for FakeAdapter {
    fn cli(&self) -> catalog::schema::Cli {
        catalog::schema::Cli::Az
    }
    fn locate(&self) -> Option<Launcher> {
        // fake-cli.exe (src/bin/fake_cli.rs) sits next to bridge.exe and echoes its argv,
        // so e2e can assert that exactly the previewed argv ran. No shell is involved.
        let program = std::env::current_exe().ok()?.with_file_name("fake-cli.exe");
        Some(Launcher { program, prefix_args: vec![], env: vec![] })
    }
    fn version(&self, _: &Launcher) -> error::AppResult<String> {
        Ok("fixture".into())
    }
    fn dump(&self, _: &Launcher, _: &str) -> error::AppResult<catalog::adapter::DumpResult> {
        Err(error::AppError::Process("fixture catalog is never rebuilt".into()))
    }
}

pub fn run() {
    let result = tauri::Builder::default()
        .setup(|app| {
            let (adapters, snapshot): (Vec<Arc<dyn CliAdapter>>, PathBuf) = if fake_mode() {
                (vec![Arc::new(FakeAdapter)], paths::fixtures_dir().join("catalog").join("snapshot"))
            } else {
                let script = resource(app, "scripts/az_dump_commands.py", "scripts/az_dump_commands.py");
                (
                    vec![Arc::new(AzAdapter::new(script)), Arc::new(PacAdapter::new())],
                    resource(app, "catalog", "resources/catalog"),
                )
            };
            let cache_dir = if fake_mode() { paths::bridge_home().join("catalog-fake") } else { paths::bridge_home().join("catalog") };
            let overlays = resource(app, "overlays", "../catalog/overlays");
            let catalog = Arc::new(CatalogService::new(adapters, cache_dir, Some(snapshot), Some(overlays)));
            catalog.load_cached();
            let handle = app.handle().clone();
            let bg = Arc::clone(&catalog);
            std::thread::spawn(move || {
                bg.refresh(&|statuses| {
                    let _ = handle.emit("catalog://updated", statuses);
                });
            });
            app.manage(ipc::AppState { catalog });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![ipc::search_index, ipc::get_command, ipc::catalog_status])
        .run(tauri::generate_context!());
    if let Err(err) = result {
        eprintln!("Bridge failed to start: {err}");
    }
}
```
In fake mode the snapshot file has version "fixture" and `FakeAdapter::version` returns "fixture", so `refresh` finds it via `cache::find` and never calls `dump`.

Create `src-tauri/src/bin/fake_cli.rs` (e2e stand-in for az/pac):
```rust
//! Stand-in for az/pac when BRIDGE_FAKE_RUNNER=1. Echoes its arguments.
//! An argument "slow" makes it take 4 s; "fail" makes it exit 1. Used for e2e state screenshots.
fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    println!("fake-run {}", args.join(" "));
    if args.iter().any(|a| a == "slow") {
        std::thread::sleep(std::time::Duration::from_secs(4));
    }
    if args.iter().any(|a| a == "fail") {
        eprintln!("simulated failure");
        std::process::exit(1);
    }
}
```
and register it in `src-tauri/Cargo.toml`:
```toml
[[bin]]
name = "fake-cli"
path = "src/bin/fake_cli.rs"

[[bin]]
name = "catalog-build"
path = "src/bin/catalog_build.rs"
```

In `src-tauri/tauri.conf.json` add under `bundle`:
```json
"resources": {
  "resources/catalog/": "catalog/",
  "scripts/": "scripts/",
  "../catalog/overlays/": "overlays/"
}
```

- [ ] **Step 8: Generate the real snapshot and add the TS status types**

Run: `pnpm catalog:build`
Expected: lines like `az 2.81.0: 6003 commands -> ...resources\catalog\az-2.81.0.json` and `pac 2.13.1+g251dee1: N commands -> ...`. The pac part takes minutes.

Append to `src/lib/schema.ts`:
```ts
export type CatalogState = "ready" | "building" | "missing" | "error";
export type CatalogStatus = {
  cli: Cli;
  state: CatalogState;
  version: string | null;
  commands: number;
  generatedAt: number | null;
  skipped: string[];
  message: string | null;
};
```

- [ ] **Step 9: Verify end to end in dev**

Run: `pnpm tauri dev`, open devtools (right-click → Inspect), and in the console run:
`await window.__TAURI_INTERNALS__.invoke("catalog_status")`
Expected: two entries, both `state: "ready"` within a few seconds (the snapshot matches the installed versions). Then `(await window.__TAURI_INTERNALS__.invoke("search_index")).length` → several thousand.

- [ ] **Step 10: Test, clippy, commit**

```powershell
cargo test --manifest-path src-tauri/Cargo.toml
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
git add -A
git commit -m "feat(catalog): overlays, versioned cache, catalog service, bundled snapshot" -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```
The snapshot JSON is generated but committed, so CI and fresh clones have it. If it's over 20 MB, add `src-tauri/resources/catalog/*.json -diff` to `.gitattributes`.

---

### Task 8: Runner (PTY runs, persistent PowerShell, cancel)

**Files:**
- Create: `src-tauri/src/runner/mod.rs`, `src-tauri/src/runner/pty.rs`, `src-tauri/src/runner/utf8.rs`
- Modify: `src-tauri/src/lib.rs`, `src-tauri/src/ipc.rs`

**Interfaces:**
- Consumes: `Launcher`, `CatalogService::launcher`, `Cli::from_program`.
- Produces:
  - `runner::Runner::new()`, `.start_run(run_id, &Launcher, args: &[String], cols, rows, on_data, on_exit) -> AppResult<()>`, `.write(run_id, &str)`, `.resize(run_id, cols, rows)`, `.cancel(run_id)`, `.start_shell(cols, rows, on_data, on_exit)`, `.shell_write(&str)`, `.shell_resize(cols, rows)`
  - Tauri commands `run_command(run_id, command_id: Option<String>, argv, cols, rows)`, `run_write`, `run_resize`, `cancel_run`, `shell_start`, `shell_write`, `shell_resize`
  - Events `runner://output {runId, data}`, `runner://exit {runId, code: number|null, durationMs}`, `shell://output {data}`, `shell://exit {}`

- [ ] **Step 1: Write `utf8.rs` with tests** (PTY reads can split multi-byte characters)

```rust
/// Turns a byte stream into strings without breaking multi-byte UTF-8 characters at chunk edges.
#[derive(Default)]
pub struct Utf8Carry {
    pending: Vec<u8>,
}

impl Utf8Carry {
    pub fn push(&mut self, bytes: &[u8]) -> String {
        self.pending.extend_from_slice(bytes);
        match std::str::from_utf8(&self.pending) {
            Ok(s) => {
                let out = s.to_owned();
                self.pending.clear();
                out
            }
            Err(e) if e.error_len().is_none() => {
                // Incomplete character at the end: emit what's valid, keep the tail.
                let valid = e.valid_up_to();
                let out = String::from_utf8_lossy(&self.pending[..valid]).into_owned();
                self.pending.drain(..valid);
                out
            }
            Err(_) => {
                let out = String::from_utf8_lossy(&self.pending).into_owned();
                self.pending.clear();
                out
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn joins_split_characters() {
        let bytes = "✓ ok".as_bytes();
        let mut c = Utf8Carry::default();
        assert_eq!(c.push(&bytes[..1]), "");
        assert_eq!(c.push(&bytes[1..]), "✓ ok");
    }

    #[test]
    fn invalid_bytes_become_replacement() {
        let mut c = Utf8Carry::default();
        assert_eq!(c.push(&[0xff, b'a']), "\u{fffd}a");
    }
}
```

- [ ] **Step 2: Write `pty.rs`**

```rust
use std::io::{Read, Write};

use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};

use super::utf8::Utf8Carry;
use crate::catalog::adapter::Launcher;
use crate::error::{AppError, AppResult};

pub struct PtyHandle {
    pub writer: Box<dyn Write + Send>,
    pub master: Box<dyn MasterPty + Send>,
    pub killer: Box<dyn ChildKiller + Send + Sync>,
}

pub fn size(cols: u16, rows: u16) -> PtySize {
    PtySize { rows: rows.max(2), cols: cols.max(20), pixel_width: 0, pixel_height: 0 }
}

fn pty_err(e: impl std::fmt::Display) -> AppError {
    AppError::Process(e.to_string())
}

/// Spawn `launcher + args` in a new pseudo-terminal. `on_data` gets output; `on_exit` gets the exit code
/// once the process ends. The caller owns the returned handle; dropping it closes the terminal.
pub fn spawn(
    launcher: &Launcher,
    args: &[String],
    pty_size: PtySize,
    mut on_data: impl FnMut(String) + Send + 'static,
    on_exit: impl FnOnce(Option<i32>) + Send + 'static,
) -> AppResult<PtyHandle> {
    let pair = native_pty_system().openpty(pty_size).map_err(pty_err)?;
    let mut cmd = CommandBuilder::new(&launcher.program);
    cmd.args(launcher.prefix_args.iter().chain(args.iter()));
    for (k, v) in &launcher.env {
        cmd.env(k, v);
    }
    if let Some(home) = dirs::home_dir() {
        cmd.cwd(home);
    }
    let mut child = pair.slave.spawn_command(cmd).map_err(pty_err)?;
    drop(pair.slave);
    let killer = child.clone_killer();
    let mut reader = pair.master.try_clone_reader().map_err(pty_err)?;
    let writer = pair.master.take_writer().map_err(pty_err)?;

    std::thread::spawn(move || {
        let mut buf = [0u8; 8192];
        let mut carry = Utf8Carry::default();
        loop {
            match reader.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    let text = carry.push(&buf[..n]);
                    if !text.is_empty() {
                        on_data(text);
                    }
                }
            }
        }
    });
    std::thread::spawn(move || {
        let code = child.wait().ok().map(|s| s.exit_code() as i32);
        on_exit(code);
    });
    Ok(PtyHandle { writer, master: pair.master, killer })
}
```

- [ ] **Step 3: Write `runner/mod.rs` with tests**

```rust
mod pty;
mod utf8;

use std::collections::HashMap;
use std::io::Write;
use std::path::PathBuf;
use std::sync::{mpsc, Arc, Mutex};
use std::time::Duration;

pub use pty::size;
use pty::PtyHandle;

use crate::catalog::adapter::Launcher;
use crate::error::{poisoned, AppResult};

type Runs = Arc<Mutex<HashMap<String, PtyHandle>>>;

#[derive(Default)]
pub struct Runner {
    runs: Runs,
    shell: Arc<Mutex<Option<PtyHandle>>>,
}

impl Runner {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn start_run(
        &self,
        run_id: &str,
        launcher: &Launcher,
        args: &[String],
        cols: u16,
        rows: u16,
        on_data: impl FnMut(String) + Send + 'static,
        on_exit: impl FnOnce(Option<i32>) + Send + 'static,
    ) -> AppResult<()> {
        let runs = Arc::clone(&self.runs);
        let id = run_id.to_string();
        let (ready_tx, ready_rx) = mpsc::channel::<()>();
        let handle = pty::spawn(launcher, args, size(cols, rows), on_data, move |code| {
            // Wait until the handle is registered, so a fast exit can't leak it.
            let _ = ready_rx.recv();
            // ConPTY flushes trailing output shortly after exit; dropping the handle ends the reader.
            std::thread::sleep(Duration::from_millis(150));
            if let Ok(mut r) = runs.lock() {
                r.remove(&id);
            }
            on_exit(code);
        })?;
        self.runs.lock().map_err(poisoned)?.insert(run_id.to_string(), handle);
        let _ = ready_tx.send(());
        Ok(())
    }

    pub fn write(&self, run_id: &str, data: &str) -> AppResult<()> {
        if let Some(h) = self.runs.lock().map_err(poisoned)?.get_mut(run_id) {
            h.writer.write_all(data.as_bytes())?;
        }
        Ok(())
    }

    pub fn resize(&self, run_id: &str, cols: u16, rows: u16) -> AppResult<()> {
        if let Some(h) = self.runs.lock().map_err(poisoned)?.get(run_id) {
            h.master.resize(size(cols, rows)).map_err(|e| crate::error::AppError::Process(e.to_string()))?;
        }
        Ok(())
    }

    /// Ctrl+C first; if the process is still alive after 3 seconds, kill it.
    pub fn cancel(&self, run_id: &str) -> AppResult<()> {
        self.write(run_id, "\u{3}")?;
        let runs = Arc::clone(&self.runs);
        let id = run_id.to_string();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_secs(3));
            if let Ok(mut r) = runs.lock() {
                if let Some(h) = r.get_mut(&id) {
                    let _ = h.killer.kill();
                }
            }
        });
        Ok(())
    }

    pub fn start_shell(
        &self,
        cols: u16,
        rows: u16,
        on_data: impl FnMut(String) + Send + 'static,
        on_exit: impl FnOnce() + Send + 'static,
    ) -> AppResult<()> {
        let mut guard = self.shell.lock().map_err(poisoned)?;
        if guard.is_some() {
            return Ok(());
        }
        let launcher = Launcher {
            program: PathBuf::from(r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe"),
            prefix_args: vec!["-NoLogo".into()],
            env: vec![],
        };
        let shell = Arc::clone(&self.shell);
        let handle = pty::spawn(&launcher, &[], size(cols, rows), on_data, move |_| {
            if let Ok(mut s) = shell.lock() {
                *s = None;
            }
            on_exit();
        })?;
        *guard = Some(handle);
        Ok(())
    }

    pub fn shell_write(&self, data: &str) -> AppResult<()> {
        if let Some(h) = self.shell.lock().map_err(poisoned)?.as_mut() {
            h.writer.write_all(data.as_bytes())?;
        }
        Ok(())
    }

    pub fn shell_resize(&self, cols: u16, rows: u16) -> AppResult<()> {
        if let Some(h) = self.shell.lock().map_err(poisoned)?.as_ref() {
            h.master.resize(size(cols, rows)).map_err(|e| crate::error::AppError::Process(e.to_string()))?;
        }
        Ok(())
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use std::sync::mpsc::channel;

    fn cmd() -> Launcher {
        Launcher { program: PathBuf::from(r"C:\Windows\System32\cmd.exe"), prefix_args: vec!["/d".into(), "/c".into()], env: vec![] }
    }

    #[test]
    fn runs_and_reports_output_and_exit() {
        let runner = Runner::new();
        let (out_tx, out_rx) = channel();
        let (exit_tx, exit_rx) = channel();
        runner
            .start_run("r1", &cmd(), &["echo".into(), "hello-bridge".into()], 80, 24, move |d| { let _ = out_tx.send(d); }, move |c| { let _ = exit_tx.send(c); })
            .unwrap();
        let code = exit_rx.recv_timeout(Duration::from_secs(10)).unwrap();
        assert_eq!(code, Some(0));
        let all: String = out_rx.try_iter().collect();
        assert!(all.contains("hello-bridge"), "output was {all:?}");
    }

    #[test]
    fn cancel_stops_a_long_command() {
        let runner = Runner::new();
        let (exit_tx, exit_rx) = channel();
        runner
            .start_run("r2", &cmd(), &["ping".into(), "-n".into(), "30".into(), "127.0.0.1".into()], 80, 24, |_| {}, move |c| { let _ = exit_tx.send(c); })
            .unwrap();
        std::thread::sleep(Duration::from_millis(500));
        runner.cancel("r2").unwrap();
        assert!(exit_rx.recv_timeout(Duration::from_secs(8)).is_ok(), "process did not stop");
    }
}
```

- [ ] **Step 4: Run runner tests**

Run: `cargo test --manifest-path src-tauri/Cargo.toml runner -- --test-threads=1` → Expected: PASS (4 tests). If `hello-bridge` is missing from the output, raise the 150 ms flush delay to 300 ms and note it in a comment.

- [ ] **Step 5: Add runner IPC**

Extend `src-tauri/src/ipc.rs`: add `pub runner: Arc<Runner>` to `AppState`, and append:
```rust
use std::time::Instant;

use serde::Serialize;
use tauri::{AppHandle, Emitter};

use crate::catalog::schema::Cli;
use crate::runner::Runner;

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct OutputEvent {
    run_id: String,
    data: String,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct ExitEvent {
    run_id: String,
    code: Option<i32>,
    duration_ms: u64,
}

#[derive(Serialize, Clone)]
struct ShellOutput {
    data: String,
}

#[tauri::command]
pub fn run_command(
    app: AppHandle,
    state: State<'_, AppState>,
    run_id: String,
    command_id: Option<String>,
    argv: Vec<String>,
    cols: u16,
    rows: u16,
) -> AppResult<()> {
    let cli = argv
        .first()
        .and_then(|p| Cli::from_program(p))
        .ok_or_else(|| AppError::Invalid("Only az and pac commands can run from Bridge.".into()))?;
    let launcher = state.catalog.launcher(cli).ok_or_else(|| AppError::CliMissing(cli.program().into()))?;
    let _ = command_id; // used for redaction once history lands (Task 9)
    let started = Instant::now();
    let (out_app, out_id) = (app.clone(), run_id.clone());
    let (exit_app, exit_id) = (app.clone(), run_id.clone());
    state.runner.start_run(
        &run_id,
        &launcher,
        &argv[1..],
        cols,
        rows,
        move |data| {
            let _ = out_app.emit("runner://output", OutputEvent { run_id: out_id.clone(), data });
        },
        move |code| {
            let duration_ms = started.elapsed().as_millis() as u64;
            let _ = exit_app.emit("runner://exit", ExitEvent { run_id: exit_id, code, duration_ms });
        },
    )
}

#[tauri::command]
pub fn run_write(state: State<'_, AppState>, run_id: String, data: String) -> AppResult<()> {
    state.runner.write(&run_id, &data)
}

#[tauri::command]
pub fn run_resize(state: State<'_, AppState>, run_id: String, cols: u16, rows: u16) -> AppResult<()> {
    state.runner.resize(&run_id, cols, rows)
}

#[tauri::command]
pub fn cancel_run(state: State<'_, AppState>, run_id: String) -> AppResult<()> {
    state.runner.cancel(&run_id)
}

#[tauri::command]
pub fn shell_start(app: AppHandle, state: State<'_, AppState>, cols: u16, rows: u16) -> AppResult<()> {
    let out = app.clone();
    state.runner.start_shell(
        cols,
        rows,
        move |data| {
            let _ = out.emit("shell://output", ShellOutput { data });
        },
        move || {
            let _ = app.emit("shell://exit", ());
        },
    )
}

#[tauri::command]
pub fn shell_write(state: State<'_, AppState>, data: String) -> AppResult<()> {
    state.runner.shell_write(&data)
}

#[tauri::command]
pub fn shell_resize(state: State<'_, AppState>, cols: u16, rows: u16) -> AppResult<()> {
    state.runner.shell_resize(cols, rows)
}
```
In `lib.rs`: add `pub mod runner;`, construct `let runner = Arc::new(runner::Runner::new());` in `setup`, use `app.manage(ipc::AppState { catalog, runner })`, and add the seven new commands to `generate_handler!`.

- [ ] **Step 6: Clippy and commit**

Clippy will flag `start_run` for too many arguments. Add `#[allow(clippy::too_many_arguments)] // mirrors the IPC payload` above it and above `ipc::run_command`.
```powershell
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
git add -A
git commit -m "feat(runner): PTY runs with cancel, persistent PowerShell session" -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 9: History (SQLite) recorded on every run

**Files:**
- Create: `src-tauri/src/history.rs`
- Modify: `src-tauri/src/lib.rs`, `src-tauri/src/ipc.rs`, `src/lib/schema.ts`

**Interfaces:**
- Consumes: `redact::redact`, `CatalogService::command`.
- Produces: `history::{History, HistoryEntry, NewEntry}`; `History::open(&Path)`, `History::in_memory()`, `.record(NewEntry) -> AppResult<i64>`, `.list(query: Option<&str>, limit: i64) -> AppResult<Vec<HistoryEntry>>`; Tauri command `list_history(query: Option<String>, limit: i64)`; TS type `HistoryEntry`.

- [ ] **Step 1: Write `history.rs` with failing tests**

```rust
use std::path::Path;

use serde::Serialize;
use sqlx::sqlite::{SqliteConnectOptions, SqlitePool, SqlitePoolOptions};
use sqlx::Row;

use crate::error::AppResult;

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HistoryEntry {
    pub id: i64,
    pub ts: i64,
    pub cli: String,
    pub command_id: Option<String>,
    pub argv: Vec<String>,
    pub context: serde_json::Value,
    pub exit_code: Option<i32>,
    pub duration_ms: i64,
}

#[derive(Debug, Clone)]
pub struct NewEntry {
    pub ts: i64,
    pub cli: String,
    pub command_id: Option<String>,
    /// Must already be redacted.
    pub argv: Vec<String>,
    pub context: serde_json::Value,
    pub exit_code: Option<i32>,
    pub duration_ms: i64,
}

#[derive(Clone)]
pub struct History {
    pool: SqlitePool,
}

impl History {
    pub async fn open(path: &Path) -> AppResult<Self> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        // filename() avoids URL-parsing a Windows path like C:\Users\...
        let opts = SqliteConnectOptions::new().filename(path).create_if_missing(true);
        let pool = SqlitePoolOptions::new().max_connections(4).connect_with(opts).await?;
        Self::migrate(pool).await
    }

    pub async fn in_memory() -> AppResult<Self> {
        // One connection, or each connection would get its own empty in-memory DB.
        let pool = SqlitePoolOptions::new().max_connections(1).connect("sqlite::memory:").await?;
        Self::migrate(pool).await
    }

    async fn migrate(pool: SqlitePool) -> AppResult<Self> {
        sqlx::query(
            "CREATE TABLE IF NOT EXISTS history (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                ts INTEGER NOT NULL,
                cli TEXT NOT NULL,
                command_id TEXT,
                argv TEXT NOT NULL,
                context TEXT NOT NULL,
                exit_code INTEGER,
                duration_ms INTEGER NOT NULL
            )",
        )
        .execute(&pool)
        .await?;
        sqlx::query("CREATE INDEX IF NOT EXISTS history_ts ON history (ts DESC)").execute(&pool).await?;
        Ok(History { pool })
    }

    pub async fn record(&self, e: NewEntry) -> AppResult<i64> {
        let result = sqlx::query(
            "INSERT INTO history (ts, cli, command_id, argv, context, exit_code, duration_ms) VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(e.ts)
        .bind(&e.cli)
        .bind(&e.command_id)
        .bind(serde_json::to_string(&e.argv)?)
        .bind(e.context.to_string())
        .bind(e.exit_code)
        .bind(e.duration_ms)
        .execute(&self.pool)
        .await?;
        Ok(result.last_insert_rowid())
    }

    pub async fn list(&self, query: Option<&str>, limit: i64) -> AppResult<Vec<HistoryEntry>> {
        let pattern = format!("%{}%", query.unwrap_or("").replace('%', "\\%").replace('_', "\\_"));
        let rows = sqlx::query(
            "SELECT id, ts, cli, command_id, argv, context, exit_code, duration_ms FROM history
             WHERE argv LIKE ? ESCAPE '\\' ORDER BY ts DESC, id DESC LIMIT ?",
        )
        .bind(pattern)
        .bind(limit)
        .fetch_all(&self.pool)
        .await?;
        rows.into_iter()
            .map(|r| {
                Ok(HistoryEntry {
                    id: r.try_get("id")?,
                    ts: r.try_get("ts")?,
                    cli: r.try_get("cli")?,
                    command_id: r.try_get("command_id")?,
                    argv: serde_json::from_str(&r.try_get::<String, _>("argv")?)?,
                    context: serde_json::from_str(&r.try_get::<String, _>("context")?)?,
                    exit_code: r.try_get("exit_code")?,
                    duration_ms: r.try_get("duration_ms")?,
                })
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(ts: i64, argv: &[&str]) -> NewEntry {
        NewEntry {
            ts,
            cli: "az".into(),
            command_id: Some("az group list".into()),
            argv: argv.iter().map(|s| s.to_string()).collect(),
            context: serde_json::json!({ "subscription": "Prod-01" }),
            exit_code: Some(0),
            duration_ms: 1200,
        }
    }

    #[tokio::test]
    async fn records_and_lists_newest_first() {
        let h = History::in_memory().await.unwrap();
        h.record(entry(1, &["az", "group", "list"])).await.unwrap();
        h.record(entry(2, &["az", "keyvault", "secret", "set", "--value", "***"])).await.unwrap();
        let all = h.list(None, 10).await.unwrap();
        assert_eq!(all.len(), 2);
        assert_eq!(all[0].ts, 2);
        assert_eq!(all[0].argv.last().unwrap(), "***");
        assert_eq!(all[1].context["subscription"], "Prod-01");
    }

    #[tokio::test]
    async fn filters_by_text_and_limits() {
        let h = History::in_memory().await.unwrap();
        for i in 0..5 {
            h.record(entry(i, &["az", "group", "list"])).await.unwrap();
        }
        h.record(entry(9, &["pac", "env", "list"])).await.unwrap();
        assert_eq!(h.list(Some("pac"), 10).await.unwrap().len(), 1);
        assert_eq!(h.list(None, 3).await.unwrap().len(), 3);
        assert_eq!(h.list(Some("100%"), 10).await.unwrap().len(), 0);
    }
}
```
Add `tokio = { version = "1", features = ["rt-multi-thread", "macros", "sync", "time"] }` to `[dev-dependencies]` too (needed for `#[tokio::test]`; it's already a dependency, so just confirm the `macros` feature is on).

- [ ] **Step 2: Run tests**

Run: `cargo test --manifest-path src-tauri/Cargo.toml history` → Expected: PASS (2 tests).

- [ ] **Step 3: Record on run exit, expose `list_history`**

In `ipc.rs`: add `pub history: crate::history::History` to `AppState`, add `use crate::history::NewEntry;`, and replace the body of `run_command` from `let _ = command_id;` to the end of the function with:
```rust
    let schema = command_id.as_deref().and_then(|id| state.catalog.command(id));
    // Built before the run so a spawn failure is recorded too. Only redacted argv is stored.
    let base = NewEntry {
        ts: crate::catalog::cache::now_ms() as i64,
        cli: cli.program().into(),
        command_id,
        argv: crate::redact::redact(&argv, schema.as_ref()),
        context: serde_json::json!({}),
        exit_code: None,
        duration_ms: 0,
    };
    let started = Instant::now();
    let (out_app, out_id) = (app.clone(), run_id.clone());
    let (exit_app, exit_id) = (app.clone(), run_id.clone());
    let history = state.history.clone();
    let on_exit_entry = base.clone();
    let spawned = state.runner.start_run(
        &run_id,
        &launcher,
        &argv[1..],
        cols,
        rows,
        move |data| {
            let _ = out_app.emit("runner://output", OutputEvent { run_id: out_id.clone(), data });
        },
        move |code| {
            let duration_ms = started.elapsed().as_millis() as u64;
            let _ = exit_app.emit("runner://exit", ExitEvent { run_id: exit_id, code, duration_ms });
            let entry = NewEntry { exit_code: code, duration_ms: duration_ms as i64, ..on_exit_entry };
            tauri::async_runtime::spawn(async move {
                let _ = history.record(entry).await;
            });
        },
    );
    if let Err(err) = spawned {
        let history = state.history.clone();
        let entry = NewEntry { exit_code: Some(-1), ..base };
        tauri::async_runtime::spawn(async move {
            let _ = history.record(entry).await;
        });
        return Err(err);
    }
    Ok(())
}
```

Add:
```rust
#[tauri::command]
pub async fn list_history(state: State<'_, AppState>, query: Option<String>, limit: i64) -> AppResult<Vec<crate::history::HistoryEntry>> {
    state.history.list(query.as_deref().filter(|q| !q.is_empty()), limit.clamp(1, 500)).await
}
```
In `lib.rs`: `pub mod history;`, and in `setup`:
```rust
let history = tauri::async_runtime::block_on(history::History::open(&paths::bridge_home().join("history.db")))?;
```
Pass it into `AppState`, and register `ipc::list_history`.

Append to `src/lib/schema.ts`:
```ts
export type HistoryEntry = {
  id: number;
  ts: number;
  cli: Cli;
  commandId: string | null;
  argv: string[];
  context: Record<string, unknown>;
  exitCode: number | null;
  durationMs: number;
};
```

- [ ] **Step 4: Build, test, commit**

```powershell
cargo test --manifest-path src-tauri/Cargo.toml
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
git add -A
git commit -m "feat(history): SQLite history recorded with redacted argv on every run" -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 10: Contexts (az account and pac auth)

**Files:**
- Create: `src-tauri/src/contexts/mod.rs`, `src-tauri/src/contexts/az.rs`, `src-tauri/src/contexts/pac.rs`, `tests/fixtures/contexts/az-account-show.json`, `tests/fixtures/contexts/az-account-list.json`, `tests/fixtures/contexts/pac-auth-list.txt`, `tests/fixtures/contexts/pac-env-who.txt`
- Modify: `src-tauri/src/lib.rs`, `src-tauri/src/ipc.rs`, `src/lib/schema.ts`

**Interfaces:**
- Consumes: `run_capture`, `CatalogService::launcher`.
- Produces:
  - `contexts::{AppContext, AzState, PacState, Subscription, PacProfile, Contexts}`; `Contexts::new()`, `.snapshot() -> serde_json::Value`, `.remember(&AppContext)`
  - `contexts::az::{parse_account(&str) -> AppResult<AzState>, parse_subscriptions(&str) -> AppResult<Vec<Subscription>>, state(Option<&Launcher>) -> AzState}`
  - `contexts::pac::{parse_auth_list(&str) -> Vec<PacProfile>, parse_env_who(&str) -> (Option<String>, Option<String>), state(Option<&Launcher>) -> PacState}`
  - Tauri commands `get_context`, `list_subscriptions`, `set_subscription(id)`, `list_pac_profiles`, `select_pac_profile(index)`, `select_environment(environment)`
  - TS types `AzState`, `PacState`, `AppContext`, `Subscription`, `PacProfile`

- [ ] **Step 1: Write the fixtures**

`tests/fixtures/contexts/az-account-show.json`:
```json
{
  "environmentName": "AzureCloud",
  "homeTenantId": "6f1c2d8e-0000-4a7b-9c1d-2e3f4a5b6c7d",
  "id": "a4b8c2d0-1111-4e5f-8a9b-0c1d2e3f4a5b",
  "isDefault": true,
  "managedByTenants": [],
  "name": "Northwind-Prod-01",
  "state": "Enabled",
  "tenantDefaultDomain": "northwindtraders.onmicrosoft.com",
  "tenantDisplayName": "Northwind Traders",
  "tenantId": "6f1c2d8e-0000-4a7b-9c1d-2e3f4a5b6c7d",
  "user": { "name": "ines.okafor@northwindtraders.com", "type": "user" }
}
```
`tests/fixtures/contexts/az-account-list.json`:
```json
[
  { "id": "a4b8c2d0-1111-4e5f-8a9b-0c1d2e3f4a5b", "name": "Northwind-Prod-01", "tenantId": "6f1c2d8e-0000-4a7b-9c1d-2e3f4a5b6c7d", "isDefault": true, "state": "Enabled", "user": { "name": "ines.okafor@northwindtraders.com", "type": "user" } },
  { "id": "b7d1e3f5-2222-4a6b-9c8d-1e2f3a4b5c6d", "name": "Northwind-Dev", "tenantId": "6f1c2d8e-0000-4a7b-9c1d-2e3f4a5b6c7d", "isDefault": false, "state": "Enabled", "user": { "name": "ines.okafor@northwindtraders.com", "type": "user" } }
]
```
`tests/fixtures/contexts/pac-auth-list.txt` (shape of `pac auth list` on pac 2.x; re-record from real output after your first `pac auth create`, keeping the test assertions valid):
```text
Index Active Kind      Name        User                                Cloud  Type Environment            Environment Url
[1]          UNIVERSAL dev         ines.okafor@northwindtraders.com    Public User Northwind Dev          https://northwind-dev.crm.dynamics.com/
[2]   *      UNIVERSAL prod        ines.okafor@northwindtraders.com    Public User Northwind (default)    https://northwind.crm.dynamics.com/
```
`tests/fixtures/contexts/pac-env-who.txt`:
```text
Connected as ines.okafor@northwindtraders.com
Connected to... Northwind (default)
Organization Information
  Org ID:                     3c7e9a1b-3333-4d5e-8f9a-0b1c2d3e4f5a
  Unique Name:                unq3c7e9a1b
  Friendly Name:              Northwind (default)
  Org URL:                    https://northwind.crm.dynamics.com/
  User ID:                    Ines Okafor (9d8c7b6a-4444-4e3f-2a1b-0c9d8e7f6a5b)
  Environment ID:             0f1e2d3c-5555-4b6a-9c8d-7e6f5a4b3c2d
```

- [ ] **Step 2: Write `contexts/mod.rs`, `az.rs`, `pac.rs` with failing tests**

`src-tauri/src/contexts/mod.rs`:
```rust
pub mod az;
pub mod pac;

use std::sync::Mutex;

use serde::Serialize;

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(tag = "state", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum AzState {
    Missing,
    SignedOut,
    SignedIn { tenant_id: String, tenant_name: Option<String>, subscription_id: String, subscription_name: String, user: String },
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(tag = "state", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum PacState {
    Missing,
    SignedOut,
    SignedIn { profile_name: Option<String>, user: String, environment_name: Option<String>, environment_url: Option<String> },
}

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct AppContext {
    pub az: AzState,
    pub pac: PacState,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Subscription {
    pub id: String,
    pub name: String,
    pub tenant_id: String,
    pub is_default: bool,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PacProfile {
    pub index: u32,
    pub active: bool,
    pub name: Option<String>,
    pub user: String,
    pub cloud: Option<String>,
    pub environment_name: Option<String>,
    pub environment_url: Option<String>,
}

/// Remembers the last context the UI saw, so history rows can say where a command ran.
#[derive(Default)]
pub struct Contexts {
    last: Mutex<Option<AppContext>>,
}

impl Contexts {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn remember(&self, ctx: &AppContext) {
        if let Ok(mut l) = self.last.lock() {
            *l = Some(ctx.clone());
        }
    }

    pub fn snapshot(&self) -> serde_json::Value {
        let Ok(l) = self.last.lock() else { return serde_json::json!({}) };
        let Some(ctx) = l.as_ref() else { return serde_json::json!({}) };
        let mut out = serde_json::Map::new();
        if let AzState::SignedIn { tenant_name, tenant_id, subscription_name, .. } = &ctx.az {
            out.insert("tenant".into(), tenant_name.clone().unwrap_or_else(|| tenant_id.clone()).into());
            out.insert("subscription".into(), subscription_name.clone().into());
        }
        if let PacState::SignedIn { environment_name: Some(env), .. } = &ctx.pac {
            out.insert("environment".into(), env.clone().into());
        }
        serde_json::Value::Object(out)
    }
}
```

`src-tauri/src/contexts/az.rs`:
```rust
use serde::Deserialize;

use super::{AzState, Subscription};
use crate::catalog::adapter::{run_capture, Launcher};
use crate::error::{AppError, AppResult};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Account {
    id: String,
    name: String,
    tenant_id: String,
    tenant_display_name: Option<String>,
    #[serde(default)]
    is_default: bool,
    user: Option<User>,
}

#[derive(Deserialize)]
struct User {
    name: String,
}

pub fn parse_account(json: &str) -> AppResult<AzState> {
    let a: Account = serde_json::from_str(json)?;
    Ok(AzState::SignedIn {
        tenant_id: a.tenant_id,
        tenant_name: a.tenant_display_name.filter(|n| !n.is_empty()),
        subscription_id: a.id,
        subscription_name: a.name,
        user: a.user.map(|u| u.name).unwrap_or_default(),
    })
}

pub fn parse_subscriptions(json: &str) -> AppResult<Vec<Subscription>> {
    let list: Vec<Account> = serde_json::from_str(json)?;
    Ok(list.into_iter().map(|a| Subscription { id: a.id, name: a.name, tenant_id: a.tenant_id, is_default: a.is_default }).collect())
}

fn az(launcher: &Launcher, args: &[&str]) -> AppResult<(i32, String, String)> {
    let mut full = launcher.prefix_args.clone();
    full.extend(args.iter().map(|s| s.to_string()));
    run_capture(&launcher.program, &full, &launcher.env)
}

pub fn state(launcher: Option<&Launcher>) -> AzState {
    let Some(l) = launcher else { return AzState::Missing };
    match az(l, &["account", "show", "-o", "json", "--only-show-errors"]) {
        Ok((0, out, _)) => parse_account(&out).unwrap_or(AzState::SignedOut),
        _ => AzState::SignedOut,
    }
}

pub fn list(launcher: &Launcher) -> AppResult<Vec<Subscription>> {
    let (code, out, err) = az(launcher, &["account", "list", "-o", "json", "--only-show-errors"])?;
    if code != 0 {
        return Err(AppError::Process(err.trim().to_string()));
    }
    parse_subscriptions(&out)
}

pub fn set(launcher: &Launcher, id: &str) -> AppResult<()> {
    let (code, _, err) = az(launcher, &["account", "set", "--subscription", id, "--only-show-errors"])?;
    if code != 0 {
        return Err(AppError::Process(err.trim().to_string()));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::paths::fixtures_dir;

    fn fixture(name: &str) -> String {
        std::fs::read_to_string(fixtures_dir().join("contexts").join(name)).unwrap()
    }

    #[test]
    fn parses_account_show() {
        let AzState::SignedIn { tenant_name, subscription_name, user, .. } = parse_account(&fixture("az-account-show.json")).unwrap() else {
            panic!("expected signed in")
        };
        assert_eq!(tenant_name.as_deref(), Some("Northwind Traders"));
        assert_eq!(subscription_name, "Northwind-Prod-01");
        assert_eq!(user, "ines.okafor@northwindtraders.com");
    }

    #[test]
    fn parses_account_list() {
        let subs = parse_subscriptions(&fixture("az-account-list.json")).unwrap();
        assert_eq!(subs.len(), 2);
        assert!(subs[0].is_default);
        assert_eq!(subs[1].name, "Northwind-Dev");
    }
}
```

`src-tauri/src/contexts/pac.rs`:
```rust
use super::{PacProfile, PacState};
use crate::catalog::adapter::{run_capture, Launcher};
use crate::error::{AppError, AppResult};

const COLUMNS: [&str; 9] = ["Index", "Active", "Kind", "Name", "User", "Cloud", "Type", "Environment", "Environment Url"];

/// `pac auth list` prints a fixed-width table. Columns are sliced by header offsets,
/// because empty cells make whitespace splitting unreliable.
pub fn parse_auth_list(text: &str) -> Vec<PacProfile> {
    let mut lines = text.lines().skip_while(|l| !l.trim_start().starts_with("Index"));
    let Some(header) = lines.next() else { return vec![] };
    let mut starts: Vec<(usize, &str)> = Vec::new();
    let mut from = 0;
    for col in COLUMNS {
        // "Environment" also prefixes "Environment Url", so search after the previous column.
        match header[from..].find(col) {
            Some(pos) => {
                starts.push((from + pos, col));
                from += pos + col.len();
            }
            None => return vec![],
        }
    }
    let cell = |line: &str, i: usize| -> Option<String> {
        let start = starts[i].0;
        let end = starts.get(i + 1).map(|s| s.0).unwrap_or(line.len());
        line.get(start.min(line.len())..end.min(line.len())).map(str::trim).filter(|s| !s.is_empty()).map(String::from)
    };
    lines
        .filter(|l| l.trim_start().starts_with('['))
        .filter_map(|l| {
            let index = cell(l, 0)?.trim_matches(|c| c == '[' || c == ']').parse().ok()?;
            Some(PacProfile {
                index,
                active: cell(l, 1).is_some_and(|a| a == "*"),
                name: cell(l, 3),
                user: cell(l, 4).unwrap_or_default(),
                cloud: cell(l, 5),
                environment_name: cell(l, 7),
                environment_url: cell(l, 8),
            })
        })
        .collect()
}

/// (Friendly name, Org URL) from `pac env who`.
pub fn parse_env_who(text: &str) -> (Option<String>, Option<String>) {
    let value = |key: &str| {
        text.lines()
            .find_map(|l| l.trim().strip_prefix(key).map(|v| v.trim().to_string()))
            .filter(|v| !v.is_empty())
    };
    (value("Friendly Name:"), value("Org URL:"))
}

fn pac(launcher: &Launcher, args: &[&str]) -> AppResult<(i32, String, String)> {
    let args: Vec<String> = args.iter().map(|s| s.to_string()).collect();
    run_capture(&launcher.program, &args, &launcher.env)
}

pub fn profiles(launcher: &Launcher) -> AppResult<Vec<PacProfile>> {
    let (_, out, _) = pac(launcher, &["auth", "list"])?;
    Ok(parse_auth_list(&out))
}

pub fn state(launcher: Option<&Launcher>) -> PacState {
    let Some(l) = launcher else { return PacState::Missing };
    let Ok(list) = profiles(l) else { return PacState::SignedOut };
    let Some(active) = list.into_iter().find(|p| p.active) else { return PacState::SignedOut };
    let (who_name, who_url) = match pac(l, &["env", "who"]) {
        Ok((0, out, _)) => parse_env_who(&out),
        _ => (None, None),
    };
    PacState::SignedIn {
        profile_name: active.name,
        user: active.user,
        environment_name: who_name.or(active.environment_name),
        environment_url: who_url.or(active.environment_url),
    }
}

pub fn select_profile(launcher: &Launcher, index: u32) -> AppResult<()> {
    let idx = index.to_string();
    let (code, out, err) = pac(launcher, &["auth", "select", "--index", &idx])?;
    if code != 0 {
        return Err(AppError::Process(if err.trim().is_empty() { out } else { err }.trim().to_string()));
    }
    Ok(())
}

pub fn select_environment(launcher: &Launcher, environment: &str) -> AppResult<()> {
    let (code, out, err) = pac(launcher, &["env", "select", "--environment", environment])?;
    if code != 0 {
        return Err(AppError::Process(if err.trim().is_empty() { out } else { err }.trim().to_string()));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::paths::fixtures_dir;

    fn fixture(name: &str) -> String {
        std::fs::read_to_string(fixtures_dir().join("contexts").join(name)).unwrap()
    }

    #[test]
    fn parses_auth_table() {
        let p = parse_auth_list(&fixture("pac-auth-list.txt"));
        assert_eq!(p.len(), 2);
        assert!(!p[0].active);
        assert!(p[1].active);
        assert_eq!(p[1].index, 2);
        assert_eq!(p[1].name.as_deref(), Some("prod"));
        assert_eq!(p[1].environment_name.as_deref(), Some("Northwind (default)"));
        assert_eq!(p[1].environment_url.as_deref(), Some("https://northwind.crm.dynamics.com/"));
    }

    #[test]
    fn no_profiles_message_is_empty() {
        assert!(parse_auth_list("No profiles were found on this computer. Please run 'pac auth create' to create one.").is_empty());
    }

    #[test]
    fn parses_env_who() {
        let (name, url) = parse_env_who(&fixture("pac-env-who.txt"));
        assert_eq!(name.as_deref(), Some("Northwind (default)"));
        assert_eq!(url.as_deref(), Some("https://northwind.crm.dynamics.com/"));
    }
}
```

- [ ] **Step 3: Run tests**

Run: `cargo test --manifest-path src-tauri/Cargo.toml contexts` → Expected: PASS (5 tests).

- [ ] **Step 4: Add the context IPC and use the snapshot in history**

In `ipc.rs` add `pub contexts: Arc<crate::contexts::Contexts>` to `AppState`, replace `context: serde_json::json!({}),` in `run_command` with `context: state.contexts.snapshot(),`, and append:
```rust
use crate::contexts::{self, AppContext, PacProfile, Subscription};

fn launcher_for(state: &AppState, cli: Cli) -> AppResult<crate::catalog::adapter::Launcher> {
    state.catalog.launcher(cli).ok_or_else(|| AppError::CliMissing(cli.program().into()))
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> AppResult<T> + Send + 'static) -> AppResult<T> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| AppError::Process(e.to_string()))?
}

#[tauri::command]
pub async fn get_context(state: State<'_, AppState>) -> AppResult<AppContext> {
    let az = state.catalog.launcher(Cli::Az);
    let pac = state.catalog.launcher(Cli::Pac);
    let az_task = tauri::async_runtime::spawn_blocking(move || contexts::az::state(az.as_ref()));
    let pac_task = tauri::async_runtime::spawn_blocking(move || contexts::pac::state(pac.as_ref()));
    let ctx = AppContext {
        az: az_task.await.map_err(|e| AppError::Process(e.to_string()))?,
        pac: pac_task.await.map_err(|e| AppError::Process(e.to_string()))?,
    };
    state.contexts.remember(&ctx);
    Ok(ctx)
}

#[tauri::command]
pub async fn list_subscriptions(state: State<'_, AppState>) -> AppResult<Vec<Subscription>> {
    let l = launcher_for(&state, Cli::Az)?;
    blocking(move || contexts::az::list(&l)).await
}

#[tauri::command]
pub async fn set_subscription(state: State<'_, AppState>, id: String) -> AppResult<()> {
    let l = launcher_for(&state, Cli::Az)?;
    blocking(move || contexts::az::set(&l, &id)).await
}

#[tauri::command]
pub async fn list_pac_profiles(state: State<'_, AppState>) -> AppResult<Vec<PacProfile>> {
    let l = launcher_for(&state, Cli::Pac)?;
    blocking(move || contexts::pac::profiles(&l)).await
}

#[tauri::command]
pub async fn select_pac_profile(state: State<'_, AppState>, index: u32) -> AppResult<()> {
    let l = launcher_for(&state, Cli::Pac)?;
    blocking(move || contexts::pac::select_profile(&l, index)).await
}

#[tauri::command]
pub async fn select_environment(state: State<'_, AppState>, environment: String) -> AppResult<()> {
    let l = launcher_for(&state, Cli::Pac)?;
    blocking(move || contexts::pac::select_environment(&l, &environment)).await
}
```
In `lib.rs`: `pub mod contexts;`, create `Arc::new(contexts::Contexts::new())` in `setup`, add it to `AppState`, and register the six commands.

The launcher only exists after `refresh` has located the CLI. Startup ordering therefore matters: `get_context` called before then would report `Missing`. Fix it by making `CatalogService::launcher` fall back to locating directly. In `service.rs` replace `launcher` with:
```rust
    pub fn launcher(&self, cli: Cli) -> Option<Launcher> {
        let cached = self.entries.read().ok()?.get(&cli)?.launcher.clone();
        cached.or_else(|| self.adapters.iter().find(|a| a.cli() == cli)?.locate())
    }
```

Append to `src/lib/schema.ts`:
```ts
export type AzState =
  | { state: "missing" }
  | { state: "signedOut" }
  | { state: "signedIn"; tenantId: string; tenantName: string | null; subscriptionId: string; subscriptionName: string; user: string };
export type PacState =
  | { state: "missing" }
  | { state: "signedOut" }
  | { state: "signedIn"; profileName: string | null; user: string; environmentName: string | null; environmentUrl: string | null };
export type AppContext = { az: AzState; pac: PacState };
export type Subscription = { id: string; name: string; tenantId: string; isDefault: boolean };
export type PacProfile = {
  index: number; active: boolean; name: string | null; user: string; cloud: string | null;
  environmentName: string | null; environmentUrl: string | null;
};
```

- [ ] **Step 5: Test, clippy, commit**

```powershell
cargo test --manifest-path src-tauri/Cargo.toml
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
git add -A
git commit -m "feat(contexts): read and switch az subscription and pac profile/environment" -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 11: Typed IPC, store and the app shell (layout, shortcuts, empty states)

**Files:**
- Create: `src/lib/ipc.ts`, `src/lib/store.ts`, `src/lib/store.test.ts`, `src/features/form/FormPane.tsx`, `src/features/terminal/terminalBus.ts`, `src/features/terminal/runInTerminal.ts`, `src/App.test.tsx` (rewrite)
- Modify: `src/App.tsx`

**Interfaces:**
- Consumes: all Rust commands and events; types in `schema.ts`; `FormValues`.
- Produces:
  - `ipc` object (methods listed in code) and `events` object (`onRunOutput`, `onRunExit`, `onShellOutput`, `onShellExit`, `onCatalogUpdated`), each returning `Promise<() => void>`.
  - `useBridge` Zustand store: `command`, `values`, `run`, `paletteOpen`, `selectCommand(cmd, values?)`, `clearCommand()`, `setValue(name, value)`, `setPaletteOpen(open)`, `startRun(run)`, `finishRun(runId, code, durationMs)`, `failRun(runId, message)`.
  - `type RunState = { runId: string; display: string; commandId: string | null; startedAt: number; status: "running" | "done" | "failed"; exitCode?: number | null; durationMs?: number; error?: string }`.
  - `terminalBus` (`attach`, `detach`, `write`, `size`, `focus`, `input`, `resized`) and `runInTerminal(argv, display, opts?: { commandId?: string | null; afterExit?: () => void })`, `handleRunExit(runId, code, durationMs)`.

- [ ] **Step 1: Write `src/lib/ipc.ts`**

```ts
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type {
  AppContext, CatalogStatus, CommandSchema, HistoryEntry, IndexEntry, PacProfile, Subscription,
} from "./schema";

export type Unlisten = () => void;

export const ipc = {
  searchIndex: () => invoke<IndexEntry[]>("search_index"),
  getCommand: (id: string) => invoke<CommandSchema>("get_command", { id }),
  catalogStatus: () => invoke<CatalogStatus[]>("catalog_status"),

  runCommand: (runId: string, commandId: string | null, argv: string[], cols: number, rows: number) =>
    invoke<void>("run_command", { runId, commandId, argv, cols, rows }),
  runWrite: (runId: string, data: string) => invoke<void>("run_write", { runId, data }),
  runResize: (runId: string, cols: number, rows: number) => invoke<void>("run_resize", { runId, cols, rows }),
  cancelRun: (runId: string) => invoke<void>("cancel_run", { runId }),

  shellStart: (cols: number, rows: number) => invoke<void>("shell_start", { cols, rows }),
  shellWrite: (data: string) => invoke<void>("shell_write", { data }),
  shellResize: (cols: number, rows: number) => invoke<void>("shell_resize", { cols, rows }),

  listHistory: (query: string | null, limit: number) => invoke<HistoryEntry[]>("list_history", { query, limit }),

  getContext: () => invoke<AppContext>("get_context"),
  listSubscriptions: () => invoke<Subscription[]>("list_subscriptions"),
  setSubscription: (id: string) => invoke<void>("set_subscription", { id }),
  listPacProfiles: () => invoke<PacProfile[]>("list_pac_profiles"),
  selectPacProfile: (index: number) => invoke<void>("select_pac_profile", { index }),
  selectEnvironment: (environment: string) => invoke<void>("select_environment", { environment }),
};

export type RunOutput = { runId: string; data: string };
export type RunExit = { runId: string; code: number | null; durationMs: number };

export const events = {
  onRunOutput: (cb: (p: RunOutput) => void): Promise<Unlisten> => listen<RunOutput>("runner://output", (e) => cb(e.payload)),
  onRunExit: (cb: (p: RunExit) => void): Promise<Unlisten> => listen<RunExit>("runner://exit", (e) => cb(e.payload)),
  onShellOutput: (cb: (p: { data: string }) => void): Promise<Unlisten> =>
    listen<{ data: string }>("shell://output", (e) => cb(e.payload)),
  onShellExit: (cb: () => void): Promise<Unlisten> => listen("shell://exit", () => cb()),
  onCatalogUpdated: (cb: (s: CatalogStatus[]) => void): Promise<Unlisten> =>
    listen<CatalogStatus[]>("catalog://updated", (e) => cb(e.payload)),
};
```

- [ ] **Step 2: Write the store test, then the store**

`src/lib/store.test.ts`:
```ts
import fixture from "../../tests/fixtures/catalog/keyvault-secret-set.json";
import type { CommandSchema } from "./schema";
import { useBridge } from "./store";

const schema = fixture as CommandSchema;

beforeEach(() => useBridge.setState(useBridge.getInitialState()));

test("selecting a command seeds defaults and closes the palette", () => {
  useBridge.getState().setPaletteOpen(true);
  useBridge.getState().selectCommand({ ...schema, params: [{ ...schema.params[0]!, default: "x" }] });
  expect(useBridge.getState().values).toEqual({ "--name": "x" });
  expect(useBridge.getState().paletteOpen).toBe(false);
});

test("explicit values win over defaults", () => {
  useBridge.getState().selectCommand(schema, { "--name": "s1" });
  expect(useBridge.getState().values).toEqual({ "--name": "s1" });
});

test("run lifecycle", () => {
  const s = useBridge.getState();
  s.startRun({ runId: "r1", display: "az group list", commandId: "az group list", startedAt: 1, status: "running" });
  s.finishRun("other", 0, 10);
  expect(useBridge.getState().run?.status).toBe("running");
  s.finishRun("r1", 1, 2300);
  expect(useBridge.getState().run).toMatchObject({ status: "done", exitCode: 1, durationMs: 2300 });
});
```

`src/lib/store.ts`:
```ts
import { create } from "zustand";
import type { FormValue, FormValues } from "./argv";
import type { CommandSchema } from "./schema";

export type RunState = {
  runId: string;
  display: string;
  commandId: string | null;
  startedAt: number;
  status: "running" | "done" | "failed";
  exitCode?: number | null;
  durationMs?: number;
  error?: string;
};

type BridgeState = {
  command: CommandSchema | null;
  values: FormValues;
  run: RunState | null;
  paletteOpen: boolean;
  selectCommand: (command: CommandSchema, values?: FormValues) => void;
  clearCommand: () => void;
  setValue: (name: string, value: FormValue) => void;
  setPaletteOpen: (open: boolean) => void;
  startRun: (run: RunState) => void;
  finishRun: (runId: string, exitCode: number | null, durationMs: number) => void;
  failRun: (runId: string, error: string) => void;
};

function defaults(command: CommandSchema): FormValues {
  const out: FormValues = {};
  for (const p of command.params) {
    if (typeof p.default === "string" || typeof p.default === "boolean") out[p.name] = p.default;
    else if (typeof p.default === "number") out[p.name] = String(p.default);
  }
  return out;
}

export const useBridge = create<BridgeState>()((set) => ({
  command: null,
  values: {},
  run: null,
  paletteOpen: false,
  selectCommand: (command, values) =>
    set({ command, values: values ?? defaults(command), paletteOpen: false }),
  clearCommand: () => set({ command: null, values: {} }),
  setValue: (name, value) => set((s) => ({ values: { ...s.values, [name]: value } })),
  setPaletteOpen: (paletteOpen) => set({ paletteOpen }),
  startRun: (run) => set({ run }),
  finishRun: (runId, exitCode, durationMs) =>
    set((s) => (s.run?.runId === runId ? { run: { ...s.run, status: "done", exitCode, durationMs } } : s)),
  failRun: (runId, error) =>
    set((s) => (s.run?.runId === runId ? { run: { ...s.run, status: "failed", error } } : s)),
}));
```

Run: `pnpm vitest run src/lib/store.test.ts` → Expected: PASS.

- [ ] **Step 3: Write the terminal bus and `runInTerminal`**

`src/features/terminal/terminalBus.ts`:
```ts
import type { Terminal } from "@xterm/xterm";
import { ipc } from "../../lib/ipc";
import { useBridge } from "../../lib/store";

let term: Terminal | null = null;

/** The one xterm instance, shared by the terminal pane and anything that runs commands. */
export const terminalBus = {
  attach(t: Terminal) {
    term = t;
  },
  detach() {
    term = null;
  },
  write(text: string) {
    term?.write(text);
  },
  size(): { cols: number; rows: number } {
    return { cols: term?.cols ?? 120, rows: term?.rows ?? 30 };
  },
  focus() {
    term?.focus();
  },
  /** Keystrokes go to the running command if there is one (prompts, device code), else to PowerShell. */
  input(data: string) {
    const run = useBridge.getState().run;
    if (run?.status === "running") void ipc.runWrite(run.runId, data);
    else void ipc.shellWrite(data);
  },
  resized(cols: number, rows: number) {
    void ipc.shellResize(cols, rows);
    const run = useBridge.getState().run;
    if (run?.status === "running") void ipc.runResize(run.runId, cols, rows);
  },
};
```

`src/features/terminal/runInTerminal.ts`:
```ts
import { ipc } from "../../lib/ipc";
import { useBridge } from "../../lib/store";
import { terminalBus } from "./terminalBus";

const afterExit = new Map<string, () => void>();
const DIM = "\x1b[2m";
const ACCENT = "\x1b[38;2;95;208;187m";
const RED = "\x1b[38;2;242;167;165m";
const RESET = "\x1b[0m";

/** Runs an argv (never a string) in the terminal pane. `display` is what the user saw in the preview. */
export async function runInTerminal(
  argv: string[],
  display: string,
  opts: { commandId?: string | null; afterExit?: () => void } = {},
): Promise<void> {
  const state = useBridge.getState();
  if (state.run?.status === "running") return;
  const runId = crypto.randomUUID();
  if (opts.afterExit) afterExit.set(runId, opts.afterExit);
  state.startRun({ runId, display, commandId: opts.commandId ?? null, startedAt: Date.now(), status: "running" });
  terminalBus.write(`\r\n${ACCENT}›${RESET} ${display}\r\n`);
  const { cols, rows } = terminalBus.size();
  try {
    await ipc.runCommand(runId, opts.commandId ?? null, argv, cols, rows);
  } catch (err) {
    afterExit.delete(runId);
    const message = String(err);
    useBridge.getState().failRun(runId, message);
    terminalBus.write(`${RED}${message}${RESET}\r\n`);
  }
}

export function handleRunExit(runId: string, code: number | null, durationMs: number): void {
  useBridge.getState().finishRun(runId, code, durationMs);
  terminalBus.write(`${DIM}exit ${code ?? "?"}${RESET}\r\n`);
  // Nudge PowerShell to redraw its prompt below the command's output.
  void ipc.shellWrite("\r");
  afterExit.get(runId)?.();
  afterExit.delete(runId);
}
```

- [ ] **Step 4: Write `FormPane` (empty state for now) and the shell layout**

`src/features/form/FormPane.tsx`:
```tsx
import { MagnifyingGlass } from "@phosphor-icons/react";
import { useBridge } from "../../lib/store";

export function FormPane() {
  const command = useBridge((s) => s.command);
  const setPaletteOpen = useBridge((s) => s.setPaletteOpen);
  if (command) return <div className="p-6 text-muted">Form lands in Task 13.</div>;
  return (
    <section aria-label="Command form" className="flex h-full flex-col justify-center px-10">
      <h2 className="text-base font-semibold text-fg">What do you want to do?</h2>
      <p className="mt-1 max-w-[46ch] text-muted">
        Search across Azure and Power Platform commands. Bridge builds the form and shows the exact command before it runs.
      </p>
      <button
        type="button"
        onClick={() => setPaletteOpen(true)}
        className="mt-5 flex w-full max-w-md items-center gap-3 rounded-ctl border border-line-strong bg-raised px-3 py-2.5 text-left text-muted transition-colors hover:border-accent/60"
      >
        <MagnifyingGlass size={16} />
        <span className="flex-1">Search commands</span>
        <kbd className="rounded border border-line px-1.5 font-mono text-[11px] text-faint">Ctrl K</kbd>
      </button>
    </section>
  );
}
```

`src/App.tsx`:
```tsx
import { useEffect } from "react";
import { Panel, PanelGroup, PanelResizeHandle } from "react-resizable-panels";
import { useQueryClient } from "@tanstack/react-query";
import { FormPane } from "./features/form/FormPane";
import { events } from "./lib/ipc";
import { useBridge } from "./lib/store";
import { handleRunExit } from "./features/terminal/runInTerminal";
import { terminalBus } from "./features/terminal/terminalBus";

export function App() {
  const queryClient = useQueryClient();

  useEffect(() => {
    // Capture phase, so shortcuts work even while xterm has focus.
    const onKey = (e: KeyboardEvent) => {
      if (!e.ctrlKey || e.altKey) return;
      if (e.key.toLowerCase() === "k" && !e.shiftKey) {
        e.preventDefault();
        e.stopPropagation();
        useBridge.getState().setPaletteOpen(true);
      } else if (e.key === "`") {
        e.preventDefault();
        terminalBus.focus();
      }
    };
    window.addEventListener("keydown", onKey, { capture: true });
    return () => window.removeEventListener("keydown", onKey, { capture: true });
  }, []);

  useEffect(() => {
    const subs = [
      events.onRunExit((p) => {
        handleRunExit(p.runId, p.code, p.durationMs);
        void queryClient.invalidateQueries({ queryKey: ["history"] });
      }),
      events.onCatalogUpdated((statuses) => {
        queryClient.setQueryData(["catalogStatus"], statuses);
        void queryClient.invalidateQueries({ queryKey: ["index"] });
      }),
    ];
    return () => subs.forEach((p) => void p.then((off) => off()));
  }, [queryClient]);

  return (
    <div className="flex h-dvh flex-col bg-bg font-sans text-[13px] text-fg">
      <header className="h-10 shrink-0 border-b border-line bg-chrome" aria-label="Context" />
      <PanelGroup direction="horizontal" autoSaveId="bridge.split" className="min-h-0 flex-1">
        <Panel defaultSize={50} minSize={28} className="min-w-[360px]">
          <FormPane />
        </Panel>
        <PanelResizeHandle className="w-px bg-line transition-colors hover:bg-accent/60 data-[resize-handle-state=drag]:bg-accent" />
        <Panel defaultSize={50} minSize={28} className="min-w-[360px] bg-sunken">
          <section aria-label="Terminal" className="h-full" />
        </Panel>
      </PanelGroup>
    </div>
  );
}
```
The header and terminal `section` are placeholders that Tasks 14 and 15 replace.

- [ ] **Step 5: Rewrite `src/App.test.tsx`**

```tsx
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { App } from "./App";
import { useBridge } from "./lib/store";

vi.mock("./lib/ipc", () => ({
  ipc: {},
  events: {
    onRunExit: () => Promise.resolve(() => {}),
    onCatalogUpdated: () => Promise.resolve(() => {}),
  },
}));

function renderApp() {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <App />
    </QueryClientProvider>,
  );
}

test("shows the empty state", () => {
  renderApp();
  expect(screen.getByRole("heading", { name: "What do you want to do?" })).toBeInTheDocument();
});

test("Ctrl+K opens the palette", () => {
  renderApp();
  fireEvent.keyDown(window, { key: "k", ctrlKey: true });
  expect(useBridge.getState().paletteOpen).toBe(true);
});
```

- [ ] **Step 6: Test, lint, typecheck, commit**

Run: `pnpm test; pnpm lint; pnpm typecheck` → Expected: all pass.
Run: `pnpm tauri dev` → Expected: context bar strip, two panes with a draggable divider, and the empty state on the left.
```powershell
git add -A
git commit -m "feat(ui): typed IPC, store, split layout and global shortcuts" -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 12: Command palette (search, recent, history)

**Files:**
- Create: `src/features/palette/search.ts`, `src/features/palette/search.test.ts`, `src/features/palette/Palette.tsx`, `src/features/palette/Palette.test.tsx`, `src/features/palette/openCommand.ts`
- Modify: `src/App.tsx` (render `<Palette />`)

**Interfaces:**
- Consumes: `ipc.searchIndex`, `ipc.getCommand`, `ipc.listHistory`, `ipc.catalogStatus`, `useBridge`, `argvToValues`, `formatCount`.
- Produces: `expandQuery(q): string[]`, `prepareTargets(entries): Target[]`, `search(targets, query, limit?): IndexEntry[]`, `recentCommands(history, index, limit): IndexEntry[]`, `openCommand(queryClient, id, argv?)`, `<Palette />`.

- [ ] **Step 1: Write the failing search tests** `src/features/palette/search.test.ts`

```ts
import type { HistoryEntry, IndexEntry } from "../../lib/schema";
import { expandQuery, prepareTargets, recentCommands, search } from "./search";

const entries: IndexEntry[] = [
  { id: "az keyvault secret set", cli: "az", summary: "Save a secret to a key vault, or add a new version if it exists.", risk: "medium" },
  { id: "az keyvault secret show", cli: "az", summary: "Get a specified secret from a given key vault.", risk: "low" },
  { id: "az group delete", cli: "az", summary: "Delete a resource group.", risk: "high" },
  { id: "az group list", cli: "az", summary: "List resource groups.", risk: "low" },
  { id: "pac env list", cli: "pac", summary: "List all Dataverse environments from Global Discovery Service (GDS).", risk: "low" },
];
const targets = prepareTargets(entries);

test("expandQuery adds synonym variants", () => {
  expect(expandQuery("remove group")).toEqual(["remove group", "delete group"]);
  expect(expandQuery("list groups")).toEqual(["list groups"]);
});

test("finds by summary words and by command path", () => {
  expect(search(targets, "save secret")[0]?.id).toBe("az keyvault secret set");
  expect(search(targets, "keyvault secret show")[0]?.id).toBe("az keyvault secret show");
  expect(search(targets, "environments").map((e) => e.id)).toContain("pac env list");
});

test("synonyms reach the right verb", () => {
  expect(search(targets, "remove resource group")[0]?.id).toBe("az group delete");
});

test("empty query returns nothing", () => {
  expect(search(targets, "   ")).toEqual([]);
});

test("recentCommands dedupes by command id, newest first", () => {
  const h = (id: number, commandId: string | null): HistoryEntry => ({
    id, ts: id, cli: "az", commandId, argv: [], context: {}, exitCode: 0, durationMs: 1,
  });
  const recent = recentCommands([h(3, "az group list"), h(2, "az group list"), h(1, "az group delete"), h(0, null)], entries, 5);
  expect(recent.map((e) => e.id)).toEqual(["az group list", "az group delete"]);
});
```

- [ ] **Step 2: Run to verify failure**

Run: `pnpm vitest run src/features/palette` → Expected: FAIL (missing module).

- [ ] **Step 3: Implement** `src/features/palette/search.ts`

```ts
import fuzzysort from "fuzzysort";
import type { HistoryEntry, IndexEntry } from "../../lib/schema";

// Plain-English verbs people type, mapped to the verbs the CLIs use.
const SYNONYMS: Record<string, string> = {
  remove: "delete", erase: "delete", destroy: "delete",
  make: "create", new: "create",
  save: "set", store: "set",
  view: "show", see: "show", get: "show", display: "show",
  find: "list", all: "list",
  change: "update", edit: "update", modify: "update",
  signin: "login", logon: "login",
  environment: "env", environments: "env",
};

export function expandQuery(query: string): string[] {
  const words = query.trim().split(/\s+/);
  const swapped = words.map((w) => SYNONYMS[w.toLowerCase()] ?? w);
  const variant = swapped.join(" ");
  return variant.toLowerCase() === words.join(" ").toLowerCase() ? [query.trim()] : [query.trim(), variant];
}

export type Target = { entry: IndexEntry; summary: Fuzzysort.Prepared; id: Fuzzysort.Prepared };

export function prepareTargets(entries: IndexEntry[]): Target[] {
  return entries.map((entry) => ({
    entry,
    summary: fuzzysort.prepare(entry.summary),
    id: fuzzysort.prepare(entry.id),
  }));
}

export function search(targets: Target[], query: string, limit = 40): IndexEntry[] {
  if (!query.trim()) return [];
  const best = new Map<string, { entry: IndexEntry; score: number }>();
  for (const [i, q] of expandQuery(query).entries()) {
    // Score each word on its own so "save secret" matches "Save a secret to a key vault".
    const words = q.split(/\s+/);
    const results = fuzzysort.go(words[0]!, targets, { keys: ["summary", "id"], limit: 400 });
    for (const r of results) {
      let score = r.score;
      for (const w of words.slice(1)) {
        const s = Math.max(
          fuzzysort.single(w, r.obj.summary)?.score ?? 0,
          fuzzysort.single(w, r.obj.id)?.score ?? 0,
        );
        if (s === 0) {
          score = 0;
          break;
        }
        score *= s;
      }
      if (score === 0) continue;
      score *= i === 0 ? 1 : 0.95; // the user's own words beat a synonym
      const prev = best.get(r.obj.entry.id);
      if (!prev || score > prev.score) best.set(r.obj.entry.id, { entry: r.obj.entry, score });
    }
  }
  return [...best.values()].sort((a, b) => b.score - a.score).slice(0, limit).map((x) => x.entry);
}

export function recentCommands(history: HistoryEntry[], index: IndexEntry[], limit: number): IndexEntry[] {
  const byId = new Map(index.map((e) => [e.id, e]));
  const seen = new Set<string>();
  const out: IndexEntry[] = [];
  for (const h of history) {
    if (!h.commandId || seen.has(h.commandId)) continue;
    seen.add(h.commandId);
    const entry = byId.get(h.commandId);
    if (entry) out.push(entry);
    if (out.length === limit) break;
  }
  return out;
}
```

- [ ] **Step 4: Run search tests**

Run: `pnpm vitest run src/features/palette/search.test.ts` → Expected: PASS. If "save secret" ranks `show` first, check that the synonym `save→set` is applied and that the `id` key is searched. Don't loosen the test.

- [ ] **Step 5: Write `openCommand.ts` and the palette**

`src/features/palette/openCommand.ts`:
```ts
import type { QueryClient } from "@tanstack/react-query";
import { argvToValues } from "../../lib/argv";
import { ipc } from "../../lib/ipc";
import { useBridge } from "../../lib/store";

/** Load a command's full schema and put it in the form. History re-runs pass the old argv; nothing runs. */
export async function openCommand(queryClient: QueryClient, id: string, argv?: string[]): Promise<void> {
  const schema = await queryClient.fetchQuery({
    queryKey: ["command", id],
    queryFn: () => ipc.getCommand(id),
    staleTime: Infinity,
  });
  useBridge.getState().selectCommand(schema, argv ? argvToValues(schema, argv) : undefined);
}
```

`src/features/palette/Palette.tsx`:
```tsx
import { useEffect, useMemo, useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ClockCounterClockwise, MagnifyingGlass } from "@phosphor-icons/react";
import { formatCount } from "../../lib/format";
import { ipc } from "../../lib/ipc";
import type { CatalogStatus, HistoryEntry, IndexEntry } from "../../lib/schema";
import { useBridge } from "../../lib/store";
import { openCommand } from "./openCommand";
import { prepareTargets, recentCommands, search } from "./search";

type Mode = "commands" | "history";
type Item = { kind: "command"; entry: IndexEntry } | { kind: "history"; entry: HistoryEntry };

function statusLine(s: CatalogStatus): string {
  switch (s.state) {
    case "ready":
      return `${s.cli} ${s.version ?? ""} · ${formatCount(s.commands)} commands`;
    case "building":
      return s.commands ? `${s.cli}: updating catalog...` : `${s.cli}: building catalog...`;
    case "missing":
      return `${s.cli} not found`;
    case "error":
      return `${s.cli}: ${s.message ?? "catalog error"}`;
  }
}

function when(ts: number): string {
  return new Date(ts).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

export function Palette() {
  const open = useBridge((s) => s.paletteOpen);
  const setOpen = useBridge((s) => s.setPaletteOpen);
  const queryClient = useQueryClient();
  const [query, setQuery] = useState("");
  const [mode, setMode] = useState<Mode>("commands");
  const [active, setActive] = useState(0);
  const listRef = useRef<HTMLUListElement>(null);

  const index = useQuery({ queryKey: ["index"], queryFn: ipc.searchIndex, staleTime: Infinity });
  const statuses = useQuery({ queryKey: ["catalogStatus"], queryFn: ipc.catalogStatus });
  const historyQuery = mode === "history" ? query.trim() : "";
  const history = useQuery({
    queryKey: ["history", historyQuery],
    queryFn: () => ipc.listHistory(historyQuery || null, 50),
    enabled: open,
  });
  const targets = useMemo(() => prepareTargets(index.data ?? []), [index.data]);

  const items: Item[] = useMemo(() => {
    if (mode === "history") return (history.data ?? []).map((entry) => ({ kind: "history", entry }));
    const found = query.trim() ? search(targets, query) : recentCommands(history.data ?? [], index.data ?? [], 6);
    return found.map((entry) => ({ kind: "command", entry }));
  }, [mode, query, targets, history.data, index.data]);

  useEffect(() => setActive(0), [query, mode]);
  useEffect(() => {
    if (!open) {
      setQuery("");
      setMode("commands");
    }
  }, [open]);
  useEffect(() => {
    listRef.current?.querySelector(`[data-index="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active]);

  const choose = async (item: Item | undefined) => {
    if (!item) return;
    if (item.kind === "command") await openCommand(queryClient, item.entry.id);
    else if (item.entry.commandId) await openCommand(queryClient, item.entry.commandId, item.entry.argv);
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((a) => Math.min(a + 1, items.length - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((a) => Math.max(a - 1, 0));
    } else if (e.key === "Enter") {
      e.preventDefault();
      void choose(items[active]);
    } else if (e.key === "Tab") {
      e.preventDefault();
      setMode((m) => (m === "commands" ? "history" : "commands"));
    }
  };

  const heading = mode === "history" ? "History" : query.trim() ? "Results" : "Recent";
  const empty =
    mode === "history"
      ? "Nothing has run yet. Commands you run appear here, with secrets removed."
      : query.trim()
        ? "No commands match. Try different words, like \"list resource groups\"."
        : "Type what you want to do, like \"create a storage account\" or \"list environments\".";

  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 bg-[rgb(5_6_7/0.55)] data-[state=open]:animate-[fade_120ms_ease-out]" />
        <Dialog.Content
          aria-label="Command palette"
          onKeyDown={onKeyDown}
          className="fixed top-[12vh] left-1/2 flex max-h-[70vh] w-[min(680px,calc(100vw-48px))] -translate-x-1/2 flex-col overflow-hidden rounded-pop border border-line-strong bg-raised shadow-pop data-[state=open]:animate-[palette-in_140ms_cubic-bezier(0.16,1,0.3,1)]"
        >
          <Dialog.Title className="sr-only">Search commands</Dialog.Title>
          <div className="flex items-center gap-3 border-b border-line px-4">
            {mode === "history" ? <ClockCounterClockwise size={16} className="text-faint" /> : <MagnifyingGlass size={16} className="text-faint" />}
            <input
              autoFocus
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={mode === "history" ? "Search what you've run" : "What do you want to do?"}
              aria-label={mode === "history" ? "Search history" : "Search commands"}
              aria-controls="palette-results"
              aria-activedescendant={items.length ? `palette-item-${active}` : undefined}
              className="h-12 flex-1 bg-transparent text-[14px] text-fg outline-none placeholder:text-faint"
            />
            <div role="tablist" aria-label="Search in" className="flex rounded-ctl border border-line p-0.5 text-[12px]">
              {(["commands", "history"] as const).map((m) => (
                <button
                  key={m}
                  role="tab"
                  type="button"
                  aria-selected={mode === m}
                  onClick={() => setMode(m)}
                  className={`rounded-[4px] px-2 py-0.5 capitalize ${mode === m ? "bg-bg text-fg" : "text-faint hover:text-muted"}`}
                >
                  {m}
                </button>
              ))}
            </div>
          </div>
          <div className="px-4 pt-3 pb-1 text-[12px] text-faint">{heading}</div>
          <ul id="palette-results" ref={listRef} role="listbox" aria-label={heading} className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
            {items.length === 0 && <li className="px-2 py-6 text-center text-muted">{empty}</li>}
            {items.map((item, i) => {
              const selected = i === active;
              const key = item.kind === "command" ? item.entry.id : String(item.entry.id);
              return (
                <li
                  key={key}
                  id={`palette-item-${i}`}
                  data-index={i}
                  role="option"
                  aria-selected={selected}
                  onMouseMove={() => setActive(i)}
                  onClick={() => void choose(item)}
                  className={`flex cursor-default items-baseline gap-4 rounded-ctl px-3 py-2 ${selected ? "bg-bg" : ""}`}
                >
                  {item.kind === "command" ? (
                    <>
                      <span className="min-w-0 flex-1 truncate text-fg">{item.entry.summary}</span>
                      {item.entry.status === "preview" && <span className="text-[11px] text-warn">Preview</span>}
                      <span className="shrink-0 font-mono text-[12px] text-faint">{item.entry.id}</span>
                    </>
                  ) : (
                    <>
                      <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-fg">{item.entry.argv.join(" ")}</span>
                      <span className={`shrink-0 text-[12px] ${item.entry.exitCode === 0 ? "text-faint" : "text-danger"}`}>
                        {item.entry.exitCode === 0 ? when(item.entry.ts) : `exit ${item.entry.exitCode ?? "?"}`}
                      </span>
                    </>
                  )}
                </li>
              );
            })}
          </ul>
          <footer className="flex items-center gap-4 border-t border-line px-4 py-2 text-[12px] text-faint">
            {(statuses.data ?? []).map((s) => (
              <span key={s.cli} className={s.state === "error" || s.state === "missing" ? "text-warn" : undefined} title={s.skipped.length ? `${s.skipped.length} groups skipped:\n${s.skipped.slice(0, 20).join("\n")}` : undefined}>
                {statusLine(s)}
              </span>
            ))}
            <span className="ml-auto">Tab switches to {mode === "commands" ? "history" : "commands"}</span>
          </footer>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
```
Add the two keyframes to `src/styles/app.css`:
```css
@keyframes palette-in { from { opacity: 0; transform: translate(-50%, 4px) scale(0.98); } to { opacity: 1; transform: translate(-50%, 0) scale(1); } }
@keyframes fade { from { opacity: 0; } to { opacity: 1; } }
```
In `App.tsx` render `<Palette />` as the last child of the root `div`, and import it.

When a CLI is missing, the spec asks for the install command with a Copy button. Add it under the footer statuses:
```tsx
{(statuses.data ?? []).filter((s) => s.state === "missing").map((s) => {
  const cmd = s.cli === "az" ? "winget install Microsoft.AzureCLI" : "winget install Microsoft.PowerAppsCLI";
  return (
    <div key={`install-${s.cli}`} className="flex items-center gap-2 border-t border-line px-4 py-2 text-[12px]">
      <span className="text-muted">Install {s.cli}:</span>
      <code className="font-mono text-fg">{cmd}</code>
      <button type="button" className="ml-auto text-accent-fg hover:underline" onClick={() => void navigator.clipboard.writeText(cmd)}>Copy</button>
    </div>
  );
})}
```

- [ ] **Step 6: Write a palette interaction test** `src/features/palette/Palette.test.tsx`

```tsx
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import fixture from "../../../tests/fixtures/catalog/keyvault-secret-set.json";
import { useBridge } from "../../lib/store";
import { Palette } from "./Palette";

vi.mock("../../lib/ipc", () => ({
  ipc: {
    searchIndex: () => Promise.resolve([
      { id: "az keyvault secret set", cli: "az", summary: "Save a secret to a key vault, or add a new version if it exists.", risk: "medium" },
      { id: "az group list", cli: "az", summary: "List resource groups.", risk: "low" },
    ]),
    catalogStatus: () => Promise.resolve([{ cli: "az", state: "ready", version: "2.81.0", commands: 6003, generatedAt: 1, skipped: [], message: null }]),
    listHistory: () => Promise.resolve([]),
    getCommand: () => Promise.resolve(fixture),
  },
}));

test("type, arrow, enter opens the command in the form", async () => {
  useBridge.setState({ paletteOpen: true, command: null });
  render(<QueryClientProvider client={new QueryClient()}><Palette /></QueryClientProvider>);
  expect(await screen.findByText("az 2.81.0 · 6,003 commands")).toBeInTheDocument();
  await userEvent.type(screen.getByRole("textbox", { name: "Search commands" }), "save secret");
  expect(await screen.findByRole("option", { selected: true })).toHaveTextContent("az keyvault secret set");
  await userEvent.keyboard("{Enter}");
  await waitFor(() => expect(useBridge.getState().command?.id).toBe("az keyvault secret set"));
  expect(useBridge.getState().paletteOpen).toBe(false);
});

test("empty state invites a search", async () => {
  useBridge.setState({ paletteOpen: true });
  render(<QueryClientProvider client={new QueryClient()}><Palette /></QueryClientProvider>);
  expect(await screen.findByText(/Type what you want to do/)).toBeInTheDocument();
});
```

- [ ] **Step 7: Test, lint, typecheck, commit**

Run: `pnpm test; pnpm lint; pnpm typecheck` → Expected: pass.
Run: `pnpm tauri dev`, press Ctrl+K, type "list resource groups" → Expected: `az group list` near the top, the footer shows both catalog lines, and Tab switches to History.
```powershell
git add -A
git commit -m "feat(palette): fuzzy search with synonyms, recent and history" -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 13: The form pane (fields, More options, preview, Copy, Run)

**Files:**
- Create: `src/features/form/Field.tsx`, `src/features/form/Preview.tsx`, `src/features/form/CommandForm.tsx`, `src/features/form/CommandForm.test.tsx`
- Modify: `src/features/form/FormPane.tsx`, `src/App.tsx` (Ctrl+Enter)

**Interfaces:**
- Consumes: `buildCommand`, `displayTokens`, `formatForDisplay`, `exampleToValues`, `friendlyLabel`, `validate`, `firstError`, `useBridge`, `runInTerminal`.
- Produces: `<CommandForm />`, `<Field param value error onChange />`, `<Preview built />`, `runCurrentCommand(): void` (exported from `CommandForm.tsx`, used by Ctrl+Enter).

- [ ] **Step 1: Write the failing form test** `src/features/form/CommandForm.test.tsx`

```tsx
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import fixture from "../../../tests/fixtures/catalog/keyvault-secret-set.json";
import type { CommandSchema } from "../../lib/schema";
import { useBridge } from "../../lib/store";
import { CommandForm } from "./CommandForm";

const run = vi.fn((..._args: unknown[]) => Promise.resolve());
vi.mock("../terminal/runInTerminal", () => ({ runInTerminal: (...a: unknown[]) => run(...a) }));

const schema = fixture as CommandSchema;

beforeEach(() => {
  run.mockClear();
  useBridge.setState({ command: schema, values: {}, run: null });
});

test("shows plain-English labels next to flag names", () => {
  render(<CommandForm />);
  expect(screen.getByLabelText("Vault name")).toBeInTheDocument();
  expect(screen.getByText("--vault-name")).toBeInTheDocument();
});

test("optional params sit under More options", async () => {
  render(<CommandForm />);
  expect(screen.queryByLabelText("Tags")).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: /More options/ }));
  expect(screen.getByLabelText("Tags")).toBeInTheDocument();
});

test("preview updates live and masks secrets", async () => {
  render(<CommandForm />);
  await userEvent.type(screen.getByLabelText("Name"), "sql-conn");
  await userEvent.type(screen.getByLabelText("Vault name"), "kv-prod");
  await userEvent.click(screen.getByRole("button", { name: /More options/ }));
  await userEvent.type(screen.getByLabelText("Value"), "hunter2");
  const preview = screen.getByLabelText("Command preview");
  expect(preview).toHaveTextContent("az keyvault secret set --name sql-conn --vault-name kv-prod --value ••••");
  expect(preview).not.toHaveTextContent("hunter2");
});

test("Run is blocked with a reason until required fields are filled", async () => {
  render(<CommandForm />);
  const runButton = screen.getByRole("button", { name: /Run/ });
  expect(runButton).toBeDisabled();
  expect(screen.getByText("Name: Enter a value for Name.")).toBeInTheDocument();
  await userEvent.type(screen.getByLabelText("Name"), "s");
  await userEvent.type(screen.getByLabelText("Vault name"), "kv");
  expect(runButton).toBeEnabled();
  await userEvent.click(runButton);
  expect(run).toHaveBeenCalledWith(
    ["az", "keyvault", "secret", "set", "--name", "s", "--vault-name", "kv"],
    "az keyvault secret set --name s --vault-name kv",
    { commandId: "az keyvault secret set" },
  );
});

test("an example fills the form", async () => {
  render(<CommandForm />);
  await userEvent.click(screen.getByRole("button", { name: /Examples/ }));
  await userEvent.click(screen.getByRole("button", { name: "Use this example" }));
  expect(screen.getByLabelText("Vault name")).toHaveValue("Contoso");
});
```

- [ ] **Step 2: Run to verify failure**

Run: `pnpm vitest run src/features/form` → Expected: FAIL (missing `CommandForm`).

- [ ] **Step 3: Implement `Field.tsx`**

```tsx
import { useId, useState } from "react";
import { Eye, EyeSlash } from "@phosphor-icons/react";
import type { FormValue } from "../../lib/argv";
import { friendlyLabel } from "../../lib/labels";
import type { ParamSchema } from "../../lib/schema";

type Props = { param: ParamSchema; value: FormValue | undefined; error?: string; onChange: (v: FormValue) => void };

const inputClass =
  "w-full rounded-ctl border bg-raised px-2.5 py-1.5 text-fg outline-none transition-colors placeholder:text-faint focus:border-accent focus:shadow-[0_0_0_3px_rgb(63_184_163/0.16)]";

export function Field({ param, value, error, onChange }: Props) {
  const id = useId();
  const [reveal, setReveal] = useState(false);
  const label = friendlyLabel(param.name);
  const describedBy = `${id}-help${error ? ` ${id}-error` : ""}`;
  const border = error ? "border-danger" : "border-line-strong";
  const text = typeof value === "string" ? value : "";

  let control: React.ReactNode;
  if (param.type === "bool") {
    const on = value === true;
    control = (
      <button
        id={id}
        type="button"
        role="switch"
        aria-checked={on}
        aria-describedby={describedBy}
        onClick={() => onChange(!on)}
        className={`relative h-5 w-9 rounded-full border transition-colors ${on ? "border-accent bg-accent" : "border-line-strong bg-raised"}`}
      >
        <span className={`absolute top-0.5 h-3.5 w-3.5 rounded-full transition-transform ${on ? "translate-x-[18px] bg-on-accent" : "translate-x-0.5 bg-faint"}`} />
      </button>
    );
  } else if (param.type === "enum" && param.choices?.length) {
    control = (
      <select id={id} value={text} aria-describedby={describedBy} aria-invalid={!!error} onChange={(e) => onChange(e.target.value)} className={`${inputClass} ${border}`}>
        <option value="">Not set</option>
        {param.choices.map((c) => (
          <option key={c} value={c}>{c}</option>
        ))}
      </select>
    );
  } else if (param.type === "json") {
    control = (
      <textarea id={id} value={text} rows={4} spellCheck={false} aria-describedby={describedBy} aria-invalid={!!error} onChange={(e) => onChange(e.target.value)} className={`${inputClass} ${border} font-mono text-[12px]`} />
    );
  } else {
    control = (
      <div className="relative">
        <input
          id={id}
          value={text}
          type={param.secret && !reveal ? "password" : "text"}
          inputMode={param.type === "int" ? "numeric" : undefined}
          autoComplete="off"
          spellCheck={false}
          aria-describedby={describedBy}
          aria-invalid={!!error}
          aria-required={param.required}
          placeholder={param.type === "list" ? "Separate values with spaces" : undefined}
          onChange={(e) => onChange(e.target.value)}
          className={`${inputClass} ${border} ${param.secret ? "pr-9 font-mono" : ""}`}
        />
        {param.secret && (
          <button
            type="button"
            onClick={() => setReveal((r) => !r)}
            aria-label={reveal ? `Hide ${label}` : `Show ${label}`}
            className="absolute top-1/2 right-2 -translate-y-1/2 text-faint hover:text-muted"
          >
            {reveal ? <EyeSlash size={16} /> : <Eye size={16} />}
          </button>
        )}
      </div>
    );
  }

  return (
    <div className="grid gap-1.5">
      <div className="flex items-baseline justify-between gap-3">
        {/* The asterisk sits outside <label> so the accessible name stays exactly the label;
            required-ness is announced by aria-required on the control. */}
        <span>
          <label htmlFor={id} className="text-fg">{label}</label>
          {param.required && <span className="ml-1 text-faint" aria-hidden>*</span>}
        </span>
        <code className="shrink-0 font-mono text-[12px] text-faint">{param.name}</code>
      </div>
      {control}
      <p id={`${id}-help`} className="line-clamp-2 text-[12px] text-muted">{param.help}</p>
      {error && <p id={`${id}-error`} className="text-[12px] text-danger">{error}</p>}
    </div>
  );
}
```
Note on the test: `getByLabelText("Name")` must match only `--name`, so labels must be exact. `--vault-name` reads "Vault name", which is distinct. The `switch` button for bool params also gets its name from the `<label htmlFor>`.

- [ ] **Step 4: Implement `Preview.tsx`**

```tsx
import { useState } from "react";
import { Check, Copy } from "@phosphor-icons/react";
import { type BuiltCommand, displayTokens, formatForDisplay } from "../../lib/argv";

const tone: Record<string, string> = {
  program: "text-fg", path: "text-fg", flag: "text-accent-fg", value: "text-muted", secret: "text-faint",
};

export function Preview({ built }: { built: BuiltCommand }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    // Secrets never reach the clipboard.
    await navigator.clipboard.writeText(formatForDisplay(built, "'<secret>'"));
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1400);
  };
  return (
    <div className="flex items-start gap-2 rounded-ctl border border-line bg-sunken px-3 py-2.5">
      <p aria-label="Command preview" aria-live="polite" className="min-w-0 flex-1 font-mono text-[12px] leading-relaxed break-words">
        {displayTokens(built).map((t, i) => (
          <span key={i} className={tone[t.kind]}>
            {i > 0 && " "}
            {t.text}
          </span>
        ))}
      </p>
      <button
        type="button"
        onClick={() => void copy()}
        title="Copy command (secret values are left out)"
        className="flex shrink-0 items-center gap-1 rounded-ctl px-1.5 py-0.5 text-[12px] text-faint hover:bg-raised hover:text-muted"
      >
        {copied ? <Check size={14} /> : <Copy size={14} />}
        {copied ? "Copied" : "Copy"}
      </button>
    </div>
  );
}
```

- [ ] **Step 5: Implement `CommandForm.tsx`**

```tsx
import { useMemo, useState } from "react";
import * as Collapsible from "@radix-ui/react-collapsible";
import { CaretRight, Play, X } from "@phosphor-icons/react";
import { buildCommand, exampleToValues, formatForDisplay } from "../../lib/argv";
import type { ParamSchema } from "../../lib/schema";
import { useBridge } from "../../lib/store";
import { firstError, validate } from "../../lib/validate";
import { runInTerminal } from "../terminal/runInTerminal";
import { Field } from "./Field";
import { Preview } from "./Preview";

export function runCurrentCommand(): void {
  const { command, values, run } = useBridge.getState();
  if (!command || run?.status === "running") return;
  if (Object.keys(validate(command, values)).length) return;
  const built = buildCommand(command, values);
  void runInTerminal(built.argv, formatForDisplay(built), { commandId: command.id });
}

function groupOptional(params: ParamSchema[]): [string, ParamSchema[]][] {
  const groups = new Map<string, ParamSchema[]>();
  for (const p of params) {
    const g = p.group ?? "General";
    groups.set(g, [...(groups.get(g) ?? []), p]);
  }
  // "General" first, "Deprecated" last.
  return [...groups.entries()].sort(([a], [b]) =>
    a === "General" ? -1 : b === "General" ? 1 : a === "Deprecated" ? 1 : b === "Deprecated" ? -1 : a.localeCompare(b),
  );
}

export function CommandForm() {
  const command = useBridge((s) => s.command);
  const values = useBridge((s) => s.values);
  const setValue = useBridge((s) => s.setValue);
  const selectCommand = useBridge((s) => s.selectCommand);
  const clearCommand = useBridge((s) => s.clearCommand);
  const running = useBridge((s) => s.run?.status === "running");
  const [touched, setTouched] = useState<Record<string, boolean>>({});
  const [showAll, setShowAll] = useState(false);

  const built = useMemo(() => (command ? buildCommand(command, values) : null), [command, values]);
  const errors = useMemo(() => (command ? validate(command, values) : {}), [command, values]);
  if (!command || !built) return null;

  const required = command.params.filter((p) => p.required);
  const optional = command.params.filter((p) => !p.required);
  const optionalSet = optional.filter((p) => values[p.name] !== undefined && values[p.name] !== "" && values[p.name] !== false).length;
  const blocked = firstError(command, errors);
  const field = (p: ParamSchema) => (
    <Field
      key={p.name}
      param={p}
      value={values[p.name]}
      error={touched[p.name] ? errors[p.name] : undefined}
      onChange={(v) => {
        setValue(p.name, v);
        setTouched((t) => ({ ...t, [p.name]: true }));
      }}
    />
  );

  return (
    <section aria-label="Command form" className="flex h-full flex-col">
      <div className="min-h-0 flex-1 overflow-y-auto px-6 pt-5 pb-6">
        <div className="flex items-start gap-3">
          <div className="min-w-0 flex-1">
            <h2 className="text-[15px] leading-snug font-semibold text-fg">{command.summary}</h2>
            <p className="mt-1 font-mono text-[12px] text-faint">
              {command.id}
              {command.status === "preview" && <span className="ml-2 font-sans text-warn">Preview</span>}
              {command.status === "deprecated" && <span className="ml-2 font-sans text-warn">Deprecated</span>}
            </p>
          </div>
          <button type="button" onClick={clearCommand} aria-label="Close command" className="rounded-ctl p-1 text-faint hover:bg-raised hover:text-muted">
            <X size={16} />
          </button>
        </div>

        {command.description && (
          <div className="mt-3">
            <p className={`max-w-[65ch] whitespace-pre-line text-muted ${showAll ? "" : "line-clamp-3"}`}>{command.description}</p>
            {command.description.length > 220 && (
              <button type="button" onClick={() => setShowAll((s) => !s)} className="mt-1 text-[12px] text-accent-fg hover:underline">
                {showAll ? "Show less" : "Show more"}
              </button>
            )}
          </div>
        )}

        {command.examples.length > 0 && (
          <Collapsible.Root className="mt-4">
            <Collapsible.Trigger className="group flex items-center gap-1.5 text-[12px] text-muted hover:text-fg">
              <CaretRight size={12} className="transition-transform group-data-[state=open]:rotate-90" />
              Examples ({command.examples.length})
            </Collapsible.Trigger>
            <Collapsible.Content className="mt-2 grid gap-2">
              {command.examples.map((ex) => {
                const filled = exampleToValues(command, ex.command);
                return (
                  <div key={ex.command} className="rounded-ctl border border-line bg-sunken p-2.5">
                    <div className="flex items-baseline justify-between gap-3">
                      <span className="text-[12px] text-muted">{ex.title}</span>
                      {filled && (
                        <button type="button" onClick={() => selectCommand(command, filled)} className="shrink-0 text-[12px] text-accent-fg hover:underline">
                          Use this example
                        </button>
                      )}
                    </div>
                    <code className="mt-1 block font-mono text-[12px] break-words text-fg">{ex.command}</code>
                  </div>
                );
              })}
            </Collapsible.Content>
          </Collapsible.Root>
        )}

        {required.length > 0 && <div className="mt-6 grid gap-5">{required.map(field)}</div>}

        {optional.length > 0 && (
          <Collapsible.Root className="mt-6" defaultOpen={required.length === 0}>
            <Collapsible.Trigger className="group flex w-full items-center gap-1.5 border-t border-line pt-4 text-muted hover:text-fg">
              <CaretRight size={12} className="transition-transform group-data-[state=open]:rotate-90" />
              More options
              <span className="text-faint">({optional.length}{optionalSet ? `, ${optionalSet} set` : ""})</span>
            </Collapsible.Trigger>
            <Collapsible.Content className="mt-4 grid gap-6">
              {groupOptional(optional).map(([group, params]) => (
                <fieldset key={group} className="grid gap-5">
                  <legend className="mb-3 text-[12px] text-faint">{group}</legend>
                  {params.map(field)}
                </fieldset>
              ))}
            </Collapsible.Content>
          </Collapsible.Root>
        )}
      </div>

      <footer className="grid gap-3 border-t border-line bg-bg px-6 py-4">
        <Preview built={built} />
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={runCurrentCommand}
            disabled={!!blocked || running}
            className="flex items-center gap-2 rounded-ctl bg-accent px-3.5 py-1.5 font-medium text-on-accent transition-transform active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-45"
          >
            <Play size={14} weight="fill" />
            Run
            <kbd className="rounded bg-[rgb(11_31_27/0.18)] px-1 font-mono text-[11px]">Ctrl ↵</kbd>
          </button>
          <span className="min-w-0 truncate text-[12px] text-muted">
            {running ? "A command is running. Stop it in the terminal to run another." : blocked}
          </span>
        </div>
      </footer>
    </section>
  );
}
```
The `Play` icon uses `weight="fill"`, a single deliberate exception to "regular" so the primary action reads at 14 px. Document it in a comment if a reviewer asks.

- [ ] **Step 6: Wire `FormPane` and Ctrl+Enter**

Replace `src/features/form/FormPane.tsx` with:
```tsx
import { MagnifyingGlass } from "@phosphor-icons/react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ipc } from "../../lib/ipc";
import { useBridge } from "../../lib/store";
import { openCommand } from "../palette/openCommand";
import { recentCommands } from "../palette/search";
import { CommandForm } from "./CommandForm";

export function FormPane() {
  const command = useBridge((s) => s.command);
  const setPaletteOpen = useBridge((s) => s.setPaletteOpen);
  const queryClient = useQueryClient();
  const index = useQuery({ queryKey: ["index"], queryFn: ipc.searchIndex, staleTime: Infinity });
  const history = useQuery({ queryKey: ["history", ""], queryFn: () => ipc.listHistory(null, 50) });
  if (command) return <CommandForm />;
  const recent = recentCommands(history.data ?? [], index.data ?? [], 5);
  return (
    <section aria-label="Command form" className="flex h-full flex-col justify-center px-10">
      <h2 className="text-base font-semibold text-fg">What do you want to do?</h2>
      <p className="mt-1 max-w-[46ch] text-muted">
        Search across Azure and Power Platform commands. Bridge builds the form and shows the exact command before it runs.
      </p>
      <button
        type="button"
        onClick={() => setPaletteOpen(true)}
        className="mt-5 flex w-full max-w-md items-center gap-3 rounded-ctl border border-line-strong bg-raised px-3 py-2.5 text-left text-muted transition-colors hover:border-accent/60"
      >
        <MagnifyingGlass size={16} />
        <span className="flex-1">Search commands</span>
        <kbd className="rounded border border-line px-1.5 font-mono text-[11px] text-faint">Ctrl K</kbd>
      </button>
      {recent.length > 0 && (
        <div className="mt-8 max-w-md">
          <h3 className="mb-2 text-[12px] text-faint">Recent</h3>
          <ul className="grid gap-0.5">
            {recent.map((e) => (
              <li key={e.id}>
                <button
                  type="button"
                  onClick={() => void openCommand(queryClient, e.id)}
                  className="flex w-full items-baseline gap-3 rounded-ctl px-2 py-1.5 text-left hover:bg-raised"
                >
                  <span className="min-w-0 flex-1 truncate text-fg">{e.summary}</span>
                  <span className="shrink-0 font-mono text-[12px] text-faint">{e.id}</span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
```
The App test's `ipc` mock now needs `searchIndex: () => Promise.resolve([])` and `listHistory: () => Promise.resolve([])`. Add them.

In `App.tsx`'s key handler add:
```ts
} else if (e.key === "Enter") {
  e.preventDefault();
  e.stopPropagation();
  runCurrentCommand();
```
with `import { runCurrentCommand } from "./features/form/CommandForm";`.

- [ ] **Step 7: Test, lint, typecheck, commit**

Run: `pnpm test; pnpm lint; pnpm typecheck` → Expected: pass.
Run: `pnpm tauri dev`, then Ctrl+K → "list resource groups" → Enter → Expected: the form with the preview `az group list`, and the Run button enabled.
```powershell
git add -A
git commit -m "feat(form): schema form with live preview, examples, validation and Run" -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 14: Terminal pane (xterm, status strip, Stop)

**Files:**
- Create: `src/features/terminal/TerminalPane.tsx`, `src/features/terminal/StatusStrip.tsx`, `src/features/terminal/StatusStrip.test.tsx`
- Modify: `src/App.tsx` (replace the terminal placeholder)

**Interfaces:**
- Consumes: `terminalBus`, `events.onShellOutput`, `events.onRunOutput`, `events.onShellExit`, `ipc.shellStart`, `ipc.cancelRun`, `useBridge`, `formatDuration`.
- Produces: `<TerminalPane />`, `<StatusStrip />`.

- [ ] **Step 1: Write the failing status strip test** `src/features/terminal/StatusStrip.test.tsx`

```tsx
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useBridge } from "../../lib/store";
import { StatusStrip } from "./StatusStrip";

const cancel = vi.fn((_runId: string) => Promise.resolve());
vi.mock("../../lib/ipc", () => ({ ipc: { cancelRun: (id: string) => cancel(id) } }));

const base = { runId: "r1", display: "az group list", commandId: "az group list", startedAt: Date.now() };

test("idle", () => {
  useBridge.setState({ run: null });
  render(<StatusStrip />);
  expect(screen.getByText("PowerShell")).toBeInTheDocument();
});

test("running shows Stop", async () => {
  useBridge.setState({ run: { ...base, status: "running" } });
  render(<StatusStrip />);
  expect(screen.getByText(/Running/)).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Stop" }));
  expect(cancel).toHaveBeenCalledWith("r1");
});

test("success and failure", () => {
  useBridge.setState({ run: { ...base, status: "done", exitCode: 0, durationMs: 1830 } });
  const { rerender } = render(<StatusStrip />);
  expect(screen.getByText("Done in 1.8 s")).toBeInTheDocument();
  useBridge.setState({ run: { ...base, status: "done", exitCode: 3, durationMs: 400 } });
  rerender(<StatusStrip />);
  expect(screen.getByText("Exited with code 3 after 400 ms")).toBeInTheDocument();
});

test("spawn failure", () => {
  useBridge.setState({ run: { ...base, status: "failed", error: "az is not installed" } });
  render(<StatusStrip />);
  expect(screen.getByText("az is not installed")).toBeInTheDocument();
});
```

- [ ] **Step 2: Run to verify failure**

Run: `pnpm vitest run src/features/terminal` → Expected: FAIL.

- [ ] **Step 3: Implement `StatusStrip.tsx`**

```tsx
import { useEffect, useState } from "react";
import { CheckCircle, Stop, TerminalWindow, WarningCircle } from "@phosphor-icons/react";
import { formatDuration } from "../../lib/format";
import { ipc } from "../../lib/ipc";
import { useBridge } from "../../lib/store";

function Elapsed({ since }: { since: number }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), 250);
    return () => window.clearInterval(t);
  }, []);
  return <span className="font-mono text-faint tabular-nums">{formatDuration(now - since)}</span>;
}

export function StatusStrip() {
  const run = useBridge((s) => s.run);
  let content: React.ReactNode;
  if (!run) {
    content = (
      <>
        <TerminalWindow size={14} className="text-faint" />
        <span className="text-muted">PowerShell</span>
        <span className="text-faint">Type here, or press Ctrl K to find a command</span>
      </>
    );
  } else if (run.status === "running") {
    content = (
      <>
        <span className="relative flex h-2 w-2" aria-hidden>
          <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-accent opacity-60" />
          <span className="relative inline-flex h-2 w-2 rounded-full bg-accent" />
        </span>
        <span className="min-w-0 truncate text-fg">Running <span className="font-mono text-[12px] text-muted">{run.display}</span></span>
        <Elapsed since={run.startedAt} />
        <button
          type="button"
          onClick={() => void ipc.cancelRun(run.runId)}
          className="ml-auto flex items-center gap-1.5 rounded-ctl border border-line-strong px-2 py-0.5 text-[12px] text-muted hover:border-danger hover:text-danger"
        >
          <Stop size={12} weight="fill" />
          Stop
        </button>
      </>
    );
  } else if (run.status === "failed") {
    content = (
      <>
        <WarningCircle size={14} className="text-danger" />
        <span className="text-danger">{run.error}</span>
      </>
    );
  } else if (run.exitCode === 0) {
    content = (
      <>
        <CheckCircle size={14} className="text-accent-fg" />
        <span className="text-muted">Done in {formatDuration(run.durationMs ?? 0)}</span>
      </>
    );
  } else {
    content = (
      <>
        <WarningCircle size={14} className="text-danger" />
        <span className="text-danger">Exited with code {run.exitCode ?? "unknown"} after {formatDuration(run.durationMs ?? 0)}</span>
      </>
    );
  }
  return (
    <div role="status" aria-live="polite" className="flex h-9 shrink-0 items-center gap-2 border-b border-line px-4 text-[12px]">
      {content}
    </div>
  );
}
```

- [ ] **Step 4: Implement `TerminalPane.tsx`**

```tsx
import { useEffect, useRef } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { events, ipc } from "../../lib/ipc";
import { StatusStrip } from "./StatusStrip";
import { terminalBus } from "./terminalBus";

function cssVar(name: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

export function TerminalPane() {
  const host = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = host.current;
    if (!el) return;
    const term = new Terminal({
      fontFamily: '"Geist Mono Variable", "Cascadia Mono", Consolas, monospace',
      fontSize: 13,
      lineHeight: 1.35,
      cursorBlink: true,
      scrollback: 10_000,
      theme: {
        background: cssVar("--bg-sunken"),
        foreground: cssVar("--text"),
        cursor: cssVar("--accent"),
        cursorAccent: cssVar("--bg-sunken"),
        selectionBackground: "rgba(63, 184, 163, 0.3)",
        black: "#1d1f23", brightBlack: "#5d6168",
        red: "#f2a7a5", brightRed: "#f7c1bf",
        green: "#5fd0bb", brightGreen: "#86e0cf",
        yellow: "#e0b45c", brightYellow: "#ecc983",
        blue: "#7fa7e8", brightBlue: "#a3c0f0",
        magenta: "#c49be0", brightMagenta: "#d6b8ea",
        cyan: "#6fc6d6", brightCyan: "#98d8e3",
        white: "#c9cbd0", brightWhite: "#e7e8ea",
      },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.loadAddon(new WebLinksAddon());
    term.open(el);
    fit.fit();
    terminalBus.attach(term);

    term.attachCustomKeyEventHandler((e) => {
      if (e.type !== "keydown") return true;
      if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === "c") {
        if (term.hasSelection()) void navigator.clipboard.writeText(term.getSelection());
        return false;
      }
      if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === "v") {
        void navigator.clipboard.readText().then((t) => terminalBus.input(t));
        return false;
      }
      // App-level shortcuts (Ctrl+K, Ctrl+Enter, Ctrl+`) are handled in App.
      if (e.ctrlKey && !e.shiftKey && ["k", "Enter", "`"].includes(e.key)) return false;
      return true;
    });
    const onData = term.onData((d) => terminalBus.input(d));

    const ro = new ResizeObserver(() => {
      fit.fit();
      terminalBus.resized(term.cols, term.rows);
    });
    ro.observe(el);

    const startShell = () => void ipc.shellStart(term.cols, term.rows).catch((err) => term.write(`\r\n${String(err)}\r\n`));
    const subs = [
      events.onShellOutput((p) => term.write(p.data)),
      events.onRunOutput((p) => term.write(p.data)),
      events.onShellExit(() => {
        term.write("\r\n\x1b[2mPowerShell exited. Restarting...\x1b[0m\r\n");
        startShell();
      }),
    ];
    startShell();

    return () => {
      ro.disconnect();
      onData.dispose();
      subs.forEach((p) => void p.then((off) => off()));
      terminalBus.detach();
      term.dispose();
    };
  }, []);

  return (
    <section aria-label="Terminal" className="flex h-full flex-col bg-sunken">
      <StatusStrip />
      <div ref={host} className="min-h-0 flex-1 px-3 py-2" />
    </section>
  );
}
```
In `App.tsx` replace `<section aria-label="Terminal" className="h-full" />` with `<TerminalPane />` and import it. In `App.test.tsx`, mock it: `vi.mock("./features/terminal/TerminalPane", () => ({ TerminalPane: () => <div /> }));` (xterm needs a real canvas).

- [ ] **Step 5: Test, then try it by hand**

Run: `pnpm test; pnpm lint; pnpm typecheck` → Expected: pass.
Run: `pnpm tauri dev` and check:
1. The right pane shows a PowerShell prompt; typing `Get-Date` works.
2. Ctrl+K → "list resource groups" → Ctrl+Enter → `› az group list` appears, followed by output (or a sign-in error), then `exit N`, and the status strip shows the result.
3. Run `az login --use-device-code` from the palette. The device code prompt is readable and the strip shows Running with a live timer.
4. Press Stop on a long command → it ends within 3 s.
5. Ctrl+Shift+C copies a selection; Ctrl+V pastes.

- [ ] **Step 6: Commit**

```powershell
git add -A
git commit -m "feat(terminal): xterm pane with status strip, stop and clipboard keys" -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 15: Context bar (tenant, subscription, environment, sign-in)

**Files:**
- Create: `src/features/contexts/ContextBar.tsx`, `src/features/contexts/AzSegment.tsx`, `src/features/contexts/PacSegment.tsx`, `src/features/contexts/styles.ts`, `src/features/contexts/ContextBar.test.tsx`
- Modify: `src/App.tsx` (replace the header placeholder)

**Interfaces:**
- Consumes: `ipc.getContext`, `ipc.listSubscriptions`, `ipc.setSubscription`, `ipc.listPacProfiles`, `ipc.selectPacProfile`, `ipc.selectEnvironment`, `runInTerminal`, `useBridge`.
- Produces: `<ContextBar />`. Query key `["context"]`, which every switch and sign-in invalidates.

- [ ] **Step 1: Write the failing test** `src/features/contexts/ContextBar.test.tsx`

```tsx
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { AppContext } from "../../lib/schema";
import { ContextBar } from "./ContextBar";

const run = vi.fn((..._args: unknown[]) => Promise.resolve());
vi.mock("../terminal/runInTerminal", () => ({ runInTerminal: (...a: unknown[]) => run(...a) }));

let context: AppContext;
const setSubscription = vi.fn((_id: string) => Promise.resolve());
vi.mock("../../lib/ipc", () => ({
  ipc: {
    getContext: () => Promise.resolve(context),
    listSubscriptions: () => Promise.resolve([
      { id: "s1", name: "Northwind-Prod-01", tenantId: "t", isDefault: true },
      { id: "s2", name: "Northwind-Dev", tenantId: "t", isDefault: false },
    ]),
    setSubscription: (id: string) => setSubscription(id),
    listPacProfiles: () => Promise.resolve([]),
  },
}));

function renderBar() {
  return render(<QueryClientProvider client={new QueryClient()}><ContextBar /></QueryClientProvider>);
}

test("signed in shows tenant, subscription and environment", async () => {
  context = {
    az: { state: "signedIn", tenantId: "t", tenantName: "Northwind Traders", subscriptionId: "s1", subscriptionName: "Northwind-Prod-01", user: "ines@northwind.com" },
    pac: { state: "signedIn", profileName: "prod", user: "ines@northwind.com", environmentName: "Northwind (default)", environmentUrl: null },
  };
  renderBar();
  expect(await screen.findByText("Northwind Traders")).toBeInTheDocument();
  expect(screen.getByText("Northwind-Prod-01")).toBeInTheDocument();
  expect(screen.getByText("Northwind (default)")).toBeInTheDocument();
});

test("switch subscription", async () => {
  renderBar();
  await userEvent.click(await screen.findByRole("button", { name: /Azure: Northwind-Prod-01/ }));
  await userEvent.click(await screen.findByRole("button", { name: "Northwind-Dev" }));
  expect(setSubscription).toHaveBeenCalledWith("s2");
});

test("signed out offers sign in through the terminal", async () => {
  context = { az: { state: "signedOut" }, pac: { state: "missing" } };
  renderBar();
  await userEvent.click(await screen.findByRole("button", { name: /Azure: Signed out/ }));
  await userEvent.click(screen.getByRole("button", { name: "Sign in with a device code" }));
  expect(run).toHaveBeenCalledWith(["az", "login", "--use-device-code"], "az login --use-device-code", expect.anything());
  expect(screen.getByText(/Power Platform CLI not found/)).toBeInTheDocument();
});
```

- [ ] **Step 2: Run to verify failure**

Run: `pnpm vitest run src/features/contexts` → Expected: FAIL.

- [ ] **Step 3: Implement the segments and bar**

`src/features/contexts/AzSegment.tsx`:
```tsx
import { useState } from "react";
import * as Popover from "@radix-ui/react-popover";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CaretDown, Check, CloudSlash } from "@phosphor-icons/react";
import { ipc } from "../../lib/ipc";
import type { AzState } from "../../lib/schema";
import { runInTerminal } from "../terminal/runInTerminal";
import { popoverClass, segmentClass } from "./styles";

export function AzSegment({ az }: { az: AzState }) {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [tenant, setTenant] = useState("");
  const [error, setError] = useState<string | null>(null);
  const subs = useQuery({ queryKey: ["subscriptions"], queryFn: ipc.listSubscriptions, enabled: open && az.state === "signedIn" });
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ["context"] });
    void queryClient.invalidateQueries({ queryKey: ["subscriptions"] });
  };
  const signIn = (argv: string[]) => {
    setOpen(false);
    void runInTerminal(argv, argv.join(" "), { afterExit: refresh });
  };

  const label =
    az.state === "signedIn" ? az.subscriptionName : az.state === "signedOut" ? "Signed out" : "Azure CLI not found";

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger aria-label={`Azure: ${label}`} className={segmentClass}>
        {az.state === "signedIn" ? (
          <>
            <span className="text-muted">{az.tenantName ?? az.tenantId.slice(0, 8)}</span>
            <span className="text-faint">/</span>
            <span className="text-fg">{az.subscriptionName}</span>
          </>
        ) : (
          <>
            <CloudSlash size={14} className="text-warn" />
            <span className="text-warn">{label}</span>
          </>
        )}
        <CaretDown size={12} className="text-faint" />
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content align="start" sideOffset={6} className={popoverClass}>
          {az.state === "missing" && (
            <div className="grid gap-2 p-3">
              <p className="text-muted">Install the Azure CLI, then restart Bridge.</p>
              <code className="rounded-ctl bg-sunken px-2 py-1.5 font-mono text-[12px]">winget install Microsoft.AzureCLI</code>
            </div>
          )}
          {az.state === "signedIn" && (
            <div className="p-1">
              <p className="px-2.5 pt-2 pb-1 text-[12px] text-faint">Signed in as {az.user}</p>
              {subs.isLoading && <div className="mx-2.5 my-2 h-4 w-40 rounded bg-sunken" />}
              {(subs.data ?? []).map((s) => (
                <button
                  key={s.id}
                  type="button"
                  onClick={async () => {
                    setError(null);
                    try {
                      await ipc.setSubscription(s.id);
                      refresh();
                      setOpen(false);
                    } catch (err) {
                      setError(String(err));
                    }
                  }}
                  className="flex w-full items-center gap-2 rounded-ctl px-2.5 py-1.5 text-left hover:bg-bg"
                >
                  <span className="w-4">{s.id === az.subscriptionId && <Check size={14} className="text-accent-fg" />}</span>
                  <span className="flex-1 text-fg">{s.name}</span>
                </button>
              ))}
              {error && <p className="px-2.5 py-1 text-[12px] text-danger">{error}</p>}
            </div>
          )}
          {az.state !== "missing" && (
            <div className="grid gap-2 border-t border-line p-3">
              <div className="flex gap-2">
                <button type="button" onClick={() => signIn(["az", "login"])} className="rounded-ctl bg-accent px-2.5 py-1 font-medium text-on-accent">
                  {az.state === "signedIn" ? "Sign in again" : "Sign in"}
                </button>
                <button type="button" onClick={() => signIn(["az", "login", "--use-device-code"])} className="rounded-ctl border border-line-strong px-2.5 py-1 text-muted hover:text-fg">
                  Sign in with a device code
                </button>
              </div>
              <label className="grid gap-1 text-[12px] text-faint">
                <span>Tenant <code className="font-mono">--tenant</code> (optional)</span>
                <input
                  value={tenant}
                  onChange={(e) => setTenant(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && tenant.trim() && signIn(["az", "login", "--tenant", tenant.trim()])}
                  placeholder="contoso.onmicrosoft.com"
                  className="rounded-ctl border border-line-strong bg-bg px-2 py-1 text-[13px] text-fg outline-none focus:border-accent"
                />
              </label>
            </div>
          )}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
```

`src/features/contexts/PacSegment.tsx`:
```tsx
import { useState } from "react";
import * as Popover from "@radix-ui/react-popover";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CaretDown, Check, CloudSlash } from "@phosphor-icons/react";
import { ipc } from "../../lib/ipc";
import type { PacState } from "../../lib/schema";
import { runInTerminal } from "../terminal/runInTerminal";
import { popoverClass, segmentClass } from "./styles";

export function PacSegment({ pac }: { pac: PacState }) {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [env, setEnv] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const profiles = useQuery({ queryKey: ["pacProfiles"], queryFn: ipc.listPacProfiles, enabled: open && pac.state !== "missing" });
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ["context"] });
    void queryClient.invalidateQueries({ queryKey: ["pacProfiles"] });
  };
  const act = async (fn: () => Promise<void>) => {
    setError(null);
    setBusy(true);
    try {
      await fn();
      refresh();
      setOpen(false);
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  };
  const signIn = (argv: string[]) => {
    setOpen(false);
    void runInTerminal(argv, argv.join(" "), { afterExit: refresh });
  };

  const label =
    pac.state === "signedIn" ? pac.environmentName ?? "No environment" : pac.state === "signedOut" ? "Signed out" : "Power Platform CLI not found";

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger aria-label={`Power Platform: ${label}`} className={segmentClass}>
        {pac.state === "signedIn" ? (
          <>
            <span className="text-muted">Environment</span>
            <span className="text-fg">{label}</span>
          </>
        ) : (
          <>
            <CloudSlash size={14} className="text-warn" />
            <span className="text-warn">{label}</span>
          </>
        )}
        <CaretDown size={12} className="text-faint" />
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content align="start" sideOffset={6} className={popoverClass}>
          {pac.state === "missing" ? (
            <div className="grid gap-2 p-3">
              <p className="text-muted">Install the Power Platform CLI, then restart Bridge.</p>
              <code className="rounded-ctl bg-sunken px-2 py-1.5 font-mono text-[12px]">winget install Microsoft.PowerAppsCLI</code>
            </div>
          ) : (
            <>
              <div className="p-1">
                <p className="px-2.5 pt-2 pb-1 text-[12px] text-faint">Profiles</p>
                {(profiles.data ?? []).length === 0 && !profiles.isLoading && (
                  <p className="px-2.5 py-1.5 text-muted">No profiles yet. Sign in to create one.</p>
                )}
                {(profiles.data ?? []).map((p) => (
                  <button
                    key={p.index}
                    type="button"
                    disabled={busy}
                    onClick={() => void act(() => ipc.selectPacProfile(p.index))}
                    className="flex w-full items-baseline gap-2 rounded-ctl px-2.5 py-1.5 text-left hover:bg-bg"
                  >
                    <span className="w-4">{p.active && <Check size={14} className="text-accent-fg" />}</span>
                    <span className="text-fg">{p.name ?? `Profile ${p.index}`}</span>
                    <span className="min-w-0 flex-1 truncate text-[12px] text-faint">{p.user}</span>
                  </button>
                ))}
              </div>
              {pac.state === "signedIn" && (
                <label className="grid gap-1 border-t border-line p-3 text-[12px] text-faint">
                  <span>Switch environment <code className="font-mono">--environment</code></span>
                  <input
                    value={env}
                    disabled={busy}
                    onChange={(e) => setEnv(e.target.value)}
                    onKeyDown={(e) => e.key === "Enter" && env.trim() && void act(() => ipc.selectEnvironment(env.trim()))}
                    placeholder="Name, ID or URL, then press Enter"
                    className="rounded-ctl border border-line-strong bg-bg px-2 py-1 text-[13px] text-fg outline-none focus:border-accent"
                  />
                </label>
              )}
              {error && <p className="px-3 pb-2 text-[12px] text-danger">{error}</p>}
              <div className="flex gap-2 border-t border-line p-3">
                <button type="button" onClick={() => signIn(["pac", "auth", "create"])} className="rounded-ctl bg-accent px-2.5 py-1 font-medium text-on-accent">
                  Sign in
                </button>
                <button type="button" onClick={() => signIn(["pac", "auth", "create", "--deviceCode"])} className="rounded-ctl border border-line-strong px-2.5 py-1 text-muted hover:text-fg">
                  Sign in with a device code
                </button>
              </div>
            </>
          )}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
```

`src/features/contexts/styles.ts` (shared by both segments; kept separate to avoid a circular import):
```ts
export const segmentClass =
  "flex h-7 items-center gap-1.5 rounded-ctl px-2 text-[12px] transition-colors hover:bg-raised data-[state=open]:bg-raised";
export const popoverClass =
  "z-20 w-80 overflow-hidden rounded-pop border border-line-strong bg-raised text-[13px] shadow-pop";
```

`src/features/contexts/ContextBar.tsx`:
```tsx
import { useQuery } from "@tanstack/react-query";
import { ipc } from "../../lib/ipc";
import { useBridge } from "../../lib/store";
import { AzSegment } from "./AzSegment";
import { PacSegment } from "./PacSegment";

export function ContextBar() {
  const context = useQuery({ queryKey: ["context"], queryFn: ipc.getContext, staleTime: 60_000 });
  const setPaletteOpen = useBridge((s) => s.setPaletteOpen);
  return (
    <header aria-label="Context" className="flex h-10 shrink-0 items-center gap-1 border-b border-line bg-chrome px-2">
      {context.isLoading && (
        <div className="flex gap-3 px-2" aria-label="Loading sign-in state">
          <div className="h-3.5 w-44 rounded bg-raised" />
          <div className="h-3.5 w-32 rounded bg-raised" />
        </div>
      )}
      {context.isError && <span className="px-2 text-[12px] text-danger">Couldn't read sign-in state: {String(context.error)}</span>}
      {context.data && (
        <>
          <AzSegment az={context.data.az} />
          <span className="h-4 w-px bg-line" aria-hidden />
          <PacSegment pac={context.data.pac} />
        </>
      )}
      <button
        type="button"
        onClick={() => setPaletteOpen(true)}
        className="ml-auto flex h-7 items-center gap-2 rounded-ctl px-2 text-[12px] text-faint hover:bg-raised hover:text-muted"
      >
        Search commands
        <kbd className="rounded border border-line px-1.5 font-mono text-[11px]">Ctrl K</kbd>
      </button>
    </header>
  );
}
```
In `App.tsx` replace the `<header ... />` placeholder with `<ContextBar />`. Add `getContext: () => new Promise(() => {})` to the App test's ipc mock (it stays loading).

- [ ] **Step 4: Test, try it, commit**

Run: `pnpm test; pnpm lint; pnpm typecheck` → Expected: pass.
Run: `pnpm tauri dev` → Expected: the bar shows a skeleton for 1 to 3 s, then your real tenant and subscription. Switching subscription updates the bar. Sign in runs in the terminal and the bar refreshes when it exits.
```powershell
git add -A
git commit -m "feat(contexts): context bar with subscription, profile and environment switching" -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 16: End-to-end test (Playwright over WebView2 CDP)

**Files:**
- Create: `playwright.config.ts`, `e2e/smoke.spec.ts`
- Modify: `.gitignore` (add `test-results/`, `playwright-report/`)

**Interfaces:**
- Consumes: the debug build `src-tauri/target/debug/bridge.exe`, `BRIDGE_FAKE_RUNNER=1`, `BRIDGE_HOME`.

- [ ] **Step 1: Write the config and spec**

`playwright.config.ts`:
```ts
import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "e2e",
  timeout: 60_000,
  workers: 1,
  reporter: [["list"]],
});
```

`e2e/smoke.spec.ts`:
```ts
import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Browser, chromium, expect, type Page, test } from "@playwright/test";

const EXE = join(__dirname, "..", "src-tauri", "target", "debug", "bridge.exe");
const PORT = 9223;
let app: ChildProcess;
let browser: Browser;
let page: Page;

test.beforeAll(async () => {
  app = spawn(EXE, [], {
    env: {
      ...process.env,
      BRIDGE_FAKE_RUNNER: "1",
      BRIDGE_HOME: mkdtempSync(join(tmpdir(), "bridge-e2e-")),
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${PORT}`,
    },
    stdio: "ignore",
  });
  for (let i = 0; i < 60; i++) {
    try {
      browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  const context = browser.contexts()[0]!;
  page = context.pages()[0] ?? (await context.waitForEvent("page"));
  await page.waitForSelector("text=What do you want to do?");
});

test.afterAll(async () => {
  await browser?.close();
  app?.kill();
});

test("Ctrl+K, pick, fill, Ctrl+Enter runs the exact argv", async () => {
  await page.keyboard.press("Control+K");
  await page.getByRole("textbox", { name: "Search commands" }).fill("save secret");
  await expect(page.getByRole("option", { selected: true })).toContainText("az keyvault secret set");
  await page.keyboard.press("Enter");

  await page.getByLabel("Name", { exact: true }).fill("sql-conn");
  await page.getByLabel("Vault name").fill("kv-northwind-prod");
  await expect(page.getByLabel("Command preview")).toHaveText(
    "az keyvault secret set --name sql-conn --vault-name kv-northwind-prod",
  );

  await page.keyboard.press("Control+Enter");
  await expect(page.getByRole("status")).toContainText("Done in", { timeout: 15_000 });
  // The fake runner echoes its argv, proving the preview is what ran.
  await expect(page.locator(".xterm-rows")).toContainText("fake-run keyvault secret set --name sql-conn --vault-name kv-northwind-prod");
});

test("history shows the run with Tab in the palette", async () => {
  await page.keyboard.press("Control+K");
  await page.keyboard.press("Tab");
  await expect(page.getByRole("option").first()).toContainText("az keyvault secret set --name sql-conn");
  await page.keyboard.press("Escape");
});
```
In fake mode the context bar shows the real machine's state. That's fine, because no test asserts on it. Task 17 moves the `beforeAll`/`afterAll` setup into `e2e/app.ts` (exporting `page`) so a second spec can share it.

- [ ] **Step 2: Build and run**

```powershell
pnpm exec playwright install chromium
pnpm tauri build --debug --no-bundle
cargo build --manifest-path src-tauri/Cargo.toml --bin fake-cli
pnpm e2e
```
Add both build commands to a `"pree2e"` script in `package.json` so `pnpm e2e` always tests a fresh build:
`"pree2e": "tauri build --debug --no-bundle && cargo build --manifest-path src-tauri/Cargo.toml --bin fake-cli"`.
Expected: 2 passed. If `connectOverCDP` never connects, check that `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` reached the process (with no other bridge.exe already running, since WebView2 shares one browser process per user data folder).

- [ ] **Step 3: Commit**

```powershell
git add -A
git commit -m "test(e2e): drive the real app over WebView2 CDP with a fake runner" -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 17: Polish pass (impeccable + taste audit), README

**Files:**
- Modify: any UI file the audit flags; `e2e/smoke.spec.ts` (screenshots)
- Create: `README.md`

- [ ] **Step 1: Capture every state as screenshots**

Add `e2e/screens.spec.ts`, using the same `beforeAll`/`afterAll` as `smoke.spec.ts` (move them into `e2e/app.ts` and import from both). It saves full-window screenshots to `test-results/screens/`:
```ts
import { expect, test } from "@playwright/test";
import { page } from "./app";

const shot = (name: string) => page.screenshot({ path: `test-results/screens/${name}.png` });

async function openSecretForm() {
  await page.keyboard.press("Control+K");
  await page.getByRole("textbox", { name: "Search commands" }).fill("save secret");
  await page.keyboard.press("Enter");
}

test("capture every state", async () => {
  await shot("01-empty");
  await page.keyboard.press("Control+K");
  await page.getByRole("textbox", { name: "Search commands" }).fill("group");
  await shot("02-palette-results");
  await page.keyboard.press("Tab");
  await shot("03-palette-history");
  await page.keyboard.press("Escape");

  await openSecretForm();
  await page.getByLabel("Name", { exact: true }).fill("x");
  await page.getByLabel("Name", { exact: true }).fill("");
  await shot("04-form-error");

  await page.getByLabel("Name", { exact: true }).fill("slow");
  await page.getByLabel("Vault name").fill("kv-northwind-prod");
  await shot("05-form-filled");
  await page.keyboard.press("Control+Enter");
  await expect(page.getByRole("status")).toContainText("Running");
  await shot("06-running");
  await expect(page.getByRole("status")).toContainText("Done in", { timeout: 15_000 });
  await shot("07-success");

  await page.getByLabel("Name", { exact: true }).fill("fail");
  await page.keyboard.press("Control+Enter");
  await expect(page.getByRole("status")).toContainText("Exited with code 1", { timeout: 15_000 });
  await shot("08-failure");
});
```
Run `pnpm e2e`, then open the eight PNGs.

- [ ] **Step 2: Run the impeccable audit on the screenshots and UI code**

Invoke the `impeccable` skill in audit/critique mode on `src/features/**` and the screenshots, with this brief: "Desktop tool for IT admins, Graphite dark theme, one teal accent, Geist, calm and precise like Raycast or Linear. Check hierarchy, spacing rhythm, alignment of label and flag columns, focus visibility, empty, loading and error states, copy clarity, and keyboard flow."

- [ ] **Step 3: Run the taste pre-flight items that apply to product UI**

From `design-taste-frontend` section 14, check: zero em/en dashes in UI strings (`rg "[—–]" src`), one accent used everywhere, one radius system (6/10), button and form contrast, no CTA wrapping, no decorative status dots (the running dot is real state), Phosphor only (`rg "lucide" src` → none), reduced motion honoured, every animation motivated, no `h-screen`.

- [ ] **Step 4: Fix findings, re-run all checks**

Apply fixes that the spec allows. Anything that adds a feature goes in a note for v1, not into this build.
Run: `pnpm test; pnpm lint; pnpm typecheck; cargo test --manifest-path src-tauri/Cargo.toml; cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings; pnpm tauri build --debug --no-bundle; pnpm e2e` → Expected: everything passes.

- [ ] **Step 5: Write `README.md`**

```markdown
# Bridge

Find an `az` or `pac` command by describing what you want to do, fill in a form that shows the exact command as you type, and run it in the built-in terminal.

## Requirements (Windows 11)
- Azure CLI: `winget install Microsoft.AzureCLI`
- Power Platform CLI: `winget install Microsoft.PowerAppsCLI`
- For development: Rust (rustup), Visual Studio Build Tools with C++, Node 20+, pnpm

## Develop
pnpm install
pnpm tauri dev
pnpm test && cargo test --manifest-path src-tauri/Cargo.toml
pnpm catalog:build     # refresh the bundled command snapshot from your installed CLIs
pnpm tauri build --debug --no-bundle && pnpm e2e

Bridge never sees your credentials: sign-in runs through `az login` and `pac auth create` in the terminal.
```

- [ ] **Step 6: Commit**

```powershell
git add -A
git commit -m "polish: design audit fixes, state screenshots, README" -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

## Spec coverage check

| Spec item | Task |
|---|---|
| Catalog generation az (knack dump) and pac (help) | 5, 6 |
| Per-version cache, bundled snapshot, background rebuild, partial failure | 7 |
| Overlays merge, never required | 7 |
| `search_index` / `get_command` / `catalog_status` / `catalog://updated` | 7 |
| Ctrl+K palette, fuzzy + synonyms, recent, history filter, status line | 12 |
| Form: labels + flag names, required first, More options grouped, examples, secrets masked | 13 |
| Live preview from the same argv, Copy without secrets, Run + Ctrl+Enter, inline validation | 3, 13 |
| PTY runner, `argv[0]` check, launchers bypass .cmd, cancel Ctrl+C then kill | 5, 6, 8 |
| Persistent PowerShell, input routed to the active run | 8, 11, 14 |
| Redaction before storage | 4, 9 |
| History in SQLite, re-run fills the form only | 9, 12 |
| Context bar: tenant/subscription/environment, switching, sign-in in the terminal, missing CLI install hint | 10, 15, 12 |
| Graphite tokens, AA contrast, Geist, Phosphor, motion rules, keyboard map | 1, 11 to 15, 17 |
| Empty / loading / error states in every pane | 11 to 15, 17 |
| Tests: Rust fixtures + live ignored, Vitest, Playwright e2e | every task, 16 |
