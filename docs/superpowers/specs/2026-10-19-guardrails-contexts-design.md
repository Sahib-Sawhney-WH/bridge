# Bridge v1, part 1: Contexts and guardrails

**Date:** 2026-10-19
**Builds on:** `docs/superpowers/specs/2026-10-18-bridge-mvp-design.md` (merged to `main` at `03c0552`)
**Milestone:** v1. Multi-context with `AZURE_CONFIG_DIR` isolation, guardrails, and the PROD badge. Resolvers, the JSON table, runbooks and packaging are later parts of v1.

## Goal

An MSP admin can keep one context per client tenant, see at a glance which one is active and whether it is production, and cannot run a high-risk command against production by accident.

## Decisions (settled in brainstorming)

1. **Production is a manual toggle.** When a context's environment reports type Production, Bridge shows a hint suggesting the toggle. It never sets the flag itself.
2. **The existing `~/.azure` sign-in becomes the built-in "Default" context.** It has no `AZURE_CONFIG_DIR`. Every new context gets its own folder.
3. **Guardrails are enforced in Rust, and the UI explains them.** The backend refuses a high-risk run in a PROD context unless the request carries the correct typed name. This makes the check apply to every caller, including future runbooks and AI-filled forms.

## Non-goals

- Isolating pac sign-ins per context. pac auth profiles are machine-wide, so a context only *references* a profile.
- Guarding what the user types into the raw PowerShell terminal. The terminal is the deliberate escape hatch (principle 6). This limit is written in the README.
- Policy files and org-wide blocked commands (v2).
- Resolvers. The `--environment` pre-fill below is the only parameter Bridge fills from the context.

---

## 1. Contexts

### Data model

```rust
pub struct Context {
    pub id: String,                 // "default" or a uuid v4
    pub name: String,               // "Contoso", unique (case-insensitive), 1–60 chars
    pub production: bool,
    pub az_config_dir: Option<PathBuf>, // None only for "default"
    pub pac_profile: Option<String>,    // pac auth profile name
    pub pac_environment: Option<String>,// environment URL, e.g. https://contoso.crm.dynamics.com/
    pub created_at: i64,
}
```

TS mirror in `src/lib/contexts.ts` (camelCase). Storage is a new `contexts` table in the existing SQLite DB at `~/.bridge/bridge.db`, plus a one-row `settings` table holding `active_context_id`. On first run the migration inserts `default` (name "Default", production false, all optionals null) and makes it active. If the DB is unavailable (the existing in-memory history fallback), contexts fall back the same way: only Default exists, and it is not persisted.

- Non-default contexts get `az_config_dir = ~/.bridge/contexts/<id>/az`, created when the context is created.
- Default can be renamed and toggled to production, but not deleted.
- Deleting a context requires an in-app confirmation. Delete removes the row and its `~/.bridge/contexts/<id>` folder; the folder path must resolve under `~/.bridge/contexts/`, otherwise the folder is left alone and the row is still removed. Deleting the active context makes Default active.

### Process environment

`Launcher` already carries `env: Vec<(String, String)>`. A new `contexts::env_for(&Context) -> Vec<(String, String)>` returns `[("AZURE_CONFIG_DIR", dir)]` for non-default contexts and `[]` for Default. It is applied to:
- every `run_command` run (az and pac alike; pac ignores it),
- the context probes (`az account show`, `az account list`, `az account set`),
- the embedded PowerShell shell.

Switching context restarts the embedded shell, so the raw terminal always matches the top bar. A switch is refused while a run is in progress; the switcher is disabled with the tooltip "Wait for the current run to finish".

### pac within a context

On switch, if the context names a `pac_profile`, Bridge runs `pac auth list`, finds the profile by name, and selects it by index with the existing `select_pac_profile` path. If the profile no longer exists, the switch still succeeds and the pac segment shows "Profile '<name>' not found", with a button to choose another.

When the form opens a pac command that has an `--environment` param and the active context has `pac_environment`, that field's initial value is the context's environment. It is visible in the field and in the preview, and the user can edit it. Bridge never adds it to argv on its own.

### History

`HistoryEntry.context` (JSON) gains `contextId`, `contextName` and `production` alongside the existing tenant/subscription/environment. The schema doesn't change, because the column is already JSON.

### IPC (all through `src/lib/ipc.ts`)

| Command | Args | Returns |
|---|---|---|
| `list_contexts` | — | `Context[]` |
| `active_context` | — | `Context` |
| `create_context` | `name, production` | `Context` |
| `update_context` | `id, name?, production?, pacProfile?, pacEnvironment?` | `Context` |
| `delete_context` | `id` | `()` |
| `switch_context` | `id` | `Context` (emits `context:switched`) |
| `environment_type` | `url` | `"production" \| "sandbox" \| "developer" \| "trial" \| "default" \| null` |

`environment_type` reads the Type column of `pac admin list`. Any failure returns `null`, and then no hint is shown.

### Context bar

A new `ContextSwitcher` sits at the left of the existing bar, before the Azure and pac segments.
- Trigger: the context name, plus a red `PROD` badge when the context is production. The badge uses the existing danger token and needs WCAG AA contrast.
- Radix dropdown: the contexts (active one checked), a separator, "New context…", and "Edit '<name>'…".
- New/Edit dialog:
  - Name (required) and a "Production" checkbox.
  - Edit also has a pac profile select (from `list_pac_profiles`) and an environment input.
  - Once an environment is set and `environment_type` returns `production` while the box is unticked, an inline hint reads: "This environment is a Production type. Mark this context as production?" with a "Mark as production" button. The hint never ticks the box itself.
  - Delete is a secondary action in Edit, and asks for confirmation inside the dialog.
- A new context starts signed out. The existing Azure "Sign in" action runs `az login` with that context's env, so no credentials pass through Bridge (principle 2).
- Keyboard: the switcher is reachable by Tab, opens with Enter/Space, and the dialog traps focus and closes with Esc.

---

## 2. Guardrails

New Rust module `src-tauri/src/guardrails.rs`. The pure functions are below.

### Risk

Unchanged source: `catalog::risk::risk_for_verb`, overridden by overlays. New overlay entries:

| Command | Risk | Why |
|---|---|---|
| `az keyvault secret show` | high | reveals a secret value |
| `az role assignment create` | high | grants access |
| `az ad sp credential reset` | high | already high by verb, listed for clarity |

Risk is shown in the UI as a tag in each palette row and the form header: amber "Medium risk" or red "High risk". Low risk shows nothing. The colours come from the existing tokens.

### Confirmation rule

```rust
pub enum Gate { None, Repeat, TypeName { expected: String } }
pub fn gate(risk: Risk, production: bool, argv: &[String], context_name: &str) -> Gate
```

| | Normal context | PROD context |
|---|---|---|
| Low / Medium | `None` | `None` |
| High | `Repeat` | `TypeName` |

`expected` is the value of the first of these flags present in argv: `--name`, `-n`, `--resource-group`, `-g`, `--environment`, `-env`, `--id`. Both the `--flag value` and the `--flag=value` forms count. If none of them is present, `expected` is the context name. The comparison is exact (case-sensitive, untrimmed).

### Enforcement

`run_command` gains `confirmation: Option<String>`. Before spawning, it re-derives the risk from the catalog for `command_id`. If `command_id` is unknown, it falls back to `risk_for_verb` on the last path token of argv. It then computes `gate`:
- `TypeName { expected }`: if `confirmation != Some(expected)`, the run is refused with `AppError::ConfirmationRequired { expected_hint }`. `expected_hint` is the flag name that was used, or "context name", never the value.
- `Repeat`: Rust doesn't check it, because a repeat click proves nothing to the backend. The UI owns this step.
- `None`: runs as today.

### UI flow (`src/features/form/`)

- **Repeat:** the first Run press (or Ctrl+Enter) turns the button into "Run again to confirm" for 5 s, using the danger style. Only a second press within that window runs the command. Focus stays on the button.
- **TypeName:** Run (or Ctrl+Enter) opens a Radix dialog.
  - Header: "PROD · <context name>".
  - Body: the full command preview (secrets masked), then "Type **<expected>** to confirm", then an input.
  - The Run button is disabled until the input matches exactly. Enter submits and Esc cancels.
  - The typed value is sent as `confirmation`.
- If the backend still refuses (for example, the context changed underneath), the form shows the error inline, and no run starts.

### What-if preview

For `az deployment group create`, `az deployment sub create`, `az deployment mg create` and `az deployment tenant create`, the form shows a secondary "Preview changes" button next to Run. It runs the same argv with `create` replaced by `what-if`, through the normal `run_command` path. `command_id` is the what-if id, which is low risk, so no gate applies. The mapping is a fixed list in `src/lib/whatif.ts`.

### Secrets

No change. `ParamSchema.secret` is already masked in the preview, the copy button, the confirmation dialog (via the same preview component) and history.

---

## 3. Testing

- **Rust unit tests:**
  - `gate` table (all 6 cells).
  - The `expected` derivation (each flag, the `=` form, the context-name fallback).
  - `run_command` refuses a wrong or missing confirmation and accepts the right one (fake runner).
  - `env_for` for Default and non-default contexts.
  - Context CRUD and migration on a temp DB.
  - Delete refuses paths outside `~/.bridge/contexts/`.
  - The overlay risk overrides load.
  - `environment_type` parses a recorded `pac admin list` fixture.
- **Vitest:**
  - ContextSwitcher (switch, the PROD badge, the hint appears only for a Production type with the box unticked).
  - The Repeat button times out after 5 s.
  - The TypeName dialog enables Run only on an exact match.
  - The `--environment` pre-fill.
  - `whatif.ts` mapping.
- **E2E (fake mode):** create a context "Contoso PROD" marked production, switch to it, open `az group delete`, fill `--name rg-x`, press Run, check that the dialog asks for `rg-x`, type a wrong value (Run stays disabled), type `rg-x`, run, then check that the run completes and the history row shows the context.

## 4. Acceptance criteria

1. A fresh upgrade keeps the user's existing az sign-in as "Default", with nothing to redo.
2. Two contexts signed into different tenants show different subscriptions, and switching between them changes both the top bar and the raw terminal's `az account show`.
3. A high-risk command in a PROD context can't run without typing the name, whether started from the form, Ctrl+Enter, or a direct `run_command` call.
4. No password, secret or token is read, stored or logged by any new code path.
5. `pnpm lint`, `pnpm typecheck`, `pnpm test`, `cargo clippy -D warnings`, `cargo test` and `pnpm e2e` all pass.
