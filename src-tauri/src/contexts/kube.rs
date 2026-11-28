use serde::Deserialize;

use super::{KubeContext, KubeState};
use crate::catalog::adapter::{run_capture, Launcher};
use crate::error::{AppError, AppResult};

#[derive(Deserialize)]
struct RawKubeConfig {
    #[serde(rename = "current-context", default)]
    current_context: String,
    #[serde(default)]
    contexts: Vec<RawNamedContext>,
}

#[derive(Deserialize)]
struct RawNamedContext {
    name: String,
    #[serde(default)]
    context: RawContextFields,
}

#[derive(Deserialize, Default)]
struct RawContextFields {
    cluster: Option<String>,
    namespace: Option<String>,
}

/// Parses `kubectl config view -o json` into `(current_context, contexts)`.
pub fn parse_kubeconfig_json(json: &str) -> (Option<String>, Vec<KubeContext>) {
    let Ok(cfg) = serde_json::from_str::<RawKubeConfig>(json) else {
        return (None, vec![]);
    };
    let current = Some(cfg.current_context.trim().to_string()).filter(|s| !s.is_empty());
    let contexts = cfg
        .contexts
        .into_iter()
        .filter(|c| !c.name.trim().is_empty())
        .map(|c| {
            let is_current = current.as_deref() == Some(c.name.as_str());
            KubeContext {
                name: c.name,
                cluster: c.context.cluster.filter(|s| !s.trim().is_empty()),
                namespace: c.context.namespace.filter(|s| !s.trim().is_empty()),
                current: is_current,
            }
        })
        .collect();
    (current, contexts)
}

fn kubectl(launcher: &Launcher, args: &[&str]) -> AppResult<(i32, String, String)> {
    let mut full = launcher.prefix_args.clone();
    full.extend(args.iter().map(|s| s.to_string()));
    run_capture(&launcher.program, &full, &launcher.env)
}

pub fn state(launcher: Option<&Launcher>) -> KubeState {
    let Some(l) = launcher else {
        return KubeState::Missing;
    };
    let Ok((0, out, _)) = kubectl(l, &["config", "view", "-o", "json"]) else {
        return KubeState::NoContext;
    };
    let (Some(current), contexts) = parse_kubeconfig_json(&out) else {
        return KubeState::NoContext;
    };
    let found = contexts.into_iter().find(|c| c.name == current);
    KubeState::Active {
        context: current,
        cluster: found.as_ref().and_then(|c| c.cluster.clone()),
        namespace: found.and_then(|c| c.namespace),
    }
}

pub fn list(launcher: &Launcher) -> AppResult<Vec<KubeContext>> {
    let (code, out, err) = kubectl(launcher, &["config", "view", "-o", "json"])?;
    if code != 0 {
        return Err(AppError::Process(crate::redact::redact_text(err.trim())));
    }
    Ok(parse_kubeconfig_json(&out).1)
}

pub fn use_context(launcher: &Launcher, name: &str) -> AppResult<()> {
    let name = name.trim();
    if name.is_empty() || name.starts_with('-') {
        return Err(AppError::Invalid("Choose a Kubernetes context.".into()));
    }
    let (code, out, err) = kubectl(launcher, &["config", "use-context", "--", name])?;
    if code != 0 {
        let msg = if err.trim().is_empty() { out } else { err };
        return Err(AppError::Process(crate::redact::redact_text(msg.trim())));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::paths::fixtures_dir;

    #[test]
    fn parses_kubeconfig_view_fixture() {
        let json = std::fs::read_to_string(fixtures_dir().join("contexts").join("kubectl-config-view.json")).unwrap();
        let (cur, list) = parse_kubeconfig_json(&json);
        assert_eq!(cur.as_deref(), Some("aks-northwind-prod"));
        assert_eq!(list.len(), 2);
        assert!(list[0].current);
        assert_eq!(list[0].cluster.as_deref(), Some("northwind-prod-aks"));
        assert_eq!(list[0].namespace.as_deref(), Some("apps"));
        assert!(!list[1].current);
    }

    #[test]
    fn empty_or_invalid_kubeconfig_yields_no_context() {
        assert_eq!(parse_kubeconfig_json("{}"), (None, vec![]));
        assert_eq!(parse_kubeconfig_json("not json"), (None, vec![]));
        assert_eq!(state(None), KubeState::Missing);
    }
}
