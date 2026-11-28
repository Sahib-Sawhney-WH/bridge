//! Mounted team runbook libraries (user-configured folders and policy-pushed read-only folders)
//! with optional manual `git pull --ff-only` refresh delegating auth to local `git`.

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use serde::Serialize;

use super::store::RunbookStore;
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

/// Checks if `dir` (or any ancestor directory) is a Git working tree/worktree and reads its
/// current branch directly from `.git/HEAD` without spawning a subprocess.
pub fn git_info(dir: &Path) -> (bool, Option<String>) {
    let mut found_git_dir: Option<PathBuf> = None;
    for ancestor in dir.ancestors() {
        let dot_git = ancestor.join(".git");
        if dot_git.is_dir() {
            found_git_dir = Some(dot_git);
            break;
        } else if dot_git.is_file() {
            // Git worktrees/submodules store `gitdir: <path>` in `.git`.
            if let Ok(content) = std::fs::read_to_string(&dot_git) {
                if let Some(rest) = content.trim().strip_prefix("gitdir:") {
                    let target = PathBuf::from(rest.trim());
                    let resolved = if target.is_absolute() { target } else { ancestor.join(target) };
                    if resolved.is_dir() {
                        found_git_dir = Some(resolved);
                    }
                }
            }
            break;
        }
    }
    let Some(git_dir) = found_git_dir else {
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

/// Deterministic FNV-1a 64-bit hash for stable `policy:<hex>` library IDs across policy edits.
fn policy_library_id(path: &str, seen: &mut std::collections::HashSet<String>) -> String {
    let norm = path.trim().replace('\\', "/").to_ascii_lowercase();
    let mut hash: u64 = 0xcbf29ce484222325;
    for b in norm.as_bytes() {
        hash ^= u64::from(*b);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    let base = format!("policy:{hash:012x}");
    if seen.insert(base.clone()) {
        return base;
    }
    let mut n = 2usize;
    loop {
        let cand = format!("{base}-{n}");
        if seen.insert(cand.clone()) {
            return cand;
        }
        n += 1;
    }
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

fn overlaps_policy(user_path: &str, policy_canons: &[PathBuf]) -> bool {
    let Ok(u_canon) = std::fs::canonicalize(user_path) else { return false };
    policy_canons.iter().any(|p| u_canon == *p || u_canon.starts_with(p))
}

/// Resolves all mounted libraries: policy-managed libraries first (always read-only), then user libraries.
/// Defense-in-depth: ignores hand-edited user entries claiming a `policy:` ID, and forces `read_only = true`
/// if any user library's canonical path overlaps a policy-managed library.
pub fn resolve_libraries(settings: &Settings, policy: &AdminPolicy) -> Vec<MountedLibrary> {
    let mut out = Vec::new();
    let mut seen_ids = std::collections::HashSet::new();
    let mut policy_canons = Vec::new();
    for p in &policy.runbook_libraries {
        if let Ok(c) = std::fs::canonicalize(&p.path) {
            policy_canons.push(c);
        }
        let id = policy_library_id(&p.path, &mut seen_ids);
        out.push(build_library(id, p.name.clone(), p.path.clone(), true, LibrarySource::Policy));
    }
    for u in &settings.runbook_libraries {
        if u.id.starts_with("policy:") {
            continue;
        }
        let read_only = u.read_only || overlaps_policy(&u.path, &policy_canons);
        out.push(build_library(u.id.clone(), u.name.clone(), u.path.clone(), read_only, LibrarySource::User));
    }
    out
}

/// Resolves a single library by `id` without touching unrelated mounted folders (so an offline
/// network share in Library B never slows down opening/saving Library A).
pub fn resolve_library_by_id(settings: &Settings, policy: &AdminPolicy, id: &str) -> Option<MountedLibrary> {
    let mut seen_ids = std::collections::HashSet::new();
    for p in &policy.runbook_libraries {
        let pid = policy_library_id(&p.path, &mut seen_ids);
        if pid == id {
            return Some(build_library(pid, p.name.clone(), p.path.clone(), true, LibrarySource::Policy));
        }
    }
    if id.starts_with("policy:") {
        return None;
    }
    let u = settings.runbook_libraries.iter().find(|u| u.id == id)?;
    let policy_canons: Vec<PathBuf> = policy
        .runbook_libraries
        .iter()
        .filter_map(|p| std::fs::canonicalize(&p.path).ok())
        .collect();
    let read_only = u.read_only || overlaps_policy(&u.path, &policy_canons);
    Some(build_library(u.id.clone(), u.name.clone(), u.path.clone(), read_only, LibrarySource::User))
}

fn drain(reader: impl std::io::Read + Send + 'static) -> std::thread::JoinHandle<String> {
    std::thread::spawn(move || {
        let mut r = reader;
        let mut buf = Vec::new();
        let _ = std::io::Read::read_to_end(&mut r, &mut buf);
        String::from_utf8_lossy(&buf).into_owned()
    })
}

/// Runs `git pull --ff-only` in `dir` when the user clicks Refresh. Never stores or prompts for
/// credentials (`GIT_TERMINAL_PROMPT=0`, `GCM_INTERACTIVE=never`, `-c credential.interactive=never`).
pub fn git_pull(dir: &Path) -> AppResult<String> {
    if !dir.is_dir() {
        return Err(AppError::Invalid("This library folder doesn't exist.".into()));
    }
    if !git_info(dir).0 {
        return Err(AppError::Invalid("This library folder isn't a Git repository.".into()));
    }
    let git = crate::paths::find_on_path_or(
        &["git.exe", "git"],
        &[
            PathBuf::from("/usr/bin"),
            PathBuf::from("/opt/homebrew/bin"),
            PathBuf::from("/usr/local/bin"),
        ],
    )
    .ok_or_else(|| AppError::CliMissing("git".into()))?;

    let mut cmd = Command::new(&git);
    cmd.current_dir(dir)
        .args(["-c", "credential.interactive=never", "pull", "--ff-only"])
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GCM_INTERACTIVE", "never")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let mut child = cmd.spawn().map_err(|e| AppError::Process(format!("failed to start git: {e}")))?;
    let out_h = child.stdout.take().map(drain);
    let err_h = child.stderr.take().map(drain);
    let start = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(s)) => break s,
            Ok(None) if start.elapsed() >= GIT_TIMEOUT => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(AppError::Timeout(GIT_TIMEOUT.as_secs()));
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(20)),
            Err(e) => return Err(AppError::Process(e.to_string())),
        }
    };
    let out = out_h.and_then(|h| h.join().ok()).unwrap_or_default();
    let err = err_h.and_then(|h| h.join().ok()).unwrap_or_default();
    if !status.success() {
        let raw = if err.trim().is_empty() { out.trim() } else { err.trim() };
        return Err(AppError::Process(crate::redact::redact_text(raw)));
    }
    let msg = out.lines().map(str::trim).find(|l| !l.is_empty()).unwrap_or("Up to date.");
    Ok(crate::redact::redact_text(msg))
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
        assert!(libs[0].info.id.starts_with("policy:"));
        assert!(libs[0].info.read_only);
        assert_eq!(libs[0].info.source, LibrarySource::Policy);
        assert!(!libs[0].info.missing);
        assert_eq!(libs[1].info.id, "user:1");
        assert!(!libs[1].info.read_only);
        assert_eq!(libs[1].info.source, LibrarySource::User);

        // Defense-in-depth: user mount overlapping a policy folder is forced read-only, and policy:* IDs are ignored.
        let evil_settings = Settings {
            runbook_libraries: vec![
                RunbookLibraryConfig {
                    id: "policy:spoof".into(),
                    name: "Spoof".into(),
                    path: user_dir.to_string_lossy().into_owned(),
                    read_only: false,
                },
                RunbookLibraryConfig {
                    id: "user:overlap".into(),
                    name: "Overlap".into(),
                    path: policy_dir.to_string_lossy().into_owned(),
                    read_only: false,
                },
            ],
            ..Settings::default()
        };
        let hardened = resolve_libraries(&evil_settings, &policy);
        assert!(hardened.iter().all(|l| l.info.id != "policy:spoof"));
        let overlap = hardened.iter().find(|l| l.info.id == "user:overlap").unwrap();
        assert!(overlap.info.read_only, "overlapping user mount must be forced read-only");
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
