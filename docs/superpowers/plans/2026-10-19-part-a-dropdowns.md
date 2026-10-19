# Part A: Live Dropdowns and the Gate Path Fix Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give string parameters live dropdowns filled from the active context (resource groups, locations, subscriptions, key vaults, pac environments), declared in `resolvers/*.yaml`. Also make `run_command` refuse an argv whose command path is interrupted by a flag.

**Architecture:**
- A new Rust `resolvers` module loads declarative YAML and rejects any resolver whose argv isn't low risk (by `guardrails::effective_risk`).
- It parses CLI output in three modes (JSON dot paths, fixed-width tables by character offsets, lines). It assigns `ParamSchema.resolver` whenever the catalog is installed, so the most specific scope wins.
- A `resolve` IPC runs the resolver through `run_capture` with a 20 s deadline, in the active context's environment. Results are cached in memory for 5 minutes per (context, resolver), and the cache is cleared on a context switch.
- The form renders resolver-backed fields as an accessible combobox that only loads when you ask (focus, open, refresh). Free typing always works.

**Tech Stack:** Tauri 2, Rust (serde, serde_yaml, serde_json, regex, thiserror, tokio), React 18 + TS strict, Zustand, Tailwind v4 tokens, Phosphor icons, Vitest + Testing Library, Playwright over WebView2 CDP.

**Spec:** `docs/superpowers/specs/2026-10-19-bridge-v1-completion-design.md` (Part A, "Product principles that bind every part", Testing and Acceptance items 1 and 8)

## Global Constraints

- **Commits:** no `Co-Authored-By` line and no other AI attribution. Commit messages are plain, with no trailer.
- **Never hide the command.** The form preview stays the exact argv. A dropdown only fills a value, and the preview shows it.
- **Never touch credentials.** Resolvers run through the CLIs' own sign-in state (`AZURE_CONFIG_DIR`, the selected pac profile). Nothing reads, stores or logs tokens.
- **Never auto-execute.** Resolvers only list. A resolver never runs on command selection, only on focus, open or refresh.
- **Generated, not hand-written:** resolvers are an optional overlay. A missing, broken or rejected resolver leaves a plain text box, and never blocks the form.
- **Works offline and air-gapped:** no Bridge network calls. Free typing always works when a resolver fails.
- **argv arrays only,** end to end. Never build a command string by concatenation.
- **Never log raw commands.** Resolver output is never logged, never written to history, and never returned raw. Errors are redacted.
- **Rust:** `cargo clippy --all-targets -- -D warnings` clean, `thiserror` errors, no `unwrap()`/`expect()` outside tests.
- **TS:** strict, no `any` without a comment. All IPC goes through `src/lib/ipc.ts` (ESLint enforces this). Components never call `invoke`.
- **UI:**
  - The flag name sits next to every friendly label.
  - Copy is plain English, second person.
  - Icons are Phosphor with `weight="regular"`.
  - Colours come only from the existing tokens (`text-fg`, `text-muted`, `text-faint`, `text-danger`, `text-accent-fg`, `bg-raised`, `bg-line`, `border-line-strong`, `shadow-pop`). No hex in components.
- **Accessibility:** full keyboard flow (Ctrl+K → form → Ctrl+Enter), visible focus, WCAG AA contrast.
- Tests that need real CLIs are `#[ignore]` / `test.skip` unless `BRIDGE_LIVE=1`. CI and e2e use recorded fixtures and `fake-cli`.
- **Commands:** `pnpm test`, `pnpm lint`, `pnpm typecheck`, `cargo test --manifest-path src-tauri/Cargo.toml`, `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings`, `pnpm e2e` (`pree2e` builds `bridge.exe` and `fake-cli.exe`).
- **PowerShell:** put cargo on PATH first with `$env:Path = "$env:USERPROFILE\.cargo\bin;$env:Path"`.

## Plan rulings against the spec

1. **`resolve` gains a `fresh: bool` argument.** The signature is `resolve(resolverId, commandId, fresh)`. The refresh and Retry buttons pass `true` to bypass (and then repopulate) the 5-minute cache. Focus passes `false`. Without this, refresh would just replay the cache.
2. **The form's autofocus is not "gaining focus".** Picking a command focuses its first field (`CommandForm.tsx:194-202`), and that focus would otherwise load a list on command selection, which the spec forbids.
   - **How it's marked:** the form sets `data-bridge-autofocus` on the element it focuses, and the combobox ignores the focus event that carries it.
   - **What loads a list:** a real focus (Tab or click), a click on the field, ArrowUp/ArrowDown, or the refresh button.
3. **Once a field has loaded for the active context, focusing it again reuses that list.** Refresh reloads it.
   - **Errors:** they aren't cached (frontend or backend), and focus does not retry a failed load automatically. The inline Retry button does.
4. **Only `type: string`, non-secret params get a resolver.** This applies to overlay-chosen resolvers too. Enum params already have a select. Secret params must never show a list of real values.
   - **Bad overlay choice:** an overlay naming a resolver that isn't loaded for that CLI is cleared, and automatic matching then applies.
5. **Scope specificity:** a resolver's specificity for a command is the word count of its longest scope that is a whole-word prefix of the command id. An unscoped resolver scores 0, and a scope that doesn't match excludes the resolver.
   - **Ties:** the first loaded wins. Files load in name order, and ids within a file in alphabetical order (a `BTreeMap`).
6. **`value` is required for `json` and `table`.** It is ignored for `lines`, and so is `label`.
7. **Stricter loading than the spec lists:**
   - `argv[0]` must equal the resolver's `cli`, and `argv` must have a command word.
   - `argv` must pass the new path check (no flag before the command path). Otherwise the risk would be read from the wrong id.
   - `params` must all start with `-`, and every `scope` must start with the CLI name.
   - Unknown YAML keys make the resolver malformed (`deny_unknown_fields`), so a typo like `lable:` is reported instead of ignored.
   - Duplicate ids within a CLI are skipped.
   - Each skipped resolver is logged as `Resolver skipped: <file>: <id>: <reason>`. The argv and output are never logged.
8. **When resolvers load:** they load per CLI, when that CLI's catalog is installed (`CatalogService::install`), using that catalog's risks with overlays applied. A CLI with no installed catalog has no resolvers.
   - **Re-check at resolve time:** `resolve` checks risk again against the current catalog (defence in depth).
9. **Table parsing:**
   - **Finding a header:** a header is matched case-insensitively and as a whole header. It must be preceded by line start or a space, and followed by two spaces or the end of the line. So `Environment` doesn't match inside `Environment ID`.
   - **Column bounds:** a column ends at the next column start, which is a word after a gap of two or more spaces, or another named header (so `Active Environment` splits).
   - **Rows:**
     - Rows end at the first blank line after data begins.
     - Separator lines of `-`, `=` and spaces are skipped.
   - **Missing columns:** a missing label column gives options without labels. A missing value column is an error.
   - All offsets are `char` indices.
10. **JSON:**
    - Dot paths walk object keys only.
    - Only string, number and bool leaves become values.
11. **All modes:**
    - Options are de-duplicated by value.
    - A label equal to its value is dropped.
    - The list is capped at 2,000 options.
12. **Exact error copy.** The field shows `Couldn't load: {error}`, where `{error}` is one of:
    - **A failing command:** the redacted, ANSI-stripped first stderr line starting with `ERROR`. Otherwise it is the first non-empty stderr or stdout line, at most 200 characters.
    - **A failing command with no output:** `{cli} exited with code {n}.`
    - **A timeout:** `It took longer than 20 seconds.`
    - **A missing CLI:** `az is not installed` / `pac is not installed`, the existing `AppError::CliMissing`.
    - **Unparseable JSON:** `The output wasn't a JSON list.`
    - **A missing table column:** `The output has no "{value}" column.`
    - **An unknown or refused resolver:** `This list isn't available.`
13. **Empty versus filtered.** "Nothing found. Type a value." shows only when the resolver returned zero options. When typing filters a non-empty list down to nothing, the popup just closes, so free typing isn't nagged.
14. **Gate fix, unknown commands.** The spec's rule refuses `["az"]` alone and `az --version`. The form never sends those, and the raw terminal is unaffected.
15. **Extra resolvers beyond the spec's example:**
    - `group-name` (`--name` on `az group show|delete|update|export|wait`) and `webapp-name` (`--name` on read and operate `az webapp` commands) exercise scope.
    - `admin-environment` (scope `pac admin`, `pac admin list`) follows CLAUDE.md's "`pac admin list` for admin commands". It parses the existing `tests/fixtures/contexts/pac-admin-list.txt`.
16. **Accessible names chosen so existing e2e locators stay unique:**
    - The refresh button is named "Refresh list", without the field label.
    - The listbox has no name of its own; it is tied to the input by `aria-controls`.
    - Otherwise `page.getByLabel("Vault name")` (smoke and screens specs, no `.first()`) would match two elements.
    - The loading row uses visually hidden text, not `role="status"`, because `StatusStrip` owns the only status region and e2e asserts on it.
17. **`commandId` in `resolve`** is used to check that the resolver's CLI matches the command's. An unknown command id doesn't block. It is optional, so Part C runbook variables can call `resolve` without a command.
18. **Fake CLI:**
    - For exactly `group list -o json`, `fake-cli` prints `tests/fixtures/resolvers/az-group-list.json`.
    - For any other `… list… -o json`, it prints `[]`, so the existing smoke and screens specs see "Nothing found" rather than a parse error under `--vault-name`.
    - Everything else still echoes.

## File map

| File | Status | Responsibility |
|---|---|---|
| `src-tauri/src/guardrails.rs` | modify | `path_is_clean()` |
| `src-tauri/src/ipc.rs` | modify | `check_path()` in `run_command`; `usable_resolver()`, the `resolve` command, clearing the cache in `after_switch`, `AppState.resolver_cache` |
| `src-tauri/src/resolvers/mod.rs` | create | `Resolver`, `load_dir()`, `assign()`, `specificity()`, `ResolveResult`, `outcome()`, `run()` |
| `src-tauri/src/resolvers/parse.rs` | create | `ParseMode`, `ResolverOption`, `parse()` (json, table, lines) |
| `src-tauri/src/resolvers/cache.rs` | create | `ResolverCache` (5-minute TTL, per context) |
| `src-tauri/src/catalog/service.rs` | modify | `with_resolver_dir()`, load and assign resolvers in `install`, `resolver(id)` |
| `src-tauri/src/catalog/overlay.rs` | modify | `ParamOverlay.resolver` |
| `src-tauri/src/catalog/adapter.rs` | modify | `run_capture_timeout()` |
| `src-tauri/src/redact.rs` | modify | `redact_text()` |
| `src-tauri/src/error.rs` | modify | `AppError::Timeout` |
| `src-tauri/src/lib.rs` | modify | `pub mod resolvers;`, the resolver dir resource, the cache in `AppState`, register `resolve` |
| `src-tauri/tauri.conf.json` | modify | bundle `../resolvers/` as `resolvers/` |
| `src-tauri/src/bin/fake_cli.rs` | modify | the fixture JSON for `group list -o json` |
| `resolvers/az.yaml`, `resolvers/pac.yaml` | create | the shipped resolvers |
| `tests/fixtures/resolvers/az-group-list.json` | create | fixture for parse tests, fake-cli, e2e |
| `src/lib/schema.ts` | modify | `ResolverOption`, `ResolveResult` |
| `src/lib/ipc.ts` | modify | `ipc.resolve` |
| `src/features/form/useResolver.ts` | create | load state per field |
| `src/features/form/ResolverInput.tsx` | create | the combobox |
| `src/features/form/ResolverInput.test.tsx` | create | combobox states and keyboard |
| `src/features/form/Field.tsx` | modify | use `ResolverInput` for resolver params; `commandId` prop |
| `src/features/form/CommandForm.tsx` | modify | pass `commandId`; mark the autofocus |
| `src/features/form/CommandForm.test.tsx` | modify | selection never loads a list |
| `src/styles/tokens.test.ts` | modify | AA pairs used by the popup |
| `e2e/dropdowns.spec.ts` | create | the resolver-backed dropdown flow |
| `README.md` | modify | "Live dropdowns" section |

## Dependency graph

1 and 2 are independent; 3 needs both. Then 3 → 4 → 5 → 6 → 7.

| Task | Tier | Deliverable |
|---|---|---|
| 1 | haiku | Gate path fix (`path_is_clean`, `run_command`) |
| 2 | haiku | Output parsing (json, table, lines) |
| 3 | sonnet | Resolver loading, risk rejection, assignment, shipped YAML |
| 4 | sonnet | Catalog wiring, overlay `resolver`, bundling |
| 5 | sonnet | Running: timeout capture, redaction, cache, `resolve` IPC |
| 6 | opus | Combobox field (UI, keyboard, states, a11y) |
| 7 | sonnet | fake-cli fixture, e2e spec, README, full suite |

---

### Task 1: Gate path fix

**Model tier:** haiku. The plan has complete code for two files.

**Files:**
- Modify: `src-tauri/src/guardrails.rs` (add `path_is_clean` after `id_from_argv`, line ~57, and a test)
- Modify: `src-tauri/src/ipc.rs` (`run_command` lines 72-77; add `check_path` after `check_confirmation`; a test)

**Interfaces:**
- Produces: `pub fn path_is_clean(argv: &[String], known: impl Fn(&str) -> bool) -> bool` in `guardrails.rs`. Task 3 uses it to vet resolver argv.
- Produces: `fn check_path(catalog: &CatalogService, argv: &[String]) -> AppResult<()>` in `ipc.rs`. Its error is `AppError::Invalid("Put the command path before any flags.")`.

**Why:** `id_from_argv` stops at the first flag. So `["az", "--only-show-errors", "group", "delete", "-n", "x"]` reads as id `az`, and its risk as Low, which skips the gate. The fix refuses such argv before the gate is computed.

- [ ] **Step 1: Write the failing test** at the end of the `tests` module in `guardrails.rs`:

```rust
    #[test]
    fn path_must_come_before_flags() {
        let known = |id: &str| matches!(id, "az group delete" | "az group list" | "pac env list");
        assert!(path_is_clean(&v(&["az", "group", "delete", "--name", "rg"]), known));
        // Flag values are words too; the longest known id still ends at "list".
        assert!(path_is_clean(&v(&["az", "group", "list", "--query", "[].name"]), known));
        assert!(!path_is_clean(&v(&["az", "--debug", "group", "delete", "--name", "rg"]), known));
        assert!(!path_is_clean(&v(&["az", "group", "--debug", "delete"]), known));
        assert!(path_is_clean(&v(&["pac", "env", "list"]), known));
        // Unknown commands: a word right after the program, and no flag before it.
        assert!(path_is_clean(&v(&["az", "widget", "frob", "--x", "1"]), known));
        assert!(!path_is_clean(&v(&["az", "--x", "widget"]), known));
        assert!(!path_is_clean(&v(&["az"]), known));
    }
```

- [ ] **Step 2: Run it to verify it fails.** Run: `cargo test --manifest-path src-tauri/Cargo.toml guardrails`. Expected: compile error, `path_is_clean` not found.

- [ ] **Step 3: Implement** in `guardrails.rs`, directly after `id_from_argv`:

```rust
/// True when no flag interrupts the command path. The path ends at the last token of the longest
/// catalog id (`known`) made of argv's non-flag tokens. When no id is known, argv must be the
/// program followed by a non-flag word. Otherwise `id_from_argv` (and so the risk) would read a
/// shorter path than the CLI runs: `az --debug group delete` reads as `az`.
pub fn path_is_clean(argv: &[String], known: impl Fn(&str) -> bool) -> bool {
    let mut id = String::new();
    let mut end = None;
    for (n, (i, word)) in argv.iter().enumerate().filter(|(_, a)| !a.starts_with('-')).enumerate() {
        if n > 0 {
            id.push(' ');
        }
        id.push_str(word);
        if known(&id) {
            end = Some(i);
        }
    }
    match end {
        Some(end) => !argv[..end].iter().any(|a| a.starts_with('-')),
        None => argv.get(1).is_some_and(|a| !a.starts_with('-')),
    }
}
```

- [ ] **Step 4: Run it to verify it passes.** Run: `cargo test --manifest-path src-tauri/Cargo.toml guardrails`. Expected: PASS.

- [ ] **Step 5: Write the failing IPC test** in the `ipc.rs` tests module (it reuses the existing `catalog()` and `v()` helpers):

```rust
    #[test]
    fn a_flag_inside_the_command_path_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let svc = catalog(dir.path());
        assert!(check_path(&svc, &v(&["az", "group", "delete", "--name", "rg-x"])).is_ok());
        let err = check_path(&svc, &v(&["az", "--only-show-errors", "group", "delete", "--name", "rg-x"])).unwrap_err();
        assert_eq!(err.to_string(), "Put the command path before any flags.");
        assert!(check_path(&svc, &v(&["az", "group", "--debug", "delete"])).is_err());
        assert!(check_path(&svc, &v(&["az", "--x", "unknown"])).is_err());
        assert!(check_path(&svc, &v(&["az", "unknown", "thing", "--x"])).is_ok());
    }
```

- [ ] **Step 6: Implement** in `ipc.rs`. Add after `check_confirmation`:

```rust
/// Refuses argv whose command path is interrupted by a flag, so the gate and history always read
/// the path the CLI will run. A refused run is not recorded: nothing ran.
fn check_path(catalog: &CatalogService, argv: &[String]) -> AppResult<()> {
    if crate::guardrails::path_is_clean(argv, |id| catalog.command(id).is_some()) {
        Ok(())
    } else {
        Err(AppError::Invalid("Put the command path before any flags.".into()))
    }
}
```

In `run_command`, insert the check between the `cli` lookup and the confirmation check:

```rust
    let cli = argv
        .first()
        .and_then(|p| Cli::from_program(p))
        .ok_or_else(|| AppError::Invalid("Only az and pac commands can run from Bridge.".into()))?;
    check_path(&state.catalog, &argv)?;
    // A refused run is not recorded in history: nothing ran.
    check_confirmation(&gate_for(&state, command_id.as_deref(), &argv), confirmation.as_deref())?;
```

- [ ] **Step 7: Run tests and clippy.** Run: `cargo test --manifest-path src-tauri/Cargo.toml` and `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings`. Expected: all pass, no warnings.

- [ ] **Step 8: Commit.**

```bash
git add src-tauri/src/guardrails.rs src-tauri/src/ipc.rs
git commit -m "fix(guardrails): refuse argv whose command path is interrupted by a flag"
```

---

### Task 2: Resolver output parsing

**Model tier:** haiku. The plan has complete code for `parse.rs`, a stub `mod.rs` and one fixture.

**Files:**
- Create: `src-tauri/src/resolvers/mod.rs` (stub; Task 3 replaces it)
- Create: `src-tauri/src/resolvers/parse.rs`
- Create: `tests/fixtures/resolvers/az-group-list.json`
- Modify: `src-tauri/src/lib.rs` (add `pub mod resolvers;` after `pub mod redact;`)

**Interfaces:**
- Produces:
  - `pub enum ParseMode { Json, Table, Lines }`, with `ParseMode::from_name(&str) -> Option<ParseMode>`.
  - `pub struct ResolverOption { pub value: String, pub label: Option<String> }`. It serializes as `{"value": "…", "label": "…"}`, with `label` omitted when it is `None`.
  - `pub fn parse(mode: ParseMode, value: Option<&str>, label: Option<&str>, text: &str) -> Result<Vec<ResolverOption>, String>`. The `Err` is user-facing copy.
  - `pub const MAX_OPTIONS: usize = 2000`.

- [ ] **Step 1: Create the fixture** `tests/fixtures/resolvers/az-group-list.json`:

```json
[
  {
    "id": "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-northwind-prod",
    "location": "westeurope",
    "name": "rg-northwind-prod",
    "properties": { "provisioningState": "Succeeded" },
    "tags": null,
    "type": "Microsoft.Resources/resourceGroups"
  },
  {
    "id": "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-northwind-dev",
    "location": "westeurope",
    "name": "rg-northwind-dev",
    "properties": { "provisioningState": "Succeeded" },
    "tags": null,
    "type": "Microsoft.Resources/resourceGroups"
  },
  {
    "id": "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-contoso-shared",
    "location": "northeurope",
    "name": "rg-contoso-shared",
    "properties": { "provisioningState": "Succeeded" },
    "tags": { "team": "platform" },
    "type": "Microsoft.Resources/resourceGroups"
  }
]
```

- [ ] **Step 2: Create the stub module** `src-tauri/src/resolvers/mod.rs`:

```rust
//! Live dropdowns: declarative, low-risk list commands that fill a field's options.
pub mod parse;

pub use parse::{ParseMode, ResolverOption};
```

Add `pub mod resolvers;` to `src-tauri/src/lib.rs` after `pub mod redact;`.

- [ ] **Step 3: Write the tests first.** Create `src-tauri/src/resolvers/parse.rs` containing only this test module (Step 5 adds the implementation above it):

```rust
#[cfg(test)]
mod tests {
    use super::*;
    use crate::paths::fixtures_dir;

    fn values(options: &[ResolverOption]) -> Vec<&str> {
        options.iter().map(|o| o.value.as_str()).collect()
    }

    #[test]
    fn json_values_from_the_group_list_fixture() {
        let text = std::fs::read_to_string(fixtures_dir().join("resolvers").join("az-group-list.json")).unwrap();
        let options = parse(ParseMode::Json, Some("name"), None, &text).unwrap();
        assert_eq!(values(&options), ["rg-northwind-prod", "rg-northwind-dev", "rg-contoso-shared"]);
        assert!(options.iter().all(|o| o.label.is_none()));
    }

    #[test]
    fn json_dot_paths_labels_and_scalars() {
        let text = r#"[
            {"name": "eastus", "displayName": "East US", "metadata": {"regionType": "Physical"}},
            {"name": "x", "displayName": "x"},
            {"metadata": {}},
            {"name": 5},
            {"name": "eastus", "displayName": "Duplicate"},
            {"name": {"nested": true}}
        ]"#;
        let options = parse(ParseMode::Json, Some("name"), Some("displayName"), text).unwrap();
        assert_eq!(
            options,
            vec![
                ResolverOption { value: "eastus".into(), label: Some("East US".into()) },
                ResolverOption { value: "x".into(), label: None },
                ResolverOption { value: "5".into(), label: None },
            ]
        );
        let nested = parse(ParseMode::Json, Some("metadata.regionType"), None, text).unwrap();
        assert_eq!(values(&nested), ["Physical"]);
    }

    #[test]
    fn json_that_is_not_a_list_is_an_error() {
        let err = "The output wasn't a JSON list.";
        assert_eq!(parse(ParseMode::Json, Some("name"), None, r#"{"name": "a"}"#).unwrap_err(), err);
        assert_eq!(parse(ParseMode::Json, Some("name"), None, "fake-run keyvault list -o json").unwrap_err(), err);
        assert_eq!(parse(ParseMode::Json, Some("name"), None, "\u{feff}[]").unwrap(), vec![]);
    }

    #[test]
    fn table_columns_from_the_pac_admin_fixture() {
        let text = std::fs::read_to_string(fixtures_dir().join("contexts").join("pac-admin-list.txt")).unwrap();
        let options = parse(ParseMode::Table, Some("Environment Url"), Some("Environment"), &text).unwrap();
        assert_eq!(
            values(&options),
            [
                "https://northwind.crm.dynamics.com/",
                "https://northwind-prod.crm.dynamics.com/",
                "https://northwind-dev.crm.dynamics.com/"
            ]
        );
        // "Active Environment" is two columns: "Environment" is a named header, so it starts its own.
        assert_eq!(options[1].label.as_deref(), Some("Northwind Prod"));
        // Headers match case-insensitively.
        assert_eq!(parse(ParseMode::Table, Some("ENVIRONMENT URL"), None, &text).unwrap().len(), 3);
    }

    #[test]
    fn table_offsets_are_characters_not_bytes() {
        // `{:<w}` pads by chars, exactly as pac aligns its columns.
        let row = |a: &str, b: &str, c: &str| format!("{a:<8}{b:<22}{c:<44}unique");
        let text = [
            "Connected as someone@contoso.com".to_string(),
            String::new(),
            row("Active", "Display Name", "Environment URL"),
            row("*", "Café Ünïcode 東京", "https://cafe.crm.dynamics.com/"),
            row("", "", "https://nolabel.crm.dynamics.com/"),
            row("", "Plain", "https://plain.crm.dynamics.com/"),
            String::new(),
            "Some footer the CLI prints".to_string(),
        ]
        .join("\n");
        let options = parse(ParseMode::Table, Some("Environment URL"), Some("Display Name"), &text).unwrap();
        assert_eq!(
            options,
            vec![
                ResolverOption { value: "https://cafe.crm.dynamics.com/".into(), label: Some("Café Ünïcode 東京".into()) },
                ResolverOption { value: "https://nolabel.crm.dynamics.com/".into(), label: None },
                ResolverOption { value: "https://plain.crm.dynamics.com/".into(), label: Some("Plain".into()) },
            ]
        );
    }

    #[test]
    fn table_skips_separators_and_tolerates_a_missing_label_column() {
        let text = "Name    Url\n----    ---\nalpha   https://a/\n";
        let options = parse(ParseMode::Table, Some("Url"), Some("Display Name"), text).unwrap();
        assert_eq!(values(&options), ["https://a/"]);
        assert!(options[0].label.is_none());
    }

    #[test]
    fn table_without_the_value_column_is_an_error() {
        assert_eq!(
            parse(ParseMode::Table, Some("Environment URL"), None, "Error: not signed in").unwrap_err(),
            "The output has no \"Environment URL\" column."
        );
    }

    #[test]
    fn lines_are_trimmed_non_empty_and_unique() {
        let options = parse(ParseMode::Lines, None, Some("ignored"), "  ctx-a \n\nctx-b\nctx-a\n").unwrap();
        assert_eq!(values(&options), ["ctx-a", "ctx-b"]);
        assert!(options.iter().all(|o| o.label.is_none()));
    }

    #[test]
    fn options_are_capped() {
        let text: String = (0..2500).map(|i| format!("v{i}\n")).collect();
        assert_eq!(parse(ParseMode::Lines, None, None, &text).unwrap().len(), MAX_OPTIONS);
    }

    #[test]
    fn modes_by_name() {
        assert_eq!(ParseMode::from_name("json"), Some(ParseMode::Json));
        assert_eq!(ParseMode::from_name("table"), Some(ParseMode::Table));
        assert_eq!(ParseMode::from_name("lines"), Some(ParseMode::Lines));
        assert_eq!(ParseMode::from_name("csv"), None);
    }

    #[test]
    fn option_serializes_without_an_empty_label() {
        let j = serde_json::to_value(ResolverOption { value: "a".into(), label: None }).unwrap();
        assert_eq!(j, serde_json::json!({"value": "a"}));
    }
}
```

- [ ] **Step 4: Run the tests to verify they fail.** Run: `cargo test --manifest-path src-tauri/Cargo.toml resolvers::parse`. Expected: compile errors (`parse`, `ParseMode`, `ResolverOption` not defined).

- [ ] **Step 5: Implement** at the top of `parse.rs`, above the tests:

```rust
//! Turns a resolver command's stdout into options. Pure; output is never logged or stored.
use std::collections::HashSet;

use serde::Serialize;
use serde_json::Value;

pub const MAX_OPTIONS: usize = 2000;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ParseMode {
    Json,
    Table,
    Lines,
}

impl ParseMode {
    pub fn from_name(name: &str) -> Option<ParseMode> {
        match name {
            "json" => Some(ParseMode::Json),
            "table" => Some(ParseMode::Table),
            "lines" => Some(ParseMode::Lines),
            _ => None,
        }
    }
}

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct ResolverOption {
    pub value: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

type Raw = Vec<(String, Option<String>)>;

/// `value`/`label` are dot paths (json) or column headers (table); lines ignores both.
/// The `Err` text is shown to the user after "Couldn't load: ".
pub fn parse(mode: ParseMode, value: Option<&str>, label: Option<&str>, text: &str) -> Result<Vec<ResolverOption>, String> {
    let raw = match mode {
        ParseMode::Json => json(value.unwrap_or_default(), label, text)?,
        ParseMode::Table => table(value.unwrap_or_default(), label, text)?,
        ParseMode::Lines => lines(text),
    };
    Ok(finish(raw))
}

/// De-duplicates by value, drops empty values and labels equal to their value, caps the count.
fn finish(raw: Raw) -> Vec<ResolverOption> {
    let mut seen = HashSet::new();
    raw.into_iter()
        .filter(|(v, _)| !v.is_empty() && seen.insert(v.clone()))
        .map(|(value, label)| {
            let label = label.filter(|l| !l.is_empty() && *l != value);
            ResolverOption { value, label }
        })
        .take(MAX_OPTIONS)
        .collect()
}

fn json(value: &str, label: Option<&str>, text: &str) -> Result<Raw, String> {
    let not_a_list = || "The output wasn't a JSON list.".to_string();
    let parsed: Value = serde_json::from_str(text.trim_start_matches('\u{feff}').trim()).map_err(|_| not_a_list())?;
    let Value::Array(items) = parsed else { return Err(not_a_list()) };
    Ok(items
        .iter()
        .filter_map(|item| {
            let v = scalar(at(item, value)?)?;
            Some((v, label.and_then(|l| at(item, l)).and_then(scalar)))
        })
        .collect())
}

/// Walks object keys only ("properties.name").
fn at<'a>(item: &'a Value, path: &str) -> Option<&'a Value> {
    path.split('.').try_fold(item, |v, key| v.get(key))
}

fn scalar(v: &Value) -> Option<String> {
    match v {
        Value::String(s) => Some(s.trim().to_string()),
        Value::Number(n) => Some(n.to_string()),
        Value::Bool(b) => Some(b.to_string()),
        _ => None,
    }
}

fn table(value: &str, label: Option<&str>, text: &str) -> Result<Raw, String> {
    // Character indices throughout: pac pads columns by characters, so byte offsets drift
    // after any non-ASCII cell.
    let rows: Vec<Vec<char>> = text.lines().map(|l| l.chars().collect()).collect();
    let Some((h, value_at)) = rows.iter().enumerate().find_map(|(i, r)| header_at(r, value).map(|at| (i, at))) else {
        return Err(format!("The output has no \"{value}\" column."));
    };
    let header = &rows[h];
    let label_at = label.and_then(|l| header_at(header, l));
    let starts = column_starts(header, &[Some(value_at), label_at]);
    let cell = |row: &[char], at: usize| -> String {
        let end = starts.iter().copied().find(|&s| s > at).unwrap_or(usize::MAX).min(row.len());
        if at >= end {
            return String::new();
        }
        row[at..end].iter().collect::<String>().trim().to_string()
    };
    let mut out = Raw::new();
    for row in &rows[h + 1..] {
        if row.iter().all(|c| c.is_whitespace()) {
            if out.is_empty() {
                continue;
            }
            break;
        }
        if row.iter().all(|&c| matches!(c, '-' | '=' | ' ' | '\t')) {
            continue;
        }
        out.push((cell(row, value_at), label_at.map(|at| cell(row, at))));
    }
    Ok(out)
}

/// Where `name` sits in `line` as a whole header: preceded by the line start or a space, and
/// followed by the line end or two spaces. Case-insensitive.
fn header_at(line: &[char], name: &str) -> Option<usize> {
    let name: Vec<char> = name.chars().collect();
    if name.is_empty() || name.len() > line.len() {
        return None;
    }
    (0..=line.len() - name.len()).find(|&i| {
        let same = line[i..i + name.len()].iter().zip(&name).all(|(a, b)| a.to_lowercase().eq(b.to_lowercase()));
        let before = i == 0 || line[i - 1] == ' ';
        let after = &line[i + name.len()..];
        same && before && (after.iter().all(|c| *c == ' ') || after.starts_with(&[' ', ' ']))
    })
}

/// Every column start: a word after the line start or a gap of two or more spaces, plus the
/// named headers (which may follow a single space, as in pac's "Active Environment").
fn column_starts(header: &[char], named: &[Option<usize>]) -> Vec<usize> {
    let mut starts: Vec<usize> = named.iter().flatten().copied().collect();
    for i in 0..header.len() {
        let word = header[i] != ' ';
        let after_gap = i == 0 || (i >= 2 && header[i - 1] == ' ' && header[i - 2] == ' ');
        if word && after_gap {
            starts.push(i);
        }
    }
    starts.sort_unstable();
    starts.dedup();
    starts
}

fn lines(text: &str) -> Raw {
    text.lines().map(str::trim).filter(|l| !l.is_empty()).map(|l| (l.to_string(), None)).collect()
}
```

If clippy flags `needless_range_loop` on `column_starts`, rewrite the loop as `for (i, c) in header.iter().enumerate()` with `let word = *c != ' ';`.

- [ ] **Step 6: Run the tests to verify they pass.** Run: `cargo test --manifest-path src-tauri/Cargo.toml resolvers::parse`. Expected: 11 tests PASS.

- [ ] **Step 7: Clippy.** Run: `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings`. Expected: clean.

- [ ] **Step 8: Commit.**

```bash
git add src-tauri/src/resolvers tests/fixtures/resolvers src-tauri/src/lib.rs
git commit -m "feat(resolvers): parse resolver output as json, fixed-width table or lines"
```

---

### Task 3: Resolver loading, risk rejection and assignment

**Model tier:** sonnet. It spans several files and is well specified.

**Files:**
- Modify (replace content): `src-tauri/src/resolvers/mod.rs`
- Create: `resolvers/az.yaml`, `resolvers/pac.yaml`

**Interfaces:**
- Consumes: `guardrails::effective_risk`, `guardrails::path_is_clean` (Task 1); `parse::{ParseMode, ResolverOption, parse}` (Task 2); `catalog::schema::{Cli, CommandSchema, ParamType, Risk}`.
- Produces:
  - `pub struct Resolver { id: String, cli: Cli, params: Vec<String>, argv: Vec<String>, parse: ParseMode, value: Option<String>, label: Option<String>, scope: Vec<String> }`, with every field `pub`. It derives `Clone, Debug, PartialEq`.
  - `pub struct Loaded { pub resolvers: Vec<Resolver>, pub skipped: Vec<String> }`.
  - `pub fn load_dir(dir: &Path, cli: Cli, catalog_risk: impl Fn(&str) -> Option<Risk>) -> Loaded`.
  - `pub fn assign(commands: &mut [CommandSchema], resolvers: &[Resolver])`.
  - `pub fn specificity(r: &Resolver, command_id: &str) -> Option<usize>`.

- [ ] **Step 1: Write the shipped resolvers.** Create `resolvers/az.yaml`:

```yaml
# Live dropdowns for az parameters. Each resolver lists values with a low-risk command, run in the
# active context only when you focus or refresh the field. Never required: a field without a
# resolver, or whose resolver fails, is a plain text box. Resolvers that aren't low risk are refused.
resolvers:
  resource-group:
    params: ["--resource-group", "-g"]
    cli: az
    argv: ["az", "group", "list", "-o", "json"]
    parse: json
    value: name
  group-name:
    params: ["--name", "-n"]
    cli: az
    argv: ["az", "group", "list", "-o", "json"]
    parse: json
    value: name
    scope: ["az group show", "az group delete", "az group update", "az group export", "az group wait"]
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
  webapp-name:
    params: ["--name", "-n"]
    cli: az
    argv: ["az", "webapp", "list", "-o", "json"]
    parse: json
    value: name
    scope: ["az webapp show", "az webapp delete", "az webapp restart", "az webapp start", "az webapp stop", "az webapp config", "az webapp log"]
```

Create `resolvers/pac.yaml`:

```yaml
# Live dropdowns for pac parameters. pac prints tables, so columns are read by their headers.
resolvers:
  environment:
    params: ["--environment", "-env"]
    cli: pac
    argv: ["pac", "env", "list"]
    parse: table
    value: "Environment URL"
    label: "Display Name"
  admin-environment:
    params: ["--environment", "-env"]
    cli: pac
    argv: ["pac", "admin", "list"]
    parse: table
    value: "Environment Url"
    label: "Environment"
    scope: ["pac admin"]
```

- [ ] **Step 2: Write the failing tests.** Replace `src-tauri/src/resolvers/mod.rs` with the stub's two lines plus this test module (the implementation follows in Step 4):

```rust
#[cfg(test)]
mod tests {
    use super::*;
    use crate::catalog::schema::{GeneratedFrom, ParamSchema, Source};
    use crate::paths::fixtures_dir;
    use std::path::PathBuf;

    const TEST_YAML: &str = r#"
resolvers:
  resource-group: { params: ["--resource-group", "-g"], cli: az, argv: ["az", "group", "list", "-o", "json"], parse: json, value: name }
  webapp-name: { params: ["--name", "-n"], cli: az, argv: ["az", "webapp", "list", "-o", "json"], parse: json, value: name, scope: ["az webapp"] }
  webapp-slot-name: { params: ["--name"], cli: az, argv: ["az", "webapp", "deployment", "slot", "list", "-o", "json"], parse: json, value: name, scope: ["az webapp deployment slot"] }
  deleter: { params: ["--name"], cli: az, argv: ["az", "group", "delete", "--yes"], parse: json, value: name }
  sneaky: { params: ["--name"], cli: az, argv: ["az", "keyvault", "secret", "show"], parse: json, value: value }
  flag-first: { params: ["--x"], cli: az, argv: ["az", "--debug", "group", "list"], parse: json, value: name }
  no-value: { params: ["--x"], cli: az, argv: ["az", "group", "list"], parse: json }
  no-command: { params: ["--x"], cli: az, argv: ["az"], parse: lines }
  wrong-program: { params: ["--x"], cli: az, argv: ["pac", "env", "list"], parse: lines }
  bad-scope: { params: ["--x"], cli: az, argv: ["az", "group", "list"], parse: lines, scope: ["pac admin"] }
  unknown-cli: { params: ["--x"], cli: aws, argv: ["aws", "s3", "ls"], parse: lines }
  unknown-parse: { params: ["--x"], cli: az, argv: ["az", "group", "list"], parse: csv, value: name }
  typo: { params: ["--x"], cli: az, argv: ["az", "group", "list"], parse: json, value: name, lable: x }
  env: { params: ["--environment", "-env"], cli: pac, argv: ["pac", "env", "list"], parse: table, value: "Environment URL" }
"#;

    fn catalog_risk(id: &str) -> Option<Risk> {
        match id {
            "az keyvault secret show" => Some(Risk::High),
            "az group list" => Some(Risk::Low),
            _ => None,
        }
    }

    fn dir_with(files: &[(&str, &str)]) -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        for (name, text) in files {
            std::fs::write(dir.path().join(name), text).unwrap();
        }
        dir
    }

    fn ids(loaded: &Loaded) -> Vec<&str> {
        loaded.resolvers.iter().map(|r| r.id.as_str()).collect()
    }

    #[test]
    fn loads_valid_resolvers_and_skips_the_rest_with_a_reason() {
        let dir = dir_with(&[("az.yaml", TEST_YAML), ("broken.yaml", "resolvers: [")]);
        let az = load_dir(dir.path(), Cli::Az, catalog_risk);
        assert_eq!(ids(&az), ["resource-group", "webapp-name", "webapp-slot-name"]);
        for id in ["deleter", "sneaky", "flag-first", "no-value", "no-command", "wrong-program", "bad-scope", "unknown-cli", "unknown-parse", "typo"] {
            assert!(az.skipped.iter().any(|s| s.starts_with(&format!("az.yaml: {id}: "))), "{id} not skipped: {:?}", az.skipped);
        }
        assert!(az.skipped.iter().any(|s| s.contains("deleter: not a low-risk command")));
        assert!(az.skipped.iter().any(|s| s.contains("sneaky: not a low-risk command")), "the catalog's own risk counts");
        assert!(az.skipped.iter().any(|s| s.starts_with("broken.yaml: ")));
        // Another CLI's resolvers are neither loaded nor reported as skipped.
        assert!(!az.skipped.iter().any(|s| s.contains(": env: ")));
        let pac = load_dir(dir.path(), Cli::Pac, |_| None);
        assert_eq!(ids(&pac), ["env"]);
    }

    #[test]
    fn a_missing_dir_loads_nothing() {
        let loaded = load_dir(Path::new("Z:/no/such/dir"), Cli::Az, |_| None);
        assert!(loaded.resolvers.is_empty() && loaded.skipped.is_empty());
    }

    #[test]
    fn a_duplicate_id_in_a_later_file_is_skipped() {
        let one = "resolvers:\n  rg: { params: [\"-g\"], cli: az, argv: [\"az\", \"group\", \"list\"], parse: json, value: name }\n";
        let dir = dir_with(&[("a.yaml", one), ("b.yaml", one)]);
        let loaded = load_dir(dir.path(), Cli::Az, |_| None);
        assert_eq!(ids(&loaded), ["rg"]);
        assert_eq!(loaded.skipped, vec!["b.yaml: rg: another resolver already uses this id".to_string()]);
    }

    fn param(name: &str, aliases: &[&str], kind: ParamType) -> ParamSchema {
        ParamSchema {
            name: name.into(),
            aliases: aliases.iter().map(|a| a.to_string()).collect(),
            kind,
            required: false,
            default: None,
            choices: None,
            help: String::new(),
            secret: None,
            resolver: None,
            group: None,
        }
    }

    fn command(id: &str, params: Vec<ParamSchema>) -> CommandSchema {
        CommandSchema {
            id: id.into(),
            cli: Cli::Az,
            path: id.split(' ').skip(1).map(String::from).collect(),
            summary: String::new(),
            description: None,
            examples: vec![],
            risk: Risk::Low,
            status: None,
            supports_json_output: true,
            params,
            source: Source { generated_from: GeneratedFrom::Knack, cli_version: "1".into(), overlay: None },
        }
    }

    fn resolver_of<'a>(commands: &'a [CommandSchema], id: &str, flag: &str) -> Option<&'a str> {
        commands.iter().find(|c| c.id == id)?.params.iter().find(|p| p.name == flag)?.resolver.as_deref()
    }

    #[test]
    fn assigns_the_most_specific_resolver_to_string_params() {
        let dir = dir_with(&[("az.yaml", TEST_YAML)]);
        let loaded = load_dir(dir.path(), Cli::Az, catalog_risk);
        let mut secret = param("--resource-group", &["-g"], ParamType::String);
        secret.secret = Some(true);
        let mut kept = param("--target", &[], ParamType::String);
        kept.resolver = Some("webapp-name".into());
        let mut gone = param("--other", &[], ParamType::String);
        gone.resolver = Some("gone".into());
        let mut commands = vec![
            command("az group delete", vec![param("--resource-group", &["-g"], ParamType::String), param("--yes", &["-y"], ParamType::Bool)]),
            command("az vm show", vec![param("--group", &["-g"], ParamType::String), param("--name", &["-n"], ParamType::String), kept, gone]),
            command("az webapp show", vec![param("--name", &["-n"], ParamType::String), secret]),
            command("az webapp deployment slot show", vec![param("--name", &[], ParamType::String)]),
        ];
        assign(&mut commands, &loaded.resolvers);
        assert_eq!(resolver_of(&commands, "az group delete", "--resource-group"), Some("resource-group"));
        assert_eq!(resolver_of(&commands, "az group delete", "--yes"), None, "only string params");
        assert_eq!(resolver_of(&commands, "az vm show", "--group"), Some("resource-group"), "matched by alias");
        assert_eq!(resolver_of(&commands, "az vm show", "--name"), None, "no unscoped --name resolver");
        assert_eq!(resolver_of(&commands, "az vm show", "--target"), Some("webapp-name"), "an overlay's loaded choice is kept");
        assert_eq!(resolver_of(&commands, "az vm show", "--other"), None, "an overlay's unknown choice is cleared");
        assert_eq!(resolver_of(&commands, "az webapp show", "--name"), Some("webapp-name"));
        assert_eq!(resolver_of(&commands, "az webapp show", "--resource-group"), None, "never on a secret param");
        assert_eq!(resolver_of(&commands, "az webapp deployment slot show", "--name"), Some("webapp-slot-name"), "longest scope wins");
        // Idempotent: the catalog installs more than once.
        let before = commands.clone();
        assign(&mut commands, &loaded.resolvers);
        assert_eq!(commands, before);
    }

    #[test]
    fn scopes_match_whole_words() {
        let dir = dir_with(&[("az.yaml", TEST_YAML)]);
        let loaded = load_dir(dir.path(), Cli::Az, catalog_risk);
        let webapp = loaded.resolvers.iter().find(|r| r.id == "webapp-name").unwrap();
        assert_eq!(specificity(webapp, "az webapp show"), Some(2));
        assert_eq!(specificity(webapp, "az webapps show"), None);
        assert_eq!(specificity(webapp, "az"), None);
        let rg = loaded.resolvers.iter().find(|r| r.id == "resource-group").unwrap();
        assert_eq!(specificity(rg, "az anything"), Some(0));
    }

    #[test]
    fn repo_resolvers_load_cleanly() {
        let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..").join("resolvers");
        let az = load_dir(&dir, Cli::Az, |_| None);
        assert!(az.skipped.is_empty(), "{:?}", az.skipped);
        for id in ["resource-group", "group-name", "location", "subscription", "keyvault-name", "webapp-name"] {
            assert!(az.resolvers.iter().any(|r| r.id == id), "{id} missing");
        }
        let pac = load_dir(&dir, Cli::Pac, |_| None);
        assert!(pac.skipped.is_empty(), "{:?}", pac.skipped);
        assert!(pac.resolvers.iter().any(|r| r.id == "environment"));
        // admin-environment reads the real `pac admin list` layout.
        let admin = pac.resolvers.iter().find(|r| r.id == "admin-environment").unwrap();
        let text = std::fs::read_to_string(fixtures_dir().join("contexts").join("pac-admin-list.txt")).unwrap();
        let options = parse::parse(admin.parse, admin.value.as_deref(), admin.label.as_deref(), &text).unwrap();
        assert_eq!(options.len(), 3);
        assert_eq!(options[1].value, "https://northwind-prod.crm.dynamics.com/");
        assert_eq!(options[1].label.as_deref(), Some("Northwind Prod"));
    }
}
```

- [ ] **Step 3: Run them to verify they fail.** Run: `cargo test --manifest-path src-tauri/Cargo.toml resolvers::tests`. Expected: compile errors (`load_dir`, `assign`, `Loaded`, `Resolver` not defined).

- [ ] **Step 4: Implement.** Put this above the test module in `mod.rs`, replacing the stub lines:

```rust
//! Live dropdowns: declarative list commands (`resolvers/*.yaml`) that fill a field's options.
//! Resolvers only list. One whose argv isn't low risk is refused at load, and again before it runs.
//! Nothing here logs argv or output.
pub mod parse;

use std::collections::BTreeMap;
use std::path::Path;

use serde::Deserialize;

use crate::catalog::schema::{Cli, CommandSchema, ParamType, Risk};
pub use parse::{ParseMode, ResolverOption};

#[derive(Clone, Debug, PartialEq)]
pub struct Resolver {
    pub id: String,
    pub cli: Cli,
    /// Flags (names or aliases) this resolver fills, e.g. `--resource-group`, `-g`.
    pub params: Vec<String>,
    pub argv: Vec<String>,
    pub parse: ParseMode,
    /// Dot path (json) or column header (table). Always set for json and table.
    pub value: Option<String>,
    pub label: Option<String>,
    /// Command-id prefixes ("az webapp show"). Empty matches every command of `cli`.
    pub scope: Vec<String>,
}

#[derive(Debug, Default)]
pub struct Loaded {
    pub resolvers: Vec<Resolver>,
    /// "file: id: reason" per skipped resolver, or "file: error" per unreadable file.
    pub skipped: Vec<String>,
}

#[derive(Deserialize)]
struct RawFile {
    #[serde(default)]
    resolvers: BTreeMap<String, serde_yaml::Value>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RawResolver {
    params: Vec<String>,
    cli: String,
    argv: Vec<String>,
    parse: String,
    value: Option<String>,
    label: Option<String>,
    #[serde(default)]
    scope: Vec<String>,
}

/// The resolvers for `cli` from every `*.yaml` in `dir`, in file-name order. `catalog_risk` is the
/// installed catalog's risk by command id (overlays applied). A missing dir loads nothing.
pub fn load_dir(dir: &Path, cli: Cli, catalog_risk: impl Fn(&str) -> Option<Risk>) -> Loaded {
    let mut out = Loaded::default();
    let Ok(entries) = std::fs::read_dir(dir) else { return out };
    let mut files: Vec<_> =
        entries.flatten().map(|e| e.path()).filter(|p| p.extension().and_then(|e| e.to_str()) == Some("yaml")).collect();
    files.sort();
    for path in files {
        let file = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        let raw = std::fs::read_to_string(&path)
            .map_err(|e| e.to_string())
            .and_then(|text| serde_yaml::from_str::<RawFile>(&text).map_err(|e| e.to_string()));
        let raw = match raw {
            Ok(r) => r,
            Err(e) => {
                out.skipped.push(format!("{file}: {e}"));
                continue;
            }
        };
        for (id, value) in raw.resolvers {
            match check(&id, value, cli, &catalog_risk) {
                Ok(None) => {}
                Ok(Some(_)) if out.resolvers.iter().any(|r| r.id == id) => {
                    out.skipped.push(format!("{file}: {id}: another resolver already uses this id"));
                }
                Ok(Some(r)) => out.resolvers.push(r),
                Err(reason) => out.skipped.push(format!("{file}: {id}: {reason}")),
            }
        }
    }
    out
}

/// `Ok(None)` when the resolver belongs to another CLI.
fn check(id: &str, value: serde_yaml::Value, wanted: Cli, catalog_risk: &dyn Fn(&str) -> Option<Risk>) -> Result<Option<Resolver>, String> {
    let raw: RawResolver = serde_yaml::from_value(value).map_err(|e| format!("malformed ({e})"))?;
    let cli = Cli::from_program(&raw.cli).ok_or_else(|| format!("unknown cli \"{}\"", raw.cli))?;
    if cli != wanted {
        return Ok(None);
    }
    let parse = ParseMode::from_name(&raw.parse).ok_or_else(|| format!("unknown parse \"{}\"", raw.parse))?;
    if raw.argv.len() < 2 || raw.argv[0] != cli.program() {
        return Err(format!("argv must start with \"{}\" and a command", cli.program()));
    }
    if raw.params.is_empty() || raw.params.iter().any(|p| !p.starts_with('-')) {
        return Err("params must be flags such as \"--name\"".into());
    }
    let value = raw.value.filter(|v| !v.trim().is_empty());
    if parse != ParseMode::Lines && value.is_none() {
        return Err("missing value".into());
    }
    if let Some(s) = raw.scope.iter().find(|s| s.split_whitespace().next() != Some(cli.program())) {
        return Err(format!("scope \"{s}\" must start with \"{}\"", cli.program()));
    }
    if !crate::guardrails::path_is_clean(&raw.argv, |id| catalog_risk(id).is_some()) {
        return Err("put the command path before any flags".into());
    }
    if crate::guardrails::effective_risk(None, &raw.argv, catalog_risk) != Risk::Low {
        return Err("not a low-risk command; resolvers can only list".into());
    }
    Ok(Some(Resolver {
        id: id.to_string(),
        cli,
        params: raw.params,
        argv: raw.argv,
        parse,
        value,
        label: raw.label.filter(|l| !l.trim().is_empty()),
        scope: raw.scope,
    }))
}

/// Fills `ParamSchema.resolver` for string, non-secret params. An overlay's explicit choice is kept
/// when that resolver is loaded for the command's CLI; otherwise the most specific match wins.
/// Idempotent, so installing a catalog twice is harmless.
pub fn assign(commands: &mut [CommandSchema], resolvers: &[Resolver]) {
    for cmd in commands.iter_mut() {
        let (cli, command_id) = (cmd.cli, cmd.id.clone());
        for p in cmd.params.iter_mut() {
            if p.kind != ParamType::String || p.secret == Some(true) {
                p.resolver = None;
                continue;
            }
            let explicit = p.resolver.as_ref().is_some_and(|id| resolvers.iter().any(|r| &r.id == id && r.cli == cli));
            if !explicit {
                p.resolver = best(resolvers, cli, &command_id, &p.name, &p.aliases).map(|r| r.id.clone());
            }
        }
    }
}

fn best<'a>(resolvers: &'a [Resolver], cli: Cli, command_id: &str, name: &str, aliases: &[String]) -> Option<&'a Resolver> {
    let mut found: Option<(&Resolver, usize)> = None;
    for r in resolvers.iter().filter(|r| r.cli == cli && r.params.iter().any(|f| f == name || aliases.contains(f))) {
        let Some(score) = specificity(r, command_id) else { continue };
        let better = match found {
            Some((_, best)) => score > best,
            None => true,
        };
        if better {
            found = Some((r, score));
        }
    }
    found.map(|(r, _)| r)
}

/// None when `r` doesn't apply to `command_id`. Otherwise the word count of its longest scope that
/// is a whole-word prefix of the id, or 0 when it has no scope.
pub fn specificity(r: &Resolver, command_id: &str) -> Option<usize> {
    if r.scope.is_empty() {
        return Some(0);
    }
    let id: Vec<&str> = command_id.split_whitespace().collect();
    r.scope
        .iter()
        .map(|s| s.split_whitespace().collect::<Vec<_>>())
        .filter(|s| s.len() <= id.len() && s.iter().zip(&id).all(|(a, b)| a == b))
        .map(|s| s.len())
        .max()
}
```

- [ ] **Step 5: Run the tests to verify they pass.** Run: `cargo test --manifest-path src-tauri/Cargo.toml resolvers`. Expected: all `resolvers::tests` and `resolvers::parse::tests` PASS.

- [ ] **Step 6: Clippy.** Run: `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings`. Expected: clean.

- [ ] **Step 7: Commit.**

```bash
git add src-tauri/src/resolvers/mod.rs resolvers
git commit -m "feat(resolvers): load resolver YAML, refuse non-list commands, assign by scope"
```

---

### Task 4: Catalog wiring, overlays and bundling

**Model tier:** sonnet.

**Files:**
- Modify: `src-tauri/src/catalog/service.rs` (`Entry`, `CatalogService`, `new`, `install`, the Missing branch of `refresh`, a new `with_resolver_dir` and `resolver`; tests)
- Modify: `src-tauri/src/catalog/overlay.rs` (`ParamOverlay.resolver`, `apply`; test)
- Modify: `src-tauri/src/lib.rs` (`setup`: the resolver dir)
- Modify: `src-tauri/tauri.conf.json` (`bundle.resources`)

**Interfaces:**
- Consumes: `resolvers::{load_dir, assign, Resolver}` (Task 3).
- Produces:
  - `CatalogService::with_resolver_dir(self, dir: Option<PathBuf>) -> Self`. It is a builder, so the existing `new(...)` call sites stay unchanged.
  - `CatalogService::resolver(&self, id: &str) -> Option<Resolver>`.
  - `CatalogService::command(id)` now returns params with `resolver` filled.

- [ ] **Step 1: Write the failing service test** in the `service.rs` tests module:

```rust
    fn string_param(name: &str, aliases: &[&str]) -> ParamSchema {
        ParamSchema {
            name: name.into(),
            aliases: aliases.iter().map(|a| a.to_string()).collect(),
            kind: ParamType::String,
            required: true,
            default: None,
            choices: None,
            help: String::new(),
            secret: None,
            resolver: None,
            group: None,
        }
    }

    #[test]
    fn resolvers_are_assigned_on_load_and_risky_ones_refused() {
        let cache_dir = tempfile::tempdir().unwrap();
        let resolver_dir = tempfile::tempdir().unwrap();
        let mut del = cmd("az group delete");
        del.risk = Risk::High;
        del.params = vec![string_param("--resource-group", &["-g"])];
        let file = CatalogFile { cli: Cli::Az, version: "1".into(), generated_at: 1, commands: vec![cmd("az group list"), del], skipped: vec![] };
        cache::write(cache_dir.path(), &file).unwrap();
        std::fs::write(
            resolver_dir.path().join("az.yaml"),
            r#"resolvers:
  resource-group: { params: ["--resource-group", "-g"], cli: az, argv: ["az", "group", "list", "-o", "json"], parse: json, value: name }
  wipe: { params: ["--name"], cli: az, argv: ["az", "group", "delete", "--yes"], parse: json, value: name }
"#,
        )
        .unwrap();
        let fake = Arc::new(Fake { version: "1", present: true, dumps: AtomicUsize::new(0) });
        let svc = CatalogService::new(vec![fake], cache_dir.path().to_path_buf(), None, None)
            .with_resolver_dir(Some(resolver_dir.path().to_path_buf()));
        svc.load_cached();
        let c = svc.command("az group delete").unwrap();
        assert_eq!(c.params[0].resolver.as_deref(), Some("resource-group"));
        assert_eq!(svc.resolver("resource-group").map(|r| r.argv), Some(vec!["az".into(), "group".into(), "list".into(), "-o".into(), "json".into()]));
        assert!(svc.resolver("wipe").is_none(), "a delete can never be a resolver");
        assert!(svc.resolver("nope").is_none());
    }

    #[test]
    fn without_a_resolver_dir_nothing_is_assigned() {
        let cache_dir = tempfile::tempdir().unwrap();
        let mut del = cmd("az group delete");
        del.params = vec![string_param("--resource-group", &["-g"])];
        let file = CatalogFile { cli: Cli::Az, version: "1".into(), generated_at: 1, commands: vec![del], skipped: vec![] };
        cache::write(cache_dir.path(), &file).unwrap();
        let fake = Arc::new(Fake { version: "1", present: true, dumps: AtomicUsize::new(0) });
        let svc = service(fake, cache_dir.path());
        svc.load_cached();
        assert_eq!(svc.command("az group delete").unwrap().params[0].resolver, None);
    }
```

And in the `overlay.rs` tests module:

```rust
    #[test]
    fn an_overlay_can_name_a_resolver() {
        let mut cmd: CommandSchema = serde_json::from_str(
            &std::fs::read_to_string(fixtures_dir().join("catalog").join("keyvault-secret-set.json")).unwrap(),
        )
        .unwrap();
        let yaml = r#"
commands:
  "az keyvault secret set":
    params:
      "--vault-name": { resolver: keyvault-name }
"#;
        let overlay: OverlayFile = serde_yaml::from_str(yaml).unwrap();
        apply(std::slice::from_mut(&mut cmd), &[("az.yaml".into(), overlay)]);
        let p = cmd.params.iter().find(|p| p.name == "--vault-name").unwrap();
        assert_eq!(p.resolver.as_deref(), Some("keyvault-name"));
    }
```

- [ ] **Step 2: Run them to verify they fail.** Run: `cargo test --manifest-path src-tauri/Cargo.toml catalog::`. Expected: compile errors (`with_resolver_dir`, `resolver`, the overlay `resolver` field).

- [ ] **Step 3: Implement the overlay field.** In `overlay.rs`, add to `ParamOverlay`:

```rust
    /// A resolver id, chosen explicitly. Kept only when that resolver is loaded (see `resolvers::assign`).
    pub resolver: Option<String>,
```

In `apply`, after the `group` block inside the param loop:

```rust
                if let Some(r) = &po.resolver {
                    p.resolver = Some(r.clone());
                }
```

- [ ] **Step 4: Implement the service wiring** in `service.rs`.
  - Add `use crate::resolvers::{self, Resolver};` to the imports.
  - Add `resolvers: Arc<Vec<Resolver>>` to `Entry`.
  - Add `resolver_dir: Option<PathBuf>` to `CatalogService`.
  - In `new`, initialise `Entry { status, commands: Arc::new(vec![]), launcher: None, resolvers: Arc::new(vec![]) }` and `resolver_dir: None`.

Then add these methods, and replace `install` with:

```rust
    /// Where `resolvers/*.yaml` live. Without it no field gets a dropdown.
    pub fn with_resolver_dir(mut self, dir: Option<PathBuf>) -> Self {
        self.resolver_dir = dir;
        self
    }

    /// `cli`'s resolvers, vetted against `commands` (this catalog, overlays applied). Each skipped
    /// one is logged by file, id and reason; never its argv or any output.
    fn load_resolvers(&self, cli: Cli, commands: &[CommandSchema]) -> Vec<Resolver> {
        let Some(dir) = self.resolver_dir.as_deref() else { return vec![] };
        let loaded = resolvers::load_dir(dir, cli, |id| commands.iter().find(|c| c.id == id).map(|c| c.risk));
        for reason in &loaded.skipped {
            eprintln!("Resolver skipped: {reason}");
        }
        loaded.resolvers
    }

    /// Every path that fills `entries` (cache, bundled snapshot, rebuild) comes through here,
    /// so overlays and resolvers always apply. Applying them twice is harmless.
    fn install(&self, mut file: CatalogFile, state: CatalogState) {
        overlay::apply(&mut file.commands, &self.load_overlays());
        let loaded = self.load_resolvers(file.cli, &file.commands);
        resolvers::assign(&mut file.commands, &loaded);
        self.set(file.cli, |e| {
            e.status.state = state;
            e.status.version = Some(file.version.clone());
            e.status.commands = file.commands.len();
            e.status.generated_at = Some(file.generated_at);
            e.status.skipped = file.skipped.clone();
            e.status.message = None;
            e.commands = Arc::new(file.commands);
            e.resolvers = Arc::new(loaded);
        });
    }

    pub fn resolver(&self, id: &str) -> Option<Resolver> {
        let entries = self.entries.read().ok()?;
        entries.values().find_map(|e| e.resolvers.iter().find(|r| r.id == id).cloned())
    }
```

In `refresh`'s "not found" branch (the `set` that clears `e.commands`), also clear `e.resolvers = Arc::new(vec![]);`.

- [ ] **Step 5: Wire the app.** In `lib.rs` `setup`, replace the catalog construction:

```rust
            let overlays = resource(app, "overlays", "../catalog/overlays");
            let resolver_dir = resource(app, "resolvers", "../resolvers");
            let catalog = Arc::new(
                CatalogService::new(adapters, cache_dir, Some(snapshot), Some(overlays)).with_resolver_dir(Some(resolver_dir)),
            );
```

In `tauri.conf.json` → `bundle.resources`, add the line so release builds read resolvers from resources, like overlays:

```json
      "../catalog/overlays/": "overlays/",
      "../resolvers/": "resolvers/"
```

- [ ] **Step 6: Run the tests to verify they pass.** Run: `cargo test --manifest-path src-tauri/Cargo.toml`. Expected: all pass. That includes the existing `ipc` tests, which build a service without a resolver dir.

- [ ] **Step 7: Check the bundle config builds.** Run: `cargo build --manifest-path src-tauri/Cargo.toml`. Expected: success. `tauri-build` validates that resource paths exist, and `resolvers/` exists since Task 3.

- [ ] **Step 8: Clippy, then commit.**

```bash
git add src-tauri/src/catalog/service.rs src-tauri/src/catalog/overlay.rs src-tauri/src/lib.rs src-tauri/tauri.conf.json
git commit -m "feat(catalog): assign resolvers to params on load and bundle resolvers like overlays"
```

---

### Task 5: Running resolvers: timeout capture, redaction, cache and the `resolve` IPC

**Model tier:** sonnet.

**Files:**
- Modify: `src-tauri/src/error.rs` (`Timeout`)
- Modify: `src-tauri/src/catalog/adapter.rs` (`run_capture_timeout`; tests)
- Modify: `src-tauri/src/redact.rs` (`redact_text`; test)
- Create: `src-tauri/src/resolvers/cache.rs`
- Modify: `src-tauri/src/resolvers/mod.rs` (`pub mod cache;`, `ResolveResult`, `outcome`, `run`; tests)
- Modify: `src-tauri/src/ipc.rs` (`AppState.resolver_cache`, `usable_resolver`, `resolve`, `after_switch`; tests)
- Modify: `src-tauri/src/lib.rs` (`AppState` construction, register `ipc::resolve`)

**Interfaces:**
- Consumes: `CatalogService::{resolver, command, launcher}` (Task 4); `resolvers::{Resolver, parse::parse}`; `contexts::store::env_for`.
- Produces:
  - `AppError::Timeout(u64)`, displayed as "It took longer than {n} seconds."
  - `adapter::run_capture_timeout(program: &Path, args: &[String], env: &[(String, String)], timeout: Duration) -> AppResult<(i32, String, String)>`.
  - `redact::redact_text(text: &str) -> String`.
  - `resolvers::cache::ResolverCache` with `new`, `get`, `get_at`, `put`, `put_at` and `clear`.
  - `resolvers::ResolveResult { options: Vec<ResolverOption>, error: Option<String> }`. It serializes as `{"options": [...], "error": "..."}`, with `error` omitted when it is `None`.
  - `resolvers::outcome(r, code, stdout, stderr) -> ResolveResult` and `resolvers::run(r, launcher, timeout) -> ResolveResult`.
  - The Tauri command `resolve(resolver_id: String, command_id: Option<String>, fresh: bool) -> AppResult<ResolveResult>`. The UI calls it as `invoke("resolve", { resolverId, commandId, fresh })`.

- [ ] **Step 1: Add the error variant** to `error.rs`, after `ConfirmationRequired`:

```rust
    #[error("It took longer than {0} seconds.")]
    Timeout(u64),
```

- [ ] **Step 2: Write the failing tests.** In `adapter.rs`, add a test module at the end:

```rust
#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, Instant};

    #[cfg(windows)]
    #[test]
    fn a_slow_process_is_killed_at_the_deadline() {
        let started = Instant::now();
        let args: Vec<String> = ["-n", "10", "127.0.0.1"].iter().map(|s| s.to_string()).collect();
        let r = run_capture_timeout(Path::new(r"C:\Windows\System32\PING.EXE"), &args, &[], Duration::from_millis(300));
        assert!(matches!(r, Err(AppError::Timeout(_))), "{r:?}");
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    #[cfg(windows)]
    #[test]
    fn output_is_captured_before_the_deadline() {
        let args: Vec<String> = ["/d", "/c", "echo", "hello"].iter().map(|s| s.to_string()).collect();
        let (code, out, _) = run_capture_timeout(Path::new(r"C:\Windows\System32\cmd.exe"), &args, &[], Duration::from_secs(10)).unwrap();
        assert_eq!(code, 0);
        assert!(out.contains("hello"));
    }

    #[cfg(unix)]
    #[test]
    fn a_slow_process_is_killed_at_the_deadline() {
        let r = run_capture_timeout(Path::new("/bin/sleep"), &["5".to_string()], &[], Duration::from_millis(300));
        assert!(matches!(r, Err(AppError::Timeout(_))), "{r:?}");
    }

    #[test]
    fn a_missing_program_is_an_error_not_a_panic() {
        let r = run_capture_timeout(Path::new("Z:/no/such/program.exe"), &[], &[], Duration::from_secs(1));
        assert!(matches!(r, Err(AppError::Process(_))));
    }
}
```

In `redact.rs` tests:

```rust
    #[test]
    fn free_text_hides_secret_values() {
        let t = redact_text(
            "ERROR: login failed for --password hunter2 with Bearer abc.def at https://x.blob.core.windows.net/c?sv=1&sig=SIGVALUE token=TOK eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2ln",
        );
        for leaked in ["hunter2", "abc.def", "SIGVALUE", "TOK", "eyJhbGci"] {
            assert!(!t.contains(leaked), "{leaked} leaked: {t}");
        }
        assert!(t.starts_with("ERROR: login failed for --password ***"), "{t}");
        assert_eq!(redact_text("ERROR: Please run 'az login' to setup account."), "ERROR: Please run 'az login' to setup account.");
    }
```

Create `src-tauri/src/resolvers/cache.rs` with only its tests for now:

```rust
#[cfg(test)]
mod tests {
    use super::*;

    fn opts() -> Vec<ResolverOption> {
        vec![ResolverOption { value: "rg-a".into(), label: None }]
    }

    #[test]
    fn entries_live_five_minutes_per_context() {
        let cache = ResolverCache::new();
        let t0 = Instant::now();
        cache.put_at("c1", "resource-group", opts(), t0);
        assert_eq!(cache.get_at("c1", "resource-group", t0 + Duration::from_secs(299)), Some(opts()));
        assert_eq!(cache.get_at("c1", "resource-group", t0 + Duration::from_secs(301)), None);
        assert_eq!(cache.get_at("c2", "resource-group", t0), None, "another context never sees it");
        assert_eq!(cache.get_at("c1", "location", t0), None);
    }

    #[test]
    fn clear_drops_everything() {
        let cache = ResolverCache::new();
        cache.put("c1", "resource-group", opts());
        assert!(cache.get("c1", "resource-group").is_some());
        cache.clear();
        assert!(cache.get("c1", "resource-group").is_none());
    }
}
```

Add to the `resolvers/mod.rs` tests module:

```rust
    fn group_resolver() -> Resolver {
        Resolver {
            id: "resource-group".into(),
            cli: Cli::Az,
            params: vec!["--resource-group".into()],
            argv: vec!["az".into(), "group".into(), "list".into(), "-o".into(), "json".into()],
            parse: ParseMode::Json,
            value: Some("name".into()),
            label: None,
            scope: vec![],
        }
    }

    #[test]
    fn outcome_parses_success_and_explains_failure() {
        let r = group_resolver();
        let ok = outcome(&r, 0, r#"[{"name": "rg-a"}]"#, "WARNING: noise");
        assert_eq!(ok, ResolveResult { options: vec![ResolverOption { value: "rg-a".into(), label: None }], error: None });

        let bad = outcome(&r, 0, "not json", "");
        assert_eq!(bad.error.as_deref(), Some("The output wasn't a JSON list."));
        assert!(bad.options.is_empty());

        let login = outcome(&r, 1, "", "WARNING: something\n\u{1b}[31mERROR: Please run 'az login' to setup account.\u{1b}[0m\n");
        assert_eq!(login.error.as_deref(), Some("ERROR: Please run 'az login' to setup account."));

        let secret = outcome(&r, 1, "", "ERROR: bad --client-secret s3cr3t value");
        assert!(!secret.error.unwrap_or_default().contains("s3cr3t"));

        assert_eq!(outcome(&r, 2, "", "").error.as_deref(), Some("az exited with code 2."));

        let long = outcome(&r, 1, "", &format!("ERROR: {}", "x".repeat(500)));
        assert_eq!(long.error.map(|e| e.chars().count()), Some(200));
    }

    #[test]
    fn run_reports_a_missing_program() {
        let launcher = crate::catalog::adapter::Launcher { program: "Z:/no/such/az.exe".into(), prefix_args: vec![], env: vec![] };
        let result = run(&group_resolver(), &launcher, std::time::Duration::from_secs(1));
        assert!(result.options.is_empty());
        assert!(result.error.unwrap_or_default().starts_with("could not start"));
    }

    #[cfg(windows)]
    #[test]
    fn run_reads_the_fixture_through_a_real_process() {
        let path = fixtures_dir().join("resolvers").join("az-group-list.json");
        let launcher = crate::catalog::adapter::Launcher {
            program: r"C:\Windows\System32\cmd.exe".into(),
            prefix_args: vec!["/d".into(), "/c".into(), "type".into(), path.to_string_lossy().into_owned()],
            env: vec![],
        };
        // argv[1..] is appended after the prefix; a bare program keeps `type` reading only the fixture.
        let r = Resolver { argv: vec!["az".into()], ..group_resolver() };
        let result = run(&r, &launcher, std::time::Duration::from_secs(10));
        assert_eq!(result.error, None);
        assert_eq!(result.options.len(), 3);
    }

    #[test]
    fn result_serializes_for_the_ui() {
        let j = serde_json::to_value(ResolveResult::failed("x")).unwrap();
        assert_eq!(j, serde_json::json!({"options": [], "error": "x"}));
        let j = serde_json::to_value(ResolveResult::ok(vec![])).unwrap();
        assert_eq!(j, serde_json::json!({"options": []}));
    }
```

In the `ipc.rs` tests module, change the `catalog()` helper so the service also loads the repo's resolvers. Replace its `let svc = ...` line with:

```rust
        let resolvers = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..").join("resolvers");
        let svc = CatalogService::new(vec![Arc::new(OfflineAz)], dir.to_path_buf(), None, Some(overlays)).with_resolver_dir(Some(resolvers));
```

Then add:

```rust
    #[test]
    fn only_loaded_low_risk_resolvers_can_run() {
        let dir = tempfile::tempdir().unwrap();
        let svc = catalog(dir.path());
        assert_eq!(usable_resolver(&svc, "resource-group", Some("az group delete")).map(|r| r.id), Some("resource-group".into()));
        // An unknown command id doesn't block; no id at all is fine too (runbook variables).
        assert!(usable_resolver(&svc, "resource-group", Some("az nope")).is_some());
        assert!(usable_resolver(&svc, "resource-group", None).is_some());
        // Unknown ids, and pac resolvers when no pac catalog is installed, are unavailable.
        assert!(usable_resolver(&svc, "nope", None).is_none());
        assert!(usable_resolver(&svc, "environment", None).is_none());
    }
```

- [ ] **Step 3: Run them to verify they fail.** Run: `cargo test --manifest-path src-tauri/Cargo.toml`. Expected: compile errors for every new name.

- [ ] **Step 4: Implement `run_capture_timeout`** in `adapter.rs`. Extend the imports to `use std::io::Read; use std::path::{Path, PathBuf}; use std::process::{Command, Stdio}; use std::time::{Duration, Instant};`, then add after `run_capture`:

```rust
/// `run_capture` with a deadline: once `timeout` passes the process is killed and
/// `AppError::Timeout` returned. Output is drained on threads so a full pipe can't stall the wait.
pub fn run_capture_timeout(program: &Path, args: &[String], env: &[(String, String)], timeout: Duration) -> AppResult<(i32, String, String)> {
    let mut cmd = Command::new(program);
    cmd.args(args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    for (k, v) in env {
        cmd.env(k, v);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = cmd.spawn().map_err(|e| AppError::Process(format!("could not start {}: {e}", program.display())))?;
    let stdout = child.stdout.take().map(drain);
    let stderr = child.stderr.take().map(drain);
    let deadline = Instant::now() + timeout;
    let status = loop {
        if let Some(status) = child.try_wait()? {
            break status;
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            return Err(AppError::Timeout(timeout.as_secs().max(1)));
        }
        std::thread::sleep(Duration::from_millis(25));
    };
    Ok((status.code().unwrap_or(-1), collect(stdout), collect(stderr)))
}

fn drain<R: Read + Send + 'static>(mut reader: R) -> std::thread::JoinHandle<Vec<u8>> {
    std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = reader.read_to_end(&mut buf);
        buf
    })
}

fn collect(handle: Option<std::thread::JoinHandle<Vec<u8>>>) -> String {
    handle.and_then(|h| h.join().ok()).map(|b| String::from_utf8_lossy(&b).into_owned()).unwrap_or_default()
}
```

(`PathBuf` is already imported for `Launcher`; keep it.)

- [ ] **Step 5: Implement `redact_text`** in `redact.rs`, after `redact`:

```rust
fn secret_pairs() -> Option<&'static regex::Regex> {
    static RE: std::sync::OnceLock<Option<regex::Regex>> = std::sync::OnceLock::new();
    RE.get_or_init(|| regex::Regex::new(r"(?i)((?:password|secret|token|key|sig)=)[^&\s]+").ok()).as_ref()
}

fn jwts() -> Option<&'static regex::Regex> {
    static RE: std::sync::OnceLock<Option<regex::Regex>> = std::sync::OnceLock::new();
    RE.get_or_init(|| regex::Regex::new(r"eyJ[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]+){1,2}").ok()).as_ref()
}

/// Free text from a CLI (an error line) with secret-looking values masked:
/// - values after secret flags, by `redact`'s rules;
/// - values after `password=`, `secret=`, `token=`, `key=` and `sig=`;
/// - the token after "Bearer";
/// - anything shaped like a JWT.
/// Whitespace collapses to single spaces.
pub fn redact_text(text: &str) -> String {
    let words: Vec<String> = text.split_whitespace().map(String::from).collect();
    let after_bearer: Vec<bool> = std::iter::once(false).chain(words.iter().map(|w| w.eq_ignore_ascii_case("bearer"))).collect();
    let mut joined = redact(&words, None)
        .into_iter()
        .zip(after_bearer)
        .map(|(w, bearer)| if bearer { REDACTED.to_string() } else { w })
        .collect::<Vec<_>>()
        .join(" ");
    if let Some(re) = secret_pairs() {
        joined = re.replace_all(&joined, format!("${{1}}{REDACTED}")).into_owned();
    }
    if let Some(re) = jwts() {
        joined = re.replace_all(&joined, REDACTED).into_owned();
    }
    joined
}
```

- [ ] **Step 6: Implement the cache.** Put this at the top of `resolvers/cache.rs`, above its tests:

```rust
//! Option lists in memory, per (context, resolver), for five minutes. Never persisted or logged.
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use super::ResolverOption;

pub const TTL: Duration = Duration::from_secs(5 * 60);

type Key = (String, String);

#[derive(Default)]
pub struct ResolverCache {
    entries: Mutex<HashMap<Key, (Instant, Vec<ResolverOption>)>>,
}

impl ResolverCache {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn get(&self, context_id: &str, resolver_id: &str) -> Option<Vec<ResolverOption>> {
        self.get_at(context_id, resolver_id, Instant::now())
    }

    pub fn get_at(&self, context_id: &str, resolver_id: &str, now: Instant) -> Option<Vec<ResolverOption>> {
        let entries = self.entries.lock().ok()?;
        let (at, options) = entries.get(&(context_id.to_string(), resolver_id.to_string()))?;
        (now.saturating_duration_since(*at) < TTL).then(|| options.clone())
    }

    pub fn put(&self, context_id: &str, resolver_id: &str, options: Vec<ResolverOption>) {
        self.put_at(context_id, resolver_id, options, Instant::now());
    }

    pub fn put_at(&self, context_id: &str, resolver_id: &str, options: Vec<ResolverOption>, at: Instant) {
        if let Ok(mut entries) = self.entries.lock() {
            entries.insert((context_id.to_string(), resolver_id.to_string()), (at, options));
        }
    }

    /// Called on every context switch.
    pub fn clear(&self) {
        if let Ok(mut entries) = self.entries.lock() {
            entries.clear();
        }
    }
}
```

- [ ] **Step 7: Implement `ResolveResult`, `outcome` and `run`** in `resolvers/mod.rs`.
  - Add `pub mod cache;` next to `pub mod parse;`.
  - Add `use std::time::Duration;`, `use serde::Serialize;` and `use crate::catalog::adapter::{run_capture_timeout, Launcher};`.
  - Add the code below after `specificity`:

```rust
const MAX_ERROR_CHARS: usize = 200;

/// What `resolve` returns. `error` is plain, redacted text; raw output is never returned.
#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct ResolveResult {
    pub options: Vec<ResolverOption>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl ResolveResult {
    pub fn ok(options: Vec<ResolverOption>) -> Self {
        ResolveResult { options, error: None }
    }

    pub fn failed(error: impl Into<String>) -> Self {
        ResolveResult { options: vec![], error: Some(error.into()) }
    }
}

/// Runs `r` with `launcher` (which already carries the context's env), killing it after `timeout`.
pub fn run(r: &Resolver, launcher: &Launcher, timeout: Duration) -> ResolveResult {
    let args: Vec<String> = launcher.prefix_args.iter().chain(r.argv.iter().skip(1)).cloned().collect();
    match run_capture_timeout(&launcher.program, &args, &launcher.env, timeout) {
        Ok((code, stdout, stderr)) => outcome(r, code, &stdout, &stderr),
        Err(err) => ResolveResult::failed(crate::redact::redact_text(&err.to_string())),
    }
}

/// Options on exit 0, else one redacted line explaining the failure. Pure.
pub fn outcome(r: &Resolver, code: i32, stdout: &str, stderr: &str) -> ResolveResult {
    if code != 0 {
        return ResolveResult::failed(failure_text(r.cli, code, stdout, stderr));
    }
    match parse::parse(r.parse, r.value.as_deref(), r.label.as_deref(), stdout) {
        Ok(options) => ResolveResult::ok(options),
        Err(message) => ResolveResult::failed(message),
    }
}

/// The first line starting with "ERROR" (az's convention), else the first non-empty line of
/// stderr then stdout. ANSI stripped, redacted, at most 200 characters.
fn failure_text(cli: Cli, code: i32, stdout: &str, stderr: &str) -> String {
    let lines: Vec<String> =
        stderr.lines().chain(stdout.lines()).map(|l| strip_ansi(l).trim().to_string()).filter(|l| !l.is_empty()).collect();
    let line = lines.iter().find(|l| l.to_ascii_lowercase().starts_with("error")).or(lines.first());
    match line {
        Some(l) => crate::redact::redact_text(l).chars().take(MAX_ERROR_CHARS).collect(),
        None => format!("{} exited with code {code}.", cli.program()),
    }
}

fn strip_ansi(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\u{1b}' {
            if chars.peek() == Some(&'[') {
                chars.next();
                for n in chars.by_ref() {
                    if n.is_ascii_alphabetic() {
                        break;
                    }
                }
            }
            continue;
        }
        out.push(c);
    }
    out
}
```

- [ ] **Step 8: Implement the IPC** in `ipc.rs`.
  - Add `pub resolver_cache: Arc<crate::resolvers::cache::ResolverCache>,` to `AppState`.
  - In `after_switch`, right after `state.contexts.forget();`, add `state.resolver_cache.clear();`.
  - Add this code after `run_gate`:

```rust
use crate::resolvers::{self, ResolveResult, Resolver};

const RESOLVE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(20);

/// The resolver `resolver_id`, if it may run: loaded, still low risk by the current catalog
/// (overlays included), and for the same CLI as `command_id` when that command is known.
fn usable_resolver(catalog: &CatalogService, resolver_id: &str, command_id: Option<&str>) -> Option<Resolver> {
    let r = catalog.resolver(resolver_id)?;
    let risk = crate::guardrails::effective_risk(None, &r.argv, |id| catalog.command(id).map(|c| c.risk));
    if risk != crate::catalog::schema::Risk::Low {
        return None;
    }
    if command_id.and_then(|id| catalog.command(id)).is_some_and(|c| c.cli != r.cli) {
        return None;
    }
    Some(r)
}

/// Options for a resolver-backed field. The UI calls this only on focus, open, refresh or retry,
/// never on command selection. It runs in the active context with the same env as a run, via
/// `run_capture`, not the PTY. Output is parsed in memory, cached for five minutes per context, and
/// never logged or written to history. Errors come back redacted in `error`, never as `Err`.
#[tauri::command]
pub async fn resolve(state: State<'_, AppState>, resolver_id: String, command_id: Option<String>, fresh: bool) -> AppResult<ResolveResult> {
    let Some(r) = usable_resolver(&state.catalog, &resolver_id, command_id.as_deref()) else {
        return Ok(ResolveResult::failed("This list isn't available."));
    };
    let ctx = state.store.active();
    if !fresh {
        if let Some(options) = state.resolver_cache.get(&ctx.id, &r.id) {
            return Ok(ResolveResult::ok(options));
        }
    }
    let Some(mut launcher) = state.catalog.launcher(r.cli) else {
        return Ok(ResolveResult::failed(AppError::CliMissing(r.cli.program().into()).to_string()));
    };
    // The env of the context captured above, so a switch mid-call can't mix contexts.
    launcher.env.extend(crate::contexts::store::env_for(&ctx));
    let job = r.clone();
    let result = tauri::async_runtime::spawn_blocking(move || resolvers::run(&job, &launcher, RESOLVE_TIMEOUT))
        .await
        .unwrap_or_else(|_| ResolveResult::failed("The list couldn't be loaded."));
    if result.error.is_none() {
        state.resolver_cache.put(&ctx.id, &r.id, result.options.clone());
    }
    Ok(result)
}
```

In `lib.rs`:
  - Construct the state with `resolver_cache: Arc::new(resolvers::cache::ResolverCache::new())`, i.e. `app.manage(ipc::AppState { catalog, runner, contexts, history, store, switching: tokio::sync::Mutex::new(()), resolver_cache: Arc::new(resolvers::cache::ResolverCache::new()) });`.
  - Add `ipc::resolve,` to `generate_handler!` after `ipc::environment_type,`.

- [ ] **Step 9: Run the tests to verify they pass.** Run: `cargo test --manifest-path src-tauri/Cargo.toml`. Expected: all pass.

- [ ] **Step 10: Check nothing logs output.** Run: `rg -n "eprintln|println" src-tauri/src/resolvers src-tauri/src/ipc.rs`. Expected: no matches. The only resolver log line is `service.rs`'s "Resolver skipped", which carries file, id and reason only.

- [ ] **Step 11: Clippy, then commit.**

```bash
git add src-tauri/src/error.rs src-tauri/src/catalog/adapter.rs src-tauri/src/redact.rs src-tauri/src/resolvers src-tauri/src/ipc.rs src-tauri/src/lib.rs
git commit -m "feat(resolvers): resolve IPC with 20 s deadline, per-context cache and redacted errors"
```

---

### Task 6: The combobox field

**Model tier:** opus. This task covers UI, keyboard, states and accessibility judgment.

**Files:**
- Modify: `src/lib/schema.ts`, `src/lib/ipc.ts`
- Create: `src/features/form/useResolver.ts`, `src/features/form/ResolverInput.tsx`, `src/features/form/ResolverInput.test.tsx`
- Modify: `src/features/form/Field.tsx`, `src/features/form/CommandForm.tsx`, `src/features/form/CommandForm.test.tsx`, `src/styles/tokens.test.ts`

**Interfaces:**
- Consumes: the `resolve` command (Task 5): `invoke<ResolveResult>("resolve", { resolverId, commandId, fresh })`. Also `useBridge` `activeContext`.
- Produces:
  - `ipc.resolve(resolverId: string, commandId: string | null, fresh?: boolean): Promise<ResolveResult>`.
  - `useResolver(resolverId, commandId, contextId)` → `{ state, load(fresh), ensure() }`.
  - `ResolverInput` props `{ id, value, describedBy, invalid, required, className, resolverId, commandId, onChange }`.
  - `filterOptions(options, text)` and `AUTOFOCUS_FLAG`.
  - `Field` gains an optional `commandId?: string`. Part C reuses `Field` for runbook variables.

**Design notes for the implementer:**
- The input keeps `<label htmlFor>` from `Field`, so its accessible name stays the friendly label, and the flag name `<code>` stays beside it.
- The popup sits under the input (`absolute top-full`, `z-20`, `max-h-60` scroll), styled like the palette (`bg-raised`, `border-line-strong`, `shadow-pop`, `rounded-ctl`).
- A highlighted option uses `bg-line`. Labels show as the primary text, with the value in mono `text-muted` when they differ.
- Ctrl/Meta key presses pass through untouched, so App's capture-phase Ctrl+Enter and Ctrl+K keep working while the list is open.

- [ ] **Step 1: Types and IPC.** Append to `src/lib/schema.ts`:

```ts
// Mirror of src-tauri/src/resolvers (ResolverOption, ResolveResult).
export type ResolverOption = { value: string; label?: string };
/** `error` is plain, redacted text shown after "Couldn't load: ". */
export type ResolveResult = { options: ResolverOption[]; error?: string };
```

In `src/lib/ipc.ts`, add `ResolveResult` to the type import, and add after `environmentType`:

```ts
  /** Options for a resolver-backed field. `fresh` skips the 5-minute cache (refresh and retry). */
  resolve: (resolverId: string, commandId: string | null, fresh = false) =>
    invoke<ResolveResult>("resolve", { resolverId, commandId, fresh }),
```

- [ ] **Step 2: Write the failing component tests.** Create `src/features/form/ResolverInput.test.tsx`:

```tsx
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import type { Context, ParamSchema, ResolveResult } from "../../lib/schema";
import { useBridge } from "../../lib/store";
import { Field } from "./Field";
import { AUTOFOCUS_FLAG } from "./ResolverInput";

let result: ResolveResult = { options: [] };
const resolve = vi.fn((_id: string, _cmd: string | null, _fresh: boolean) => Promise.resolve(result));
vi.mock("../../lib/ipc", () => ({
  ipc: { resolve: (id: string, cmd: string | null, fresh: boolean) => resolve(id, cmd, fresh) },
}));

const param: ParamSchema = {
  name: "--resource-group", aliases: ["-g"], type: "string", required: true,
  help: "Name of resource group.", resolver: "resource-group",
};

function Harness() {
  const [value, setValue] = useState("");
  return (
    <>
      <Field param={param} value={value} commandId="az group delete" onChange={(v) => setValue(String(v))} />
      <output data-testid="value">{value}</output>
    </>
  );
}

const ctx = (id: string): Context => ({
  id, name: id, production: false, azConfigDir: null, pacProfile: null, pacEnvironment: null, createdAt: 0,
});
const combo = () => screen.getByRole("combobox", { name: "Resource group" });

beforeEach(() => {
  resolve.mockClear();
  result = { options: [{ value: "rg-a" }, { value: "rg-b", label: "Bravo" }, { value: "rg-c" }] };
  useBridge.setState({ activeContext: ctx("c1") });
});

test("nothing loads until you open the field, then options show with the flag name beside the label", async () => {
  render(<Harness />);
  expect(resolve).not.toHaveBeenCalled();
  expect(screen.getByText("--resource-group")).toBeInTheDocument();
  await userEvent.click(combo());
  expect(await screen.findByRole("option", { name: /rg-a/ })).toBeInTheDocument();
  expect(resolve).toHaveBeenCalledTimes(1);
  expect(resolve).toHaveBeenCalledWith("resource-group", "az group delete", false);
  // A label shows with its value when they differ.
  const bravo = screen.getByRole("option", { name: /Bravo/ });
  expect(bravo).toHaveTextContent("rg-b");
});

test("the focus the form gives a newly picked command does not load", async () => {
  render(<Harness />);
  const input = combo();
  act(() => {
    input.dataset[AUTOFOCUS_FLAG] = "1";
    input.focus();
  });
  expect(input).toHaveFocus();
  expect(resolve).not.toHaveBeenCalled();
  await userEvent.keyboard("{ArrowDown}");
  await waitFor(() => expect(resolve).toHaveBeenCalledTimes(1));
  expect(await screen.findByRole("listbox")).toBeInTheDocument();
});

test("typing filters the options, and any value can be typed", async () => {
  render(<Harness />);
  await userEvent.click(combo());
  await screen.findByRole("option", { name: /rg-a/ });
  await userEvent.type(combo(), "bra");
  expect(screen.getAllByRole("option")).toHaveLength(1);
  await userEvent.clear(combo());
  await userEvent.type(combo(), "rg-not-listed");
  expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
  expect(screen.queryByText("Nothing found. Type a value.")).not.toBeInTheDocument();
  expect(screen.getByTestId("value")).toHaveTextContent("rg-not-listed");
});

test("Up and Down move, Enter picks, Esc closes", async () => {
  render(<Harness />);
  await userEvent.click(combo());
  await screen.findByRole("listbox");
  await userEvent.keyboard("{ArrowDown}{ArrowDown}");
  const bravo = screen.getByRole("option", { name: /Bravo/ });
  expect(bravo).toHaveAttribute("aria-selected", "true");
  expect(combo()).toHaveAttribute("aria-activedescendant", bravo.id);
  await userEvent.keyboard("{ArrowUp}");
  expect(screen.getByRole("option", { name: /rg-a/ })).toHaveAttribute("aria-selected", "true");
  await userEvent.keyboard("{ArrowDown}{Enter}");
  expect(screen.getByTestId("value")).toHaveTextContent("rg-b");
  expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
  await userEvent.keyboard("{ArrowDown}");
  expect(await screen.findByRole("listbox")).toBeInTheDocument();
  await userEvent.keyboard("{Escape}");
  expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
  expect(resolve).toHaveBeenCalledTimes(1);
});

test("loading shows a quiet skeleton row", async () => {
  let release: (r: ResolveResult) => void = () => {};
  resolve.mockImplementationOnce(() => new Promise<ResolveResult>((r) => { release = r; }));
  render(<Harness />);
  await userEvent.click(combo());
  expect(await screen.findByText("Loading options")).toBeInTheDocument();
  expect(combo()).toHaveAttribute("aria-busy", "true");
  await act(async () => release({ options: [{ value: "rg-z" }] }));
  expect(await screen.findByRole("option", { name: /rg-z/ })).toBeInTheDocument();
});

test("an error shows inline with a Retry that skips the cache", async () => {
  result = { options: [], error: "az is not installed" };
  render(<Harness />);
  await userEvent.click(combo());
  expect(await screen.findByText("Couldn't load: az is not installed")).toBeInTheDocument();
  result = { options: [{ value: "rg-a" }] };
  await userEvent.click(screen.getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(resolve).toHaveBeenLastCalledWith("resource-group", "az group delete", true));
  expect(await screen.findByRole("option", { name: /rg-a/ })).toBeInTheDocument();
  expect(screen.queryByText(/Couldn't load/)).not.toBeInTheDocument();
});

test("an IPC failure is shown the same way", async () => {
  resolve.mockImplementationOnce(() => Promise.reject("boom"));
  render(<Harness />);
  await userEvent.click(combo());
  expect(await screen.findByText("Couldn't load: boom")).toBeInTheDocument();
});

test("an empty list says so and still takes typing", async () => {
  result = { options: [] };
  render(<Harness />);
  await userEvent.click(combo());
  expect(await screen.findByText("Nothing found. Type a value.")).toBeInTheDocument();
  await userEvent.type(combo(), "rg-x");
  expect(screen.getByTestId("value")).toHaveTextContent("rg-x");
});

test("refresh reloads past the cache", async () => {
  render(<Harness />);
  await userEvent.click(combo());
  await screen.findByRole("option", { name: /rg-a/ });
  await userEvent.click(screen.getByRole("button", { name: "Refresh list" }));
  await waitFor(() => expect(resolve).toHaveBeenLastCalledWith("resource-group", "az group delete", true));
  expect(resolve).toHaveBeenCalledTimes(2);
  expect(combo()).toHaveFocus();
});

test("a context switch drops the loaded list", async () => {
  render(<Harness />);
  await userEvent.click(combo());
  await screen.findByRole("option", { name: /rg-a/ });
  act(() => useBridge.setState({ activeContext: ctx("c2") }));
  expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
  await userEvent.click(combo());
  await waitFor(() => expect(resolve).toHaveBeenCalledTimes(2));
});
```

Add to `src/features/form/CommandForm.test.tsx`:
  - Extend the `ipc` mock so it also has `resolve`. Declare `const resolve = vi.fn((..._a: unknown[]) => Promise.resolve({ options: [] }));` beside `runGate`, and change the mock factory to `({ ipc: { runGate: (id: string | null, argv: string[]) => runGate(id, argv), resolve: (...a: unknown[]) => resolve(...a) } })`.
  - Add `resolve.mockClear();` to `beforeEach`.
  - Add this test:

```tsx
test("picking a command focuses its first field without loading its dropdown", async () => {
  const withResolver: CommandSchema = {
    ...schema,
    params: schema.params.map((p) => (p.name === "--name" ? { ...p, resolver: "secret-name" } : p)),
  };
  useBridge.setState({ command: withResolver });
  render(<CommandForm />);
  const name = screen.getByRole("combobox", { name: "Name" });
  await waitFor(() => expect(name).toHaveFocus());
  expect(resolve).not.toHaveBeenCalled();
});
```

- [ ] **Step 3: Run them to verify they fail.** Run: `pnpm test -- src/features/form`. Expected: FAIL. `./ResolverInput` can't be resolved, and there is no combobox role.

- [ ] **Step 4: Write the hook** `src/features/form/useResolver.ts`:

```ts
import { useCallback, useEffect, useRef, useState } from "react";
import { ipc } from "../../lib/ipc";
import type { ResolverOption } from "../../lib/schema";

export type ResolverState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "ready"; options: ResolverOption[] }
  | { status: "error"; error: string };

/** One field's options. Nothing loads until `ensure` (focus, open) or `load` (refresh, retry) is called. */
export function useResolver(resolverId: string, commandId: string, contextId: string | null) {
  const [state, setState] = useState<ResolverState>({ status: "idle" });
  // Mirrors state.status synchronously, so a focus right after a refresh doesn't load twice.
  const status = useRef<ResolverState["status"]>("idle");
  const request = useRef(0);
  const update = useCallback((next: ResolverState) => {
    status.current = next.status;
    setState(next);
  }, []);

  // Another list, or another context, makes what was loaded stale. A late answer is ignored.
  useEffect(() => {
    request.current += 1;
    update({ status: "idle" });
  }, [resolverId, commandId, contextId, update]);

  const load = useCallback(
    async (fresh: boolean) => {
      const mine = ++request.current;
      update({ status: "loading" });
      try {
        const result = await ipc.resolve(resolverId, commandId, fresh);
        if (mine !== request.current) return;
        update(result.error ? { status: "error", error: result.error } : { status: "ready", options: result.options });
      } catch (err) {
        if (mine !== request.current) return;
        update({ status: "error", error: err instanceof Error ? err.message : String(err) });
      }
    },
    [resolverId, commandId, update],
  );

  /** Loads once per list and context. A failed load waits for Retry rather than re-running on every focus. */
  const ensure = useCallback(() => {
    if (status.current === "idle") void load(false);
  }, [load]);

  return { state, load, ensure };
}
```

- [ ] **Step 5: Write the combobox** `src/features/form/ResolverInput.tsx`:

```tsx
import { useRef, useState, type KeyboardEvent } from "react";
import { ArrowClockwise } from "@phosphor-icons/react";
import type { ResolverOption } from "../../lib/schema";
import { useBridge } from "../../lib/store";
import { useResolver } from "./useResolver";

/** `data-bridge-autofocus`: set by the form on the field it focuses after a command is picked.
 *  That focus must not load a list (the spec: never on command selection). */
export const AUTOFOCUS_FLAG = "bridgeAutofocus";

/** Options whose value or label contains `text`, ignoring case. Empty text keeps them all. */
export function filterOptions(options: ResolverOption[], text: string): ResolverOption[] {
  const q = text.trim().toLowerCase();
  if (!q) return options;
  return options.filter((o) => o.value.toLowerCase().includes(q) || (o.label ?? "").toLowerCase().includes(q));
}

type Props = {
  id: string;
  value: string;
  describedBy: string;
  invalid: boolean;
  required: boolean;
  className: string;
  resolverId: string;
  commandId: string;
  onChange: (value: string) => void;
};

export function ResolverInput({ id, value, describedBy, invalid, required, className, resolverId, commandId, onChange }: Props) {
  const contextId = useBridge((s) => s.activeContext?.id ?? null);
  const { state, load, ensure } = useResolver(resolverId, commandId, contextId);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const inputRef = useRef<HTMLInputElement>(null);
  const listId = `${id}-options`;
  const errorId = `${id}-load-error`;

  const options = state.status === "ready" ? filterOptions(state.options, value) : [];
  const showList = open && options.length > 0;
  const showLoading = open && state.status === "loading";
  const showEmpty = open && state.status === "ready" && state.options.length === 0;

  const show = () => {
    setOpen(true);
    ensure();
  };
  const close = () => {
    setOpen(false);
    setActive(-1);
  };
  const pick = (o: ResolverOption) => {
    onChange(o.value);
    close();
  };
  const refresh = () => {
    void load(true);
    setOpen(true);
    inputRef.current?.focus();
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    // Ctrl+Enter runs the form and Ctrl+K opens the palette; never swallow them.
    if (e.ctrlKey || e.metaKey) return;
    const key = e.key;
    if (key === "ArrowDown" || key === "ArrowUp") {
      e.preventDefault();
      if (!showList) {
        show();
        return;
      }
      const n = options.length;
      setActive((a) => (key === "ArrowDown" ? (a + 1) % n : a <= 0 ? n - 1 : a - 1));
    } else if (key === "Enter" && showList && active >= 0) {
      const o = options[active];
      if (o) {
        e.preventDefault();
        pick(o);
      }
    } else if (key === "Escape" && (showList || showLoading || showEmpty)) {
      e.preventDefault();
      e.stopPropagation();
      close();
    }
  };

  return (
    <div className="grid gap-1.5">
      <div className="relative">
        <input
          ref={inputRef}
          id={id}
          value={value}
          role="combobox"
          aria-expanded={showList}
          aria-controls={showList ? listId : undefined}
          aria-autocomplete="list"
          aria-activedescendant={showList && active >= 0 ? `${id}-option-${active}` : undefined}
          aria-busy={state.status === "loading" || undefined}
          aria-describedby={state.status === "error" ? `${describedBy} ${errorId}` : describedBy}
          aria-invalid={invalid}
          aria-required={required}
          autoComplete="off"
          spellCheck={false}
          onFocus={(e) => {
            const el = e.currentTarget;
            if (el.dataset[AUTOFOCUS_FLAG]) {
              delete el.dataset[AUTOFOCUS_FLAG];
              return;
            }
            show();
          }}
          onClick={show}
          onBlur={(e) => {
            delete e.currentTarget.dataset[AUTOFOCUS_FLAG];
            close();
          }}
          onChange={(e) => {
            onChange(e.target.value);
            setOpen(true);
            setActive(-1);
          }}
          onKeyDown={onKeyDown}
          className={`${className} pr-9`}
        />
        <button
          type="button"
          onClick={refresh}
          aria-label="Refresh list"
          title="Refresh list"
          className="absolute top-1/2 right-2 -translate-y-1/2 rounded-ctl text-faint hover:text-muted"
        >
          <ArrowClockwise size={16} weight="regular" className={state.status === "loading" ? "motion-safe:animate-spin" : undefined} />
        </button>
        {(showList || showLoading || showEmpty) && (
          <div className="absolute top-full right-0 left-0 z-20 mt-1 max-h-60 overflow-y-auto rounded-ctl border border-line-strong bg-raised py-1 shadow-pop">
            {showLoading && (
              <div className="px-2.5 py-2">
                <span className="sr-only">Loading options</span>
                <div aria-hidden className="h-3 w-2/3 rounded-sm bg-line motion-safe:animate-pulse" />
              </div>
            )}
            {showEmpty && <p className="px-2.5 py-1.5 text-muted">Nothing found. Type a value.</p>}
            {showList && (
              <ul id={listId} role="listbox">
                {options.map((o, i) => (
                  <li
                    key={o.value}
                    id={`${id}-option-${i}`}
                    role="option"
                    aria-selected={i === active}
                    // Keeps focus in the input, so blur doesn't close the list before the click lands.
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => pick(o)}
                    className={`flex cursor-pointer items-baseline justify-between gap-3 px-2.5 py-1.5 ${i === active ? "bg-line" : "hover:bg-line"}`}
                  >
                    <span className="min-w-0 truncate text-fg">{o.label ?? o.value}</span>
                    {o.label && <code className="shrink-0 truncate font-mono text-[12px] text-muted">{o.value}</code>}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>
      {state.status === "error" && (
        <p id={errorId} className="flex items-baseline gap-2 text-[12px] text-danger">
          <span className="min-w-0">Couldn't load: {state.error}</span>
          <button type="button" onClick={refresh} className="shrink-0 text-accent-fg hover:underline">
            Retry
          </button>
        </p>
      )}
    </div>
  );
}
```

- [ ] **Step 6: Use it in `Field.tsx`.**
  - Import `ResolverInput` from `./ResolverInput`.
  - Change `Props` to `{ param: ParamSchema; value: FormValue | undefined; error?: string; commandId?: string; onChange: (v: FormValue) => void }`.
  - Destructure `commandId`.
  - Insert this branch after the `json` branch, before the final `else`:

```tsx
  } else if (param.resolver && param.type === "string" && !param.secret && commandId) {
    control = (
      <ResolverInput
        id={id}
        value={text}
        describedBy={describedBy}
        invalid={!!error}
        required={param.required}
        className={`${inputClass} ${border}`}
        resolverId={param.resolver}
        commandId={commandId}
        onChange={onChange}
      />
    );
```

- [ ] **Step 7: Mark the autofocus and pass `commandId` in `CommandForm.tsx`.**
  - Import `AUTOFOCUS_FLAG` from `./ResolverInput`.
  - In the autofocus effect, replace the `querySelector(...)?.focus()` line with:

```ts
      const el = fieldsRef.current?.querySelector<HTMLElement>("input, select, textarea, [role=switch]");
      if (el) {
        // This focus comes from picking the command, which must never run a resolver.
        el.dataset[AUTOFOCUS_FLAG] = "1";
        el.focus();
      }
```

In `field(p)`, add `commandId={command.id}` to the `<Field>` props.

- [ ] **Step 8: AA pairs for the popup.** In `src/styles/tokens.test.ts`, add these to `pairs`:

```ts
  ["text", "border"], ["text-muted", "border"], ["danger", "bg"], ["accent-text", "bg"],
```

They cover a highlighted option (`bg-line` is `--border`), the inline error and Retry. All pass with the current tokens: 12.0, 5.5, 9.3 and 9.6.

- [ ] **Step 9: Run the tests to verify they pass.** Run: `pnpm test`. Expected: all pass, including the existing `CommandForm` tests (the keyvault fixture has no resolver, so its fields stay plain inputs).

- [ ] **Step 10: Lint and typecheck.** Run: `pnpm lint && pnpm typecheck`. Expected: clean.

- [ ] **Step 11: Look at it.** Run `pnpm tauri dev` with az installed and signed in.
  - Open `az group delete`. The cursor lands in Resource group and nothing loads.
  - Click the field. A skeleton row appears, then your groups, and the arrow keys and Enter work.
  - Tab moves to "Refresh list", and Enter on it reloads.
  - Confirm the visible focus ring on the input, the refresh button and Retry.

- [ ] **Step 12: Commit.**

```bash
git add src/lib/schema.ts src/lib/ipc.ts src/features/form src/styles/tokens.test.ts
git commit -m "feat(form): live dropdown combobox for resolver-backed fields"
```

---

### Task 7: Fake CLI fixture, e2e and README

**Model tier:** sonnet.

**Files:**
- Modify: `src-tauri/src/bin/fake_cli.rs`
- Create: `e2e/dropdowns.spec.ts`
- Modify: `README.md` (a "Live dropdowns" section after "Contexts and guardrails")

**Interfaces:**
- Consumes:
  - `tests/fixtures/resolvers/az-group-list.json` (Task 2) and `resolvers/az.yaml`'s `resource-group` (Task 3).
  - The bundled resolver dir (`../resolvers` in debug builds, Task 4).
  - The `resolve` IPC (Task 5) and the combobox roles and names (Task 6).
- Produces:
  - `fake-cli` prints the fixture for exactly `group list -o json`, and `[]` for any other JSON `list` call.
  - An e2e spec covering acceptance item 1 under the fake runner.

- [ ] **Step 1: Teach the fake CLI.** Replace `src-tauri/src/bin/fake_cli.rs` with:

```rust
//! Stand-in for az/pac when BRIDGE_FAKE_RUNNER=1. Echoes its arguments.
//! An argument "slow" makes it take 4 s; "fail" makes it exit 1. Used for e2e state screenshots.
//! Resolvers: `group list -o json` prints the resource-group fixture, and any other JSON `list`
//! call prints `[]`, so dropdowns are testable end to end without a real az.
const GROUP_LIST: &str = include_str!("../../../tests/fixtures/resolvers/az-group-list.json");

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args == ["group", "list", "-o", "json"] {
        print!("{GROUP_LIST}");
        return;
    }
    let json = args.windows(2).any(|w| w[0] == "-o" && w[1] == "json");
    if json && args.iter().any(|a| a.starts_with("list")) {
        println!("[]");
        return;
    }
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

- [ ] **Step 2: Build it.** Run: `cargo build --manifest-path src-tauri/Cargo.toml --bin fake-cli`, then `.\src-tauri\target\debug\fake-cli.exe group list -o json`. Expected: the fixture JSON. With `keyvault list -o json` it prints `[]`. With `group delete --name x` it prints `fake-run group delete --name x`.

- [ ] **Step 3: Write the e2e spec** `e2e/dropdowns.spec.ts`:

```ts
import { expect, test } from "@playwright/test";
import { launchApp } from "./app";

const app = launchApp();

test("a resolver-backed field lists resource groups, filters, picks, and still takes any value", async () => {
  const page = app();
  await page.keyboard.press("Control+K");
  await page.getByRole("textbox", { name: "Search commands" }).fill("az group delete");
  await expect(page.getByRole("option", { selected: true })).toContainText("az group delete");
  await page.keyboard.press("Enter");

  const rg = page.getByRole("combobox", { name: "Resource group" });
  // Picking the command focuses the field but loads nothing.
  await expect(rg).toBeFocused();
  await expect(page.getByRole("listbox")).toHaveCount(0);

  // Opening the field runs `az group list -o json`; the fake CLI answers with fixture JSON.
  await page.keyboard.press("ArrowDown");
  const list = page.getByRole("listbox");
  await expect(list.getByRole("option")).toHaveCount(3);
  await expect(list).toContainText("rg-northwind-prod");
  await expect(list).toContainText("rg-contoso-shared");

  // Typing filters; Down then Enter picks; the preview shows exactly what will run.
  await page.keyboard.type("dev");
  await expect(list.getByRole("option")).toHaveCount(1);
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(rg).toHaveValue("rg-northwind-dev");
  await expect(page.getByRole("listbox")).toHaveCount(0);
  await expect(page.getByLabel("Command preview")).toHaveText("az group delete --resource-group rg-northwind-dev");

  // Free typing always works, even for a value the list doesn't have.
  await rg.fill("rg-not-in-the-list");
  await expect(page.getByLabel("Command preview")).toHaveText("az group delete --resource-group rg-not-in-the-list");

  // Refresh reloads the same list.
  await page.getByRole("button", { name: "Refresh list" }).click();
  await rg.fill("");
  await expect(page.getByRole("listbox").getByRole("option")).toHaveCount(3);
});
```

- [ ] **Step 4: README.** Add after the "Contexts and guardrails" section:

```markdown
## Live dropdowns

Some fields (resource group, location, subscription, key vault, Power Platform environment) offer a
list of real values from the active context.
- **When it loads:** only when you open the field or press its refresh button. Picking a command
  never runs anything.
- **What runs:** the list comes from a read-only command such as `az group list -o json`. Results are
  kept in memory for 5 minutes per context, and switching context clears them.
- **Free typing:** you can always type any value, including offline or when the list can't load.
- **Defining lists:** they live in `resolvers/*.yaml`. A resolver must be a low-risk (listing)
  command, or Bridge refuses it at load.
- **Privacy:** resolver output is never logged or written to history.
```

- [ ] **Step 5: Run the whole suite.** Run:
  - `pnpm lint && pnpm typecheck && pnpm test`
  - `cargo test --manifest-path src-tauri/Cargo.toml`
  - `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings`
  - `pnpm e2e`

  Expected: all green. The existing smoke, screens and guardrails specs still pass:
  - `--vault-name` now has a resolver, which `fake-cli` answers with `[]`.
  - `getByLabel("Vault name")` still matches only the input.
  - `getByLabel("Resource group").first()` still finds the input first.

- [ ] **Step 6: Commit.**

```bash
git add src-tauri/src/bin/fake_cli.rs e2e/dropdowns.spec.ts README.md
git commit -m "test(e2e): resolver-backed dropdown under the fake runner; document live dropdowns"
```

---

## Spec coverage check

| Spec requirement (Part A, Testing, Acceptance) | Task |
|---|---|
| `resolvers/*.yaml`, one file per CLI, bundled like overlays (dev from repo, release from resources) | 3 (files), 4 (`resource()`, `tauri.conf.json`) |
| `scope`: most specific match wins; an unscoped resolver matches any command of its CLI | 3 (`specificity`, `best`) |
| `parse: json` with dot paths for `value`/`label` | 2 |
| `parse: table` by header offsets, using character indices (non-ASCII test) | 2 (`table_offsets_are_characters_not_bytes`) |
| `parse: lines`: one value per non-empty trimmed line, no label | 2 |
| Non-low-risk argv rejected at load (`effective_risk`), logged by id | 3 (`check`), 4 (`eprintln!("Resolver skipped: …")`) |
| Unknown cli, missing value or malformed file skipped with a reason | 3 |
| `ParamSchema.resolver` filled at catalog load; overlays may set it | 3 (`assign`), 4 (`install`, `ParamOverlay.resolver`) |
| Runs only on focus or refresh, never on command selection | 6 (autofocus flag, `ensure`), tests in 6 and 7 |
| `resolve(resolverId, commandId)` IPC, active-context env, `run_capture` not the PTY, 20 s timeout | 5 (Ruling 1 adds `fresh`) |
| In-memory cache per (context, resolver), 5 minutes, cleared on switch | 5 (`ResolverCache`, `after_switch`) |
| Returns `{options: {value, label?}[], error?}`; errors redacted; raw output never returned | 5 |
| Resolver output never written to history or logs | 5 (Step 10 check), Global Constraints |
| Combobox: free typing, filtering, label with value | 6 |
| States: loading skeleton, inline "Couldn't load: …" with retry, "Nothing found. Type a value." | 6 |
| Keyboard: Up/Down, Enter, Esc | 6 |
| Gate fix: path interrupted by a flag refused with "Put the command path before any flags." | 1 |
| Gate fix: path end is the longest catalog id; the unknown-command rule | 1 |
| Rust tests: resolver loading and risk rejection, JSON and table parsing (non-ASCII), gate path fix | 3, 2, 1 |
| Vitest: combobox states | 6 |
| E2E: resolver-backed dropdown, the fake CLI returning fixture JSON for `group list` | 7 |
| Acceptance 1: focusing `--resource-group` lists the context's groups; typing any value works offline | 5, 6, 7 |
| Acceptance 8: all suites pass on merge | 7, Step 5 |
| Principles: flag name next to label, WCAG AA, keyboard, argv arrays, no unwrap, IPC via `ipc.ts`, no AI attribution | Global Constraints, 6 (Step 8 AA pairs) |
