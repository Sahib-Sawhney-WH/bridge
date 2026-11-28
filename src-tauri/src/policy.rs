//! Administrator policy.
//! On Windows, `HKLM\Software\Policies\Bridge` value `UpdateUrl` overrides and locks the update address.
//! On macOS and Linux, `/etc/bridge/policy.json` (`{"updateUrl": "..."}`) does the same.

use std::io::ErrorKind;
use std::path::Path;

use tauri::Url;

#[derive(Debug, Clone, PartialEq)]
pub enum Policy {
    /// No policy: Settings decides.
    Unset,
    /// A valid https address, used and locked.
    UpdateUrl(Url),
    /// Policy exists but is empty, invalid or unreadable: updates are off and locked.
    UpdatesOff,
}

/// A missing value is `Unset`. A present value must be an https URL with a host, otherwise updates are off.
pub fn parse_policy(raw: Option<String>) -> Policy {
    let Some(raw) = raw else { return Policy::Unset };
    match raw.trim().parse::<Url>() {
        Ok(url) if url.scheme() == "https" && url.host_str().is_some_and(|h| !h.is_empty()) => Policy::UpdateUrl(url),
        _ => Policy::UpdatesOff,
    }
}

/// Reads `{"updateUrl": "..."}` from `path`. Missing file or absent `updateUrl` key is `Unset`.
/// Any unreadable, corrupt, non-object file, or any present `updateUrl` that isn't a valid https URL,
/// returns `UpdatesOff` (fail closed, matching Windows HKLM).
pub fn read_policy_file(path: &Path) -> Policy {
    let bytes = match std::fs::read(path) {
        Ok(b) => b,
        Err(e) if e.kind() == ErrorKind::NotFound => return Policy::Unset,
        Err(_) => return Policy::UpdatesOff,
    };
    let Ok(serde_json::Value::Object(map)) = serde_json::from_slice::<serde_json::Value>(&bytes) else {
        return Policy::UpdatesOff;
    };
    match map.get("updateUrl") {
        None => Policy::Unset,
        Some(serde_json::Value::String(v)) => parse_policy(Some(v.clone())),
        Some(_) => Policy::UpdatesOff,
    }
}

#[cfg(windows)]
pub fn read_policy() -> Policy {
    use winreg::{enums::HKEY_LOCAL_MACHINE, RegKey};
    read_policy_at(&RegKey::predef(HKEY_LOCAL_MACHINE), r"Software\Policies\Bridge")
}

#[cfg(not(windows))]
pub fn read_policy() -> Policy {
    read_policy_file(Path::new("/etc/bridge/policy.json"))
}

/// Reads `UpdateUrl` under `root\subkey` (read-only). Missing key or value is `Unset`; any other error is `UpdatesOff`,
/// because a policy exists but can't be trusted.
#[cfg(windows)]
pub fn read_policy_at(root: &winreg::RegKey, subkey: &str) -> Policy {
    use winreg::enums::KEY_READ;
    let key = match root.open_subkey_with_flags(subkey, KEY_READ) {
        Ok(k) => k,
        Err(e) if e.kind() == ErrorKind::NotFound => return Policy::Unset,
        Err(_) => return Policy::UpdatesOff,
    };
    match key.get_value::<String, _>("UpdateUrl") {
        Ok(v) => parse_policy(Some(v)),
        Err(e) if e.kind() == ErrorKind::NotFound => Policy::Unset,
        Err(_) => Policy::UpdatesOff,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn empty_or_invalid_policy_turns_updates_off_and_locks() {
        assert_eq!(parse_policy(None), Policy::Unset);
        assert_eq!(parse_policy(Some("".into())), Policy::UpdatesOff);
        assert_eq!(parse_policy(Some("  ".into())), Policy::UpdatesOff);
        assert_eq!(parse_policy(Some("http://corp.example/u.json".into())), Policy::UpdatesOff);
        assert_eq!(parse_policy(Some(" https://corp.example/u.json ".into())), Policy::UpdateUrl("https://corp.example/u.json".parse().unwrap()));
    }

    #[test]
    fn policy_file_missing_or_without_key_is_unset() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("policy.json");
        assert_eq!(read_policy_file(&path), Policy::Unset);

        std::fs::write(&path, r#"{"other": true}"#).unwrap();
        assert_eq!(read_policy_file(&path), Policy::Unset);
    }

    #[test]
    fn policy_file_valid_https_sets_url() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("policy.json");
        std::fs::write(&path, r#"{"updateUrl": " https://corp.example/u.json "}"#).unwrap();
        assert_eq!(read_policy_file(&path), Policy::UpdateUrl("https://corp.example/u.json".parse().unwrap()));
    }

    #[test]
    fn policy_file_empty_null_http_or_corrupt_turns_updates_off() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("policy.json");
        for bad in [
            r#"{"updateUrl": ""}"#,
            r#"{"updateUrl": "   "}"#,
            r#"{"updateUrl": null}"#,
            r#"{"updateUrl": 42}"#,
            r#"{"updateUrl": "http://corp.example/u.json"}"#,
            "[]",
            "{ not json",
        ] {
            std::fs::write(&path, bad).unwrap();
            assert_eq!(read_policy_file(&path), Policy::UpdatesOff, "case: {bad}");
        }
        // A directory where policy.json should be is unreadable -> fail closed.
        let as_dir = dir.path().join("dir-policy");
        std::fs::create_dir_all(&as_dir).unwrap();
        assert_eq!(read_policy_file(&as_dir), Policy::UpdatesOff);
    }

    #[cfg(windows)]
    #[test]
    fn reads_the_registry_value() {
        use winreg::{enums::HKEY_CURRENT_USER, RegKey};
        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        let sub = format!(r"Software\BridgeTest-{}\Policies\Bridge", std::process::id());
        assert_eq!(read_policy_at(&hkcu, &sub), Policy::Unset);
        let (key, _) = hkcu.create_subkey(&sub).unwrap();
        key.set_value("UpdateUrl", &"https://corp.example/u.json").unwrap();
        assert_eq!(read_policy_at(&hkcu, &sub), Policy::UpdateUrl("https://corp.example/u.json".parse().unwrap()));
        let _ = hkcu.delete_subkey_all(format!(r"Software\BridgeTest-{}", std::process::id()));
    }
}
