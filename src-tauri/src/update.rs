//! Opt-in updates. Off unless an update address is set (Settings or the HKLM policy). Every network call
//! goes through `check_if_enabled`, so with no address Bridge makes none of its own.

use std::future::Future;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, MutexGuard};
use std::time::Duration;

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, Url};
use tauri_plugin_updater::{Update, UpdaterExt};

use crate::error::{poisoned, AppError, AppResult};
use crate::policy::{self, Policy};
use crate::settings::{update_config, SettingsStore, UpdateConfig};

/// The updater's minisign public key, compiled in from `BRIDGE_UPDATER_PUBKEY`. Empty means this build can't update.
pub const UPDATER_PUBKEY: &str = match option_env!("BRIDGE_UPDATER_PUBKEY") {
    Some(k) => k,
    None => "",
};

/// False without a compiled-in key, in fake mode, or when running from an MSIX (a `WindowsApps` path component).
pub fn can_update(pubkey: &str, exe: &std::path::Path, fake: bool) -> bool {
    if pubkey.is_empty() || fake {
        return false;
    }
    !exe.to_string_lossy().split(['\\', '/']).any(|part| part.eq_ignore_ascii_case("WindowsApps"))
}

/// `can_update` for this process. False when the exe path can't be read.
pub fn can_update_here() -> bool {
    std::env::current_exe().is_ok_and(|exe| can_update(UPDATER_PUBKEY, &exe, crate::fake_mode()))
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    pub version: String,
    pub notes: Option<String>,
}

pub const CHECK_EVERY: Duration = Duration::from_secs(24 * 60 * 60);

/// The only gate in front of the network. `check` is called at most once, and only when
/// `can_update` is true and `cfg.url` is Some.
pub async fn check_if_enabled<F, Fut>(cfg: &UpdateConfig, can_update: bool, check: F) -> Option<UpdateInfo>
where
    F: FnOnce(Url) -> Fut,
    Fut: Future<Output = Option<UpdateInfo>>,
{
    match (&cfg.url, can_update) {
        (Some(url), true) => check(url.clone()).await,
        _ => None,
    }
}

/// Reads the settings and the policy at check time, so a Settings or Group Policy change applies at the next check.
async fn check_with<P, F, Fut>(store: &SettingsStore, read_policy: P, can_update: bool, check: F) -> Option<UpdateInfo>
where
    P: FnOnce() -> Policy,
    F: FnOnce(Url) -> Fut,
    Fut: Future<Output = Option<UpdateInfo>>,
{
    let settings = match store.get() {
        Ok(s) => s,
        Err(err) => {
            eprintln!("Update check skipped: {err}");
            return None;
        }
    };
    check_if_enabled(&update_config(&settings, &read_policy()), can_update, check).await
}

pub struct UpdateState {
    pending: Mutex<Option<Update>>,
    installing: AtomicBool,
    /// Held while a run starts and while an install claims the runner, so neither slips past the other.
    gate: Mutex<()>,
}

impl Default for UpdateState {
    fn default() -> Self {
        Self::new()
    }
}

impl UpdateState {
    pub fn new() -> Self {
        Self { pending: Mutex::new(None), installing: AtomicBool::new(false), gate: Mutex::new(()) }
    }

    pub fn info(&self) -> AppResult<Option<UpdateInfo>> {
        Ok(self.pending.lock().map_err(poisoned)?.as_ref().map(info_of))
    }

    pub fn installing(&self) -> bool {
        self.installing.load(Ordering::SeqCst)
    }

    /// `run_command` holds this from its installing check until the runner has registered the run.
    pub fn gate(&self) -> AppResult<MutexGuard<'_, ()>> {
        self.gate.lock().map_err(poisoned)
    }

    #[cfg(test)]
    pub fn set_installing_for_test(&self, on: bool) {
        self.installing.store(on, Ordering::SeqCst);
    }
}

fn info_of(update: &Update) -> UpdateInfo {
    UpdateInfo { version: update.version.clone(), notes: update.body.clone() }
}

/// Error text can carry the endpoint or download address (reqwest adds it). Bridge never logs it.
fn redact_urls(text: &str) -> String {
    match regex::Regex::new(r"[A-Za-z][A-Za-z0-9+.\-]*://[^\s)]+") {
        Ok(re) => re.replace_all(text, "the update address").into_owned(),
        Err(_) => "details withheld".into(),
    }
}

/// Checks the effective address once and emits `update://available` when there's a newer version.
/// Silent on failure: one log line, without the address or the response body.
pub async fn check_now(app: &AppHandle) -> Option<UpdateInfo> {
    let settings = app.state::<crate::ipc::SettingsState>();
    let updates = app.state::<UpdateState>();
    if updates.installing() {
        return None;
    }
    let found = check_with(&settings.store, policy::read_policy, can_update_here(), |url| async move {
        let checked = async { app.updater_builder().endpoints(vec![url])?.timeout(Duration::from_secs(30)).build()?.check().await };
        match checked.await {
            Ok(Some(update)) => {
                let info = info_of(&update);
                match updates.pending.lock() {
                    Ok(mut pending) => *pending = Some(update),
                    Err(_) => return None,
                }
                Some(info)
            }
            Ok(None) => None,
            Err(err) => {
                eprintln!("Update check failed: {}", redact_urls(&err.to_string()));
                None
            }
        }
    })
    .await;
    if let Some(info) = &found {
        let _ = app.emit("update://available", info.clone());
    }
    found
}

/// Checks now, then every `CHECK_EVERY`.
pub fn spawn_loop(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        loop {
            check_now(&app).await;
            tokio::time::sleep(CHECK_EVERY).await;
        }
    });
}

fn install_guard(runner_busy: bool, has_update: bool) -> AppResult<()> {
    if runner_busy {
        return Err(AppError::Process("Wait for the current run to finish, then install.".into()));
    }
    if !has_update {
        return Err(AppError::Process("There's no update to install.".into()));
    }
    Ok(())
}

/// Claims `installing` first, then asks whether a run is active, so a run can't start in between.
/// A refused install clears the flag again.
fn begin_install(installing: &AtomicBool, runner_busy: impl FnOnce() -> bool, has_update: bool) -> AppResult<()> {
    if installing.compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst).is_err() {
        return Err(AppError::Process("Bridge is already installing an update.".into()));
    }
    if let Err(err) = install_guard(runner_busy(), has_update) {
        installing.store(false, Ordering::SeqCst);
        return Err(err);
    }
    Ok(())
}

/// Downloads, verifies and installs the pending update, then restarts. Only the "Install and restart"
/// button calls this. `runner_busy` is asked after `installing` is set.
pub async fn install(app: &AppHandle, runner_busy: impl FnOnce() -> bool) -> AppResult<()> {
    let updates = app.state::<UpdateState>();
    let pending = updates.pending.lock().map_err(poisoned)?.clone();
    {
        let _gate = updates.gate()?;
        begin_install(&updates.installing, runner_busy, pending.is_some())?;
    }
    let Some(update) = pending else {
        // Unreachable: begin_install refuses when there's no update. Kept so the flag can never stick.
        updates.installing.store(false, Ordering::SeqCst);
        return Err(AppError::Process("There's no update to install.".into()));
    };
    if let Err(err) = update.download_and_install(|_, _| {}, || {}).await {
        updates.installing.store(false, Ordering::SeqCst);
        return Err(AppError::Process(format!("The update couldn't be installed: {}", redact_urls(&err.to_string()))));
    }
    // On Windows the MSI installer closes Bridge itself. Elsewhere, restart into the new version.
    app.restart()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::Ordering;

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
        let seen_ref = &seen;
        let out = check_if_enabled(&cfg(Some("https://u.example/u.json")), true, move |u| async move {
            seen_ref.lock().unwrap().push(u.to_string());
            Some(UpdateInfo { version: "0.2.0".into(), notes: None })
        })
        .await;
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

    #[tokio::test]
    async fn policy_is_read_at_each_check() {
        let dir = tempfile::tempdir().unwrap();
        let store = crate::settings::SettingsStore::open(dir.path().join("settings.json"));
        let seen = std::sync::Mutex::new(Vec::new());
        let seen_ref = &seen;
        let probe = move |u: tauri::Url| async move {
            seen_ref.lock().unwrap().push(u.to_string());
            None
        };
        // First check: policy sets an address. Second check: the administrator turned updates off.
        check_with(&store, || Policy::UpdateUrl("https://corp.example/u.json".parse().unwrap()), true, probe).await;
        check_with(&store, || Policy::UpdatesOff, true, probe).await;
        // Third check: the policy value is gone, so the user's own address applies.
        store.update(crate::settings::SettingsPatch { theme: None, update_url: Some("https://mine.example/u.json".into()) }, &Policy::Unset).unwrap();
        check_with(&store, || Policy::Unset, true, probe).await;
        assert_eq!(*seen.lock().unwrap(), vec!["https://corp.example/u.json".to_string(), "https://mine.example/u.json".to_string()]);
    }

    #[test]
    fn install_sets_installing_before_checking_the_runner() {
        let installing = AtomicBool::new(false);
        // The runner is consulted only after the flag is set, so a run can't slip in between.
        let err = begin_install(
            &installing,
            || {
                assert!(installing.load(Ordering::SeqCst));
                true
            },
            true,
        )
        .unwrap_err();
        assert_eq!(err.to_string(), "Wait for the current run to finish, then install.");
        assert!(!installing.load(Ordering::SeqCst), "a refused install clears the flag");
        begin_install(&installing, || false, true).unwrap();
        assert!(installing.load(Ordering::SeqCst));
        assert_eq!(begin_install(&installing, || false, true).unwrap_err().to_string(), "Bridge is already installing an update.");
    }

    #[test]
    fn failures_never_log_the_address() {
        let msg = redact_urls("error sending request for url (https://corp.example/u.json?k=1): timed out");
        assert_eq!(msg, "error sending request for url (the update address): timed out");
    }
    #[test]
    fn can_update_needs_a_key_and_a_normal_install() {
        let exe = std::path::Path::new(r"C:\Program Files\Bridge\bridge.exe");
        assert!(!can_update("", exe, false));
        assert!(can_update("KEY", exe, false));
        assert!(!can_update("KEY", exe, true));
        assert!(!can_update("KEY", std::path::Path::new(r"C:\Program Files\WindowsApps\Bridge_0.1.0.0_x64__abc\bridge.exe"), false));
    }
}
