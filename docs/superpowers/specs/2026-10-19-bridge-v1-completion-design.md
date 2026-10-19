# Bridge v1 completion: Dropdowns, Table, Runbooks, Shipping, Cross-platform, More CLIs

**Date:** 2026-10-19
**Builds on:** the MVP spec (`2026-10-18-bridge-mvp-design.md`) and the contexts/guardrails spec (`2026-10-19-guardrails-contexts-design.md`), both merged to `main`.
**Delivery:** one spec, six parts. Each part gets its own plan and its own build-and-review cycle, in the order below, and ships working on its own.

| Part | What | Depends on |
|---|---|---|
| A | Live dropdowns (resolvers), plus the argv-path gate fix | contexts |
| B | Results table for JSON output | runner |
| C | Runbooks: capture, run, export, import | A, B, guardrails |
| D | Shipping: MSI/MSIX, signing hook, opt-in auto-update, light theme | — |
| E | Cross-platform: macOS and Linux | D (bundling, theme) |
| F | More CLIs: azd, func, kubectl | E (discovery is cross-platform from the start) |

## Decisions (settled in brainstorming)

1. Extra CLIs stay Microsoft-adjacent: **azd, func, kubectl (for AKS)**. AWS and GCP CLIs stay out of scope.
2. Packaging is **pipeline-ready without a certificate**:
   - Signing activates when certificate environment variables are present.
   - Auto-update is **off unless an update URL is configured**, so air-gapped installs never call out.
3. Runbooks use **capture plus YAML**. You add steps from the form or from history, and the YAML file is the source of truth.
4. The Bridge app itself runs on **Windows, macOS and Linux**. This moves macOS forward from v2 in CLAUDE.md.

## Non-goals

- AI assist, team runbook sync, admin policy files, audit export (v2).
- Writing to a resolver's source (resolvers only list).
- Editing the YAML of a runbook in a full visual builder (capture and an in-app step list only).
- Guarding commands typed into the raw terminal (unchanged from the guardrails spec).

## Product principles that bind every part

These come from CLAUDE.md:
- Never hide the command.
- Never touch credentials.
- Never auto-execute.
- Generated, not hand-written.
- Works offline and air-gapped.
- The raw terminal is always one click away.

These come from the conventions:
- argv arrays end to end. Shell quoting happens only in script export.
- Never log raw commands. History holds redacted argv only.
- No `unwrap()` outside tests. All IPC goes through `src/lib/ipc.ts`.
- The flag name sits next to every friendly label. WCAG AA in both themes. Full keyboard flow.
- Commits carry no Co-Authored-By or other AI attribution lines.

---

## Part A: Live dropdowns

### Resolver definitions

`resolvers/*.yaml`, bundled like overlays (dev reads them from the repo; release reads them from resources). One file per CLI:

```yaml
resolvers:
  resource-group:
    params: ["--resource-group", "-g"]
    cli: az
    argv: ["az", "group", "list", "-o", "json"]
    parse: json
    value: name
  location:
    params: ["--location", "-l"]
    cli: az
    argv: ["az", "account", "list-locations", "-o", "json"]
    parse: json
    value: name
    label: displayName
  subscription:
    params: ["--subscription"]
    cli: az
    argv: ["az", "account", "list", "-o", "json"]
    parse: json
    value: id
    label: name
  keyvault-name:
    params: ["--vault-name"]
    cli: az
    argv: ["az", "keyvault", "list", "-o", "json"]
    parse: json
    value: name
  environment:
    params: ["--environment", "-env"]
    cli: pac
    argv: ["pac", "env", "list"]
    parse: table
    value: "Environment URL"
    label: "Display Name"
```

- **`scope`** (optional): a list of command-path prefixes, e.g. `["az webapp"]`. It restricts a resolver to those commands, which is how `--name` gets per-group resolvers such as `az webapp list` for `az webapp *`. Matching rules:
  - A command uses the most specific scope that matches.
  - A resolver without a scope matches any command of its CLI.
- **`parse: json`:** the output must be a JSON array. `value` and `label` are dot paths into each element.
- **`parse: table`:** a fixed-width table parsed by header offsets, using character indices rather than bytes. `value` and `label` are column headers.
- **`parse: lines`:** one value per non-empty line, trimmed. No label.

### Loading rules

- A resolver whose argv is not low risk (by `guardrails::effective_risk`) is rejected at load and logged by id. Resolvers can only list.
- An unknown `cli`, a missing `value`, or a malformed file is skipped with a logged reason. Resolvers are never required: principle 4, and "never block on a resolver failing".
- `ParamSchema.resolver` is filled at catalog load by matching params against the resolvers. Overlays may set it explicitly.

### Running a resolver

- **When:** only when the field gains focus or you press its refresh button. Never on command selection.
- **How:** through a new `resolve(resolverId, commandId)` IPC. It runs in the active context with the same launcher env as runs (`AZURE_CONFIG_DIR`, the pac profile), via `run_capture`, not the PTY. Timeout is 20 s.
- **Cache:** in memory, keyed by (context id, resolver id), for 5 minutes. A context switch clears it.
- **Returns:** `{ options: {value, label?}[], error?: string }`. Errors are plain text with secrets redacted, and the raw output is never returned.
- **Where it goes:** resolver output is never written to history or logs.

### The field

A combobox:
- Free typing is always allowed.
- Options are filtered as you type. A label shows with its value when they differ.
- **States:**
  - **Loading:** a quiet skeleton row.
  - **Error:** inline "Couldn't load: …", plus a retry button.
  - **Empty:** "Nothing found. Type a value."
- **Keyboard:** Up/Down to move, Enter to pick, Esc to close.

### Gate fix (carried from guardrails)

`run_command` refuses an argv whose command path is interrupted by a flag before the path ends: any token starting with `-` before the last path token that the catalog knows. The error reads "Put the command path before any flags."
- **Path end:** the longest catalog id that is a prefix of the argv's non-flag tokens.
- **Unknown commands:** when no catalog id matches, argv must start with `cli` followed by at least one non-flag token, and no flag may come before the second token.

---

## Part B: Results table

- **Toggle:** a form toggle "Show results as a table" appears when `supportsJsonOutput` is true and the form has no `-o`/`--output` value. Turning it on adds `-o json` to the argv, so it is visible in the preview and copied with it. The default is off.
- **After a run:**
  - The output stream is also accumulated in memory for that run, capped at 20 MB, past which no table is offered.
  - On exit 0, if the accumulated text (ANSI stripped) parses as a JSON array of objects, or a single object, a "Table" tab appears next to "Terminal" in the right pane, with a count badge.
- **Table:**
  - Columns are the union of keys from the first 200 rows, in first-seen order.
  - Nested objects are flattened one level with dot keys. Deeper values and arrays show as compact JSON.
  - Click a header to sort; sorting is type-aware (numbers, ISO dates, strings).
  - A filter box filters across all cells.
  - "Copy as CSV" and "Copy cell" are offered.
  - Rendering is capped at 5,000 rows, with a "Showing 5,000 of N" notice.
- **Lifetime:** the parsed result lives in memory for the latest run only. It is never persisted and never sent to history, because output can contain secrets.
- **Accessibility:** a real `<table>`, sortable headers as buttons with `aria-sort`, and keyboard-reachable tabs.

---

## Part C: Runbooks

### File format

`~/.bridge/runbooks/<slug>.yaml`:

```yaml
name: Rotate a key vault secret
description: Sets a new secret version and lists versions.
variables:
  vault: { label: Key vault, default: kv-contoso-prod, resolver: keyvault-name }
  name: { label: Secret name }
  value: { label: New value, secret: true }
steps:
  - title: Set the new version
    argv: ["az", "keyvault", "secret", "set", "--vault-name", "${vault}", "--name", "${name}", "--value", "${value}"]
  - title: List versions
    argv: ["az", "keyvault", "secret", "list-versions", "--vault-name", "${vault}", "--name", "${name}"]
    stopOnFailure: false
```

- **Placeholders:** `${var}` is allowed only as a whole argv element or inside one element. It is substituted per element, never by joining.
- **Defaults:** a `secret: true` variable may not have a default. If one exists, the loader refuses the file.
- **Stop on failure:** `stopOnFailure` defaults to `true`.
- **Risk:** each step's risk is computed from the catalog at load (`effective_risk`), never read from the file.

### Capture

- "Add to runbook" appears next to Run in the form footer and on history rows. It opens a small picker: an existing runbook, or "New runbook…" with a name.
- **What's captured:** the current argv.
  - Values of secret params are replaced with a new secret variable (named after the flag), never stored.
  - From history, the redacted argv is used, and each `***` becomes a secret variable.
- **Runbook view:**
  - **Steps:** reorder (up/down buttons, keyboard accessible), rename, delete, and toggle stop-on-failure.
  - **Variables:** clicking a value chip in a step's argv offers "Make this a variable".
  - **Saving:** happens on each change, written atomically (temp file plus rename).

### Running

- **Variable panel:** opening a runbook shows the variables as a form, using the same Field component and resolvers as Part A. Secret variables are masked inputs. Their values live in memory only and are cleared when the runbook closes.
- **Step by step:** each step shows its resolved preview (secrets masked) and a Run button. The step runs through the normal `run_command` path, so the gate, the confirmations and history all apply. History rows carry `runbook: {name, step}` in their context JSON.
- **Run all:**
  - One confirmation lists every step.
  - It is disabled while any step is high risk, with the tooltip "This runbook has high-risk steps. Run it step by step."
  - It stops at the first failure unless that step has `stopOnFailure: false`.
  - It never runs while a modal or the palette is open.
- **Context:** the context in effect is the active one when you press Run. Switching mid-run is refused (existing rule).

### Export

PowerShell (`.ps1`), bash (`.sh`), GitHub Actions (`.yml`), Azure DevOps (`.yml`).
- **Quoting:** per shell from argv, in one tested function per target. This is the only shell quoting in Bridge.
- **Variables:**
  - **PowerShell, bash:** script parameters or arguments, with defaults where set.
  - **CI targets:** inputs.
- **Secrets:**
  - **PowerShell:** `Read-Host -AsSecureString`, or `$env:`.
  - **bash:** an env var that must be set.
  - **CI targets:** `${{ secrets.X }}` / `$(X)` secret variables.

  A secret value is never inlined.
- **Behaviour:** `set -euo pipefail` and `$ErrorActionPreference = 'Stop'` honour stop-on-failure. Steps with `stopOnFailure: false` get `|| true` (bash) or try/catch (PowerShell).
- **Flow:** the export shows a preview, then saves via the native save dialog.

### Import

Opening a `.yaml` file:
- validates the schema;
- warns, without refusing, about commands or flags missing from the catalog;
- copies the file into the runbooks folder.

### UI

A third palette tab, "Runbooks", lists them, with fuzzy search on name and description. Opening one replaces the form pane with the runbook view, and Esc returns to the form.

---

## Part D: Shipping

### Installers

- **Windows MSI:** from Tauri's WiX bundler. Per-machine install, suitable for Intune.
- **MSIX:** built by `scripts/package-msix.ps1` using MakeAppx from the Windows SDK, from the Tauri release build.

### Signing

- When `BRIDGE_SIGN_MODE` is `signtool` (with certificate thumbprint variables) or `trusted-signing` (Azure Trusted Signing endpoint, account and profile), the Tauri `signCommand` hook signs `bridge.exe`, the MSI and the MSIX.
- Without them the build is unsigned and prints one warning line.
- Certificates and secrets are never committed. CI reads them from secret stores.

### Auto-update

- Uses `tauri-plugin-updater`, signature-verified against a public key embedded at build time. The private key stays with you.
- **Off by default.** It turns on only when an update URL is set:
  - in Settings ("Check for updates from: URL"), or
  - in the policy registry value `HKLM\Software\Policies\Bridge\UpdateUrl`, which overrides Settings and locks it.
- **Behaviour:**
  - Bridge checks at startup and every 24 h when enabled.
  - It shows "Update available: <version>" in the status area.
  - It installs only when you click "Install and restart", and never while a run is in progress.

### Light theme

- A complete light token set in `tokens.css`, under `[data-theme="light"]`.
- **Setting:** a Settings entry "Theme: System / Light / Dark" (default System), persisted locally.
- **Contrast:** the AA contrast tests run for every token pair in both themes.
- **Terminal:** the xterm theme is rebuilt from tokens on theme change.

### Settings

A small Settings dialog (palette command "Settings", or Ctrl+,) holding:
- the theme;
- the update URL (disabled when set by policy);
- the default shell (Part E).

Stored in `~/.bridge/settings.json`.

### CI

`.github/workflows/build.yml`:
- lint, typecheck, test, cargo test, clippy, then bundle;
- uploads unsigned artifacts;
- signs when secrets exist.

It's ready for when the repo has a remote.

---

## Part E: Cross-platform

- **Embedded shell:**
  - **Windows:** the Settings default shell (PowerShell 5.1 by default; `pwsh` if found).
  - **macOS/Linux:** `$SHELL` (falling back to `/bin/zsh` on macOS and `/bin/bash` on Linux), or `pwsh` if chosen.
  - The runner's shell launcher becomes platform-aware, with no hard-coded `C:\` paths outside `#[cfg(windows)]`.
- **CLI discovery**, per platform in each adapter's `locate()`:
  - **az:**
    - macOS (Homebrew) and Linux (apt, rpm and pip installs): resolve `az` on PATH, read its script's interpreter or the Homebrew `libexec/bin/python`, and keep the `python -IBm azure.cli` launch.
    - Fallback: launch `az` directly and parse `--help`, per the existing CLAUDE.md fallback.
  - **pac:** the `dotnet tool` install (`~/.dotnet/tools/pac`) on all platforms.
- **PTY:** portable-pty on Unix. The runner tests become platform-neutral: `echo` via `/bin/sh -c` on Unix and `cmd /c` on Windows, plus a long command (`sleep`/`ping`) for cancel.
  - **Cancel:** sends SIGINT then kill on Unix, and Ctrl+C then kill on Windows.
  - The ConPTY cursor-reply handling stays `#[cfg(windows)]`.
- **Paths:** `~/.bridge` resolves via `dirs::home_dir` everywhere. Context folders work unchanged. `is_under` canonicalisation is tested on both.
- **Bundles:**
  - **macOS:** `.dmg` and `.app`, with the notarization hook active when Apple credentials are set (same pattern as Windows signing).
  - **Linux:** AppImage and `.deb`.
- **Auto-update:** works on all three with the same opt-in rule. The policy key is Windows only; macOS and Linux use `/etc/bridge/policy.json` with `updateUrl`.
- **CI:** a matrix over `windows-latest`, `macos-latest` and `ubuntu-latest` for test and bundle. E2E stays Windows-only (WebView2 CDP). macOS and Linux get the Rust and Vitest suites plus a smoke launch.
- **Keyboard:** shortcuts show Cmd on macOS and Ctrl elsewhere. The handlers accept `metaKey` on macOS.

---

## Part F: More CLIs (azd, func, kubectl)

- **Adapter:** the `Cli` enum gains `Azd`, `Func` and `Kubectl`. A shared help-walk adapter, generalized from pac's, recursively reads `<cli> <path> --help` for cobra-style help (azd, kubectl) and func's help format.
  - Each CLI supplies its rules: section headers, the flag-line regex, and its depth cap.
  - Results are normalized to `CommandSchema`, cached per version and snapshot-bundled exactly like az and pac.
- **Context isolation:**
  - **kubectl:** each Bridge context gets `KUBECONFIG=~/.bridge/contexts/<id>/kube/config`. Default uses the normal `~/.kube/config`. `az aks get-credentials` run in a context writes there. A kube segment in the top bar appears when kubectl is installed. It shows the current kube context, and a switcher runs `kubectl config use-context` (in the active Bridge context).
  - **azd:** `AZD_CONFIG_DIR=~/.bridge/contexts/<id>/azd` per context.
  - **func:** no sign-in of its own; it inherits az's `AZURE_CONFIG_DIR`.
- **Risk:** verb heuristics, plus overlays in `catalog/overlays/{azd,func,kubectl}.yaml`.
  - **High:** kubectl `delete`, `drain`, `cordon`, `replace --force`; azd `down`.
  - **Medium:** kubectl `apply`, `scale`, `rollout`; azd `up`, `deploy`; func `azure functionapp publish`.
- **Secrets:** `is_secret_flag` gains kubectl `--token`, `--password`, `--client-key`, plus `--from-literal` values for `create secret`. azd `env set` values are treated as secret.
- **Resolvers:**
  - kubectl `--namespace`/`-n`: `kubectl get ns -o json`, value `metadata.name`.
  - kubectl `--context`: `kubectl config get-contexts -o name`, as one value per line (`parse: lines`).
  - azd `--environment`/`-e`: `azd env list --output json`, value `Name`.
- **Install hints:** per-CLI install commands in the existing install popover pattern, per platform.

---

## Testing (every part)

- **Rust:** unit tests for resolver loading and risk rejection, JSON and table parsing (including non-ASCII), and the gate path fix.
  - **Runbooks:** parse, substitution and secret refusal.
  - **Export:** quoting per target, golden files tested against tricky argv (spaces, quotes, `$`, backticks, newlines, leading `-`).
  - **Settings:** load and policy override, help-walk parsing per CLI from recorded fixtures, and the per-context env for each CLI.
- **Vitest:**
  - **Components:** the combobox states, the table (sort, filter, caps, CSV) and the runbook view (capture, make-variable, reorder, run-all disabled with high risk).
  - **Settings and theme:** the Settings dialog, theme switching, and the AA contrast tests in both themes.
- **E2E (Windows, fake runner):**
  - a resolver-backed dropdown (the fake CLI returns fixture JSON for `group list`);
  - the table tab after a JSON run;
  - capturing two steps into a runbook and running it step by step;
  - exporting to bash and comparing against a golden file;
  - switching the theme to light.
- **Live tests** (`BRIDGE_LIVE=1`): a real `pac admin list` fixture refresh, and az/azd/kubectl discovery on each OS in CI.

## Acceptance criteria

1. Focusing `--resource-group` in a signed-in context lists that context's resource groups, and typing any other value still works offline.
2. A JSON-capable command run with "Show results as a table" shows a sortable table, and the exact `-o json` was visible in the preview.
3. You can capture three steps from the form, make one value a variable, run the runbook step by step with every guardrail applying, and export it to all four formats. No secret value appears in any file.
4. A signed build is produced when certificate variables are set. With no update URL configured, Bridge makes no network calls of its own.
5. Light and dark themes both pass AA, and switching needs no restart.
6. The app launches, finds az and pac, runs a command and opens a shell on Windows, macOS and Linux.
7. azd, func and kubectl commands appear in the palette when installed, run in the active context with isolated config, and follow the same risk and secret rules.
8. All suites pass on each part's merge, including e2e on Windows and the CI matrix on all three operating systems.
