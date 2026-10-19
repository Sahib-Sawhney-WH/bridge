use std::collections::HashMap;
use std::path::Path;

use serde::Deserialize;

use super::schema::{CommandSchema, ParamType, Risk};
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

/// Every `*.yaml` in `dir`, as (file name, parsed overlay). A missing dir is not an error.
pub fn load_dir(dir: &Path) -> AppResult<Vec<(String, OverlayFile)>> {
    let Ok(entries) = std::fs::read_dir(dir) else { return Ok(vec![]) };
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) == Some("yaml") {
            let parsed: OverlayFile = serde_yaml::from_str(&std::fs::read_to_string(&path)?)?;
            out.push((entry.file_name().to_string_lossy().into_owned(), parsed));
        }
    }
    Ok(out)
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
}
