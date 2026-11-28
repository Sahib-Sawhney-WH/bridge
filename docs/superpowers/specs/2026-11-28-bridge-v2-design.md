# Bridge v2: Admin Policy, Audit Export, Team Runbook Libraries, Optional AI Assist

**Date:** 2026-11-28
**Builds on:** Bridge v1 (`2026-10-18-bridge-mvp-design.md`, `2026-10-19-guardrails-contexts-design.md`, `2026-10-19-bridge-v1-completion-design.md`, `2026-10-19-runbook-step-outputs-design.md`), all merged to `main` (v1 also pulled macOS/Linux and `azd`/`func`/`kubectl` forward).
**Delivery:** one spec, four parts. Each part gets its own implementation plan and build-and-review cycle, in the order below, and ships working on its own.

| Part | What | Depends on |
|---|---|---|
| A | Admin policy file (blocked commands, required confirmations, prod rules, feature locks) | `policy.rs`, `guardrails.rs` |
| B | Audit export (filtered redacted history export to CSV / JSON / JSONL) | `history.rs`, Part A (records policy/confirm outcomes) |
| C | Team runbook library (shared / Git-synced folders, read-only badges, copy to personal) | `runbooks/store.rs`, Part A (policy-pushed libraries) |
| D | Optional AI assist (off by default, catalog-grounded form pre-fill, pluggable endpoints) | `catalog/`, Part A (`allowAi` and endpoint allowlist) |

## Decisions (settled in brainstorming)

1. **Unified policy file on all OSes:** structured org rules live in JSON at `%ProgramData%\Bridge\policy.json` on Windows and `/etc/bridge/policy.json` on macOS/Linux. On Windows, `HKLM\Software\Policies\Bridge` continues to support `UpdateUrl` (backwards compatible) plus an optional `PolicyPath` value to point at another local policy file.
2. **Folder-first team runbook libraries:** mount any local, OneDrive/SharePoint, or git-cloned directory (read-only by default), with an optional manual **Refresh (`git pull --ff-only`)** button when `.git` is present that shells out to local `git`. No Bridge cloud service and no stored Git credentials.
3. **Catalog-grounded, opt-in AI assist:** off by default, never auto-executes, never pre-fills secrets, validates every suggested command and flag against the local `CommandSchema`. Backends share the OpenAI Chat Completions wire protocol:
   - Azure OpenAI / Microsoft Foundry (using Entra ID tokens from `az account get-access-token`, zero stored API keys),
   - Local OpenAI-compatible servers (Ollama / Foundry Local on `localhost`, offline/air-gapped),
   - Generic OpenAI-compatible `https://` endpoints (API key via `BRIDGE_AI_API_KEY` env var or OS credential store — never written to `settings.json`).

## Non-goals

- Cloud-hosted Bridge sync service, user accounts, or telemetry.
- Storing passwords, Git tokens, or AI API keys in `settings.json` or any plaintext file under `~/.bridge`.
- AI auto-executing commands or generating unvalidated shell scripts outside `CommandSchema`.
- Guarding commands typed directly into the raw terminal pane (unchanged from v1).

## Product principles that bind every part

- Never hide the command.
- Never touch credentials.
- Never auto-execute.
- Generated, not hand-written.
- Works offline and air-gapped.
- The raw terminal is always one click away.

Conventions (unchanged from v1):
- argv arrays end to end; shell quoting only in script export.
- Never log raw commands; history and audit exports hold redacted argv only.
- No `unwrap()` outside tests; all IPC through `src/lib/ipc.ts`; `clippy -D warnings`; strict TypeScript.
- WCAG AA contrast in both light and dark themes; full keyboard flow.
- Plain commit messages with no `Co-Authored-By` or AI attribution lines.

---

## Part A: Admin Policy File

### Location and precedence

- **Windows:**
  1. Check `HKLM\Software\Policies\Bridge` (read-only):
     - `PolicyPath` (`REG_SZ`, optional): overrides the default file path `%ProgramData%\Bridge\policy.json`.
     - `UpdateUrl` (`REG_SZ`, optional): backwards-compatible override for `updateUrl` (takes precedence over `updateUrl` in `policy.json` if present).
  2. Read `%ProgramData%\Bridge\policy.json` (or `PolicyPath` when set).
- **macOS / Linux:** read `/etc/bridge/policy.json`.
- **Tests / dev only:** `BRIDGE_POLICY_PATH` is honored **only** under `#[cfg(any(test, debug_assertions))]` so release builds can never be bypassed by a non-admin environment variable.

### Fail-closed rules

- A missing policy file and missing registry key means **no policy active** (identical to v1 defaults).
- If a policy file (or `PolicyPath`) exists but is unreadable, malformed JSON, not a JSON object, has an unsupported `version` (only `version: 1` or omitted `version` for backwards-compatible v1 `{"updateUrl": "..."}` files is accepted), or contains invalid rule types:
  - Updates are turned off and locked (`UpdatesOff`).
  - AI assist is disabled and locked (`allowAi = false`).
  - All command execution through `run_gate` and `run_command` is **blocked** with `"Your organization's policy file couldn't be read. Contact your administrator."` so a broken policy can never silently bypass org guardrails.

### Schema (`policy.json`)

```json
{
  "version": 1,
  "updateUrl": "https://updates.contoso.com/bridge.json",
  "blockedCommands": [
    { "pattern": "az role assignment delete", "reason": "Use PIM for role changes." },
    { "pattern": "kubectl delete namespace", "reason": "Namespace deletion requires a change ticket." }
  ],
  "requireTypedConfirm": [
    { "pattern": "az group delete", "reason": "Always confirm resource group deletion." },
    { "pattern": "azd down" }
  ],
  "productionTenants": ["11111111-2222-3333-4444-555555555555"],
  "productionSubscriptions": ["22222222-3333-4444-5555-666666666666"],
  "productionKubeContexts": ["aks-*-prod"],
  "allowAi": false,
  "allowedAiEndpoints": ["https://contoso-openai.openai.azure.com"],
  "runbookLibraries": [
    { "name": "Contoso Ops", "path": "C:\\ProgramData\\Contoso\\BridgeRunbooks" }
  ]
}
```

### Rule evaluation (Rust, pure functions)

- **Command pattern matching:** patterns are whitespace-normalized command prefixes (e.g. `"az keyvault secret"` matches `az keyvault secret set` and `az keyvault secret delete`; `"kubectl"` matches all `kubectl` commands). Matching is case-insensitive on command tokens and checked against both the resolved catalog `command_id` and the argv's leading path tokens (after `path_is_clean`).
- **Precedence:**
  1. Corrupt policy → `Gate::Blocked`
  2. `blockedCommands` match → `Gate::Blocked { reason }` (default reason: `"Blocked by your organization's policy."`)
  3. `requireTypedConfirm` match → `Gate::TypeName` (even for Low/Medium risk or non-PROD contexts; uses standard target flag extraction or context name)
  4. Effective production flag: `context.production || matches_prod_tenant || matches_prod_subscription || matches_prod_kube_context` (simple `*` glob on kube context name; exact case-insensitive match on tenant/subscription IDs or names)
  5. Normal v1 `guardrails::gate(risk, effective_production, argv, context_name)`
- **Enforcement:** evaluated identically in `run_gate` (UI preview) and `run_command` (authoritative backend gate). Policy is re-read on each gate/run/settings/runbooks call (stat/mtime cached or direct small-file read) so IT policy updates apply without restarting Bridge.

### UI

- **Forms & runbooks:** blocked commands show a clear policy badge, disable Run, and display the organization's `reason`. Run all is blocked while any step matches a `blockedCommands` rule.
- **Context bar:** when a policy production rule elevates a non-PROD context to production, the **PROD** badge appears automatically (with tooltip `"Marked production by your organization's policy."`).
- **Settings:** read-only **Organization policy** summary section showing active rule counts, locked update URL, AI policy state, and policy-mounted runbook libraries.

---

## Part B: Audit Export

### Data model & privacy

- **Backwards-compatible migration (`history.rs`):** keep all existing columns. Enrich recorded entries with structured confirmation/policy metadata inside the `history` table (additive nullable columns via `ALTER TABLE`, defaulting to `NULL` for v1 rows):
  - `context_id TEXT`
  - `context_name TEXT`
  - `production INTEGER`
  - `confirmation TEXT` (`"none" | "repeat" | "typeName" | "loop" | "policy_typeName"`)
  - `policy_blocked INTEGER` (`0 | 1`, optionally logging policy-blocked attempts with `exit_code = NULL`, `duration_ms = 0`, and reason in `context`)
- **Privacy invariant:** audit export reads only from `history.db` (which already stores redacted argv only) and runs `redact::redact` defensively during export so secrets can never leak into exported files.

### Query & export IPC

- `query_history(filter: HistoryFilter)` — supports:
  - `query`: multi-term text search (existing backslash/LIKE escaping),
  - `cli`: optional CLI filter (`az` | `pac` | `azd` | `func` | `kubectl`),
  - `contextName`: optional context filter,
  - `fromTs` / `toTs`: optional epoch-ms range,
  - `outcome`: `"all" | "success" | "failed" | "blocked"`,
  - `productionOnly`: optional bool,
  - `limit` / `offset` (default preview cap 500; export streams up to a generous cap e.g. 100,000 rows).
- `export_audit(filter: HistoryFilter, format: "csv" | "json" | "jsonl", path: PathBuf)`:
  - **CSV:** RFC 4180 with UTF-8 BOM option or standard UTF-8; columns: `timestamp_utc,cli,command_id,command,context_name,production,tenant,subscription,pac_environment,kube_context,runbook,confirmation,exit_code,duration_ms`. Neutralizes spreadsheet formula injection (`=`, `+`, `-`, `@`, `\t`, `\r` prefixed with `'`) in text fields.
  - **JSON:** `{ exportedAt, bridgeVersion, filters, count, entries: [...] }`.
  - **JSONL:** one JSON object per line (SIEM-friendly for Sentinel/Splunk).
  - Atomic write (UUID `.tmp` + rename, cleaned up on error).

### UI

- **Entry points:** **Export audit…** button in the Palette's History tab, plus a button in Settings.
- **Dialog (`AuditExportDialog`):**
  - Date range presets (Today, Last 7 days, Last 30 days, All time, Custom dates), Context selector, CLI selector, Outcome selector, Production-only toggle, and search box.
  - Live count of matching entries + compact preview table of the latest 5 matching rows.
  - Format radio buttons: **CSV (.csv)**, **JSON (.json)**, **JSON Lines (.jsonl)**.
  - Native Save dialog → writes file and shows confirmation with path and exported row count.

---

## Part C: Team Runbook Library

### Library sources

1. **Personal (`~/.bridge/runbooks`):** always present, read-write (`libraryId: null`).
2. **User-mounted libraries:** configured in `settings.json` (`runbookLibraries: [{ id, name, path, readOnly }]`). Users add any local folder (Git clone, OneDrive/SharePoint synced folder, SMB share) via native folder picker in Settings. Default `readOnly: true`.
3. **Policy-mounted libraries:** configured in Part A `policy.json` (`runbookLibraries: [{ name, path }]`). Always `readOnly: true`, locked (cannot be removed or toggled writable in Settings).

### Backend (`runbooks/store.rs` & `ipc.rs`)

- Composite identity `(libraryId: Option<String>, slug: String)`.
- `RunbookSummary` and `LoadedRunbook` gain:
  - `libraryId: Option<String>` (`None` = Personal),
  - `libraryName: Option<String>`,
  - `readOnly: bool`,
  - `gitStatus?: { isRepo: boolean, branch?: string, commit?: string }` (on library summary, computed lazily/fast without network).
- All mutating runbook IPCs (`save_runbook`, `delete_runbook`, `create_runbook`, `import_runbook`) enforce `!read_only` in Rust and refuse writes to read-only libraries.
- New IPCs:
  - `copy_runbook_to_personal(libraryId, slug)` → copies the exact raw YAML text into `~/.bridge/runbooks` (with free slug deduplication) and returns the new editable `LoadedRunbook`.
  - `refresh_runbook_library(libraryId)` → if the library folder is a Git repository and `git` is on PATH, runs `git -C <path> pull --ff-only` via `run_capture` (30 s timeout, no credentials touched or stored, redacted error message on failure). Never runs automatically on a timer so air-gapped/offline behavior stays strict.
- Path hygiene: library paths are canonicalized; symlink escape outside the library root is refused; individual malformed `.yaml` files are reported in `skipped` without breaking the library.

### UI

- **Settings → Runbook libraries:** list of mounted libraries (policy-locked ones shown with an Organization badge), **Add folder…** button (native directory picker + friendly name + read-only toggle), **Remove** button for user-mounted folders, and **Refresh (`git pull`)** button for Git-backed folders.
- **Palette → Runbooks tab:** groups runbooks by library (`Personal`, then each mounted library in order), shows a subtle **Read-only** pill on read-only libraries, and includes a **Refresh** icon button on Git-backed library headers.
- **Runbook view:** read-only runbooks allow filling variables, running steps / Run all (with full guardrails and policy checks), and exporting to scripts. Editing actions (Move up/down, Delete step, Make variable, Keep edit, Rename) are hidden/disabled, replaced by a clear **Read-only · Copy to Personal** header action.

---

## Part D: Optional AI Assist

### Principles & guardrails

- **Off by default:** `settings.ai.enabled` defaults to `false`. Zero network calls are made until enabled and configured.
- **Policy controlled:** if Part A policy has `allowAi: false`, AI assist is completely hidden/disabled and backend `ai_suggest` returns an error. If `allowedAiEndpoints` is non-empty, only endpoints whose origin matches an allowed entry are permitted.
- **Never auto-executes:** AI returns candidate commands + proposed form values. Picking a suggestion loads the command into the form with validated values pre-filled; the human reviews the live command preview and presses Run.
- **Privacy & minimal context:** only the user's natural-language prompt and the top-N (up to 20) matching local `CommandSchema` summaries + parameter metadata are sent to the model. Never sends secrets, history entries, terminal output, environment variables, or kubeconfig/auth tokens.
- **Strict validation in Rust:**
  - Every suggested `commandId` must exist in `CatalogService`. Unknown IDs are dropped.
  - Every suggested param key must match a `ParamSchema.name` (or alias, normalized to canonical `name`) on that command. Unknown flags are dropped and counted in `droppedFlags` so the UI can note `"Dropped 1 unsupported flag."`.
  - **Secret params (`p.secret == true`) are always stripped** — AI can never pre-fill a password, token, or key.
  - Value types are validated: `bool` must be boolean, `enum` must match `choices` (case-insensitive, normalized to choice casing), `int` must parse as integer, `list`/`string`/`json`/`file` must be string. Invalid values are dropped rather than injecting garbage.
  - Each suggestion is checked against Part A policy (`blocked` flag + `blockReason`) and risk (`risk`).

### Providers & credentials

All providers use a single small Rust HTTP client (`reqwest` with rustls, already compatible with Tauri's dependency tree, 30 s timeout) speaking the OpenAI Chat Completions JSON format:

1. **Azure OpenAI / Microsoft Foundry (`azureOpenAi`)**:
   - Config: `endpoint` (`https://<resource>.openai.azure.com` or Foundry inference endpoint), `deployment`, `apiVersion` (default `2024-10-21`).
   - Auth: defaults to **Entra ID via `az account get-access-token --resource https://cognitiveservices.azure.com -o json`** in the active context (zero stored API keys!). Optional fallback to API key via OS keychain / `BRIDGE_AI_API_KEY`.
2. **Local OpenAI-compatible (`local`)**:
   - Config: `endpoint` (restricted strictly to `http://localhost`, `http://127.0.0.1`, or `http://[::1]` — rejects non-loopback `http://`), `model` (e.g. `llama3.1`, `qwen2.5-coder`, `phi-4`).
   - Auth: none. Works 100% offline / air-gapped with Ollama, Foundry Local, or LM Studio.
3. **OpenAI-compatible HTTPS (`openaiCompatible`)**:
   - Config: `endpoint` (`https://...`), `model`.
   - Auth: API key stored in OS credential store (`keyring` crate) or read from `BRIDGE_AI_API_KEY` environment variable — **never** stored in `settings.json` and never returned to the frontend (only a boolean `hasApiKey` is sent to the UI).

### UI

- **Settings → AI assist:**
  - Locked banner when disabled by Admin Policy (`allowAi: false`) or restricted to `allowedAiEndpoints`.
  - Enable switch (off by default), provider selector, endpoint/deployment/model fields, API key input (writes directly to OS keychain, never shown back), and **Test connection** button.
  - Clear privacy note explaining what is sent (your prompt + matching command schemas only; never secrets, history, or terminal output).
- **Command Palette:**
  - When AI assist is enabled (and not locked off), pressing **Ask AI** (button in the palette footer or dedicated shortcut/tab when a query is typed) calls `ai_suggest(prompt)`.
  - Shows loading state, then 1–3 catalog-grounded command cards: command ID, risk tag (or Policy Blocked badge), plain-English explanation, and a preview of the exact pre-filled flags.
  - Pressing Enter / clicking opens the command in `CommandForm` with the validated values pre-filled (focusing the first missing required field) — never running it.

---

## Testing (every part)

- **Part A (Rust + Vitest + E2E):** policy file parsing, fail-closed on corrupt/unreadable files, Windows HKLM `UpdateUrl` + `PolicyPath` compatibility, prefix matching against interleaved flags, `Blocked` and `requireTypedConfirm` enforcement in `run_gate` and `run_command`, production tenant/subscription/kube-context elevation, Settings policy summary UI, and e2e test with a debug policy file blocking a command.
- **Part B (Rust + Vitest + E2E):** SQLite migration preserving v1 rows, filtered queries (date/CLI/context/outcome/production/text), CSV formula-injection neutralization, JSON and JSONL schema round-trip, secret-absence invariant, `AuditExportDialog` tests, and e2e export check.
- **Part C (Rust + Vitest + E2E):** multi-library listing & composite `(libraryId, slug)` loading, read-only write refusal in Rust, `copy_runbook_to_personal` slug deduplication, symlink escape rejection, `git pull --ff-only` against a local bare test repo, Settings library manager + read-only RunbookView UI tests, and e2e flow opening and copying a mounted team runbook.
- **Part D (Rust + Vitest):** strict catalog grounding (unknown command IDs, unknown flags, invalid enum choices, and secret params are all dropped), policy `allowAi: false` and `allowedAiEndpoints` enforcement, loopback-only enforcement for `local` `http://`, mock HTTP server tests for all three provider formats (zero real network in CI), zero-secret-in-settings test, and Palette/Settings UI tests.

## Acceptance criteria

1. **Admin policy:** Deploying a `policy.json` with a blocked command immediately blocks that command in both UI and backend with the org's reason, and a corrupt policy file fails closed.
2. **Audit export:** Filtering history by context, CLI, and date range and exporting to CSV, JSON, and JSONL produces valid, complete, redacted files with zero secrets.
3. **Team runbook library:** Mounting a shared or Git-backed folder displays its runbooks alongside personal ones as read-only, lets you run them with full guardrails, refresh via `git pull --ff-only`, and copy one to Personal for editing.
4. **Optional AI assist:** Off by default with zero network calls; when enabled (and allowed by policy), describing a task returns only real catalog commands with validated non-secret flags that pre-fill the form and never auto-run.
5. **No regressions:** All v1 suites (`lint`, `typecheck`, `vitest`, `cargo test --features dev-bins`, `clippy -D warnings`, `playwright e2e`) stay green at every part's merge.
