# Bridge v2 — Part A: Admin Policy File Implementation Plan

**Date:** 2026-11-28
**Spec:** [2026-11-28-bridge-v2-design.md](../specs/2026-11-28-bridge-v2-design.md) (Part A)
**Branch:** `feat/v2-part-a-admin-policy`

## Goal

Extend Bridge's administrator policy from a single `UpdateUrl` toggle into a structured, fail-closed `policy.json` (plus backwards-compatible Windows HKLM `UpdateUrl` / `PolicyPath`) that enforces org-wide blocked commands, mandatory typed confirmations, automatic production context elevation, and policy metadata for upcoming v2 features (AI lock, managed runbook libraries).

---

## Task 1: Structured Policy Model, Loader & Matcher (`src-tauri/src/policy.rs`)

1. Define structured types in `src-tauri/src/policy.rs`:
   - `UpdatePolicy`: `Unset | Url(Url) | Off` (replaces the old single-purpose `Policy` enum).
   - `CommandRule`: `{ pattern: String, tokens: Vec<String>, reason: Option<String> }`.
   - `PolicyLibrary`: `{ name: String, path: String }`.
   - `AdminPolicy`:
     - `active: bool`
     - `corrupt: Option<String>`
     - `update: UpdatePolicy`
     - `blocked_commands: Vec<CommandRule>`
     - `require_typed_confirm: Vec<CommandRule>`
     - `production_tenants: Vec<String>`
     - `production_subscriptions: Vec<String>`
     - `production_kube_contexts: Vec<String>`
     - `allow_ai: Option<bool>`
     - `allowed_ai_endpoints: Vec<String>`
     - `runbook_libraries: Vec<PolicyLibrary>`
   - `PolicySummary` (serialized camelCase for UI): `active`, `corrupt`, `blockedCount`, `confirmCount`, `productionRuleCount`, `aiLockedOff`, `allowedAiEndpointsCount`, `runbookLibraryCount`.
2. Implement file & Windows Registry loading with strict fail-closed semantics:
   - Default file path: `%ProgramData%\Bridge\policy.json` on Windows, `/etc/bridge/policy.json` on macOS/Linux.
   - `#[cfg(any(test, debug_assertions))]` only: honor `BRIDGE_POLICY_PATH` so tests and e2e can supply a temp policy file (compiled out of release builds).
   - On Windows: read `HKLM\Software\Policies\Bridge` (read-only) for optional `PolicyPath` (overrides JSON file path) and `UpdateUrl` (overrides `update` for full v1 compatibility). Any non-`NotFound` registry error fails closed.
   - JSON validation: missing file = unset; present file must be a JSON object with `version` omitted (v1 compat) or `1`. Any unreadable file, malformed JSON, wrong version, invalid rule shape, empty command pattern, invalid `allowedAiEndpoints` URL (must be `https://` or loopback `http://`), or empty library name/path returns `AdminPolicy::corrupt(...)` (`update = Off`, `allow_ai = Some(false)`, `corrupt = Some(...)`).
3. Implement pure matching methods on `AdminPolicy`:
   - `blocked_reason(&self, command_id: Option<&str>, argv: &[String]) -> Option<String>` (returns corrupt-policy error first, then checks prefix match against `blocked_commands` on both `command_id` and leading non-flag `argv` tokens, case-insensitive).
   - `requires_typed_confirm(&self, command_id: Option<&str>, argv: &[String]) -> Option<Option<String>>` (same prefix matching against `require_typed_confirm`).
   - `is_policy_production(&self, az: &AzState, kube: &KubeState) -> bool` (case-insensitive exact match on `tenant_id`/`tenant_name` and `subscription_id`/`subscription_name`; case-insensitive `*` wildcard glob match on `kube` context name).
4. Update `src-tauri/src/settings.rs` and `src-tauri/src/update.rs` to consume `UpdatePolicy` (`policy.update`), keeping all existing settings & updater tests green.
5. Add comprehensive Rust unit tests in `src-tauri/src/policy.rs`:
   - Missing file / v1 `{"updateUrl": "..."}` compatibility.
   - Fail-closed on corrupt JSON, unsupported version, empty patterns, bad types, unreadable path.
   - Command prefix matching (exact match, deeper subcommand, case-insensitive, non-prefix rejected, argv fallback when `command_id` is `None`).
   - Production tenant, subscription, and wildcard kube-context matching.
   - Windows HKLM `UpdateUrl` + `PolicyPath` precedence (under `#[cfg(windows)]`).

## Task 2: Backend Gate, Context Elevation, Runbooks & IPC (`src-tauri/src/`)

1. **`src-tauri/src/guardrails.rs`:**
   - Add `Gate::Blocked { reason: String }` (`{ kind: "blocked", reason }`).
   - Expose `pub fn typed_confirm_gate(argv: &[String], context_name: &str) -> Gate` so policy `requireTypedConfirm` uses the exact same target-flag extraction as PROD high-risk gates.
2. **`src-tauri/src/error.rs`:**
   - Add `AppError::PolicyBlocked(String)`.
3. **`src-tauri/src/contexts/mod.rs`:**
   - Add `Contexts::last_state(&self) -> Option<AppContext>` for synchronous policy production checks.
   - Add `#[serde(default, skip_serializing_if = "std::ops::Not::not")] pub policy_production: bool` on `AppContext` (stays omitted from JSON when `false`, preserving existing snapshots).
4. **`src-tauri/src/ipc.rs` & `src-tauri/src/lib.rs`:**
   - Update `gate_with` to accept `app_ctx: Option<&AppContext>` and `policy: &AdminPolicy`:
     1. `policy.blocked_reason(command_id, argv)` → `Gate::Blocked { reason }`.
     2. `policy.requires_typed_confirm(command_id, argv)` → `guardrails::typed_confirm_gate(argv, &ctx.name)`.
     3. `effective_prod = ctx.production || app_ctx.is_some_and(|c| policy.is_policy_production(&c.az, &c.kube))`.
     4. `guardrails::gate(risk, effective_prod, argv, &ctx.name)`.
   - Update `check_confirmation` to return `Err(AppError::PolicyBlocked(reason))` on `Gate::Blocked`.
   - In `run_command`, read `AdminPolicy::load()`, snapshot `state.contexts.last_state()`, enforce `gate_with`, and store effective `production` in the history `context` JSON.
   - In `get_context`, set `result.policy_production = policy.is_policy_production(&result.az, &result.kube)`.
   - Add `policy: PolicySummary` to `SettingsView` and add `#[tauri::command] pub fn policy_status() -> PolicySummary` (registered in `lib.rs`).
5. **`src-tauri/src/runbooks/inspect.rs` & `store.rs`:**
   - Add optional `blocked_reason: Option<String>` on `StepInfo` (omitted when `None`) and optional `has_blocked: bool` on `RunbookSummary` (omitted when `false`), evaluated via `AdminPolicy` when inspecting/listing runbooks.
6. Add Rust unit tests in `guardrails.rs`, `ipc.rs`, and `runbooks/inspect.rs` verifying blocked commands, policy typed-confirm escalation, and policy-elevated production contexts.

## Task 3: Frontend Policy Enforcement & UI (`src/`)

1. **`src/lib/schema.ts` & `src/lib/ipc.ts`:**
   - Extend `Gate` with `{ kind: "blocked"; reason: string }`.
   - Add `PolicySummary`, optional `policy?: PolicySummary` on `Settings`, optional `policyProduction?: boolean` on `AppContext`, optional `blockedReason?: string` on `StepInfo`, and `ipc.policyStatus()`.
2. **`src/features/guardrails/gateAndRun.ts`:**
   - Add `blocked: 3` to `RANK`.
   - Handle `gate.kind === "blocked"` by returning `{ error: gate.reason }` immediately (including inside `covered` loop runs, so a live policy change stops a running loop before the next item).
3. **`src/features/form/CommandForm.tsx`:**
   - Query `ipc.runGate(command.id, [command.cli, ...command.path])` (gracefully handling unit-test mocks without `runGate`) to detect policy-blocked commands on open: display a clear **Blocked by policy** badge/alert with the org's `reason` and disable the **Run** button (and `what-if` button if blocked).
   - Keep authoritative `gateAndRun` check on Run / `Ctrl+Enter` for full `built.argv`.
4. **`src/features/contexts/ContextSwitcher.tsx`:**
   - Read `policyProduction` from the cached `["context"]` query; display the **PROD** badge when `current.production || policyProduction` (with tooltip `"Marked production by your organization's policy."` when elevated by policy).
5. **`src/features/runbooks/RunbookView.tsx`, `RunAllDialog.tsx`, `run.ts`:**
   - Show a **Blocked** badge and org reason on any step with `blockedReason`, disable that step's **Run** button, and disable **Run all…** when any step is policy-blocked.
   - In `run.ts`, handle `gate.kind === "blocked"` in `gateLoopStep` and `runAll` with the policy reason.
6. **`src/features/settings/SettingsDialog.tsx`:**
   - Add a read-only **Organization policy** section whenever `settings.policy?.active` is true: shows a clear error alert if `corrupt`, or a clean summary of active blocked rules, confirmation rules, production rules, AI lock status, and managed runbook libraries.

## Task 4: Frontend Unit Tests, E2E & Verification

1. **Vitest tests:**
   - `src/features/guardrails/gateAndRun.test.ts`: blocked gate returns `{ error: reason }` both standalone and inside a covered loop; `strongerGate` ranks `blocked` highest.
   - `src/features/form/CommandForm.test.tsx`: blocked command displays the org's reason and disables Run.
   - `src/features/settings/SettingsDialog.test.tsx`: renders Organization policy summary and corrupt-policy warning.
   - `src/features/contexts/ContextSwitcher.test.tsx`: renders policy-elevated `PROD` badge with tooltip.
   - `src/features/runbooks/RunbookView.test.tsx`: blocks Run and Run all when a step has `blockedReason`.
2. **Playwright E2E (`e2e/policy.spec.ts`):**
   - Launch Bridge with a temporary `BRIDGE_POLICY_PATH` containing a blocked command (`az group list`), a `requireTypedConfirm` rule (`az keyvault secret set`), and a `productionKubeContexts` glob (`aks-*-prod`).
   - Verify blocked command shows reason & disabled Run, `requireTypedConfirm` opens typed confirmation in Default context, `PROD` badge appears via kube context rule, and Settings shows the Organization policy summary.
3. **Full verification:**
   - `pnpm lint`, `pnpm typecheck`, `pnpm test`, `cargo test --features dev-bins`, `cargo clippy --all-targets -- -D warnings` (default + `dev-bins`), `pnpm e2e`.
   - Update `README.md` with the structured `policy.json` documentation.
