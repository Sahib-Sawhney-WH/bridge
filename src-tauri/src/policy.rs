//! Administrator policy. On Windows, `HKLM\Software\Policies\Bridge` value `UpdateUrl` overrides and locks the update address.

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

#[cfg(windows)]
pub fn read_policy() -> Policy {
    use winreg::{enums::HKEY_LOCAL_MACHINE, RegKey};
    read_policy_at(&RegKey::predef(HKEY_LOCAL_MACHINE), r"Software\Policies\Bridge")
}

#[cfg(not(windows))]
pub fn read_policy() -> Policy {
    // Part E adds /etc/bridge/policy.json.
    Policy::Unset
}

/// Reads `UpdateUrl` under `root\subkey` (read-only). Missing key or value is `Unset`; any other error is `UpdatesOff`,
/// because a policy exists but can't be trusted.
#[cfg(windows)]
pub fn read_policy_at(root: &winreg::RegKey, subkey: &str) -> Policy {
    use std::io::ErrorKind;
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
