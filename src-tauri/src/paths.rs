use std::path::{Path, PathBuf};

/// `~/.bridge`, overridable with `BRIDGE_HOME` (tests and e2e use a temp dir).
pub fn bridge_home() -> PathBuf {
    if let Some(dir) = std::env::var_os("BRIDGE_HOME").filter(|d| !d.is_empty()) {
        return PathBuf::from(dir);
    }
    dirs::home_dir().unwrap_or_else(|| PathBuf::from(".")).join(".bridge")
}

/// True when `path` is a regular file that can be executed on this platform.
#[cfg(unix)]
pub fn is_executable(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    path.is_file() && std::fs::metadata(path).is_ok_and(|m| m.permissions().mode() & 0o111 != 0)
}

/// True when `path` is a regular file that can be executed on this platform.
#[cfg(not(unix))]
pub fn is_executable(path: &Path) -> bool {
    path.is_file()
}

/// First executable file named one of `names` in any `PATH` directory, then in `extra_dirs`.
/// Searching `extra_dirs` after `PATH` ensures macOS/Linux GUI launches with a minimal `PATH`
/// still find Homebrew, user-local, and dotnet tool installs.
pub fn find_on_path_or(names: &[&str], extra_dirs: &[PathBuf]) -> Option<PathBuf> {
    let from_path: Vec<PathBuf> = std::env::var_os("PATH")
        .map(|path| std::env::split_paths(&path).filter(|p| !p.as_os_str().is_empty()).collect())
        .unwrap_or_default();
    from_path
        .into_iter()
        .chain(extra_dirs.iter().cloned())
        .flat_map(|dir| names.iter().map(move |n| dir.join(n)))
        .find(|candidate| is_executable(candidate))
}

/// First executable file named one of `names` in any `PATH` directory.
pub fn find_on_path(names: &[&str]) -> Option<PathBuf> {
    find_on_path_or(names, &[])
}

/// Repo-level `tests/fixtures` (dev and tests only).
pub fn fixtures_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..").join("tests").join("fixtures")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn find_on_path_or_finds_candidates_in_extra_dirs() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("bridge-unique-tool-9f8e7d");
        std::fs::write(&file, "#!/bin/sh\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            // Not executable yet: ignored on Unix.
            assert_eq!(find_on_path_or(&["bridge-unique-tool-9f8e7d"], &[dir.path().to_path_buf()]), None);
            std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        assert_eq!(find_on_path_or(&["bridge-unique-tool-9f8e7d"], &[dir.path().to_path_buf()]), Some(file));
    }
}
