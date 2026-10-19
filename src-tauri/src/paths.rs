use std::path::PathBuf;

/// `~/.bridge`, overridable with `BRIDGE_HOME` (tests and e2e use a temp dir).
pub fn bridge_home() -> PathBuf {
    if let Some(dir) = std::env::var_os("BRIDGE_HOME") {
        return PathBuf::from(dir);
    }
    dirs::home_dir().unwrap_or_else(|| PathBuf::from(".")).join(".bridge")
}

/// First file named one of `names` in any PATH directory.
pub fn find_on_path(names: &[&str]) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    std::env::split_paths(&path)
        .flat_map(|dir| names.iter().map(move |n| dir.join(n)))
        .find(|candidate| candidate.is_file())
}

/// Repo-level `tests/fixtures` (dev and tests only).
pub fn fixtures_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..").join("tests").join("fixtures")
}
