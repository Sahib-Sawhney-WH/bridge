use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use super::schema::{Cli, CommandSchema};
use crate::error::AppResult;

#[derive(Serialize, Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct CatalogFile {
    pub cli: Cli,
    pub version: String,
    pub generated_at: u64,
    pub commands: Vec<CommandSchema>,
    #[serde(default)]
    pub skipped: Vec<String>,
}

pub fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

fn file_name(cli: Cli, version: &str) -> String {
    let safe: String = version.chars().map(|c| if c.is_ascii_alphanumeric() || c == '.' { c } else { '_' }).collect();
    format!("{}-{safe}.json", cli.program())
}

/// Write atomically (unique temp file, then rename) so concurrent writes or crashes never leave half a catalog.
pub fn write(dir: &Path, file: &CatalogFile) -> AppResult<PathBuf> {
    std::fs::create_dir_all(dir)?;
    let path = dir.join(file_name(file.cli, &file.version));
    let mut tmp = path.clone().into_os_string();
    tmp.push(format!(".{}.tmp", uuid::Uuid::new_v4()));
    let tmp = PathBuf::from(tmp);
    if let Err(err) = std::fs::write(&tmp, serde_json::to_vec(file)?) {
        let _ = std::fs::remove_file(&tmp);
        return Err(err.into());
    }
    if let Err(err) = std::fs::rename(&tmp, &path) {
        let _ = std::fs::remove_file(&tmp);
        return Err(err.into());
    }
    Ok(path)
}

pub fn read(path: &Path) -> AppResult<CatalogFile> {
    Ok(serde_json::from_slice(&std::fs::read(path)?)?)
}

/// Candidate files for `cli` (at `version`, or newest-first when `None`), across `dirs` in order.
fn candidates(dirs: &[PathBuf], cli: Cli, version: Option<&str>) -> Vec<PathBuf> {
    if let Some(v) = version {
        return dirs.iter().map(|d| d.join(file_name(cli, v))).filter(|p| p.is_file()).collect();
    }
    let prefix = format!("{}-", cli.program());
    let mut found: Vec<(Option<SystemTime>, PathBuf)> = dirs
        .iter()
        .filter_map(|d| std::fs::read_dir(d).ok())
        .flat_map(|entries| entries.flatten())
        .filter(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            name.starts_with(&prefix) && name.ends_with(".json")
        })
        .map(|e| (e.metadata().and_then(|m| m.modified()).ok(), e.path()))
        .collect();
    found.sort_by_key(|a| std::cmp::Reverse(a.0));
    found.into_iter().map(|(_, p)| p).collect()
}

/// The cache file for `cli` at `version`, or (with `None`) the newest file for `cli`, across `dirs` in order.
pub fn find(dirs: &[PathBuf], cli: Cli, version: Option<&str>) -> Option<PathBuf> {
    candidates(dirs, cli, version).into_iter().next()
}

/// Reads the first valid catalog file for `cli` across `dirs`, falling back to the next candidate
/// (e.g. a bundled snapshot) if a cache file is corrupt or unreadable.
pub fn read_first(dirs: &[PathBuf], cli: Cli, version: Option<&str>) -> Option<CatalogFile> {
    candidates(dirs, cli, version).into_iter().find_map(|p| read(&p).ok())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample(version: &str) -> CatalogFile {
        CatalogFile { cli: Cli::Pac, version: version.into(), generated_at: 1, commands: vec![], skipped: vec![] }
    }

    #[test]
    fn writes_reads_and_finds() {
        let dir = tempfile::tempdir().unwrap();
        let path = write(dir.path(), &sample("2.13.1+g251dee1")).unwrap();
        assert!(path.ends_with("pac-2.13.1_g251dee1.json"));
        assert_eq!(read(&path).unwrap().version, "2.13.1+g251dee1");
        let dirs = vec![dir.path().to_path_buf()];
        assert_eq!(find(&dirs, Cli::Pac, Some("2.13.1+g251dee1")), Some(path.clone()));
        assert_eq!(find(&dirs, Cli::Pac, None), Some(path));
        assert_eq!(find(&dirs, Cli::Az, None), None);
        assert_eq!(find(&dirs, Cli::Pac, Some("9.9.9")), None);
    }
}
