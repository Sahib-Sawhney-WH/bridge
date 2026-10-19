# Bridge MVP: Design Spec

Date: 2026-10-18
Status: Approved in brainstorming, pending written review
Scope: Milestone 1 (MVP) from `CLAUDE.md`. v1 and v2 features each get their own spec later.

## 1. Goal

A Windows desktop app (Tauri 2) where an IT admin presses Ctrl+K, types what they want to do, picks an `az` or `pac` command, fills a form that shows the exact command live, and presses Ctrl+Enter to run it in an embedded terminal. Every MVP screen is fully finished. Nothing outside the list in section 2 ships.

## 2. Scope

### In
1. **Catalog generation** for `az` and `pac` on the user's machine, cached per CLI version, with a bundled snapshot so the first launch is instant.
2. **Ctrl+K palette**: fuzzy search over summary and command path for both CLIs. With nothing typed, it shows recent commands. A History filter lists past runs.
3. **Form pane**: a schema-driven form with a live command preview, Copy, and Run (Ctrl+Enter).
4. **Terminal pane**: xterm.js running a persistent PowerShell session, plus streamed output from commands run in a pseudo-terminal (PTY). Supports cancel.
5. **Single context**: a context bar with tenant, subscription and Power Platform environment, switching, and sign-in through the CLIs.
6. **History**: SQLite, redacted, re-run fills the form (never runs automatically).
7. **Dark theme (Graphite)** built on tokens, so a light theme can be added later by swapping values only.

### Out (deferred, not stubbed)
Guardrails and the PROD confirmation step, resolvers and live dropdowns, multi-context and `AZURE_CONFIG_DIR` isolation, JSON table view, runbooks, script export, Power Platform API OpenAPI enrichment, AI assist, signed MSI and auto-update, light theme, macOS. The context bar may show a PROD badge if a context is tagged, but there's no confirmation flow yet.

### Extensibility commitment
CLIs plug in through a `CliAdapter` interface. Adding a CLI later (azd, func, gh, kubectl...) means one new adapter and widening `CommandSchema.cli`. The MVP ships only `az` and `pac`.

## 3. Verified facts (probed 2026-10-18)

- **az 2.81.0** ships its own 32-bit Python 3.13 at `C:\Program Files (x86)\Microsoft SDKs\Azure\CLI2\python.exe`. Calling `azure.cli.core.file_util.create_invoker_and_load_cmds_and_args(get_default_cli())` loads **6,003 commands / 1,377 groups in ~11 s**. Per-argument `type.settings` gives `options_list`, `required`, `choices`, `default` and `help`. A naive `loader.load_arguments()` fails without an invocation context, so always use the docs-style loader above. Prints a harmless 32-bit cryptography warning on stderr, which must be ignored.
- **pac 2.13.1** (installed via winget at `%LOCALAPPDATA%\Microsoft\PowerAppsCLI\pac.cmd`) has no machine-readable help. `pac help` and `pac <noun> help` print a `Usage:` line followed by a two-column `name  description` list. A leaf command's usage shows flags as `--flag  description (alias: -x)`. Preview groups are prefixed `(Preview)`. Passing `--help` is an error ("unknown argument") but still prints the usage, so the parser must accept a non-zero exit code.
- Toolchain present: Rust 1.99.1 (MSVC), VS 2022 Build Tools, WebView2 155, Node, pnpm, git. No .NET SDK (not needed).

## 4. Architecture

```
React UI (palette | form | terminal | context bar)
   │  src/lib/ipc.ts  (typed invoke/listen only)
Rust core: catalog · runner · contexts · redact · history
   │  child processes / PTY
az (bundled Python dump script) · pac (help text) · PowerShell session
```

### 4.1 Rust modules (`src-tauri/src/`)

| Module | Responsibility | Public surface |
|---|---|---|
| `catalog/` | `trait CliAdapter { fn cli(&self) -> Cli; fn locate(&self) -> Option<Launcher>; fn version(&self, launcher: &Launcher) -> AppResult<String>; fn dump(&self, launcher: &Launcher, version: &str) -> AppResult<DumpResult> }`. A `Launcher` is the program plus prefix args and env, so a CLI starts without its `.cmd` shim; `DumpResult` holds the commands and any skipped groups. `az.rs` runs `scripts/az_dump_commands.py` with az's Python (`-I`), and the script writes JSON to stdout. `pac.rs` recursively walks `pac help` / `pac <noun> help` / `pac <noun> <verb> help`. `overlay.rs` merges `catalog/overlays/*.yaml`. `cache.rs` reads and writes `~/.bridge/catalog/<cli>-<version>.json`. | `search_index() -> IndexEntry[]` (id, cli, summary, status, risk; small enough to send whole), `get_command(id) -> CommandSchema` (full schema on demand, because the az catalog is several MB), `catalog_status()`, event `catalog://updated` |
| `runner/` | Validates `argv[0]` is a located adapter binary, spawns it through `portable-pty`, streams `runner://output` chunks, and emits `runner://exit {code, duration_ms}`. Cancel sends Ctrl+C, then kills after 3 s. Also owns the persistent PowerShell session for typing directly into the terminal. | `run_command(run_id, argv)`, `cancel(run_id)`, `shell_write(bytes)`, `shell_resize(cols, rows)` |
| `contexts/` | Reads state from `az account show -o json` and `pac auth list` / `pac env who`. Switches with `az account set`, `pac auth select` and `pac env select`. Sign-in flows run through the runner so they're visible. | `get_context()`, `list_subscriptions()`, `set_subscription(id)`, `list_pac_profiles()`, `select_pac_profile(i)`, `select_environment(url)` |
| `redact/` | `redact(argv, schema) -> Vec<String>`. Masks any value whose param is `secret`, or whose flag name matches `--password`, `--client-secret`, `--secret`, `--value` under `keyvault secret`, or `*-key`. The only path to logs or history. | function only |
| `history/` | sqlx + SQLite at `~/.bridge/history.db`: `id, ts, cli, command_id, argv_redacted (json), context (json), exit_code, duration_ms`. | `list_history(query, limit)`, internal `record()` |

Errors use `thiserror`, and there's no `unwrap()` outside tests. All IPC payloads are `serde` types mirrored in TypeScript.

### 4.2 Catalog lifecycle
1. On startup, load the bundled snapshot (`src-tauri/resources/catalog/`) or the newest cache, whichever matches the detected version first.
2. In the background, call `version()` for each located adapter. If no cache exists for that version, run `dump()` (az ~11-60 s), write the cache and emit `catalog://updated`.
3. If dumping fails partway (one az module raises), the script catches errors per module, records the skipped groups, and still emits everything else. The status line reports "N groups skipped".
4. The palette footer shows one status line: `az 2.81 · 6,003 commands · updated today`.

### 4.3 `CommandSchema`
Exactly as defined in `CLAUDE.md` (TypeScript type, Rust struct and fixtures change together). Mapping notes:
- az `type`: inferred from argparse settings (`choices` → enum, `action=store_true` → bool, `type=int` → int, known file params → file, `nargs` → list, else string). Risk comes from the verb heuristic in `CLAUDE.md` (stored, not acted on in the MVP). `supportsJsonOutput` is true for az.
- pac: `type` defaults to string. Flags without a value become bool where the help text says so. `status: "preview"` when prefixed `(Preview)`. `source.generatedFrom = "help"`.

### 4.4 Frontend (`src/`)
- `lib/ipc.ts`: typed wrappers for every command and event above. Components never import `@tauri-apps/api` directly.
- `lib/argv.ts`: `buildCommand(schema, values): BuiltCommand` (the argv plus the kind of each token) and `formatForDisplay(built, secretText = "••••"): string` (PowerShell quoting). Both the preview and Run use `buildCommand`. Secret values display as `••••` in the preview, and the real value goes only into the argv sent to Run.
- `features/palette`: Radix Dialog plus a fuzzy matcher (`fuzzysort`) over `summary + path + aliases`. Results are grouped by CLI, with keyboard navigation.
- `features/form`: renders `ParamSchema[]`. Required params first; optional params under a "More options" disclosure, grouped by `group`. Each field shows its friendly label on the left and the mono flag name on the right.
- `features/terminal`: xterm.js plus the fit and web-links addons, with a status strip above it (running spinner, exit code, duration, Stop).
- `features/contexts`: the context bar and its popovers.
- State: Zustand (`selectedCommand`, `formValues`, `activeRun`); TanStack Query (catalog, context, history).

## 5. Visual design: Graphite

Design read: a desktop product tool for IT admins, calm and precise like a precision instrument, Raycast and Linear in spirit, built on Tailwind + Radix primitives + Geist. Dials: variance 4, motion 4, density 6.

### Layout (chosen: B)
```
┌ context bar ─────────────────────────────────────────────────┐
│ [Northwind Traders ▾] [Northwind-Prod-01 ▾] [Env: Northwind Dev ▾]   Ctrl K │
├──────────── form (50%) ──────────┬──────── terminal (50%) ────┤
│ Title (plain English)            │ status strip: ● running 1.2s Stop │
│ Description · examples           │ xterm, full height                │
│ Required fields                  │                                   │
│ ▸ More options                   │                                   │
│ ── live preview (mono) [Copy] ── │                                   │
│ [Run  Ctrl ↵]                    │                                   │
└──────────────────────────────────┴───────────────────────────┘
```
The split is resizable (drag handle, min 360 px per pane), and the split position is remembered.

### Tokens (CSS variables, dark values)
| Token | Value | Use |
|---|---|---|
| `--bg` | `#16171a` | window |
| `--bg-sunken` | `#0f1012` | terminal, preview |
| `--bg-raised` | `#1d1f23` | inputs, popovers |
| `--chrome` | `#111214` | context bar |
| `--border` | `#26282d` | hairlines |
| `--border-strong` | `#2c2f35` | input borders |
| `--text` | `#e7e8ea` | primary |
| `--text-muted` | `#9a9ea6` | descriptions (6.7:1 on `--bg`) |
| `--text-faint` | `#858a93` | flag names, meta (5.2:1 on `--bg`, 4.8:1 on `--bg-raised`) |
| `--accent` | `#3fb8a3` | Run, focus ring, active |
| `--accent-text` | `#5fd0bb` | flags in preview, success |
| `--on-accent` | `#0b1f1b` | text on accent |
| `--danger-bg` / `--danger` | `#3a1a1c` / `#f2a7a5` | PROD badge, errors |
| `--warn` | `#e0b45c` | signed-out state |

One accent only. Radius scale: 6 px for controls and chips, 10 px for the palette and popovers. Shadows only on floating layers, tinted to the background. Every token pair meets WCAG AA (check in tests with a contrast script).

### Type and icons
Geist (UI) and Geist Mono (flags, preview, terminal), self-hosted with `font-display: swap`. Sizes 12, 13, 14 and 16 px; weights 400, 500 and 600. Phosphor icons at a single weight ("regular").

### Motion
Motivated motion only: palette open (scale 0.98→1, opacity, 140 ms), "More options" expand, the running indicator, and the preview updating as you type (no animation, instant). Everything collapses to instant under `prefers-reduced-motion`.

### Copy rules
Plain English, second person, no jargon in summaries, and no em dashes in UI text. The flag name appears next to every friendly label.

### Keyboard
| Keys | Action |
|---|---|
| Ctrl+K | Open palette (from anywhere, including the terminal) |
| ↑ ↓ Enter | Navigate and pick in palette |
| Tab | Move through form fields |
| Ctrl+Enter | Run |
| Ctrl+C (terminal focused) or the Stop button | Cancel run |
| Ctrl+` | Focus terminal |
| Ctrl+Shift+C / Ctrl+Shift+V (terminal focused) | Copy / paste in terminal (standard terminal behaviour) |

Copying the command preview is the Copy button only, so it doesn't clash with terminal shortcuts.

Focus is always visible (2 px accent ring with 2 px offset).

## 6. Data flow: running a command
1. Palette → `selectedCommand = schema`, form initialised from defaults.
2. Every keystroke → `buildCommand(schema, values)` → preview re-renders.
3. Ctrl+Enter → client-side validation → `ipc.runCommand(runId, argv)`.
4. Rust: check `argv[0]`, spawn in the PTY, stream output to xterm, emit exit.
5. Rust: `history.record(redact(argv, schema), context, exit, duration)`.
6. History re-run → loads schema + values back into the form; the user presses Run.

## 7. Error handling and states
| Situation | Behaviour |
|---|---|
| CLI not found | Badge in palette and context bar, with the install command and Copy (`winget install Microsoft.AzureCLI` / `winget install Microsoft.PowerAppsCLI`). The other CLI keeps working. |
| Catalog dump fails or is partial | Keep the last good cache or the bundled snapshot. Status line shows skipped groups, with details on click. |
| Signed out / token expired | Context segment turns amber with a "Sign in" action that runs `az login` (optional `--use-device-code`, `--tenant`) or `pac auth create` in the terminal. |
| Command exits non-zero | Status strip shows the exit code and duration in danger colour. Output stays in the terminal. No interpretation in the MVP. |
| Invalid form input | Inline error under the field. Run is disabled, and the first blocking reason is shown inline next to it. |
| PTY spawn failure | Status strip error with the OS message. History records exit code -1. |

Every pane has designed empty, loading (skeletons shaped like the content) and error states.

## 8. Testing
- **Rust**: parsers against `tests/fixtures/catalog/` (a recorded az dump subset, recorded pac help trees), redaction cases, argv validation, history repository on in-memory SQLite. Live tests are `#[ignore]` unless `BRIDGE_LIVE=1`.
- **TypeScript (Vitest + Testing Library)**: `buildCommand` and `formatForDisplay` (exhaustive: bools, lists, enums, quoting, secrets), form rendering from fixture schemas, palette ranking, keyboard flow at component level.
- **E2E (Playwright)**: Playwright attaches to the real app's WebView2 over the Chrome DevTools Protocol (`WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9223`, then `chromium.connectOverCDP`). This is the supported way to drive WebView2 with Playwright; tauri-driver speaks WebDriver, which Playwright doesn't use. Flow: Ctrl+K → pick → fill → Ctrl+Enter, with `BRIDGE_FAKE_RUNNER=1` swapping in a fixture catalog and an echo runner.
- **Copy button** copies the command with secret values replaced by `'<secret>'`, so secrets never reach the clipboard.
- `pnpm lint && pnpm typecheck` and `clippy -D warnings` must pass.

## 9. Repo layout
Follows `CLAUDE.md` (`src/features/*`, `src/lib/ipc.ts`, `src-tauri/src/*`, `src-tauri/scripts/az_dump_commands.py`, `catalog/overlays`, `tests/fixtures`, `e2e`). Adds `src/lib/argv.ts`, `src/styles/tokens.css`, `src-tauri/src/redact/` and `src-tauri/resources/catalog/` (bundled snapshot).

## 10. Open risks
- A full az dump including help text may take much longer than the 11 s table load. Mitigation: it runs in the background and the snapshot covers the first run.
- pac's help format may change between releases. Mitigation: fixture tests are re-recorded on each pac upgrade, and the parser tolerates unknown lines.
- Some az parameter types (`file`, `json`) can only be inferred heuristically. Mitigation: fall back to string with the help text visible. Overlays can correct types later.
