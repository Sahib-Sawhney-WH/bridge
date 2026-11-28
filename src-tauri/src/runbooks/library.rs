//! Mounted team runbook libraries (user-configured folders and policy-pushed read-only folders)
//! with optional manual `git pull --ff-only` refresh delegating auth to local `git`.

use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::Serialize;

use super::store::RunbookStore;
use crate::catalog::adapter::run_capture_timeout;
use crate::error::{AppError, AppResult};
use crate::policy::AdminPolicy;
use crate::settings::Settings;

const GIT_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum LibrarySource {
    User,
    Policy,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LibraryInfo {
    pub id: String,
    pub name: String,
    pub path: String,
    pub read_only: bool,
    pub source: LibrarySource,
    pub is_git_repo: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub git_branch: Option<String>,
    pub missing: bool,
}

#[derive(Clone, Debug)]
pub struct MountedLibrary {
    pub info: LibraryInfo,
    pub store: RunbookStore,
}

/// Checks if `dir` is a Git working tree (or worktree) and reads its current branch directly from
/// `.git/HEAD` without spawning a subprocess.
pub fn git_info(dir: &Path) -> (bool, Option<String>) {
    let dot_git = dir.join(".git");
    let git_dir = if dot_git.is_dir() {
        dot_git
    } else if dot_git.is_file() {
        // Git worktrees/submodules store `gitdir: <path>` in `.git`.
        let Ok(content) = std::fs::read_to_string(&dot_git) else { return (false, None) };
        let Some(rest) = content.trim().strip_prefix("gitdir:") else { return (false, None) };
        let target = PathBuf::from(rest.trim());
        if target.is_absolute() { target } else { dir.join(target) }
    } else {
        return (false, None);
    };
    let branch = std::fs::read_to_string(git_dir.join("HEAD")).ok().and_then(|head| {
        let line = head.trim();
        if let Some(ref_name) = line.strip_prefix("ref: refs/heads/") {
            Some(ref_name.to_string())
        } else if line.len() >= 7 && line.chars().all(|c| c.is_ascii_hexdigit()) {
            Some(line[..7].to_string())
        } else {
            None
        }
    });
    (true, branch)
}

fn build_library(id: String, name: String, path: String, read_only: bool, source: LibrarySource) -> MountedLibrary {
    let dir = PathBuf::from(&path);
    let missing = !dir.is_dir();
    let (is_git_repo, git_branch) = if missing { (false, None) } else { git_info(&dir) };
    let store = RunbookStore::for_library(dir, id.clone(), name.clone(), read_only);
    MountedLibrary {
        info: LibraryInfo { id, name, path, read_only, source, is_git_repo, git_branch, missing },
        store,
    }
}

/// Resolves all mounted libraries: policy-managed libraries first (always read-only), then user libraries.
pub fn resolve_libraries(settings: &Settings, policy: &AdminPolicy) -> Vec<MountedLibrary> {
    let mut out = Vec::new();
    for (idx, p) in policy.runbook_libraries.iter().enumerate() {
        out.push(build_library(
            format!("policy:{idx}"),
            p.name.clone(),
            p.path.clone(),
            true,
            LibrarySource::Policy,
        ));
    }
    for u in &settings.runbook_libraries {
        out.push(build_library(
            u.id.clone(),
            u.name.clone(),
            u.path.clone(),
            u.read_only,
            LibrarySource::User,
        ));
    }
    out
}

/// Runs `git -C <dir> pull --ff-only` when the user clicks Refresh. Never stores or prompts for
/// credentials; delegates completely to local `git`.
pub fn git_pull(dir: &Path) -> AppResult<String> {
    if !dir.is_dir() {
        return Err(AppError::Invalid("This library folder doesn't exist.".into()));
    }
    if !git_info(dir).0 {
        return Err(AppError::Invalid("This library folder isn't a Git repository.".into()));
    }
    let git = crate::paths::find_on_path(&["git.exe", "git"])
        .ok_or_else(|| AppError::CliMissing("git".into()))?;
    let dir_str = dir.to_string_lossy().into_owned();
    let args = vec![
        "-C".to_string(),
        dir_str,
        "pull".to_string(),
        "--ff-only".to_string(),
    ];
    let (code, out, err) = run_capture_timeout(&git, &args, &[], GIT_TIMEOUT)?;
    if code != 0 {
        let raw = if err.trim().is_empty() { out.trim() } else { err.trim() };
        return Err(AppError::Process(crate::redact::redact_text(raw)));
    }
    let msg = out.lines().map(str::trim).find(|l| !l.is_empty()).unwrap_or("Up to date.");
    Ok(msg.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::policy::PolicyLibrary;
    use crate::settings::RunbookLibraryConfig;

    #[test]
    fn resolves_policy_libraries_read_only_ahead_of_user_libraries() {
        let dir = tempfile::tempdir().unwrap();
        let policy_dir = dir.path().join("policy-rb");
        let user_dir = dir.path().join("user-rb");
        std::fs::create_dir_all(&policy_dir).unwrap();
        std::fs::create_dir_all(&user_dir).unwrap();

        let mut policy = AdminPolicy::unset();
        policy.runbook_libraries.push(PolicyLibrary {
            name: "Org Ops".into(),
            path: policy_dir.to_string_lossy().into_owned(),
        });
        let settings = Settings {
            runbook_libraries: vec![RunbookLibraryConfig {
                id: "user:1".into(),
                name: "Team".into(),
                path: user_dir.to_string_lossy().into_owned(),
                read_only: false,
            }],
            ..Settings::default()
        };
        let libs = resolve_libraries(&settings, &policy);
        assert_eq!(libs.len(), 2);
        assert_eq!(libs[0].info.id, "policy:0");
        assert!(libs[0].info.read_only);
        assert_eq!(libs[0].info.source, LibrarySource::Policy);
        assert!(!libs[0].info.missing);
        assert_eq!(libs[1].info.id, "user:1");
        assert!(!libs[1].info.read_only);
        assert_eq!(libs[1].info.source, LibrarySource::User);
    }

    #[test]
    fn read_only_library_store_refuses_save_and_create() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("ops.yaml"), "name: Ops\nsteps: []\n").unwrap();
        let store = RunbookStore::for_library(dir.path().to_path_buf(), "policy:0".into(), "Org".into(), true);
        let loaded = store.get("ops", &|_| None).unwrap();
        assert!(loaded.read_only);
        assert_eq!(loaded.library_id.as_deref(), Some("policy:0"));
        let err = store.save("ops", "name: Ops\nsteps: []\n", loaded.modified, &|_| None).unwrap_err();
        assert!(err.to_string().contains("read-only"), "{err}");
        assert!(store.create("New", &|_| None).is_err());
    }

    #[test]
    fn git_pull_updates_from_local_bare_remote() {
        let Some(git) = crate::paths::find_on_path(&["git.exe", "git"]) else {
            return;
        };
        let tmp = tempfile::tempdir().unwrap();
        let bare = tmp.path().join("remote.git");
        let seed = tmp.path().join("seed");
        let clone = tmp.path().join("clone");
        let run = |args: &[&str]| {
            let status = std::process::Command::new(&git).args(args).status().unwrap();
            assert!(status.success(), "git {args:?} failed");
        };
        run(&["init", "--bare", bare.to_str().unwrap()]);
        run(&["clone", bare.to_str().unwrap(), seed.to_str().unwrap()]);
        run(&["-C", seed.to_str().unwrap(), "config", "user.email", "test@example.com"]);
        run(&["-C", seed.to_str().unwrap(), "config", "user.name", "Test"]);
        std::fs::write(seed.join("one.yaml"), "name: One\nsteps: []\n").unwrap();
        run(&["-C", seed.to_str().unwrap(), "add", "."]);
        run(&["-C", seed.to_str().unwrap(), "commit", "-m", "initial"]);
        run(&["-C", seed.to_str().unwrap(), "push", "origin", "HEAD"]);
        run(&["clone", bare.to_str().unwrap(), clone.to_str().unwrap()]);

        let (is_repo, branch) = git_info(&clone);
        assert!(is_repo);
        assert!(branch.is_some());

        // Push a second runbook from seed, then refresh clone via git_pull.
        std::fs::write(seed.join("two.yaml"), "name: Two\nsteps: []\n").unwrap();
        run(&["-C", seed.to_str().unwrap(), "add", "."]);
        run(&["-C", seed.to_str().unwrap(), "commit", "-m", "add two"]);
        run(&["-C", seed.to_str().unwrap(), "push", "origin", "HEAD"]);

        let msg = git_pull(&clone).unwrap();
        assert!(!msg.is_empty());
        assert!(clone.join("two.yaml").is_file());
    }
}
