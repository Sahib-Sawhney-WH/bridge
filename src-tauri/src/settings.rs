//! `~/.bridge/settings.json`: theme, update address and a reserved default-shell slot.

use std::path::PathBuf;
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tauri::Url;

use crate::error::{poisoned, AppError, AppResult};
use crate::policy::Policy;

#[derive(Serialize, Deserialize, Clone, Copy, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Theme {
    #[default]
    System,
    Light,
    Dark,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    pub theme: Theme,
    pub update_url: Option<String>,
    pub default_shell: Option<String>,
}

/// `update_url: Some("")` clears the address.
#[derive(Deserialize, Default, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SettingsPatch {
    pub theme: Option<Theme>,
    pub update_url: Option<String>,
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

    pub fn update(&self, patch: SettingsPatch, policy: &Policy) -> AppResult<Settings> {
        let mut guard = self.current.lock().map_err(poisoned)?;
        let mut next = guard.clone();
        if let Some(theme) = patch.theme {
            next.theme = theme;
        }
        if let Some(raw) = patch.update_url {
            if *policy != Policy::Unset {
                return Err(AppError::Invalid("Your organization sets the update address.".into()));
            }
            next.update_url = validate_update_url(&raw)?.map(String::from);
        }
        self.save(&next)?;
        *guard = next.clone();
        Ok(next)
    }

    fn save(&self, settings: &Settings) -> AppResult<()> {
        if let Some(parent) = self.path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let mut tmp = self.path.clone().into_os_string();
        tmp.push(".tmp");
        let tmp = PathBuf::from(tmp);
        std::fs::write(&tmp, serde_json::to_vec_pretty(settings)?)?;
        std::fs::rename(&tmp, &self.path)?;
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

pub struct UpdateConfig {
    pub url: Option<Url>,
    pub locked: bool,
}

/// The effective update address: the policy's when there is one (locked), otherwise the user's setting.
pub fn update_config(settings: &Settings, policy: &Policy) -> UpdateConfig {
    match policy {
        Policy::UpdateUrl(url) => UpdateConfig { url: Some(url.clone()), locked: true },
        Policy::UpdatesOff => UpdateConfig { url: None, locked: true },
        Policy::Unset => UpdateConfig { url: settings.update_url.as_deref().and_then(|u| validate_update_url(u).ok().flatten()), locked: false },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::policy::Policy;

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
}
