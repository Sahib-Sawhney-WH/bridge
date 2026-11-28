# Part C2: Runbook Steps That Pass Results Forward Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A runbook step can keep a value (or a column) from its JSON result for later steps, and a step can run once for each item of a list, in the app and in all four exports, without a kept secret ever reaching a file, history or an export.

**Architecture:**
- The file format gains `Variable.list`, `Step.keep` (variable → field path) and `Step.forEach`. Rust stays the only judge of a file: a new `runbooks/flow.rs` holds every C2 load-time rule, called from `validate`.
- In the app, a step's JSON result is read with the Part B parser. `results/capture.ts` keeps the last run's parsed rows in memory (`parsedFor(runId)`), and a new pure `runbooks/keep.ts` applies the extraction rule. `run.ts` fills kept values on exit, runs loops item by item through the per-argv gate, and asks the loop's single confirmation through a new `loop` confirm kind and `LoopConfirmDialog`.
- Exports: a child module `runbooks/export/flow.rs` renders kept values (`jq` in bash and CI, `ConvertFrom-Json` in PowerShell) and loops. A runbook that uses `keep` exports to CI as one step holding the bash body. Everything else exports byte for byte as today.
- The overlay gains `resultFields`, carried on `CommandSchema.resultFields`, for "Keep from the result…".

**Tech Stack:** Rust (serde, indexmap, serde_yaml, serde_json), `yaml@2.9.1` Document API, React 18 + TS strict, Zustand, TanStack Query, Radix Dialog, Vitest + Testing Library, Playwright over WebView2 CDP, jq ≥ 1.6 in exported scripts.

**Spec:** `docs/superpowers/specs/2026-10-19-runbook-step-outputs-design.md` (binding, including "Calls Claude made" and the PROD rule: type the item count). Context: `docs/superpowers/plans/2026-10-19-part-c-runbooks.md` and `docs/superpowers/rulings/2026-10-19-parts-c-d.md`.

## Global Constraints

- **Never auto-execute.** Keeping a value, opening a runbook or finishing a step never starts another run. A loop starts only from its step's Run button, the loop confirm's Run button, or Run all.
- **Never touch credentials.** Kept values live only in `useRunbook.values` (memory) and are cleared on close, like typed values. A kept secret never reaches the YAML, history, a log or an export, and exported scripts never echo it.
- **Never hide the command.** Kept values show in every later preview as they arrive. A loop step shows its template preview and every item's masked preview.
- **Argv arrays end to end.** Kept values and items are substituted per element by the existing `substitute`, so the existing rules hold: no placeholder in the path or a flag name, a value starting with `-` is refused. Shell quoting stays only in `src-tauri/src/runbooks/export.rs` and its child `export/flow.rs`.
- **Files without the new keys behave and export exactly as before.** The goldens `tests/fixtures/runbooks/export/tricky.*` and `tests/fixtures/runbooks/e2e-two-steps.sh` must pass unchanged. Never run `BRIDGE_BLESS=1` in a way that rewrites them; bless only the new `setup.*` goldens.
- **Mirrors stay identical:** `RESERVED` (`runbooks/mod.rs` ↔ `placeholders.ts`, test already compares them), `SECRET_FIELD_WORDS` (`redact.rs` ↔ `keep.ts`, new compare test), the field-path rule (`flow.rs` ↔ `keep.ts`), `requests_json` ↔ `requestsJson` (`lib/argv.ts`).
- **Rust:** no `unwrap()`/`expect()` outside tests; `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings` clean.
- **IPC/TS:** every Rust type the UI sees is mirrored in `src/lib/schema.ts`. Changing `CommandSchema` updates the TS type, the Rust struct and `tests/fixtures/catalog/` in the same task. No `any` without a comment.
- **UI:** plain English, second person; the placeholder (`${env}`) sits next to every friendly label; Phosphor icons `weight="regular"`, `aria-hidden` when decorative; colours from tokens; new live regions `aria-live="polite"`, never `role="status"`; full keyboard path.
- **Shell round-trip tests** need `bash`, `jq` and/or `pwsh`/`powershell.exe`. Each skips itself with `println!("skipped: …")` when one is missing. (On Windows: `winget install jqlang.jq`.)
- **Commits:** plain messages, no `Co-Authored-By` or other AI attribution. Stage explicit paths, never `git add src`.
- **Commands:** `pnpm test`, `pnpm lint`, `pnpm typecheck`, `cargo test --manifest-path src-tauri/Cargo.toml`, clippy as above, `pnpm e2e`. In PowerShell run `$env:Path = "$env:USERPROFILE\.cargo\bin;$env:Path"` first.

## Review Focus

1. **A command inside an exported bash loop that reads stdin** (az and pac can) would swallow the remaining items and silently skip them. The loop reads items on fd 3, never stdin. Owner: Task 4, test `a_loop_survives_a_command_that_reads_stdin`.
2. **A CLI that prints a line before its JSON** (a pac banner, an az warning on stdout). The app tolerates it through `extractJson`; the scripts must too, or every kept value fails in the field. Scripts start parsing at the first line that begins with `[` or `{`. Owner: Task 4, test `json_after_a_banner_is_still_read`.
3. **The context switches (for example to a PROD context) in the middle of a confirmed loop.** The loop's confirmation covered the context it was given in. The loop stops before the next item with "Stopped before item 2: the context changed." Owner: Task 9, test `a context switch stops a confirmed loop before the next item`.
4. **A masked kept-secret column leaking through the Table's other paths:** Filter rows, Copy cell, Copy as CSV, and a nested column (`properties` vs `properties.password`). Masking happens once on the rows, so every path sees the mask. Owner: Task 10, test `masked columns show the mask and never reach filter, copy or CSV`.
5. **A pasted list with CRLF line ends, blank lines and stray spaces**, or a CI list like `a, ,b`. Items are trimmed and empties dropped everywhere, so the count shown is the count run. Owners: Task 6 test `list items are trimmed and blank lines dropped`, Task 5 test `ci_list_inputs_are_comma_separated`.

## Decisions the spec left open

1. **Keys.** `Variable.list: bool` (written only when true; `list: false` is accepted). `Step.keep: IndexMap<String, String>` (omitted when empty), `Step.forEach: Option<String>`. `keep` is written in block style, as in the spec's example.
2. **Field paths** match `^[A-Za-z0-9_@-]+(\.[A-Za-z0-9_@-]+)*$`, at most 100 characters, case-sensitive. No `$ ( { [` can appear, so a field path can never trip a CI refusal or need quoting beyond the JSON-array argument.
3. **Extraction rule** (the same in TS, jq and PowerShell). Rows = the JSON array, or the single object as one row. Walk each row by own keys, exactly. A value counts when it is not missing, `null` or `""`.
   - One value: more than one row → "Expected one F, found N."; no counting value → "Expected one F, found none."; an object or array → "F is not a single value."; otherwise the value as text (booleans `true`/`false`, numbers as written).
   - List: any object or array → "F is not a single value."; no counting values → "Found no F values."; otherwise every counting value in row order.
   - No JSON at all (in-app only): "This step's result wasn't JSON, so Bridge couldn't keep F."
   - The run-all message lowercases the first letter: "Run all stopped after step 2: expected one EnvironmentId, found 3." Scripts print "Step 2: expected one EnvironmentId, found 3."
4. **Load-time rules beyond the spec** (all refusals, exact text in Task 1): a list can't have a default; a kept variable can't have a default; a kept variable can only be used by later steps; a keeping step must request JSON output; a keeping step always stops on failure (later steps need its value); a secret-looking kept field must go into a secret variable (the spec's "automatically becomes" is done by the UI when it writes the file; a hand-edited file that skips it is refused rather than guessed at).
5. **Lists in the app** are stored in `values` as text, one item per line. Items are trimmed and blank lines dropped (in-app, bash and PowerShell alike). A kept list is written back the same way.
6. **Keeping is all-or-nothing per step.** If any keep of a step fails, none of its values is set and the step shows "Needs attention" with the first failure's message.
7. **Loop gate.** All items share one risk, because placeholders can't enter the command path. The loop gate is asked once with the first item's argv. Low or medium: no confirmation. High: a `loop` confirm dialog that lists every item's masked preview; in PROD it also asks for the item count. Each item then goes through `gateAndRun` with `covered: true`: a `repeat` gate runs at once, and a `typeName` gate passes its own `expected` name as the backend confirmation. The loop records the context id when it starts and stops before any item if it changed.
8. **History tag** gains `item` (1-based): "<runbook> · step N · item k".
9. **Table hand-off.** A runbook step's run carries a `RunSource { slug, step, secretFields, keepable }` into the capture. The table masks columns from the source's secret fields, plus any kept-secret field the open runbook now has for that step. "Use this in later steps" is a toolbar button acting on the active cell's column, shown only when the source step is keepable (not a loop) and its runbook is open.
10. **Keeping into an existing variable** is allowed when it has no default, isn't kept already, and its `list` flag matches. This lets a typed variable become a kept one.
11. **Run all finish text** adds loop failures: "Run all finished. All 3 steps ran. Step 3: 1 of 3 items failed."
12. **Exports.** Kept variables are never params, inputs or env reads. Non-secret captured output is printed after the step (as the CLI would have); output of a step that keeps a secret is never printed. A runbook with a loop ends with `exit "$rb_status"` / `exit $rb_status`, non-zero when any loop had failures. Generated command substitutions are written `$( … )` with a space, so Azure DevOps never sees a `$(name)` macro. Script-internal names `rb_out rb_item rb_failed rb_total rb_status` join `RESERVED`.
13. **Known limit (README):** PowerShell 7's `ConvertFrom-Json` turns date-like strings into dates, so a kept date may print differently in the `.ps1` export than in the app.

## File map

| File | Change |
|---|---|
| `src-tauri/src/runbooks/mod.rs` | `Variable.list`, `Step.keep`, `Step.for_each`; RESERVED +5; `validate` calls `flow::check_flow`; list checks in `check_variables` |
| `src-tauri/src/runbooks/flow.rs` | **new.** C2 load-time rules, `valid_field`, `requests_json`, `keeper` |
| `src-tauri/src/redact.rs` | `SECRET_FIELD_WORDS`, `is_secret_field` |
| `src-tauri/src/catalog/{schema,overlay}.rs` | `ResultField`, `CommandSchema.result_fields`, overlay `resultFields` |
| `catalog/overlays/{pac,az}.yaml` | `pac admin create`, `az ad group member list` result fields |
| `src-tauri/src/ipc.rs` | `RunbookTag.item`, `with_runbook` writes it |
| `src-tauri/src/bin/fake_cli.rs` | `--json`, three output fixtures, `@fail.example` fails |
| `tests/fixtures/runbooks/outputs/*.json` | **new.** `pac-admin-create.json`, `az-ad-group-member-list.json`, `az-ad-sp-create-for-rbac.json` |
| `tests/fixtures/runbooks/{setup,team}.yaml` | **new.** acceptance runbook; spec example (typed list) |
| `tests/fixtures/runbooks/export/setup.*` | **new.** goldens, four targets |
| `tests/fixtures/catalog/pac-admin-create.json` | **new.** CommandSchema fixture with `resultFields` |
| `src-tauri/src/runbooks/export.rs` | calls into `export/flow.rs`; `bash_word_in`/`ps_word_in`; CI one-step layout; golden test takes a fixture name |
| `src-tauri/src/runbooks/export/flow.rs` | **new.** helper script text, keep and loop rendering, tests |
| `src-tauri/src/runbooks/export/harness.rs` | **new**, `#[cfg(test)]`. Shell runners moved from export.rs tests plus the reply stub |
| `src/lib/schema.ts` | mirrors: `RunbookVariable.list`, `RunbookStep.keep/forEach`, `RunbookTag.item`, `ResultField`, `CommandSchema.resultFields` |
| `src/lib/store.ts` | `Confirm` gains `loop`; `typeName` carries `source`; `afterExit(code, runId)` |
| `src/features/runbooks/keep.ts` | **new.** extraction, list items, secret-field and name rules, masks |
| `src/features/results/{capture,table,ResultsTable,OutputTabs}.ts(x)` | `parsedFor`, `RunSource`, masks, "Use this in later steps" |
| `src/features/terminal/runInTerminal.ts` | `afterExit(code, runId)`, `source`, `confirmation`, capture for runbook runs |
| `src/features/guardrails/{gateAndRun.ts,LoopConfirmDialog.tsx}` | `covered`, `source`; new loop confirm dialog (mounted in `App.tsx`) |
| `src/features/runbooks/{store,run,yamlEdit,placeholders}.ts` | keep state, loops, edits, RESERVED |
| `src/features/runbooks/{RunbookView,VariablePanel,MakeVariableDialog,RunAllDialog,KeepDialog}.tsx` | UI; `KeepDialog` **new** |
| `src/features/palette/Palette.tsx` | "· item k" |
| `e2e/step-outputs.spec.ts` | **new.** acceptance 1–3 |
| `README.md` | Runbooks section and known limits |

## Dependency graph

```
T1 model+rules ──┬─> T4 bash/PS export ──> T5 CI export
T3 fixtures+fake ┘                │
T1 ──> T6 TS keep rules ──> T7 yamlEdit ──┐
T2 resultFields+item tag ─────────────────┤
T6 ──> T8 keep in runner/run all ──> T9 loops+gate ──> T11 runbook view UI
T7, T8, T2 ──> T10 table+KeepDialog ───────────────────┘
T3, T5, T9, T10, T11 ──> T12 e2e + README
```
T1, T2 and T3 can run in parallel. T4/T5 (Rust) and T6–T11 (TS) are independent tracks after T1.

---

### Task 1: File format and load-time rules (Rust) — model tier: sonnet

**Files:**
- Modify: `src-tauri/src/runbooks/mod.rs`, `src-tauri/src/redact.rs`, `src/lib/schema.ts`, `src/features/runbooks/placeholders.ts`
- Create: `src-tauri/src/runbooks/flow.rs`, `tests/fixtures/runbooks/setup.yaml`, `tests/fixtures/runbooks/team.yaml`

**Interfaces:**
- Produces (Rust):
  - `Variable { …, #[serde(default, skip_serializing_if = "std::ops::Not::not")] pub list: bool }`
  - `Step { …, #[serde(default, skip_serializing_if = "IndexMap::is_empty")] pub keep: IndexMap<String, String>, #[serde(default, skip_serializing_if = "Option::is_none")] pub for_each: Option<String> }` (camelCase: `forEach`)
  - `flow::check_flow(rb: &RunbookFile) -> Result<(), String>`, `flow::valid_field(path: &str) -> bool`, `flow::requests_json(argv: &[String]) -> bool` (pac with a literal `--json`, or `-o`/`--output` followed by `json`), `flow::keeper(rb: &RunbookFile, var: &str) -> Option<usize>` (0-based step that keeps `var`)
  - `redact::SECRET_FIELD_WORDS: &[&str] = &["secret", "password", "passwd", "token", "credential", "connectionstring"]`, `redact::is_secret_field(field: &str) -> bool`: the last dot segment, lowercased with `_` and `-` removed, contains a word, or ends with `key` or `keys`.
  - `RESERVED` gains `"rb_out", "rb_item", "rb_failed", "rb_total", "rb_status"` (appended at the end of the list; TS mirror identical).
- Produces (TS mirrors in `schema.ts`): `RunbookVariable.list?: boolean`, `RunbookStep.keep?: Record<string, string>`, `RunbookStep.forEach?: string`.

Fixtures (fictional data):
- `setup.yaml` "Set up a team environment": variables `name {label: Environment name}`, `group {label: Group}`, `env {label: Environment}`, `members {label: Team members, list: true}`. Steps: (1) `pac admin create --name ${name} --type Sandbox --json`, `keep: {env: EnvironmentId}`; (2) `az ad group member list --group ${group} -o json`, `keep: {members: userPrincipalName}`; (3) `pac admin assign-user --environment ${env} --user ${members} --role "Basic User"`, `forEach: members`, `stopOnFailure: false`.
- `team.yaml`: the spec's YAML example verbatim plus `name: Add a team` and a `name: { label: Environment name }` variable (typed list `members`, `env` with `list: false`).

- [ ] **Step 1: Write the failing tests** (in `flow.rs` and `redact.rs`)

```rust
#[test] fn the_setup_fixture_parses_with_keep_and_for_each() {
    // steps[0].keep == {"env": "EnvironmentId"}; steps[2].for_each == Some("members"); variables["members"].list
    // JSON: steps[0]["keep"]["env"] == "EnvironmentId"; steps[0].get("forEach") is None; variables["env"].get("list") is None
}
#[test] fn the_spec_example_parses() { /* team.yaml: env.list false, members.list true */ }
#[test] fn files_without_the_new_keys_serialize_as_before() {
    // rotate.yaml and tricky.yaml: no "keep", "forEach" or "list" key anywhere in serde_json::to_value
}
#[test] fn flow_rules_refuse_with_plain_messages() {
    // table of (yaml, exact error):
    // "Variable m: a list can't be secret."
    // "Variable m: a list can't have a default."
    // "Step 1: it keeps ${x}, which isn't a declared variable."
    // "Step 2: ${v} is already kept by step 1."
    // "Step 1: this step uses ${v}, so it can't keep it."
    // "Step 1: ${v} is kept by step 2, so only later steps can use it."
    // "Step 1: ${v} has a default, so it can't be kept."
    // "Step 1: a..b isn't a field name Bridge can read. Use letters, digits, _, @ and -, with dots between nested names."
    // "Step 1: to keep a value, the step must ask for JSON output (-o json, or --json for pac)."
    // "Step 1: clientSecret looks secret, so ${v} must be a secret variable."
    // "Step 1: a step that keeps values always stops if it fails. Remove stopOnFailure: false."
    // "Step 1: forEach must name a list variable."
    // "Step 1: the step must use ${m} to run once for each item."
    // "Step 1: a step that runs once for each item can't keep values."
    // "Step 1: ${m} is a list, so only a step that runs once for each item in it can use it."
}
#[test] fn a_kept_secret_still_must_be_a_secret_flags_value() {
    // keep {pw: password} into {secret: true} used as `--password ${pw}`: ok; used as `--name ${pw}`: the existing secret-placement error
}
#[test] fn field_paths() { /* valid: "EnvironmentId", "properties.id", "@odata-type"; invalid: "", "a..b", ".a", "a b", "a$b", 101 chars */ }
#[test] fn requests_json_reads_the_template() {
    // ["pac","admin","create","--json"] true; ["az","group","list","-o","json"] and "--output","json" true;
    // ["az","group","list","-o","table"] false; ["az","group","list","--json"] false
}
#[test] fn rb_names_are_reserved() { /* "Variable rb_item: this name is reserved. Pick another." */ }
// redact.rs
#[test] fn secret_looking_fields() {
    // true: "password", "clientSecret", "properties.primaryKey", "accessToken", "connection_string", "sasKeys", "tokenExpiry"
    // false: "EnvironmentId", "keyVaultId", "userPrincipalName", "monkeyName", "displayName"
}
```

- [ ] **Step 2: Run them to verify they fail.** `cargo test --manifest-path src-tauri/Cargo.toml runbooks::flow redact` → compile errors (fields and module missing).
- [ ] **Step 3: Implement.** List rules go in `check_variables`; everything else in `check_flow`, which `validate` calls after the step loop. Step order is checked first-error-wins in file order, as today. Add the five names to `RESERVED` in both files (the existing TS test `RESERVED is the same list as Rust's…` must pass).
- [ ] **Step 4: Run the tests.** `cargo test --manifest-path src-tauri/Cargo.toml` and `pnpm test src/features/runbooks/placeholders.test.ts` → PASS; all existing runbook tests unchanged.
- [ ] **Step 5: Commit.** `git commit -m "feat(runbooks): keep, forEach and list variables in the file format, with load-time rules"`

---

### Task 2: Result fields in the catalog and the item history tag — model tier: sonnet

**Files:**
- Modify: `src-tauri/src/catalog/schema.rs`, `src-tauri/src/catalog/overlay.rs`, `catalog/overlays/pac.yaml`, `catalog/overlays/az.yaml`, `src-tauri/src/ipc.rs`, `src/lib/schema.ts`, `src/features/palette/Palette.tsx` (+ `Palette.test.tsx`)
- Create: `tests/fixtures/catalog/pac-admin-create.json`

**Interfaces:**
- Produces:
  - Rust `ResultField { pub name: String, pub label: String }` (Serialize/Deserialize/Clone/Debug/PartialEq); `CommandSchema.result_fields: Vec<ResultField>` with `#[serde(default, skip_serializing_if = "Vec::is_empty")]` (JSON `resultFields`); `CommandOverlay.result_fields: Option<Vec<ResultField>>` with `#[serde(rename = "resultFields")]`, which `apply` copies over.
  - TS `ResultField = { name: string; label: string }`, `CommandSchema.resultFields?: ResultField[]`.
  - Rust `RunbookTag.item: Option<u32>` (`#[serde(default, skip_serializing_if = "Option::is_none")]`); `with_runbook` writes `{"name", "step", "item"}` only when `item` is set. TS `RunbookTag = { name: string; step: number; item?: number }`.
- Overlay values: `pac admin create` → `[{EnvironmentId, Environment ID}, {EnvironmentUrl, Environment URL}]`; `az ad group member list` → `[{userPrincipalName, User principal name}]`. These key names come from the spec. Before merging, confirm them against the `pac admin create --json` documentation (Microsoft Learn MCP). If they differ, change only the overlay and note it in the rulings file.

- [ ] **Step 1: Write the failing tests**

```rust
// schema.rs
#[test] fn a_schema_with_result_fields_round_trips() { /* pac-admin-create.json: resultFields[0].name == "EnvironmentId"; to_value == original */ }
// existing fixture_round_trips still passes: keyvault-secret-set.json has no resultFields key
// overlay.rs
#[test] fn an_overlay_can_list_result_fields() { /* yaml with resultFields → cmd.result_fields == [EnvironmentId…] */ }
#[test] fn repo_overlays_name_the_curated_fields() { /* load_dir(catalog/overlays): pac.yaml "pac admin create" has 2, az.yaml "az ad group member list" has 1 */ }
// ipc.rs
#[test] fn the_history_tag_carries_the_item() {
    // with_runbook(json!({}), Some(&RunbookTag{name:"Ops".into(), step:3, item:Some(2)})) == {"runbook":{"name":"Ops","step":3,"item":2}}
    // item None → no "item" key
}
```
```ts
// Palette.test.tsx
test("a loop item's history row names the item", async () => { /* context.runbook {name:"Ops", step:3, item:2} → "Ops · step 3 · item 2" */ });
```

- [ ] **Step 2: Run them to verify they fail.**
- [ ] **Step 3: Implement.** `HistoryContext` appends ` · item ${rb.item}` when `typeof rb.item === "number"`.
- [ ] **Step 4: Run** `cargo test --manifest-path src-tauri/Cargo.toml catalog ipc` and `pnpm test src/features/palette` → PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(catalog): curated result fields; history tags a loop item"`

---

### Task 3: Output fixtures and the fake CLI — model tier: haiku

**Files:**
- Create: `tests/fixtures/runbooks/outputs/pac-admin-create.json`, `az-ad-group-member-list.json`, `az-ad-sp-create-for-rbac.json`
- Modify: `src-tauri/src/bin/fake_cli.rs`

**Interfaces:**
- Produces, used by Task 4 (stub replies), Task 6 (TS tests) and Task 12 (e2e). All data is fictional:
  - `pac-admin-create.json`: one object `{"EnvironmentId": "6a2f1c0e-0000-4000-8000-00000000c2e1", "EnvironmentUrl": "https://c2-sandbox.crm.dynamics.example/", "DisplayName": "C2 Sandbox", "Type": "Sandbox"}`
  - `az-ad-group-member-list.json`: four rows in this order with `displayName`, `id`, `userPrincipalName`: `avery@fabrikam.example`, `casey@fail.example`, `rowan@fabrikam.example`, and a service principal row whose `userPrincipalName` is `null`
  - `az-ad-sp-create-for-rbac.json`: `{"appId": "11111111-2222-4333-8444-555555555555", "displayName": "bridge-e2e", "password": "Fake-Pw-c2e2e-NotReal", "tenant": "99999999-0000-4000-8000-000000000000"}`
- Fake CLI rules (`json_fixture`): JSON is wanted for `-o json`, `--output json`, **or `--json`**. Paths `["admin","create"]` → pac fixture, `["ad","group","member","list"]` → members, `["ad","sp","create-for-rbac"]` → sp. These are matched before the existing `…list → []` rule. In `main`, an argument ending in `@fail.example` exits 1 with "simulated failure", like the `fail` argument.

- [ ] **Step 1: Write the failing tests** (in `fake_cli.rs`)

```rust
#[test] fn pac_json_and_the_c2_paths_print_their_fixtures() {
    // ["admin","create","--name","x","--json"] → pac fixture; ["ad","group","member","list","--group","g","-o","json"] → members;
    // ["ad","sp","create-for-rbac","--name","n","-o","json"] → sp; each parses as JSON
}
#[test] fn a_fail_example_user_fails() { /* fn fails(args) -> bool: true for ["admin","assign-user","--user","casey@fail.example"], false for avery@fabrikam.example */ }
```
- [ ] **Step 2: Run to verify they fail.** `cargo test --manifest-path src-tauri/Cargo.toml --features dev-bins --bin fake-cli`
- [ ] **Step 3: Implement** `fn fails(args: &[String]) -> bool` and the new matches; `main` uses `fails`.
- [ ] **Step 4: Run the same command** → PASS; existing fake-cli tests still pass.
- [ ] **Step 5: Commit.** `git commit -m "test: fictional step-output fixtures; fake CLI answers --json and fails @fail.example users"`

---

### Task 4: bash and PowerShell exports with kept values and loops — model tier: opus

**Files:**
- Create: `src-tauri/src/runbooks/export/flow.rs`, `src-tauri/src/runbooks/export/harness.rs` (`#[cfg(test)]`), goldens `tests/fixtures/runbooks/export/setup.ps1`, `setup.sh`
- Modify: `src-tauri/src/runbooks/export.rs` (declare `mod flow;` and `#[cfg(test)] mod harness;`; move `calls`, `temp_file`, `bash_exe`, `found` into `harness.rs` and import them in the existing tests unchanged)

**Interfaces:**
- Consumes: Task 1 (`Step.keep`, `Step.for_each`, `Variable.list`, `flow::keeper`, `redact::is_secret_field`), Task 3 fixtures.
- Produces (used by Task 5):
  - `fn bash_word_in(parts: &[Part], each: Option<&str>) -> String` and `fn ps_word_in(parts: &[Part], each: Option<&str>) -> String`. The `each` variable renders as `"${rb_item}"` / `$rb_item`. `bash_word`/`ps_word` call them with `None` (output unchanged).
  - `flow::BASH_HELPERS: &str` (the jq check plus `rb_one`, `rb_list`), `flow::PS_HELPERS: &str` (`Get-RbField`)
  - `flow::bash_step(rb, n: usize, step, p: &[Vec<Part>]) -> Vec<String>` and `flow::ps_step(rb, n, step, p) -> Vec<String>`, which render one step in all three shapes (plain, keep, loop). The plain shape keeps today's text.
  - `flow::uses_keep(rb) -> bool`, `flow::uses_loop(rb) -> bool`, `flow::typed(rb) -> impl Iterator<Item = (&String, &Variable)>` (variables no step keeps)
- Harness: `fn run_flow_bash(script: &str, env: &[(&str, Option<&str>)], replies: &[Reply]) -> Option<FlowRun>` and `fn run_flow_ps(script, args: &str, env, replies) -> Option<FlowRun>`. Each returns `None` (skip) when bash+jq or PowerShell is missing.
  - `Reply { path: &'static str /* e.g. "pac admin create" */, stdout: &'static str, reads_stdin: bool }`
  - `FlowRun { calls: Vec<Vec<String>>, stdout: String, stderr: String, code: i32 }`
  - The stub `az`/`pac` are shell functions. Each appends its argv (NUL-separated, `\x1e` record end) to the file named by `BRIDGE_STUB_LOG`, prints the first reply whose path prefixes its argv, and exits 1 with "simulated failure" on stderr when an argument ends in `@fail.example`. For PowerShell it sets `$global:LASTEXITCODE` and the command ends with `; exit $LASTEXITCODE`.

**Shapes** (non-obvious; the goldens pin the rest). Header additions only when the runbook uses `keep`: after `set -euo pipefail` comes `BASH_HELPERS`. `rb_status=0` comes only when it has a loop, and the script then ends with `exit "$rb_status"`.

```bash
command -v jq >/dev/null || { echo 'This script needs jq to read command results. Install it (for example: sudo apt-get install jq, or winget install jqlang.jq) and run it again.' >&2; exit 1; }
rb_one() {
  sed -n '/^[[:space:]]*[[{]/,$p' | jq -rs --arg at "$1" --argjson p "$2" '
    ($p | join(".")) as $f | (if length == 0 then [] else .[0] end) as $d
    | (if ($d | type) == "array" then $d else [$d] end) as $r
    | if ($r | length) > 1 then "\($at): expected one \($f), found \($r | length).\n" | halt_error(1) else . end
    | [$r[] | (try getpath($p) catch null) | select(. != null and . != "")] as $v
    | if ($v | length) == 0 then "\($at): expected one \($f), found none.\n" | halt_error(1)
      elif ($v[0] | type) == "object" or ($v[0] | type) == "array" then "\($at): \($f) is not a single value.\n" | halt_error(1)
      else $v[0] | tostring end'
}
# rb_list: same prologue without the row-count check; then
#   any object/array → "\($at): \($f) is not a single value.\n"; empty → "\($at): found no \($f) values.\n"; else $v[] | tostring

# Step 1 (keep):
rb_out=$( pac admin create --name "${RB_NAME}" --type Sandbox --json )
printf '%s\n' "$rb_out"                                    # omitted when the step keeps a secret
RB_ENV=$( printf '%s\n' "$rb_out" | rb_one 'Step 1' '["EnvironmentId"]' )

# Step 3 (loop). Items on fd 3, so a command that reads stdin can't eat them; `read` trims.
rb_failed=(); rb_total=0
while read -r rb_item <&3; do
  [ -n "$rb_item" ] || continue
  rb_total=$((rb_total + 1))
  pac admin assign-user --environment "${RB_ENV}" --user "${rb_item}" --role 'Basic User' || rb_failed+=("$rb_item")
done 3<<< "${RB_MEMBERS}"
if [ "${#rb_failed[@]}" -gt 0 ]; then
  echo "Step 3: ${#rb_failed[@]} of ${rb_total} items failed:" >&2
  printf '%s\n' "${rb_failed[@]}" >&2
  rb_status=1                                              # `exit 1` when the step stops on failure
fi
```
A typed list in bash is read from `RB_<NAME>`, one item per line. When it's empty the script stops with `Set RB_MEMBERS (Team members), one item per line.`. Kept variables get no `Set …` check and are never read from the environment. The "Variables." comment names the first **typed** variable.

```powershell
function Get-RbField([object[]]$Lines, [string]$At, [string[]]$Path, [switch]$List) {
    $f = $Path -join '.'
    $text = (@($Lines) | ForEach-Object { "$_" }) -join "`n"
    $m = [regex]::Match($text, '(?m)^[ \t]*[\[{]')
    $data = if ($m.Success) { $text.Substring($m.Index) | ConvertFrom-Json } else { $null }
    $rows = @(if ($null -ne $data) { $data })          # 5.1 returns an array, 7 enumerates: @() evens them out
    if (-not $List -and $rows.Count -gt 1) { [Console]::Error.WriteLine("${At}: expected one $f, found $($rows.Count)."); exit 1 }
    $values = @(foreach ($row in $rows) {
        $v = $row
        foreach ($seg in $Path) {                      # own keys, case-sensitive (-ceq), like the app
            $p = if ($v -is [System.Management.Automation.PSCustomObject]) { @($v.PSObject.Properties | Where-Object { $_.Name -ceq $seg })[0] }
            $v = if ($p) { $p.Value } else { $null }
        }
        if ($null -ne $v -and "$v" -ne '') { ,$v }
    })
    # any PSCustomObject or array → "${At}: $f is not a single value."; exit 1
    # text: [bool] → 'true'/'false'; else [string]::Format([Globalization.CultureInfo]::InvariantCulture, '{0}', $_)
    # -List: split each on "`n", Trim, drop '' → none left: "${At}: found no $f values."; return ,$items
    # one: none → "${At}: expected one $f, found none."; else return the first
}
# Step 1 (keep):
$rb_out = pac admin create --name $name --type Sandbox --json
if ($LASTEXITCODE -ne 0) { throw 'Step 1 failed: Create the environment' }
$rb_out | Out-Host                                     # omitted when the step keeps a secret
$env = Get-RbField -Lines $rb_out -At 'Step 1' -Path @('EnvironmentId')
# Step 3 (loop): foreach ($rb_item in @($members | ForEach-Object { "$_".Trim() } | Where-Object { $_ -ne '' })) {
#   $rb_total++; try { <command>; if ($LASTEXITCODE -ne 0) { $rb_failed += $rb_item } } catch { $rb_failed += $rb_item } }
#   then the same "Step 3: N of T items failed:" lines via [Console]::Error.WriteLine, and $rb_status = 1 or exit 1.
```
A typed list is `[Parameter(Mandatory)][string[]]$members`. Kept variables are neither params nor `$env:RB_` reads. `#Requires -Version 7.3` keeps today's rule.

- [ ] **Step 1: Write the failing tests** (in `export/flow.rs`)

```rust
const ENV_ID: &str = "6a2f1c0e-0000-4000-8000-00000000c2e1";
fn create() -> Reply; fn members() -> Reply;   // from tests/fixtures/runbooks/outputs via include_str!

#[test] fn setup_exports_match_the_goldens() { /* setup.ps1, setup.sh; BRIDGE_BLESS=1 writes only these */ }
#[test] fn old_runbooks_export_byte_for_byte_as_before() {
    // the existing exports_match_the_goldens passes without blessing; tricky bash/ps1 contain none of "jq", "rb_status", "Get-RbField"
}
#[test] fn bash_setup_runs_end_to_end_against_the_stub() {
    // env RB_NAME=c2-sandbox, RB_GROUP=team-c2; calls ==
    // [pac admin create --name c2-sandbox --type Sandbox --json], [az ad group member list --group team-c2 -o json],
    // [pac admin assign-user --environment ENV_ID --user avery@fabrikam.example --role Basic User], casey@fail.example, rowan@fabrikam.example
    // code == 1; stderr ends with "Step 3: 1 of 3 items failed:\ncasey@fail.example\n"
}
#[test] fn powershell_setup_runs_end_to_end_against_the_stub() { /* args "-name c2-sandbox -group team-c2": same calls, code 1, same stderr tail */ }
#[test] fn typed_lists_run_in_both_shells() {
    // team.yaml: bash RB_MEMBERS="a@fabrikam.example\r\n  b@fabrikam.example \n\n" → assign calls for a and b only;
    // PowerShell "-members 'a@fabrikam.example',' b@fabrikam.example '" → same two calls
}
#[test] fn a_loop_survives_a_command_that_reads_stdin() { /* Reply for "pac admin assign-user" with reads_stdin: true → still 3 assign calls */ }
#[test] fn json_after_a_banner_is_still_read() { /* create stdout "Connected as avery@fabrikam.example\n" + fixture → assign calls use ENV_ID; bash and PowerShell */ }
#[test] fn ambiguous_and_missing_fields_stop_the_script() {
    // a step keeping members' userPrincipalName as ONE value → stderr "Step 1: expected one userPrincipalName, found 4.\n", code != 0, no later call
    // reply "[]" → "Step 1: expected one userPrincipalName, found none.\n"; bash and PowerShell
}
#[test] fn a_kept_secret_is_never_echoed_or_read_from_the_environment() {
    // sp runbook (keep app_id: appId, sp_password: password, secret) → login call gets Fake-Pw-c2e2e-NotReal;
    // stdout contains no "Fake-Pw"; script text has no "RB_SP_PASSWORD:-", no "$env:RB_SP_PASSWORD", no "printf '%s\\n' \"$rb_out\"" for step 1
}
#[test] fn bash_without_jq_says_how_to_install_it() {
    // prefix `command(){ [ "${2:-}" = jq ] && return 1; builtin command "$@"; }` → no calls, code 1, exact jq message
}
```
- [ ] **Step 2: Run them to verify they fail.** `cargo test --manifest-path src-tauri/Cargo.toml runbooks::export`
- [ ] **Step 3: Implement** the helpers, `bash_step`/`ps_step` and the header/variables changes; bless: `BRIDGE_BLESS=1 cargo test … setup_exports_match_the_goldens`, then read both goldens by eye.
- [ ] **Step 4: Run all export tests** (with and without jq on PATH; the skip note prints when missing) → PASS, tricky goldens untouched (`git status` shows no change under `export/tricky.*`).
- [ ] **Step 5: Commit.** `git commit -m "feat(export): bash and PowerShell keep values with jq/ConvertFrom-Json and run loops"`

---

### Task 5: GitHub Actions and Azure DevOps exports — model tier: sonnet

**Files:**
- Modify: `src-tauri/src/runbooks/export.rs` (`github`, `azure_devops`), `src-tauri/src/runbooks/export/flow.rs`
- Create: goldens `tests/fixtures/runbooks/export/setup.github.yml`, `setup.azure-pipelines.yml`

**Interfaces:**
- Consumes: Task 4 (`bash_step`, `BASH_HELPERS`, `typed`, `uses_keep`, `uses_loop`, harness), the existing `secret_guards`/`env_name`.
- Produces: `flow::ci_one_step_script(rb, target) -> Result<String, String>`: `set -euo pipefail`, helpers, guards for every typed secret any step uses, one list conversion per typed list, every step from `bash_step`, then `exit "$rb_status"` when there is a loop.
  - List conversion: `RB_MEMBERS=$( printf '%s' "${RB_MEMBERS}" | tr ',' '\n' )`.
  - **Layout:** a runbook with any `keep` becomes one CI step, named after the runbook, whose `env:` lists every typed variable (inputs/parameters as today, secrets as today). There is no `continue-on-error` and no per-step layout. Without `keep`, today's per-step layout stays; a loop step's script is its list conversion plus its loop.
  - Typed list inputs/parameters are strings described as `"<label> (comma-separated)"`. Kept variables are never inputs, parameters or env entries.

- [ ] **Step 1: Write the failing tests**

```rust
#[test] fn ci_goldens_for_setup() { /* setup.github.yml, setup.azure-pipelines.yml via the Task 4 golden helper */ }
#[test] fn ci_exports_of_a_keep_runbook_are_one_step() {
    // GitHub jobs.run.steps.len()==1, name == "Set up a team environment", env keys == {RB_NAME, RB_GROUP};
    // inputs == {name, group}; ADO steps.len()==1, displayName same, parameters names == [name, group]
}
#[test] fn ci_one_step_scripts_run_end_to_end() { /* GitHub run / ADO bash with env RB_NAME, RB_GROUP: Task 4's calls, code 1, same stderr tail */ }
#[test] fn ci_list_inputs_are_comma_separated() {
    // a no-keep runbook (az group list, then a typed-list loop): per-step layout kept (steps.len()==2), input description "Team members (comma-separated)";
    // RB_MEMBERS=" a@fabrikam.example, ,b@fabrikam.example " → assign calls for a and b only
}
#[test] fn ado_scripts_contain_no_macro_syntax() { /* setup ADO text has no match for r"\$\([A-Za-z0-9_.]" */ }
#[test] fn a_typed_secret_keeps_its_guard_in_the_one_step_layout() {
    // keep runbook + typed secret pw on --password: RB_PW unset → stderr is the existing "Add a repository secret named RB_PW (…)…" text, no calls
}
```
- [ ] **Step 2: Run them to verify they fail.**
- [ ] **Step 3: Implement**, then bless only the two `setup.*.yml` goldens and read them.
- [ ] **Step 4: Run** `cargo test --manifest-path src-tauri/Cargo.toml runbooks` → PASS; existing CI tests and tricky goldens unchanged.
- [ ] **Step 5: Commit.** `git commit -m "feat(export): CI exports run a keep runbook as one step; list inputs are comma-separated"`

---

### Task 6: Keep rules in TS and the results hand-off — model tier: sonnet

**Files:**
- Create: `src/features/runbooks/keep.ts` (+ `keep.test.ts`)
- Modify: `src/features/results/capture.ts` (+ test), `src/features/results/table.ts`, `src/features/terminal/runInTerminal.ts` (+ test), `src/features/guardrails/gateAndRun.ts`, `src/lib/store.ts`

**Interfaces:**
- Consumes: Task 1 TS types; `extractJson`, `toObjects`, `JsonObject` (`results/parse.ts`).
- Produces:
  - `keep.ts`: `FIELD_RULE = "Use letters, digits, _, @ and -, with dots between nested names."` (the tail of Task 1's message), `isValidField(f): boolean`, `SECRET_FIELD_WORDS`, `isSecretField(f): boolean`, `fieldValue(row: JsonObject, field: string): unknown`, `extractOne(objects: JsonObject[] | null, field: string): { value: string } | { error: string }`, `extractList(objects, field): { items: string[] } | { error: string }`, `listItems(text: string): string[]`, `keptBy(rb: RunbookFile, name: string): number | null`, `suggestKeepName(field: string, rb: RunbookFile): string`, `maskedColumns(secretFields: string[], columns: string[]): string[]` (a column is masked when it equals a field, or one is a dotted prefix of the other), `secretKeptFields(rb: RunbookFile, step: number): string[]`
  - `results/table.ts`: `RunSource = { slug: string; step: number; secretFields: string[]; keepable: boolean }`; `ResultTable` gains `source?: RunSource` and `masked: string[]`.
  - `results/capture.ts`: `startCapture(runId, argv, cols, capture, source?: RunSource)`; `finishCapture` sets `masked = maskedColumns(source.secretFields, columns)` and remembers the parsed rows; `parsedFor(runId: string): JsonObject[] | null` (the last finished run's rows, cleared by the next `startCapture`).
  - `runInTerminal(argv, display, opts & { source?: RunSource; confirmation?: string | null })`: captures when `commandId != null || runbook != null`; `afterExit(code: number | null, runId: string)`.
  - `gateAndRun` `GateRequest.source?: RunSource`, passed through and kept on the `typeName` confirm (`Confirm.typeName.source?`), which `ConfirmDialog` passes on.

- [ ] **Step 1: Write the failing tests**

```ts
// keep.test.ts (fixtures imported from tests/fixtures/runbooks/outputs and tests/fixtures/resolvers/az-group-list.json)
test("one value from an object", () => { expect(extractOne([create], "EnvironmentId")).toEqual({ value: "6a2f1c0e-0000-4000-8000-00000000c2e1" }); });
test("several rows, none, nested, objects and no JSON", () => {
  // groups,"name" → { error: "Expected one name, found 3." }; [],"name" → "Expected one name, found none."
  // [{a:{b:{c:1}}}],"a.b.c" → {value:"1"}; [{a:{b:{}}}],"a.b" → "a.b is not a single value."
  // [{name:""}] → found none; [create],"environmentid" → found none (case-sensitive); [{ok:true}],"ok" → {value:"true"}
  // null,"name" → "This step's result wasn't JSON, so Bridge couldn't keep name."
});
test("a list keeps non-empty values in row order", () => { /* members → ["avery@…","casey@fail.example","rowan@…"]; [] → "Found no userPrincipalName values." */ });
test("list items are trimmed and blank lines dropped", () => { expect(listItems("a\r\n  b \n\n")).toEqual(["a", "b"]); });
test("secret-looking fields match Rust", () => { /* same vectors as Task 1; and SECRET_FIELD_WORDS equals the Rust const read from redact.rs (as the RESERVED test does) */ });
test("names suggested from fields", () => {
  // EnvironmentId→environment_id, userPrincipalName→user_principal_name, properties.id→properties_id,
  // "Path"→path_2 (reserved), taken environment_id → environment_id_2
});
test("masked columns", () => {
  // (["password"],["appId","password"]) → ["password"]; (["properties.secret.value"],["properties.secret","x"]) → ["properties.secret"];
  // (["properties"],["properties.a","properties.b"]) → both
});
// capture.test.ts
test("parsedFor returns the finished run's rows and forgets them at the next run", () => { /* … null for another id; null after startCapture */ });
test("a runbook source masks its secret fields' columns", () => { /* source.secretFields ["password"] + sp fixture → result.masked ["password"] */ });
// runInTerminal.test.ts
test("afterExit gets the run id, and a runbook step is captured without a command id", () => { /* … */ });
```
- [ ] **Step 2: Run them to verify they fail.** `pnpm test src/features/runbooks/keep.test.ts src/features/results src/features/terminal`
- [ ] **Step 3: Implement.** `suggestKeepName`: camelCase → snake (`/([a-z0-9])([A-Z])/g` → `$1_$2`), dots and `-`/`@` → `_`, lowercase, then the same `v_`/36-char/`_2` rules as `flagBase`/`suggestName`.
- [ ] **Step 4: Run** the same files plus `pnpm typecheck` → PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(runbooks): keep extraction rules and the results hand-off"`

---

### Task 7: In-place YAML edits for keep, lists and loops — model tier: sonnet

**Files:**
- Modify: `src/features/runbooks/yamlEdit.ts` (+ `yamlEdit.test.ts`)

**Interfaces:**
- Consumes: Task 6 `isValidField`, `FIELD_RULE`, `isSecretField`, `keptBy`; existing `edit`, `variablesOf`, `addVariable`, `stepsOf`, `quoted`.
- Produces:
  - `addKeep(text, step, def: { name: string; label: string; field: string; list: boolean; secret: boolean }): string`. It adds `keep:` (block map, created after `argv` or before `stopOnFailure` when present) with `name: field`, and declares `{ label }` + `list: true` or `secret: true` when the variable is new. For an existing variable it adds only the keep pair. Throws: `NAME_RULE`, `NAME_RESERVED`, `FIELD_RULE`, `"${env} has a default, so it can't be kept."`, `"${env} is already kept by step 1."`, `"${env} isn't a list."`, `"${members} is a list."`.
  - `removeKeep(text, step, name): string`. It removes the pair and an emptied `keep`; the variable stays.
  - `addJsonOutput(text, step): string`. pac gets `--json` appended. For az, an existing `-o`/`--output` value becomes `json`; otherwise `-o`, `json` are appended. A step that already requests JSON is returned unchanged.
  - `useVariable(text, step, element, name): string`. It replaces a candidate chip with `${name}`; for a list variable it also sets `forEach: name`. Throws `"A step that keeps values can't run once for each item."` and `"This step already runs once for each item in ${x}."`.
  - `makeVariable(…, def & { list?: boolean })`. With `list`, it declares `{ label, list: true }` (no default), replaces only the clicked element, and sets `forEach`.

- [ ] **Step 1: Write the failing tests**

```ts
test("addKeep keeps comments and writes the spec's block shape", () => {
  // on the commented fixture with a JSON step: comments() unchanged; text contains "    keep:\n      env: EnvironmentId\n";
  // variables gain "env: { label: Environment }"; list → "list: true"; secret → "secret: true"
});
test("addKeep into an existing variable adds only the pair, and refuses conflicts", () => { /* default, already kept, list mismatch: exact messages */ });
test("removeKeep removes the pair and an empty keep", () => { /* … */ });
test("addJsonOutput", () => { /* pac → "--json" last; az -o table → -o json; az plain → "-o","json" appended; already json → same text */ });
test("useVariable sets forEach for a list and refuses a keeping step", () => { /* … */ });
test("a value can become a list the step runs over", () => { /* makeVariable list:true → { label, list: true }, no default, forEach set, other steps untouched */ });
test("a CRLF file stays CRLF through the new edits", () => { /* … */ });
```
- [ ] **Step 2: Run them to verify they fail.** `pnpm test src/features/runbooks/yamlEdit.test.ts`
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the same file → PASS (existing yamlEdit tests unchanged).
- [ ] **Step 5: Commit.** `git commit -m "feat(runbooks): in-place edits for keep, JSON output, lists and loops"`

---

### Task 8: Kept values in the step runner and Run all — model tier: opus

**Files:**
- Modify: `src/features/runbooks/store.ts` (+ test), `src/features/runbooks/run.ts` (+ `run.test.ts`), `src/features/runbooks/RunAllDialog.tsx`

**Interfaces:**
- Consumes: Task 6 (`parsedFor`, `extractOne`, `extractList`, `listItems`, `keptBy`, `secretKeptFields`, `RunSource`, `afterExit(code, runId)`).
- Produces:
  - Store: `StepStatus` adds `"attention"`; `stepNote: Record<number, string>`, `setStepNote(i, note | null)`; `keepRequest: KeepTarget | null`, `requestKeep(t: KeepTarget | null)` with `KeepTarget = { step: number; field?: string; rows?: number; runId?: string }`. Close and `showLoaded` clear all of them.
  - `run.ts`: every step run passes `source: { slug, step: i, secretFields: secretKeptFields(rb, i), keepable: !step.forEach }`. A keeping step first sets its kept values to `""` and clears its note. On exit 0 it applies all keeps (all-or-nothing, decision 6), joining lists with `"\n"`; on failure it sets `"attention"` plus the note.
  - `runAllBlocked(open, values)`: kept variables are skipped; a typed list with no items gives `Fill in <label>.`
  - Run all after each step: `"attention"` → `Run all stopped after step N: <note with a lowercased first letter>` (whatever `stopOnFailure` says).
  - `export function lowerFirst(s: string): string`

- [ ] **Step 1: Write the failing tests** (`run.test.ts`, with `../results/capture` `parsedFor` mocked to return fixtures)

```ts
test("a step that keeps a value fills it in on exit", async () => { /* values.env === ENV_ID; stepStatus[0] "done" */ });
test("re-running a keeping step clears the value first", async () => { /* values.env === "" while running */ });
test("an ambiguous keep marks the step and run all stops there", async () => {
  // groups fixture, keep rg: name → stepStatus[0] "attention", stepNote[0] "Expected one name, found 3.",
  // message "Run all stopped after step 1: expected one name, found 3.", runCommand called once
});
test("keeping is all-or-nothing", async () => { /* keep {a: appId, b: missing} → values.a stays "" */ });
test("a failed keeping step leaves the value empty", async () => { /* exit 1 → values.env "", status "failed" */ });
test("run all's readiness ignores kept variables that are still empty", () => {
  // runAllBlocked(setup, {name:"x", group:"g"}) === null; typed-list runbook with members "" → "Fill in Team members."
});
test("a kept value that starts with a dash is refused like a typed one", async () => { /* kept env "-x" → runStep(2) error contains "can't start with '-' here" */ });
test("a step's run tells the capture which secret fields it keeps", async () => { /* spy startCapture: source {slug, step:0, secretFields:["password"], keepable:true} */ });
```
- [ ] **Step 2: Run them to verify they fail.** `pnpm test src/features/runbooks/run.test.ts`
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `pnpm test src/features/runbooks` → PASS, existing run tests unchanged.
- [ ] **Step 5: Commit.** `git commit -m "feat(runbooks): kept values fill in as steps finish; run all stops on an unclear result"`

---

### Task 9: "For each" loops, the loop gate and its confirmation — model tier: opus

**Files:**
- Modify: `src/features/runbooks/store.ts`, `src/features/runbooks/run.ts` (+ test), `src/features/guardrails/gateAndRun.ts` (+ test), `src/lib/store.ts`, `src/App.tsx`
- Create: `src/features/guardrails/LoopConfirmDialog.tsx` (+ test)

**Interfaces:**
- Consumes: Task 2 (`RunbookTag.item`), Task 8 (store, `source`), `substitute`, `stepBuilt`, `formatForDisplay`.
- Produces:
  - Store: `loops: Record<number, LoopState>` with `LoopState = { items: string[]; results: ItemResult[]; note: string | null }` and `ItemResult = "waiting" | "running" | "done" | "failed"`; `loopStop: boolean`, `stopLoop()`.
  - `GateRequest.covered?: boolean`. With it, `repeat` runs at once and `typeName` runs with `confirmation = gate.expected`. `start()` passes `confirmation` to `runInTerminal`.
  - `Confirm` adds `{ kind: "loop"; production: boolean; title: string; count: number; displays: string[]; onConfirm: () => void }`. Run all's `blocked()` treats `confirm?.kind === "loop"` like `typeName`.
  - `runStep(i)` for a `forEach` step returns `Promise<GateOutcome | "confirmLoop" | { error: string }>`:
    - no items → `{ error: "Fill in <label>." }`;
    - gate (first item's argv) `none` → run the loop;
    - `repeat`/`typeName` → `setConfirm({ kind: "loop", production: gate.kind === "typeName", title: "Run step N once for each of K items", count: K, displays, onConfirm })` and return `"confirmLoop"`.
  - `runLoop(open, i, items, opts: { covered: boolean; extraCheck?: () => boolean }): Promise<LoopSummary>` with `LoopSummary = { total: number; failed: string[]; stoppedAfter: number | null; interrupted: { before: number; reason: string } | null }`.
    - It records the context id at its start. Before each item it checks: same runbook (slug + modified), same context, no palette/modal/confirm. A failed check sets `interrupted` with reasons "the runbook changed" / "the context changed" / "a dialog was open".
    - Each item runs through `gateAndRun({ built, commandId, runbook: { name, step: N, item: k }, isCurrent, armConfirm: false, covered, source, afterExit })` and awaits its exit.
    - An item whose substitution fails counts as failed.
    - After each item it checks `loopStop` or `runAllState.stopping`.
    - Step status: `"failed"` when any item failed; `"attention"` with note `Stopped after item k of K.` or `Stopped before item k: <reason>.`; else `"done"`.
  - Run all: a loop step whose gate isn't `none` stops with the existing "this step needs confirmation. Run it on its own." Otherwise:
    - failures with `stopOnFailure` on → `Run all stopped after step N: F of K items failed.`
    - stopped → `Run all stopped in step N after item k of K.`
    - interrupted → `Run all stopped in step N before item k: <reason>.`
    - The finish message appends ` Step N: F of K items failed.` for each loop with failures.
  - `LoopConfirmDialog` (mounted once in `App.tsx` beside `ConfirmDialog`):
    - a PROD badge when `production`;
    - the title;
    - a list `aria-label="Items"` of `displays`;
    - in PROD, the label "Type K (the number of items) to confirm" and an input; Run is enabled only when the typed text `=== String(count)`;
    - outside PROD, the text "This is a high-risk step. Check every item before you run it." and an enabled Run;
    - Cancel clears the confirm. Run clears it, then calls `onConfirm`, which runs `runLoop(…, { covered: true })`.

- [ ] **Step 1: Write the failing tests**

```ts
// run.test.ts (setup runbook; members value "avery@fabrikam.example\ncasey@fail.example\nrowan@fabrikam.example")
test("a loop runs every item in order and keeps going past a failure", async () => {
  // exits 0,1,0 → argv --user per item; loops[2].results ["done","failed","done"]; stepStatus[2] "failed"; runCommand runbook tags item 1..3
});
test("run all stops after a loop with failures unless stopOnFailure is false", async () => {
  // stop on: "Run all stopped after step 3: 1 of 3 items failed."; setup (false): "Run all finished. All 3 steps ran. Step 3: 1 of 3 items failed."
});
test("a high-risk loop asks once and lists every item", async () => {
  // gate repeat → confirm {kind:"loop", production:false, count:3, displays.length 3}; no runCommand;
  // onConfirm → 3 runs; runGate called per item; confirmation arg null
});
test("in PROD each covered run passes its own expected name", async () => {
  // gates typeName expected "u1","u2","u3" (+ first loop gate) → confirm.production true; after onConfirm runCommand confirmations "u1","u2","u3"
});
test("Stop after this item stops a loop", async () => { /* stopLoop() during item 1 → 1 run; note "Stopped after item 1 of 3."; status "attention" */ });
test("a context switch stops a confirmed loop before the next item", async () => {
  // activeContext changes after item 1 exits → runCommand once; note "Stopped before item 2: the context changed."
});
test("run all refuses a loop that needs confirmation", async () => { /* "Run all stopped before step 3: this step needs confirmation. Run it on its own." */ });
// gateAndRun.test.ts
test("a covered run starts at once and passes the expected name", async () => { /* typeName gate → runCommand confirmation "rg-x"; repeat → started, no confirm armed */ });
// LoopConfirmDialog.test.tsx
test("in PROD, Run stays disabled until the item count is typed", async () => { /* "12" enables; "012" and "11" don't; every display listed */ });
test("outside PROD, Run is enabled and lists every item", async () => { /* … */ });
```
- [ ] **Step 2: Run them to verify they fail.**
- [ ] **Step 3: Implement.** Per-item displays are `formatForDisplay(stepBuilt(step, rb, { ...values, [forEach]: item }))`, so other secret variables stay masked.
- [ ] **Step 4: Run** `pnpm test src/features/runbooks src/features/guardrails` → PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(runbooks): run a step once for each item, with one confirmation for the whole loop"`

---

### Task 10: The Table's keep action, masking and the Keep dialog — model tier: sonnet

**Files:**
- Modify: `src/features/results/ResultsTable.tsx` (+ test), `src/features/results/OutputTabs.tsx` (+ test)
- Create: `src/features/runbooks/KeepDialog.tsx` (+ test)

**Interfaces:**
- Consumes: Task 2 (`resultFields`), Task 6 (`maskedColumns`, `secretKeptFields`, `parsedFor`, `extractOne/List`, `isSecretField`, `suggestKeepName`), Task 7 (`addKeep`, `addJsonOutput`), Task 8 (`keepRequest`, `requestKeep`).
- Produces:
  - `ResultsTable({ table, masked = [], onKeep }: { table: ResultTable; masked?: string[]; onKeep?: (column: string) => void })`. Rows are masked once (masked cells become `SECRET_MASK`) before filter, sort, copy and CSV. When `onKeep` is set, a toolbar button "Use this in later steps" calls it with the active cell's column.
  - `OutputTabs` passes `masked = result.masked ∪ (open.slug === source.slug ? maskedColumns(secretKeptFields(open.runbook, source.step), columns) : [])`. It passes `onKeep` only when `source.keepable` and that runbook is open; `onKeep` calls `requestKeep({ step, field: column, rows: result.rows.length, runId: result.runId })`.
  - `KeepDialog` (title "Use this in later steps", rendered by `RunbookView` from `keepRequest`), with these controls:
    - "Field": prefilled; with no field it lists the step command's `resultFields` from the `["command", id]` query. When there are none it shows "Bridge doesn't know what this command returns. Run it once, or type the field name."
    - "Variable name" (`suggestKeepName`) and "Label" (the overlay label or the field).
    - Radios "One value" / "A list (one item per row)", defaulting to the list when `rows > 1`.
    - A "Secret" checkbox, checked and locked when `isSecretField(field)` or the chosen existing variable is secret, and disabled for a list, with the help "Bridge keeps it in memory only and masks it."
    - When the step doesn't request JSON: "This step must ask for JSON output first." and a "Show results as a table" button (`applyEdit(addJsonOutput)`).
    - "Keep" runs `applyEdit(addKeep)`; a thrown error shows in `role="alert"`. On success, when `runId` is set, it fills the value straight away from `parsedFor(runId)`.

- [ ] **Step 1: Write the failing tests**

```ts
test("masked columns show the mask and never reach filter, copy or CSV", async () => {
  // rows password "pw1" + masked ["password"]: no "pw1" in the DOM; filter "pw1" → "No rows match"; Copy cell on it → "••••"; CSV has "••••", not "pw1"
});
test("Use this in later steps names the active column", async () => { /* focus EnvironmentId cell, click → onKeep("EnvironmentId") */ });
test("the table masks a column once a later keep marks it secret", () => { /* OutputTabs: open runbook gains keep {sp_password: password} → masked */ });
test("KeepDialog suggests a name and saves a keep that fills in at once", async () => { /* … values.environment_id === ENV_ID */ });
test("a secret-looking field is kept as a secret and can't be unticked", async () => { /* … */ });
test("without a result it lists the curated fields, or says it doesn't know", async () => { /* exact text above */ });
test("a step without JSON output offers to turn on Show results as a table", async () => { /* … */ });
```
- [ ] **Step 2: Run them to verify they fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `pnpm test src/features/results src/features/runbooks/KeepDialog.test.tsx` → PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(results): use a column in later steps; mask kept secrets in the table"`

---

### Task 11: Runbook view for lists, keeps and loops — model tier: sonnet

**Files:**
- Modify: `src/features/runbooks/RunbookView.tsx` (+ test), `VariablePanel.tsx`, `MakeVariableDialog.tsx`

**Interfaces:**
- Consumes: Tasks 7–10.
- Behaviour:
  - **VariablePanel:**
    - A list variable is a `<textarea>` labelled with its label and `${name}`, with the help "One item per line. K items. Used in step N".
    - A kept variable's help is "Kept from step N's result." (when empty, "Fills in when step N runs."). It stays editable.
    - A kept secret uses the existing secret `Field`.
  - **StepItem:**
    - Keep chips `${env} ← EnvironmentId`, each with a remove button `aria-label="Stop keeping ${env}"` (`removeKeep`).
    - "Keep from the result…" (not on loop steps) → `requestKeep({ step })`.
    - For a keeping step, the "Stop if this step fails" box is checked and disabled, with the title "A step that keeps values always stops if it fails."
    - The "attention" status reads "Needs attention", with `stepNote` below in `text-warn`.
    - Loop step:
      - the line "Runs once for each item in ${members} (K items)";
      - a template preview built without the list value, so `${members}` shows;
      - a "Stop after this item" button while its loop runs.
    - Loop result, collapsed in `<details>`:
      - summary `F of K failed` (or `All K done`);
      - the failed items, with "Copy failed items" (newline-joined to the clipboard);
      - expanded, one line per item with its masked preview and Waiting/Running/Done/Failed.
  - **MakeVariableDialog:**
    - a checkbox "A list: run this step once for each item" (`makeVariable` with `list`);
    - a select "Or use an existing variable" (`useVariable`).
  - **RunbookView** renders `KeepDialog` from `keepRequest`.

- [ ] **Step 1: Write the failing tests**

```ts
test("a list variable is a one-item-per-line box with a count", async () => { /* "3 items" */ });
test("a kept variable says where it comes from", async () => { /* "Fills in when step 1 runs." then "Kept from step 1's result." */ });
test("a loop step shows its failures and copies them", async () => { /* loops[2] seeded: "1 of 3 failed", casey listed, clipboard "casey@fail.example" */ });
test("keep chips show and can be removed", async () => { /* applyEdit gets removeKeep output */ });
test("a keeping step's stop box is locked on", async () => { /* … */ });
test("a step needing attention shows its note", async () => { /* "Needs attention", "Expected one name, found 3." */ });
test("a loop step's template preview shows the list placeholder", async () => { /* preview contains "${members}" */ });
test("a value can become a list, or use an existing variable", async () => { /* MakeVariableDialog paths */ });
```
- [ ] **Step 2: Run them to verify they fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `pnpm test src/features/runbooks`, `pnpm lint`, `pnpm typecheck` → PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(runbooks): show lists, kept values and loop results in the runbook view"`

---

### Task 12: End to end against the fake CLI, and the README — model tier: sonnet

**Files:**
- Create: `e2e/step-outputs.spec.ts`
- Modify: `README.md` (Runbooks section and its Known limitations)

**Interfaces:**
- Consumes: everything above; `launchApp()` from `e2e/app.ts`. Seed runbook files at module top level into `join(app.home, "runbooks")` (`mkdirSync` + `writeFileSync`) before `beforeAll` starts the app.

- [ ] **Step 1: Write the spec** (three tests; selectors by role and the copy fixed in Tasks 9–11)

```ts
test("acceptance 1: keep, list and for each, step by step and with Run all", async () => {
  // Seed "team-setup.yaml": variables name {default c2-sandbox}, group {default team-c2}, env {label: Environment} (typed),
  //   members {list: true}; steps: pac admin create … --json (no keep); az ad group member list --group ${group} -o json keep members: userPrincipalName;
  //   pac admin assign-user --environment ${env} --user ${members} --role "Basic User", forEach members, stopOnFailure false.
  // Run step 1 → Table tab → focus an EnvironmentId cell → "Use this in later steps" → Variable name "env" → Keep.
  //   The YAML file now contains "keep:" and "env: EnvironmentId"; the panel shows the env id; the step 3 preview contains it.
  // Run step 2 → the Team members box holds 3 lines. Run step 3 → "1 of 3 failed", "casey@fail.example" listed.
  // History (Ctrl+K, Tab): an option contains "Team setup · step 3 · item 2".
  // Run all… → Run → "Run all finished. All 3 steps ran. Step 3: 1 of 3 items failed."
  // The YAML file contains neither the env id nor any member address.
});
test("acceptance 2: an unclear result stops Run all with a plain message", async () => {
  // "ambiguous.yaml": az group list -o json keep rg: name; then az group show --name ${rg} → "Run all stopped after step 1: expected one name, found 3.";
  //   step 1 "Needs attention"; the terminal never shows "fake-run group show".
  // "nothing.yaml": az keyvault list -o json keep kv: name → "Run all stopped after step 1: expected one name, found none."
});
test("acceptance 3: a kept secret is masked and saved nowhere", async () => {
  // "sp.yaml": sp_password {secret: true}, app_id; step 1 az ad sp create-for-rbac --name bridge-e2e -o json keep app_id: appId;
  //   step 2 az login --service-principal --username ${app_id} --password ${sp_password} --tenant contoso.example.
  // Run step 1 → focus a password cell → "Use this in later steps" → name "sp_password": Secret is checked and disabled → Keep.
  // The Table's password column shows "••••"; the Password field is type=password; the step 2 preview shows "••••".
  // Run step 2 → Done. Export and save all four targets.
  // Every file under app.home (history.db* included) lacks "Fake-Pw-c2e2e-NotReal". Screenshot test-results/screens/12-runbook-loop.png.
});
```
- [ ] **Step 2: Run it.** `pnpm e2e e2e/step-outputs.spec.ts` (builds with `--features dev-bins` via `pree2e`). Expected: PASS. A failure here is a bug in an earlier task; fix it there with a test.
- [ ] **Step 3: README.**
  - Add a short "Steps that pass results forward" subsection: keep, lists, for each, and the PROD count confirmation.
  - Add the bash/CI `jq` requirement to the export notes.
  - Add to Known limitations: field suggestions only for `pac admin create` and `az ad group member list`; PowerShell 7 date conversion (decision 13); only JSON results can be kept.
- [ ] **Step 4: Run the full suite.** `pnpm test`, `pnpm lint`, `pnpm typecheck`, `cargo test --manifest-path src-tauri/Cargo.toml`, clippy, `pnpm e2e` → all PASS, including `e2e/runbooks.spec.ts` against the unchanged `e2e-two-steps.sh` golden (acceptance 5).
- [ ] **Step 5: Commit.** `git commit -m "test(e2e): step outputs, loops and kept secrets against the fake CLI; README"`

---

## Spec coverage check

| Spec item | Task |
|---|---|
| Keep a value: after a test run (Table) / without running (overlay fields, typed field, "doesn't know" text) | 10, 2, 6 |
| JSON required, offer "Show results as a table" | 1 (rule), 7 (`addJsonOutput`), 10 (offer) |
| Value appears at once, editable, memory only; one-value and list rules; empty list stops | 8, 11, 6 |
| For each: Run runs all items, per-item lines, guardrails and history per item | 9, 11, 2 |
| Failures don't stop the loop; "3 of 20 failed", failed items, Copy failed items; loop counts as failed | 9, 11 |
| High-risk loop out of Run all; one confirmation listing every item; PROD: type the count; per-argv gate covered | 9 (existing HIGH_RISK_TEXT still applies) |
| Stop after this step stops a loop after the current item | 9 |
| Secrets: auto secret, mark secret, Table mask, panel/preview mask, never stored; secret only on a secret flag; no secret lists | 1, 10, 11, 4, 5, 12 |
| File format and load-time rules; comment-preserving edits | 1, 7 |
| Export: PowerShell, bash (jq check), GitHub/ADO (one step with keep, comma lists), kept values never inputs, secrets never echoed, unchanged rules | 4, 5 |
| Calls Claude made: overlays only; CI one step; list formats; masked scope; list only in its loop; loop can't keep; re-run clears; readiness ignores kept | 2, 5, 4, 10, 1, 8 |
| Acceptance 1–3 | 12 |
| Acceptance 4 | 4, 5 (round trips against the stub) |
| Acceptance 5 | 4 (`old_runbooks_export_byte_for_byte_as_before`), 12 (existing e2e golden) |
