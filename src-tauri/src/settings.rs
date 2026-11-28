//! `~/.bridge/settings.json`: theme, update address and default shell.

use std::path::PathBuf;
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tauri::Url;

use crate::error::{poisoned, AppError, AppResult};
use crate::policy::UpdatePolicy;

#[derive(Serialize, Deserialize, Clone, Copy, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Theme {
    #[default]
    System,
    Light,
    Dark,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RunbookLibraryConfig {
    pub id: String,
    pub name: String,
    pub path: String,
    #[serde(default = "default_true")]
    pub read_only: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    pub theme: Theme,
    pub update_url: Option<String>,
    pub default_shell: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub runbook_libraries: Vec<RunbookLibraryConfig>,
}

/// `update_url: Some("")` clears the address; `default_shell: Some("")` resets to the platform default.
#[derive(Deserialize, Default, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SettingsPatch {
    pub theme: Option<Theme>,
    pub update_url: Option<String>,
    pub default_shell: Option<String>,
}

pub struct SettingsStore {
    path: PathBuf,
    current: Mutex<Settings>,
}

impl SettingsStore {
    /// Never fails. A missing file means defaults. An unreadable one means defaults too, left on disk until a change overwrites it.
    pub fn open(path: PathBuf) -> Self {
        let current = match std::fs::read(&path) {
            Ok(bytes) => serde_json::from_slice(&bytes).unwrap_or_else(|err| {
                // Only the parse error is logged, never the file contents.
                eprintln!("Settings could not be read, so Bridge uses defaults: {err}");
                Settings::default()
            }),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Settings::default(),
            Err(err) => {
                eprintln!("Settings could not be read, so Bridge uses defaults: {err}");
                Settings::default()
            }
        };
        Self { path, current: Mutex::new(current) }
    }

    pub fn get(&self) -> AppResult<Settings> {
        Ok(self.current.lock().map_err(poisoned)?.clone())
    }

    pub fn update(&self, patch: SettingsPatch, policy: &UpdatePolicy, allowed_shells: &[&str]) -> AppResult<Settings> {
        let mut guard = self.current.lock().map_err(poisoned)?;
        let mut next = guard.clone();
        if let Some(theme) = patch.theme {
            next.theme = theme;
        }
        if let Some(raw) = patch.update_url {
            if *policy != UpdatePolicy::Unset {
                return Err(AppError::Invalid("Your organization sets the update address.".into()));
            }
            next.update_url = validate_update_url(&raw)?.map(String::from);
        }
        if let Some(raw) = patch.default_shell {
            next.default_shell = validate_default_shell(&raw, allowed_shells)?;
        }
        self.save(&next)?;
        *guard = next.clone();
        Ok(next)
    }

    pub fn add_library(&self, name: &str, path: &str, read_only: bool) -> AppResult<RunbookLibraryConfig> {
        let name = name.trim();
        let path = path.trim();
        if name.is_empty() || name.chars().count() > 80 {
            return Err(AppError::Invalid("Give the library a name (1–80 characters).".into()));
        }
        if path.is_empty() {
            return Err(AppError::Invalid("Choose a folder for the library.".into()));
        }
        if !std::path::Path::new(path).is_dir() {
            return Err(AppError::Invalid("That folder doesn't exist.".into()));
        }
        let mut guard = self.current.lock().map_err(poisoned)?;
        let mut next = guard.clone();
        if next.runbook_libraries.iter().any(|l| l.path.eq_ignore_ascii_case(path)) {
            return Err(AppError::Invalid("That folder is already mounted as a library.".into()));
        }
        let lib = RunbookLibraryConfig {
            id: format!("user:{}", uuid::Uuid::new_v4()),
            name: name.to_string(),
            path: path.to_string(),
            read_only,
        };
        next.runbook_libraries.push(lib.clone());
        self.save(&next)?;
        *guard = next;
        Ok(lib)
    }

    pub fn remove_library(&self, id: &str) -> AppResult<()> {
        if id.starts_with("policy:") {
            return Err(AppError::Invalid("This library is managed by your organization's policy.".into()));
        }
        let mut guard = self.current.lock().map_err(poisoned)?;
        let mut next = guard.clone();
        let before = next.runbook_libraries.len();
        next.runbook_libraries.retain(|l| l.id != id);
        if next.runbook_libraries.len() == before {
            return Err(AppError::NotFound(id.to_string()));
        }
        self.save(&next)?;
        *guard = next;
        Ok(())
    }

    fn save(&self, settings: &Settings) -> AppResult<()> {
        if let Some(parent) = self.path.parent().filter(|p| !p.as_os_str().is_empty()) {
            std::fs::create_dir_all(parent)?;
        }
        let mut tmp = self.path.clone().into_os_string();
        tmp.push(format!(".{}.tmp", uuid::Uuid::new_v4()));
        let tmp = PathBuf::from(tmp);
        if let Err(err) = std::fs::write(&tmp, serde_json::to_vec_pretty(settings)?) {
            let _ = std::fs::remove_file(&tmp);
            return Err(err.into());
        }
        if let Err(err) = std::fs::rename(&tmp, &self.path) {
            let _ = std::fs::remove_file(&tmp);
            return Err(err.into());
        }
        Ok(())
    }
}

/// Trims, then accepts only an `https://` URL with a host. Empty means "no address" (updates off).
pub fn validate_update_url(raw: &str) -> AppResult<Option<Url>> {
    let raw = raw.trim();
    if raw.is_empty() {
        return Ok(None);
    }
    match raw.parse::<Url>() {
        Ok(url) if url.scheme() == "https" && url.host_str().is_some_and(|h| !h.is_empty()) => Ok(Some(url)),
        _ => Err(AppError::Invalid("Use an https:// address.".into())),
    }
}

/// Empty clears back to the platform default; otherwise the id must match one of the installed shells.
pub fn validate_default_shell(raw: &str, allowed_shells: &[&str]) -> AppResult<Option<String>> {
    let raw = raw.trim();
    if raw.is_empty() {
        return Ok(None);
    }
    if allowed_shells.contains(&raw) {
        Ok(Some(raw.to_string()))
    } else {
        Err(AppError::Invalid("Choose one of the installed shells.".into()))
    }
}

pub struct UpdateConfig {
    pub url: Option<Url>,
    pub locked: bool,
}

/// The effective update address: the policy's when there is one (locked), otherwise the user's setting.
pub fn update_config(settings: &Settings, policy: &UpdatePolicy) -> UpdateConfig {
    match policy {
        UpdatePolicy::UpdateUrl(url) => UpdateConfig { url: Some(url.clone()), locked: true },
        UpdatePolicy::UpdatesOff => UpdateConfig { url: None, locked: true },
        UpdatePolicy::Unset => UpdateConfig { url: settings.update_url.as_deref().and_then(|u| validate_update_url(u).ok().flatten()), locked: false },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::policy::UpdatePolicy as Policy;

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
        let out = s
            .update(
                SettingsPatch { theme: Some(Theme::Dark), update_url: Some(" https://updates.contoso.com/bridge.json ".into()), default_shell: None },
                &Policy::Unset,
                &[],
            )
            .unwrap();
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
        s.update(SettingsPatch { theme: None, update_url: Some("https://a.example/u.json".into()), default_shell: None }, &Policy::Unset, &[]).unwrap();
        let out = s.update(SettingsPatch { theme: None, update_url: Some("   ".into()), default_shell: None }, &Policy::Unset, &[]).unwrap();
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
        let err = s
            .update(SettingsPatch { theme: None, update_url: Some("https://mine.example/u.json".into()), default_shell: None }, &policy, &[])
            .unwrap_err();
        assert_eq!(err.to_string(), "Your organization sets the update address.");
        // The theme and default shell can still change under a policy.
        let updated = s
            .update(SettingsPatch { theme: Some(Theme::Light), update_url: None, default_shell: Some("pwsh".into()) }, &policy, &["powershell", "pwsh"])
            .unwrap();
        assert_eq!(updated.theme, Theme::Light);
        assert_eq!(updated.default_shell.as_deref(), Some("pwsh"));
    }

    #[test]
    fn default_shell_saves_clears_and_refuses_unknown() {
        let dir = tempfile::tempdir().unwrap();
        let s = SettingsStore::open(dir.path().join("settings.json"));
        let allowed = ["powershell", "pwsh"];
        let out = s.update(SettingsPatch { default_shell: Some(" pwsh ".into()), ..Default::default() }, &Policy::Unset, &allowed).unwrap();
        assert_eq!(out.default_shell.as_deref(), Some("pwsh"));
        let cleared = s.update(SettingsPatch { default_shell: Some("".into()), ..Default::default() }, &Policy::Unset, &allowed).unwrap();
        assert_eq!(cleared.default_shell, None);
        let err = s.update(SettingsPatch { default_shell: Some("/bin/evil".into()), ..Default::default() }, &Policy::Unset, &allowed).unwrap_err();
        assert_eq!(err.to_string(), "Choose one of the installed shells.");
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
}
