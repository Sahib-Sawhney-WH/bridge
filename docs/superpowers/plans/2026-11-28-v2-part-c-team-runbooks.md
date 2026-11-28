# Bridge v2 — Part C: Team Runbook Library Implementation Plan

**Date:** 2026-11-28
**Spec:** [2026-11-28-bridge-v2-design.md](../specs/2026-11-28-bridge-v2-design.md) (Part C)
**Branch:** `feat/v2-part-c-team-runbooks`

## Goal

Let teams share runbooks through any mounted local, OneDrive/SharePoint, or Git-cloned folder (user-added in Settings or pushed via Admin Policy) alongside personal `~/.bridge/runbooks` — with read-only enforcement in Rust, one-click **Copy to Personal**, and manual **Refresh (`git pull --ff-only`)** shelling out to local `git`.

---

## Task 1: Library Config, Multi-Library Store & Git Refresh (`src-tauri/src/`)

1. **`src-tauri/src/settings.rs`:**
   - Add `RunbookLibraryConfig { id: String, name: String, path: String, read_only: bool }`.
   - Add `#[serde(default, skip_serializing_if = "Vec::is_empty")] pub runbook_libraries: Vec<RunbookLibraryConfig>` on `Settings` (keeps `settings.json` identical when empty).
   - Add `SettingsStore::add_library` and `SettingsStore::remove_library` with atomic save and validation.
2. **`src-tauri/src/runbooks/store.rs` & new `src-tauri/src/runbooks/library.rs`:**
   - Add optional metadata fields on `RunbookSummary` and `LoadedRunbook` (skipped when Personal/`false` for backwards compatibility):
     - `library_id: Option<String>`
     - `library_name: Option<String>`
     - `read_only: bool`
   - Add `LibrarySource` (`User | Policy`) and `LibraryInfo { id, name, path, readOnly, source, isGitRepo, gitBranch?, missing }`, plus `libraries: Vec<LibraryInfo>` on `RunbookList` (`skip_serializing_if = "Vec::is_empty"`).
   - Add symlink containment verification in `RunbookStore::get` / `save` so a symlink inside a shared folder cannot escape its root directory.
   - Add `RunbookStore::copy_yaml(&self, text: &str, command: Command) -> AppResult<LoadedRunbook>` (validates, allocates free slug, writes atomically).
   - Implement `library::resolve_libraries(settings, policy)` combining policy-pushed libraries (always `read_only: true`, locked) and user-configured libraries.
   - Implement `library::git_info(dir)` (read-only `.git` detection + `git rev-parse --abbrev-ref HEAD`) and `library::git_pull(dir)` (`git -C <dir> pull --ff-only` via `run_capture_timeout`, 30 s timeout, redacted error on failure, never runs automatically).

## Task 2: Composite-Key Runbook & Library IPCs (`src-tauri/src/ipc.rs`, `lib.rs`)

1. Extend existing runbook commands with optional `library_id: Option<String>` (default `None` = Personal):
   - `list_runbooks` lists Personal + all mounted libraries and returns `RunbookList { runbooks, skipped, libraries }`.
   - `get_runbook(slug, library_id?)`, `export_runbook(slug, target, library_id?)`, `save_export(slug, target, library_id?)` resolve the target library store.
   - `save_runbook(slug, text, expected_modified, library_id?)` refuses writes when `read_only` is true.
2. Add new IPC commands (registered in `lib.rs`):
   - `list_runbook_libraries() -> Vec<LibraryInfo>`
   - `pick_runbook_library_folder(app) -> AppResult<Option<String>>`
   - `add_runbook_library(name, path, read_only) -> AppResult<LibraryInfo>`
   - `remove_runbook_library(id) -> AppResult<()>` (refuses policy libraries)
   - `copy_runbook_to_personal(library_id, slug) -> AppResult<LoadedRunbook>`
   - `refresh_runbook_library(id) -> AppResult<String>`

## Task 3: Frontend Multi-Library UI (`src/`)

1. **`src/lib/schema.ts`, `src/lib/ipc.ts`, `src/features/runbooks/store.ts`:**
   - Mirror `LibraryInfo` and optional `libraryId`/`libraryName`/`readOnly`/`libraries` fields.
   - Update `openRunbook(slug, libraryId?)`, `applyEdit` (guards `!current.readOnly`, passes `current.libraryId`), and add `copyToPersonal()`.
2. **`src/features/palette/Palette.tsx`:**
   - Key runbook items by `${entry.libraryId ?? "personal"}:${entry.slug}`.
   - Group runbooks by library (`Personal`, then mounted libraries) when libraries exist, showing `Read-only` badges and a manual **Refresh** button for Git-backed libraries.
3. **`src/features/runbooks/RunbookView.tsx` & `ExportDialog.tsx`:**
   - Pass `libraryId` into `ExportDialog`.
   - When `open.readOnly`: show library name + `Read-only` pill + **Copy to Personal** button in header; hide/disable step editing controls (`Move up/down`, `Delete step`, `Make a variable`, `Keep from the result…`, `Stop keeping`, `Stop if this step fails`, read-only titles), while keeping variables, **Run**, **Run all…**, and **Export…** active.
4. **`src/features/settings/SettingsDialog.tsx`:**
   - Add a **Runbook libraries** section listing mounted libraries (Organization badge for policy libraries, Git branch + **Refresh** button, **Remove** for user libraries) and an **Add folder…** form (name, folder picker/path, read-only toggle).

## Task 4: Tests, E2E & Docs

1. **Rust tests:** multi-library listing, read-only save refusal, `copy_yaml` slug deduplication, symlink escape rejection, `SettingsStore` add/remove library, and `git_pull` against a real local bare Git repo (when `git` is on PATH).
2. **Vitest tests:** read-only `RunbookView` (`Copy to Personal`, edit controls disabled/hidden), `Palette` library grouping, `SettingsDialog` library manager.
3. **Playwright E2E (`e2e/libraries.spec.ts`):** mount a team runbook directory via `BRIDGE_POLICY_PATH` (`runbookLibraries`), open the read-only team runbook from Palette, run it, click **Copy to Personal**, and verify the editable Personal copy is written to `BRIDGE_HOME/runbooks`.
4. **Docs & full verification:** update `README.md` and run `pnpm lint`, `pnpm typecheck`, `pnpm test`, `cargo test --features dev-bins`, `cargo clippy --all-targets -- -D warnings` (default + `dev-bins`), and `pnpm e2e`.
