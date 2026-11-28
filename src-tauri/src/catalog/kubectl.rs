use std::path::PathBuf;

use super::adapter::{run_capture, CliAdapter, DumpResult, Launcher};
use super::help_walk::{walk, HelpDialect, HelpSpec};
use super::schema::{Cli, ParamSchema};
use crate::error::{AppError, AppResult};

fn kubectl_supports_json(_path: &[String], params: &[ParamSchema]) -> bool {
    params.iter().any(|p| p.name == "--output" || p.aliases.iter().any(|a| a == "-o"))
}

pub const SPEC: HelpSpec = HelpSpec {
    cli: Cli::Kubectl,
    dialect: HelpDialect::Cobra,
    depth_cap: 5,
    skip_subcommands: &["help", "completion", "__complete", "__completeNoDesc", "options", "plugin"],
    supports_json: kubectl_supports_json,
};

pub struct KubectlAdapter;

impl KubectlAdapter {
    pub fn new() -> Self {
        KubectlAdapter
    }
}

impl Default for KubectlAdapter {
    fn default() -> Self {
        Self::new()
    }
}

/// Parses `kubectl version --client -o json` (`clientVersion.gitVersion`), or text fallback (`Client Version: v1.31.2`).
pub fn parse_version(text: &str) -> Option<String> {
    if let Ok(v) = serde_json::from_str::<serde_json::Value>(text) {
        if let Some(git) = v.get("clientVersion").and_then(|c| c.get("gitVersion")).and_then(|g| g.as_str()) {
            let trimmed = git.trim().trim_start_matches('v');
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    text.lines()
        .find_map(|l| l.trim().strip_prefix("Client Version:"))
        .and_then(|rest| rest.split_whitespace().next())
        .map(|s| s.trim_start_matches('v').to_string())
        .filter(|s| !s.is_empty())
}

fn extra_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Some(home) = dirs::home_dir() {
        dirs.push(home.join(".azure-kubectl"));
        #[cfg(not(windows))]
        dirs.push(home.join(".local").join("bin"));
    }
    #[cfg(not(windows))]
    {
        dirs.push(PathBuf::from("/opt/homebrew/bin"));
        dirs.push(PathBuf::from("/usr/local/bin"));
        dirs.push(PathBuf::from("/usr/bin"));
    }
    dirs
}

impl CliAdapter for KubectlAdapter {
    fn cli(&self) -> Cli {
        Cli::Kubectl
    }

    fn locate(&self) -> Option<Launcher> {
        let names: &[&str] = if cfg!(windows) { &["kubectl.exe"] } else { &["kubectl"] };
        crate::paths::find_on_path_or(names, &extra_dirs()).map(|program| Launcher { program, prefix_args: vec![], env: vec![] })
    }

    fn version(&self, launcher: &Launcher) -> AppResult<String> {
        let args: Vec<String> = ["version", "--client", "-o", "json"].iter().map(|s| s.to_string()).collect();
        let (code, out, err) = run_capture(&launcher.program, &args, &launcher.env)?;
        if code == 0 {
            if let Some(v) = parse_version(&out) {
                return Ok(v);
            }
        }
        Err(AppError::Process(format!("could not read the kubectl version: {}", err.trim())))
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
    fn parses_kubectl_version_json_and_text() {
        assert_eq!(parse_version(r#"{"clientVersion":{"gitVersion":"v1.31.2"}}"#).as_deref(), Some("1.31.2"));
        assert_eq!(parse_version("Client Version: v1.30.4\nKustomize Version: v5.0.4\n").as_deref(), Some("1.30.4"));
        assert_eq!(parse_version(""), None);
    }

    #[test]
    fn walks_kubectl_help_fixtures() {
        let dir = fixtures_dir().join("catalog");
        let mut pages: HashMap<String, String> = HashMap::new();
        pages.insert("".into(), std::fs::read_to_string(dir.join("kubectl-help-root.txt")).unwrap());
        pages.insert("get".into(), std::fs::read_to_string(dir.join("kubectl-help-get.txt")).unwrap());
        pages.insert("delete".into(), "Options:\n    -f, --filename=[]:\n        Files to delete.\n".into());
        pages.insert("drain".into(), "Options:\n    --force=false:\n        Continue even if there are pods.\n".into());
        pages.insert("cordon".into(), "Options:\n    -l, --selector='':\n        Selector.\n".into());
        pages.insert("apply".into(), "Options:\n    -f, --filename=[]:\n        Files.\n".into());
        pages.insert("scale".into(), "Options:\n    --replicas=0:\n        Replicas.\n".into());
        pages.insert("replace".into(), "Options:\n    --force=false:\n        Force delete and re-create.\n".into());
        pages.insert("create".into(), "Available Commands:\n  secret   Create a secret\n".into());
        pages.insert("create secret".into(), "Available Commands:\n  generic   Create a generic secret\n".into());
        pages.insert("create secret generic".into(), "Options:\n    --from-literal=[]:\n        Specify a key and literal value.\n".into());
        pages.insert("rollout".into(), "Available Commands:\n  restart   Restart a resource\n".into());
        pages.insert("rollout restart".into(), "Options:\n    -n, --namespace='':\n        Namespace.\n".into());
        pages.insert("config".into(), "Available Commands:\n  use-context   Set the current-context\n".into());
        pages.insert("config use-context".into(), "Options:\n    --kubeconfig='':\n        Path.\n".into());

        let run = |path: &[String]| -> AppResult<String> {
            pages.get(&path.join(" ")).cloned().ok_or_else(|| AppError::Process("missing".into()))
        };
        let r = walk(&SPEC, &run, "1.31.2");
        assert!(r.skipped.is_empty(), "{:?}", r.skipped);

        let get = r.commands.iter().find(|c| c.id == "kubectl get").unwrap();
        assert!(get.supports_json_output);
        assert_eq!(get.risk, Risk::Low);
        let all_ns = get.params.iter().find(|p| p.name == "--all-namespaces").unwrap();
        assert_eq!(all_ns.kind, ParamType::Bool);
        assert_eq!(all_ns.aliases, vec!["-A"]);
        let ns = get.params.iter().find(|p| p.name == "--namespace").unwrap();
        assert_eq!(ns.aliases, vec!["-n"]);
        assert_eq!(ns.kind, ParamType::String);

        assert_eq!(r.commands.iter().find(|c| c.id == "kubectl delete").unwrap().risk, Risk::High);
        assert_eq!(r.commands.iter().find(|c| c.id == "kubectl drain").unwrap().risk, Risk::High);
        assert_eq!(r.commands.iter().find(|c| c.id == "kubectl cordon").unwrap().risk, Risk::High);
        assert_eq!(r.commands.iter().find(|c| c.id == "kubectl apply").unwrap().risk, Risk::Medium);
        assert_eq!(r.commands.iter().find(|c| c.id == "kubectl scale").unwrap().risk, Risk::Medium);

        let sec = r.commands.iter().find(|c| c.id == "kubectl create secret generic").unwrap();
        assert_eq!(sec.params.iter().find(|p| p.name == "--from-literal").unwrap().secret, Some(true));
    }

    #[test]
    #[ignore = "needs a real kubectl install; run with BRIDGE_LIVE=1 cargo test -- --ignored"]
    fn live_dump() {
        let a = KubectlAdapter::new();
        let l = a.locate().expect("kubectl installed");
        let v = a.version(&l).unwrap();
        let r = a.dump(&l, &v).unwrap();
        assert!(r.commands.iter().any(|c| c.id == "kubectl get"));
    }
}
