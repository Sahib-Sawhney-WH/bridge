//! Live dropdowns: declarative list commands (`resolvers/*.yaml`) that fill a field's options.
//! Resolvers only list. One whose argv isn't low risk is refused at load, and again before it runs.
//! Nothing here logs argv or output.
pub mod cache;
pub mod parse;

use std::collections::BTreeMap;
use std::path::Path;
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::catalog::adapter::{run_capture_timeout, Launcher};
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
/// Ids are unique across CLIs: the first declaration (in file-name order) claims an id, and a later
/// one for another CLI is skipped, so a lookup by id never depends on which CLI is searched first.
pub fn load_dir(dir: &Path, cli: Cli, catalog_risk: impl Fn(&str) -> Option<Risk>) -> Loaded {
    let mut out = Loaded::default();
    // Ids already declared for another CLI, with that CLI's name.
    let mut claimed: BTreeMap<String, String> = BTreeMap::new();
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
            let declared = value.get("cli").and_then(|c| c.as_str()).map(str::to_string);
            if let Some(other) = claimed.get(&id) {
                if declared.as_deref() == Some(cli.program()) {
                    out.skipped.push(format!("{file}: {id}: another resolver ({other}) already uses this id"));
                }
                continue;
            }
            match check(&id, value, cli, &catalog_risk) {
                Ok(None) => {
                    if let Some(other) = declared {
                        claimed.insert(id, other);
                    }
                }
                Ok(Some(_)) if out.resolvers.iter().any(|r| r.id == id) => {
                    out.skipped.push(format!("{file}: {id}: another resolver already uses this id"));
                }
                Ok(Some(r)) => out.resolvers.push(r),
                Err(reason) => {
                    // Only report errors for resolvers targeting `cli` or with an unknown/missing cli.
                    if declared.as_deref().and_then(Cli::from_program).is_none_or(|c| c == cli) {
                        out.skipped.push(format!("{file}: {id}: {reason}"));
                    }
                }
            }
        }
    }
    out
}

/// `Ok(None)` when a structurally valid resolver belongs to another CLI.
fn check(id: &str, value: serde_yaml::Value, wanted: Cli, catalog_risk: &dyn Fn(&str) -> Option<Risk>) -> Result<Option<Resolver>, String> {
    let raw: RawResolver = serde_yaml::from_value(value).map_err(|e| format!("malformed ({e})"))?;
    let cli = Cli::from_program(&raw.cli).ok_or_else(|| format!("unknown cli \"{}\"", raw.cli))?;
    let parse = ParseMode::from_name(&raw.parse).ok_or_else(|| format!("unknown parse \"{}\"", raw.parse))?;
    if raw.argv.len() < 2 || raw.argv[0] != cli.program() {
        return Err(format!("argv must start with \"{}\" and a command", cli.program()));
    }
    if raw.params.is_empty() || raw.params.iter().any(|p| !p.starts_with('-')) {
        return Err("params must be flags such as \"--name\"".into());
    }
    let value = raw.value.map(|v| v.trim().to_string()).filter(|v| !v.is_empty());
    if parse != ParseMode::Lines && value.is_none() {
        return Err("missing value".into());
    }
    if let Some(s) = raw.scope.iter().find(|s| s.split_whitespace().next() != Some(cli.program())) {
        return Err(format!("scope \"{s}\" must start with \"{}\"", cli.program()));
    }
    if cli != wanted {
        // Still reject obviously risky or dirty-path resolvers of other CLIs so they never claim an id.
        if !crate::guardrails::path_is_clean(&raw.argv, |_| false)
            || crate::guardrails::effective_risk(None, &raw.argv, |_| None) != Risk::Low
        {
            return Err("not a low-risk command; resolvers can only list".into());
        }
        return Ok(None);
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
        label: raw.label.map(|l| l.trim().to_string()).filter(|l| !l.is_empty()),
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

const MAX_ERROR_CHARS: usize = 200;

/// What `resolve` returns. `error` is plain, redacted text; raw output is never returned.
#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct ResolveResult {
    pub options: Vec<ResolverOption>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl ResolveResult {
    pub fn ok(options: Vec<ResolverOption>) -> Self {
        ResolveResult { options, error: None }
    }

    pub fn failed(error: impl Into<String>) -> Self {
        ResolveResult { options: vec![], error: Some(error.into()) }
    }
}

/// Runs `r` with `launcher` (which already carries the context's env), killing it after `timeout`.
pub fn run(r: &Resolver, launcher: &Launcher, timeout: Duration) -> ResolveResult {
    let args: Vec<String> = launcher.prefix_args.iter().chain(r.argv.iter().skip(1)).cloned().collect();
    match run_capture_timeout(&launcher.program, &args, &launcher.env, timeout) {
        Ok((code, stdout, stderr)) => outcome(r, code, &stdout, &stderr),
        Err(err) => ResolveResult::failed(crate::redact::redact_text(&err.to_string())),
    }
}

/// Options on exit 0, else one redacted line explaining the failure. Pure.
pub fn outcome(r: &Resolver, code: i32, stdout: &str, stderr: &str) -> ResolveResult {
    if code != 0 {
        return ResolveResult::failed(failure_text(r.cli, code, stdout, stderr));
    }
    match parse::parse(r.parse, r.value.as_deref(), r.label.as_deref(), stdout) {
        Ok(options) => ResolveResult::ok(options),
        Err(message) => ResolveResult::failed(message),
    }
}

/// The first line that starts with "error" (any case: az `ERROR:`, pac `Error:`) in stderr then
/// stdout, else the first non-empty line of the same. ANSI stripped, redacted, at most 200 characters.
fn failure_text(cli: Cli, code: i32, stdout: &str, stderr: &str) -> String {
    let lines: Vec<String> =
        stderr.lines().chain(stdout.lines()).map(|l| strip_ansi(l).trim().to_string()).filter(|l| !l.is_empty()).collect();
    let line = lines.iter().find(|l| l.to_ascii_lowercase().starts_with("error")).or(lines.first());
    match line {
        Some(l) => crate::redact::redact_text(l).chars().take(MAX_ERROR_CHARS).collect(),
        None => format!("{} exited with code {code}.", cli.program()),
    }
}

fn strip_ansi(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\u{1b}' {
            match chars.peek().copied() {
                Some('[') => {
                    chars.next();
                    // ECMA-48 CSI final byte is 0x40..=0x7E (`@`..=`~`).
                    for n in chars.by_ref() {
                        if ('@'..='~').contains(&n) {
                            break;
                        }
                    }
                }
                Some(']') => {
                    chars.next();
                    // OSC sequence terminates at BEL (`\x07`) or ST (`ESC \`).
                    while let Some(n) = chars.next() {
                        if n == '\u{07}' {
                            break;
                        }
                        if n == '\u{1b}' && chars.peek() == Some(&'\\') {
                            chars.next();
                            break;
                        }
                    }
                }
                _ => {}
            }
            continue;
        }
        out.push(c);
    }
    out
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

    #[test]
    fn an_id_another_cli_already_declared_is_skipped() {
        let pac = "resolvers:
  environment: { params: [\"--environment\"], cli: pac, argv: [\"pac\", \"env\", \"list\"], parse: table, value: \"Environment URL\" }
";
        let az = "resolvers:
  environment: { params: [\"--environment\"], cli: az, argv: [\"az\", \"group\", \"list\"], parse: json, value: name }
";
        // pac.yaml sorts after az-ext.yaml, so the az one is declared first and wins.
        let dir = dir_with(&[("az-ext.yaml", az), ("pac.yaml", pac)]);
        let az_loaded = load_dir(dir.path(), Cli::Az, |_| None);
        assert_eq!(ids(&az_loaded), ["environment"]);
        assert!(az_loaded.skipped.is_empty(), "{:?}", az_loaded.skipped);
        let pac_loaded = load_dir(dir.path(), Cli::Pac, |_| None);
        assert!(pac_loaded.resolvers.is_empty(), "{:?}", ids(&pac_loaded));
        assert_eq!(pac_loaded.skipped, vec!["pac.yaml: environment: another resolver (az) already uses this id".to_string()]);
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
            result_fields: vec![],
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

        let kubectl = load_dir(&dir, Cli::Kubectl, |_| None);
        assert!(kubectl.skipped.is_empty(), "{:?}", kubectl.skipped);
        assert!(kubectl.resolvers.iter().any(|r| r.id == "kubectl-namespace"));
        assert!(kubectl.resolvers.iter().any(|r| r.id == "kubectl-context"));

        let azd = load_dir(&dir, Cli::Azd, |_| None);
        assert!(azd.skipped.is_empty(), "{:?}", azd.skipped);
        assert!(azd.resolvers.iter().any(|r| r.id == "azd-environment"));
    }

    fn group_resolver() -> Resolver {
        Resolver {
            id: "resource-group".into(),
            cli: Cli::Az,
            params: vec!["--resource-group".into()],
            argv: vec!["az".into(), "group".into(), "list".into(), "-o".into(), "json".into()],
            parse: ParseMode::Json,
            value: Some("name".into()),
            label: None,
            scope: vec![],
        }
    }

    #[test]
    fn outcome_parses_success_and_explains_failure() {
        let r = group_resolver();
        let ok = outcome(&r, 0, r#"[{"name": "rg-a"}]"#, "WARNING: noise");
        assert_eq!(ok, ResolveResult { options: vec![ResolverOption { value: "rg-a".into(), label: None }], error: None });

        let bad = outcome(&r, 0, "not json", "");
        assert_eq!(bad.error.as_deref(), Some("The output wasn't a JSON list."));
        assert!(bad.options.is_empty());

        let login = outcome(&r, 1, "", "WARNING: something\n\u{1b}[31mERROR: Please run 'az login' to setup account.\u{1b}[0m\n");
        assert_eq!(login.error.as_deref(), Some("ERROR: Please run 'az login' to setup account."));

        let secret = outcome(&r, 1, "", "ERROR: bad --client-secret s3cr3t value");
        assert!(!secret.error.unwrap_or_default().contains("s3cr3t"));

        assert_eq!(outcome(&r, 2, "", "").error.as_deref(), Some("az exited with code 2."));

        let long = outcome(&r, 1, "", &format!("ERROR: {}", "x".repeat(500)));
        assert_eq!(long.error.map(|e| e.chars().count()), Some(200));
    }

    #[test]
    fn the_error_line_is_the_first_one_starting_with_error_else_the_first_non_empty() {
        let r = group_resolver();
        // Case-insensitive prefix, and stdout counts when stderr has no such line.
        assert_eq!(outcome(&r, 1, "Error: boom 7\n", "WARNING: noise\n").error.as_deref(), Some("Error: boom 7"));
        // A WARNING that merely mentions errors, or a data line, never wins over the real one.
        let stderr = "WARNING: pass --only-show-errors to hide this\nERROR: real problem\n";
        assert_eq!(outcome(&r, 1, "rg-error-logs", stderr).error.as_deref(), Some("ERROR: real problem"));
        // No line starts with "error": the first non-empty line, stderr before stdout.
        assert_eq!(outcome(&r, 1, "from stdout", "\n  first line  \nsecond").error.as_deref(), Some("first line"));
        assert_eq!(outcome(&r, 1, "only stdout", "").error.as_deref(), Some("only stdout"));
        assert_eq!(outcome(&r, 1, "", "has errors inside\nsecond").error.as_deref(), Some("has errors inside"));
    }

    #[test]
    fn run_reports_a_missing_program() {
        let dir = tempfile::tempdir().unwrap();
        let launcher = crate::catalog::adapter::Launcher { program: dir.path().join("no-such-az"), prefix_args: vec![], env: vec![] };
        let result = run(&group_resolver(), &launcher, std::time::Duration::from_secs(1));
        assert!(result.options.is_empty());
        assert!(result.error.unwrap_or_default().starts_with("could not start"));
    }

    #[test]
    fn run_reads_the_fixture_through_a_real_process() {
        let path = fixtures_dir().join("resolvers").join("az-group-list.json");
        #[cfg(windows)]
        let launcher = crate::catalog::adapter::Launcher {
            program: r"C:\Windows\System32\cmd.exe".into(),
            prefix_args: vec!["/d".into(), "/c".into(), "type".into(), path.to_string_lossy().into_owned()],
            env: vec![],
        };
        #[cfg(unix)]
        let launcher = crate::catalog::adapter::Launcher {
            program: "/bin/cat".into(),
            prefix_args: vec![path.to_string_lossy().into_owned()],
            env: vec![],
        };
        // argv[1..] is appended after the prefix; a bare program keeps the reader on only the fixture.
        let r = Resolver { argv: vec!["az".into()], ..group_resolver() };
        let result = run(&r, &launcher, std::time::Duration::from_secs(10));
        assert_eq!(result.error, None);
        assert_eq!(result.options.len(), 3);
    }

    #[test]
    fn result_serializes_for_the_ui() {
        let j = serde_json::to_value(ResolveResult::failed("x")).unwrap();
        assert_eq!(j, serde_json::json!({"options": [], "error": "x"}));
        let j = serde_json::to_value(ResolveResult::ok(vec![])).unwrap();
        assert_eq!(j, serde_json::json!({"options": []}));
    }
}
