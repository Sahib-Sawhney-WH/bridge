use std::path::PathBuf;

use serde::Deserialize;

use super::adapter::{run_capture, CliAdapter, DumpResult, Launcher};
use super::risk::risk_for_verb;
use super::schema::{Cli, CommandSchema, Example, GeneratedFrom, ParamSchema, ParamType, Source, Status};
use crate::error::{AppError, AppResult};
use crate::paths::find_on_path;
use crate::redact::is_secret_flag;

#[derive(Deserialize)]
pub struct RawDump {
    pub commands: Vec<RawCommand>,
    #[serde(default)]
    pub skipped: Vec<String>,
}

#[derive(Deserialize)]
pub struct RawCommand {
    pub name: String,
    pub summary: Option<String>,
    pub description: Option<String>,
    #[serde(default)]
    pub examples: Vec<Example>,
    #[serde(default)]
    pub preview: bool,
    #[serde(default)]
    pub experimental: bool,
    #[serde(default)]
    pub deprecated: bool,
    #[serde(default)]
    pub args: Vec<RawArg>,
}

#[derive(Deserialize)]
pub struct RawArg {
    pub options: Vec<String>,
    #[serde(default)]
    pub required: bool,
    pub choices: Option<Vec<String>>,
    pub default: Option<serde_json::Value>,
    #[serde(default)]
    pub help: String,
    pub nargs: Option<String>,
    pub action: Option<String>,
    pub type_name: Option<String>,
    pub group: Option<String>,
}

pub struct AzAdapter {
    script: PathBuf,
}

impl AzAdapter {
    pub fn new(script: PathBuf) -> Self {
        AzAdapter { script }
    }
}

const INSTALL_DIRS: [&str; 2] = [
    r"C:\Program Files\Microsoft SDKs\Azure\CLI2",
    r"C:\Program Files (x86)\Microsoft SDKs\Azure\CLI2",
];

impl CliAdapter for AzAdapter {
    fn cli(&self) -> Cli {
        Cli::Az
    }

    fn locate(&self) -> Option<Launcher> {
        // az.cmd lives in <CLI2>\wbin and runs "<CLI2>\python.exe -IBm azure.cli %*".
        let from_path = find_on_path(&["az.cmd"])
            .and_then(|cmd| cmd.parent()?.parent().map(|dir| dir.join("python.exe")));
        from_path
            .into_iter()
            .chain(INSTALL_DIRS.iter().map(|d| PathBuf::from(d).join("python.exe")))
            .find(|p| p.is_file())
            .map(|python| Launcher {
                program: python,
                prefix_args: vec!["-IBm".into(), "azure.cli".into()],
                env: vec![("AZ_INSTALLER".into(), "MSI".into())],
            })
    }

    fn version(&self, launcher: &Launcher) -> AppResult<String> {
        let args = ["-I", "-c", "import azure.cli.core as c; print(c.__version__)"].map(String::from);
        let (code, out, err) = run_capture(&launcher.program, &args, &launcher.env)?;
        let version = out.trim().to_string();
        if code != 0 || version.is_empty() {
            return Err(AppError::Process(format!("could not read the az version: {}", err.trim())));
        }
        Ok(version)
    }

    fn dump(&self, launcher: &Launcher, version: &str) -> AppResult<DumpResult> {
        let args = vec!["-I".to_string(), self.script.to_string_lossy().into_owned()];
        let (code, out, err) = run_capture(&launcher.program, &args, &launcher.env)?;
        if code != 0 {
            let last = err.lines().last().unwrap_or("unknown error");
            return Err(AppError::Process(format!("az catalog dump failed: {last}")));
        }
        let raw: RawDump = serde_json::from_str(&out)?;
        Ok(map_dump(raw, version))
    }
}

pub fn map_dump(raw: RawDump, version: &str) -> DumpResult {
    let commands = raw.commands.into_iter().map(|c| map_command(c, version)).collect();
    DumpResult { commands, skipped: raw.skipped }
}

fn map_command(raw: RawCommand, version: &str) -> CommandSchema {
    let path: Vec<String> = raw.name.split(' ').map(String::from).collect();
    let verb = path.last().cloned().unwrap_or_default();
    let status = if raw.deprecated {
        Status::Deprecated
    } else if raw.preview {
        Status::Preview
    } else if raw.experimental {
        Status::Experimental
    } else {
        Status::Ga
    };
    let params = raw.args.iter().map(|a| map_arg(a, &path)).collect();
    CommandSchema {
        id: format!("az {}", raw.name),
        cli: Cli::Az,
        summary: raw.summary.unwrap_or_else(|| raw.name.clone()),
        description: raw.description,
        examples: raw.examples,
        risk: risk_for_verb(&verb),
        status: Some(status),
        supports_json_output: true,
        result_fields: vec![],
        params,
        source: Source { generated_from: GeneratedFrom::Knack, cli_version: version.to_string(), overlay: None },
        path,
    }
}

fn map_arg(a: &RawArg, path: &[String]) -> ParamSchema {
    let long: Vec<&String> = a.options.iter().filter(|o| o.starts_with("--")).collect();
    let name = long
        .iter()
        .max_by_key(|o| o.len())
        .map(|o| o.to_string())
        .unwrap_or_else(|| a.options.first().cloned().unwrap_or_default());
    let aliases = a.options.iter().filter(|o| **o != name).cloned().collect();
    let kind = param_type(a);
    let secret = a.options.iter().any(|o| is_secret_flag(o, path));
    ParamSchema {
        name,
        aliases,
        kind,
        required: a.required,
        default: if kind == ParamType::Bool { None } else { a.default.clone().filter(|d| !d.is_null()) },
        choices: a.choices.clone().filter(|c| !c.is_empty()),
        help: a.help.clone(),
        secret: secret.then_some(true),
        resolver: None,
        group: a.group.clone(),
    }
}

fn param_type(a: &RawArg) -> ParamType {
    let action = a.action.as_deref().unwrap_or("");
    if action.contains("store_true") || action.contains("store_false") {
        ParamType::Bool
    } else if a.choices.as_ref().is_some_and(|c| !c.is_empty()) {
        ParamType::Enum
    } else if matches!(a.nargs.as_deref(), Some("+") | Some("*")) {
        ParamType::List
    } else if a.type_name.as_deref() == Some("int") {
        ParamType::Int
    } else if a.options.iter().any(|o| o == "--file" || o.ends_with("-file")) {
        ParamType::File
    } else {
        ParamType::String
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::catalog::schema::Risk;
    use crate::paths::fixtures_dir;

    fn sample() -> DumpResult {
        let text = std::fs::read_to_string(fixtures_dir().join("catalog").join("az-raw-sample.json")).unwrap();
        map_dump(serde_json::from_str(&text).unwrap(), "2.81.0")
    }

    fn find<'a>(r: &'a DumpResult, id: &str) -> &'a CommandSchema {
        r.commands.iter().find(|c| c.id == id).unwrap()
    }

    #[test]
    fn maps_to_the_shared_fixture() {
        let r = sample();
        let expected: CommandSchema = serde_json::from_str(
            &std::fs::read_to_string(fixtures_dir().join("catalog").join("keyvault-secret-set.json")).unwrap(),
        )
        .unwrap();
        let mut got = find(&r, "az keyvault secret set").clone();
        // The raw sample also has --file; the shared fixture has --expires instead.
        got.params.retain(|p| p.name != "--file");
        let mut want = expected.clone();
        want.params.retain(|p| p.name != "--expires");
        assert_eq!(got, want);
    }

    #[test]
    fn infers_types_risk_and_status() {
        let r = sample();
        let del = find(&r, "az group delete");
        assert_eq!(del.risk, Risk::High);
        assert_eq!(del.params[0].name, "--resource-group");
        assert_eq!(del.params[0].aliases, vec!["--name", "-n", "-g"]);
        assert_eq!(del.params[1].kind, ParamType::Bool);
        assert_eq!(del.params[1].default, None);
        assert_eq!(del.params[2].kind, ParamType::Enum);
        let vm = find(&r, "az vm list");
        assert_eq!(vm.status, Some(Status::Preview));
        assert_eq!(vm.params[0].kind, ParamType::Int);
        let kv = find(&r, "az keyvault secret set");
        assert_eq!(kv.params.iter().find(|p| p.name == "--file").unwrap().kind, ParamType::File);
        assert_eq!(kv.params.iter().find(|p| p.name == "--tags").unwrap().kind, ParamType::List);
        assert_eq!(r.skipped.len(), 1);
    }

    #[test]
    #[ignore = "needs a real az install; run with BRIDGE_LIVE=1 cargo test -- --ignored"]
    fn live_dump() {
        let script = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("scripts").join("az_dump_commands.py");
        let adapter = AzAdapter::new(script);
        let launcher = adapter.locate().expect("az installed");
        let version = adapter.version(&launcher).unwrap();
        let r = adapter.dump(&launcher, &version).unwrap();
        assert!(r.commands.len() > 3000);
        let kv = r.commands.iter().find(|c| c.id == "az keyvault secret set").unwrap();
        assert!(kv.summary.to_lowercase().contains("secret"));
        assert!(kv.params.iter().any(|p| p.name == "--vault-name" && p.required));
    }
}
