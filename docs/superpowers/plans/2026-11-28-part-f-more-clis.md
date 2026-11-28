# Part F: More CLIs (`azd`, `func`, `kubectl`) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `azd`, `func`, and `kubectl` commands appear in the palette when installed, generate their catalog automatically via a shared help-walk adapter, run in the active Bridge context with isolated config (`KUBECONFIG`, `AZD_CONFIG_DIR`, `AZURE_CONFIG_DIR`), expose a Kubernetes context switcher in the top bar when `kubectl` is installed, offer live dropdown resolvers for namespaces, kube contexts, and `azd` environments, and follow the same risk, confirmation, and secret-redaction rules as `az` and `pac`.

**Architecture:**
- **Shared help-walk adapter (`src-tauri/src/catalog/help_walk.rs`).** Generalizes `pac`'s recursive help walker into a reusable engine configured per CLI (`HelpSpec`: section headers, Cobra vs `func` flag/subcommand parsers, depth cap, JSON output detection). `AzdAdapter`, `FuncAdapter`, and `KubectlAdapter` each supply cross-platform `locate()`, `version()`, and a `HelpSpec`, normalizing into `CommandSchema` (`GeneratedFrom::Help`), cached per CLI version and snapshot-bundled via `catalog-build`.
- **Context isolation & Kube switcher (`src-tauri/src/contexts/`).** Non-default contexts derive `KUBECONFIG=~/.bridge/contexts/<id>/kube/config` and `AZD_CONFIG_DIR=~/.bridge/contexts/<id>/azd` from the context folder alongside `AZURE_CONFIG_DIR` (zero SQLite schema break; `delete` already removes the parent folder). `func` inherits `AZURE_CONFIG_DIR`. A new `contexts/kube.rs` reads kube contexts via `kubectl config view -o json` and switches with `kubectl config use-context`, surfaced through `AppContext.kube` and `KubeSegment.tsx` (shown only when `kubectl` is installed).
- **Risk, secrets & overlays.** `catalog/overlays/{azd,func,kubectl}.yaml` supply curated summaries and risk overrides (`kubectl delete/drain/cordon`, `azd down` High; `kubectl apply/scale/rollout/replace`, `azd up/deploy`, `func azure functionapp publish` Medium). `guardrails::effective_risk` upgrades `kubectl replace --force` (and `azd down`) to High even without a catalog entry. `redact.rs` masks `kubectl create secret --from-literal` values and `azd env set` positional secret values (alongside `--token`, `--password`, `--client-key`).
- **Resolvers.** `resolvers/parse.rs` unwraps Kubernetes `{"items": [...]}` JSON list objects. New `resolvers/kubectl.yaml` (`kubectl-namespace`, `kubectl-context`) and `resolvers/azd.yaml` (`azd-environment`) provide live dropdowns.
- **UI & Palette.** `Cli` widens to `"az" | "pac" | "azd" | "func" | "kubectl"`. Installed optional CLIs appear in the palette under their own group headings and in the footer; missing optional CLIs stay out of the main bar and appear in a compact "More CLIs" install popover with per-platform install commands (zero URLs in `src/`, preserving `noNetwork.test.ts`).

**Tech Stack:** Rust (`regex`, `serde`, `serde_json`, `serde_yaml`, `tauri` 2.12), React 18 + TS strict, Radix Popover, TanStack Query, Zustand, Vitest + Testing Library, Playwright over WebView2 CDP (Windows e2e).

**Spec:** `docs/superpowers/specs/2026-10-19-bridge-v1-completion-design.md`, Part F ("More CLIs (azd, func, kubectl)"), "Product principles that bind every part", Testing, and Acceptance criteria 7 and 8.

## Global Constraints

- **Never hide the command.** Preview, guardrails, and history apply to `azd`, `func`, and `kubectl` identically to `az` and `pac`.
- **Never touch credentials.** Bridge never reads or logs kubeconfig tokens, `azd` `.env` values, or secret flags. `kubectl create secret --from-literal` and `azd env set` values are masked before history/logs and refused as literals in runbooks.
- **Never auto-execute.** Switching a kube context runs only `kubectl config use-context` on explicit user click; picking any command never runs it.
- **Generated, not hand-written.** `azd`, `func`, and `kubectl` catalogs come from walking their installed `--help` output. Overlays in `catalog/overlays/{azd,func,kubectl}.yaml` are strictly additive.
- **Works offline and air-gapped.** `noNetwork.test.ts` must continue passing with zero URLs in `src/`.
- **Argv arrays end to end.** No shell concatenation anywhere outside `runbooks/export*.rs`.
- **Mirrors stay identical:** `Cli` (`catalog/schema.rs` ↔ `src/lib/schema.ts`), `RESERVED` (`runbooks/mod.rs` ↔ `src/features/runbooks/placeholders.ts`), `AppContext`/`KubeState`/`KubeContext` (`contexts/` ↔ `src/lib/schema.ts`).
- **Rust:** no `unwrap()`/`expect()` outside tests, `thiserror` errors (`AppError`), `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings` and `--features dev-bins` both clean.
- **UI:** plain English, second person; colours from tokens; Phosphor icons `weight="regular"`; `aria-live="polite"`; full keyboard flow in both light and dark themes.
- **Commits:** plain messages, no `Co-Authored-By` or other AI attribution lines. Stage explicit paths, never `git add src`.
- **Commands:**
  - `pnpm lint`, `pnpm typecheck`, `pnpm test`
  - `cargo test --manifest-path src-tauri/Cargo.toml --features dev-bins`
  - `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings`
  - `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets --features dev-bins -- -D warnings`
  - `pnpm e2e` (Windows)

## Review Focus

1. **`kubectl get ns -o json` returns `{"kind": "List", "items": [...]}`, not a bare JSON array.** `resolvers/parse.rs` currently rejects any non-array JSON with `"The output wasn't a JSON list."`. It must unwrap `{"items": [...]}` when `items` is an array while still rejecting `{}` and error objects. Owner: Task 2 (`kubectl_list_object_unwraps_items_array`).
2. **`azd env set` takes its secret value positionally (`azd env set KEY VALUE` or `azd env set KEY=VALUE`).** `redact::redact` currently only masks values after flags. It must mask the positional secret value in `azd env set` (while skipping flag values like `-e prod` or `--cwd dir`) so secrets never reach history, logs, or saved runbooks. Owner: Task 2 (`masks_azd_env_set_values_and_kubectl_from_literal`).
3. **`kubectl replace --force` is High risk while `kubectl replace` alone is Medium.** `guardrails::effective_risk` must inspect flags for `kubectl replace` so `--force` / `--force=true` triggers the High-risk gate (Repeat in non-PROD, TypeName in PROD) on both UI gate checks and backend `run_command`. Owner: Task 2 (`kubectl_replace_force_is_high_risk`).
4. **Optional CLIs must not clutter the UI when uninstalled.** `KubeSegment` renders only when `context.data.kube.state !== "missing"`. In `Palette`, missing `azd`/`func`/`kubectl` do not add warning banners to the footer; instead they sit behind a compact "More CLIs" install popover, and their commands never appear in search results when uninstalled. Owner: Task 4 (`Palette.test.tsx`), Task 5 (`KubeSegment.test.tsx`, `ContextBar.test.tsx`).
5. **Existing non-default contexts upgraded smoothly without a SQLite migration.** Contexts created before Part F only have `az_config_dir` stored (`~/.bridge/contexts/<id>/az`). `env_for(ctx)` derives sibling `kube/config` and `azd` paths from `az_config_dir.parent()`, and ensures the `kube` and `azd` directories exist before running commands or opening a shell so `az aks get-credentials` and `azd` never fail on a missing parent directory. Owner: Task 3 (`env_for_includes_kubeconfig_and_azd_for_non_default_contexts`).
6. **`kubectl` and `azd` `-o`/`--output` with "Show results as a table".** Unlike `az` (where `-o` is omitted from command params), `kubectl get` and `azd env list` include `--output`/`-o` in their own `--help` flags. `argv.ts` `tableArgs` and `buildCommand` must offer the table switch for JSON-capable `kubectl`/`azd` commands and replace/omit the param when the switch is on (matching `pac --json`). Owner: Task 4 (`argv.test.ts`).

---

## Plan rulings against the spec

1. **Shared help-walk stays separate from `pac.rs` initially (or `pac` keeps its tuned parser).** `pac` has specific idioms (`Usage:` required-flag scraping, `(alias: -x)`, `Values:` continuations, `(Preview)`/`(Deprecated)` prefixes) already covered by extensive tests. The new `catalog/help_walk.rs` abstracts the shared recursive walker (bounded parallel chunks, `MAX_DEPTH`, cycle protection, schema normalization) plus reusable Cobra (`azd`, `kubectl`) and `func` help parsers so `azd`, `func`, and `kubectl` share one walker without regressing `pac`.
2. **Per-context directories without a DB migration.** For any non-default context with `az_config_dir = <root>/<id>/az`, its kubeconfig is `<root>/<id>/kube/config` and its azd dir is `<root>/<id>/azd`. `ContextStore::create` creates `az`, `kube`, and `azd`; `env_for(ctx)` returns `[("AZURE_CONFIG_DIR", ...), ("KUBECONFIG", ...), ("AZD_CONFIG_DIR", ...)]`; `ipc::launcher_for` / `shell_start` calls `ensure_context_dirs(&ctx)` so pre-Part-F contexts automatically get their `kube/` and `azd/` folders on first use. Default context sets none of these (using normal `~/.azure`, `~/.kube/config`, `~/.azd`).
3. **Kube context listing via `kubectl config view -o json`.** Parsing JSON from `kubectl config view -o json` avoids whitespace/column bugs in `kubectl config get-contexts` (which can have empty namespace cells and localized or wrapped values) and returns `current-context` plus every context's `name`, `cluster`, and `namespace` in one call.
4. **Install commands per OS (no URLs in `src/`, preserving `noNetwork.test.ts`).**
   - `azd`: Windows `winget install Microsoft.Azd`, macOS `brew install azd`, Linux `brew install azd` (with README noting the official script/packages).
   - `func`: Windows `winget install Microsoft.Azure.FunctionsCoreTools`, macOS `brew install azure-functions-core-tools@4`, Linux `npm install -g azure-functions-core-tools@4`.
   - `kubectl`: Windows `winget install Kubernetes.kubectl`, macOS `brew install kubectl`, Linux `sudo snap install kubectl --classic` (with README noting `az aks install-cli` and distro packages).
5. **Runbooks accept all 5 CLIs.** `runbooks/mod.rs` switches from `l == "az" || l == "pac"` to `Cli::from_program(l).is_some()`, and `RESERVED` adds `kubeconfig` and `azd_config_dir` (mirrored in `placeholders.ts`) alongside `azure_config_dir`. Existing runbook fixtures and export goldens stay byte-for-byte unchanged.
6. **Optional CLIs in fake mode (e2e).** In `BRIDGE_FAKE_RUNNER=1`, `FakeAdapter` registers all 5 CLIs, and `tests/fixtures/catalog/snapshot/` gains small fictional snapshots (`azd-fixture.json`, `kubectl-fixture.json`, `func-fixture.json`) OR only when `BRIDGE_FAKE_OPTIONAL_CLIS=1` so existing e2e tests (and screenshots) stay deterministic while a dedicated Part F e2e spec exercises `kubectl` / `azd` / `KubeSegment` end-to-end! Using `BRIDGE_FAKE_OPTIONAL_CLIS=1` (or keeping `fake_cli` answering `kubectl config view -o json` & `kubectl get ns -o json`) ensures zero regressions in existing `e2e/smoke.spec.ts` / `e2e/screens.spec.ts` while thoroughly testing Part F end-to-end.

---

## File map

| File | Change | Responsibility |
|---|---|---|
| `src-tauri/src/catalog/schema.rs` | modify | `Cli::{Az, Pac, Azd, Func, Kubectl}`, `Cli::ALL` |
| `src-tauri/src/catalog/help_walk.rs` | create | Generalized recursive help walker, Cobra parser (`azd`/`kubectl`), `func` parser |
| `src-tauri/src/catalog/azd.rs` | create | `AzdAdapter` (`locate`, `version`, `dump`) + unit tests |
| `src-tauri/src/catalog/func.rs` | create | `FuncAdapter` (`locate`, `version`, `dump`) + unit tests |
| `src-tauri/src/catalog/kubectl.rs` | create | `KubectlAdapter` (`locate`, `version`, `dump`) + unit tests |
| `src-tauri/src/catalog/mod.rs` | modify | Export `help_walk`, `azd`, `func`, `kubectl` |
| `src-tauri/src/lib.rs`, `src-tauri/src/bin/catalog_build.rs` | modify | Wire `AzdAdapter`, `FuncAdapter`, `KubectlAdapter`; register `list_kube_contexts`, `select_kube_context` |
| `tests/fixtures/catalog/{azd,func,kubectl}-help-*.txt` | create | Recorded help fixtures for parser & walker tests |
| `src-tauri/src/catalog/risk.rs` | modify | Add `drain`/`cordon` (High) and `apply`/`scale`/`rollout`/`deploy`/`publish` (Medium) |
| `src-tauri/src/guardrails.rs` | modify | `argv_risk_override` (`kubectl replace --force`, `azd down`); `-e` in `TARGET_FLAGS` |
| `src-tauri/src/redact.rs` | modify | `kubectl create secret --from-literal` and `azd env set` positional secret masking |
| `catalog/overlays/{azd,func,kubectl}.yaml` | create | Curated summaries and risk overrides |
| `src-tauri/src/resolvers/parse.rs` | modify | Unwrap Kubernetes `{"items": [...]}` list JSON in `parse::json` |
| `resolvers/{kubectl,azd}.yaml` | create | `kubectl-namespace`, `kubectl-context`, `azd-environment` resolvers |
| `tests/fixtures/resolvers/kubectl-ns-list.json`, `azd-env-list.json` | create | Resolver fixtures for unit tests & fake CLI |
| `src-tauri/src/runbooks/mod.rs`, `src/features/runbooks/placeholders.ts` | modify | Accept all 5 `Cli` programs in runbooks; add `kubeconfig`, `azd_config_dir` to `RESERVED` |
| `src-tauri/src/contexts/store.rs` | modify | `env_for` adds `KUBECONFIG` + `AZD_CONFIG_DIR` for non-default contexts; `ensure_context_dirs` |
| `src-tauri/src/contexts/kube.rs` | create | `KubeState`, `KubeContext`, `parse_kubeconfig_json`, `state`, `list`, `use_context` |
| `src-tauri/src/contexts/mod.rs` | modify | `AppContext.kube`; `Contexts::snapshot` records `kubeContext` |
| `src-tauri/src/ipc.rs` | modify | Update `run_command` CLI message; `get_context` queries `kube`; add `list_kube_contexts`, `select_kube_context`; call `ensure_context_dirs` |
| `tests/fixtures/contexts/kubectl-config-view.json` | create | Recorded `kubectl config view -o json` fixture |
| `src/lib/schema.ts`, `src/lib/ipc.ts` | modify | Widen `Cli`; add `KubeState`, `KubeContext`, `AppContext.kube`; `listKubeContexts`, `selectKubeContext` |
| `src/lib/argv.ts` (+ test) | modify | `tableArgs` and `buildCommand` support `kubectl` / `azd` `-o json` without colliding with their `--output` param |
| `src/features/contexts/install.tsx` (+ test) | modify | Per-platform install commands for all 5 CLIs |
| `src/features/palette/Palette.tsx` (+ test) | modify | Group headers for all 5 CLIs; "More CLIs" install popover for missing optional CLIs |
| `src/features/contexts/KubeSegment.tsx` (+ test) | create | Top-bar kube context switcher (hidden when `kubectl` is missing) |
| `src/features/contexts/ContextBar.tsx` (+ test) | modify | Render `KubeSegment` when `context.data.kube.state !== "missing"` |
| `src-tauri/src/bin/fake_cli.rs`, `e2e/more-clis.spec.ts` | modify / create | Fake CLI responses for `kubectl`/`azd` fixtures and end-to-end verification |
| `README.md` | modify | Document `azd`, `func`, `kubectl`, isolation, kube switcher, overlays, resolvers |

## Dependency graph

```
Task 1 (Cli enum + help_walk + azd/func/kubectl adapters)
  ├──► Task 2 (risk, secrets, overlays, resolvers, runbooks)
  ├──► Task 3 (KUBECONFIG/AZD_CONFIG_DIR isolation + contexts/kube.rs + IPC)
  └──► Task 4 (TS Cli union, argv table switch, install hints, Palette UI) ──► Task 5 (KubeSegment + ContextBar)
                                                                                 │
Tasks 2, 3, 5 ───────────────────────────────────────────────────────────────────┴──► Task 6 (fake-cli, e2e, README)
```

After Task 1 lands, Tasks 2, 3, and 4 can run in parallel. Task 5 follows Tasks 3 & 4. Task 6 wraps up with e2e and README.

---

### Task 1: Expand `Cli` enum, shared help-walk adapter, and `azd` / `func` / `kubectl` adapters — model tier: sonnet

**Files:**
- Modify: `src-tauri/src/catalog/schema.rs`, `src-tauri/src/catalog/mod.rs`, `src-tauri/src/lib.rs`, `src-tauri/src/bin/catalog_build.rs`, `src-tauri/src/ipc.rs`, `src-tauri/src/runbooks/mod.rs`
- Create: `src-tauri/src/catalog/help_walk.rs`, `src-tauri/src/catalog/azd.rs`, `src-tauri/src/catalog/func.rs`, `src-tauri/src/catalog/kubectl.rs`, `tests/fixtures/catalog/azd-help-root.txt`, `tests/fixtures/catalog/azd-help-env.txt`, `tests/fixtures/catalog/azd-help-env-set.txt`, `tests/fixtures/catalog/func-help-root.txt`, `tests/fixtures/catalog/func-help-azure.txt`, `tests/fixtures/catalog/func-help-publish.txt`, `tests/fixtures/catalog/kubectl-help-root.txt`, `tests/fixtures/catalog/kubectl-help-get.txt`

**Interfaces:**
- Updates (`crate::catalog::schema::Cli`):
  - `pub enum Cli { Az, Pac, Azd, Func, Kubectl }`
  - `pub const ALL: [Cli; 5] = [Cli::Az, Cli::Pac, Cli::Azd, Cli::Func, Cli::Kubectl];`
  - `program()` returns `"az" | "pac" | "azd" | "func" | "kubectl"`.
- Produces (`crate::catalog::help_walk`):
  ```rust
  #[derive(Clone, Copy, Debug, PartialEq, Eq)]
  pub enum HelpDialect { Cobra, Func }

  pub struct HelpSpec {
      pub cli: Cli,
      pub dialect: HelpDialect,
      pub depth_cap: usize,
      pub skip_subcommands: &'static [&'static str],
      pub supports_json: fn(path: &[String], params: &[ParamSchema]) -> bool,
  }

  pub fn parse_page(dialect: HelpDialect, text: &str) -> HelpPage;
  pub fn walk(spec: &HelpSpec, run: &(dyn Fn(&[String]) -> AppResult<String> + Sync), version: &str) -> DumpResult;
  ```
- Produces (`crate::catalog::{azd, func, kubectl}`):
  - `AzdAdapter::new()`, `FuncAdapter::new()`, `KubectlAdapter::new()`, each implementing `CliAdapter` with cross-platform `locate()`, `version()`, `dump()`.

**Steps:**
- [ ] Update `Cli` in `src-tauri/src/catalog/schema.rs` and its unit test `program_names`.
- [ ] Write `src-tauri/src/catalog/help_walk.rs`:
  - `HelpDialect::Cobra`:
    - Subcommand sections: any non-indented header ending with `:` whose text contains `"Commands"` (covers Cobra's `Available Commands:`, `Commands:`, and `kubectl`'s `Basic Commands (Beginner):`, `Deploy Commands:`, `Cluster Management Commands:`, `Troubleshooting and Debugging Commands:`, `Advanced Commands:`, `Settings Commands:`, `Other Commands:`).
    - Flag sections: `Flags:`, `Global Flags:`, `Options:`, `Inherited Flags:` (mapping `Global Flags:` / `Inherited Flags:` to `group: Some("Global")`).
    - Subcommand lines: `^  ([a-z0-9][a-z0-9_-]*)\s{2,}(.+)$` (skipping `help`, `completion`, `__complete`, `__completeNoDesc`).
    - Cobra flag lines: supports both `-f, --flag <type>   help` and `--flag <type>   help` (also `--flag=false:` style from `kubectl options`), where missing type or `bool` type → `ParamType::Bool`, `int`/`int32`/`int64` → `ParamType::Int`, `strings`/`stringArray`/`stringSlice` → `ParamType::List`, `--file`/`--filename`/`-f` (for file flags) → `ParamType::File`, else `ParamType::String`. Handles wrapped continuation lines indented ≥ 6 spaces.
    - Note: a Cobra command can have BOTH subcommands AND flags (e.g. `kubectl config` has subcommands and flags; leaf commands have no subcommands). When a page has subcommands, walk its children; if it has NO subcommands (or only skipped subcommands like `help`), emit a `CommandSchema` leaf.
  - `HelpDialect::Func`:
    - Subcommand sections: `Contexts:` and `Actions:` (e.g. `func` → `azure` → `functionapp` → `publish`).
    - Flag sections: `Options:` and `Arguments:`.
    - `func` flag lines: `--flag [-f]   help` and `--flag   help`, detecting bool switches (`--force`, `--overwrite`, `--no-build`, `--build-remote`, `--build-native-deps`, `--publish-local-settings`, `--yes`, or help starting with `"When set"` / `"Skip"` / `"Force"` / `"Do not"`).
  - `walk`: parallel chunks of 6 top-level groups, bounded by `spec.depth_cap` (loop protection), reporting skipped branches in `DumpResult.skipped`, applying `risk_for_verb` and `is_secret_flag`, sorting `commands` by `id`.
- [ ] Write `src-tauri/src/catalog/azd.rs`, `func.rs`, and `kubectl.rs`:
  - Each implements cross-platform `locate()` using `paths::find_on_path_or` + platform install dirs (gated `#[cfg(windows)]` / `#[cfg(not(windows))]`), pure `parse_version(&str) -> Option<String>`, and `dump()` delegating to `help_walk::walk`.
  - `azd`: `supports_json` = true when `--output` / `-o` is in params; `version` parses `azd version 1.x.y (...)`.
  - `func`: `supports_json` = false; `version` parses first non-empty version line (`4.x.y`).
  - `kubectl`: `supports_json` = true when `-o` / `--output` is in params (e.g. `kubectl get`, `kubectl describe` no, `kubectl config view` yes); `version` parses `kubectl version --client -o json` (`clientVersion.gitVersion`), with text fallback.
- [ ] Add recorded help fixtures under `tests/fixtures/catalog/` and unit tests for `help_walk`, `azd`, `func`, and `kubectl` (including depth-cap cycle test, version parsing, and cross-platform locator tests).
- [ ] Wire `AzdAdapter`, `FuncAdapter`, and `KubectlAdapter` in `src-tauri/src/catalog/mod.rs`, `src-tauri/src/lib.rs` (normal mode registers all 5; fake mode registers `Az` + `Pac`, plus the optional 3 when `BRIDGE_FAKE_OPTIONAL_CLIS=1`), and `src-tauri/src/bin/catalog_build.rs`.
- [ ] Update `src-tauri/src/ipc.rs` line 118 error text (`"Only az, pac, azd, func and kubectl commands can run from Bridge."`) and `src-tauri/src/runbooks/mod.rs` `check_step` to accept `Cli::from_program(l).is_some()` (updating the matching unit test in `runbooks/mod.rs`), and add `"kubeconfig"` and `"azd_config_dir"` to `RESERVED` (alongside `src/features/runbooks/placeholders.ts`).

**Verify:**
- `cargo test --manifest-path src-tauri/Cargo.toml --features dev-bins`
- `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets --features dev-bins -- -D warnings`

---

### Task 2: Risk rules, secret redaction, overlays, and resolvers for `azd`, `func`, and `kubectl` — model tier: sonnet

**Files:**
- Modify: `src-tauri/src/catalog/risk.rs`, `src-tauri/src/guardrails.rs`, `src-tauri/src/redact.rs`, `src-tauri/src/resolvers/parse.rs`, `src-tauri/src/resolvers/mod.rs`
- Create: `catalog/overlays/azd.yaml`, `catalog/overlays/func.yaml`, `catalog/overlays/kubectl.yaml`, `resolvers/kubectl.yaml`, `resolvers/azd.yaml`, `tests/fixtures/resolvers/kubectl-ns-list.json`, `tests/fixtures/resolvers/azd-env-list.json`

**Interfaces:**
- Updates (`crate::guardrails`):
  - `argv_risk_override(argv: &[String]) -> Option<Risk>` (called inside `effective_risk`):
    - `kubectl replace` with `--force` or `--force=true` → `Some(Risk::High)`
    - `azd down` → `Some(Risk::High)`
  - `TARGET_FLAGS` gains `"-e"` after `"-env"` (for `azd down -e prod`).
- Updates (`crate::redact`):
  - `is_secret_flag`: adds `f == "--from-literal" && path.iter().any(|p| p == "create") && path.iter().any(|p| p == "secret")`.
  - `redact`: masks `azd env set` positional secret value (`azd env set KEY VALUE` → `azd env set KEY ***`, `azd env set KEY=VALUE` → `azd env set KEY=***`, skipping values of flags like `-e`/`--environment`/`--cwd`).
- Updates (`crate::resolvers::parse`):
  - `json()` accepts both a top-level JSON array `[...]` and a Kubernetes list object `{"items": [...]}`.

**Steps:**
- [ ] Update `src-tauri/src/catalog/risk.rs`: add `"drain"`, `"cordon"` to `HIGH`; `"apply"`, `"scale"`, `"rollout"`, `"deploy"`, `"publish"` to `MEDIUM`. Add unit test cases.
- [ ] Update `src-tauri/src/guardrails.rs`: add `argv_risk_override` into `effective_risk` and `"-e"` into `TARGET_FLAGS`. Add unit tests: `kubectl_replace_force_is_high_risk` (proving `kubectl replace -f x.yaml` is Medium, `kubectl replace -f x.yaml --force` is High, and `azd down -e prod` triggers PROD confirmation for `"prod"`).
- [ ] Update `src-tauri/src/redact.rs`:
  - Add `--from-literal` rule in `is_secret_flag`.
  - Add `mask_azd_env_set` pass in `redact()` when `argv[0] == "azd"` and path starts with `["env", "set"]` (skips known value-taking flags `-e`/`--environment`/`--cwd`/`--output`/`-o`, masks `KEY=VAL` as `KEY=***`, and masks the 2nd positional arg and any subsequent positional arg as `***`).
  - Add unit tests pinning: `kubectl` `--token`, `--password`, `--client-key`, `kubectl create secret generic s --from-literal=pw=hunter2`, `kubectl create secret generic s --from-literal pw=hunter2`, `azd env set API_KEY s3cr3t`, `azd env set -e prod API_KEY s3cr3t`, `azd env set API_KEY=s3cr3t`, and proving `--from-literal` on unrelated commands is not over-masked.
- [ ] Create `catalog/overlays/azd.yaml`, `catalog/overlays/func.yaml`, and `catalog/overlays/kubectl.yaml`:
  - `azd.yaml`: `azd down` (high), `azd up` (medium), `azd deploy` (medium), `azd provision` (medium), `azd env set` (medium), `azd env list` (low) with plain-English summaries.
  - `func.yaml`: `func azure functionapp publish` (medium), `func start` (low), `func init` (medium), `func new` (medium) with plain-English summaries.
  - `kubectl.yaml`: `kubectl delete` (high), `kubectl drain` (high), `kubectl cordon` (high), `kubectl replace` (medium), `kubectl apply` (medium), `kubectl scale` (medium), `kubectl rollout` (medium), `kubectl rollout restart` (medium), `kubectl rollout undo` (medium), `kubectl get` (low) with plain-English summaries.
- [ ] Update `src-tauri/src/resolvers/parse.rs` so `json()` unwraps `Value::Object(obj)` when `obj.get("items")` is `Some(Value::Array(items))` (still returning `"The output wasn't a JSON list."` for `{}` or objects without an `items` array). Add `tests/fixtures/resolvers/kubectl-ns-list.json` and `azd-env-list.json` and unit tests in `parse.rs`.
- [ ] Create `resolvers/kubectl.yaml` (`kubectl-namespace` + `kubectl-context`) and `resolvers/azd.yaml` (`azd-environment`). Update `resolvers/mod.rs` `repo_resolvers_load_cleanly` to assert all 4 resolver files (`az`, `pac`, `kubectl`, `azd`) load cleanly with zero skipped entries!

**Verify:**
- `cargo test --manifest-path src-tauri/Cargo.toml --features dev-bins`
- `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets --features dev-bins -- -D warnings`

---

### Task 3: Context isolation (`KUBECONFIG`, `AZD_CONFIG_DIR`) and `kubectl` context switcher backend — model tier: sonnet

**Files:**
- Create: `src-tauri/src/contexts/kube.rs`, `tests/fixtures/contexts/kubectl-config-view.json`
- Modify: `src-tauri/src/contexts/store.rs`, `src-tauri/src/contexts/mod.rs`, `src-tauri/src/ipc.rs`, `src-tauri/src/lib.rs`

**Interfaces:**
- Updates (`crate::contexts::store`):
  - `pub fn env_for(ctx: &Context) -> Vec<(String, String)>`:
    - Default context (`az_config_dir: None`): `vec![]` (uses normal `~/.azure`, `~/.kube/config`, `~/.azd`).
    - Non-default context (`az_config_dir: Some(<root>/<id>/az)`): sets `AZURE_CONFIG_DIR`, `KUBECONFIG=<root>/<id>/kube/config`, and `AZD_CONFIG_DIR=<root>/<id>/azd`.
  - `pub fn ensure_context_dirs(ctx: &Context)`: creates `az/`, `kube/`, and `azd/` under `<root>/<id>` when missing (best-effort; never fails Default).
- Produces (`crate::contexts::kube`):
  ```rust
  #[derive(Serialize, Clone, Debug, PartialEq)]
  #[serde(tag = "state", rename_all = "camelCase", rename_all_fields = "camelCase")]
  pub enum KubeState {
      Missing,
      NoContext,
      Active { context: String, cluster: Option<String>, namespace: Option<String> },
  }

  #[derive(Serialize, Clone, Debug, PartialEq)]
  #[serde(rename_all = "camelCase")]
  pub struct KubeContext {
      pub name: String,
      pub cluster: Option<String>,
      pub namespace: Option<String>,
      pub current: bool,
  }

  pub fn parse_kubeconfig_json(json: &str) -> (Option<String>, Vec<KubeContext>);
  pub fn state(launcher: Option<&Launcher>) -> KubeState;
  pub fn list(launcher: &Launcher) -> AppResult<Vec<KubeContext>>;
  pub fn use_context(launcher: &Launcher, name: &str) -> AppResult<()>;
  ```
- Updates (`crate::contexts::AppContext`): adds `pub kube: KubeState`.
- Produces (`crate::ipc`):
  - `#[tauri::command] list_kube_contexts(state: State<AppState>) -> AppResult<Vec<KubeContext>>`
  - `#[tauri::command] select_kube_context(state: State<AppState>, name: String) -> AppResult<()>`

**Steps:**
- [ ] Update `src-tauri/src/contexts/store.rs`:
  - Update `create()` to create `az/`, `kube/`, and `azd/` directories under `self.root.join(&id)`.
  - Implement `ensure_context_dirs(ctx: &Context)` and update `env_for(ctx: &Context)` to include `AZURE_CONFIG_DIR`, `KUBECONFIG`, and `AZD_CONFIG_DIR` for non-default contexts.
  - Add unit tests: `env_for_includes_kubeconfig_and_azd_for_non_default_contexts`, `default_context_sets_no_isolation_env`, and verify `delete()` removes the entire `<root>/<id>` directory (including `kube/` and `azd/`).
- [ ] Create `tests/fixtures/contexts/kubectl-config-view.json` and `src-tauri/src/contexts/kube.rs`:
  - `parse_kubeconfig_json` parses `current-context` and `contexts[]` (`name`, `context.cluster`, `context.namespace`).
  - `state(launcher)` returns `KubeState::Missing` when `launcher` is `None`, runs `kubectl config view -o json`, returns `KubeState::Active { ... }` when `current-context` is non-empty, else `KubeState::NoContext`.
  - `list(launcher)` runs `kubectl config view -o json` and returns `Vec<KubeContext>`.
  - `use_context(launcher, name)` refuses blank names, runs `kubectl config use-context <name>` (in the active Bridge context's `KUBECONFIG`!).
  - Add unit tests covering `Missing`, `NoContext`, active context with cluster/namespace, multi-context parsing, and empty kubeconfig.
- [ ] Update `src-tauri/src/contexts/mod.rs`: export `pub mod kube`, add `kube: KubeState` to `AppContext`, record `"kubeContext"` in `Contexts::snapshot()` when `KubeState::Active`.
- [ ] Update `src-tauri/src/ipc.rs` and `src-tauri/src/lib.rs`:
  - Call `ensure_context_dirs(&ctx)` in `launcher_for` and `shell_start`.
  - Query `kube` in parallel with `az` and `pac` in `get_context`.
  - Add `list_kube_contexts` and `select_kube_context` commands and register them in `tauri::generate_handler!`.

**Verify:**
- `cargo test --manifest-path src-tauri/Cargo.toml --features dev-bins`
- `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets --features dev-bins -- -D warnings`

---

### Task 4: Frontend `Cli` union, table switch for `kubectl`/`azd`, install hints, and Palette UI — model tier: sonnet

**Files:**
- Modify: `src/lib/schema.ts`, `src/lib/ipc.ts`, `src/lib/argv.ts`, `src/lib/argv.test.ts`, `src/features/runbooks/placeholders.ts`, `src/features/contexts/install.tsx`, `src/features/contexts/install.test.tsx`, `src/features/palette/Palette.tsx`, `src/features/palette/Palette.test.tsx`

**Interfaces:**
- Updates (`src/lib/schema.ts`):
  - `export type Cli = "az" | "pac" | "azd" | "func" | "kubectl";`
  - `export type KubeState = { state: "missing" } | { state: "noContext" } | { state: "active"; context: string; cluster: string | null; namespace: string | null };`
  - `export type KubeContext = { name: string; cluster: string | null; namespace: string | null; current: boolean };`
  - `export type AppContext = { az: AzState; pac: PacState; kube: KubeState };`
- Updates (`src/lib/ipc.ts`):
  - `listKubeContexts: () => invoke<KubeContext[]>("list_kube_contexts")`
  - `selectKubeContext: (name: string) => invoke<void>("select_kube_context", { name })`
- Updates (`src/features/contexts/install.tsx`):
  - `CORE_CLIS: Cli[] = ["az", "pac"]`, `OPTIONAL_CLIS: Cli[] = ["azd", "func", "kubectl"]`, `CLI_LABELS: Record<Cli, string>`.
  - `installCommand(cli, platform)` covers all 5 CLIs across Windows, macOS, Linux (zero URLs).

**Steps:**
- [ ] Update `src/lib/schema.ts`, `src/lib/ipc.ts`, and `src/features/runbooks/placeholders.ts` (adding `"kubeconfig"`, `"azd_config_dir"` to `RESERVED` to match Rust).
- [ ] Update `src/lib/argv.ts` and `src/lib/argv.test.ts`:
  - In `tableArgs`: for `kubectl` and `azd`, return `schema.supportsJsonOutput ? ["-o", "json"] : null`.
  - In `buildCommand`: when `opts.asTable` is true and `extra` is `["-o", "json"]` for `kubectl`/`azd`, skip any user-filled `-o`/`--output` param so `-o json` is never duplicated.
  - Add unit tests for `kubectl get` and `azd env list` table switch.
- [ ] Update `src/features/contexts/install.tsx` and `install.test.tsx`:
  - Add `azd`, `func`, `kubectl` install commands for `windows`, `macos`, `linux` (no `http://`/`https://` strings!).
  - Export `CLI_LABELS` (`Azure CLI (az)`, `Power Platform CLI (pac)`, `Azure Developer CLI (azd)`, `Azure Functions Core Tools (func)`, `Kubernetes CLI (kubectl)`).
  - Add unit tests for all 5 CLIs × 3 platforms.
- [ ] Update `src/features/palette/Palette.tsx` and `Palette.test.tsx`:
  - Use `CLI_LABELS[item.entry.cli]` for group headers.
  - Footer status list: show core CLIs (`az`, `pac`) always, plus any optional CLI (`azd`, `func`, `kubectl`) that is NOT `"missing"`.
  - Install banners below footer: keep existing rows for missing core CLIs (`az`, `pac`). When one or more optional CLIs (`azd`, `func`, `kubectl`) are `"missing"`, show a compact `"More CLIs"` popover trigger in the footer (using Radix Popover matching the existing install popover pattern) listing each missing optional CLI's install command + `CopyButton`.
  - Add unit tests in `Palette.test.tsx`:
    - `installed azd, func and kubectl commands show under their own group headings`
    - `missing optional CLIs stay behind the More CLIs install popover instead of cluttering the footer`

**Verify:**
- `pnpm lint && pnpm typecheck && pnpm test`

---

### Task 5: `KubeSegment` in `ContextBar` — model tier: sonnet

**Files:**
- Create: `src/features/contexts/KubeSegment.tsx`, `src/features/contexts/KubeSegment.test.tsx`
- Modify: `src/features/contexts/ContextBar.tsx`, `src/features/contexts/ContextBar.test.tsx`, `src/features/contexts/ContextSwitcher.test.tsx` (if any mock `AppContext` omits `kube`)

**Interfaces:**
- Produces (`src/features/contexts/KubeSegment.tsx`):
  - `export function KubeSegment({ kube }: { kube: KubeState })` — returns `null` when `kube.state === "missing"`.

**Steps:**
- [ ] Create `src/features/contexts/KubeSegment.tsx`:
  - Returns `null` when `kube.state === "missing"`.
  - Trigger button shows `Kubernetes` / current context name (or `No kube context` in `text-warn` when `noContext`), `aria-label={`Kubernetes: ${label}`}`.
  - Popover loads `ipc.listKubeContexts()` when open (`queryKey: ["kubeContexts"]`), displays each context (`Check` icon on active, cluster/namespace subtitle in `text-faint`), and on click calls `ipc.selectKubeContext(c.name)`, invalidates `["context"]` and `["kubeContexts"]`, and closes the popover.
  - Empty state: `"No Kubernetes contexts in this Bridge context. Run az aks get-credentials to add one."`
  - Error state: inline `text-danger` message.
- [ ] Mount `<KubeSegment>` in `src/features/contexts/ContextBar.tsx` right after `<PacSegment>` (with `<span className="h-4 w-px bg-line" aria-hidden />` rendered only when `context.data.kube.state !== "missing"`).
- [ ] Update `ContextBar.test.tsx` (add `kube: { state: "missing" }` to existing fixtures so existing assertions stay clean, plus add a test that `KubeSegment` appears when `kube` is active and stays hidden when `missing`).
- [ ] Create `src/features/contexts/KubeSegment.test.tsx` testing: hidden when missing, active context display, listing and switching kube contexts, empty state, and error handling.

**Verify:**
- `pnpm lint && pnpm typecheck && pnpm test`

---

### Task 6: Fake CLI support, E2E verification, `README.md`, and full verification — model tier: sonnet

**Files:**
- Modify: `src-tauri/src/bin/fake_cli.rs`, `e2e/app.ts` (if env override helper needed), `README.md`
- Create: `tests/fixtures/catalog/snapshot-optional/azd-fixture.json`, `tests/fixtures/catalog/snapshot-optional/kubectl-fixture.json`, `tests/fixtures/catalog/snapshot-optional/func-fixture.json`, `e2e/more-clis.spec.ts`

**Steps:**
- [ ] Extend `src-tauri/src/bin/fake_cli.rs`:
  - Answer `kubectl config view -o json` with `tests/fixtures/contexts/kubectl-config-view.json`
  - Answer `kubectl get ns -o json` with `tests/fixtures/resolvers/kubectl-ns-list.json`
  - Answer `azd env list --output json` with `tests/fixtures/resolvers/azd-env-list.json`
  - Answer `kubectl config use-context <name>` with exit 0.
  - Add unit tests in `fake_cli.rs` covering those fixture paths.
- [ ] Add small fictional snapshot fixtures (`azd-fixture.json`, `func-fixture.json`, `kubectl-fixture.json`) loaded in `BRIDGE_FAKE_RUNNER=1` when `BRIDGE_FAKE_OPTIONAL_CLIS=1`, and write `e2e/more-clis.spec.ts`:
  - Launches with `BRIDGE_FAKE_OPTIONAL_CLIS=1`, verifies `KubeSegment` shows `aks-northwind-prod` and switches kube context, verifies `kubectl get` / `azd down` appear in the palette, verifies `--namespace` dropdown populates from `kubectl get ns -o json`, and verifies `kubectl replace --force` / `azd down` hit the High-risk guardrail!
- [ ] Update `README.md`:
  - Requirements section adds optional CLIs (`azd`, `func`, `kubectl`) with per-platform install commands.
  - Contexts & guardrails section notes per-context `KUBECONFIG` and `AZD_CONFIG_DIR` isolation, the Kubernetes context bar switcher, `kubectl replace --force` / `azd down` High-risk rules, and `kubectl create secret --from-literal` / `azd env set` secret masking.
  - Live dropdowns section lists `kubectl` namespaces/contexts and `azd` environments.
- [ ] Run the full verification matrix:
  - `pnpm lint && pnpm typecheck && pnpm test`
  - `cargo test --manifest-path src-tauri/Cargo.toml --features dev-bins`
  - `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings`
  - `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets --features dev-bins -- -D warnings`
  - `pnpm e2e`
