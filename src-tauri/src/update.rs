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

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn can_update_needs_a_key_and_a_normal_install() {
        let exe = std::path::Path::new(r"C:\Program Files\Bridge\bridge.exe");
        assert!(!can_update("", exe, false));
        assert!(can_update("KEY", exe, false));
        assert!(!can_update("KEY", exe, true));
        assert!(!can_update("KEY", std::path::Path::new(r"C:\Program Files\WindowsApps\Bridge_0.1.0.0_x64__abc\bridge.exe"), false));
    }
}
