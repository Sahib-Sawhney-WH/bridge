use std::path::PathBuf;

use super::adapter::{run_capture, CliAdapter, DumpResult, Launcher};
use super::help_walk::{walk, HelpDialect, HelpSpec};
use super::schema::Cli;
use crate::error::{AppError, AppResult};

pub const SPEC: HelpSpec = HelpSpec {
    cli: Cli::Func,
    dialect: HelpDialect::Func,
    depth_cap: 5,
    skip_subcommands: &["help"],
    supports_json: |_, _| false,
};

pub struct FuncAdapter;

impl FuncAdapter {
    pub fn new() -> Self {
        FuncAdapter
    }
}

impl Default for FuncAdapter {
    fn default() -> Self {
        Self::new()
    }
}

pub fn parse_version(text: &str) -> Option<String> {
    text.lines().map(str::trim).find(|l| !l.is_empty()).map(String::from)
}

#[cfg(windows)]
fn extra_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Ok(pf) = std::env::var("ProgramFiles") {
        dirs.push(PathBuf::from(pf).join("Microsoft").join("Azure Functions Core Tools"));
    }
    if let Some(roaming) = dirs::config_dir() {
        dirs.push(roaming.join("npm"));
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

impl CliAdapter for FuncAdapter {
    fn cli(&self) -> Cli {
        Cli::Func
    }

    fn locate(&self) -> Option<Launcher> {
        let names: &[&str] = if cfg!(windows) { &["func.exe", "func.cmd"] } else { &["func"] };
        crate::paths::find_on_path_or(names, &extra_dirs()).map(|program| {
            // Unwrap npm's func.cmd shim to the underlying func.exe when present so we never route
            // user argv through cmd.exe.
            let resolved = if program.extension().is_some_and(|e| e.eq_ignore_ascii_case("cmd")) {
                program
                    .parent()
                    .map(|dir| dir.join("node_modules").join("azure-functions-core-tools").join("bin").join("func.exe"))
                    .filter(|p| p.is_file())
                    .unwrap_or(program)
            } else {
                program
            };
            Launcher { program: resolved, prefix_args: vec![], env: vec![] }
        })
    }

    fn version(&self, launcher: &Launcher) -> AppResult<String> {
        let (code, out, err) = run_capture(&launcher.program, &["--version".into()], &launcher.env)?;
        if code != 0 {
            return Err(AppError::Process(format!("could not read the func version: {}", err.trim())));
        }
        parse_version(&out).ok_or_else(|| AppError::Process("could not read the func version".into()))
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
    use crate::catalog::schema::{ParamType, Risk};
    use crate::paths::fixtures_dir;
    use std::collections::HashMap;

    #[test]
    fn parses_func_version() {
        assert_eq!(parse_version("4.0.6280\r\n").as_deref(), Some("4.0.6280"));
        assert_eq!(parse_version("  \n"), None);
    }

    #[test]
    fn walks_func_help_fixtures() {
        let dir = fixtures_dir().join("catalog");
        let mut pages: HashMap<String, String> = HashMap::new();
        pages.insert("".into(), std::fs::read_to_string(dir.join("func-help-root.txt")).unwrap());
        pages.insert("azure".into(), std::fs::read_to_string(dir.join("func-help-azure.txt")).unwrap());
        pages.insert("azure functionapp".into(), "Actions:\n  publish   Publish the local functions project to Azure\n".into());
        pages.insert("azure functionapp publish".into(), std::fs::read_to_string(dir.join("func-help-publish.txt")).unwrap());
        pages.insert("init".into(), "Options:\n  --worker-runtime   Runtime language\n".into());
        pages.insert("start".into(), "Options:\n  --port [-p]        Local port\n".into());

        let run = |path: &[String]| -> AppResult<String> {
            pages.get(&path.join(" ")).cloned().ok_or_else(|| AppError::Process("missing".into()))
        };
        let r = walk(&SPEC, &run, "4.0.6280");
        assert!(r.skipped.is_empty(), "{:?}", r.skipped);
        let pub_cmd = r.commands.iter().find(|c| c.id == "func azure functionapp publish").unwrap();
        assert_eq!(pub_cmd.risk, Risk::Medium);
        let slot = pub_cmd.params.iter().find(|p| p.name == "--slot").unwrap();
        assert_eq!(slot.aliases, vec!["-s"]);
        assert_eq!(slot.kind, ParamType::String);
        let force = pub_cmd.params.iter().find(|p| p.name == "--force").unwrap();
        assert_eq!(force.kind, ParamType::Bool);
        let start = r.commands.iter().find(|c| c.id == "func start").unwrap();
        assert_eq!(start.params.iter().find(|p| p.name == "--port").unwrap().kind, ParamType::Int);
    }

    #[test]
    #[ignore = "needs a real func install; run with BRIDGE_LIVE=1 cargo test -- --ignored"]
    fn live_dump() {
        let a = FuncAdapter::new();
        let l = a.locate().expect("func installed");
        let v = a.version(&l).unwrap();
        let r = a.dump(&l, &v).unwrap();
        assert!(r.commands.iter().any(|c| c.id == "func start"));
    }
}
