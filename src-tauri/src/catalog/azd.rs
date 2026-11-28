use std::path::PathBuf;

use super::adapter::{run_capture, CliAdapter, DumpResult, Launcher};
use super::help_walk::{walk, HelpDialect, HelpSpec};
use super::schema::{Cli, ParamSchema};
use crate::error::{AppError, AppResult};

fn azd_supports_json(_path: &[String], params: &[ParamSchema]) -> bool {
    params.iter().any(|p| p.name == "--output" || p.aliases.iter().any(|a| a == "-o"))
}

pub const SPEC: HelpSpec = HelpSpec {
    cli: Cli::Azd,
    dialect: HelpDialect::Cobra,
    depth_cap: 5,
    skip_subcommands: &["help", "completion", "__complete", "__completeNoDesc"],
    supports_json: azd_supports_json,
};

pub struct AzdAdapter;

impl AzdAdapter {
    pub fn new() -> Self {
        AzdAdapter
    }
}

impl Default for AzdAdapter {
    fn default() -> Self {
        Self::new()
    }
}

/// Parses `azd version 1.11.0 (commit ...)` into `"1.11.0"`.
pub fn parse_version(text: &str) -> Option<String> {
    let line = text.lines().find(|l| !l.trim().is_empty())?.trim();
    let rest = line.strip_prefix("azd version").unwrap_or(line).trim();
    rest.split_whitespace().next().filter(|s| !s.is_empty()).map(String::from)
}

#[cfg(windows)]
fn extra_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Some(local) = dirs::data_local_dir() {
        dirs.push(local.join("Programs").join("Azure Dev CLI"));
    }
    if let Ok(pf) = std::env::var("ProgramFiles") {
        dirs.push(PathBuf::from(pf).join("Azure Dev CLI"));
    }
    dirs
}

#[cfg(not(windows))]
fn extra_dirs() -> Vec<PathBuf> {
    let mut dirs = vec![
        PathBuf::from("/opt/homebrew/bin"),
        PathBuf::from("/usr/local/bin"),
        PathBuf::from("/usr/bin"),
    ];
    if let Some(home) = dirs::home_dir() {
        dirs.push(home.join(".local").join("bin"));
    }
    dirs
}

impl CliAdapter for AzdAdapter {
    fn cli(&self) -> Cli {
        Cli::Azd
    }

    fn locate(&self) -> Option<Launcher> {
        let names: &[&str] = if cfg!(windows) { &["azd.exe"] } else { &["azd"] };
        crate::paths::find_on_path_or(names, &extra_dirs()).map(|program| Launcher { program, prefix_args: vec![], env: vec![] })
    }

    fn version(&self, launcher: &Launcher) -> AppResult<String> {
        let (code, out, err) = run_capture(&launcher.program, &["version".into()], &launcher.env)?;
        if code != 0 {
            return Err(AppError::Process(format!("could not read the azd version: {}", err.trim())));
        }
        parse_version(&out).ok_or_else(|| AppError::Process("could not read the azd version".into()))
    }

    fn dump(&self, launcher: &Launcher, version: &str) -> AppResult<DumpResult> {
        let run = |path: &[String]| -> AppResult<String> {
            let mut args: Vec<String> = path.to_vec();
            args.push("--help".into());
            let (code, out, err) = run_capture(&launcher.program, &args, &launcher.env)?;
            if code != 0 && out.trim().is_empty() {
                return Err(AppError::Process(err.trim().to_string()));
            }
            Ok(if out.trim().is_empty() { err } else { out })
        };
        Ok(walk(&SPEC, &run, version))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::catalog::schema::{GeneratedFrom, ParamType};
    use crate::paths::fixtures_dir;
    use std::collections::HashMap;

    #[test]
    fn parses_azd_version() {
        assert_eq!(parse_version("azd version 1.11.0 (commit abcdef12)\n").as_deref(), Some("1.11.0"));
        assert_eq!(parse_version(""), None);
    }

    #[test]
    fn walks_azd_help_fixtures() {
        let dir = fixtures_dir().join("catalog");
        let mut pages: HashMap<String, String> = HashMap::new();
        pages.insert("".into(), std::fs::read_to_string(dir.join("azd-help-root.txt")).unwrap());
        pages.insert("env".into(), std::fs::read_to_string(dir.join("azd-help-env.txt")).unwrap());
        pages.insert("env set".into(), std::fs::read_to_string(dir.join("azd-help-env-set.txt")).unwrap());
        pages.insert("env list".into(), "Flags:\n  -o, --output string   Output format.\n".into());
        pages.insert("down".into(), "Flags:\n  -e, --environment string   Environment name.\n      --force                Skip confirmation.\n".into());
        pages.insert("up".into(), "Flags:\n  -e, --environment string   Environment name.\n".into());
        pages.insert("deploy".into(), "Flags:\n  -e, --environment string   Environment name.\n".into());

        let run = |path: &[String]| -> AppResult<String> {
            pages.get(&path.join(" ")).cloned().ok_or_else(|| AppError::Process("missing".into()))
        };
        let r = walk(&SPEC, &run, "1.11.0");
        assert!(r.skipped.is_empty(), "{:?}", r.skipped);
        let set = r.commands.iter().find(|c| c.id == "azd env set").unwrap();
        assert_eq!(set.source.generated_from, GeneratedFrom::Help);
        let env = set.params.iter().find(|p| p.name == "--environment").unwrap();
        assert_eq!(env.aliases, vec!["-e"]);
        assert_eq!(env.kind, ParamType::String);
        let debug = set.params.iter().find(|p| p.name == "--debug").unwrap();
        assert_eq!(debug.kind, ParamType::Bool);
        assert_eq!(debug.group.as_deref(), Some("Global"));
        let list = r.commands.iter().find(|c| c.id == "azd env list").unwrap();
        assert!(list.supports_json_output);
    }

    #[test]
    #[ignore = "needs a real azd install; run with BRIDGE_LIVE=1 cargo test -- --ignored"]
    fn live_dump() {
        let a = AzdAdapter::new();
        let l = a.locate().expect("azd installed");
        let v = a.version(&l).unwrap();
        let r = a.dump(&l, &v).unwrap();
        assert!(r.commands.iter().any(|c| c.id == "azd up"));
    }
}
