//! Opt-in updates. Off unless an update address is set (Settings or the HKLM policy). Every network call
//! goes through `check_if_enabled`, so with no address Bridge makes none of its own.

use std::future::Future;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{LazyLock, Mutex, MutexGuard};
use std::time::Duration;

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, Url};
use tauri_plugin_updater::{Update, UpdaterExt};

use crate::error::{poisoned, AppError, AppResult};
use crate::policy::{self, UpdatePolicy as Policy};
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
    /// The update found by the last check, with the address it came from. A check that finds
    /// nothing (updates off, up to date, or failed) clears it.
    pending: Mutex<Option<(Url, Update)>>,
    installing: AtomicBool,
    /// Bumped on every `clear_pending` and `check_now` start so stale in-flight checks are ignored.
    generation: AtomicU64,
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
        Self {
            pending: Mutex::new(None),
            installing: AtomicBool::new(false),
            generation: AtomicU64::new(0),
            gate: Mutex::new(()),
        }
    }

    pub fn info(&self) -> AppResult<Option<UpdateInfo>> {
        Ok(self.pending.lock().map_err(poisoned)?.as_ref().map(|(_, update)| info_of(update)))
    }

    /// Forgets the found update. Called when the update address changes, so an update from the old
    /// address can never be installed. True when an update was being offered, so the caller tells the UI.
    pub fn clear_pending(&self) -> AppResult<bool> {
        self.generation.fetch_add(1, Ordering::SeqCst);
        Ok(forget_pending(&mut *self.pending.lock().map_err(poisoned)?))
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

static URL_RE: LazyLock<Option<regex::Regex>> = LazyLock::new(|| regex::Regex::new(r"[A-Za-z][A-Za-z0-9+.\-]*://[^\s)]+").ok());

/// Error text can carry the endpoint or download address (reqwest adds it). Bridge never logs it.
fn redact_urls(text: &str) -> String {
    match URL_RE.as_ref() {
        Some(re) => re.replace_all(text, "the update address").into_owned(),
        None => "details withheld".into(),
    }
}

/// The pending slot after a check holds what that check found, or nothing. A check that finds nothing
/// (updates off, up to date, or failed) never leaves an older update behind. True when an offered
/// update was dropped, so the UI must stop offering it.
fn settle_pending<U>(slot: &mut Option<U>, found: Option<U>) -> bool {
    let cleared = slot.is_some() && found.is_none();
    *slot = found;
    cleared
}

/// Empties the slot. True when it held an update.
fn forget_pending<U>(slot: &mut Option<U>) -> bool {
    slot.take().is_some()
}

/// Tells the UI the update it shows is gone (no payload). Sent whenever an offered update is dropped.
pub fn emit_cleared(app: &AppHandle) {
    let _ = app.emit("update://cleared", ());
}

/// Checks the effective address once and emits `update://available` when there's a newer version, or
/// `update://cleared` when an update found earlier no longer applies.
/// Silent on failure: one log line, without the address or the response body.
pub async fn check_now(app: &AppHandle) -> Option<UpdateInfo> {
    let settings = app.state::<crate::ipc::SettingsState>();
    let updates = app.state::<UpdateState>();
    if updates.installing() {
        return None;
    }
    let gen = updates.generation.fetch_add(1, Ordering::SeqCst) + 1;
    let mut fetched: Option<(Url, Update)> = None;
    let slot = &mut fetched;
    let found = check_with(&settings.store, policy::read_policy, can_update_here(), move |url| async move {
        let checked =
            async { app.updater_builder().endpoints(vec![url.clone()])?.timeout(Duration::from_secs(30)).build()?.check().await };
        match checked.await {
            Ok(Some(update)) => {
                let info = info_of(&update);
                *slot = Some((url, update));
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
    let cleared = match updates.pending.lock() {
        Ok(mut pending) => {
            if updates.generation.load(Ordering::SeqCst) != gen {
                return None;
            }
            settle_pending(&mut pending, fetched)
        }
        Err(_) => {
            eprintln!("Update check failed: the update state is unavailable.");
            return None;
        }
    };
    if let Some(info) = &found {
        let _ = app.emit("update://available", info.clone());
    } else if cleared {
        emit_cleared(app);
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

/// Updates must still be on, possible here, and pointed at the address the pending update came from.
/// Reads the settings and the policy now, never a value cached at check time.
fn install_allowed<P: FnOnce() -> Policy>(store: &SettingsStore, read_policy: P, can_update: bool, pending_from: Option<&Url>) -> AppResult<()> {
    if !can_update {
        return Err(AppError::Process("This build can't install updates.".into()));
    }
    let cfg = update_config(&store.get()?, &read_policy());
    let Some(url) = cfg.url else {
        return Err(AppError::Process("Updates are turned off.".into()));
    };
    if pending_from.is_some_and(|from| *from != url) {
        return Err(AppError::Process("The update address changed. Check for updates again in Settings.".into()));
    }
    Ok(())
}

/// Downloads, verifies and installs the pending update, then restarts. Only the "Install and restart"
/// button calls this. `runner_busy` is asked after `installing` is set.
pub async fn install(app: &AppHandle, runner_busy: impl FnOnce() -> bool) -> AppResult<()> {
    let settings = app.state::<crate::ipc::SettingsState>();
    let updates = app.state::<UpdateState>();
    let pending = updates.pending.lock().map_err(poisoned)?.clone();
    // Before anything else, and without touching the network.
    if let Err(err) = install_allowed(&settings.store, policy::read_policy, can_update_here(), pending.as_ref().map(|(from, _)| from)) {
        // The found update no longer applies, so stop offering it.
        if updates.clear_pending()? {
            emit_cleared(app);
        }
        return Err(err);
    }
    {
        let _gate = updates.gate()?;
        begin_install(&updates.installing, runner_busy, pending.is_some())?;
    }
    let Some((_, update)) = pending else {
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
        store
            .update(
                crate::settings::SettingsPatch { theme: None, update_url: Some("https://mine.example/u.json".into()), default_shell: None, ai: None },
                &crate::policy::AdminPolicy::unset(),
                &[],
            )
            .unwrap();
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
    fn a_check_that_finds_nothing_clears_the_old_update() {
        let mut slot = Some("0.2.0");
        assert!(!settle_pending(&mut slot, Some("0.3.0")), "a newer find is announced as available, not cleared");
        assert_eq!(slot, Some("0.3.0"));
        assert!(settle_pending(&mut slot, None), "the UI must be told the offered update is gone");
        assert_eq!(slot, None);
        assert!(!settle_pending(&mut slot, None), "nothing was offered, so nothing to tell");
    }

    #[test]
    fn forgetting_the_update_says_whether_one_was_offered() {
        let mut slot = Some("0.2.0");
        assert!(forget_pending(&mut slot));
        assert_eq!(slot, None);
        assert!(!forget_pending(&mut slot));
    }

    #[test]
    fn install_rereads_settings_and_policy() {
        let dir = tempfile::tempdir().unwrap();
        let store = crate::settings::SettingsStore::open(dir.path().join("settings.json"));
        let mine: tauri::Url = "https://mine.example/u.json".parse().unwrap();
        let corp: tauri::Url = "https://corp.example/u.json".parse().unwrap();
        let err = |r: AppResult<()>| r.unwrap_err().to_string();
        // No address in Settings and no policy: updates are off.
        assert_eq!(err(install_allowed(&store, || Policy::Unset, true, Some(&mine))), "Updates are turned off.");
        store
            .update(
                crate::settings::SettingsPatch { theme: None, update_url: Some(mine.to_string()), default_shell: None, ai: None },
                &crate::policy::AdminPolicy::unset(),
                &[],
            )
            .unwrap();
        assert!(install_allowed(&store, || Policy::Unset, true, Some(&mine)).is_ok());
        // The administrator turned updates off after the check.
        assert_eq!(err(install_allowed(&store, || Policy::UpdatesOff, true, Some(&mine))), "Updates are turned off.");
        // The policy now points somewhere else, so the update from the old address is refused.
        assert_eq!(
            err(install_allowed(&store, || Policy::UpdateUrl(corp.clone()), true, Some(&mine))),
            "The update address changed. Check for updates again in Settings."
        );
        assert!(install_allowed(&store, || Policy::UpdateUrl(corp.clone()), true, Some(&corp)).is_ok());
        // No key, an MSIX install, or fake mode.
        assert_eq!(err(install_allowed(&store, || Policy::Unset, false, Some(&mine))), "This build can't install updates.");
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
