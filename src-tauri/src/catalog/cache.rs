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

/// Write atomically (temp file, then rename) so a crash never leaves half a catalog.
pub fn write(dir: &Path, file: &CatalogFile) -> AppResult<PathBuf> {
    std::fs::create_dir_all(dir)?;
    let path = dir.join(file_name(file.cli, &file.version));
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, serde_json::to_vec(file)?)?;
    std::fs::rename(&tmp, &path)?;
    Ok(path)
}

pub fn read(path: &Path) -> AppResult<CatalogFile> {
    Ok(serde_json::from_slice(&std::fs::read(path)?)?)
}

/// The cache file for `cli` at `version`, or (with `None`) the newest file for `cli`, across `dirs` in order.
pub fn find(dirs: &[PathBuf], cli: Cli, version: Option<&str>) -> Option<PathBuf> {
    if let Some(v) = version {
        return dirs.iter().map(|d| d.join(file_name(cli, v))).find(|p| p.is_file());
    }
    let prefix = format!("{}-", cli.program());
    dirs.iter()
        .filter_map(|d| std::fs::read_dir(d).ok())
        .flat_map(|entries| entries.flatten())
        .filter(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            name.starts_with(&prefix) && name.ends_with(".json")
        })
        .max_by_key(|e| e.metadata().and_then(|m| m.modified()).ok())
        .map(|e| e.path())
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
