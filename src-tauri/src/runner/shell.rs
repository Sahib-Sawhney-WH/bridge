//! Platform-aware shell selection for the embedded terminal.
//! Windows defaults to Windows PowerShell 5.1 (with pwsh offered if installed).
//! macOS and Linux default to `$SHELL` (falling back to `/bin/zsh` on macOS and `/bin/bash` on Linux),
//! with installed alternatives including `pwsh`.

use std::path::{Path, PathBuf};

use serde::Serialize;

use crate::catalog::adapter::Launcher;
use crate::paths::find_on_path;

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ShellChoice {
    pub id: String,
    pub label: String,
}

#[derive(Clone, Debug, PartialEq)]
pub struct ResolvedShell {
    pub id: String,
    pub label: String,
    pub launcher: Launcher,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HostOs {
    Windows,
    MacOs,
    Linux,
}

pub fn current_os() -> HostOs {
    if cfg!(windows) {
        HostOs::Windows
    } else if cfg!(target_os = "macos") {
        HostOs::MacOs
    } else {
        HostOs::Linux
    }
}

#[derive(Clone, Debug)]
struct Candidate {
    id: String,
    label: String,
    program: PathBuf,
    args: Vec<String>,
}

fn program_name(path: &Path) -> String {
    path.file_stem()
        .or_else(|| path.file_name())
        .map(|s| s.to_string_lossy().into_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "Shell".into())
}

fn is_pwsh_path(path: &Path) -> bool {
    program_name(path).eq_ignore_ascii_case("pwsh")
}

#[cfg(windows)]
fn default_windows_powershell(env_var: &dyn Fn(&str) -> Option<String>) -> PathBuf {
    env_var("SystemRoot")
        .filter(|r| !r.trim().is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(r"C:\Windows"))
        .join("System32")
        .join("WindowsPowerShell")
        .join("v1.0")
        .join("powershell.exe")
}

#[cfg(not(windows))]
fn default_windows_powershell(env_var: &dyn Fn(&str) -> Option<String>) -> PathBuf {
    let root = env_var("SystemRoot").filter(|r| !r.trim().is_empty()).unwrap_or_else(|| "Windows".into());
    PathBuf::from(root)
        .join("System32")
        .join("WindowsPowerShell")
        .join("v1.0")
        .join("powershell.exe")
}

fn find_windows_pwsh(
    env_var: &dyn Fn(&str) -> Option<String>,
    exists: &dyn Fn(&Path) -> bool,
    find_cmd: &dyn Fn(&[&str]) -> Option<PathBuf>,
) -> Option<PathBuf> {
    if let Some(p) = find_cmd(&["pwsh.exe"]) {
        return Some(p);
    }
    let from_pf = env_var("ProgramFiles")
        .filter(|r| !r.trim().is_empty())
        .map(|r| PathBuf::from(r).join("PowerShell").join("7").join("pwsh.exe"))
        .filter(|p| exists(p));
    if from_pf.is_some() {
        return from_pf;
    }
    #[cfg(windows)]
    {
        let fallback = PathBuf::from(r"C:\Program Files\PowerShell\7\pwsh.exe");
        if exists(&fallback) {
            return Some(fallback);
        }
    }
    None
}

fn find_unix_pwsh(os: HostOs, exists: &dyn Fn(&Path) -> bool, find_cmd: &dyn Fn(&[&str]) -> Option<PathBuf>) -> Option<PathBuf> {
    if let Some(p) = find_cmd(&["pwsh"]) {
        return Some(p);
    }
    let dirs: &[&str] = match os {
        HostOs::MacOs => &["/opt/homebrew/bin/pwsh", "/usr/local/bin/pwsh"],
        HostOs::Linux => &["/usr/bin/pwsh", "/usr/local/bin/pwsh", "/snap/bin/pwsh"],
        HostOs::Windows => &[],
    };
    dirs.iter().map(PathBuf::from).find(|p| exists(p))
}

fn first_existing(paths: &[&str], exists: &dyn Fn(&Path) -> bool) -> Option<PathBuf> {
    paths.iter().map(PathBuf::from).find(|p| exists(p))
}

fn candidates_for(
    os: HostOs,
    env_var: &dyn Fn(&str) -> Option<String>,
    exists: &dyn Fn(&Path) -> bool,
    find_cmd: &dyn Fn(&[&str]) -> Option<PathBuf>,
) -> Vec<Candidate> {
    let mut out = Vec::new();
    match os {
        HostOs::Windows => {
            out.push(Candidate {
                id: "powershell".into(),
                label: "Windows PowerShell".into(),
                program: default_windows_powershell(env_var),
                args: vec!["-NoLogo".into()],
            });
            if let Some(pwsh) = find_windows_pwsh(env_var, exists, find_cmd) {
                out.push(Candidate {
                    id: "pwsh".into(),
                    label: "PowerShell 7 (pwsh)".into(),
                    program: pwsh,
                    args: vec!["-NoLogo".into()],
                });
            }
        }
        HostOs::MacOs => {
            if let Some(p) = first_existing(&["/bin/zsh", "/usr/bin/zsh"], exists) {
                out.push(Candidate { id: "zsh".into(), label: "zsh".into(), program: p, args: vec!["-l".into()] });
            }
            if let Some(p) = first_existing(&["/bin/bash", "/usr/bin/bash"], exists) {
                out.push(Candidate { id: "bash".into(), label: "bash".into(), program: p, args: vec!["-l".into()] });
            }
            if let Some(pwsh) = find_unix_pwsh(os, exists, find_cmd) {
                out.push(Candidate {
                    id: "pwsh".into(),
                    label: "PowerShell 7 (pwsh)".into(),
                    program: pwsh,
                    args: vec!["-NoLogo".into()],
                });
            }
        }
        HostOs::Linux => {
            if let Some(p) = first_existing(&["/bin/bash", "/usr/bin/bash"], exists) {
                out.push(Candidate { id: "bash".into(), label: "bash".into(), program: p, args: vec![] });
            }
            if let Some(p) = first_existing(&["/usr/bin/zsh", "/bin/zsh"], exists) {
                out.push(Candidate { id: "zsh".into(), label: "zsh".into(), program: p, args: vec![] });
            }
            if let Some(p) = first_existing(&["/usr/bin/fish", "/bin/fish"], exists) {
                out.push(Candidate { id: "fish".into(), label: "fish".into(), program: p, args: vec![] });
            }
            if let Some(pwsh) = find_unix_pwsh(os, exists, find_cmd) {
                out.push(Candidate {
                    id: "pwsh".into(),
                    label: "PowerShell 7 (pwsh)".into(),
                    program: pwsh,
                    args: vec!["-NoLogo".into()],
                });
            }
        }
    }
    out
}

fn default_for(
    os: HostOs,
    env_var: &dyn Fn(&str) -> Option<String>,
    exists: &dyn Fn(&Path) -> bool,
) -> Candidate {
    match os {
        HostOs::Windows => Candidate {
            id: "powershell".into(),
            label: "Windows PowerShell".into(),
            program: default_windows_powershell(env_var),
            args: vec!["-NoLogo".into()],
        },
        HostOs::MacOs | HostOs::Linux => {
            let from_env = env_var("SHELL")
                .map(|s| s.trim().to_string())
                .filter(|s| s.starts_with('/'))
                .map(PathBuf::from)
                .filter(|p| exists(p));
            let fallbacks: &[&str] = match os {
                HostOs::MacOs => &["/bin/zsh", "/bin/bash", "/bin/sh"],
                HostOs::Linux => &["/bin/bash", "/usr/bin/bash", "/bin/sh"],
                HostOs::Windows => &[],
            };
            let program = from_env
                .or_else(|| first_existing(fallbacks, exists))
                .unwrap_or_else(|| PathBuf::from("/bin/sh"));
            let name = program_name(&program);
            let args = if is_pwsh_path(&program) {
                vec!["-NoLogo".into()]
            } else if os == HostOs::MacOs {
                vec!["-l".into()]
            } else {
                vec![]
            };
            let label = if is_pwsh_path(&program) { "PowerShell 7 (pwsh)".into() } else { name.clone() };
            Candidate { id: name.to_ascii_lowercase(), label, program, args }
        }
    }
}

fn resolve_shell_with(
    os: HostOs,
    preferred: Option<&str>,
    env: Vec<(String, String)>,
    env_var: &dyn Fn(&str) -> Option<String>,
    exists: &dyn Fn(&Path) -> bool,
    find_cmd: &dyn Fn(&[&str]) -> Option<PathBuf>,
) -> ResolvedShell {
    let preferred = preferred.map(str::trim).filter(|s| !s.is_empty());
    let chosen = preferred
        .and_then(|id| candidates_for(os, env_var, exists, find_cmd).into_iter().find(|c| c.id == id))
        .unwrap_or_else(|| default_for(os, env_var, exists));
    ResolvedShell {
        id: chosen.id,
        label: chosen.label,
        launcher: Launcher { program: chosen.program, prefix_args: chosen.args, env },
    }
}

fn real_env(name: &str) -> Option<String> {
    std::env::var(name).ok()
}

fn real_exists(path: &Path) -> bool {
    crate::paths::is_executable(path)
}

/// Installed shell choices for the current OS (shown in Settings).
pub fn available_shells() -> Vec<ShellChoice> {
    candidates_for(current_os(), &real_env, &real_exists, &find_on_path)
        .into_iter()
        .map(|c| ShellChoice { id: c.id, label: c.label })
        .collect()
}

/// Resolves `preferred` (or the platform default when `None` or no longer installed) to a `Launcher`.
pub fn resolve_shell(preferred: Option<&str>, env: Vec<(String, String)>) -> ResolvedShell {
    resolve_shell_with(current_os(), preferred, env, &real_env, &real_exists, &find_on_path)
}

/// Label of the platform default shell when no override is chosen.
pub fn default_shell_label() -> String {
    default_for(current_os(), &real_env, &real_exists).label
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::{HashMap, HashSet};

    fn env_of(pairs: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> {
        let map: HashMap<String, String> = pairs.iter().map(|(k, v)| ((*k).into(), (*v).into())).collect();
        move |k: &str| map.get(k).cloned()
    }

    fn fs_of(paths: &[&str]) -> impl Fn(&Path) -> bool {
        let set: HashSet<PathBuf> = paths.iter().map(PathBuf::from).collect();
        move |p: &Path| set.contains(p)
    }

    #[test]
    fn windows_defaults_to_powershell_51_and_offers_pwsh_when_installed() {
        let env = env_of(&[("SystemRoot", "C:\\Windows"), ("ProgramFiles", "C:\\Program Files")]);
        let pwsh_path = PathBuf::from("C:\\Program Files").join("PowerShell").join("7").join("pwsh.exe");
        let pwsh_str = pwsh_path.to_string_lossy().into_owned();
        let exists = fs_of(&[pwsh_str.as_str()]);
        let no_path = |_: &[&str]| None;

        let choices = candidates_for(HostOs::Windows, &env, &exists, &no_path);
        let ids: Vec<&str> = choices.iter().map(|c| c.id.as_str()).collect();
        assert_eq!(ids, vec!["powershell", "pwsh"]);

        let def = resolve_shell_with(HostOs::Windows, None, vec![], &env, &exists, &no_path);
        assert_eq!(def.id, "powershell");
        assert_eq!(def.label, "Windows PowerShell");
        assert!(def.launcher.program.to_string_lossy().ends_with("powershell.exe"));
        assert_eq!(def.launcher.prefix_args, vec!["-NoLogo"]);

        let pwsh = resolve_shell_with(HostOs::Windows, Some("pwsh"), vec![("A".into(), "1".into())], &env, &exists, &no_path);
        assert_eq!(pwsh.id, "pwsh");
        assert_eq!(pwsh.label, "PowerShell 7 (pwsh)");
        assert!(pwsh.launcher.program.to_string_lossy().ends_with("pwsh.exe"));
        assert_eq!(pwsh.launcher.env, vec![("A".into(), "1".into())]);
    }

    #[test]
    fn macos_uses_shell_env_then_zsh_and_offers_pwsh_when_installed() {
        let exists = fs_of(&["/bin/zsh", "/bin/bash", "/opt/homebrew/bin/pwsh", "/opt/homebrew/bin/fish"]);
        let no_path = |_: &[&str]| None;

        // $SHELL wins when it exists.
        let env_fish = env_of(&[("SHELL", "/opt/homebrew/bin/fish")]);
        let def = resolve_shell_with(HostOs::MacOs, None, vec![], &env_fish, &exists, &no_path);
        assert_eq!(def.launcher.program, PathBuf::from("/opt/homebrew/bin/fish"));
        assert_eq!(def.label, "fish");

        // Missing or unset $SHELL falls back to /bin/zsh.
        let env_bad = env_of(&[("SHELL", "/no/such/shell")]);
        let def = resolve_shell_with(HostOs::MacOs, None, vec![], &env_bad, &exists, &no_path);
        assert_eq!(def.launcher.program, PathBuf::from("/bin/zsh"));
        assert_eq!(def.label, "zsh");

        let choices = candidates_for(HostOs::MacOs, &env_bad, &exists, &no_path);
        let ids: Vec<&str> = choices.iter().map(|c| c.id.as_str()).collect();
        assert_eq!(ids, vec!["zsh", "bash", "pwsh"]);

        let pwsh = resolve_shell_with(HostOs::MacOs, Some("pwsh"), vec![], &env_bad, &exists, &no_path);
        assert_eq!(pwsh.launcher.program, PathBuf::from("/opt/homebrew/bin/pwsh"));
        assert_eq!(pwsh.launcher.prefix_args, vec!["-NoLogo"]);
    }

    #[test]
    fn linux_uses_shell_env_then_bash_and_ignores_missing_shells() {
        let exists = fs_of(&["/bin/bash", "/usr/bin/zsh"]);
        let no_path = |_: &[&str]| None;
        let empty_env = env_of(&[]);

        let def = resolve_shell_with(HostOs::Linux, None, vec![], &empty_env, &exists, &no_path);
        assert_eq!(def.launcher.program, PathBuf::from("/bin/bash"));
        assert_eq!(def.label, "bash");

        let choices = candidates_for(HostOs::Linux, &empty_env, &exists, &no_path);
        let ids: Vec<&str> = choices.iter().map(|c| c.id.as_str()).collect();
        assert_eq!(ids, vec!["bash", "zsh"]);

        let zsh = resolve_shell_with(HostOs::Linux, Some("zsh"), vec![], &empty_env, &exists, &no_path);
        assert_eq!(zsh.launcher.program, PathBuf::from("/usr/bin/zsh"));
        assert!(zsh.launcher.prefix_args.is_empty());
    }

    #[test]
    fn stale_default_shell_falls_back_to_platform_default() {
        let exists = fs_of(&["/bin/zsh"]);
        let no_path = |_: &[&str]| None;
        let empty_env = env_of(&[]);

        // Settings copied from Windows ("powershell") or uninstalled ("pwsh") still open a working shell on macOS.
        let got = resolve_shell_with(HostOs::MacOs, Some("powershell"), vec![], &empty_env, &exists, &no_path);
        assert_eq!(got.launcher.program, PathBuf::from("/bin/zsh"));
        let got = resolve_shell_with(HostOs::MacOs, Some("pwsh"), vec![], &empty_env, &exists, &no_path);
        assert_eq!(got.launcher.program, PathBuf::from("/bin/zsh"));
    }
}
