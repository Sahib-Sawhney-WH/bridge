# Part D: Shipping Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Bridge ships as a per-machine MSI and an MSIX, signs itself when signing variables are set, can update itself only when an update URL is configured, and has a complete light theme. A small Settings dialog holds the theme and the update URL.

**Architecture:**
- **Settings (Rust).** A new `settings.rs` owns `~/.bridge/settings.json` and writes it atomically. A new `policy.rs` reads `HKLM\Software\Policies\Bridge\UpdateUrl`, which overrides Settings and locks the field. Two IPCs, `get_settings` and `set_settings`, are the only way the UI reads or changes them.
- **Updater (Rust only).** `tauri-plugin-updater` is registered with a public key compiled in from `BRIDGE_UPDATER_PUBKEY`. A new `update.rs` decides whether a check may happen. With no URL, no pubkey, fake mode or an MSIX install, it never builds an updater, so Bridge makes no network call of its own. The frontend never gets updater permissions. It only sees `update_status`, `check_for_updates` and `install_update`.
- **Theme (frontend).** `tokens.css` gains a full `:root[data-theme="light"]` block. `src/lib/theme.ts` sets `data-theme` on `<html>` from the setting (System follows `prefers-color-scheme`) and announces changes. `TerminalPane` rebuilds the xterm theme from tokens on each change.
- **Packaging (scripts).** `scripts/release-config.ts` is a pure, tested function. It turns `BRIDGE_SIGN_MODE` and the updater variables into a Tauri `--config` overlay. `scripts/build-release.ts` runs `tauri build` with that overlay, then `scripts/package-msix.ps1` packs and signs the MSIX with MakeAppx.
- **CI.** `.github/workflows/build.yml` runs every check, the e2e suite and the release build on `windows-latest`, and uploads the installers.

**Tech Stack:** Tauri 2.12 (`tauri-plugin-updater` 2.13.3, WiX MSI bundler), Rust (`winreg` 0.56 on Windows), React 18 + TS strict, Zustand, TanStack Query, Radix Dialog, Tailwind v4 tokens, Vitest, Playwright over WebView2 CDP, Node 24 (runs `.ts` scripts natively), PowerShell 5.1 + Windows SDK `MakeAppx.exe`/`signtool.exe`, GitHub Actions.

**Spec:** `docs/superpowers/specs/2026-10-19-bridge-v1-completion-design.md`, Part D ("Shipping"), plus "Product principles that bind every part", the Part D items under Testing and Acceptance criteria 4, 5 and 8.

## Global Constraints

- **Works offline and air-gapped.** With no update URL configured, Bridge makes no network calls of its own. That covers the updater, fonts and any frontend `fetch`.
- **Never touch credentials.** Certificates, signing secrets and the updater private key are never committed, logged or written into a config overlay. CI reads them from secret stores. The signing tools read `AZURE_CLIENT_ID`/`AZURE_CLIENT_SECRET`/`AZURE_TENANT_ID` from the environment themselves.
- **Never auto-execute.** An update installs only when you click "Install and restart", never while a run is in progress.
- **Rust:** no `unwrap()`/`expect()` outside tests, `thiserror` errors (`AppError`), `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings` clean.
- **IPC:** all IPC goes through `src/lib/ipc.ts` (ESLint enforces this). No `@tauri-apps/plugin-updater` JS package. The capability file grants no `updater:*` permission.
- **TS strict,** `noUncheckedIndexedAccess` on. No `any` without a comment.
- **Colours** come only from tokens. No hex values in components. Every new foreground/background pair goes into `src/styles/tokens.test.ts`, which now checks both themes.
- **WCAG AA** in both themes. Full keyboard flow: Ctrl+, opens Settings, Esc closes it, visible focus everywhere.
- **Copy:** plain English, second person. Icons are Phosphor, `weight="regular"`, `aria-hidden` when decorative. Live regions use `aria-live="polite"`, never `role="status"` (`StatusStrip` must stay the only status for the e2e strict-mode queries).
- **Dialogs** set `useBridge.setModalOpen(true)` while open, so Ctrl+Enter never runs a hidden form.
- **Commits:** plain messages, with no `Co-Authored-By` line or any other AI attribution line (user rule).
- **Real CLIs:** not needed by anything here. Registry tests use `HKCU`, never `HKLM`.
- **Scope:** don't touch runbooks (Part C, planned alongside), the shell launcher (Part E) or the catalog.
- **Commands:**
  - `pnpm test` (one file: `pnpm test src/styles/tokens.test.ts`), `pnpm lint`, `pnpm typecheck`;
  - `cargo test --manifest-path src-tauri/Cargo.toml`, plus clippy as above;
  - `pnpm e2e` (its `pree2e` builds `bridge.exe` and `fake-cli`);
  - `node scripts/build-release.ts` (release bundle).
  - In PowerShell, put cargo on PATH first: `$env:Path = "$env:USERPROFILE\.cargo\bin;$env:Path"`.

## Review Focus

1. **A broken `settings.json`** (truncated, not JSON, or from a newer Bridge with unknown fields). Bridge must launch with defaults, keep unknown fields' absence harmless, and not overwrite the file until you change a setting. Owner: Task 1 (`malformed_file_loads_defaults_and_is_left_alone`, `unknown_fields_are_ignored`).
2. **An update URL you type with spaces, `http://`, or nothing.** Spaces are trimmed. `http://` and non-URLs are refused inline with "Use an https:// address.". An empty value turns updates off. Owner: Task 1 (`validate_update_url_*`), Task 4 (dialog error test).
3. **A policy value that is present but empty or invalid.** An administrator who sets `UpdateUrl` to `""` means "no updates". Bridge must lock the field and never check. Owner: Task 1 (`empty_or_invalid_policy_turns_updates_off_and_locks`).
4. **A run that starts while an update downloads,** or "Install" clicked during a run. Both are refused with plain messages. Owner: Task 2 (`install_refused_while_running`, `run_refused_while_installing`).
5. **"System" theme when Windows switches light/dark while Bridge is open.** The app and the terminal follow without a restart. Owner: Task 3 (`system_follows_media_query_changes`).

---

## Plan rulings against the spec

1. **The updater lives in Rust only.** The frontend gets three IPCs (`update_status`, `check_for_updates`, `install_update`) and one event (`update://available`). The capability file keeps only `core:default`. A Rust test asserts it contains no `updater:` permission. This keeps every network call behind one Rust gate that tests can see.
2. **The pubkey is compiled in, not committed.** `tauri.conf.json` carries `plugins.updater.pubkey: ""`, because the plugin's config deserializer requires the field. `update.rs` defines `UPDATER_PUBKEY` from `option_env!("BRIDGE_UPDATER_PUBKEY")`, and the plugin builder's `.pubkey(...)` overrides the empty value. A build without the variable can't update at all. Settings then shows "This build can't install updates." and the URL field is disabled.
3. **No updater artifacts unless you can sign them.** `bundle.createUpdaterArtifacts` is never in `tauri.conf.json`. Tauri fails the build when it is set without `TAURI_SIGNING_PRIVATE_KEY`. The release overlay adds it only when that key is present.
4. **The update URL must be `https://`.** The plugin rejects non-https endpoints anyway. Bridge refuses them at save time, with "Use an https:// address.", so you see the reason.
5. **Policy states.** `UpdateUrl` missing means Settings decides. A valid https URL means that URL is used and the field is locked. An empty or invalid value means updates are off and the field is locked. Policy is re-read before every check, so a Group Policy change applies within 24 hours without a restart.
6. **MSIX installs never self-update.** MSIX updates come from App Installer or Intune. `can_update` is false when the running exe path contains a `WindowsApps` component. Fake mode (e2e) also never updates.
7. **Checks are silent on failure.** An offline or failed check logs one `eprintln!` line, without the response body, and shows nothing. A found update shows "Update available: <version>" in the context bar, next to Search commands. That is the app's always-visible status area. The run `StatusStrip` lives in the right pane and belongs to runs.
8. **Install guard.** `install_update` is refused while a run is active: "Wait for the current run to finish, then install.". While an install is downloading, `run_command` is refused: "Bridge is installing an update.". The UI disables the button during a run, but the backend check is the real guard.
9. **Theme selector.** Dark stays on `:root`. Light is `:root[data-theme="light"]`, so it outranks `:root` without `!important`. `<html>` always carries `data-theme="light"` or `data-theme="dark"`, resolved from the setting. "System" resolves through `matchMedia("(prefers-color-scheme: dark)")` and follows its `change` events. The native title bar follows too: `set_settings` and startup call `window.set_theme` (System → `None`).
10. **No theme flash.** `main.tsx` awaits `ipc.getSettings()` for at most 300 ms before the first render and applies the theme. On timeout or error it renders with System.
11. **Light token values** are fixed in Task 3. Every AA pair computes ≥ 4.5:1 (checked while writing this plan). Light ANSI colours are dark on the white terminal, and each one also passes 4.5:1 on light `--bg-sunken`. Dark ANSI colours are unchanged and not AA-tested; CLIs choose them.
12. **`defaultShell`** is stored in `settings.json` (`null` today) with no UI. Part E adds the control. Unknown fields in the file are ignored on read. They are dropped on the next write, which is acceptable for a single-user file.
13. **A broken `settings.json`** loads defaults, logs the reason once, and is left on disk until the first change overwrites it.
14. **Installers.** `bundle.targets` becomes `["msi"]`. NSIS defaults to per-user, which is wrong for Intune. Part E adds its own targets. Tauri's WiX template already declares `InstallScope="perMachine"`. The plan also pins `wix.upgradeCode` so a later identifier change can't orphan installs.
15. **WebView2 is bundled offline in the MSI (settled; the user accepted the size).** `webviewInstallMode` is `offlineInstaller`, because the default bootstrapper downloads at install time and breaks air-gapped installs. Each MSI is about 130 MB larger. The MSIX doesn't carry WebView2, because Windows 11 and current Windows 10 ship it.
16. **Signing is driven by an overlay, not by `tauri.conf.json`.** `BRIDGE_SIGN_MODE=signtool` sets `certificateThumbprint`/`digestAlgorithm`/`timestampUrl`. `BRIDGE_SIGN_MODE=trusted-signing` sets `signCommand` to `artifact-signing-cli` (the renamed `trusted-signing-cli`, 0.12.0) in object form. Tauri signs `bridge.exe` and the MSI. `package-msix.ps1` signs the MSIX the same way.
17. **The unsigned warning** is exactly one line: `Unsigned build: set BRIDGE_SIGN_MODE to sign it.`
18. **Build scripts are TypeScript run by Node 24** (type stripping, no build step). They live in a root `scripts/` folder. `src-tauri/scripts/` is bundled into the app, so it stays for runtime scripts only.
19. **CI also runs `pnpm e2e`.** Acceptance 8 asks for e2e on Windows at each merge, and `windows-latest` has WebView2.

## File map

| File | Change | Responsibility |
|---|---|---|
| `src-tauri/src/settings.rs` | create | `Settings`, `Theme`, `SettingsPatch`, `SettingsStore` (load, atomic save), `validate_update_url`, `update_config` |
| `src-tauri/src/policy.rs` | create | `Policy`, `parse_policy`, `read_policy` (HKLM on Windows, `Unset` elsewhere) |
| `src-tauri/src/update.rs` | create | `UPDATER_PUBKEY`, `can_update`, `check_if_enabled`, `UpdateState`, `spawn_loop`, `check_now`, `install` |
| `src-tauri/src/ipc.rs` | modify | `get_settings`, `set_settings`, `update_status`, `check_for_updates`, `install_update`; `run_command` refuses while installing |
| `src-tauri/src/lib.rs` | modify | `mod` lines, register updater plugin, manage `SettingsState` + `UpdateState`, apply window theme, start the update loop |
| `src-tauri/Cargo.toml` | modify | `tauri-plugin-updater = "2.13.3"`; `[target.'cfg(windows)'.dependencies] winreg = "0.56.0"` |
| `src-tauri/tauri.conf.json` | modify | `bundle.targets`, `publisher`, `copyright`, `shortDescription`, `windows.webviewInstallMode`, `windows.wix.upgradeCode`, `plugins.updater` |
| `src/styles/tokens.css` | modify | `:root[data-theme="light"]` block |
| `src/styles/tokens.test.ts` | modify | both themes, completeness, light ANSI |
| `src/lib/theme.ts` (+ test) | create | `resolveTheme`, `applyTheme`, `onThemeChange` |
| `src/features/terminal/xtermTheme.ts` (+ test) | create | `xtermTheme(read)` |
| `src/features/terminal/TerminalPane.tsx` | modify | use `xtermTheme`, rebuild on theme change |
| `src/main.tsx` | modify | apply theme before first render |
| `src/lib/schema.ts`, `src/lib/ipc.ts` | modify | settings/update types and wrappers |
| `src/lib/store.ts` | modify | `settingsOpen`, `setSettingsOpen` |
| `src/features/settings/SettingsDialog.tsx` (+ test) | create | theme radios, update URL |
| `src/features/settings/UpdateNotice.tsx` (+ test) | create | "Update available" button + popover |
| `src/features/contexts/ContextBar.tsx` | modify | Settings button, `UpdateNotice` |
| `src/features/palette/Palette.tsx` (+ test) | modify | "Open Settings" action item |
| `src/App.tsx` (+ test) | modify | Ctrl+, ; mount dialog; theme effect; update event |
| `src/lib/noNetwork.test.ts` | create | no network APIs in frontend source |
| `scripts/release-config.ts` (+ test) | create | `releasePlan(env)` |
| `scripts/build-release.ts` | create | runs `tauri build --config <overlay>` and the MSIX script |
| `scripts/package-msix.ps1` | create | layout, MakeAppx, optional signing |
| `packaging/msix/AppxManifest.xml` | create | manifest template |
| `tsconfig.json`, `vite.config.ts`, `eslint.config.js`, `package.json` | modify | include `scripts/`, Node globals, `release` script |
| `.github/workflows/build.yml` | create | CI |
| `e2e/settings.spec.ts` | create | theme switch e2e |
| `README.md` | modify | "Installing and updating", "Settings and themes" |

## Dependency graph

```
Task 1 (settings + policy, Rust) ──► Task 2 (updater, Rust) ──┐
Task 3 (light theme + theme.ts) ──────────────────────────────┼─► Task 4 (Settings UI, update notice) ─► Task 6 (CI, e2e, README)
Task 5 (packaging scripts) ───────────────────────────────────┘
```

Tasks 1, 3 and 5 can run in parallel. Task 3 adds the settings types and `ipc.getSettings`/`ipc.setSettings` wrappers; it needs Task 1's IPC to exist at runtime only (`main.tsx` falls back on error).

---

### Task 1: Settings and policy (Rust) — model tier: sonnet

**Files:**
- Create: `src-tauri/src/settings.rs`, `src-tauri/src/policy.rs`
- Modify: `src-tauri/src/lib.rs`, `src-tauri/src/ipc.rs`, `src-tauri/Cargo.toml`

**Interfaces:**
- Produces (Rust, `crate::settings`):
  ```rust
  #[derive(Serialize, Deserialize, Clone, Copy, Debug, Default, PartialEq, Eq)]
  #[serde(rename_all = "lowercase")]
  pub enum Theme { #[default] System, Light, Dark }

  #[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
  #[serde(rename_all = "camelCase", default)]
  pub struct Settings { pub theme: Theme, pub update_url: Option<String>, pub default_shell: Option<String> }

  #[derive(Deserialize, Default, Debug)]
  #[serde(rename_all = "camelCase")]
  pub struct SettingsPatch { pub theme: Option<Theme>, /* Some("") clears */ pub update_url: Option<String> }

  pub struct SettingsStore { /* path + Mutex<Settings> */ }
  impl SettingsStore {
      pub fn open(path: PathBuf) -> Self;            // never fails
      pub fn get(&self) -> AppResult<Settings>;
      pub fn update(&self, patch: SettingsPatch, policy: &Policy) -> AppResult<Settings>;
  }
  pub fn validate_update_url(raw: &str) -> AppResult<Option<tauri::Url>>; // "" → None
  pub struct UpdateConfig { pub url: Option<tauri::Url>, pub locked: bool }
  pub fn update_config(settings: &Settings, policy: &Policy) -> UpdateConfig;
  ```
- Produces (`crate::policy`):
  ```rust
  #[derive(Debug, Clone, PartialEq)]
  pub enum Policy { Unset, UpdateUrl(tauri::Url), UpdatesOff }
  pub fn parse_policy(raw: Option<String>) -> Policy;
  pub fn read_policy() -> Policy; // Windows: HKLM\Software\Policies\Bridge, value UpdateUrl; else Unset
  #[cfg(windows)] pub fn read_policy_at(root: &winreg::RegKey, subkey: &str) -> Policy;
  ```
- Produces (`crate::ipc`): `pub struct SettingsState { pub store: SettingsStore }`, managed in `lib.rs`.
  - `#[tauri::command] get_settings(app, settings: State<SettingsState>) -> AppResult<SettingsView>`
  - `#[tauri::command] set_settings(app, settings: State<SettingsState>, patch: SettingsPatch) -> AppResult<SettingsView>`
  - `SettingsView` (camelCase): `theme`, `updateUrl: Option<String>` (the effective URL, the policy's when locked), `updateUrlLocked: bool`, `canUpdate: bool`, `defaultShell: Option<String>`. `canUpdate` comes from `crate::update::can_update(...)`. Until Task 2 lands, add `update.rs` with only `UPDATER_PUBKEY` and `can_update` (Task 2 fills in the rest).
- `update.rs` stub in this task:
  ```rust
  pub const UPDATER_PUBKEY: &str = match option_env!("BRIDGE_UPDATER_PUBKEY") { Some(k) => k, None => "" };
  /// False without a compiled-in key, in fake mode, or when running from an MSIX (a `WindowsApps` path component).
  pub fn can_update(pubkey: &str, exe: &std::path::Path, fake: bool) -> bool;
  ```

- [ ] **Step 1: Write the failing tests** in `settings.rs` (`#[cfg(test)] mod tests`, using `tempfile`):

```rust
#[test]
fn missing_file_loads_defaults() {
    let dir = tempfile::tempdir().unwrap();
    let s = SettingsStore::open(dir.path().join("settings.json"));
    assert_eq!(s.get().unwrap(), Settings::default());
    assert!(!dir.path().join("settings.json").exists());
}

#[test]
fn malformed_file_loads_defaults_and_is_left_alone() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("settings.json");
    std::fs::write(&path, "{ not json").unwrap();
    let s = SettingsStore::open(path.clone());
    assert_eq!(s.get().unwrap(), Settings::default());
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "{ not json");
}

#[test]
fn unknown_fields_are_ignored() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("settings.json");
    std::fs::write(&path, r#"{"theme":"light","futureThing":42}"#).unwrap();
    assert_eq!(SettingsStore::open(path).get().unwrap().theme, Theme::Light);
}

#[test]
fn update_writes_atomically_and_round_trips() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("settings.json");
    let s = SettingsStore::open(path.clone());
    let out = s.update(SettingsPatch { theme: Some(Theme::Dark), update_url: Some(" https://updates.contoso.com/bridge.json ".into()) }, &Policy::Unset).unwrap();
    assert_eq!(out.update_url.as_deref(), Some("https://updates.contoso.com/bridge.json"));
    assert!(!dir.path().join("settings.json.tmp").exists());
    let json: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
    assert_eq!(json, serde_json::json!({"theme":"dark","updateUrl":"https://updates.contoso.com/bridge.json","defaultShell":null}));
    assert_eq!(SettingsStore::open(path).get().unwrap(), out);
}

#[test]
fn empty_update_url_turns_updates_off() {
    let dir = tempfile::tempdir().unwrap();
    let s = SettingsStore::open(dir.path().join("settings.json"));
    s.update(SettingsPatch { theme: None, update_url: Some("https://a.example/u.json".into()) }, &Policy::Unset).unwrap();
    let out = s.update(SettingsPatch { theme: None, update_url: Some("   ".into()) }, &Policy::Unset).unwrap();
    assert_eq!(out.update_url, None);
}

#[test]
fn validate_update_url_refuses_http_and_junk() {
    for bad in ["http://updates.contoso.com/u.json", "updates.contoso.com", "file:///c:/u.json", "https://"] {
        let err = validate_update_url(bad).unwrap_err().to_string();
        assert_eq!(err, "Use an https:// address.", "{bad}");
    }
    assert_eq!(validate_update_url("").unwrap(), None);
}

#[test]
fn locked_url_cannot_be_changed() {
    let dir = tempfile::tempdir().unwrap();
    let s = SettingsStore::open(dir.path().join("settings.json"));
    let policy = Policy::UpdateUrl("https://corp.example/u.json".parse().unwrap());
    let err = s.update(SettingsPatch { theme: None, update_url: Some("https://mine.example/u.json".into()) }, &policy).unwrap_err();
    assert_eq!(err.to_string(), "Your organization sets the update address.");
    // The theme can still change under a policy.
    assert_eq!(s.update(SettingsPatch { theme: Some(Theme::Light), update_url: None }, &policy).unwrap().theme, Theme::Light);
}

#[test]
fn update_config_prefers_policy() {
    let mine = Settings { update_url: Some("https://mine.example/u.json".into()), ..Settings::default() };
    let c = update_config(&mine, &Policy::Unset);
    assert_eq!((c.url.map(|u| u.to_string()), c.locked), (Some("https://mine.example/u.json".into()), false));
    let c = update_config(&mine, &Policy::UpdateUrl("https://corp.example/u.json".parse().unwrap()));
    assert_eq!((c.url.map(|u| u.to_string()), c.locked), (Some("https://corp.example/u.json".into()), true));
    let c = update_config(&mine, &Policy::UpdatesOff);
    assert_eq!((c.url, c.locked), (None, true));
    assert!(update_config(&Settings::default(), &Policy::Unset).url.is_none());
}
```

  In `policy.rs`:

```rust
#[test]
fn empty_or_invalid_policy_turns_updates_off_and_locks() {
    assert_eq!(parse_policy(None), Policy::Unset);
    assert_eq!(parse_policy(Some("".into())), Policy::UpdatesOff);
    assert_eq!(parse_policy(Some("  ".into())), Policy::UpdatesOff);
    assert_eq!(parse_policy(Some("http://corp.example/u.json".into())), Policy::UpdatesOff);
    assert_eq!(parse_policy(Some(" https://corp.example/u.json ".into())), Policy::UpdateUrl("https://corp.example/u.json".parse().unwrap()));
}

#[cfg(windows)]
#[test]
fn reads_the_registry_value() {
    use winreg::{enums::HKEY_CURRENT_USER, RegKey};
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let sub = format!("Software\\BridgeTest-{}\\Policies\\Bridge", std::process::id());
    assert_eq!(read_policy_at(&hkcu, &sub), Policy::Unset);
    let (key, _) = hkcu.create_subkey(&sub).unwrap();
    key.set_value("UpdateUrl", &"https://corp.example/u.json").unwrap();
    assert_eq!(read_policy_at(&hkcu, &sub), Policy::UpdateUrl("https://corp.example/u.json".parse().unwrap()));
    let _ = hkcu.delete_subkey_all(format!("Software\\BridgeTest-{}", std::process::id()));
}
```

  In `update.rs` (stub):

```rust
#[test]
fn can_update_needs_a_key_and_a_normal_install() {
    let exe = std::path::Path::new(r"C:\Program Files\Bridge\bridge.exe");
    assert!(!can_update("", exe, false));
    assert!(can_update("KEY", exe, false));
    assert!(!can_update("KEY", exe, true));
    assert!(!can_update("KEY", std::path::Path::new(r"C:\Program Files\WindowsApps\Bridge_0.1.0.0_x64__abc\bridge.exe"), false));
}
```

- [ ] **Step 2: Run them to verify they fail.** Run: `cargo test --manifest-path src-tauri/Cargo.toml settings policy update`. Expected: compile errors (modules don't exist).

- [ ] **Step 3: Implement.**
  - `Cargo.toml`: add `[target.'cfg(windows)'.dependencies]` with `winreg = "0.56.0"`.
  - `settings.rs`: `open` reads the file. A missing file means defaults. A read or parse error means defaults plus one `eprintln!("Settings could not be read, so Bridge uses defaults: {err}")`. Save writes `settings.json.tmp`, then renames (same pattern as `catalog::cache::write`), creating the parent folder first. `update` validates the URL, refuses a URL change under `Policy::UpdateUrl`/`UpdatesOff` with `AppError::Invalid("Your organization sets the update address.")`, saves, then swaps the in-memory value. Invalid URLs return `AppError::Invalid("Use an https:// address.")`. A valid URL needs scheme `https` and a non-empty host.
  - `policy.rs`: `read_policy` opens `HKLM\Software\Policies\Bridge` read-only through `read_policy_at`. A missing key or value means `Unset`. Any other registry error means `UpdatesOff`, because policy exists but can't be trusted. Non-Windows returns `Unset`. Part E adds `/etc/bridge/policy.json`.
  - `lib.rs`: `pub mod settings; pub mod policy; pub mod update;`. In `setup`: `app.manage(ipc::SettingsState { store: settings::SettingsStore::open(paths::bridge_home().join("settings.json")) })`. Then apply the window theme: `main` window `set_theme(match theme { System => None, Light => Some(tauri::Theme::Light), Dark => Some(tauri::Theme::Dark) })`, ignoring errors. Register `ipc::get_settings` and `ipc::set_settings`.
  - `ipc.rs`: `set_settings` calls `store.update(patch, &policy::read_policy())`, re-applies the window theme, and returns the view. Both commands build `SettingsView` through one private `fn view(settings: &Settings, policy: &Policy) -> SettingsView`. It uses `can_update(UPDATER_PUBKEY, &std::env::current_exe()?, crate::fake_mode())`.

- [ ] **Step 4: Run the tests.** Run: `cargo test --manifest-path src-tauri/Cargo.toml`, then clippy. Expected: all pass, clippy clean.

- [ ] **Step 5: Commit.**

```bash
git add src-tauri/Cargo.toml src-tauri/Cargo.lock src-tauri/src/settings.rs src-tauri/src/policy.rs src-tauri/src/update.rs src-tauri/src/lib.rs src-tauri/src/ipc.rs
git commit -m "feat(settings): settings.json with atomic writes and an update-URL policy override"
```

---

### Task 2: Opt-in updater (Rust) — model tier: opus

**Files:**
- Modify: `src-tauri/src/update.rs`, `src-tauri/src/ipc.rs`, `src-tauri/src/lib.rs`, `src-tauri/Cargo.toml`, `src-tauri/tauri.conf.json`

**Interfaces:**
- Consumes: `settings::{update_config, UpdateConfig}`, `policy::read_policy`, `ipc::SettingsState`, `update::{UPDATER_PUBKEY, can_update}` (Task 1).
- Produces (`crate::update`):
  ```rust
  #[derive(Serialize, Clone, Debug, PartialEq)]
  #[serde(rename_all = "camelCase")]
  pub struct UpdateInfo { pub version: String, pub notes: Option<String> }

  /// The only gate in front of the network. `check` is called at most once, and only when
  /// `can_update` is true and `cfg.url` is Some.
  pub async fn check_if_enabled<F, Fut>(cfg: &UpdateConfig, can_update: bool, check: F) -> Option<UpdateInfo>
  where F: FnOnce(tauri::Url) -> Fut, Fut: std::future::Future<Output = Option<UpdateInfo>>;

  pub struct UpdateState { /* Mutex<Option<tauri_plugin_updater::Update>>, AtomicBool installing */ }
  impl UpdateState {
      pub fn new() -> Self;
      pub fn info(&self) -> AppResult<Option<UpdateInfo>>;
      pub fn installing(&self) -> bool;
  }
  pub const CHECK_EVERY: std::time::Duration = std::time::Duration::from_secs(24 * 60 * 60);
  pub fn spawn_loop(app: tauri::AppHandle);            // check now, then every CHECK_EVERY
  pub async fn check_now(app: &tauri::AppHandle) -> Option<UpdateInfo>; // emits "update://available" when found
  pub async fn install(app: &tauri::AppHandle, runner_busy: bool) -> AppResult<()>;
  ```
- IPC (`ipc.rs`): `update_status(updates: State<UpdateState>) -> AppResult<Option<UpdateInfo>>`, `check_for_updates(app) -> AppResult<Option<UpdateInfo>>`, `install_update(app, state: State<AppState>) -> AppResult<()>`. Event `update://available` with an `UpdateInfo` payload.
- `run_command` gains `updates: State<'_, UpdateState>` and refuses first thing when `updates.installing()`.

- [ ] **Step 1: Write the failing tests** in `update.rs`:

```rust
fn cfg(url: Option<&str>) -> UpdateConfig {
    UpdateConfig { url: url.map(|u| u.parse().unwrap()), locked: false }
}

#[tokio::test]
async fn no_url_means_no_network() {
    let calls = std::sync::atomic::AtomicUsize::new(0);
    let out = check_if_enabled(&cfg(None), true, |_| async { calls.fetch_add(1, Ordering::SeqCst); None }).await;
    assert_eq!(out, None);
    assert_eq!(calls.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn no_key_or_msix_means_no_network() {
    let calls = std::sync::atomic::AtomicUsize::new(0);
    let out = check_if_enabled(&cfg(Some("https://u.example/u.json")), false, |_| async { calls.fetch_add(1, Ordering::SeqCst); None }).await;
    assert_eq!(out, None);
    assert_eq!(calls.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn a_url_checks_exactly_that_url_once() {
    let seen = std::sync::Mutex::new(Vec::new());
    let out = check_if_enabled(&cfg(Some("https://u.example/u.json")), true, |u| async {
        seen.lock().unwrap().push(u.to_string());
        Some(UpdateInfo { version: "0.2.0".into(), notes: None })
    }).await;
    assert_eq!(out.map(|i| i.version), Some("0.2.0".into()));
    assert_eq!(*seen.lock().unwrap(), vec!["https://u.example/u.json".to_string()]);
}

#[test]
fn checks_every_24_hours() {
    assert_eq!(CHECK_EVERY.as_secs(), 86_400);
}

#[test]
fn install_refused_while_running() {
    assert_eq!(install_guard(true, false).unwrap_err().to_string(), "Wait for the current run to finish, then install.");
    assert_eq!(install_guard(false, false).unwrap_err().to_string(), "There's no update to install.");
    assert!(install_guard(false, true).is_ok());
}
```

  `install_guard(runner_busy: bool, has_update: bool) -> AppResult<()>` is a private helper that `install` calls before touching the network.

  In `ipc.rs` tests:

```rust
#[test]
fn run_refused_while_installing() {
    let updates = crate::update::UpdateState::new();
    updates.set_installing_for_test(true);
    assert_eq!(refuse_if_installing(&updates).unwrap_err().to_string(), "Bridge is installing an update.");
}

#[test]
fn the_webview_gets_no_updater_permissions() {
    let caps = std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/capabilities/default.json")).unwrap();
    assert!(!caps.contains("updater:"), "the frontend must not call the updater directly");
}
```

  `refuse_if_installing(&UpdateState) -> AppResult<()>` is the helper `run_command` calls. `set_installing_for_test` is `#[cfg(test)]`.

- [ ] **Step 2: Run them to verify they fail.** Run: `cargo test --manifest-path src-tauri/Cargo.toml update`. Expected: compile errors.

- [ ] **Step 3: Implement.**
  - `Cargo.toml`: `tauri-plugin-updater = "2.13.3"`. Keep its default features. Check that `Cargo.lock` still resolves `tauri` 2.12.x.
  - `tauri.conf.json`: add a top-level `"plugins": { "updater": { "pubkey": "", "windows": { "installMode": "passive" } } }`. Leave `endpoints` out. URLs come only from `UpdaterBuilder::endpoints` at runtime.
  - `lib.rs`: `.plugin(tauri_plugin_updater::Builder::new().pubkey(update::UPDATER_PUBKEY).build())` on the builder. Add `app.manage(update::UpdateState::new())` and `update::spawn_loop(app.handle().clone())` at the end of `setup`. Register the three IPCs.
  - `check_now`:
    1. Build `UpdateConfig` from `SettingsState` + `read_policy()`.
    2. Call `check_if_enabled` with a closure that builds `app.updater_builder().endpoints(vec![url])?.timeout(Duration::from_secs(30)).build()?.check().await`.
    3. Map `Ok(Some(update))` to `UpdateInfo { version: update.version.clone(), notes: update.body.clone() }` and store the `Update` in `UpdateState`.
    4. Map any `Err` to `eprintln!("Update check failed: {err}")` and `None`.
    5. Emit `update://available` when found.
  - `spawn_loop`: `tauri::async_runtime::spawn` a loop of `check_now` then `tokio::time::sleep(CHECK_EVERY)`.
  - `install`:
    1. Run `install_guard(runner_busy, pending.is_some())`.
    2. Set `installing`.
    3. Run `update.download_and_install(|_, _| {}, || {}).await`, mapping errors to `AppError::Process(format!("The update couldn't be installed: {err}"))`.
    4. Clear `installing` on error.
    5. On success, call `app.restart()`. On Windows the MSI installer closes Bridge itself.
  - `check_for_updates` IPC: `Ok(update::check_now(&app).await)`. `set_settings` also spawns `check_now` when the effective URL changed to `Some`.

- [ ] **Step 4: Run the tests.** Run: `cargo test --manifest-path src-tauri/Cargo.toml`, clippy, then `pnpm tauri dev` once. Expected: tests pass, clippy clean. The app starts with no `Update check failed` line in the console, because no URL is set.

- [ ] **Step 5: Commit.**

```bash
git add src-tauri/Cargo.toml src-tauri/Cargo.lock src-tauri/tauri.conf.json src-tauri/src/update.rs src-tauri/src/ipc.rs src-tauri/src/lib.rs
git commit -m "feat(update): opt-in, signature-checked updates that never run without a URL"
```

---

### Task 3: Light theme and theme switching — model tier: sonnet

**Files:**
- Modify: `src/styles/tokens.css`, `src/styles/tokens.test.ts`, `src/features/terminal/TerminalPane.tsx`, `src/main.tsx`, `src/lib/schema.ts`, `src/lib/ipc.ts`
- Create: `src/lib/theme.ts`, `src/lib/theme.test.ts`, `src/features/terminal/xtermTheme.ts`, `src/features/terminal/xtermTheme.test.ts`

**Interfaces:**
- Produces (`src/lib/schema.ts`):
  ```ts
  export type Theme = "system" | "light" | "dark";
  export type Settings = { theme: Theme; updateUrl: string | null; updateUrlLocked: boolean; canUpdate: boolean; defaultShell: string | null };
  export type SettingsPatch = { theme?: Theme; updateUrl?: string };
  export type UpdateInfo = { version: string; notes: string | null };
  ```
- Produces (`ipc.ts`): `getSettings: () => invoke<Settings>("get_settings")`, `setSettings: (patch: SettingsPatch) => invoke<Settings>("set_settings", { patch })`.
- Produces (`src/lib/theme.ts`):
  ```ts
  export type Resolved = "light" | "dark";
  export function resolveTheme(theme: Theme, prefersDark: boolean): Resolved;
  /** Sets <html data-theme>, follows the OS while theme is "system", and notifies listeners. Returns a cleanup. */
  export function applyTheme(theme: Theme): () => void;
  export function onThemeChange(cb: (t: Resolved) => void): () => void;
  ```
- Produces (`xtermTheme.ts`): `export function xtermTheme(read: (cssVar: string) => string): ITheme` (`ITheme` from `@xterm/xterm`). It returns exactly the mapping `TerminalPane` builds today.

- [ ] **Step 1: Write the failing tests.**

  Replace `src/styles/tokens.test.ts`'s `token()` with per-block parsing. Keep `luminance`, `contrast` and `pairs`, then:

```ts
function block(selector: string): Record<string, string> {
  const start = css.indexOf(`${selector} {`);
  if (start < 0) throw new Error(`${selector} block not found`);
  const body = css.slice(start, css.indexOf("}", start));
  return Object.fromEntries([...body.matchAll(/--([\w-]+):\s*([^;]+);/g)].map((m) => [m[1]!, m[2]!.trim()]));
}
const dark = block(":root");
const lightOnly = block(':root[data-theme="light"]');
const light = { ...dark, ...lightOnly };
const hex = (theme: Record<string, string>, name: string) => {
  const v = theme[name];
  if (!v || !/^#[0-9a-fA-F]{6}$/.test(v)) throw new Error(`--${name} is not a hex colour: ${v}`);
  return v;
};

describe.each([["dark", dark], ["light", light]] as const)("%s theme", (_name, theme) => {
  test.each(pairs)("%s on %s meets WCAG AA (4.5:1)", (fg, bg) => {
    expect(contrast(hex(theme, fg), hex(theme, bg))).toBeGreaterThanOrEqual(4.5);
  });
});

test("the light theme redefines every token", () => {
  expect(Object.keys(lightOnly).sort()).toEqual(Object.keys(dark).sort());
});

const ansi = ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white"].flatMap((c) => [`ansi-${c}`, `ansi-bright-${c}`]).filter((n) => n !== "ansi-bright-white");
test.each(ansi)("light %s is readable on the terminal", (name) => {
  expect(contrast(hex(light, name), hex(light, "bg-sunken"))).toBeGreaterThanOrEqual(4.5);
});
```

  Add `["text-faint", "chrome"]` to `pairs`: the Settings button sits on the context bar (Task 4). It passes in dark (5.40) and light (5.17). Don't add `text-faint` on `border`, because dark fails it (4.25). Nothing new uses `text-faint` on a highlighted row.

  `src/lib/theme.test.ts`:

```ts
function mockMedia(dark: boolean) {
  const listeners: ((e: { matches: boolean }) => void)[] = [];
  const mql = { matches: dark, addEventListener: (_: string, cb: (e: { matches: boolean }) => void) => listeners.push(cb), removeEventListener: vi.fn() };
  vi.stubGlobal("matchMedia", vi.fn(() => mql));
  return (next: boolean) => { mql.matches = next; listeners.forEach((cb) => cb({ matches: next })); };
}

test("resolveTheme", () => {
  expect(resolveTheme("light", true)).toBe("light");
  expect(resolveTheme("dark", false)).toBe("dark");
  expect(resolveTheme("system", true)).toBe("dark");
  expect(resolveTheme("system", false)).toBe("light");
});

test("applyTheme sets data-theme and notifies", () => {
  mockMedia(true);
  const seen: string[] = [];
  const off = onThemeChange((t) => seen.push(t));
  const cleanup = applyTheme("light");
  expect(document.documentElement.dataset.theme).toBe("light");
  applyTheme("dark")();
  expect(document.documentElement.dataset.theme).toBe("dark");
  expect(seen).toEqual(["light", "dark"]);
  off(); cleanup();
});

test("system_follows_media_query_changes", () => {
  const flip = mockMedia(false);
  const cleanup = applyTheme("system");
  expect(document.documentElement.dataset.theme).toBe("light");
  flip(true);
  expect(document.documentElement.dataset.theme).toBe("dark");
  cleanup();
  flip(false);
  expect(document.documentElement.dataset.theme).toBe("dark"); // no longer following after cleanup
});
```

  `xtermTheme.test.ts`:

```ts
test("maps every token to the xterm theme", () => {
  const t = xtermTheme((name) => `v(${name})`);
  expect(t.background).toBe("v(--bg-sunken)");
  expect(t.foreground).toBe("v(--text)");
  expect(t.cursor).toBe("v(--accent)");
  expect(t.selectionBackground).toBe("v(--selection)");
  expect(t.brightMagenta).toBe("v(--ansi-bright-magenta)");
  expect(Object.keys(t)).toHaveLength(21);
});
```

- [ ] **Step 2: Run them to verify they fail.** Run: `pnpm test src/styles src/lib/theme.test.ts src/features/terminal/xtermTheme.test.ts`. Expected: FAIL (no light block; modules missing).

- [ ] **Step 3: Implement.**
  - Update the header comment in `tokens.css` to `/* Graphite. Dark is the default; [data-theme="light"] on <html> switches every token. */`. Add after the `:root` block:

```css
:root[data-theme="light"] {
  color-scheme: light;
  --bg: #f7f7f8;
  --bg-sunken: #ffffff;
  --bg-raised: #ffffff;
  --chrome: #eeeff1;
  --border: #e3e5e8;
  --border-strong: #c9ccd2;
  --text: #1b1d21;
  --text-muted: #4f545d;
  --text-faint: #5f646d;
  --accent: #0e7563;
  --accent-text: #0b6b5a;
  --on-accent: #ffffff;
  --danger-bg: #fdeceb;
  --danger: #b3261e;
  --on-danger: #ffffff;
  --warn: #8a5300;
  --elevation-pop: 0 18px 48px rgb(27 29 33 / 0.16);
  --scrim: rgb(27 29 33 / 0.32);
  --selection: rgb(14 117 99 / 0.22);
  --ansi-black: #1b1d21;
  --ansi-bright-black: #5f646d;
  --ansi-red: #b3261e;
  --ansi-bright-red: #9a1d17;
  --ansi-green: #0b6b5a;
  --ansi-bright-green: #08594b;
  --ansi-yellow: #8a5300;
  --ansi-bright-yellow: #704300;
  --ansi-blue: #2457b8;
  --ansi-bright-blue: #1c4796;
  --ansi-magenta: #8a3fb0;
  --ansi-bright-magenta: #73338f;
  --ansi-cyan: #0d6e80;
  --ansi-bright-cyan: #0a5a69;
  --ansi-white: #4f545d;
  --ansi-bright-white: #1b1d21;
}
```

  - `theme.ts`: listeners in a module-level `Set`. `applyTheme` removes any previous media listener before adding one. It notifies only when the resolved value changes from the last notified value (the first call always notifies).
  - `TerminalPane.tsx`: replace the inline `theme: {…}` with `theme: xtermTheme(cssVar)`. Add `onThemeChange(() => { term.options.theme = xtermTheme(cssVar); })` to `subs`, wrapping its sync unsubscribe as `Promise.resolve(off)` so the existing cleanup works unchanged.
  - `main.tsx`: wrap the render in `async function boot()`. Don't use top-level `await`, because Vite's default build target rejects it. Before `createRoot`, run `const settings = await Promise.race([ipc.getSettings().catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), 300))]); applyTheme(settings?.theme ?? "system");`. Then call `void boot()`. `App` (Task 4) takes over from here.

- [ ] **Step 4: Run all checks.** Run: `pnpm test`, `pnpm lint`, `pnpm typecheck`. Expected: all pass. If a light pair fails, adjust only the light value and say which one in the commit body.

- [ ] **Step 5: Look at it.** Run `pnpm tauri dev`. In devtools, run `document.documentElement.dataset.theme = "light"`. The palette, form, results table, context bar and PROD badge should all read correctly with no dark leftovers. The terminal recolours only after the Settings change in Task 4. That's expected here.

- [ ] **Step 6: Commit.**

```bash
git add src/styles src/lib/theme.ts src/lib/theme.test.ts src/lib/schema.ts src/lib/ipc.ts src/features/terminal src/main.tsx
git commit -m "feat(theme): complete light token set, AA tests for both themes, terminal follows the theme"
```

---

### Task 4: Settings dialog, update notice and the no-network guard — model tier: opus

**Files:**
- Create: `src/features/settings/SettingsDialog.tsx`, `SettingsDialog.test.tsx`, `UpdateNotice.tsx`, `UpdateNotice.test.tsx`, `src/lib/noNetwork.test.ts`
- Modify: `src/lib/ipc.ts`, `src/lib/store.ts`, `src/App.tsx`, `src/App.test.tsx`, `src/features/contexts/ContextBar.tsx`, `src/features/palette/Palette.tsx`, `src/features/palette/Palette.test.tsx`

**Interfaces:**
- Consumes: Task 3's types, `getSettings`/`setSettings`, `applyTheme`. Task 2's IPC names.
- Produces (`ipc.ts`):
  - `updateStatus: () => invoke<UpdateInfo | null>("update_status")`
  - `checkForUpdates: () => invoke<UpdateInfo | null>("check_for_updates")`
  - `installUpdate: () => invoke<void>("install_update")`
  - `events.onUpdateAvailable: (cb: (u: UpdateInfo) => void) => listen<UpdateInfo>("update://available", …)`
- Produces (`store.ts`): `settingsOpen: boolean; setSettingsOpen: (open: boolean) => void`. `setSettingsOpen(true)` also closes the palette.
- Query keys: `["settings"]` (staleTime Infinity) and `["update"]`.

**Copy (exact):**
- Dialog title "Settings". Theme group legend "Theme", radios "System", "Light", "Dark".
- Update field label "Check for updates from", input placeholder `https://updates.example.com/bridge.json`, button "Save", hint "Leave it empty to never check. Bridge makes no network calls of its own without it."
- Locked: input disabled, note "Set by your organization's policy." No-key build: input disabled, note "This build can't install updates."
- Notice button "Update available: {version}". Popover button "Install and restart". While a run is active it is disabled, with "Wait for the current run to finish, then install." Install errors show inline.
- Palette action "Open Settings" with `Ctrl ,` shown on the right. It matches when the query is a case-insensitive prefix of any word in "settings theme dark light update preferences".
- Context bar button: `aria-label="Settings (Ctrl ,)"`, Phosphor `GearSix`.

- [ ] **Step 1: Write the failing tests.**

  `SettingsDialog.test.tsx` mocks `../../lib/ipc` with `getSettings`/`setSettings` as `vi.fn`s returning a `Settings` built from a `base` object (`theme: "system", updateUrl: null, updateUrlLocked: false, canUpdate: true, defaultShell: null`):

```tsx
test("picking Light saves it and applies it", async () => {
  render(<Dialog />); // QueryClientProvider + useBridge.setState({ settingsOpen: true })
  await userEvent.click(await screen.findByRole("radio", { name: "Light" }));
  expect(ipc.setSettings).toHaveBeenCalledWith({ theme: "light" });
  await waitFor(() => expect(document.documentElement.dataset.theme).toBe("light"));
});

test("an http address shows the backend's message", async () => {
  ipc.setSettings.mockRejectedValueOnce("Use an https:// address.");
  render(<Dialog />);
  await userEvent.type(await screen.findByLabelText("Check for updates from"), "http://x.example/u.json");
  await userEvent.click(screen.getByRole("button", { name: "Save" }));
  expect(await screen.findByText("Use an https:// address.")).toBeInTheDocument();
});

test("a policy-set address is read-only", async () => {
  settings.current = { ...base, updateUrl: "https://corp.example/u.json", updateUrlLocked: true };
  render(<Dialog />);
  expect(await screen.findByLabelText("Check for updates from")).toBeDisabled();
  expect(screen.getByLabelText("Check for updates from")).toHaveValue("https://corp.example/u.json");
  expect(screen.getByText("Set by your organization's policy.")).toBeInTheDocument();
});

test("a build without an update key can't set an address", async () => {
  settings.current = { ...base, canUpdate: false };
  render(<Dialog />);
  expect(await screen.findByLabelText("Check for updates from")).toBeDisabled();
  expect(screen.getByText("This build can't install updates.")).toBeInTheDocument();
});

test("while open, Ctrl+Enter can't run the form", async () => {
  render(<Dialog />);
  await screen.findByRole("dialog", { name: "Settings" });
  expect(useBridge.getState().modalOpen).toBe(true);
  await userEvent.keyboard("{Escape}");
  expect(useBridge.getState().settingsOpen).toBe(false);
  expect(useBridge.getState().modalOpen).toBe(false);
});
```

  `UpdateNotice.test.tsx`:

```tsx
test("hidden without an update", async () => {
  status.current = null;
  render(<Notice />);
  await waitFor(() => expect(ipc.updateStatus).toHaveBeenCalled());
  expect(screen.queryByRole("button", { name: /Update available/ })).toBeNull();
});

test("installs only on click, never during a run", async () => {
  status.current = { version: "0.2.0", notes: null };
  useBridge.setState({ run: { runId: "r", status: "running", display: "az group list", startedAt: Date.now() } as never });
  render(<Notice />);
  await userEvent.click(await screen.findByRole("button", { name: "Update available: 0.2.0" }));
  expect(screen.getByRole("button", { name: "Install and restart" })).toBeDisabled();
  expect(screen.getByText("Wait for the current run to finish, then install.")).toBeInTheDocument();
  expect(ipc.installUpdate).not.toHaveBeenCalled();
  act(() => useBridge.setState({ run: null }));
  await userEvent.click(screen.getByRole("button", { name: "Install and restart" }));
  expect(ipc.installUpdate).toHaveBeenCalledTimes(1);
});
```

  Append to `App.test.tsx`. Add `getSettings: () => Promise.resolve(base)`, `updateStatus: () => Promise.resolve(null)` and `events.onUpdateAvailable: () => Promise.resolve(() => {})` to its mock.

```tsx
test("Ctrl+, opens Settings", () => {
  renderApp();
  fireEvent.keyDown(window, { key: ",", ctrlKey: true });
  expect(useBridge.getState().settingsOpen).toBe(true);
});
```

  Append to `Palette.test.tsx`:

```tsx
test("typing 'theme' offers Open Settings", async () => {
  renderPalette(); // the file's existing helper
  await userEvent.type(screen.getByRole("textbox", { name: "Search commands" }), "theme");
  expect(screen.getAllByRole("option")[0]).toHaveTextContent("Open Settings");
  await userEvent.keyboard("{Enter}");
  expect(useBridge.getState().settingsOpen).toBe(true);
  expect(useBridge.getState().paletteOpen).toBe(false);
});
```

  `src/lib/noNetwork.test.ts`:

```ts
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) return sources(p);
    return /\.(ts|tsx)$/.test(n) && !/\.test\.tsx?$/.test(n) ? [p] : [];
  });
}

test.each([/\bfetch\(/, /XMLHttpRequest/, /new WebSocket\(/, /EventSource\(/, /sendBeacon/, /@tauri-apps\/plugin-(http|updater)/])(
  "the frontend never calls the network on its own (%s)",
  (pattern) => {
    const hits = sources(resolve(__dirname, "..")).filter((f) => pattern.test(readFileSync(f, "utf8")));
    expect(hits).toEqual([]);
  },
);

test("styles load no remote fonts or images", () => {
  for (const f of ["styles/app.css", "styles/tokens.css", "../index.html"]) {
    expect(readFileSync(resolve(__dirname, "..", f), "utf8")).not.toMatch(/url\(\s*["']?https?:|<link[^>]+https?:/);
  }
});
```

- [ ] **Step 2: Run them to verify they fail.** Run: `pnpm test src/features/settings src/App.test.tsx src/features/palette src/lib/noNetwork.test.ts`. Expected: the new tests FAIL. `noNetwork` passes already, which is fine because it is a guard.

- [ ] **Step 3: Implement.**
  - `SettingsDialog`: a Radix Dialog bound to `settingsOpen`. Its `onOpenChange` sets both `settingsOpen` and `modalOpen`. Theme radios are a `<fieldset>` with native radio inputs. On change, call `setSettings({ theme })`, `queryClient.setQueryData(["settings"], result)` and `applyTheme(result.theme)`. The URL form keeps a local draft and saves on submit with `setSettings({ updateUrl: draft })`. A rejected promise's string goes in an inline `aria-live="polite"` error, `text-danger`. Use the palette's dialog styling (`bg-raised`, `border-line-strong`, `rounded-pop`, `shadow-pop`).
  - `UpdateNotice`: `useQuery(["update"], ipc.updateStatus)`. Renders nothing when null. Otherwise a Radix Popover trigger in `text-accent-fg` with the "Install and restart" button (`bg-accent text-on-accent`). Disabled while `useBridge(s => s.run?.status === "running")`.
  - `App.tsx`:
    - Ctrl+, in the existing capture-phase handler (`e.key === ","`) calls `setSettingsOpen(true)`.
    - `useQuery(["settings"], ipc.getSettings, { staleTime: Infinity })` plus an effect that runs `applyTheme(data.theme)` and returns its cleanup.
    - `events.onUpdateAvailable(info => queryClient.setQueryData(["update"], info))` joins `subs`.
    - Mount `<SettingsDialog />` next to `<Palette />`.
  - `ContextBar`: before "Search commands", add `<UpdateNotice />` and the Settings icon button (`h-7 w-7 rounded-ctl text-faint hover:bg-raised hover:text-muted`).
  - `Palette`: add `Item = … | { kind: "action"; id: "settings" }`. Prepend it in commands mode when the query matches (rule above). Choosing it calls `setSettingsOpen(true)`. Render it with a `GearSix` icon, the text "Open Settings" and `<kbd>Ctrl ,</kbd>`.

- [ ] **Step 4: Run all checks.** Run: `pnpm test`, `pnpm lint`, `pnpm typecheck`. Expected: all pass.

- [ ] **Step 5: Look at it.** Run `pnpm tauri dev`. Press Ctrl+, and pick Light. The whole app, the terminal colours and the window title bar should switch with no restart. Pick System and flip Windows' app mode in Settings → Personalisation → Colours; Bridge should follow. Tab through the dialog: every control should show visible focus. Esc should close it, and Ctrl+Enter should do nothing while it's open.

- [ ] **Step 6: Commit.**

```bash
git add src
git commit -m "feat(settings): Settings dialog (Ctrl+,), update notice, and a test that the UI never calls the network"
```

---

### Task 5: Installers and signing scripts — model tier: sonnet

**Files:**
- Create: `scripts/release-config.ts`, `scripts/release-config.test.ts`, `scripts/build-release.ts`, `scripts/package-msix.ps1`, `packaging/msix/AppxManifest.xml`
- Modify: `src-tauri/tauri.conf.json`, `package.json`, `tsconfig.json`, `vite.config.ts`, `eslint.config.js`

**Interfaces:**
- Produces (`scripts/release-config.ts`):
  ```ts
  export type SignMode = "none" | "signtool" | "trusted-signing";
  export type ReleasePlan = { signMode: SignMode; overlay: Record<string, unknown>; warnings: string[]; updaterArtifacts: boolean };
  /** Throws an Error with a plain-English message when the variables are inconsistent. Never copies a secret into the overlay. */
  export function releasePlan(env: Record<string, string | undefined>): ReleasePlan;
  ```
- Environment variables (document them in README, Task 6):

| Variable | Used when | Meaning |
|---|---|---|
| `BRIDGE_SIGN_MODE` | always | empty, `signtool` or `trusted-signing` |
| `BRIDGE_CERT_THUMBPRINT` | `signtool` | SHA-1 thumbprint (40 hex) of a cert in the store |
| `BRIDGE_TIMESTAMP_URL` | `signtool` | default `http://timestamp.digicert.com` |
| `BRIDGE_TS_ENDPOINT`, `BRIDGE_TS_ACCOUNT`, `BRIDGE_TS_PROFILE` | `trusted-signing` | Artifact Signing endpoint, account, certificate profile |
| `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET`, `AZURE_TENANT_ID` | `trusted-signing` | read by `artifact-signing-cli` itself, never by Bridge scripts |
| `TAURI_SIGNING_PRIVATE_KEY` (+ `_PASSWORD`) | updates | signs update artifacts (read by Tauri) |
| `BRIDGE_UPDATER_PUBKEY` | updates | compiled into the app (Task 2) |
| `BRIDGE_MSIX_PUBLISHER` | MSIX | must equal the signing cert's subject; default `CN=Bridge Dev` |

- [ ] **Step 1: Write the failing tests** in `scripts/release-config.test.ts`:

```ts
import { releasePlan } from "./release-config.ts";

test("no sign mode: unsigned, one warning line, empty overlay", () => {
  const p = releasePlan({});
  expect(p.signMode).toBe("none");
  expect(p.warnings).toEqual(["Unsigned build: set BRIDGE_SIGN_MODE to sign it."]);
  expect(p.overlay).toEqual({});
  expect(p.updaterArtifacts).toBe(false);
});

test("signtool uses the thumbprint and sha256", () => {
  const p = releasePlan({ BRIDGE_SIGN_MODE: "signtool", BRIDGE_CERT_THUMBPRINT: "A1B1A2B2A3B3A4B4A5B5A6B6A7B7A8B8A9B9A0B0" });
  expect(p.overlay).toEqual({ bundle: { windows: { certificateThumbprint: "A1B1A2B2A3B3A4B4A5B5A6B6A7B7A8B8A9B9A0B0", digestAlgorithm: "sha256", timestampUrl: "http://timestamp.digicert.com" } } });
  expect(p.warnings).toEqual([]);
});

test("signtool without a valid thumbprint fails", () => {
  expect(() => releasePlan({ BRIDGE_SIGN_MODE: "signtool" })).toThrow("Set BRIDGE_CERT_THUMBPRINT to the certificate's 40-character thumbprint.");
});

test("trusted-signing uses artifact-signing-cli in object form", () => {
  const p = releasePlan({ BRIDGE_SIGN_MODE: "trusted-signing", BRIDGE_TS_ENDPOINT: "https://wus2.codesigning.azure.net", BRIDGE_TS_ACCOUNT: "contoso", BRIDGE_TS_PROFILE: "bridge" });
  expect(p.overlay).toEqual({ bundle: { windows: { signCommand: { cmd: "artifact-signing-cli", args: ["-e", "https://wus2.codesigning.azure.net", "-a", "contoso", "-c", "bridge", "-d", "Bridge", "%1"] } } } });
});

test("trusted-signing names the missing variable", () => {
  expect(() => releasePlan({ BRIDGE_SIGN_MODE: "trusted-signing", BRIDGE_TS_ENDPOINT: "https://x", BRIDGE_TS_ACCOUNT: "a" })).toThrow("Set BRIDGE_TS_PROFILE for trusted-signing.");
});

test("an unknown mode fails", () => {
  expect(() => releasePlan({ BRIDGE_SIGN_MODE: "yes" })).toThrow("BRIDGE_SIGN_MODE must be signtool or trusted-signing.");
});

test("update artifacts need both keys", () => {
  const both = releasePlan({ TAURI_SIGNING_PRIVATE_KEY: "PRIVATE", BRIDGE_UPDATER_PUBKEY: "PUBLIC" });
  expect(both.updaterArtifacts).toBe(true);
  expect(both.overlay).toEqual({ bundle: { createUpdaterArtifacts: true } });
  expect(() => releasePlan({ TAURI_SIGNING_PRIVATE_KEY: "PRIVATE" })).toThrow(
    "Set BRIDGE_UPDATER_PUBKEY with TAURI_SIGNING_PRIVATE_KEY, or the app can't verify the updates you sign.",
  );
  expect(releasePlan({ BRIDGE_UPDATER_PUBKEY: "PUBLIC" }).warnings).toContain(
    "BRIDGE_UPDATER_PUBKEY is set but TAURI_SIGNING_PRIVATE_KEY isn't, so no update files are made.",
  );
});

test("no secret ever reaches the overlay", () => {
  const env = {
    BRIDGE_SIGN_MODE: "trusted-signing", BRIDGE_TS_ENDPOINT: "https://x", BRIDGE_TS_ACCOUNT: "a", BRIDGE_TS_PROFILE: "p",
    AZURE_CLIENT_SECRET: "S3CRET-1", TAURI_SIGNING_PRIVATE_KEY: "S3CRET-2", TAURI_SIGNING_PRIVATE_KEY_PASSWORD: "S3CRET-3", BRIDGE_UPDATER_PUBKEY: "PUBLIC",
  };
  expect(JSON.stringify(releasePlan(env).overlay)).not.toMatch(/S3CRET/);
});
```

- [ ] **Step 2: Wire the scripts folder in, then run the test to verify it fails.**
  - `tsconfig.json`: add `"scripts"` to `include` and `"allowImportingTsExtensions": true` (allowed because typecheck is `--noEmit`).
  - `vite.config.ts`: `include: ["src/**/*.test.{ts,tsx}", "scripts/**/*.test.ts"]`.
  - `eslint.config.js`: add `{ files: ["scripts/**/*.ts"], languageOptions: { globals: globals.node } }`.
  - Run: `pnpm test scripts`. Expected: FAIL, unresolved `./release-config.ts`.

- [ ] **Step 3: Implement.**
  - `release-config.ts`: pure, with no imports. Trim values, and treat an empty string as unset. The thumbprint must match `/^[0-9a-fA-F]{40}$/`. Merge the signing and updater overlays deeply (`bundle.windows` and `bundle.createUpdaterArtifacts` can coexist).
  - `build-release.ts`, using only Node built-ins:
    1. Call `releasePlan(process.env)` and print each warning with `console.warn`. On error, print the message and exit 1.
    2. Write the overlay to `mkdtempSync(join(tmpdir(), "bridge-release-"))/overlay.json`.
    3. Run `spawnSync("pnpm", ["tauri", "build", "--config", overlayPath], { stdio: "inherit", shell: process.platform === "win32" })`. All args are fixed or a temp path we created.
    4. On Windows, run `powershell -NoProfile -ExecutionPolicy Bypass -File scripts/package-msix.ps1 -SignMode <mode>`.
    5. Exit with the first non-zero status.
  - `package.json`: `"release": "node scripts/build-release.ts"`.
  - `tauri.conf.json` `bundle`, keeping `resources` and `icon` as they are:

```json
"targets": ["msi"],
"publisher": "Bridge",
"copyright": "Copyright © 2026 Bridge contributors",
"shortDescription": "Find, understand and run az and pac commands.",
"windows": {
  "webviewInstallMode": { "type": "offlineInstaller" },
  "wix": { "upgradeCode": "6f1d2c4e-8a3b-4f57-9c2e-1b7d5e9a0c43" }
}
```

  - `packaging/msix/AppxManifest.xml`: Identity `Name="Bridge.Desktop" Publisher="{{PUBLISHER}}" Version="{{VERSION}}" ProcessorArchitecture="x64"`. Properties: DisplayName "Bridge", PublisherDisplayName "Bridge", Logo `Assets\StoreLogo.png`. `TargetDeviceFamily Name="Windows.Desktop" MinVersion="10.0.17763.0" MaxVersionTested="10.0.26100.0"`. One `Application Id="Bridge" Executable="bridge.exe" EntryPoint="Windows.FullTrustApplication"` with `uap:VisualElements` (`Assets\Square150x150Logo.png`, `Assets\Square44x44Logo.png`, BackgroundColor `transparent`). Capability `<rescap:Capability Name="runFullTrust" />`.
  - `package-msix.ps1`, for Windows PowerShell 5.1, with `$ErrorActionPreference = 'Stop'`. Params: `-SignMode` (default `none`), `-Configuration` (default `release`).
    1. Read `version` from `src-tauri/tauri.conf.json` and append `.0` (MSIX needs four parts).
    2. Find the newest `MakeAppx.exe` and `signtool.exe` under `${env:ProgramFiles(x86)}\Windows Kits\10\bin\*\x64`. If missing, fail with "Install the Windows 10/11 SDK to build the MSIX."
    3. Build `src-tauri/target/release/msix-layout` fresh:
       - `bridge.exe` from `target/release`;
       - the four resource folders copied from source, mirroring `tauri.conf.json` `bundle.resources`: `src-tauri/resources/catalog` → `catalog`, `src-tauri/scripts` → `scripts`, `catalog/overlays` → `overlays`, `resolvers` → `resolvers`;
       - `Assets/` from `src-tauri/icons` (`StoreLogo.png`, `Square44x44Logo.png`, `Square150x150Logo.png`);
       - the manifest with `{{VERSION}}` and `{{PUBLISHER}}` (`$env:BRIDGE_MSIX_PUBLISHER`, default `CN=Bridge Dev`) replaced and XML-escaped.
    4. Run `MakeAppx pack /o /d <layout> /p src-tauri/target/release/bundle/msix/Bridge_<version>_x64.msix`.
    5. Sign by mode:
       - `signtool`: `signtool sign /fd sha256 /sha1 $env:BRIDGE_CERT_THUMBPRINT /tr <ts> /td sha256 <msix>`.
       - `trusted-signing`: `artifact-signing-cli -e … -a … -c … -d Bridge <msix>`.
       - `none`: print nothing (the one warning came from `build-release.ts`).
    6. Never echo environment values.

- [ ] **Step 4: Run the checks.** Run: `pnpm test scripts`, `pnpm lint`, `pnpm typecheck`. Expected: all pass.

- [ ] **Step 5: Build it.** Run (PowerShell, no signing variables set): `$env:Path = "$env:USERPROFILE\.cargo\bin;$env:Path"; pnpm release`. Expected:
  - exactly one `Unsigned build: set BRIDGE_SIGN_MODE to sign it.` line;
  - `src-tauri/target/release/bundle/msi/Bridge_0.1.0_x64_en-US.msi`;
  - `src-tauri/target/release/bundle/msix/Bridge_0.1.0.0_x64.msix`.

  Then:
  1. Install the MSI with `msiexec /i <msi> /qb`. It should land in `C:\Program Files\Bridge` and appear under Apps for all users.
  2. Launch it from Start. It should find az and open the palette.
  3. Uninstall it from Apps.
  4. With Developer Mode on, run `Add-AppxPackage -Register src-tauri\target\release\msix-layout\AppxManifest.xml`, launch it, then remove it with `Get-AppxPackage Bridge.Desktop | Remove-AppxPackage`.

  If Developer Mode is off, skip step 4 and say so in the report.

- [ ] **Step 6: Commit.**

```bash
git add scripts packaging src-tauri/tauri.conf.json package.json tsconfig.json vite.config.ts eslint.config.js
git commit -m "build: per-machine MSI, MSIX packaging, and signing driven by BRIDGE_SIGN_MODE"
```

---

### Task 6: CI, e2e and README — model tier: sonnet

**Files:**
- Create: `.github/workflows/build.yml`, `e2e/settings.spec.ts`
- Modify: `README.md`

**Interfaces:**
- Consumes: everything above. `pnpm release` from Task 5. Settings copy from Task 4.

- [ ] **Step 1: Write the e2e** in `e2e/settings.spec.ts`:

```ts
import { expect, test } from "@playwright/test";
import { launchApp } from "./app";

const app = launchApp();

test("switching to the light theme needs no restart", async () => {
  const page = app();
  await page.keyboard.press("Control+,");
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel("Check for updates from")).toHaveValue("");
  await dialog.getByRole("radio", { name: "Light" }).check();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await expect(page.locator("body")).toHaveCSS("background-color", "rgb(247, 247, 248)");
  await page.keyboard.press("Escape");
  await page.screenshot({ path: "test-results/screens/20-light.png", animations: "disabled" });
  await page.keyboard.press("Control+,");
  await page.getByRole("dialog", { name: "Settings" }).getByRole("radio", { name: "Dark" }).check();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
});
```

  `launchApp` starts on the empty state with nothing open. The e2e `BRIDGE_HOME` is a fresh temp folder, so the theme starts as System and the URL starts empty.

- [ ] **Step 2: Run the e2e suite.** Run (PowerShell): `$env:Path = "$env:USERPROFILE\.cargo\bin;$env:Path"; pnpm e2e`. Expected: smoke, screens, guardrails, dropdowns, table and settings all pass. Open `test-results/screens/20-light.png` and check the light theme by eye.

- [ ] **Step 3: The workflow.** Create `.github/workflows/build.yml`:

```yaml
name: build
on:
  push:
    branches: [main]
  pull_request:
  workflow_dispatch:

permissions:
  contents: read

jobs:
  windows:
    runs-on: windows-latest
    env:
      BRIDGE_SIGN_MODE: ${{ secrets.BRIDGE_SIGN_MODE }}
      BRIDGE_CERT_THUMBPRINT: ${{ secrets.BRIDGE_CERT_THUMBPRINT }}
      BRIDGE_TS_ENDPOINT: ${{ secrets.BRIDGE_TS_ENDPOINT }}
      BRIDGE_TS_ACCOUNT: ${{ secrets.BRIDGE_TS_ACCOUNT }}
      BRIDGE_TS_PROFILE: ${{ secrets.BRIDGE_TS_PROFILE }}
      BRIDGE_MSIX_PUBLISHER: ${{ secrets.BRIDGE_MSIX_PUBLISHER }}
      AZURE_CLIENT_ID: ${{ secrets.AZURE_CLIENT_ID }}
      AZURE_CLIENT_SECRET: ${{ secrets.AZURE_CLIENT_SECRET }}
      AZURE_TENANT_ID: ${{ secrets.AZURE_TENANT_ID }}
      TAURI_SIGNING_PRIVATE_KEY: ${{ secrets.TAURI_SIGNING_PRIVATE_KEY }}
      TAURI_SIGNING_PRIVATE_KEY_PASSWORD: ${{ secrets.TAURI_SIGNING_PRIVATE_KEY_PASSWORD }}
      BRIDGE_UPDATER_PUBKEY: ${{ vars.BRIDGE_UPDATER_PUBKEY }}
    steps:
      - uses: actions/checkout@v5
      - uses: pnpm/action-setup@v4
        with: { version: 10.28.0 }
      - uses: actions/setup-node@v5
        with: { node-version: 24, cache: pnpm }
      - uses: dtolnay/rust-toolchain@stable
        with: { components: clippy }
      - uses: Swatinem/rust-cache@v2
        with: { workspaces: src-tauri }
      - run: pnpm install --frozen-lockfile
      - run: pnpm lint
      - run: pnpm typecheck
      - run: pnpm test
      - run: cargo test --manifest-path src-tauri/Cargo.toml
      - run: cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
      - run: pnpm exec playwright install chromium
      - run: pnpm e2e
      - name: Import the signing certificate
        if: env.BRIDGE_SIGN_MODE == 'signtool'
        shell: pwsh
        env:
          CERT_PFX_BASE64: ${{ secrets.BRIDGE_CERT_PFX_BASE64 }}
          CERT_PFX_PASSWORD: ${{ secrets.BRIDGE_CERT_PFX_PASSWORD }}
        run: |
          $pfx = Join-Path $env:RUNNER_TEMP cert.pfx
          [IO.File]::WriteAllBytes($pfx, [Convert]::FromBase64String($env:CERT_PFX_BASE64))
          Import-PfxCertificate -FilePath $pfx -CertStoreLocation Cert:\CurrentUser\My -Password (ConvertTo-SecureString $env:CERT_PFX_PASSWORD -AsPlainText -Force) | Out-Null
          Remove-Item $pfx
      - name: Install artifact-signing-cli
        if: env.BRIDGE_SIGN_MODE == 'trusted-signing'
        run: cargo install artifact-signing-cli --version 0.12.0 --locked
      - run: pnpm release
      - uses: actions/upload-artifact@v4
        with:
          name: bridge-windows
          path: |
            src-tauri/target/release/bundle/msi/*.msi
            src-tauri/target/release/bundle/msi/*.sig
            src-tauri/target/release/bundle/msix/*.msix
          if-no-files-found: error
```

  The updater public key is not secret, so it's a repository variable (`vars.`). Secrets are only ever passed through `env:`, never echoed. Check the YAML parses: `node -e "require('node:fs').readFileSync('.github/workflows/build.yml','utf8')"` is not enough. Run `pnpm dlx @action-validator/cli@0.6.0 .github/workflows/build.yml` if network is allowed. Otherwise read it through once more by eye, and say which you did.

- [ ] **Step 4: README.** Add two sections after "Results table":
  - **"Settings and themes":** Ctrl+, or "Open Settings" in the palette. Theme: System, Light or Dark, stored in `~/.bridge/settings.json`. The terminal follows the theme.
  - **"Installing and updating":**
    - `pnpm release` builds `bundle/msi` (per-machine, includes WebView2 offline) and `bundle/msix`.
    - The variables table from Task 5.
    - Unsigned builds print one warning.
    - Updates are off unless "Check for updates from" is set, or the policy value `HKLM\Software\Policies\Bridge\UpdateUrl` (REG_SZ) is set. Policy wins and locks the field, and an empty policy value turns updates off.
    - Generate keys with `pnpm tauri signer generate -w ~/.tauri/bridge.key`. Keep the private key out of the repo. Set `BRIDGE_UPDATER_PUBKEY` to the `.pub` content at build time.
    - The update server serves Tauri's static JSON (`version`, `platforms.windows-x86_64.url` and `.signature`) over https.
    - MSIX installs update through App Installer or Intune, not in-app.
    - Updating a per-machine MSI needs admin rights, so it shows a UAC prompt. Intune-managed fleets should leave the update URL empty and push updates through Intune.

- [ ] **Step 5: Run the whole suite.** Run: `pnpm lint && pnpm typecheck && pnpm test`, `cargo test --manifest-path src-tauri/Cargo.toml`, clippy, `pnpm e2e`. Expected: all green.

- [ ] **Step 6: Commit.**

```bash
git add .github e2e/settings.spec.ts README.md
git commit -m "ci: Windows build with checks, e2e and installers; document settings, signing and updates"
```

---

## Spec coverage check

| Spec requirement (Part D, principles, testing, acceptance) | Task |
|---|---|
| Windows MSI from Tauri's WiX bundler, per-machine, suitable for Intune | 5 (`targets: ["msi"]`, WiX perMachine template, pinned `upgradeCode`, offline WebView2) |
| MSIX via `scripts/package-msix.ps1` and MakeAppx, from the release build | 5 |
| `BRIDGE_SIGN_MODE` = `signtool` (thumbprint) or `trusted-signing` (endpoint, account, profile) signs exe, MSI and MSIX | 5 (overlay → Tauri signs exe + MSI; the script signs MSIX) |
| Without them: unsigned, one warning line | 5 (`releasePlan({})` test) |
| Certificates and secrets never committed; CI reads secret stores | Global Constraints; 5 (no-secret test); 6 (secrets via `env:`) |
| `tauri-plugin-updater`, signature-verified against an embedded public key | 2 (`.pubkey(UPDATER_PUBKEY)`), ruling 2 |
| Off by default; on only with a Settings URL or the HKLM policy, which overrides and locks | 1 (`update_config`, `Policy`), 4 (locked field) |
| Startup check and every 24 h when enabled | 2 (`spawn_loop`, `CHECK_EVERY` test) |
| "Update available: <version>" in the status area | 4 (`UpdateNotice` in the context bar, ruling 7) |
| Installs only on "Install and restart", never during a run | 2 (`install_guard`, `run_refused_while_installing`), 4 (disabled button test) |
| Full light token set under `[data-theme="light"]` | 3 |
| Theme setting System / Light / Dark, default System, persisted | 1 (`Theme::System` default, `settings.json`), 4 |
| AA contrast tests for every pair in both themes | 3 (`describe.each` over both themes + completeness) |
| xterm theme rebuilt from tokens on theme change | 3 (`xtermTheme`, `onThemeChange` in `TerminalPane`) |
| Settings dialog via palette "Settings" or Ctrl+, holding theme, update URL (disabled under policy), default shell (Part E) | 4; `defaultShell` stored (ruling 12) |
| Stored in `~/.bridge/settings.json` | 1 |
| `.github/workflows/build.yml`: lint, typecheck, test, cargo test, clippy, bundle; uploads artifacts; signs when secrets exist | 6 |
| Testing: settings load and policy override | 1 |
| Testing: Settings dialog, theme switching, AA in both themes | 3, 4 |
| E2E: switching the theme to light | 6 |
| Acceptance 4: signed build with cert variables; no network calls without an update URL | 5, 6; 2 (`no_url_means_no_network`), 4 (`noNetwork.test.ts`) |
| Acceptance 5: both themes pass AA, switching needs no restart | 3, 4, 6 |
| Acceptance 8: all suites pass, e2e on Windows | 6 (CI runs e2e) |
| Commits carry no AI attribution | Global Constraints; every commit step |
