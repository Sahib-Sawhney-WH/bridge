//! Live dropdowns: declarative list commands (`resolvers/*.yaml`) that fill a field's options.
//! Resolvers only list. One whose argv isn't low risk is refused at load, and again before it runs.
//! Nothing here logs argv or output.
pub mod parse;

use std::collections::BTreeMap;
use std::path::Path;

use serde::Deserialize;

use crate::catalog::schema::{Cli, CommandSchema, ParamType, Risk};
pub use parse::{ParseMode, ResolverOption};

#[derive(Clone, Debug, PartialEq)]
pub struct Resolver {
    pub id: String,
    pub cli: Cli,
    /// Flags (names or aliases) this resolver fills, e.g. `--resource-group`, `-g`.
    pub params: Vec<String>,
    pub argv: Vec<String>,
    pub parse: ParseMode,
    /// Dot path (json) or column header (table). Always set for json and table.
    pub value: Option<String>,
    pub label: Option<String>,
    /// Command-id prefixes ("az webapp show"). Empty matches every command of `cli`.
    pub scope: Vec<String>,
}

#[derive(Debug, Default)]
pub struct Loaded {
    pub resolvers: Vec<Resolver>,
    /// "file: id: reason" per skipped resolver, or "file: error" per unreadable file.
    pub skipped: Vec<String>,
}

#[derive(Deserialize)]
struct RawFile {
    #[serde(default)]
    resolvers: BTreeMap<String, serde_yaml::Value>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RawResolver {
    params: Vec<String>,
    cli: String,
    argv: Vec<String>,
    parse: String,
    value: Option<String>,
    label: Option<String>,
    #[serde(default)]
    scope: Vec<String>,
}

/// The resolvers for `cli` from every `*.yaml` in `dir`, in file-name order. `catalog_risk` is the
/// installed catalog's risk by command id (overlays applied). A missing dir loads nothing.
pub fn load_dir(dir: &Path, cli: Cli, catalog_risk: impl Fn(&str) -> Option<Risk>) -> Loaded {
    let mut out = Loaded::default();
    let Ok(entries) = std::fs::read_dir(dir) else { return out };
    let mut files: Vec<_> =
        entries.flatten().map(|e| e.path()).filter(|p| p.extension().and_then(|e| e.to_str()) == Some("yaml")).collect();
    files.sort();
    for path in files {
        let file = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        let raw = std::fs::read_to_string(&path)
            .map_err(|e| e.to_string())
            .and_then(|text| serde_yaml::from_str::<RawFile>(&text).map_err(|e| e.to_string()));
        let raw = match raw {
            Ok(r) => r,
            Err(e) => {
                out.skipped.push(format!("{file}: {e}"));
                continue;
            }
        };
        for (id, value) in raw.resolvers {
            match check(&id, value, cli, &catalog_risk) {
                Ok(None) => {}
                Ok(Some(_)) if out.resolvers.iter().any(|r| r.id == id) => {
                    out.skipped.push(format!("{file}: {id}: another resolver already uses this id"));
                }
                Ok(Some(r)) => out.resolvers.push(r),
                Err(reason) => out.skipped.push(format!("{file}: {id}: {reason}")),
            }
        }
    }
    out
}

/// `Ok(None)` when the resolver belongs to another CLI.
fn check(id: &str, value: serde_yaml::Value, wanted: Cli, catalog_risk: &dyn Fn(&str) -> Option<Risk>) -> Result<Option<Resolver>, String> {
    let raw: RawResolver = serde_yaml::from_value(value).map_err(|e| format!("malformed ({e})"))?;
    let cli = Cli::from_program(&raw.cli).ok_or_else(|| format!("unknown cli \"{}\"", raw.cli))?;
    if cli != wanted {
        return Ok(None);
    }
    let parse = ParseMode::from_name(&raw.parse).ok_or_else(|| format!("unknown parse \"{}\"", raw.parse))?;
    if raw.argv.len() < 2 || raw.argv[0] != cli.program() {
        return Err(format!("argv must start with \"{}\" and a command", cli.program()));
    }
    if raw.params.is_empty() || raw.params.iter().any(|p| !p.starts_with('-')) {
        return Err("params must be flags such as \"--name\"".into());
    }
    let value = raw.value.filter(|v| !v.trim().is_empty());
    if parse != ParseMode::Lines && value.is_none() {
        return Err("missing value".into());
    }
    if let Some(s) = raw.scope.iter().find(|s| s.split_whitespace().next() != Some(cli.program())) {
        return Err(format!("scope \"{s}\" must start with \"{}\"", cli.program()));
    }
    if !crate::guardrails::path_is_clean(&raw.argv, |id| catalog_risk(id).is_some()) {
        return Err("put the command path before any flags".into());
    }
    if crate::guardrails::effective_risk(None, &raw.argv, catalog_risk) != Risk::Low {
        return Err("not a low-risk command; resolvers can only list".into());
    }
    Ok(Some(Resolver {
        id: id.to_string(),
        cli,
        params: raw.params,
        argv: raw.argv,
        parse,
        value,
        label: raw.label.filter(|l| !l.trim().is_empty()),
        scope: raw.scope,
    }))
}

/// Fills `ParamSchema.resolver` for string, non-secret params. An overlay's explicit choice is kept
/// when that resolver is loaded for the command's CLI; otherwise the most specific match wins.
/// Idempotent, so installing a catalog twice is harmless.
pub fn assign(commands: &mut [CommandSchema], resolvers: &[Resolver]) {
    for cmd in commands.iter_mut() {
        let (cli, command_id) = (cmd.cli, cmd.id.clone());
        for p in cmd.params.iter_mut() {
            if p.kind != ParamType::String || p.secret == Some(true) {
                p.resolver = None;
                continue;
            }
            let explicit = p.resolver.as_ref().is_some_and(|id| resolvers.iter().any(|r| &r.id == id && r.cli == cli));
            if !explicit {
                p.resolver = best(resolvers, cli, &command_id, &p.name, &p.aliases).map(|r| r.id.clone());
            }
        }
    }
}

fn best<'a>(resolvers: &'a [Resolver], cli: Cli, command_id: &str, name: &str, aliases: &[String]) -> Option<&'a Resolver> {
    let mut found: Option<(&Resolver, usize)> = None;
    for r in resolvers.iter().filter(|r| r.cli == cli && r.params.iter().any(|f| f == name || aliases.contains(f))) {
        let Some(score) = specificity(r, command_id) else { continue };
        let better = match found {
            Some((_, best)) => score > best,
            None => true,
        };
        if better {
            found = Some((r, score));
        }
    }
    found.map(|(r, _)| r)
}

/// None when `r` doesn't apply to `command_id`. Otherwise the word count of its longest scope that
/// is a whole-word prefix of the id, or 0 when it has no scope.
pub fn specificity(r: &Resolver, command_id: &str) -> Option<usize> {
    if r.scope.is_empty() {
        return Some(0);
    }
    let id: Vec<&str> = command_id.split_whitespace().collect();
    r.scope
        .iter()
        .map(|s| s.split_whitespace().collect::<Vec<_>>())
        .filter(|s| s.len() <= id.len() && s.iter().zip(&id).all(|(a, b)| a == b))
        .map(|s| s.len())
        .max()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::catalog::schema::{Cli, CommandSchema, GeneratedFrom, ParamSchema, ParamType, Risk, Source};
    use crate::paths::fixtures_dir;
    use std::path::{Path, PathBuf};

    const TEST_YAML: &str = r#"
resolvers:
  resource-group: { params: ["--resource-group", "-g"], cli: az, argv: ["az", "group", "list", "-o", "json"], parse: json, value: name }
  webapp-name: { params: ["--name", "-n"], cli: az, argv: ["az", "webapp", "list", "-o", "json"], parse: json, value: name, scope: ["az webapp"] }
  webapp-slot-name: { params: ["--name"], cli: az, argv: ["az", "webapp", "deployment", "slot", "list", "-o", "json"], parse: json, value: name, scope: ["az webapp deployment slot"] }
  deleter: { params: ["--name"], cli: az, argv: ["az", "group", "delete", "--yes"], parse: json, value: name }
  sneaky: { params: ["--name"], cli: az, argv: ["az", "keyvault", "secret", "show"], parse: json, value: value }
  flag-first: { params: ["--x"], cli: az, argv: ["az", "--debug", "group", "list"], parse: json, value: name }
  no-value: { params: ["--x"], cli: az, argv: ["az", "group", "list"], parse: json }
  no-command: { params: ["--x"], cli: az, argv: ["az"], parse: lines }
  wrong-program: { params: ["--x"], cli: az, argv: ["pac", "env", "list"], parse: lines }
  bad-scope: { params: ["--x"], cli: az, argv: ["az", "group", "list"], parse: lines, scope: ["pac admin"] }
  unknown-cli: { params: ["--x"], cli: aws, argv: ["aws", "s3", "ls"], parse: lines }
  unknown-parse: { params: ["--x"], cli: az, argv: ["az", "group", "list"], parse: csv, value: name }
  typo: { params: ["--x"], cli: az, argv: ["az", "group", "list"], parse: json, value: name, lable: x }
  env: { params: ["--environment", "-env"], cli: pac, argv: ["pac", "env", "list"], parse: table, value: "Environment URL" }
"#;

    fn catalog_risk(id: &str) -> Option<Risk> {
        match id {
            "az keyvault secret show" => Some(Risk::High),
            "az group list" => Some(Risk::Low),
            _ => None,
        }
    }

    fn dir_with(files: &[(&str, &str)]) -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        for (name, text) in files {
            std::fs::write(dir.path().join(name), text).unwrap();
        }
        dir
    }

    fn ids(loaded: &Loaded) -> Vec<&str> {
        loaded.resolvers.iter().map(|r| r.id.as_str()).collect()
    }

    #[test]
    fn loads_valid_resolvers_and_skips_the_rest_with_a_reason() {
        let dir = dir_with(&[("az.yaml", TEST_YAML), ("broken.yaml", "resolvers: [")]);
        let az = load_dir(dir.path(), Cli::Az, catalog_risk);
        assert_eq!(ids(&az), ["resource-group", "webapp-name", "webapp-slot-name"]);
        for id in ["deleter", "sneaky", "flag-first", "no-value", "no-command", "wrong-program", "bad-scope", "unknown-cli", "unknown-parse", "typo"] {
            assert!(az.skipped.iter().any(|s| s.starts_with(&format!("az.yaml: {id}: "))), "{id} not skipped: {:?}", az.skipped);
        }
        assert!(az.skipped.iter().any(|s| s.contains("deleter: not a low-risk command")));
        assert!(az.skipped.iter().any(|s| s.contains("sneaky: not a low-risk command")), "the catalog's own risk counts");
        assert!(az.skipped.iter().any(|s| s.starts_with("broken.yaml: ")));
        // Another CLI's resolvers are neither loaded nor reported as skipped.
        assert!(!az.skipped.iter().any(|s| s.contains(": env: ")));
        let pac = load_dir(dir.path(), Cli::Pac, |_| None);
        assert_eq!(ids(&pac), ["env"]);
    }

    #[test]
    fn a_missing_dir_loads_nothing() {
        let loaded = load_dir(Path::new("Z:/no/such/dir"), Cli::Az, |_| None);
        assert!(loaded.resolvers.is_empty() && loaded.skipped.is_empty());
    }

    #[test]
    fn a_duplicate_id_in_a_later_file_is_skipped() {
        let one = "resolvers:\n  rg: { params: [\"-g\"], cli: az, argv: [\"az\", \"group\", \"list\"], parse: json, value: name }\n";
        let dir = dir_with(&[("a.yaml", one), ("b.yaml", one)]);
        let loaded = load_dir(dir.path(), Cli::Az, |_| None);
        assert_eq!(ids(&loaded), ["rg"]);
        assert_eq!(loaded.skipped, vec!["b.yaml: rg: another resolver already uses this id".to_string()]);
    }

    fn param(name: &str, aliases: &[&str], kind: ParamType) -> ParamSchema {
        ParamSchema {
            name: name.into(),
            aliases: aliases.iter().map(|a| a.to_string()).collect(),
            kind,
            required: false,
            default: None,
            choices: None,
            help: String::new(),
            secret: None,
            resolver: None,
            group: None,
        }
    }

    fn command(id: &str, params: Vec<ParamSchema>) -> CommandSchema {
        CommandSchema {
            id: id.into(),
            cli: Cli::Az,
            path: id.split(' ').skip(1).map(String::from).collect(),
            summary: String::new(),
            description: None,
            examples: vec![],
            risk: Risk::Low,
            status: None,
            supports_json_output: true,
            params,
            source: Source { generated_from: GeneratedFrom::Knack, cli_version: "1".into(), overlay: None },
        }
    }

    fn resolver_of<'a>(commands: &'a [CommandSchema], id: &str, flag: &str) -> Option<&'a str> {
        commands.iter().find(|c| c.id == id)?.params.iter().find(|p| p.name == flag)?.resolver.as_deref()
    }

    #[test]
    fn assigns_the_most_specific_resolver_to_string_params() {
        let dir = dir_with(&[("az.yaml", TEST_YAML)]);
        let loaded = load_dir(dir.path(), Cli::Az, catalog_risk);
        let mut secret = param("--resource-group", &["-g"], ParamType::String);
        secret.secret = Some(true);
        let mut kept = param("--target", &[], ParamType::String);
        kept.resolver = Some("webapp-name".into());
        let mut gone = param("--other", &[], ParamType::String);
        gone.resolver = Some("gone".into());
        let mut commands = vec![
            command("az group delete", vec![param("--resource-group", &["-g"], ParamType::String), param("--yes", &["-y"], ParamType::Bool)]),
            command("az vm show", vec![param("--group", &["-g"], ParamType::String), param("--name", &["-n"], ParamType::String), kept, gone]),
            command("az webapp show", vec![param("--name", &["-n"], ParamType::String), secret]),
            command("az webapp deployment slot show", vec![param("--name", &[], ParamType::String)]),
        ];
        assign(&mut commands, &loaded.resolvers);
        assert_eq!(resolver_of(&commands, "az group delete", "--resource-group"), Some("resource-group"));
        assert_eq!(resolver_of(&commands, "az group delete", "--yes"), None, "only string params");
        assert_eq!(resolver_of(&commands, "az vm show", "--group"), Some("resource-group"), "matched by alias");
        assert_eq!(resolver_of(&commands, "az vm show", "--name"), None, "no unscoped --name resolver");
        assert_eq!(resolver_of(&commands, "az vm show", "--target"), Some("webapp-name"), "an overlay's loaded choice is kept");
        assert_eq!(resolver_of(&commands, "az vm show", "--other"), None, "an overlay's unknown choice is cleared");
        assert_eq!(resolver_of(&commands, "az webapp show", "--name"), Some("webapp-name"));
        assert_eq!(resolver_of(&commands, "az webapp show", "--resource-group"), None, "never on a secret param");
        assert_eq!(resolver_of(&commands, "az webapp deployment slot show", "--name"), Some("webapp-slot-name"), "longest scope wins");
        // Idempotent: the catalog installs more than once.
        let before = commands.clone();
        assign(&mut commands, &loaded.resolvers);
        assert_eq!(commands, before);
    }

    #[test]
    fn scopes_match_whole_words() {
        let dir = dir_with(&[("az.yaml", TEST_YAML)]);
        let loaded = load_dir(dir.path(), Cli::Az, catalog_risk);
        let webapp = loaded.resolvers.iter().find(|r| r.id == "webapp-name").unwrap();
        assert_eq!(specificity(webapp, "az webapp show"), Some(2));
        assert_eq!(specificity(webapp, "az webapps show"), None);
        assert_eq!(specificity(webapp, "az"), None);
        let rg = loaded.resolvers.iter().find(|r| r.id == "resource-group").unwrap();
        assert_eq!(specificity(rg, "az anything"), Some(0));
    }

    #[test]
    fn repo_resolvers_load_cleanly() {
        let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..").join("resolvers");
        let az = load_dir(&dir, Cli::Az, |_| None);
        assert!(az.skipped.is_empty(), "{:?}", az.skipped);
        for id in ["resource-group", "group-name", "location", "subscription", "keyvault-name", "webapp-name"] {
            assert!(az.resolvers.iter().any(|r| r.id == id), "{id} missing");
        }
        let pac = load_dir(&dir, Cli::Pac, |_| None);
        assert!(pac.skipped.is_empty(), "{:?}", pac.skipped);
        assert!(pac.resolvers.iter().any(|r| r.id == "environment"));
        // admin-environment reads the real `pac admin list` layout.
        let admin = pac.resolvers.iter().find(|r| r.id == "admin-environment").unwrap();
        let text = std::fs::read_to_string(fixtures_dir().join("contexts").join("pac-admin-list.txt")).unwrap();
        let options = parse::parse(admin.parse, admin.value.as_deref(), admin.label.as_deref(), &text).unwrap();
        assert_eq!(options.len(), 3);
        assert_eq!(options[1].value, "https://northwind-prod.crm.dynamics.com/");
        assert_eq!(options[1].label.as_deref(), Some("Northwind Prod"));
    }
}
