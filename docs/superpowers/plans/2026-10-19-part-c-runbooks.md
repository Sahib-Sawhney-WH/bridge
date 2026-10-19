# Part C: Runbooks Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** You can capture form runs and history rows as steps in a YAML runbook, edit them, turn values into variables, run them step by step or all at once through the normal guardrails, and export them to PowerShell, bash, GitHub Actions and Azure DevOps without a secret value ever reaching a file.

**Architecture:**
- A new Rust module, `src-tauri/src/runbooks/`, owns the file format.
  - `mod.rs` holds the types, placeholder parsing and validation.
  - `inspect.rs` reads each step against the catalog. It works out the step's command id and risk, refuses literal secrets, and collects warnings.
  - `store.rs` lists, creates, saves (atomically, with a stale-file check) and imports files in `~/.bridge/runbooks`. Save takes the **whole YAML text**, validates it, and writes those exact bytes.
  - `export.rs` renders the four script targets and their cmd-metacharacter warnings. It holds the only shell quoting in Bridge.
- **Comment-preserving edits happen in TypeScript** with the `yaml` package (eemeli/yaml, pinned `2.9.1`) and its Document API (`parseDocument` … `toString`).
  - `yamlEdit.ts` turns (file text, edit) into new file text.
  - Rust stays the only judge of what may be saved. It parses the text with serde_yaml and runs the same `validate` + `inspect`, then writes atomically with the stale check. A bad edit can't reach the disk.
  - No maintained Rust crate does this today. The candidate, `yaml-edit` 0.3, is 14 months old and pre-1.0.
- New IPC commands wrap the store and the exporter. The native open and save dialogs run **in Rust** (`tauri-plugin-dialog`), so the webview never gets a "write any path" command.
- `run_command` gains an optional `runbook` tag, written into the history row's context JSON.
- The frontend gets `src/features/runbooks/`:
  - pure modules: `placeholders.ts`, `capture.ts`, `yamlEdit.ts`;
  - a memory-only store, `useRunbook` (open runbook, variable values, step statuses, run-all state);
  - components: `AddToRunbookDialog`, `RunbookView`, `VariablePanel`, `MakeVariableDialog`, `RunAllDialog`, `ExportDialog`.
- Step runs reuse the form's gate logic. It is extracted into `gateAndRun.ts`, and the PROD dialog now previews the confirm's own `built` argv instead of the form's.

**Tech Stack:** Rust (serde_yaml, indexmap, tauri-plugin-dialog), `yaml@2.9.1` (exact pin, no `^`), React 18 + TypeScript strict, Zustand, TanStack Query, Radix Dialog, fuzzysort, Vitest + Testing Library, Playwright over WebView2 CDP.

**Spec:** `docs/superpowers/specs/2026-10-19-bridge-v1-completion-design.md`, Part C ("Runbooks"), plus "Product principles that bind every part", the Part C items under Testing, and acceptance criterion 3.

## Global Constraints

- **Never auto-execute.** Opening, capturing, importing, editing or exporting a runbook never runs anything. A run starts only from a step's Run button or from the Run-all dialog's Run button.
- **Never touch credentials.** Secret variable values live only in `useRunbook` memory and are cleared when the runbook closes. They are never saved, exported, logged or sent anywhere except `run_command`'s argv, which history redacts.
- **Argv arrays end to end.** `${var}` is substituted per element. Elements are never joined and re-split. Shell quoting exists only in `src-tauri/src/runbooks/export.rs`.
- **Never log raw commands.** Add no `console.*` or `eprintln!` calls that print argv, variable values or file contents.
- **Rust:** no `unwrap()`/`expect()` outside tests. Use `thiserror` via `AppError`. `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings` must be clean.
- **IPC:** every new call goes through `src/lib/ipc.ts`. Every Rust type the UI sees gets a mirror in `src/lib/schema.ts`.
- **TS strict,** with `noUncheckedIndexedAccess`. No `any` without a comment.
- **Labels:** the flag name sits next to every friendly label. A variable's "flag" is its placeholder, for example `${vault}`.
- **Copy and icons:** UI copy is plain English and second person. Icons are Phosphor, `weight="regular"`, `aria-hidden` when decorative. Colours come only from tokens.
- **Accessibility:**
  - Full keyboard flow and visible focus.
  - New live regions use `aria-live="polite"`, never `role="status"`, because `StatusStrip` must stay the only status.
  - New foreground/background pairs go into `src/styles/tokens.test.ts`.
- **Commits:** plain messages, with no `Co-Authored-By` or other AI attribution lines.
- **Real CLIs:** nothing here needs them. The shell round-trip tests in Task 3 need `bash` or `powershell.exe`, not az or pac. They skip themselves, with a printed note, when the shell is missing.
- **Commands:**
  - `pnpm test` (one file: `pnpm test src/features/runbooks/placeholders.test.ts`), `pnpm lint`, `pnpm typecheck`;
  - `cargo test --manifest-path src-tauri/Cargo.toml`, plus clippy as above;
  - `pnpm e2e`.
  - In PowerShell, run `$env:Path = "$env:USERPROFILE\.cargo\bin;$env:Path"` first.

## Review Focus

1. **A hand-edited file with a literal secret** (`--password hunter2`, or `--value` on `az keyvault secret set`) is refused at load with "Step N: make the value of --password a secret variable." It would otherwise sit in plain text and be inlined into every export. Owner: Task 2, test `a_literal_secret_value_is_refused`.
2. **A secret variable used anywhere other than a secret flag's value** (`--name ${value}`) is refused. History redacts only secret flags, so the value would be stored in clear. Owner: Task 1, test `a_secret_variable_must_be_a_secret_flags_value`.
3. **A variable value that turns a whole element into a flag** (value `--yes` for `--name ${n}`) is refused at run time with "Secret name can't start with '-' here." Negative numbers are allowed. Owner: Task 5, test `a value that would read as a flag is refused`.
4. **The file changed on disk while the view had it open.** Save refuses with "This runbook changed on disk. Reopen it to see the changes." It never overwrites. Owner: Task 2, test `save_refuses_a_stale_file`.
5. **PowerShell 5.1 reads a BOM-less `.ps1` as ANSI**, which corrupts non-ASCII literals such as smart quotes. Saved `.ps1` exports start with a UTF-8 BOM. Owner: Task 4, test `ps1_exports_are_written_with_a_bom`.
6. **A hand-commented file edited in the app.** Comments, key order, quoting and flow/block style survive reorder, rename, delete, stop-on-failure and make-variable. That includes the comment above the first step, which the library attaches to the list rather than the item. Owner: Task 5, test `a commented file keeps its comments and key order through every edit`.

## Plan rulings against the spec

1. **Variable names** match `^[a-z][a-z0-9_]{0,39}$`.
   - They are lowercase only, so exports can derive env names (`VAULT`) without case collisions.
   - Names in `RESERVED` are refused, compared ignoring case. These collide with shell, PowerShell or CI names: `path home pwd shell user temp tmp ifs ps1 ps4 args input host error true false null this psitem matches profile pid shellid lastexitcode myinvocation executioncontext foreach sender event ofs azure_config_dir`.
2. **Placeholders.** `${name}` may appear anywhere inside an argv element, and `$${` is a literal `${`. Refused at load:
   - any placeholder in `argv[0]` or in the command path (the leading non-flag words that `id_from_argv` reads), because risk is computed from the template;
   - any placeholder in a flag element, except after its `=` (`--tags=env=${env}` is fine, `--${flag}` is not);
   - a placeholder naming an undeclared variable;
   - an unterminated `${`.
3. **Secret placement.** This tightens "secret: true may not have a default". A secret variable's placeholder must be the **entire value** of a secret flag, either `--value ${value}` or `--value=${value}`. "Secret flag" means what `redact::redact(argv, schema)` masks, with the step's catalog schema when it is known. The reverse also holds: every element that `redact` masks must be such a placeholder. Literal secrets are refused, so a secret can never reach a file, an export or history.
4. **Single-line text.** `name`, step `title`, variable `label` and `default` must be single-line and at most 200 characters. `description` may span lines. This keeps every target's comment and YAML scalar quoting simple.
5. **Required variables.** Every variable is required when a step runs. An empty value refuses the run with "Fill in <label>." A variable that no step uses is kept, and the view shows "Not used by any step."
6. **On-disk shape and editing in place** (user decision: keep hand-written comments).
   - `variables` is an ordered map, `IndexMap<String, Variable>`, so the panel keeps file order.
   - `stopOnFailure` is present only when it is `false`. Toggling it on deletes the key, and toggling it off adds `stopOnFailure: false` as the step's last key.
   - The app never re-serializes a file. `LoadedRunbook.text` carries the file's exact text. Every in-app edit applies to a `yaml` Document parsed from that text, and the result is saved as text.
   - Stringify always uses `{ lineWidth: 0 }`, so long `argv` flow lists never re-wrap.
   - **Kept:** comments (before, inline and trailing), key order, scalar quoting style, flow-vs-block style, blank lines.
   - **The normalisations** (verified against yaml 2.9.1):
     - Spacing just inside flow brackets and braces becomes `[ "az" ]` / `{ label: x }`, the library's padded style. The fixtures and README use that style, so they round-trip byte for byte.
     - A comment at the very end of the file is written after a blank line.
   - **Line endings are kept.** The library always writes LF. When the input contains `\r\n`, `yamlEdit` converts its output to CRLF. Files edited in Notepad, or checked out with `core.autocrlf`, don't flip their line endings on the first edit.
   - **Comment above the first item:** the library stores it on the collection (`seq.commentBefore`), not on the item. Before any step or variable edit, `yamlEdit` moves it onto `items[0].commentBefore`, so it travels with its step.
   - **New nodes match the hand-written style:**
     - a captured step is a block map with `title` and an `argv` flow list of double-quoted scalars;
     - a new variable is a flow map;
     - an empty `steps: []` or `variables: {}` switches to block style before its first insert;
     - a missing `variables` key is added before `steps`.
   - **Deleting a step** deletes its own comments with it.
   - **`create_runbook`** (Rust) writes a fixed template, not serde output: `name: <yaml_str(name)>` then `steps: []`, newline-terminated. The template mirrors the Task 3 `yaml_str`.
   - **`import_file`** copies the file's bytes unchanged.
7. **Stale check.** `LoadedRunbook.modified` is the file's mtime in ms. `save_runbook` takes `expectedModified` and refuses when the file's mtime differs.
   - Edits are queued in `useRunbook`. Each one applies to the text returned by the previous save, so a quick sequence of edits never loses one.
8. **Slugs** match `^[a-z0-9][a-z0-9-]{0,59}$`.
   - `slugify` lowercases the name, turns runs of other characters into `-`, trims `-`, and caps the result at 60. An empty result becomes `runbook`.
   - A taken slug gets `-2`, `-3` and so on.
   - Every IPC call that takes a slug checks it before touching the disk, so no path traversal is possible.
9. **Malformed files** in the folder are listed in `RunbookList.skipped` as "file: reason" and never break the list.
10. **Warnings never refuse** (spec: import warns). Each warning is one line:
    - "Step N: az foo bar isn't in the az catalog.";
    - "Step N: --bogus isn't a flag of az group list.".

    Global flags are never warned about. For az these are `-o --output --query --subscription --only-show-errors --debug --verbose -h --help`; pac has none.
11. **Step command id** is the longest catalog id built from the step's non-flag words, the same walk as `path_is_clean`, or `null` when none is known.
    - A step whose path a flag interrupts is refused with "Step N: put the command path before any flags.".
    - Step risk is `effective_risk(None, template_argv, catalog_risk)`, computed on every load and never read from the file.
12. **Capture from the form** uses `buildCommand(command, values, { asTable })`.
    - A run of tokens with kind `"secret"` that follows one flag collapses into a single `${var}` element, and the new variable gets `secret: true`.
    - A non-secret value is kept literally.
    - The new variable's `resolver` comes from the captured param's `resolver`.
    - "Add to runbook" is disabled while the form has a validation error, ignoring errors on secret params, because those become variables.
13. **Capture from history** is offered only on rows with a `commandId`, the same rows that re-open into the form.
    - Each `***` element, and each `--flag=***`, becomes a secret variable named after its flag.
    - In the palette, the action is **Alt+Enter** on the active history row, plus a mouse-only button in the row (`tabIndex={-1}`, labelled). A listbox option can't hold a tab stop. The footer hint and `aria-keyshortcuts` on the search input announce the shortcut.
14. **Variable names from flags:** strip the dashes, lowercase, and turn every other character into `_`, so `--vault-name` becomes `vault_name`. A name that is reserved, or that clashes with an existing variable whose definition differs, gets `_2`, `_3` and so on. An identical existing definition is reused.
15. **Make this a variable.** Clicking a value chip offers a name (from the preceding flag), a label (`friendlyLabel` of that flag), and "Use it in every step with this value" (on by default). The element must be a whole literal value; flags and path tokens are not offered. The old value becomes the default. The resolver comes from the step command's param for that flag, looked up through the `["command", id]` query.
16. **History tag.** `run_command` takes `runbook: Option<RunbookTag { name, step }>`. `step` is the 1-based step number and `name` is capped at 200 characters. It is stored as `context.runbook`. The palette's history row shows "<name> · step N".
17. **Gate reuse.** The form's gate code moves into `src/features/guardrails/gateAndRun.ts`.
    - The `typeName` confirm now carries `built: BuiltCommand` and `runbook?: RunbookTag`, and `ConfirmDialog` previews `confirm.built`.
    - The repeat confirm is matched by argv, so a step's Run button shows "Run again to confirm" exactly as the form does.
18. **runInTerminal** now resolves `true` when the run started and `false` otherwise (another run in progress, refused, or failed to spawn). `afterExit` receives the exit code. Run-all needs both.
19. **Run all:**
    - The dialog lists every step's masked preview and risk. Run all is disabled when any step is high risk, with the spec's tooltip.
    - Before each step it checks four things:
      - the palette and modals are closed (the Run-all dialog closes itself before step 1 starts);
      - the active context id is still the one it started in;
      - the runbook is still open and unchanged;
      - the gate is `none`.
    - Any failed check stops the run with "Run all stopped before step N: <reason>." The reasons are "a dialog was open", "the context changed", "the runbook changed" and "this step needs confirmation".
    - A non-zero or null exit stops the run unless that step has `stopOnFailure: false`.
    - A "Stop after this step" button sets a flag the loop checks.
20. **Exports** are deterministic: no timestamps and no version numbers, so goldens stay stable.
    - Env/secret names are the variable name uppercased.
    - CI exports never put a value inside the script text. Inputs and secrets reach the script only through `env:`, which is the injection-safe pattern.
    - GitHub export is refused when any runbook text contains `${{`. Azure DevOps export is refused when it contains `${{`, `$(` or `$[`. The message names the step or field.
    - **`#Requires` only when needed.** The PowerShell export adds `#Requires -Version 7.3` and `$PSNativeCommandArgumentPassing = 'Standard'` **only** when some literal or default contains `"`, because Windows PowerShell 5.1 strips embedded quotes when calling native programs. Without a `"`, neither line is written, and the script runs on Windows PowerShell 5.1. A round-trip test runs it under `powershell.exe` 5.1 to prove that.
    - **cmd metacharacters** (user decision). On Windows, PowerShell starts `az` through `az.cmd`, and pac through `pac.cmd` when it is MSI-installed. cmd re-reads the arguments, so `&`, `|`, `<`, `>` and `^` can split a command, and `%NAME%` can expand.
      - **Which targets:** PowerShell export only.
        - bash on Windows runs in Git Bash, where the az MSI's `wbin/az` is a bash script that calls `python.exe` directly (checked on this machine), so no cmd is involved.
        - The GitHub Actions and Azure DevOps exports run on `ubuntu-latest`.
        - bash and CI previews get no such warning.
      - **What triggers it:** each literal argv element or variable default containing any of `& | < > ^ %`.
      - **The warning:** one line per affected value, in the order found: variable defaults first (file order), then steps. "contains" lists each distinct metacharacter by first appearance, separated by spaces. For example: ``Step 2 (Tag it): `a&b` contains &. On Windows, az runs through az.cmd, which can split or change this value.`` A default reads ``Variable rg (Resource group): the default `x%y` contains %. …``, and pac says `pac.cmd`.
      - **Saving is still allowed.** The warning shows above the preview and is not written into the file.
      - Values you type at run time can hit the same problem. The README's known limitations say so.
21. **Save and open dialogs** run in Rust (`tauri_plugin_dialog::DialogExt`, `blocking_save_file` / `blocking_pick_file`, inside `spawn_blocking`).
    - In fake mode (`BRIDGE_FAKE_RUNNER=1`), `save_export` writes to `<BRIDGE_HOME>/exports/<slug>.<ext>` without a dialog, so e2e can read the file.
    - `import_runbook` without a dialog is not needed by e2e. The pure `store::import_file(path)` is unit-tested.
22. **Delete a runbook** is not in the spec and not built. Files can be removed from the folder.

## File map

| File | Status | Responsibility |
|---|---|---|
| `src-tauri/Cargo.toml` | modify | `indexmap` (serde), `tauri-plugin-dialog` |
| `src-tauri/src/runbooks/mod.rs` | create | types, `Part`, `parts`, `validate`, `slugify`, `valid_slug`, `RESERVED` |
| `src-tauri/src/runbooks/inspect.rs` | create | `inspect` (command id, risk, secret placement against the catalog, warnings) |
| `src-tauri/src/runbooks/store.rs` | create | `RunbookStore`: `list`, `get`, `create` (template text), `save` (validated text, exact bytes), `import_file` (verbatim copy) |
| `src-tauri/src/runbooks/export.rs` | create | `Target`, `bash_word`, `ps_word`, `yaml_str`, `cmd_warnings`, `export` → `ExportPreview` |
| `package.json`, `pnpm-lock.yaml` | modify | `"yaml": "2.9.1"` (exact) |
| `tests/fixtures/runbooks/commented.yaml` | create | hand-commented runbook for the in-place edit tests |
| `src-tauri/src/lib.rs` | modify | `pub mod runbooks`, dialog plugin, `AppState.runbooks`, handlers |
| `src-tauri/src/ipc.rs` | modify | runbook commands, `RunbookTag` on `run_command` |
| `tests/fixtures/runbooks/rotate.yaml` | create | the spec's example file |
| `tests/fixtures/runbooks/tricky.yaml` | create | quoting torture runbook |
| `tests/fixtures/runbooks/export/tricky.{ps1,sh,github.yml,azure-pipelines.yml}` | create | blessed goldens |
| `tests/fixtures/runbooks/e2e-two-steps.sh` | create | e2e golden |
| `src/lib/schema.ts` | modify | runbook type mirrors |
| `src/lib/ipc.ts` | modify | runbook wrappers, `runCommand(…, runbook)` |
| `src/features/runbooks/placeholders.ts` (+test) | create | `parts`, `substitute`, `stepBuilt`, `variableNameFor` |
| `src/features/runbooks/capture.ts` (+test) | create | `captureFromForm`, `captureFromHistory`, `planCapture` |
| `src/features/runbooks/yamlEdit.ts` (+test) | create | in-place text edits: `addStep`, `moveStep`, `renameStep`, `deleteStep`, `setStopOnFailure`, `makeVariable`, `variableCandidates` |
| `src/features/runbooks/store.ts` (+test) | create | `useRunbook` (queued `applyEdit` on text) |
| `src/features/runbooks/run.ts` (+test) | create | `runStep`, `runAll`, `stopRunAll` |
| `src/features/runbooks/search.ts` (+test) | create | `searchRunbooks` |
| `src/features/runbooks/AddToRunbookDialog.tsx` (+test) | create | picker: an existing runbook, or "New runbook…" |
| `src/features/runbooks/RunbookView.tsx` (+test) | create | header, variable panel, steps, run-all, export |
| `src/features/runbooks/VariablePanel.tsx` | create | variables as `Field`s |
| `src/features/runbooks/MakeVariableDialog.tsx` | create | rule 15 |
| `src/features/runbooks/RunAllDialog.tsx` | create | rule 19 |
| `src/features/runbooks/ExportDialog.tsx` (+test) | create | target picker, preview, cmd warnings, Save… |
| `src/features/guardrails/gateAndRun.ts` (+test) | create | the gate, extracted from `runCurrentCommand` |
| `src/features/guardrails/ConfirmDialog.tsx` | modify | preview `confirm.built`, pass `runbook` |
| `src/lib/store.ts` | modify | `Confirm.typeName` gains `built`, `runbook?` |
| `src/features/terminal/runInTerminal.ts` (+test) | modify | `Promise<boolean>`, `afterExit(code)`, `runbook` |
| `src/features/form/CommandForm.tsx` (+test) | modify | use `gateAndRun`, "Add to runbook" button |
| `src/features/form/Field.tsx` | modify | optional `label`, `commandId?: string \| null` |
| `src/features/form/ResolverInput.tsx`, `useResolver.ts` | modify | `commandId: string \| null` |
| `src/features/form/FormPane.tsx` | modify | show `RunbookView` when a runbook is open |
| `src/features/palette/Palette.tsx` (+test) | modify | Runbooks tab, Import…, Alt+Enter capture, runbook tag on history rows |
| `src/App.tsx` | modify | mount `AddToRunbookDialog` |
| `src/styles/tokens.test.ts` | modify | new pairs, if any |
| `e2e/app.ts` | modify | expose `home` |
| `e2e/runbooks.spec.ts` | create | capture, run, export flow |
| `README.md` | modify | "Runbooks" section, with known limitations (cmd metacharacters, PowerShell versions) |

## Dependency graph

1 → 2 → 4. 1 → 3 → 4. 4 → 5 (types) → 6 → 7 → 8 → 9 → 10 → 11.
- Task 5's pure modules (including `yamlEdit.ts` and the `yaml@2.9.1` install) only need Task 4's TS types, so 5 can start once 4 lands.
- Task 2 must land before 5, because 5's save contract (text in, `LoadedRunbook.text` out) is defined there.
- Task 3's `ExportPreview` (with warnings) is consumed by Task 4's IPC and Task 10's dialog.

| Task | Model tier |
|---|---|
| 1. Runbook model, placeholders and validation (Rust) | sonnet |
| 2. Catalog inspection and the runbook store (Rust) | sonnet |
| 3. Exporters with goldens and shell round trips (Rust) | opus |
| 4. IPC, dialogs, history tag and TS mirrors | sonnet |
| 5. Placeholders, capture and in-place YAML edits (pure TS) | sonnet |
| 6. Shared gate, confirm preview and runInTerminal changes | sonnet |
| 7. Capture UI: Add to runbook from form and history | sonnet |
| 8. Runbook view, variable panel, make-variable | opus |
| 9. Run a step, run all | opus |
| 10. Palette Runbooks tab, import and export dialog | sonnet |
| 11. E2E and README | sonnet |

---

### Task 1: Runbook model, placeholders and validation (Rust) — model tier: sonnet

**Files:**
- Modify: `src-tauri/Cargo.toml` (add `indexmap = { version = "2", features = ["serde"] }`)
- Create: `src-tauri/src/runbooks/mod.rs` (add `pub mod runbooks;` to `lib.rs`)
- Create: `tests/fixtures/runbooks/rotate.yaml` (the spec's example, verbatim)

**Interfaces:**
- Produces:
  - `pub struct Variable { label: Option<String>, default: Option<String>, secret: bool /* serde default false, skip if false */, resolver: Option<String> }`, with `#[serde(deny_unknown_fields, rename_all = "camelCase")]`.
  - `pub struct Step { title: String, argv: Vec<String>, stop_on_failure: bool /* default true, skip_serializing_if is true */ }`, camelCase, `deny_unknown_fields`.
  - `pub struct RunbookFile { name: String, description: Option<String>, variables: IndexMap<String, Variable> /* default */, steps: Vec<Step> /* default */ }`, camelCase, `deny_unknown_fields`, deriving `Serialize, Deserialize, Clone, Debug, PartialEq`.
  - `pub enum Part { Lit(String), Var(String) }`
  - `pub fn parts(element: &str) -> Result<Vec<Part>, String>`: adjacent literals are merged, `$${` becomes a literal `${`, and an empty element is `[Lit("")]`.
  - `pub fn validate(rb: &RunbookFile) -> Result<(), String>`: every rule that needs no catalog (rulings 1, 2, 4, and secret-default refusal). The first error wins, and its text starts with "Step N: " or "Variable x: " when it has a location.
  - `pub fn parse_yaml(text: &str) -> Result<RunbookFile, String>`: serde, then `validate`.
  - `pub fn slugify(name: &str) -> String`, `pub fn valid_slug(s: &str) -> bool`
  - `pub const RESERVED: &[&str]` (ruling 1)

- [ ] **Step 1: Write the failing tests** in a `#[cfg(test)] mod tests` in `runbooks/mod.rs`:

```rust
#[test]
fn the_spec_example_parses_in_order() {
    let rb = parse_yaml(include_str!("../../../tests/fixtures/runbooks/rotate.yaml")).unwrap();
    assert_eq!(rb.variables.keys().collect::<Vec<_>>(), ["vault", "name", "value"]);
    assert!(rb.steps[0].stop_on_failure);
    assert!(!rb.steps[1].stop_on_failure);
}

#[test]
fn parts_split_literals_and_vars() {
    assert_eq!(parts("--tags=env=${env}").unwrap(), vec![Part::Lit("--tags=env=".into()), Part::Var("env".into())]);
    assert_eq!(parts("${a}${b}").unwrap(), vec![Part::Var("a".into()), Part::Var("b".into())]);
    assert_eq!(parts("cost $${x}").unwrap(), vec![Part::Lit("cost ${x}".into())]);
    assert_eq!(parts("").unwrap(), vec![Part::Lit(String::new())]);
    assert!(parts("${open").is_err());
    assert!(parts("${Bad}").is_err());
}

#[test]
fn a_secret_variable_with_a_default_is_refused() { /* value: {secret: true, default: x} → Err containing "Variable value: a secret can't have a default." */ }

#[test]
fn placeholders_cannot_change_the_command_path() {
    // ["az", "${grp}", "delete"] and ["${cli}", "group", "list"] → Err "Step 1: a variable can't be part of the command path."
}

#[test]
fn placeholders_in_flag_names_are_refused_but_after_equals_is_fine() {
    // "--${f}" → Err "Step 1: a variable can't be part of a flag name."; "--tags=env=${env}" → Ok
}

#[test]
fn undeclared_reserved_and_badly_named_variables_are_refused() {
    // "${nope}" undeclared → "Step 1: ${nope} isn't a declared variable."
    // variable "path" → "Variable path: this name is reserved. Pick another."
    // variable "Vault" → "Variable Vault: use lowercase letters, digits and _ (start with a letter)."
}

#[test]
fn a_secret_variable_must_be_a_secret_flags_value() {
    // value secret; step ["az","keyvault","secret","set","--name","${value}"] → Err
    // "Step 1: ${value} is secret, so it can only be the value of a secret flag such as --password."
    // ["az","keyvault","secret","set","--value","${value}"] and "--value=${value}" → Ok
    // "--value", "x${value}" (not the entire value) → Err (same message)
}

#[test]
fn multi_line_names_titles_labels_and_defaults_are_refused() { /* each → Err "... must be one line of at most 200 characters." */ }

#[test]
fn argv_must_start_with_a_known_cli() { /* ["kubectl","get"] → "Step 1: only az and pac commands can run from Bridge."; [] → same */ }

#[test]
fn slugs() {
    assert_eq!(slugify("Rotate a Key Vault secret!"), "rotate-a-key-vault-secret");
    assert_eq!(slugify("  ***  "), "runbook");
    assert_eq!(slugify(&"x".repeat(80)).len(), 60);
    assert!(valid_slug("rotate-1"));
    for bad in ["", "../x", "A", "-x", "a/b", "a.b", &"a".repeat(61)] { assert!(!valid_slug(bad), "{bad}"); }
}
```

The secret-placement check in this task uses `crate::redact::redact(&argv, None)` (the heuristic). Task 2 repeats it with the catalog schema.

- [ ] **Step 2: Run them to verify they fail.** Run: `cargo test --manifest-path src-tauri/Cargo.toml runbooks::`. Expected: compile errors (the module is empty).
- [ ] **Step 3: Implement** the types and functions above.
  - Command path tokens are `argv[1..]` up to the first element starting with `-` (as in `guardrails::id_from_argv`).
  - A flag element is an element starting with `-` that is not a placeholder-only element.
  - Secret placement compares `redact(&argv, None)` with argv element by element. An element that redact changed must be exactly `${s}` or `<flag>=${s}`, with `s` a secret variable. An element that holds a secret var and that redact did **not** change is refused.
- [ ] **Step 4: Run the tests.** Same command. Expected: PASS. Then clippy, clean.
- [ ] **Step 5: Commit.** `git add src-tauri/Cargo.toml src-tauri/Cargo.lock src-tauri/src/lib.rs src-tauri/src/runbooks/mod.rs tests/fixtures/runbooks/rotate.yaml` → `git commit -m "feat(runbooks): file format, placeholders and validation"`

---

### Task 2: Catalog inspection and the runbook store (Rust) — model tier: sonnet

**Files:**
- Create: `src-tauri/src/runbooks/inspect.rs`, `src-tauri/src/runbooks/store.rs`

**Interfaces:**
- Consumes: Task 1; `guardrails::{path_is_clean, effective_risk}`; `redact::redact`; `catalog::schema::{CommandSchema, Risk}`; `catalog::cache::now_ms`.
- Produces:
  - `pub struct StepInfo { command_id: Option<String>, risk: Risk }` (camelCase, Serialize)
  - `pub fn inspect(rb: &RunbookFile, command: &dyn Fn(&str) -> Option<CommandSchema>) -> Result<(Vec<StepInfo>, Vec<String>), String>`: refusals (rulings 3 and 11), then warnings (ruling 10).
  - `pub struct LoadedRunbook { slug: String, text: String, runbook: RunbookFile, steps: Vec<StepInfo>, warnings: Vec<String>, modified: u64 }` (camelCase). `text` is the file's exact content. The UI edits it in place (ruling 6), and `runbook` is its parsed view, used for display only.
  - `pub struct RunbookSummary { slug, name, description: Option<String>, step_count: usize, has_high_risk: bool }`
  - `pub struct RunbookList { runbooks: Vec<RunbookSummary>, skipped: Vec<String> }`, sorted by name, ignoring case.
  - `pub struct RunbookStore { dir: PathBuf }`, with:
    - `new(dir)`
    - `list(&self, command) -> RunbookList`
    - `get(&self, slug, command) -> AppResult<LoadedRunbook>`
    - `create(&self, name: &str, command) -> AppResult<LoadedRunbook>`: writes the ruling-6 template (`name: '<name>'\nsteps: []\n`) at once.
    - `save(&self, slug, text: &str, expected_modified: u64, command) -> AppResult<LoadedRunbook>`:
      - It refuses text over 1 MiB.
      - It runs `parse_yaml(text)` (serde + `validate`), then `inspect`, then the stale check.
      - It then writes **`text` byte for byte**, atomically. It never re-serializes.
      - Any refusal leaves the file untouched.
    - `import_file(&self, path: &Path, command) -> AppResult<LoadedRunbook>`: at most 1 MiB, slug from the `name` field. It runs the same checks, then copies the bytes unchanged.
  - An invalid slug, or a refused file, is `AppError::Invalid(message)`. A missing slug is `AppError::NotFound`.

- [ ] **Step 1: Write the failing tests** (`inspect.rs` and `store.rs` test modules). Build schemas with a helper like `ipc.rs`'s `cmd(id, risk)` and add params with names or aliases where a test needs them:

```rust
#[test]
fn steps_get_their_catalog_id_and_risk() {
    // catalog: "az group list" Low, "az group delete" High
    // steps: ["az","group","list","-o","json"], ["az","group","delete","--name","${g}"], ["az","widget","purge"]
    // → command ids Some("az group list"), Some("az group delete"), None; risks Low, High, High (unknown: every word counts)
}

#[test]
fn a_literal_secret_value_is_refused() {
    // schema "az demo set" with param --admin-pass secret:true (not caught by the heuristic)
    // ["az","demo","set","--admin-pass","hunter2"] → Err "Step 1: make the value of --admin-pass a secret variable."
    // ["az","demo","set","--admin-pass","${p}"] with p secret → Ok
}

#[test]
fn a_flag_inside_the_path_is_refused() { /* ["az","--debug","group","list"] → "Step 1: put the command path before any flags." */ }

#[test]
fn unknown_commands_and_flags_warn_but_load() {
    // ["az","nope","thing"] → warning "Step 1: az nope thing isn't in the az catalog."
    // ["az","group","list","--bogus","1","-o","json","--query","[]"] → exactly one warning "Step 1: --bogus isn't a flag of az group list."
}

#[test]
fn create_writes_the_template_and_avoids_taken_slugs() {
    let dir = tempfile::tempdir().unwrap();
    let store = RunbookStore::new(dir.path().to_path_buf());
    let a = store.create("Rotate secrets", &|_| None).unwrap();
    assert_eq!(a.slug, "rotate-secrets");
    assert_eq!(std::fs::read_to_string(dir.path().join("rotate-secrets.yaml")).unwrap(), "name: 'Rotate secrets'\nsteps: []\n");
    assert_eq!(store.create("Rotate secrets", &|_| None).unwrap().slug, "rotate-secrets-2");
    assert!(std::fs::read_dir(dir.path()).unwrap().flatten().all(|e| !e.file_name().to_string_lossy().ends_with(".tmp")));
}

#[test]
fn save_writes_the_exact_text_comments_and_all() {
    let dir = tempfile::tempdir().unwrap();
    let store = RunbookStore::new(dir.path().to_path_buf());
    let a = store.create("X", &|_| None).unwrap();
    let text = "# Owned by ops.\nname: X # inline\nsteps:\n  # first\n  - title: List\n    argv: [ \"az\", \"group\", \"list\" ]\n";
    let saved = store.save(&a.slug, text, a.modified, &|_| None).unwrap();
    assert_eq!(std::fs::read_to_string(dir.path().join("x.yaml")).unwrap(), text);
    assert_eq!(saved.text, text);
    assert_eq!(saved.runbook.steps[0].title, "List");
}

#[test]
fn save_refuses_invalid_text_and_leaves_the_file_alone() {
    // "name: X\nvariables:\n  p: { secret: true, default: x }\nsteps: []\n" → Err(Invalid(..."a secret can't have a default."))
    // "name: [" → Err(Invalid(..)); in both cases the file still equals the template.
}

#[test]
fn save_refuses_a_stale_file() {
    // get → modified m; rewrite file externally (bump mtime: write then set_modified(+2s) via File::set_modified);
    // save(slug, text, m) → Err(Invalid("This runbook changed on disk. Reopen it to see the changes.")), and the external content is kept
}

#[test]
fn list_skips_malformed_files_with_a_reason() { /* good.yaml + bad.yaml("name: [") + secret-default.yaml → 1 runbook, 2 skipped starting "bad.yaml: " and "secret-default.yaml: " */ }

#[test]
fn slugs_are_checked_before_the_disk() { /* get("../etc") and save("A", ..) → Err(Invalid) without creating files */ }

#[test]
fn import_copies_valid_files_and_refuses_invalid_ones() {
    // import rotate.yaml fixture → slug "rotate-a-key-vault-secret", copy is byte-identical to the fixture; importing again → "-2"
    // import a 2 MiB file → Err "This file is too big to be a runbook (over 1 MB)."
    // import a secret-default file → Err with the Task 1 message, and nothing copied
}
```

- [ ] **Step 2: Run them to verify they fail.** `cargo test --manifest-path src-tauri/Cargo.toml runbooks::`. Expected: compile errors.
- [ ] **Step 3: Implement.**
  - Atomic write: `create_dir_all(dir)`, write `<slug>.yaml.tmp`, then `std::fs::rename` over the target. On Windows, `std::fs::rename` replaces an existing file.
  - `modified` is `metadata.modified()` as ms since the epoch.
  - `create` and `import_file` pick a free slug with `-2`, `-3` and so on.
  - Nothing in the store calls `serde_yaml::to_string`. Text in, text out.
  - The template's name is quoted with the same rule as Task 3's `yaml_str`. If Task 3 hasn't landed, put a private copy here and replace it later.
- [ ] **Step 4: Run the tests.** Expected: PASS. Clippy clean.
- [ ] **Step 5: Commit.** `git commit -m "feat(runbooks): catalog inspection, atomic store and import"`

---

### Task 3: Exporters with goldens and shell round trips (Rust) — model tier: opus

**Files:**
- Create: `src-tauri/src/runbooks/export.rs`
- Create: `tests/fixtures/runbooks/tricky.yaml` and the four goldens under `tests/fixtures/runbooks/export/`

**Interfaces:**
- Consumes: Task 1 (`RunbookFile`, `parts`, `Part`).
- Produces:
  - `pub enum Target { PowerShell, Bash, GitHubActions, AzureDevOps }`, serde `rename_all = "camelCase"` (`powerShell`, `bash`, `gitHubActions`, `azureDevOps`).
  - `impl Target { pub fn extension(&self) -> &'static str }`: `ps1`, `sh`, `github.yml`, `azure-pipelines.yml`.
  - `pub fn bash_word(parts: &[Part]) -> String`
  - `pub fn ps_word(parts: &[Part]) -> String`
  - `pub fn yaml_str(s: &str) -> String`
  - `#[derive(Serialize)] #[serde(rename_all = "camelCase")] pub struct ExportPreview { text: String, warnings: Vec<String> }`
  - `pub fn cmd_warnings(rb: &RunbookFile) -> Vec<String>` (ruling 20, exact text)
  - `pub fn export(rb: &RunbookFile, target: Target) -> Result<ExportPreview, String>`. `warnings` is `cmd_warnings(rb)` for `PowerShell` and empty for the other three.

**Fixed formats.** These are exact. The goldens pin them.
- **bash:**
  - The file starts with `#!/usr/bin/env bash`, then `# <name>`, the description lines as `# …`, and `# Exported from Bridge. Sign in first (az login / pac auth create).`.
  - Next comes `set -euo pipefail`, a blank line, and `# Variables. Set them in the environment to override the defaults.`.
  - Then one line per variable, in file order:
    - a variable with a default: `VAULT="${VAULT:-<bash-quoted default>}"`;
    - a variable without one: `: "${NAME:?Set NAME (<label>).}"`;
    - a secret: `: "${VALUE:?Set VALUE (<label>). It is a secret, so it has no default.}"`.
  - Each step is a blank line, `# Step N: <title>`, then the command words joined by spaces. A step with `stopOnFailure: false` ends with ` || true`.
- **bash_word:**
  - A single `Lit` matching `^[A-Za-z0-9_@%+=:,./-]+$` stays bare.
  - Any other `Lit` is single-quoted, with `'` written as `'\''`.
  - A `Var(x)` is `"${X}"`.
  - Parts are concatenated without spaces.
- **PowerShell:**
  - The header is the same text with `#` comments.
  - Then, only if some literal or default contains `"`, `#Requires -Version 7.3` (ruling 20). Otherwise the script targets Windows PowerShell 5.1 and uses nothing newer than 5.0 (`::new`, `[Parameter(Mandatory)]`).
  - Next is `param(` with one line per non-secret variable: `[string]$vault = '<default>'`, or `[Parameter(Mandatory)][string]$name`, joined by `,`, then `)`. `param` is left out when there are no non-secret variables.
  - Then `$ErrorActionPreference = 'Stop'`, and `$PSNativeCommandArgumentPassing = 'Standard'` under the same condition as `#Requires`.
  - Each secret variable gets these lines:
    ```
    $value = $env:VALUE
    if (-not $value) { $value = [System.Net.NetworkCredential]::new('', (Read-Host -AsSecureString '<label>')).Password }
    ```
  - Each step is a blank line, `# Step N: <title>`, and the command. A stop-on-failure step is followed by `if ($LASTEXITCODE -ne 0) { throw 'Step N failed: <title>' }`. Any other step is wrapped as `try { <command> } catch { Write-Warning $_ }`.
- **ps_word:**
  - A single `Lit` stays bare when it matches `^[A-Za-z0-9_\-./:=+%\\]+$` and either doesn't start with `-` or matches `^--?[A-Za-z][A-Za-z0-9-]*$`.
  - Any other `Lit` is single-quoted, doubling `'` and each of U+2018, U+2019, U+201A and U+201B.
  - A lone `Var(x)` is `$x`.
  - A mixed word is `(` + parts joined with ` + ` + `)`, for example `('--tags=env=' + $env)`.
- **GitHub Actions:**
  - Header comments, then `name: <yaml_str(name)>`.
  - Then `on:` / `workflow_dispatch:` with `inputs:`. Each input is `description: <yaml_str(label)>`, `required: true|false`, and `default: <yaml_str>` when the variable has a default. With no inputs it is `workflow_dispatch: {}`.
  - Then `jobs:` / `run:` / `runs-on: ubuntu-latest` / `steps:`. Each step has:
    - `name`;
    - `shell: bash`;
    - `env:` with only the variables that step uses, as `VAULT: ${{ inputs.vault }}` or `VALUE: ${{ secrets.VALUE }}`;
    - `continue-on-error: true` when `stopOnFailure` is false;
    - `run: |`, followed by the bash command line indented 10 spaces. Every physical line is indented, including lines inside a multi-line literal.
- **Azure DevOps:**
  - Header comments, `trigger: none`, and `pool:` / `vmImage: ubuntu-latest`.
  - Then `parameters:` with one entry per non-secret variable: `- name`, `displayName`, `type: string`, and `default` when set. It is left out when there are none.
  - Then `steps:`. Each step is `- bash: |` with `set -euo pipefail` and the command line, then `displayName`, then `env:` (`VAULT: ${{ parameters.vault }}` or `VALUE: $(VALUE)`), then `continueOnError: true` when `stopOnFailure` is false.
- **yaml_str:** always single-quoted, with `'` written as `''`. Inputs are single-line by ruling 4.
- **Refusals** (ruling 20):
  - "GitHub Actions can't export this runbook: Step 2 contains ${{, which GitHub would evaluate.";
  - Azure DevOps, with the same shape, for `${{`, `$(` and `$[`.

  The check covers the name, the description, titles, labels, defaults and literals.

- [ ] **Step 1: Write the fixture** `tests/fixtures/runbooks/tricky.yaml`:

```yaml
name: Tricky quoting
description: |-
  Every hard case.
  Second line.
variables:
  rg: { label: Resource group, default: "rg with spaces" }
  env: { label: Environment }
  pw: { label: Admin password, secret: true }
steps:
  - title: Spaces, quotes and dollars
    argv: ["az", "group", "show", "--name", "${rg}", "--query", "[?name=='it''s'].\"id\"", "--tags", "$HOME", "`whoami`", "100%"]
  - title: Newline, smart quotes and a leading dash
    argv: ["az", "tag", "create", "--tag-name", "line1\nline2", "--value", "‘smart’ “dq”", "--x", "-leading", "--tags=env=${env}", "--empty", ""]
    stopOnFailure: false
  - title: Secret
    argv: ["az", "vm", "user", "update", "--password", "${pw}"]
```

- [ ] **Step 2: Write the failing tests:**

```rust
#[test] fn bash_words() {
    use Part::*;
    assert_eq!(bash_word(&[Lit("--name".into())]), "--name");
    assert_eq!(bash_word(&[Lit("it's".into())]), r"'it'\''s'");
    assert_eq!(bash_word(&[Lit("$HOME".into())]), "'$HOME'");
    assert_eq!(bash_word(&[Lit(String::new())]), "''");
    assert_eq!(bash_word(&[Lit("--tags=env=".into()), Var("env".into())]), r#"--tags=env="${ENV}""#);
}
#[test] fn ps_words() {
    use Part::*;
    assert_eq!(ps_word(&[Lit("--name".into())]), "--name");
    assert_eq!(ps_word(&[Lit("-leading".into())]), "'-leading'");
    assert_eq!(ps_word(&[Lit("--%".into())]), "'--%'");
    assert_eq!(ps_word(&[Lit("‘smart’".into())]), "'‘‘smart’’'");
    assert_eq!(ps_word(&[Var("rg".into())]), "$rg");
    assert_eq!(ps_word(&[Lit("--tags=env=".into()), Var("env".into())]), "('--tags=env=' + $env)");
}
#[test] fn yaml_strings() { assert_eq!(yaml_str("it's"), "'it''s'"); }
#[test] fn requires_7_3_only_when_a_value_has_a_double_quote() {
    let plain = parse_yaml("name: P\nsteps:\n  - title: T\n    argv: [ \"az\", \"group\", \"list\", \"--query\", \"[].name\" ]\n").unwrap();
    let text = export(&plain, Target::PowerShell).unwrap().text;
    assert!(!text.contains("#Requires"));
    assert!(!text.contains("PSNativeCommandArgumentPassing"));
    let quoted = parse_yaml("name: Q\nsteps:\n  - title: T\n    argv: [ \"az\", \"group\", \"list\", \"--query\", \"[?name=='a'].\\\"id\\\"\" ]\n").unwrap();
    let text = export(&quoted, Target::PowerShell).unwrap().text;
    assert!(text.contains("#Requires -Version 7.3\n"));
    assert!(text.contains("$PSNativeCommandArgumentPassing = 'Standard'\n"));
}
#[test] fn cmd_metacharacters_warn_on_powershell_only() {
    let rb = parse_yaml(concat!(
        "name: M\nvariables:\n  rg: { label: Resource group, default: \"x%y\" }\nsteps:\n",
        "  - title: Safe\n    argv: [ \"az\", \"group\", \"list\" ]\n",
        "  - title: Tag it\n    argv: [ \"az\", \"tag\", \"create\", \"--tag-name\", \"a&b\", \"--value\", \"c|d<e>f^g\" ]\n",
        "  - title: Env\n    argv: [ \"pac\", \"env\", \"list\", \"--filter\", \"100%\" ]\n",
    )).unwrap();
    assert_eq!(cmd_warnings(&rb), vec![
        "Variable rg (Resource group): the default `x%y` contains %. On Windows, az runs through az.cmd, which can split or change this value.".to_string(),
        "Step 2 (Tag it): `a&b` contains &. On Windows, az runs through az.cmd, which can split or change this value.".to_string(),
        "Step 2 (Tag it): `c|d<e>f^g` contains | < > ^. On Windows, az runs through az.cmd, which can split or change this value.".to_string(),
        "Step 3 (Env): `100%` contains %. On Windows, pac runs through pac.cmd, which can split or change this value.".to_string(),
    ]);
    assert_eq!(export(&rb, Target::PowerShell).unwrap().warnings.len(), 4);
    for t in [Target::Bash, Target::GitHubActions, Target::AzureDevOps] {
        assert!(export(&rb, t).unwrap().warnings.is_empty());
    }
    // The warning text is never written into the script itself.
    assert!(!export(&rb, Target::PowerShell).unwrap().text.contains("az.cmd"));
}
#[test] fn ci_exports_refuse_template_syntax() { /* a literal "${{ x }}" → both refuse; "$(x)" → ADO refuses, GitHub ok */ }
#[test] fn exports_match_the_goldens() {
    // For each target: export(tricky).text == read(tests/fixtures/runbooks/export/tricky.<ext>).
    // With BRIDGE_BLESS=1 the test writes the golden instead and passes. Review the blessed files by hand before committing.
}
#[test] fn bash_export_round_trips_every_argv() {
    // run_bash(script, env {RG: unset (use the default), ENV: "prod", PW: "p@ss 'x'"}) → the az calls, as argv lists,
    // equal each step's argv with placeholders substituted (rg = "rg with spaces").
}
#[test] fn powershell_export_round_trips_every_argv() { /* same through powershell.exe, with -env prod and $env:PW */ }
#[test] fn a_script_without_double_quotes_runs_on_windows_powershell_5_1() {
    // A copy of tricky.yaml with the `\"id\"` literal replaced by `id`, so no #Requires line.
    // run_ps through powershell.exe ONLY (never pwsh; skip on non-Windows). Prepend
    // `if ($PSVersionTable.PSVersion.Major -ne 5) { exit 99 }` to the -Command string, so the test proves it ran on 5.1.
    // The round trip must match, as above.
}
#[test] fn github_and_ado_exports_round_trip_through_bash() {
    // serde_yaml-parse the export. For each step take the `run`/`bash` script and the `env` map, replace
    // `${{ inputs.x }}`/`${{ parameters.x }}`/`${{ secrets.X }}`/`$(X)` with test values, and run through run_bash.
    // Also assert: inputs/parameters match the variables (required iff no default), and no secret value or
    // default appears inside any script text.
}
```

Test helpers live in the test module:
- **`run_bash(script, env) -> Option<Vec<Vec<String>>>`:**
  - On Windows it uses `%ProgramFiles%\Git\bin\bash.exe`. Never `System32\bash.exe`, which is WSL. Elsewhere it uses `/bin/bash`. When neither exists it returns `None`, and the test prints `skipped: no bash` and returns.
  - It writes the script to a temp file and runs `bash -c 'az(){ for a in "$@"; do printf "%s\0" "$a"; done; printf "\x1e\0"; }; pac(){ az "$@"; }; source "$1"' _ <file>`.
  - It splits stdout on `\0`, with `\x1e` ending each call.
- **`run_ps(script, args, env)`:**
  - It does the same through `powershell.exe -NoProfile -NonInteractive -Command`.
  - It first sets `[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)`, then defines `function az { foreach ($a in $args) { [Console]::Out.Write($a); [Console]::Out.Write([char]0) }; [Console]::Out.Write([char]30); [Console]::Out.Write([char]0) }`.
  - The script is written to a temp `.ps1` **with a BOM**.
  - It uses `pwsh` when found. Otherwise it uses `powershell.exe` and drops the `#Requires -Version 7.3` line first. The tricky fixture's `\"id\"` triggers that line, and the stub `az` is a PowerShell function, so 5.1's native-argument quote bug isn't exercised here.
  - The test skips on non-Windows when `pwsh` is missing.

- [ ] **Step 3: Run them to verify they fail.** `cargo test --manifest-path src-tauri/Cargo.toml runbooks::export`. Expected: compile errors.
- [ ] **Step 4: Implement** `export.rs` to the formats above.
- [ ] **Step 5: Bless and review.** Run `BRIDGE_BLESS=1 cargo test … runbooks::export::exports_match_the_goldens` (in PowerShell: `$env:BRIDGE_BLESS=1`), then unset it. Read all four goldens against the format rules above. The round-trip tests are the proof that the quoting is correct; the goldens only freeze the layout.
- [ ] **Step 6: Run all export tests.** Expected: PASS, with no "skipped" lines on this Windows machine (Git Bash and powershell.exe are present). Clippy clean.
- [ ] **Step 7: Commit.** `git commit -m "feat(runbooks): export to PowerShell, bash, GitHub Actions and Azure DevOps"`

---

### Task 4: IPC, dialogs, history tag and TS mirrors — model tier: sonnet

**Files:**
- Modify: `src-tauri/Cargo.toml` (`tauri-plugin-dialog = "2"`), `src-tauri/src/lib.rs`, `src-tauri/src/ipc.rs`
- Modify: `src/lib/schema.ts`, `src/lib/ipc.ts`

**Interfaces:**
- Consumes: Tasks 2 and 3.
- Produces (Rust, `ipc.rs`):
  - `AppState.runbooks: crate::runbooks::store::RunbookStore`, rooted at `paths::bridge_home().join("runbooks")`.
  - `#[derive(Deserialize, Serialize, Clone, Debug, PartialEq)] pub struct RunbookTag { pub name: String, pub step: u32 }`
  - `run_command(…, confirmation: Option<String>, runbook: Option<RunbookTag>)`: when present, insert `"runbook": {name (truncated to 200 chars), step}` into the context JSON before `build_entry`.
  - The commands below. Each passes `&|id| state.catalog.command(id)`. The file-touching ones run in `spawn_blocking`:
    - `list_runbooks() -> RunbookList`
    - `get_runbook(slug) -> AppResult<LoadedRunbook>`
    - `create_runbook(name) -> AppResult<LoadedRunbook>`
    - `save_runbook(slug, text: String, expected_modified: u64) -> AppResult<LoadedRunbook>`: the whole edited YAML text, validated and written byte for byte by `store.save`.
    - `export_runbook(slug, target: Target) -> AppResult<ExportPreview>`: the preview text plus its warnings. A refusal is `AppError::Invalid(msg)`.
    - `save_export(app, slug, target) -> AppResult<Option<String>>`:
      - Normally it opens the save dialog, with default name `<slug>.<ext>` and a filter by extension, and writes the file. `.ps1` files get a UTF-8 BOM. It returns the saved path, or `None` if you cancel.
      - In fake mode it writes `<bridge_home>/exports/<slug>.<ext>` and returns that path.
    - `import_runbook(app) -> AppResult<Option<LoadedRunbook>>`: opens the pick dialog (YAML filter `yaml`, `yml`), then calls `store.import_file`.
  - `lib.rs`: `.plugin(tauri_plugin_dialog::init())`, plus all seven commands in `generate_handler!`.
- Produces (TS):
  - **`schema.ts` mirrors:**
    - `RunbookVariable = { label?: string; default?: string; secret?: boolean; resolver?: string }`
    - `RunbookStep = { title: string; argv: string[]; stopOnFailure?: boolean }`. Absent means `true`.
    - `RunbookFile = { name: string; description?: string; variables: Record<string, RunbookVariable>; steps: RunbookStep[] }`
    - `StepInfo = { commandId: string | null; risk: Risk }`
    - `LoadedRunbook = { slug: string; text: string; runbook: RunbookFile; steps: StepInfo[]; warnings: string[]; modified: number }`
    - `ExportPreview = { text: string; warnings: string[] }`
    - `RunbookSummary = { slug: string; name: string; description?: string; stepCount: number; hasHighRisk: boolean }`
    - `RunbookList = { runbooks: RunbookSummary[]; skipped: string[] }`
    - `ExportTarget = "powerShell" | "bash" | "gitHubActions" | "azureDevOps"`
    - `RunbookTag = { name: string; step: number }`
  - **`ipc.ts`:**
    - `runCommand(runId, commandId, argv, cols, rows, confirmation = null, runbook: RunbookTag | null = null)`
    - `listRunbooks()`, `getRunbook(slug)`, `createRunbook(name)`
    - `saveRunbook(slug, text, expectedModified)`
    - `exportRunbook(slug, target)`, `saveExport(slug, target)`, `importRunbook()`

- [ ] **Step 1: Write the failing Rust tests** in `ipc.rs` tests:

```rust
#[test]
fn a_runbook_tag_lands_in_the_history_context() {
    // A pure helper used by run_command: `fn with_runbook(context: serde_json::Value, tag: Option<&RunbookTag>) -> serde_json::Value`.
    // with_runbook(json!({"contextName":"C"}), Some(&RunbookTag{name:"x".repeat(300), step:2}))["runbook"] == json!({"name": "x".repeat(200), "step": 2})
    // with_runbook(v, None) == v
}
#[test]
fn runbook_types_serialize_for_the_ui() {
    // A LoadedRunbook with one step (stop_on_failure false) serializes with keys slug, text, runbook.steps[0].stopOnFailure == false,
    // steps[0].commandId, steps[0].risk "high", modified. A default step omits stopOnFailure. Target::GitHubActions == "gitHubActions".
}
```

- [ ] **Step 2: Run them to verify they fail.** Expected: compile errors.
- [ ] **Step 3: Implement** the Rust side, then the TS mirrors and wrappers. `ipc.runCommand`'s existing callers keep compiling because the new argument has a default. Update `runInTerminal.test.ts`'s two `toHaveBeenCalledWith` assertions to expect a trailing `null`.
- [ ] **Step 4: Run all checks.** `cargo test`, clippy, `pnpm test`, `pnpm lint`, `pnpm typecheck`. Expected: all pass.
- [ ] **Step 5: Commit.** `git commit -m "feat(runbooks): IPC, native dialogs and the history runbook tag"`

---

### Task 5: Placeholders, capture and in-place YAML edits (pure TS) — model tier: sonnet

**Files:**
- Modify: `package.json`, `pnpm-lock.yaml`. Run `pnpm add yaml@2.9.1 --save-exact`, so the entry is `"yaml": "2.9.1"` with no `^`. (eemeli/yaml, ISC, no runtime dependencies. 2.9.1 was published 2026-09-11. The 3.0 line is still a prerelease.)
- Create: `src/features/runbooks/placeholders.ts`, `capture.ts`, `yamlEdit.ts`, each with a `.test.ts`
- Create: `tests/fixtures/runbooks/commented.yaml`

**Interfaces:**
- Consumes: Task 4 types; `buildCommand`, `BuiltCommand`, `ArgKind`, `FormValues` from `src/lib/argv.ts`; `friendlyLabel`; `validate`.
- Produces:
  - **`placeholders.ts`:**
    - `type Part = { lit: string } | { var: string }`
    - `parts(element: string): Part[]`: the same rules as Rust. It throws on a malformed element, which the backend has already refused.
    - `usedVariables(step: RunbookStep): string[]`
    - `substitute(step: RunbookStep, rb: RunbookFile, values: Record<string, string>): { argv: string[] } | { error: string }`
    - `stepBuilt(step: RunbookStep, rb: RunbookFile, values: Record<string, string>): BuiltCommand`: kinds are `program` / `path` / `flag` / `value`, and `secret` for any element holding a secret variable. Unfilled variables show as `${name}`, and secrets show as `••••`.
    - `variableNameFor(flag: string, rb: RunbookFile, def: RunbookVariable): string` (ruling 14)
  - **`capture.ts`:**
    - `type Capture = { title: string; argv: string[]; variables: Record<string, RunbookVariable> }`
    - `captureFromForm(command: CommandSchema, values: FormValues, asTable: boolean): Capture`
    - `captureFromHistory(entry: HistoryEntry, summary: string | null): Capture`
    - `planCapture(rb: RunbookFile, c: Capture): Capture`: renames clashing variables via `variableNameFor`, rewrites the argv to match, and drops variables `rb` already has identically. The result is what `addStep` writes.
    - `canCapture(command: CommandSchema, values: FormValues): boolean` (ruling 12)
  - **`yamlEdit.ts`:** all pure. Each function takes the file text and returns new file text. All go through one helper:
    ```ts
    const STRINGIFY = { lineWidth: 0 } as const;
    function edit(text: string, change: (doc: Document) => void): string {
      const doc = parseDocument(text);
      if (doc.errors.length) throw new Error(doc.errors[0]!.message);
      change(doc);
      const out = doc.toString(STRINGIFY);
      // The library writes LF; keep a CRLF file CRLF (ruling 6).
      return text.includes("\r\n") ? out.replace(/\r?\n/g, "\r\n") : out;
    }
    // yaml stores a comment above a collection's first item on the collection. Move it onto the item so it moves with it.
    function hoist(coll: YAMLSeq | YAMLMap): void {
      const first = coll.items[0] as { commentBefore?: string } | undefined;
      if (coll.commentBefore && first && !first.commentBefore) {
        first.commentBefore = coll.commentBefore;
        coll.commentBefore = undefined;
      }
    }
    ```
    - `addStep(text, plan: Capture): string`: appends a block-map step `{ title, argv }`, with `argv` a flow list of `QUOTE_DOUBLE` scalars. It adds `plan.variables` as flow maps, in order.
      - An empty flow `steps: []` or `variables: {}` gets `.flow = false` first.
      - A missing `variables` key is inserted before `steps`.
    - `moveStep(text, from, to)`: `hoist` + splice. Out of range is a no-op that returns `text` unchanged.
    - `renameStep(text, i, title)`: `setIn(["steps", i, "title"], title)`.
    - `deleteStep(text, i)`: `hoist` + splice. The step's own comments go with it.
    - `setStopOnFailure(text, i, on)`: `on` → `deleteIn([... "stopOnFailure"])`; `!on` → `setIn([... "stopOnFailure"], false)`.
    - `makeVariable(text, step, element, def: { name: string; label: string; resolver?: string; everywhere: boolean }): string`:
      - Every candidate element (see `variableCandidates`) equal to the clicked value, in the clicked step or in every step, becomes a `QUOTE_DOUBLE` `"${name}"`.
      - The variable `{ label, default: <old value>, resolver? }` is appended as a flow map.
    - `variableCandidates(rb: RunbookFile, step: number): number[]`: indexes of literal values that directly follow a flag element and contain no placeholder.

- [ ] **Step 1: Write the fixture** `tests/fixtures/runbooks/commented.yaml`. Copy it exactly, including the blank line before the last comment (see the note in Step 5):

```yaml
# Rotation runbook. Owned by the platform team.
name: Rotate a key vault secret # shown in the palette
description: Sets a new secret version and lists versions.

variables:
  # The production vault.
  vault: { label: Key vault, default: kv-contoso-prod, resolver: keyvault-name }
  value: { label: New value, secret: true } # never stored

steps:
  # Step A: writes the new version.
  - title: Set the new version
    argv: [ "az", "keyvault", "secret", "set", "--vault-name", "${vault}", "--name", "app-key", "--value", "${value}" ]
  # Step B: read-only check.
  - title: List versions # cheap
    argv: [ "az", "keyvault", "secret", "list-versions", "--vault-name", "${vault}", "--name", "app-key" ]
    stopOnFailure: false
  # Step C: tidy up.
  - title: Show the secret
    argv: [ "az", "keyvault", "secret", "show", "--vault-name", "${vault}", "--name", "app-key" ]

# End of file.
```

- [ ] **Step 2: Write the failing tests.**

`yamlEdit.test.ts` uses real code. It reads the fixture with `?raw`, as `parse.test.ts` does for its fixtures. Use `readFileSync` if `?raw` isn't configured.

```ts
import { parse } from "yaml";
import commented from "../../../tests/fixtures/runbooks/commented.yaml?raw";
import type { RunbookFile } from "../../lib/schema";
import { addStep, deleteStep, makeVariable, moveStep, renameStep, setStopOnFailure, variableCandidates } from "./yamlEdit";

const comments = (text: string) => text.split("\n").flatMap((l) => l.match(/#.*$/) ?? []);
const topKeys = (text: string) => Object.keys(parse(text) as object);
const stepKeys = (text: string) => (parse(text) as RunbookFile).steps.map((s) => Object.keys(s));
const titles = (text: string) => (parse(text) as RunbookFile).steps.map((s) => s.title);

// Git may check the fixture out with CRLF. Normalise to LF here; CRLF has its own test.
const lf = commented.replace(/\r\n/g, "\n");

test("an unchanged document round-trips byte for byte", () => {
  expect(moveStep(lf, 0, 0)).toBe(lf);
  expect(renameStep(lf, 0, "Set the new version")).toBe(lf);
});

test("a CRLF file stays CRLF", () => {
  const crlf = lf.replace(/\n/g, "\r\n");
  expect(renameStep(crlf, 0, "Set the new version")).toBe(crlf);
  expect(renameStep(crlf, 1, "Renamed")).not.toMatch(/[^\r]\n/);
});

test("a commented file keeps its comments and key order through every edit", () => {
  let t = moveStep(lf, 0, 2); // A to the end: B, C, A
  expect(titles(t)).toEqual(["List versions", "Show the secret", "Set the new version"]);
  expect(comments(t)).toEqual([
    "# Rotation runbook. Owned by the platform team.", "# shown in the palette", "# The production vault.", "# never stored",
    "# Step B: read-only check.", "# cheap", "# Step C: tidy up.", "# Step A: writes the new version.", "# End of file.",
  ]);

  t = renameStep(t, 0, "List every version");
  expect(t).toContain("  - title: List every version # cheap\n"); // the inline comment stays on its line

  t = setStopOnFailure(t, 0, true); // B: key removed
  t = setStopOnFailure(t, 2, false); // A: key added last
  expect(stepKeys(t)).toEqual([["title", "argv"], ["title", "argv"], ["title", "argv", "stopOnFailure"]]);

  t = makeVariable(t, 0, 7, { name: "secret_name", label: "Secret name", everywhere: true });
  expect(t).toContain('  secret_name: { label: Secret name, default: app-key }\n');
  expect((parse(t) as RunbookFile).steps.every((s) => s.argv.includes("${secret_name}") && !s.argv.includes("app-key"))).toBe(true);
  expect(t).toContain('"--name", "${secret_name}"'); // double-quoted like its neighbours, on the same line

  t = deleteStep(t, 1); // C goes, and its comment with it
  expect(titles(t)).toEqual(["List every version", "Set the new version"]);
  expect(comments(t)).toEqual([
    "# Rotation runbook. Owned by the platform team.", "# shown in the palette", "# The production vault.", "# never stored",
    "# Step B: read-only check.", "# cheap", "# Step A: writes the new version.", "# End of file.",
  ]);
  expect(topKeys(t)).toEqual(["name", "description", "variables", "steps"]);
  expect(Object.keys((parse(t) as RunbookFile).variables)).toEqual(["vault", "value", "secret_name"]);
  expect(t).toContain("\n\nvariables:\n"); // blank lines between sections are kept
});

test("moving the first step carries the comment above it", () => {
  const t = moveStep(lf, 0, 1);
  expect(t).toMatch(/# Step B: read-only check\.\n {2}- title: List versions[\s\S]*# Step A: writes the new version\.\n {2}- title: Set the new version/);
});

test("addStep writes block steps with a flow argv and turns empty flow collections into blocks", () => {
  const t = addStep("name: 'Ops'\nsteps: []\n", {
    title: "List resource groups",
    argv: ["az", "keyvault", "secret", "set", "--value", "${value}"],
    variables: { value: { label: "Value", secret: true } },
  });
  expect(t).toBe(
    "name: 'Ops'\n" +
      "variables:\n  value: { label: Value, secret: true }\n" +
      "steps:\n  - title: List resource groups\n" +
      '    argv: [ "az", "keyvault", "secret", "set", "--value", "${value}" ]\n',
  );
});

test("out-of-range edits leave the text alone", () => {
  expect(moveStep(lf, 5, 0)).toBe(lf);
});

test("only literal values after a flag are candidates", () => {
  const rb = parse(lf) as RunbookFile;
  expect(variableCandidates(rb, 0)).toEqual([7]); // "app-key"; not path tokens, flags or ${...}
});
```

`placeholders.test.ts` and `capture.test.ts` key assertions:

```ts
test("substitutes per element, never joining", () => {
  const rb = file({ vars: { rg: {}, env: {} } });
  expect(substitute({ title: "t", argv: ["az", "group", "show", "--name", "${rg}", "--tags=env=${env}"] }, rb, { rg: "a b", env: "p" }))
    .toEqual({ argv: ["az", "group", "show", "--name", "a b", "--tags=env=p"] });
});
test("an empty variable refuses with its label", () => { /* label "Resource group", value "" → { error: "Fill in Resource group." } */ });
test("a value that would read as a flag is refused", () => {
  // "--name", "${n}" with n = "--yes" → { error: "Secret name can't start with '-' here." } (label "Secret name")
  // n = "-5" → ok (a number); "--tags=env=${env}" with env "-x" → ok (not at the element start)
});
test("$${ stays a literal", () => { /* "cost $${x}" → "cost ${x}" */ });
test("stepBuilt masks secrets and shows unfilled names", () => { /* --value ${value} secret → kind "secret", "••••", never the value; unfilled → "${vault}" */ });

test("form capture turns secret params into secret variables", () => {
  // keyvault-secret-set fixture, values {--name: s, --vault-name: kv, --value: hunter2}
  // → argv [..., "--value", "${value}"], variables { value: { label: "Value", secret: true } }, title = schema.summary
  // JSON.stringify(capture) does not contain "hunter2"
});
test("form capture keeps -o json from the table switch", () => { /* asTable on group list → argv ends "-o","json" */ });
test("history capture turns *** into secret variables", () => { /* "--password","***" → "${password}"; "--client-secret=***" → "--client-secret=${client_secret}" */ });
test("planCapture reuses identical variables and renames clashes", () => {
  // rb has value:{label:"Value",secret:true}; same def → plan.variables is {} and argv keeps ${value}
  // rb has name:{label:"Name"}; capture introducing name:{secret:true} → plan.variables {name_2: …}, argv says ${name_2}
});
test("canCapture ignores missing secret params", () => { /* required --value empty, others filled → true; --name empty → false */ });
```

- [ ] **Step 3: Run them to verify they fail.** `pnpm test src/features/runbooks`. Expected: unresolved imports.
- [ ] **Step 4: Implement.**
  - **`substitute`:** an element counts as "starting with `-` here" only when its template's first part is a `var` and the substituted text starts with `-` but doesn't match `^-\d+(\.\d+)?$`.
  - **`yamlEdit`:**
    - Call `hoist` on `steps` before every step edit, and on `variables` before `makeVariable` and `addStep`.
    - New argv scalars are `const s = new Scalar(v); s.type = Scalar.QUOTE_DOUBLE`.
    - New variable maps come from `doc.createNode(def)` with `node.flow = true`.
    - Indexing uses the parsed `RunbookFile` for counting, and the Document for writing.
- [ ] **Step 5: Run the tests.** Expected: PASS. Lint and typecheck clean.
  - The yaml library writes a comment at the very end of a file after a blank line. The fixture already has that blank line, so it round-trips exactly.
  - Verified behaviour of yaml 2.9.1:
    - comments survive every edit above;
    - an unchanged document re-stringifies identically when it uses padded flow brackets;
    - unpadded `["az"]` is rewritten as `[ "az" ]` (ruling 6's one normalisation).
- [ ] **Step 6: Commit.** `git add package.json pnpm-lock.yaml tests/fixtures/runbooks/commented.yaml src/features/runbooks` → `git commit -m "feat(runbooks): placeholders, capture, and comment-preserving YAML edits"`

---

### Task 6: Shared gate, confirm preview and runInTerminal changes — model tier: sonnet

**Files:**
- Create: `src/features/guardrails/gateAndRun.ts`, `gateAndRun.test.ts`
- Modify: `src/lib/store.ts`, `src/features/guardrails/ConfirmDialog.tsx`, `src/features/form/CommandForm.tsx`, `src/features/terminal/runInTerminal.ts` (+ test), `src/features/guardrails/guardrails.test.tsx`

**Interfaces:**
- Consumes: Task 4 (`RunbookTag`, `ipc.runCommand(…, runbook)`).
- Produces:
  - `Confirm` `typeName` variant gains `built: BuiltCommand; runbook?: RunbookTag`. `repeat` gains `runbook?: RunbookTag`.
  - `runInTerminal(argv, display, opts: { commandId?; afterExit?: (code: number | null) => void; confirmation?; runbook?: RunbookTag }): Promise<boolean>`
  - `gateAndRun(req: { built: BuiltCommand; commandId: string | null; runbook?: RunbookTag; isCurrent: () => boolean; afterExit?: (code: number | null) => void }): Promise<GateOutcome>`. Here `type GateOutcome = "started" | "notStarted" | "repeat" | "typeName" | "stale" | { error: string }`.
    - It runs at once when a live repeat confirm matches `built.argv`.
    - Otherwise it calls `ipc.runGate` and re-checks `isCurrent()` and palette/modal state.
    - It then sets `confirm` for `repeat` and `typeName`, or calls `runInTerminal` and returns `"started"` or `"notStarted"`.
  - `runCurrentCommand` keeps its guards (command, palette, modal, running, typeName open, validation), then calls `gateAndRun` with an `isCurrent` that rebuilds the form argv, as today. A `{ error }` outcome sets `gateError`.

- [ ] **Step 1: Write the failing tests:**

```ts
// gateAndRun.test.ts (mock ipc.runGate and runInTerminal)
test("typeName stores the built preview and runbook tag", async () => {
  // gate typeName → useBridge.confirm has built.argv === req.built.argv and runbook {name:"R", step:2}
});
test("a stale request never runs", async () => { /* isCurrent() false after the gate → "stale", runInTerminal not called */ });
test("a matching repeat confirm runs without asking the gate again", async () => { /* … */ });

// runInTerminal.test.ts additions
test("resolves true when the run started and passes the runbook tag", async () => { /* runCommand called with …, null, {name:"R",step:1} */ });
test("resolves false while another run is running, and when runCommand rejects", async () => { /* … */ });
test("afterExit receives the exit code", () => { /* handleRunExit("r", 3, 1) → afterExit called with 3 */ });

// guardrails.test.tsx addition
test("the PROD dialog previews the confirm's own argv, not the form's", () => {
  // form holds az group list; confirm.built is az group delete --name rg-x → dialog shows "az group delete"
});
```

- [ ] **Step 2: Run them to verify they fail.**
- [ ] **Step 3: Implement.**
  - `ConfirmBody` renders `<Preview built={confirm.built} />` and passes `confirm.runbook` to `runInTerminal`.
  - Remove its `command`/`values`/`asTable` selectors.
  - `AzSegment` and `PacSegment` keep `afterExit: refresh`, which still type-checks.
- [ ] **Step 4: Run all checks.** `pnpm test`, `pnpm lint`, `pnpm typecheck`. The existing `CommandForm.test.tsx` and `guardrails.test.tsx` must pass unchanged, apart from the added test.
- [ ] **Step 5: Commit.** `git commit -m "refactor(guardrails): share the run gate; confirm previews its own argv"`

---

### Task 7: Capture UI: Add to runbook from form and history — model tier: sonnet

**Files:**
- Create: `src/features/runbooks/store.ts` (+ test), `src/features/runbooks/AddToRunbookDialog.tsx` (+ test)
- Modify: `src/features/form/CommandForm.tsx` (+ test), `src/features/palette/Palette.tsx` (+ test), `src/App.tsx`

**Interfaces:**
- Consumes: Task 5 (`captureFromForm`, `captureFromHistory`, `planCapture`, `canCapture`, `yamlEdit.addStep`), Task 4 IPC.
- Produces, in `useRunbook` (Zustand, memory only):
  - `pending: Capture | null`, `startCapture(c)`, `cancelCapture()`
  - `open: LoadedRunbook | null`, `values: Record<string, string>`
  - `openRunbook(slug): Promise<void>`: fills `values` from defaults and clears step statuses.
  - `closeRunbook()`: clears `values`.
  - `applyEdit(change: (text: string) => string): Promise<void>`: queued on one promise chain (ruling 7).
    - Each queued edit runs `change` on the **latest** `open.text`, then calls `saveRunbook(slug, nextText, open.modified)` and replaces `open` with the result.
    - If `change` returns the same text, nothing is saved.
    - On error it sets `saveError`, keeps the old `open`, and drops the rest of the queue.
  - `saveError: string | null`
  - `stepStatus: Record<number, "running" | "done" | "failed">`. `stepStatus` is used in Task 9.

**Behaviour:**
- **Form footer:** an "Add to runbook" button with a `ListPlus` icon sits next to Run (after "Preview changes"). It is disabled when `!canCapture(...)` or while a run is running.
- **History tab** (ruling 13):
  - Alt+Enter on the active row with a `commandId` captures it, using the index entry's summary as the title.
  - A row button labelled "Add to runbook" (`tabIndex={-1}`) does the same.
  - The search input gets `aria-keyshortcuts="Alt+Enter"` in history mode, and the footer shows "Alt+Enter adds to a runbook".
  - Capturing closes the palette.
- **`AddToRunbookDialog`:**
  - It is a Radix dialog, mounted in `App`, open while `pending`. It calls `setModalOpen(true)` while open.
  - It shows the masked preview of the capture (`stepBuilt`), then a listbox of runbooks from `ipc.listRunbooks()`, then "New runbook…", which reveals a Name input and Create.
  - Choosing a runbook loads it (`getRunbook`), then computes `addStep(loaded.text, planCapture(loaded.runbook, pending))` and saves that text with `saveRunbook(slug, text, loaded.modified)`.
  - It then shows "Added to <name> as step N." in an `aria-live="polite"` paragraph, with "Open runbook" and "Done". Done gets focus.
  - Errors show inline in red, and the dialog stays open.
- **History rows** with `context.runbook` show "<name> · step N" next to the context name.

- [ ] **Step 1: Write the failing tests:**

```ts
test("Add to runbook captures the form without its secret", async () => {
  // render CommandForm with keyvault fixture filled incl --value hunter2; click "Add to runbook"
  // → useRunbook.pending.argv ends "--value","${value}"; JSON.stringify(pending) lacks "hunter2"
});
test("Add to runbook is disabled while a required non-secret field is empty", async () => { /* … */ });
test("picking a runbook appends the step and confirms", async () => {
  // ipc mocks: listRunbooks → [{slug:"r",name:"R",stepCount:1,…}], getRunbook → loaded, saveRunbook → echo with modified+1
  // open dialog with pending, click "R" → saveRunbook("r", text, loaded.modified) where text === addStep(loaded.text, planCapture(...))
  // and the text still contains a comment that was in loaded.text
  // → text "Added to R as step 2." and Done focused
});
test("New runbook creates and adds", async () => { /* type "Ops", Create → createRunbook("Ops") then saveRunbook whose text parses to 1 step */ });
test("Alt+Enter on a history row opens the picker", async () => {
  // Palette test: history entry {commandId:"az group list", argv:[...,"--password","***"]} → Tab, Alt+Enter
  // → paletteOpen false, useRunbook.pending.argv contains "${password}"
});
test("save errors keep the old runbook and show the message", async () => { /* store.test: saveRunbook rejects "This runbook changed on disk…" */ });
test("queued edits each apply to the previous save's text", async () => {
  // store.test: two applyEdit calls back to back (rename step 1, rename step 2), with saveRunbook resolving slowly
  // → second call's text arg contains BOTH new titles, and its expectedModified is the first save's returned modified
});
```

- [ ] **Step 2: Run them to verify they fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run all checks.** `pnpm test`, `pnpm lint`, `pnpm typecheck`.
- [ ] **Step 5: Commit.** `git commit -m "feat(runbooks): add steps from the form and from history"`

---

### Task 8: Runbook view, variable panel, make-variable — model tier: opus

**Files:**
- Create: `src/features/runbooks/RunbookView.tsx` (+ test), `VariablePanel.tsx`, `MakeVariableDialog.tsx`
- Modify: `src/features/form/FormPane.tsx`, `Field.tsx`, `ResolverInput.tsx`, `useResolver.ts`

**Interfaces:**
- Consumes: `useRunbook` (Task 7); `yamlEdit.ts`, `stepBuilt`, `usedVariables` (Task 5); `Field`; `Preview`; `RiskTag`.
- Produces:
  - `Field` gains `label?: string`, which overrides `friendlyLabel(param.name)`, and `commandId?: string | null`. The resolver branch renders when `commandId !== undefined`.
  - `ResolverInput`/`useResolver` take `commandId: string | null` and pass it to `ipc.resolve` as is.

**Behaviour:**
- **`FormPane`:** when `useRunbook.open` is set, it renders `RunbookView` instead of the form or the empty state.
- **Keys:** Esc in the view, when no dialog is open and focus isn't in a combobox popup, calls `closeRunbook()` and returns to the form.
- **Layout:** `<section aria-label="Runbook">`. The header shows the name (h2), the description, a "Close runbook" button, the warnings list (`text-warn`) and `saveError` (`role="alert"`).
- **Variables:** a "Variables" fieldset with one `Field` per variable.
  - The synthetic `ParamSchema` is `{ name: "${name}", aliases: [], type: "string", required: true, help: <"Used in steps 1, 3" | "Not used by any step.">, secret, resolver }`, with `label` set to the variable's label (or its name) and `commandId={null}`.
  - Values go to `useRunbook.values` only.
- **Steps:** an ordered list. Each `<li>` has:
  - "Step N", an editable title (a text input labelled "Step N title" that saves on blur or Enter), and `RiskTag`;
  - `<Preview built={stepBuilt(...)} />`;
  - value chips for `variableCandidates`, each a button "Make <value> a variable" that opens `MakeVariableDialog`;
  - "Move up" and "Move down" (disabled at the ends; focus follows the moved step);
  - a "Stop if this step fails" checkbox and a "Delete step" button;
  - a Run button (wired in Task 9).
- **Empty runbook:** "No steps yet. Use Add to runbook in the form or in history."
- **`MakeVariableDialog`** (ruling 15) has Name (pre-filled), Label (pre-filled), "Use it in every step with this value" (checked) and Create.
  - It validates the name against `^[a-z][a-z0-9_]{0,39}$`, the reserved list from Rust ruling 1 (mirrored as a const) and clashes. It shows inline errors.
- **Every edit** goes through `useRunbook.applyEdit((text) => yamlEdit.<op>(text, ...))`. The view never builds YAML itself, and never sends a `RunbookFile` to save.

- [ ] **Step 1: Write the failing tests** (`RunbookView.test.tsx`, with ipc mocked):

```ts
test("variables render as fields with the placeholder next to the label", () => { /* label "Key vault" and text "${vault}"; secret "New value" is a password input */ });
test("secret values stay in memory and are never saved", async () => {
  // type into New value, then rename a step → the text passed to saveRunbook lacks the typed secret
});
test("previews mask secrets and update as variables are filled", async () => { /* … */ });
test("reorder with the keyboard keeps focus on the moved step", async () => { /* Move down → the saved text parses with steps swapped and keeps the fixture's comments; focus on step 2's Move up/down */ });
test("make a value a variable", async () => {
  // click "Make kv a variable", accept defaults → the saved text parses with argv "${vault_name}", variables.vault_name.default "kv"
});
test("a reserved name is refused inline", async () => { /* name "path" → "This name is reserved. Pick another." */ });
test("Esc closes the runbook and clears its values", async () => { /* … useRunbook.open null, values {} */ });
test("a variable resolver loads without a command", async () => { /* focus Key vault field (resolver keyvault-name) → ipc.resolve("keyvault-name", null, false) */ });
```

- [ ] **Step 2: Run them to verify they fail.**
- [ ] **Step 3: Implement.** Add contrast pairs to `tokens.test.ts` only if you introduce a new combination.
- [ ] **Step 4: Run all checks.** The existing `ResolverInput.test.tsx` and `CommandForm.test.tsx` must still pass.
- [ ] **Step 5: Commit.** `git commit -m "feat(runbooks): runbook view with variables, step editing and make-variable"`

---

### Task 9: Run a step, run all — model tier: opus

**Files:**
- Create: `src/features/runbooks/run.ts` (+ test), `RunAllDialog.tsx`
- Modify: `RunbookView.tsx` (+ test)

**Interfaces:**
- Consumes: `gateAndRun` and `runInTerminal` (Task 6), `substitute` and `stepBuilt` (Task 5), `useRunbook`.
- Produces:
  - `runStep(i: number): Promise<GateOutcome | { error: string }>`
    - It substitutes. On error it returns `{ error }`, which shows inline under the step in `role="alert"`.
    - Otherwise it calls `gateAndRun({ built, commandId: open.steps[i].commandId, runbook: { name, step: i + 1 }, isCurrent, afterExit })`.
    - `isCurrent` checks that the same slug and `modified` are open and that substituting again gives the same argv.
    - `afterExit` sets `stepStatus[i]` to `done` on exit 0 and `failed` otherwise.
  - `runAll(): Promise<void>` (ruling 19). It steps through with `await` on a promise resolved by `afterExit`, and records `runAllState: { step: number; stopping: boolean; message: string | null }` in `useRunbook`.
  - `stopRunAll()`: sets `stopping`.

**Behaviour:**
- **A step's Run button:**
  - It shows "Run again to confirm" while a repeat confirm matches its argv.
  - It is disabled while any run is running or while run-all is active.
- **"Run all…"** opens `RunAllDialog`, which lists every step (title, masked preview, risk).
  - Run is disabled with `title` and visible text "This runbook has high-risk steps. Run it step by step." when any step's `risk === "high"`.
  - It is also disabled when a variable is empty, with the "Fill in …" text.
  - Run closes the dialog, then calls `runAll`.
- **While running:** the view shows "Running step N of M" and a "Stop after this step" button, and `runAllState.message` in an `aria-live="polite"` line when it stops.

- [ ] **Step 1: Write the failing tests** (`run.test.ts`, with ipc, `runInTerminal` and `gateAndRun` mocked as needed):

```ts
test("a step runs its substituted argv with the runbook tag", async () => { /* runCommand argv has the typed values; runbook {name, step: 2} */ });
test("a step with an empty variable does not run", async () => { /* { error: "Fill in Secret name." } and no ipc call */ });
test("run all runs every step in order and stops at a failure", async () => {
  // exits: 0, 1, 0 → steps 1 and 2 ran, 3 did not; message "Run all stopped after step 2: it failed."
});
test("stopOnFailure false lets run all continue past a failure", async () => { /* … */ });
test("run all stops before a step when the context changed", async () => {
  // change useBridge.activeContext.id after step 1 exits → message "Run all stopped before step 2: the context changed."
});
test("run all stops when a dialog opened between steps", async () => { /* paletteOpen true → "…: a dialog was open." */ });
test("run all stops when a step needs confirmation", async () => { /* gate repeat for step 2 → "…: this step needs confirmation. Run it on its own." */ });
test("Stop after this step", async () => { /* stopRunAll during step 1 → step 2 never starts; message "Run all stopped after step 1." */ });
// RunbookView.test.tsx
test("Run all is disabled with high-risk steps", async () => { /* steps[1].risk "high" → button disabled, text visible */ });
```

- [ ] **Step 2: Run them to verify they fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run all checks.**
- [ ] **Step 5: Commit.** `git commit -m "feat(runbooks): run steps one at a time or all together through the guardrails"`

---

### Task 10: Palette Runbooks tab, import and export dialog — model tier: sonnet

**Files:**
- Create: `src/features/runbooks/search.ts` (+ test), `ExportDialog.tsx` (+ test)
- Modify: `src/features/palette/Palette.tsx` (+ test), `RunbookView.tsx`

**Interfaces:**
- Consumes: Task 4 IPC, `useRunbook.openRunbook`.
- Produces:
  - `searchRunbooks(list: RunbookSummary[], query: string): RunbookSummary[]`: fuzzysort on `name` and `description`. An empty query returns the list in its order.
  - `Mode = "commands" | "history" | "runbooks"`. Tab cycles commands → history → runbooks → commands, which keeps the existing e2e "Tab once = history" working.

**Behaviour:**
- **Runbooks tab** (palette):
  - Items show the name, the description (muted), "N steps", and a `RiskTag` "high" when `hasHighRisk`.
  - Enter or a click opens the runbook (closes the palette, `openRunbook`).
  - The placeholder reads "Search runbooks".
  - The empty state reads "No runbooks yet. Use Add to runbook in the form, or import a YAML file."
  - The footer holds "Import…" (`ipc.importRunbook()`; success opens it, an error shows in the footer, `role="alert"`) and "N files skipped" with the reasons in a `title`, when `skipped` is not empty.
  - `listRunbooks` is fetched with TanStack Query key `["runbooks"]`, invalidated after any save, create or import.
- **`ExportDialog`** (from the view's "Export…" button):
  - A radiogroup of the four targets, labelled "PowerShell (.ps1)", "bash (.sh)", "GitHub Actions (.yml)" and "Azure DevOps (.yml)".
  - A `<pre>` preview of `ExportPreview.text` from `ipc.exportRunbook(slug, target)`, refetched on target change. A refusal shows in red instead of the preview, and Save is disabled.
  - **cmd warnings** (ruling 20): when `ExportPreview.warnings` isn't empty, a list above the preview, in `text-warn`, headed "Check these values before running on Windows:". There is one `<li>` per warning, each naming its step and value. The list is announced through the dialog's `aria-live="polite"` region. **Save stays enabled.**
  - "Save…" calls `ipc.saveExport` and shows "Saved to <path>." or nothing on cancel.

- [ ] **Step 1: Write the failing tests:**

```ts
test("Tab cycles commands, history, runbooks", async () => { /* aria-selected moves across three tabs */ });
test("searching runbooks by description", async () => { /* "rotate" finds {name:"Secrets", description:"Rotate keys"} */ });
test("Enter opens the runbook in place of the form", async () => { /* getRunbook("secrets") called; paletteOpen false; useRunbook.open set */ });
test("Import opens the imported runbook and shows its warnings", async () => { /* importRunbook → loaded with warnings → RunbookView shows the warning text */ });
test("PowerShell preview lists cmd warnings and still saves", async () => {
  // exportRunbook("powerShell") → { text, warnings: ["Step 2 (Tag it): `a&b` contains &. On Windows, az runs through az.cmd, which can split or change this value."] }
  // → that exact text is visible under "Check these values before running on Windows:"; Save… is enabled and calls saveExport(slug, "powerShell")
  // switching to bash (warnings: []) → the list disappears
});
test("export previews each target and refuses unsafe ones", async () => {
  // exportRunbook resolves per target; for gitHubActions it rejects "GitHub Actions can't export…" → message shown, Save disabled
});
test("the export preview never contains a typed secret", async () => {
  // type a secret variable value in the view, open export → exportRunbook args are (slug, target) only; preview text lacks it
});
```

- [ ] **Step 2: Run them to verify they fail.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run all checks.**
- [ ] **Step 5: Commit.** `git commit -m "feat(runbooks): runbooks palette tab, import, and export with preview"`

---

### Task 11: E2E and README — model tier: sonnet

**Files:**
- Modify: `e2e/app.ts`: `launchApp()` creates the `BRIDGE_HOME` temp dir when it is called (not in `beforeAll`) and returns a getter with a `home: string` property: `Object.assign(() => page, { home })`. Existing specs keep calling `app()`.
- Create: `e2e/runbooks.spec.ts`, `tests/fixtures/runbooks/e2e-two-steps.sh`
- Modify: `README.md` (a "Runbooks" section after "Results table")

**Interfaces:**
- Consumes: everything above; the fake catalog (`az group list` low, `az keyvault secret set` medium with `--name`, `--vault-name` and `--value`).

- [ ] **Step 1: Write the golden** `tests/fixtures/runbooks/e2e-two-steps.sh`. It is the exact Task 3 bash format for:
  - a runbook named `E2E steps` (no description);
  - variable `value` (`{ label: Value, secret: true }`);
  - step 1, `az group list`, titled with the fixture summary for `az group list` as the palette shows it;
  - step 2, `az keyvault secret set --name n --vault-name kv --value ${value}`, titled with that fixture's summary.

  Generate it once by exporting the same runbook through the Rust exporter in a scratch test, and check it by eye against the format.
- [ ] **Step 2: Write the e2e** `e2e/runbooks.spec.ts`:
  1. Open `az group list` (Ctrl+K, fill, Enter), click "Add to runbook", choose "New runbook…", type `E2E steps`, Create. Expect "Added to E2E steps as step 1.", then press Done.
  2. Open `az keyvault secret set`, fill Name `n`, Vault name `kv` and Value `hunter2`, click "Add to runbook", choose `E2E steps`. Expect "… as step 2.", then press Done.
  3. Ctrl+K, Tab, Tab (Runbooks tab), choose `E2E steps`. The view shows two steps and a password field labelled "Value" with `${value}`.
  4. Fill Value `s3cret`. Step 2's preview shows `••••` and not `s3cret`.
  5. Run step 1. Wait for "Done in" in the status, and expect `.xterm-rows` to contain `fake-run group list`. Run step 2 the same way and expect `fake-run keyvault secret set --name n --vault-name kv --value s3cret`. This is the fake echo; the real check is history.
  6. Ctrl+K, Tab (History). The first option contains `E2E steps · step 2` and `***`, and not `s3cret`. Press Escape.
  7. Export…, pick "bash (.sh)", Save…. Expect "Saved to". `readFileSync(join(app.home, "exports", "e2e-steps.sh"), "utf8")` equals the golden, with line endings normalized. Neither `s3cret` nor `hunter2` appears in any file under `app.home/runbooks` or `app.home/exports`.
  8. `page.screenshot({ path: "test-results/screens/11-runbook.png", animations: "disabled" })`.
- [ ] **Step 3: Run the e2e suite.** (PowerShell) `$env:Path = "$env:USERPROFILE\.cargo\bin;$env:Path"; pnpm e2e`. Expected: smoke, screens, guardrails, dropdowns, table and runbooks all pass. Look at the screenshot.
- [ ] **Step 4: README.** Add a "Runbooks" section covering:
  - adding steps from the form or from history, and secrets becoming secret variables;
  - the YAML file in `~/.bridge/runbooks` being the source of truth, with saving from Bridge rewriting it (comments are not kept);
  - making a value a variable;
  - running step by step, and Run all being blocked for high-risk steps;
  - the four exports, and that secrets never appear in them (env vars, `Read-Host -AsSecureString`, CI secrets);
  - **Hand-written comments:** comments, key order and quoting survive in-app edits. Only the spacing inside `[ ]` / `{ }` is normalised, and line endings are kept.
  - import warnings;
  - a **Known limitations** subsection:
    - **PowerShell exports and cmd:** on Windows, `az` (and an MSI-installed `pac`) start through a `.cmd` launcher that re-reads arguments. A value containing `& | < > ^ %` can be split or changed. The export preview names each affected step and value. Values you pass at run time can hit the same problem. The bash export (Git Bash) and the CI exports (Linux runners) are not affected.
    - **PowerShell versions:** a PowerShell export runs on Windows PowerShell 5.1, unless a value contains `"`. Then it requires PowerShell 7.3 or later (`#Requires -Version 7.3`), because 5.1 drops embedded double quotes when calling native programs.
- [ ] **Step 5: Run the whole suite.** `pnpm lint && pnpm typecheck && pnpm test`, `cargo test --manifest-path src-tauri/Cargo.toml`, clippy, `pnpm e2e`. Expected: all green.
- [ ] **Step 6: Commit.** `git commit -m "test(e2e): capture, run and export a runbook; document runbooks"`

---

## Spec coverage check

| Spec item (Part C) | Task |
|---|---|
| File format, `~/.bridge/runbooks/<slug>.yaml` | 1, 2 |
| YAML file is the source of truth; in-app edits keep hand-written comments and key order (user decision) | 2 (exact-text save), 5 (`yamlEdit`), 7, 8 |
| `${var}` whole element or inside one, per-element substitution | 1, 5 |
| Secret variable may not have a default; loader refuses | 1 |
| `stopOnFailure` defaults to true | 1 |
| Risk computed from the catalog at load, never read from file | 2 |
| Capture from the form (secret params → secret variables) | 5, 7 |
| Capture from history (`***` → secret variables) | 5, 7 |
| Picker: existing runbook or "New runbook…" | 7 |
| Steps: reorder (keyboard accessible), rename, delete, stop-on-failure | 5, 8 |
| "Make this a variable" from a value chip | 5, 8 |
| Save on each change, atomic, with the stale-file check, validated in Rust | 2, 7 |
| Variable panel reusing Field and resolvers; secrets masked, memory only, cleared on close | 8 |
| Step by step through `run_command` (gate, confirmations, history) | 6, 9 |
| History rows carry `runbook: {name, step}` | 4, 7 |
| Run all: one confirmation, disabled for high risk with the tooltip, stops at failure, never with a modal or palette open | 9 |
| Context in effect is the active one; no switch mid-run | 9 (and the existing switch refusal) |
| Export to four targets, one quoting function per target, variables as parameters/inputs, secrets never inlined, stop-on-failure behaviour, preview then native save | 3, 4, 10 |
| cmd metacharacter warning in the PowerShell preview, saving still allowed (user decision) | 3 (`cmd_warnings`), 10, 11 (README) |
| `#Requires -Version 7.3` only when a value contains `"`; otherwise runs on 5.1 | 3 |
| Import: validate schema, warn on unknown commands/flags, copy into folder | 2, 4, 10 |
| Runbooks palette tab with fuzzy search; Esc returns to the form | 8, 10 |
| Testing: parse, substitution, secret refusal, export goldens against tricky argv | 1, 3, 5 |
| Testing: runbook view (capture, make-variable, reorder, run-all disabled with high risk) | 7, 8, 9 |
| E2E: capture two steps, run step by step, export bash vs golden | 11 |
| Acceptance 3: three steps, a variable, guardrails, four exports, no secret in any file | 3, 7–11 |
