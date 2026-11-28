use std::collections::HashMap;
use std::path::Path;

use serde::Deserialize;

use super::schema::{CommandSchema, ParamType, ResultField, Risk};
use crate::error::AppResult;

#[derive(Deserialize, Default, Debug)]
pub struct OverlayFile {
    #[serde(default)]
    pub commands: HashMap<String, CommandOverlay>,
}

#[derive(Deserialize, Default, Debug)]
pub struct CommandOverlay {
    pub summary: Option<String>,
    pub description: Option<String>,
    pub risk: Option<Risk>,
    /// Fields of the JSON result worth keeping for later runbook steps.
    #[serde(rename = "resultFields")]
    pub result_fields: Option<Vec<ResultField>>,
    #[serde(default)]
    pub params: HashMap<String, ParamOverlay>,
}

#[derive(Deserialize, Default, Debug)]
pub struct ParamOverlay {
    #[serde(rename = "type")]
    pub kind: Option<ParamType>,
    pub secret: Option<bool>,
    pub help: Option<String>,
    pub group: Option<String>,
    /// A resolver id, chosen explicitly. Kept only when that resolver is loaded (see `resolvers::assign`).
    pub resolver: Option<String>,
}

/// Every `*.yaml` in `dir`, sorted by name, as (file name, parsed overlay). Fails on any malformed file.
pub fn load_dir(dir: &Path) -> AppResult<Vec<(String, OverlayFile)>> {
    let Ok(entries) = std::fs::read_dir(dir) else { return Ok(vec![]) };
    let mut paths: Vec<_> = entries
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.extension().and_then(|e| e.to_str()) == Some("yaml"))
        .collect();
    paths.sort();
    let mut out = Vec::new();
    for path in paths {
        let parsed: OverlayFile = serde_yaml::from_str(&std::fs::read_to_string(&path)?)?;
        let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        out.push((name, parsed));
    }
    Ok(out)
}

/// Runtime loader: sorted by name, skips and logs individual malformed overlay files instead of
/// dropping all overlays across all CLIs.
pub fn load_dir_lenient(dir: &Path) -> Vec<(String, OverlayFile)> {
    let Ok(entries) = std::fs::read_dir(dir) else { return vec![] };
    let mut paths: Vec<_> = entries
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.extension().and_then(|e| e.to_str()) == Some("yaml"))
        .collect();
    paths.sort();
    let mut out = Vec::new();
    for path in paths {
        let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        match std::fs::read_to_string(&path).map_err(|e| e.to_string()).and_then(|s| serde_yaml::from_str::<OverlayFile>(&s).map_err(|e| e.to_string())) {
            Ok(parsed) => out.push((name, parsed)),
            Err(err) => eprintln!("Overlay skipped ({name}): {err}"),
        }
    }
    out
}

pub fn apply(commands: &mut [CommandSchema], overlays: &[(String, OverlayFile)]) {
    for (file, overlay) in overlays {
        for cmd in commands.iter_mut() {
            let Some(o) = overlay.commands.get(&cmd.id) else { continue };
            if let Some(s) = &o.summary {
                cmd.summary = s.clone();
            }
            if let Some(d) = &o.description {
                cmd.description = Some(d.clone());
            }
            if let Some(r) = o.risk {
                cmd.risk = r;
            }
            if let Some(f) = &o.result_fields {
                cmd.result_fields = f.clone();
            }
            for p in cmd.params.iter_mut() {
                let Some(po) = o.params.get(&p.name) else { continue };
                if let Some(k) = po.kind {
                    p.kind = k;
                }
                if let Some(s) = po.secret {
                    p.secret = Some(s);
                }
                if let Some(h) = &po.help {
                    p.help = h.clone();
                }
                if let Some(g) = &po.group {
                    p.group = Some(g.clone());
                }
                if let Some(r) = &po.resolver {
                    p.resolver = Some(r.clone());
                }
            }
            cmd.source.overlay = Some(file.clone());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::paths::fixtures_dir;

    #[test]
    fn applies_summary_and_param_overrides() {
        let mut cmd: CommandSchema = serde_json::from_str(
            &std::fs::read_to_string(fixtures_dir().join("catalog").join("keyvault-secret-set.json")).unwrap(),
        )
        .unwrap();
        let yaml = r#"
commands:
  "az keyvault secret set":
    summary: Save a secret.
    risk: high
    params:
      "--tags": { type: string, group: Tags }
"#;
        let overlay: OverlayFile = serde_yaml::from_str(yaml).unwrap();
        apply(std::slice::from_mut(&mut cmd), &[("az.yaml".into(), overlay)]);
        assert_eq!(cmd.summary, "Save a secret.");
        assert_eq!(cmd.risk, Risk::High);
        let tags = cmd.params.iter().find(|p| p.name == "--tags").unwrap();
        assert_eq!(tags.kind, ParamType::String);
        assert_eq!(tags.group.as_deref(), Some("Tags"));
        assert_eq!(cmd.source.overlay.as_deref(), Some("az.yaml"));
    }

    #[test]
    fn repo_overlays_parse() {
        let dir = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..").join("catalog").join("overlays");
        assert!(load_dir(&dir).unwrap().len() >= 2);
    }

    #[test]
    fn an_overlay_can_name_a_resolver() {
        let mut cmd: CommandSchema = serde_json::from_str(
            &std::fs::read_to_string(fixtures_dir().join("catalog").join("keyvault-secret-set.json")).unwrap(),
        )
        .unwrap();
        let yaml = r#"
commands:
  "az keyvault secret set":
    params:
      "--vault-name": { resolver: keyvault-name }
"#;
        let overlay: OverlayFile = serde_yaml::from_str(yaml).unwrap();
        apply(std::slice::from_mut(&mut cmd), &[("az.yaml".into(), overlay)]);
        let p = cmd.params.iter().find(|p| p.name == "--vault-name").unwrap();
        assert_eq!(p.resolver.as_deref(), Some("keyvault-name"));
    }

    #[test]
    fn an_overlay_can_list_result_fields() {
        let mut cmd: CommandSchema = serde_json::from_str(
            &std::fs::read_to_string(fixtures_dir().join("catalog").join("pac-admin-create.json")).unwrap(),
        )
        .unwrap();
        cmd.result_fields.clear();
        let yaml = r#"
commands:
  "pac admin create":
    resultFields:
      - { name: EnvironmentId, label: Environment ID }
"#;
        let overlay: OverlayFile = serde_yaml::from_str(yaml).unwrap();
        apply(std::slice::from_mut(&mut cmd), &[("pac.yaml".into(), overlay)]);
        assert_eq!(cmd.result_fields.len(), 1);
        assert_eq!(cmd.result_fields[0].name, "EnvironmentId");
    }

    #[test]
    fn repo_overlays_name_the_curated_fields() {
        let dir = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..").join("catalog").join("overlays");
        let files = load_dir(&dir).unwrap();
        let count = |file: &str, id: &str| {
            files
                .iter()
                .find(|(n, _)| n == file)
                .and_then(|(_, o)| o.commands.get(id))
                .and_then(|c| c.result_fields.as_ref())
                .map(Vec::len)
        };
        assert_eq!(count("pac.yaml", "pac admin create"), Some(2));
        assert_eq!(count("az.yaml", "az ad group member list"), Some(1));
    }
}
