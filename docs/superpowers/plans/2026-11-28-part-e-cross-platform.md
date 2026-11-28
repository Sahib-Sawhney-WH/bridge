# Part E: Cross-Platform (macOS and Linux) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Bridge builds, launches, finds `az` and `pac`, runs commands in a PTY, opens the right embedded shell, respects `/etc/bridge/policy.json`, uses `Cmd` shortcuts on macOS (`Ctrl` elsewhere), and produces signed/notarized macOS (`.dmg`/`.app`) and Linux (`AppImage`/`.deb`) bundles alongside Windows (`.msi`/`.msix`), backed by a 3-OS CI matrix.

**Architecture:**
- **Shell launcher & PTY (Rust).** A new `src-tauri/src/runner/shell.rs` resolves the embedded shell per platform (Windows: PowerShell 5.1 default + `pwsh` if installed; macOS: `$SHELL` falling back to `/bin/zsh`, plus `zsh`/`bash`/`pwsh`; Linux: `$SHELL` falling back to `/bin/bash`, plus `bash`/`zsh`/`fish`/`pwsh`), with zero `C:\` paths outside `#[cfg(windows)]`. `runner/mod.rs` cancels with `SIGINT` (to the child's process group, guarding `pid > 1`) then 3 s kill on Unix, and Ctrl+C then 3 s kill on Windows. Runner, adapter, resolver, and `is_under` tests become cross-platform.
- **CLI discovery (Rust).** `paths::find_on_path_or` checks `PATH` plus standard macOS/Linux user/Homebrew directories (for Finder/Dock launches with a minimal `PATH`) and verifies the executable bit on Unix. `AzAdapter::locate` reads Homebrew/apt/rpm/pip wrapper scripts and Homebrew `libexec/bin/python` to keep `python -IBm azure.cli`, falling back to direct `az` (`az version -o json` and an `az --help` walker) when no Python interpreter can be resolved. `PacAdapter::locate` adds `~/.dotnet/tools/pac` across all platforms alongside Windows's `pac.cmd` / LocalAppData paths.
- **Policy & Settings (Rust + UI).** `policy.rs` adds `read_policy_file(path)` (compiled and tested on all platforms) and wires `/etc/bridge/policy.json` on `#[cfg(not(windows))]` with the same fail-closed rules as Windows HKLM. `settings.rs` and `ipc.rs` wire `defaultShell` validation, expose `availableShells` and `activeShellLabel` on `SettingsView`, and restart the embedded shell cleanly (`shell://restarting` + `stop_shell`) when the user changes it in `SettingsDialog`.
- **Keyboard, install hints & shell copy (Frontend).** A new `src/lib/platform.ts` detects `windows` / `macos` / `linux`, exposes `hasPrimaryMod` (`metaKey` on macOS, `ctrlKey` elsewhere — preserving Unix `Ctrl+C` / `Ctrl+K` inside xterm on macOS), `modLabel` (`Cmd` vs `Ctrl`), and `ariaMod` (`Meta` vs `Control`). All shortcut handlers, labels, `aria-keyshortcuts`, install commands, and shell status/restart messages become platform-aware.
- **Bundling & CI.** `scripts/release-config.ts` becomes platform-aware (`win32`: `["msi"]` + `BRIDGE_SIGN_MODE`; `darwin`: `["dmg", "app"]` + `APPLE_SIGNING_IDENTITY` / notarization checks with no secrets in the overlay; `linux`: `["appimage", "deb"]`). `scripts/smoke-release.sh` verifies the release build on macOS and Linux (under `xvfb-run`). `.github/workflows/build.yml` expands to `windows-latest`, `macos-latest`, and `ubuntu-latest`.

**Tech Stack:** Rust (`portable-pty` 0.9, `libc` 0.2 on Unix — already in `Cargo.lock`, `dirs` 6, `serde_json`, `tauri` 2.12, `tauri-plugin-updater` 2.13.3), React 18 + TS strict, Zustand, TanStack Query, Vitest + Testing Library, Playwright over WebView2 CDP (Windows e2e), Node 24, GitHub Actions (`windows-latest`, `macos-latest`, `ubuntu-latest`).

**Spec:** `docs/superpowers/specs/2026-10-19-bridge-v1-completion-design.md`, Part E ("Cross-platform"), Part D's Settings item ("the default shell (Part E)"), "Product principles that bind every part", Testing, and Acceptance criteria 6 and 8.

## Global Constraints

- **Never hide the command.** Preview, confirmation, and history rules stay identical across all platforms.
- **Never touch credentials.** Apple certificates, notarization keys, and signing secrets never enter `overlay.json`, logs, or commits. Tauri reads `APPLE_SIGNING_IDENTITY`, `APPLE_ID`/`APPLE_PASSWORD`/`APPLE_TEAM_ID`, and `APPLE_API_KEY`/`APPLE_API_ISSUER`/`APPLE_API_KEY_PATH` directly from the environment.
- **Never auto-execute.** Changing the default shell restarts only the idle embedded shell; it never runs a command.
- **Works offline and air-gapped.** No network calls without an update URL; `/etc/bridge/policy.json` is local-only and fail-closed.
- **No `C:\` paths outside `#[cfg(windows)]`.** Verified by grep across `src-tauri/src/`.
- **Rust:** no `unwrap()`/`expect()` outside tests, `thiserror` errors (`AppError`), `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings` and `--features dev-bins` both clean. The only `unsafe` allowed in Part E is the single POSIX `libc::kill` call in `#[cfg(unix)]` cancel, guarded by `pid > 1`.
- **IPC/TS:** all IPC goes through `src/lib/ipc.ts`. Every Rust IPC type change updates `src/lib/schema.ts` in the same task. No `any` without a comment.
- **UI:** plain English, second person; colours from tokens; Phosphor icons `weight="regular"`; `aria-live="polite"` (never extra `role="status"`). Full keyboard flow on both macOS (`Cmd`) and Windows/Linux (`Ctrl`).
- **Commits:** plain messages, no `Co-Authored-By` or other AI attribution lines. Stage explicit paths, never `git add src`.
- **Commands:**
  - `pnpm lint`, `pnpm typecheck`, `pnpm test`
  - `cargo test --manifest-path src-tauri/Cargo.toml --features dev-bins`
  - `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings`
  - `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets --features dev-bins -- -D warnings`
  - `pnpm e2e` (Windows)
  - In PowerShell on Windows, put cargo on PATH first: `$env:Path = "$env:USERPROFILE\.cargo\bin;$env:Path"`.

## Review Focus

1. **Unix `SIGINT` safety (`pid > 1`).** `libc::kill(-pid, SIGINT)` with `pid == 0` signals Bridge's own process group, and `pid == 1` (`-1`) signals every user process. `cancel` must check `i32::try_from(pid).ok().filter(|&p| p > 1)` before calling `libc::kill`, falling back to writing `\u{3}` when no valid pid is present. Owner: Task 1 (`unix_pgid_guard_refuses_zero_and_one`).
2. **macOS terminal `Ctrl` bindings vs app shortcuts.** In zsh/bash on macOS, `Ctrl+C` (SIGINT) and `Ctrl+K` (kill-to-end-of-line) belong to the terminal. On macOS, app shortcuts (`Cmd+K`, `Cmd+Enter`, `` Cmd+` ``, `Cmd+,`, `Cmd+O`) must match `metaKey && !ctrlKey && !altKey`, never `ctrlKey`, and `TerminalPane` must pass `Ctrl+C`/`Ctrl+K` through to xterm while intercepting `Cmd+C` (when selection exists) and `Cmd+V`. Owner: Task 4 (`platform.test.ts`, `App.test.tsx`, `TerminalPane` key handler).
3. **macOS Finder launch with minimal `PATH`.** GUI `.app` launches on macOS often inherit `/usr/bin:/bin:/usr/sbin:/sbin` without `/opt/homebrew/bin`, `/usr/local/bin`, `~/.local/bin`, or `~/.dotnet/tools`. `AzAdapter::locate`, `PacAdapter::locate`, and `runner::shell` must search those standard directories after `PATH`, and Unix lookups must require the executable bit (`mode & 0o111 != 0`). Owner: Task 2 (`find_on_path_or` tests, `az.rs` & `pac.rs` discovery tests).
4. **Fail-closed `/etc/bridge/policy.json`.** Missing file or object without `"updateUrl"` → `Policy::Unset`. Any present `"updateUrl"` that is empty, `null`, non-string, `http://`, or malformed — or any corrupt/non-object/unreadable policy file — must return `Policy::UpdatesOff` and lock the Settings field. Owner: Task 3 (`policy.rs` file tests).
5. **Stale `defaultShell` in `settings.json` and crash-cap interaction.** If a saved `defaultShell` is uninstalled or copied from another OS, `resolve_shell` must fall back silently to the platform default rather than breaking the terminal. Changing `defaultShell` in Settings must tell `TerminalPane` to expect the shell exit (`shell://restarting`) so switching shells never trips the 3-in-10s crash cap. Owner: Task 1 (`stale_default_shell_falls_back_to_platform_default`), Task 3 & Task 5 (`shellRestart.test.ts`, `SettingsDialog.test.tsx`).
6. **No Apple secrets in the Tauri config overlay.** `release-config.ts` must validate Apple signing/notarization env vars (and fail on partial notarization credentials so CI never silently ships an un-notarized build), without copying any credential into `overlay.json`. Owner: Task 6 (`release-config.test.ts`).

---

## Plan rulings against the spec

1. **`defaultShell` values and validation.** `settings.json` stores `defaultShell: null` for the platform default (Windows: Windows PowerShell 5.1; macOS: `$SHELL` with `/bin/zsh` fallback; Linux: `$SHELL` with `/bin/bash` fallback), or a known shell id (`"powershell"`, `"pwsh"`, `"zsh"`, `"bash"`, `"fish"`). `set_settings` accepts `""` (clears to `null`) or any id in the current platform's `available_shells()`, refusing arbitrary strings or paths so a tampered patch can never spawn an arbitrary binary.
2. **Changing `defaultShell` restarts the shell without touching active runs.** The embedded shell is separate from command runs (`Runner::shell` vs `Runner::runs`). When `set_settings` changes `default_shell`, it emits `shell://restarting` with `{ label }` and calls `runner.stop_shell()`. `TerminalPane` marks the exit expected (`restarter.expectExit()`) and updates the displayed shell label; `shell_start` then launches the newly selected shell.
3. **Shortcut label text.** The spec states: "shortcuts show Cmd on macOS and Ctrl elsewhere. The handlers accept `metaKey` on macOS." We render `Cmd` (plain ASCII, matching the spec literally) on macOS and `Ctrl` on Windows/Linux, and set `aria-keyshortcuts` to `Meta+…` on macOS and `Control+…` elsewhere.
4. **Platform detection in the frontend.** `src/lib/platform.ts` detects `macos` / `linux` / `windows` from `navigator.platform` and `navigator.userAgent` (defaulting to `windows` in jsdom when neither indicates macOS or Linux, so existing tests stay deterministic without mocking). Components accept or read the detected platform through `platform.ts` helpers, and unit tests exercise all three platforms directly.
5. **macOS & Linux CLI install hints.** `src/features/contexts/install.tsx` switches from a single winget table to per-platform commands:
   - Windows: `winget install Microsoft.AzureCLI` / `winget install Microsoft.PowerAppsCLI`
   - macOS: `brew install azure-cli` / `dotnet tool install --global Microsoft.PowerApps.CLI.Tool`
   - Linux: `curl -sL https://aka.ms/InstallAzureCLIDeb | sudo bash` / `dotnet tool install --global Microsoft.PowerApps.CLI.Tool`
   `INSTALL_COMMAND` stays exported for the current platform alongside `installCommand(cli, platform)` for testing.
6. **`az` Unix discovery and `--help` fallback.** On macOS and Linux, `AzAdapter::locate` first resolves `az` on `PATH` (plus standard Homebrew/local dirs), inspects its script or Homebrew `libexec/bin/python` sibling to launch `python -IBm azure.cli` (preserving fast Knack dumps). If no bundled Python can be resolved (or for unusual installs), `locate` returns a direct `az` launcher; `version()` then runs `az version -o json` and `dump()` walks `az <path> --help` (`GeneratedFrom::Help`, depth cap 6).
7. **Bundle targets per OS.** `tauri.conf.json` keeps `"targets": ["msi"]` as the Windows baseline (preserving Part D ruling 14 against per-user NSIS), adds `"category": "DeveloperTool"`, and adds `bundle.macOS.minimumSystemVersion: "12.0"`. `scripts/release-config.ts` sets `bundle.targets` in the overlay per platform: `win32` → `["msi"]`, `darwin` → `["dmg", "app"]`, `linux` → `["appimage", "deb"]`.
8. **Tauri v2 updater on macOS and Linux.** `tauri-plugin-updater` 2.13.3 supports `.app` (`.app.tar.gz`) on macOS and both `AppImage` and `.deb` on Linux natively. `update::can_update` keeps its existing pubkey, fake-mode, and `WindowsApps` (MSIX) checks and works across all three OSes.
9. **Smoke launch on macOS and Linux.** `scripts/smoke-release.sh` starts the release binary with a fresh temp `BRIDGE_HOME` (so no update URL is set and Bridge makes no network calls), waits 10 s, verifies it stayed up and created `history.db`, then stops it and deletes the temp dir. Linux CI runs it under `xvfb-run -a`.
10. **Linux `.deb` / `AppImage` CI dependencies.** `ubuntu-latest` installs `libwebkit2gtk-4.1-dev`, `libappindicator3-dev`, `librsvg2-dev`, `patchelf`, `libssl-dev`, `build-essential`, `xvfb`, and `jq`. Both `macos` and `linux` CI jobs set `BRIDGE_REQUIRE_JQ: "1"` just like `windows`.

---

## File map

| File | Change | Responsibility |
|---|---|---|
| `src-tauri/Cargo.toml` | modify | `[target.'cfg(unix)'.dependencies] libc = "0.2"` |
| `src-tauri/src/runner/shell.rs` | create | `ShellChoice`, `ResolvedShell`, `available_shells`, `resolve_shell`, pure cross-OS resolution & unit tests |
| `src-tauri/src/runner/pty.rs` | modify | Capture `#[cfg(unix)] pub pid: Option<u32>` on `PtyHandle` |
| `src-tauri/src/runner/mod.rs` | modify | `start_shell` takes `Launcher`; Unix `SIGINT` (pgid, `pid > 1`) + 3 s kill; platform-neutral runner tests (`#[cfg(test)]`, `#[cfg(windows)]` ConPTY cursor reply) |
| `src-tauri/src/lib.rs` | modify | `FakeAdapter` uses `EXE_SUFFIX` instead of hardcoded `.exe` |
| `src-tauri/src/catalog/adapter.rs` | modify | Unix `output_is_captured_before_the_deadline` test; temp nonexistent path in `a_missing_program_is_an_error_not_a_panic` |
| `src-tauri/src/resolvers/mod.rs` | modify | Platform-neutral `run_reads_the_fixture_through_a_real_process` (`cmd.exe /c type` vs `/bin/cat`) and temp missing program path |
| `src-tauri/src/contexts/store.rs` | modify | Cross-platform `is_under` canonicalisation tests (`..` traversal and symlink escape) |
| `src-tauri/src/paths.rs` | modify | `find_on_path_or`, Unix executable-bit check (`mode & 0o111 != 0`), unit tests |
| `src-tauri/src/catalog/az.rs` | modify | `#[cfg(windows)]` `INSTALL_DIRS`; Unix script/Homebrew/apt/rpm/pip Python discovery (`parse_unix_az_script`); direct-`az` fallback (`az version -o json` + `parse_az_help` / `walk_az_help`) |
| `src-tauri/src/catalog/pac.rs` | modify | Cross-platform `locate()` (`~/.dotnet/tools/pac`, PATH, standard Unix dirs, Windows `pac.cmd` + LocalAppData + dotnet tool) and unit tests |
| `tests/fixtures/catalog/az-help-root.txt`, `az-help-group.txt`, `az-help-leaf.txt` | create | Recorded `az --help` fixtures for direct-`az` fallback parser tests |
| `src-tauri/src/policy.rs` | modify | `read_policy_file(path)` on all platforms; wire `/etc/bridge/policy.json` on `#[cfg(not(windows))]`; comprehensive tests |
| `src-tauri/src/settings.rs` | modify | `SettingsPatch.default_shell`, `validate_default_shell`, round-trip and validation tests |
| `src-tauri/src/ipc.rs` | modify | `SettingsView` gains `available_shells` + `active_shell_label`; `shell_start` resolves shell from `SettingsState`; `set_settings` emits `shell://restarting` + calls `stop_shell()` on shell change |
| `src/lib/platform.ts` (+ test) | create | `Platform`, `detectPlatform`, `isMac`, `hasPrimaryMod`, `modLabel`, `ariaMod`, `defaultShellLabel` |
| `src/lib/schema.ts`, `src/lib/ipc.ts`, `src/lib/store.ts` | modify | `ShellChoice`, `Settings.availableShells`/`activeShellLabel`, `SettingsPatch.defaultShell`, `events.onShellRestarting`, `shellLabel` in Zustand store |
| `src/App.tsx` (+ test) | modify | `hasPrimaryMod(e)` for shortcuts; sync `shellLabel` from `settings.data?.activeShellLabel` |
| `src/features/contexts/ContextBar.tsx` (+ test) | modify | `modLabel` / `ariaMod` on Settings button and Search commands `<kbd>` |
| `src/features/contexts/install.tsx` (+ test) | modify | Per-platform `installCommand(cli, platform)` for Windows, macOS, Linux |
| `src/features/form/FormPane.tsx`, `CommandForm.tsx` | modify | `modLabel` in `<kbd>` badges |
| `src/features/palette/Palette.tsx` (+ test) | modify | `hasPrimaryMod(e)` for import (`Cmd+O` / `Ctrl+O`), `ariaMod`, `modLabel` in footer and Settings row |
| `src/features/terminal/StatusStrip.tsx` (+ test) | modify | Show active shell label (`shellLabel`) and `modLabel` |
| `src/features/terminal/shellRestart.ts` (+ test) | modify | Shell-name-aware restart and cap notices |
| `src/features/terminal/TerminalPane.tsx` | modify | `hasPrimaryMod(e)` pass-through, macOS `Cmd+C`/`Cmd+V` vs `Ctrl+Shift+C`/`Ctrl+Shift+V`, listen to `shell://restarting`, shell-neutral restart message |
| `src/features/settings/SettingsDialog.tsx` (+ test) | modify | Default shell `<select>` saving immediately via `ipc.setSettings({ defaultShell })` |
| `e2e/settings.spec.ts` | modify | Assert Default shell picker is visible and shows installed shell option |
| `src-tauri/tauri.conf.json` | modify | `bundle.category: "DeveloperTool"`, `bundle.macOS.minimumSystemVersion: "12.0"` |
| `scripts/release-config.ts` (+ test) | modify | Platform parameter (`win32`/`darwin`/`linux`), per-OS `bundle.targets`, macOS `APPLE_SIGNING_IDENTITY` & notarization validation (no secrets in overlay) |
| `scripts/build-release.ts` | modify | Pass `process.platform` to `releasePlan` |
| `scripts/smoke-release.sh` | create | macOS & Linux release smoke launch (temp `BRIDGE_HOME`, `history.db` check, clean stop) |
| `.github/workflows/build.yml` | modify | Add `macos` (`macos-latest`) and `linux` (`ubuntu-latest`) jobs alongside `windows` |
| `README.md` | modify | Windows/macOS/Linux requirements, shortcuts, default shell, `/etc/bridge/policy.json`, macOS/Linux bundles & notarization |

## Dependency graph

```
Task 1 (runner/shell + PTY cancel + Rust tests) ──► Task 3 (policy.json + defaultShell IPC) ──┐
Task 2 (az/pac cross-platform discovery + fallback)                                           ├─► Task 5 (SettingsDialog shell control + e2e)
Task 4 (platform.ts, Cmd/Ctrl shortcuts, install hints, shell UI) ────────────────────────────┘
Task 6 (bundling, release-config, smoke-release.sh, 3-OS CI, README) [independent; final README check after T1-T5]
```

Tasks 1, 2, 4, and 6 can run in parallel. Task 3 depends on Task 1 (`runner::shell`). Task 5 depends on Tasks 3 and 4.

---

### Task 1: Platform-aware shell launcher, Unix PTY cancel, and cross-platform Rust tests — model tier: sonnet

**Files:**
- Create: `src-tauri/src/runner/shell.rs`
- Modify: `src-tauri/Cargo.toml`, `src-tauri/src/runner/pty.rs`, `src-tauri/src/runner/mod.rs`, `src-tauri/src/lib.rs`, `src-tauri/src/catalog/adapter.rs`, `src-tauri/src/resolvers/mod.rs`, `src-tauri/src/contexts/store.rs`

**Interfaces:**
- Produces (`crate::runner::shell`):
  ```rust
  #[derive(Serialize, Clone, Debug, PartialEq, Eq)]
  #[serde(rename_all = "camelCase")]
  pub struct ShellChoice {
      pub id: String,
      pub label: String,
  }

  #[derive(Clone, Debug, PartialEq)]
  pub struct ResolvedShell {
      pub id: String,
      pub label: String,
      pub launcher: Launcher,
  }

  #[derive(Clone, Copy, Debug, PartialEq, Eq)]
  pub enum HostOs { Windows, MacOs, Linux }

  pub fn available_shells() -> Vec<ShellChoice>;
  pub fn resolve_shell(preferred: Option<&str>, env: Vec<(String, String)>) -> ResolvedShell;
  pub fn default_shell_label() -> String;
  ```
- Updates (`crate::runner::Runner`):
  - `pub fn start_shell(&self, launcher: Launcher, cols: u16, rows: u16, on_data: ..., on_exit: ...) -> AppResult<()>` (caller builds `launcher` via `runner::shell::resolve_shell`; `ipc::shell_start` temporarily passes `resolve_shell(None, env)` until Task 3 reads `SettingsState`).
- Updates (`crate::runner::pty::PtyHandle`):
  - Adds `#[cfg(unix)] pub pid: Option<u32>`.

**Steps:**
- [ ] Add `[target.'cfg(unix)'.dependencies]` with `libc = "0.2"` to `src-tauri/Cargo.toml` (already present in `Cargo.lock` as `0.2.191`).
- [ ] Write `src-tauri/src/runner/shell.rs` with pure core functions parameterized by `HostOs`, `env_var: impl Fn(&str) -> Option<String>`, `exists: impl Fn(&Path) -> bool`, and `find_cmd: impl Fn(&[&str]) -> Option<PathBuf>`:
  - `HostOs::Windows`:
    - `"powershell"` (default): `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe` (fallback under `#[cfg(windows)]` `r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe"`), args `["-NoLogo"]`, label `"Windows PowerShell"`.
    - `"pwsh"` (if found on PATH or `%ProgramFiles%\PowerShell\7\pwsh.exe`): args `["-NoLogo"]`, label `"PowerShell 7 (pwsh)"`.
  - `HostOs::MacOs`:
    - Default (`None`): `$SHELL` if non-empty absolute path and `exists`, else `/bin/zsh` if `exists`, else `/bin/sh`. Label is the executable basename (e.g. `"zsh"`).
    - Explicit choices (filtered to those where `exists` / `find_cmd` succeeds): `"zsh"` (`/bin/zsh`), `"bash"` (`/bin/bash`), `"pwsh"` (`pwsh` on PATH or `/opt/homebrew/bin/pwsh` or `/usr/local/bin/pwsh`, args `["-NoLogo"]`, label `"PowerShell 7 (pwsh)"`).
  - `HostOs::Linux`:
    - Default (`None`): `$SHELL` if non-empty absolute path and `exists`, else `/bin/bash` if `exists`, else `/bin/sh`.
    - Explicit choices (filtered to existing): `"bash"` (`/bin/bash`), `"zsh"` (`/usr/bin/zsh` or `/bin/zsh`), `"fish"` (`/usr/bin/fish`), `"pwsh"` (`pwsh` on PATH or `/usr/bin/pwsh`, args `["-NoLogo"]`, label `"PowerShell 7 (pwsh)"`).
  - Stale `preferred`: if `preferred` is `Some(id)` not present in the detected choices, fall back to the platform default.
- [ ] Add unit tests in `shell.rs` covering all three `HostOs` variants:
  - `windows_defaults_to_powershell_51_and_offers_pwsh_when_installed`
  - `macos_uses_shell_env_then_zsh_and_offers_pwsh_when_installed`
  - `linux_uses_shell_env_then_bash_and_ignores_missing_shells`
  - `stale_default_shell_falls_back_to_platform_default`
- [ ] Update `src-tauri/src/runner/pty.rs`: capture `#[cfg(unix)] let pid = child.process_id();` before moving `child` into the wait thread, and store it on `PtyHandle`.
- [ ] Update `src-tauri/src/runner/mod.rs`:
  - Export `pub mod shell;`.
  - Update `start_shell` to accept `launcher: Launcher` instead of hardcoding `C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`.
  - Add pure helper `fn safe_pgid(pid: Option<u32>) -> Option<i32> { pid.and_then(|p| i32::try_from(p).ok()).filter(|&p| p > 1) }` (compiled on all OSes for testing).
  - In `cancel(&self, run_id: &str)`:
    - `#[cfg(windows)]`: `self.write(run_id, "\u{3}")?;`
    - `#[cfg(unix)]`: look up `h.pid`; if `safe_pgid(pid)` is `Some(p)`, send `SIGINT` to `-p` (falling back to `p` if `kill(-p, SIGINT) != 0`), else fall back to `self.write(run_id, "\u{3}")?`.
    - Both platforms keep the 3 s delayed `h.killer.kill()`.
  - Change `#[cfg(all(test, windows))]` to `#[cfg(test)]`:
    - Keep `CURSOR_QUERY`/`CURSOR_REPLY` reply inside `#[cfg(windows)]`.
    - Add platform helpers `echo_launcher()` (`cmd.exe /d /c` vs `/bin/sh -c`) and `long_launcher()` (`PING.EXE -n 30 127.0.0.1` waiting for `"Reply from"` vs `/bin/sh -c "echo bridge-ready; sleep 30"` waiting for `"bridge-ready"`).
    - Update `start_shell_twice_keeps_one_session` to use `shell::resolve_shell(None, vec![])` and verify interactivity by writing `echo bridge-shell-ok\r` (works on PowerShell, zsh, bash, sh) before `exit\r`.
    - Add `unix_pgid_guard_refuses_zero_and_one`.
- [ ] Update `src-tauri/src/ipc.rs` `shell_start` to call `crate::runner::shell::resolve_shell(None, env).launcher` (Task 3 wires `SettingsState`).
- [ ] Update `src-tauri/src/lib.rs` `FakeAdapter::locate`: `format!("fake-cli{}", std::env::consts::EXE_SUFFIX)`.
- [ ] Update `src-tauri/src/catalog/adapter.rs`: add `#[cfg(unix)] fn output_is_captured_before_the_deadline()` (`/bin/sh -c "echo hello"`); update `a_missing_program_is_an_error_not_a_panic` to use `tempfile::tempdir().unwrap().path().join("no-such-program")`.
- [ ] Update `src-tauri/src/resolvers/mod.rs`: make `run_reads_the_fixture_through_a_real_process` run on both Windows (`cmd.exe /d /c type`) and Unix (`/bin/cat`), and make `run_reports_a_missing_program` use a temp nonexistent path.
- [ ] Update `src-tauri/src/contexts/store.rs`: expand `is_under` tests with `..` path traversal (`r.join("abc").join("..").join("..").join("outside")`) and symlink escape (on Unix unconditionally, and on Windows when symlink creation succeeds without elevation).

**Verify:**
- `cargo test --manifest-path src-tauri/Cargo.toml --features dev-bins`
- `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets --features dev-bins -- -D warnings`

---

### Task 2: Cross-platform CLI discovery for `az` and `pac` (plus `az --help` fallback) — model tier: sonnet

**Files:**
- Modify: `src-tauri/src/paths.rs`, `src-tauri/src/catalog/az.rs`, `src-tauri/src/catalog/pac.rs`
- Create: `tests/fixtures/catalog/az-help-root.txt`, `tests/fixtures/catalog/az-help-group.txt`, `tests/fixtures/catalog/az-help-leaf.txt`

**Interfaces:**
- Produces (`crate::paths`):
  - `pub fn is_executable(path: &Path) -> bool` (on Windows: `path.is_file()`; on Unix: `path.is_file()` and `mode & 0o111 != 0`).
  - `pub fn find_on_path_or(names: &[&str], extra_dirs: &[PathBuf]) -> Option<PathBuf>` (searches `PATH` first, then `extra_dirs`, using `is_executable`).
- Produces (`crate::catalog::az`):
  - `pub fn parse_unix_az_script(script_path: &Path, content: &str, resolve_cmd: &dyn Fn(&str) -> Option<PathBuf>) -> Option<PathBuf>`
  - `pub fn parse_az_version_json(json: &str) -> Option<String>`
  - `pub enum AzHelp { Group(Vec<AzListingItem>), Leaf(Vec<AzHelpFlag>) }`
  - `pub fn parse_az_help(text: &str) -> AzHelp`
  - `pub fn walk_az_help(run: &(dyn Fn(&[String]) -> AppResult<String> + Sync), version: &str) -> DumpResult`
  - `AzAdapter::locate`, `version`, `dump` support both Python launchers (`-IBm azure.cli`) and direct-`az` fallback launchers.
- Produces (`crate::catalog::pac`):
  - Cross-platform `PacAdapter::locate`:
    - `#[cfg(windows)]`: `pac.cmd` → `pac.launcher.exe`, `%LOCALAPPDATA%\Microsoft\PowerAppsCLI\pac.launcher.exe`, `~/.dotnet/tools/pac.exe`, `find_on_path(&["pac.exe"])`.
    - `#[cfg(not(windows))]`: `find_on_path_or(&["pac"], &[~/.dotnet/tools, /opt/homebrew/bin, /usr/local/bin])`.

**Steps:**
- [ ] In `src-tauri/src/paths.rs`, add `is_executable` and `find_on_path_or`, and update `find_on_path` to call `find_on_path_or(names, &[])`. Add unit tests covering PATH priority over `extra_dirs`, fallback to `extra_dirs`, and (under `#[cfg(unix)]`) ignoring non-executable files.
- [ ] In `src-tauri/src/catalog/az.rs`:
  - Gate `INSTALL_DIRS` behind `#[cfg(windows)]` (eliminating the last non-gated `C:\` in `catalog/`).
  - Implement `parse_unix_az_script`:
    1. Python shebang (`#!/path/to/python3`, `#!/usr/bin/env python3` via `resolve_cmd`).
    2. Shell wrapper invoking python with `azure.cli` (handles Homebrew `exec /opt/homebrew/.../libexec/bin/python -IBm azure.cli`, apt `/opt/az/bin/python3 -Im azure.cli`, rpm `/usr/lib64/az/bin/python3 -Im azure.cli`, quoted paths, and `$(dirname "$0")/...` relative paths resolved against `script_path.parent()`).
  - Implement `locate_unix_with(...)` (pure/testable) and wire `#[cfg(not(windows))]` in `AzAdapter::locate`:
    1. Locate `az` via `find_on_path_or(&["az"], &unix_az_dirs())` (`/opt/homebrew/bin`, `/usr/local/bin`, `/usr/bin`, `~/.local/bin`).
    2. Try reading the script (if small text file, ≤ 64 KB) through `parse_unix_az_script`; try Homebrew canonicalized sibling `<prefix>/libexec/bin/python{,3}`; try known bundled Python paths (`/opt/az/bin/python3`, `/usr/lib64/az/bin/python3`, `/opt/homebrew/opt/azure-cli/libexec/bin/python3`, `/usr/local/opt/azure-cli/libexec/bin/python3`).
    3. If a Python executable exists, return `Launcher { program: python, prefix_args: vec!["-IBm".into(), "azure.cli".into()], env: vec![] }`.
    4. Otherwise, if `az` was found, fall back to `Launcher { program: az, prefix_args: vec![], env: vec![] }`.
  - Implement `is_python_launcher(launcher: &Launcher) -> bool` (`prefix_args` contains `"azure.cli"`).
  - Update `AzAdapter::version`: Python launcher runs existing `python -I -c ...`; direct launcher runs `az version -o json` and extracts `"azure-cli"` via `parse_az_version_json`.
  - Implement `parse_az_help` and `walk_az_help` (same bounded parallel-chunk walk pattern as `pac.rs`, `MAX_DEPTH = 6`, `GeneratedFrom::Help`, parsing `Subgroups:`, `Commands:`, `Arguments:`, `[Required]`, `Allowed values:`, `[Preview]`/`[Deprecated]`). Wire `AzAdapter::dump` to call it for direct launchers.
- [ ] Add recorded fixtures `tests/fixtures/catalog/az-help-{root,group,leaf}.txt` and unit tests in `az.rs`:
  - `parses_homebrew_apt_rpm_and_pip_scripts`
  - `falls_back_to_direct_az_when_script_has_no_python`
  - `parses_az_version_json`
  - `parses_and_walks_az_help_fallback` (including loop-echo depth cap test)
- [ ] In `src-tauri/src/catalog/pac.rs`:
  - Add pure candidate helper `locate_pac_with(...)` and wire Windows (`pac.cmd` → `pac.launcher.exe`, `%LOCALAPPDATA%\Microsoft\PowerAppsCLI\pac.launcher.exe`, `~/.dotnet/tools/pac.exe`, `pac.exe` on PATH) and Unix (`find_on_path_or(&["pac"], &[~/.dotnet/tools, /opt/homebrew/bin, /usr/local/bin])`).
  - Add unit tests verifying Windows MSI priority + dotnet tool fallback, and Unix PATH + `~/.dotnet/tools/pac` discovery.

**Verify:**
- `cargo test --manifest-path src-tauri/Cargo.toml --features dev-bins`
- `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets --features dev-bins -- -D warnings`
- Confirm `git grep 'C:\\' -- src-tauri/src/` only hits `#[cfg(windows)]` blocks (and comments/tests under `#[cfg(windows)]`).

---

### Task 3: Cross-platform policy (`/etc/bridge/policy.json`) and Default shell setting (Rust) — model tier: sonnet

**Files:**
- Modify: `src-tauri/src/policy.rs`, `src-tauri/src/settings.rs`, `src-tauri/src/ipc.rs`, `src-tauri/src/lib.rs`

**Interfaces:**
- Produces (`crate::policy`):
  - `pub fn read_policy_file(path: &Path) -> Policy` (compiled on all platforms).
  - `#[cfg(not(windows))] pub fn read_policy() -> Policy { read_policy_file(Path::new("/etc/bridge/policy.json")) }`
- Updates (`crate::settings`):
  - `SettingsPatch` gains `pub default_shell: Option<String>` (`Some("")` clears to `None`; non-empty must match an id in `allowed_shells`, else `AppError::Invalid("Choose one of the installed shells.")`).
  - `SettingsStore::update(&self, patch: SettingsPatch, policy: &Policy, allowed_shells: &[&str]) -> AppResult<Settings>`
- Updates (`crate::ipc`):
  - `SettingsView` (camelCase) gains:
    - `pub available_shells: Vec<crate::runner::shell::ShellChoice>`
    - `pub active_shell_label: String`
  - `shell_start` takes `settings: State<'_, SettingsState>` alongside `state: State<'_, AppState>`, resolves the shell via `runner::shell::resolve_shell(preferred.as_deref(), env)`, and starts it.
  - `set_settings` takes `state: State<'_, AppState>` alongside `settings` and `updates`: when `default_shell` changes, emits `shell://restarting` with `{ label: active_shell_label }` and calls `state.runner.stop_shell()`.

**Steps:**
- [ ] In `src-tauri/src/policy.rs`:
  - Update module doc comment to mention both Windows HKLM and macOS/Linux `/etc/bridge/policy.json`.
  - Implement `read_policy_file(path: &Path) -> Policy`:
    - `std::fs::read(path)`: `NotFound` → `Policy::Unset`; any other error → `Policy::UpdatesOff`.
    - `serde_json::from_slice::<serde_json::Value>`: parse error or non-object → `Policy::UpdatesOff`.
    - `obj.get("updateUrl")`:
      - `None` → `Policy::Unset`.
      - `Some(Value::String(s))` → `parse_policy(Some(s.clone()))`.
      - `Some(_)` → `Policy::UpdatesOff`.
  - Wire `#[cfg(not(windows))] pub fn read_policy()` to `/etc/bridge/policy.json`.
  - Add unit tests: `policy_file_missing_or_without_key_is_unset`, `policy_file_valid_https_sets_url`, `policy_file_empty_null_http_or_corrupt_turns_updates_off`.
- [ ] In `src-tauri/src/settings.rs`:
  - Add `pub default_shell: Option<String>` to `SettingsPatch`.
  - Add `pub fn validate_default_shell(raw: &str, allowed: &[&str]) -> AppResult<Option<String>>`: trims; empty → `Ok(None)`; in `allowed` → `Ok(Some(id))`; else `Err(AppError::Invalid("Choose one of the installed shells.".into()))`.
  - Update `SettingsStore::update` to apply `patch.default_shell` (allowed even when `policy != Policy::Unset`!).
  - Update existing tests and add `default_shell_saves_clears_and_refuses_unknown` and `default_shell_can_change_under_update_policy`.
- [ ] In `src-tauri/src/ipc.rs`:
  - Update `SettingsView` and `view()` to compute `available_shells = runner::shell::available_shells()` and `active_shell_label = runner::shell::resolve_shell(settings.default_shell.as_deref(), vec![]).label`.
  - Update `shell_start` to read `settings.store.get().ok().and_then(|s| s.default_shell)` and pass `runner::shell::resolve_shell(preferred.as_deref(), env).launcher` to `state.runner.start_shell(...)`.
  - Update `set_settings` to compare `before_shell` vs `after_shell`; when changed, emit `"shell://restarting"` with `ShellRestarting { label: view.active_shell_label.clone() }` and call `let _ = state.runner.stop_shell();` (never failing the already-saved settings).
  - Add unit test in `ipc.rs` verifying `SettingsView` serialization includes `availableShells` and `activeShellLabel`.

**Verify:**
- `cargo test --manifest-path src-tauri/Cargo.toml --features dev-bins`
- `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets --features dev-bins -- -D warnings`

---

### Task 4: Cross-platform keyboard shortcuts, install hints, and shell UI (Frontend) — model tier: sonnet

**Files:**
- Create: `src/lib/platform.ts`, `src/lib/platform.test.ts`
- Modify: `src/lib/schema.ts`, `src/lib/ipc.ts`, `src/lib/store.ts`, `src/App.tsx`, `src/App.test.tsx`, `src/features/contexts/ContextBar.tsx`, `src/features/contexts/ContextBar.test.tsx`, `src/features/contexts/install.tsx`, `src/features/contexts/install.test.tsx`, `src/features/form/FormPane.tsx`, `src/features/form/CommandForm.tsx`, `src/features/palette/Palette.tsx`, `src/features/palette/Palette.test.tsx`, `src/features/terminal/StatusStrip.tsx`, `src/features/terminal/StatusStrip.test.tsx`, `src/features/terminal/shellRestart.ts`, `src/features/terminal/shellRestart.test.ts`, `src/features/terminal/TerminalPane.tsx`

**Interfaces:**
- Produces (`src/lib/platform.ts`):
  ```ts
  export type Platform = "windows" | "macos" | "linux";
  export function detectPlatform(nav?: { platform?: string; userAgent?: string }): Platform;
  export function isMac(platform?: Platform): boolean;
  /** Primary shortcut modifier: Cmd (metaKey) on macOS, Ctrl (ctrlKey) elsewhere. Never matches with Alt or the other primary key. */
  export function hasPrimaryMod(e: { ctrlKey: boolean; metaKey: boolean; altKey?: boolean }, platform?: Platform): boolean;
  export function modLabel(platform?: Platform): "Cmd" | "Ctrl";
  export function ariaMod(platform?: Platform): "Meta" | "Control";
  export function defaultShellLabel(platform?: Platform): string;
  ```
- Updates (`src/lib/schema.ts`, `src/lib/ipc.ts`, `src/lib/store.ts`):
  - `export type ShellChoice = { id: string; label: string };`
  - `Settings` gains `availableShells: ShellChoice[]; activeShellLabel: string;`
  - `SettingsPatch` gains `defaultShell?: string;`
  - `events.onShellRestarting: (cb: (p: { label: string }) => void) => Promise<Unlisten>`
  - `useBridge` gains `shellLabel: string` (default `defaultShellLabel()`) and `setShellLabel: (label: string) => void`.

**Steps:**
- [ ] Create `src/lib/platform.ts` and `src/lib/platform.test.ts`:
  - `detectPlatform` checks `platform` then `userAgent`: `/mac/i` → `"macos"`, `/linux|x11/i` (excluding Android) → `"linux"`, otherwise `"windows"`.
  - `hasPrimaryMod`: on `"macos"`, `e.metaKey && !e.ctrlKey && !e.altKey`; elsewhere, `e.ctrlKey && !e.metaKey && !e.altKey`.
  - Test every helper across `"windows"`, `"macos"`, and `"linux"` (explicitly verifying `ctrlKey` returns `false` on macOS and `metaKey` returns `false` on Windows/Linux).
- [ ] Update `src/lib/schema.ts`, `src/lib/ipc.ts`, and `src/lib/store.ts`.
- [ ] Update `src/App.tsx`:
  - Replace `if (!e.ctrlKey || e.altKey) return;` with `if (!hasPrimaryMod(e)) return;`.
  - Sync `useBridge.getState().setShellLabel(settings.data.activeShellLabel)` whenever `settings.data?.activeShellLabel` updates.
  - Subscribe to `events.onShellRestarting(({ label }) => useBridge.getState().setShellLabel(label))`.
  - Update `src/App.test.tsx` (`base` settings mock gains `availableShells` and `activeShellLabel`; mock `events.onShellRestarting`; add macOS `metaKey` shortcut test via `vi.spyOn(navigator, "platform", "get")`, verifying `metaKey` opens palette/Settings and `ctrlKey` does NOT hijack on macOS).
- [ ] Update shortcut badges and handlers:
  - `ContextBar.tsx`: `mod = modLabel()`, `aria = ariaMod()`, `aria-label={`Settings (${mod} ,)`}`, `aria-keyshortcuts={`${aria}+Comma`}`, `title={`Settings (${mod} ,)`}`, `<kbd>{mod} K</kbd>`.
  - `FormPane.tsx`: `<kbd>{modLabel()} K</kbd>`.
  - `CommandForm.tsx`: `<kbd>{modLabel()} ↵</kbd>`.
  - `Palette.tsx`: import handler checks `hasPrimaryMod(e) && !e.shiftKey`; `aria-keyshortcuts` uses `${ariaMod()}+O`; footer shows `{modLabel()}+O imports`; Settings action item shows `<kbd>{modLabel()} ,</kbd>`. Add macOS test in `Palette.test.tsx`.
- [ ] Update `src/features/contexts/install.tsx` and `install.test.tsx`:
  - Add `export function installCommand(cli: Cli, platform: Platform = detectPlatform()): string`:
    - `windows`: `winget install Microsoft.AzureCLI` / `winget install Microsoft.PowerAppsCLI`
    - `macos`: `brew install azure-cli` / `dotnet tool install --global Microsoft.PowerApps.CLI.Tool`
    - `linux`: `curl -sL https://aka.ms/InstallAzureCLIDeb | sudo bash` / `dotnet tool install --global Microsoft.PowerApps.CLI.Tool`
  - Keep `INSTALL_COMMAND` (or call `installCommand(cli)` directly in `AzSegment`, `PacSegment`, `Palette` so tests mocking `navigator.platform` see the live platform's command!). Test all 3 platforms × 2 CLIs in `install.test.tsx`.
- [ ] Update shell labels & terminal pane:
  - `StatusStrip.tsx`: display `useBridge((s) => s.shellLabel)` and `Type here, or press ${modLabel()} K to find a command`. Update `StatusStrip.test.tsx` to also assert custom shell labels (e.g. `"zsh"`) and macOS `"Cmd K"`.
  - `shellRestart.ts`: accept `shellName?: () => string` (defaulting to `() => "Shell"` or `"PowerShell"`? Use `shellLabel` parameter: `"${name} exited. Restarting..."` and `"${name} keeps closing. Press Enter to try again."` — keep `restartNotice(name)` helper so `TerminalPane` passes `() => useBridge.getState().shellLabel`). Update `shellRestart.test.ts` accordingly.
  - `TerminalPane.tsx`:
    - Custom key handler:
      - On macOS (`isMac()`): `Cmd+C` (when `term.hasSelection()`) copies and returns `false` (leaving `Ctrl+C` for SIGINT!); `Cmd+V` pastes and returns `false`.
      - On Windows/Linux: keep `Ctrl+Shift+C` copy and `Ctrl+Shift+V` paste.
      - App-level pass-through: `if (hasPrimaryMod(e) && !e.shiftKey && ["k", "Enter", "`", ","].includes(e.key)) return false;`.
    - Pass `shellName: () => useBridge.getState().shellLabel` to `createShellRestarter`.
    - On `context://switched`: write `\r\n\x1b[2mSwitched to ${c.name}. Restarting ${useBridge.getState().shellLabel}…\x1b[0m\r\n`.
    - Subscribe to `events.onShellRestarting(({ label }) => { term.write(\`\r\n\x1b[2mSwitching shell to ${label}…\x1b[0m\r\n\`); restarter.expectExit(); })`.

**Verify:**
- `pnpm lint && pnpm typecheck && pnpm test`

---

### Task 5: Default shell control in SettingsDialog (and e2e) — model tier: sonnet

**Files:**
- Modify: `src/features/settings/SettingsDialog.tsx`, `src/features/settings/SettingsDialog.test.tsx`, `e2e/settings.spec.ts`

**Interfaces:**
- Consumes `Settings.defaultShell`, `Settings.availableShells`, `Settings.activeShellLabel`, and `ipc.setSettings({ defaultShell })`.

**Steps:**
- [ ] In `src/features/settings/SettingsDialog.tsx`:
  - Add a **Default shell** section between Theme and Updates:
    - `<label htmlFor={`${ids}-shell`}>Default shell</label>`
    - `<select id={`${ids}-shell`} value={shell} onChange={...}>` with:
      - `<option value="">Default ({defaultLabel})</option>` (where `defaultLabel` is the platform default label when `settings.defaultShell === null`, or `"System default"` on Unix / `"Windows PowerShell"` on Windows)
      - One `<option key={s.id} value={s.id}>{s.label}</option>` for each entry in `settings.availableShells` (avoiding duplicating the default if already covered: on Windows, `""` is `"Default (Windows PowerShell)"` and `availableShells` lists `"pwsh"` + `"powershell"`, OR even cleaner: `<option value="">Automatic (system default)</option>` plus every item in `settings.availableShells`! That way choosing `"Automatic (system default)"` sends `""` → `null`, and picking any installed shell sends its exact `id`, matching every OS uniformly without awkward duplicate labels).
    - Saving calls `ipc.setSettings({ defaultShell: next })` immediately (never sending `updateUrl`, so it works under an update policy!), updates `SETTINGS_KEY` cache and `useBridge.getState().setShellLabel(result.activeShellLabel)`, and shows inline `aria-live="polite"` feedback (`"Saved. The terminal is restarting with …."` or backend error text).
    - Note below the select: `"Applies to the built-in terminal. Changing it restarts the shell."`
- [ ] Update `src/features/settings/SettingsDialog.test.tsx`:
  - Update `base` mock with `availableShells: [{ id: "powershell", label: "Windows PowerShell" }, { id: "pwsh", label: "PowerShell 7 (pwsh)" }]` and `activeShellLabel: "Windows PowerShell"`.
  - Add tests:
    - `picking a default shell saves it and updates the shell label`
    - `clearing back to automatic sends an empty string`
    - `default shell can still change under an update policy without sending updateUrl`
    - `a shell save failure restores the previous selection and shows the error`
- [ ] Update `e2e/settings.spec.ts`:
  - Assert `dialog.getByLabel("Default shell")` is visible and has the automatic option selected by default.

**Verify:**
- `pnpm lint && pnpm typecheck && pnpm test`
- `pnpm e2e` (Windows)

---

### Task 6: Cross-platform bundling, macOS signing/notarization, smoke script, 3-OS CI & README — model tier: sonnet

**Files:**
- Modify: `src-tauri/tauri.conf.json`, `scripts/release-config.ts`, `scripts/release-config.test.ts`, `scripts/build-release.ts`, `.github/workflows/build.yml`, `README.md`
- Create: `scripts/smoke-release.sh`

**Interfaces:**
- Updates (`scripts/release-config.ts`):
  ```ts
  export type SignMode = "none" | "signtool" | "trusted-signing" | "apple";
  export type TargetPlatform = "win32" | "darwin" | "linux";
  export function releasePlan(env: Env, platform?: TargetPlatform): ReleasePlan;
  ```
  - Default `platform` maps `process.platform` (throwing a plain error for unsupported platforms).

**Steps:**
- [ ] Update `src-tauri/tauri.conf.json`:
  - Add `"category": "DeveloperTool"` under `bundle`.
  - Add `"macOS": { "minimumSystemVersion": "12.0" }` under `bundle`.
  - Keep `"targets": ["msi"]` as the base (the release overlay sets platform-specific targets).
- [ ] Update `scripts/release-config.ts`:
  - Accept `platform: TargetPlatform = currentPlatform()`.
  - Set `bundle.targets` in the overlay:
    - `win32`: `["msi"]`
    - `darwin`: `["dmg", "app"]`
    - `linux`: `["appimage", "deb"]`
  - `win32`: keep exact existing `BRIDGE_SIGN_MODE` (`signtool` | `trusted-signing`) and `BRIDGE_MSIX_PUBLISHER` rules and unsigned warning (`"Unsigned build: set BRIDGE_SIGN_MODE to sign it."`).
  - `darwin`:
    - Read `APPLE_SIGNING_IDENTITY`.
    - Check Apple notarization groups:
      - API key group: `APPLE_API_KEY`, `APPLE_API_ISSUER`, `APPLE_API_KEY_PATH`.
      - Apple ID group: `APPLE_ID`, `APPLE_PASSWORD`, `APPLE_TEAM_ID`.
    - If `!identity`:
      - If any notarization var is set, throw `"Set APPLE_SIGNING_IDENTITY when notarization credentials are set."`.
      - `signMode = "none"`, push warning `"Unsigned build: set APPLE_SIGNING_IDENTITY to sign it."`.
    - If `identity`:
      - `signMode = "apple"`.
      - If both notarization groups have any var set, throw `"Use either APPLE_API_KEY or APPLE_ID for notarization, not both."`.
      - If a group is partially set, throw naming the first missing variable (e.g. `"Set APPLE_API_ISSUER for Apple notarization."`).
      - If neither group is set, push warning `"Notarization skipped: set APPLE_API_KEY or APPLE_ID credentials to notarize."`.
      - Never put any Apple credential or identity secret into `overlay` (Tauri reads them from env).
  - `linux`: `signMode = "none"`, no signing warning.
  - Keep updater artifact logic (`TAURI_SIGNING_PRIVATE_KEY` + `BRIDGE_UPDATER_PUBKEY` → `bundle.createUpdaterArtifacts: true`) identical on all three platforms.
- [ ] Update `scripts/release-config.test.ts`:
  - Pass `"win32"` explicitly in existing Windows tests so they pass identically on macOS and Linux CI!
  - Add macOS tests: unsigned warning, signed without notarization warning, signed with API key credentials, signed with Apple ID credentials, partial notarization refusal, conflicting notarization refusal, notarization without identity refusal, no Apple secret ever reaches `overlay`.
  - Add Linux tests: `appimage` + `deb` targets, no signing warning, updater artifacts work.
- [ ] Update `scripts/build-release.ts` to pass `process.platform` (validated to `"win32" | "darwin" | "linux"`).
- [ ] Create `scripts/smoke-release.sh`:
  - Resolves binary path (macOS: `src-tauri/target/release/bundle/macos/Bridge.app/Contents/MacOS/bridge`, falling back to `src-tauri/target/release/bridge`; Linux: `src-tauri/target/release/bridge`).
  - Creates fresh `mktemp -d` `BRIDGE_HOME` (no update URL → no network calls), starts Bridge in background, waits `SECONDS` (default 10), checks `kill -0 "$pid"` (didn't exit early) and `[ -f "$data/history.db" ]`, cleans up process (`kill` + `wait`) and temp dir in `trap ... EXIT`.
- [ ] Update `.github/workflows/build.yml`:
  - Keep `windows` job intact.
  - Add `macos` job (`runs-on: macos-latest`):
    - Checkout, pnpm 10.28.0, Node 24, Rust stable + clippy, `Swatinem/rust-cache@v2`, `pnpm install --frozen-lockfile`.
    - `pnpm lint`, `pnpm typecheck`, `pnpm test`.
    - Verify `jq` (`command -v jq || brew install jq`).
    - `cargo test --manifest-path src-tauri/Cargo.toml --features dev-bins` with `BRIDGE_REQUIRE_JQ: "1"`.
    - `cargo clippy` (default and `--features dev-bins`).
    - Non-fork / non-Dependabot guard for secrets; when `APPLE_CERTIFICATE` is set, decode `.p8` (if `APPLE_API_KEY_BASE64` is set) to `$RUNNER_TEMP/AuthKey.p8`, pass `APPLE_*` and `TAURI_SIGNING_*` env vars to `pnpm release`, and remove the temp `.p8` in `if: always()`.
    - Run `bash scripts/smoke-release.sh`.
    - Upload `bridge-macos` artifact (`src-tauri/target/release/bundle/dmg/*.dmg`, `src-tauri/target/release/bundle/macos/*.app.tar.gz`, `src-tauri/target/release/bundle/macos/*.sig`).
  - Add `linux` job (`runs-on: ubuntu-latest`):
    - `sudo apt-get update && sudo apt-get install -y libwebkit2gtk-4.1-dev libappindicator3-dev librsvg2-dev patchelf libssl-dev build-essential xvfb jq`.
    - Checkout, pnpm 10.28.0, Node 24, Rust stable + clippy, `Swatinem/rust-cache@v2`, `pnpm install --frozen-lockfile`.
    - `pnpm lint`, `pnpm typecheck`, `pnpm test`.
    - `cargo test --manifest-path src-tauri/Cargo.toml --features dev-bins` with `BRIDGE_REQUIRE_JQ: "1"`.
    - `cargo clippy` (default and `--features dev-bins`).
    - `pnpm release` (with updater keys on non-fork/non-Dependabot).
    - `xvfb-run -a bash scripts/smoke-release.sh`.
    - Upload `bridge-linux` artifact (`src-tauri/target/release/bundle/appimage/*.AppImage`, `src-tauri/target/release/bundle/appimage/*.sig`, `src-tauri/target/release/bundle/deb/*.deb`, `src-tauri/target/release/bundle/deb/*.sig`).
- [ ] Update `README.md`:
  - Replace "Requirements (Windows 11)" with Windows, macOS, and Linux requirements (including `brew install azure-cli`, `dotnet tool install --global Microsoft.PowerApps.CLI.Tool`, Linux WebKitGTK dev packages).
  - Document macOS `Cmd` shortcuts vs Windows/Linux `Ctrl` shortcuts.
  - Document Default shell in Settings and `/etc/bridge/policy.json` on macOS/Linux alongside Windows HKLM.
  - Document `.dmg`/`.app` and `AppImage`/`.deb` bundles, macOS signing & notarization environment variables, and `scripts/smoke-release.sh`.

**Verify:**
- `pnpm lint && pnpm typecheck && pnpm test`
- `cargo test --manifest-path src-tauri/Cargo.toml --features dev-bins`
- `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings`
- `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets --features dev-bins -- -D warnings`
- `pnpm e2e` (Windows)
- `bash -n scripts/smoke-release.sh` (syntax check via Git Bash on Windows)
- Validate `.github/workflows/build.yml` YAML syntax via Node (`yaml` package).
