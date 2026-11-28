//! Runbooks: the on-disk model, `${var}` placeholders and the checks that need no catalog.
//! Argv stays an array end to end. Placeholders are substituted per element, never joined.
use crate::catalog::schema::CommandSchema;
use indexmap::IndexMap;
use serde::{Deserialize, Serialize};

pub mod export;
pub mod flow;
pub mod inspect;
pub mod library;
pub mod store;

/// Names that collide with shell, PowerShell, CI or read-only variables in the export targets.
pub const RESERVED: &[&str] = &[
    "path", "home", "pwd", "shell", "user", "temp", "tmp", "ifs", "ps1", "ps4", "args", "input", "host", "error",
    "true", "false", "null", "this", "psitem", "matches", "profile", "pid", "shellid", "lastexitcode",
    "myinvocation", "executioncontext", "foreach", "sender", "event", "ofs", "azure_config_dir", "uid", "euid",
    "ppid", "shellopts", "bashopts", "bash_versinfo", "groups", "random", "seconds", "lineno", "pshome",
    "psculture", "psuiculture", "psversiontable", "psedition", "consolefilename", "nestedpromptlevel",
    "verbose", "debug", "erroraction", "warningaction", "informationaction", "progressaction", "errorvariable",
    "warningvariable", "informationvariable", "outvariable", "outbuffer", "pipelinevariable", "whatif", "confirm",
    "erroractionpreference", "psnativecommandargumentpassing", "verbosepreference", "confirmpreference",
    "psdefaultparametervalues", "epochseconds", "srandom", "bash_argv0", "optind", "funcnest", "iswindows",
    "islinux", "ismacos", "iscoreclr", "switch", "stacktrace", "pscmdlet", "psboundparameters", "psscriptroot",
    "pscommandpath", "psstyle", "enabledexperimentalfeatures", "rb_out", "rb_item", "rb_failed", "rb_total", "rb_status", "kubeconfig", "azd_config_dir",
];

const MAX_LINE: usize = 200;

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Variable {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub secret: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolver: Option<String>,
    /// A list of items (one per line in the app). Written only when true.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub list: bool,
}

fn default_true() -> bool {
    true
}

fn is_true(b: &bool) -> bool {
    *b
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Step {
    pub title: String,
    pub argv: Vec<String>,
    #[serde(default = "default_true", skip_serializing_if = "is_true")]
    pub stop_on_failure: bool,
    /// Variable <- field of this step's JSON result.
    #[serde(default, skip_serializing_if = "IndexMap::is_empty")]
    pub keep: IndexMap<String, String>,
    /// The list variable this step runs once for each item of.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub for_each: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct RunbookFile {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default)]
    pub variables: IndexMap<String, Variable>,
    #[serde(default)]
    pub steps: Vec<Step>,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Part {
    Lit(String),
    Var(String),
}

/// `^[a-z][a-z0-9_]{0,39}$`
fn valid_name(s: &str) -> bool {
    let mut chars = s.chars();
    chars.next().is_some_and(|c| c.is_ascii_lowercase())
        && s.len() <= 40
        && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_')
}

fn push_lit(out: &mut Vec<Part>, text: &str) {
    if text.is_empty() {
        return;
    }
    if let Some(Part::Lit(last)) = out.last_mut() {
        last.push_str(text);
    } else {
        out.push(Part::Lit(text.to_string()));
    }
}

/// Splits one argv element into literals and `${name}` placeholders. `$${` is a literal `${`.
pub fn parts(element: &str) -> Result<Vec<Part>, String> {
    let mut out = Vec::new();
    let mut rest = element;
    while !rest.is_empty() {
        if let Some(after) = rest.strip_prefix("$${") {
            push_lit(&mut out, "${");
            rest = after;
        } else if let Some(after) = rest.strip_prefix("${") {
            let end = after.find('}').ok_or_else(|| "a ${ is never closed.".to_string())?;
            let name = &after[..end];
            if !valid_name(name) {
                return Err(format!("${{{name}}} isn't a valid variable name."));
            }
            out.push(Part::Var(name.to_string()));
            rest = &after[end + 1..];
        } else {
            let next = rest.char_indices().skip(1).find(|(_, c)| *c == '$').map_or(rest.len(), |(i, _)| i);
            push_lit(&mut out, &rest[..next]);
            rest = &rest[next..];
        }
    }
    if out.is_empty() {
        out.push(Part::Lit(String::new()));
    }
    Ok(out)
}

fn one_line(s: &str) -> bool {
    !s.contains(['\n', '\r']) && !s.chars().any(|c| c.is_control() && c != '\t') && s.chars().count() <= MAX_LINE
}

fn has_var(p: &[Part]) -> bool {
    p.iter().any(|x| matches!(x, Part::Var(_)))
}

fn check_variables(rb: &RunbookFile) -> Result<(), String> {
    for (name, var) in &rb.variables {
        if !valid_name(name) {
            return Err(format!("Variable {name}: use lowercase letters, digits and _ (start with a letter)."));
        }
        if RESERVED.contains(&name.to_ascii_lowercase().as_str()) {
            return Err(format!("Variable {name}: this name is reserved. Pick another."));
        }
        if var.secret && var.default.is_some() {
            return Err(format!("Variable {name}: a secret can't have a default."));
        }
        if var.list && var.secret {
            return Err(format!("Variable {name}: a list can't be secret."));
        }
        if var.list && var.default.is_some() {
            return Err(format!("Variable {name}: a list can't have a default."));
        }
        for (what, text) in [("label", &var.label), ("default", &var.default)] {
            if text.as_ref().is_some_and(|t| !one_line(t)) {
                return Err(format!("Variable {name}: the {what} must be one line of at most {MAX_LINE} characters."));
            }
        }
    }
    Ok(())
}

fn check_step(rb: &RunbookFile, n: usize, step: &Step) -> Result<(), String> {
    let at = |msg: &str| format!("Step {n}: {msg}");
    if !one_line(&step.title) {
        return Err(at(&format!("the title must be one line of at most {MAX_LINE} characters.")));
    }
    let parsed: Vec<Vec<Part>> = step.argv.iter().map(|a| parts(a).map_err(|e| at(&e))).collect::<Result<_, _>>()?;
    let program = parsed
        .first()
        .ok_or_else(|| at("only az, pac, azd, func and kubectl commands can run from Bridge."))?;
    if has_var(program) {
        return Err(at("a variable can't be part of the command path."));
    }
    let cli = match program.as_slice() {
        [Part::Lit(l)] => crate::catalog::schema::Cli::from_program(l),
        _ => None,
    }
    .ok_or_else(|| at("only az, pac, azd, func and kubectl commands can run from Bridge."))?;
    // For flag-based CLIs (az, pac), the entire leading run of non-flag words is the command path.
    // For CLIs with positional arguments (kubectl, azd, func), argv[1] is always a subcommand word
    // (never a variable); `inspect` also guards any deeper matched catalog command path.
    let path_end = match cli {
        crate::catalog::schema::Cli::Az | crate::catalog::schema::Cli::Pac => {
            step.argv.iter().skip(1).position(|a| a.starts_with('-')).map_or(step.argv.len(), |i| i + 1)
        }
        crate::catalog::schema::Cli::Azd | crate::catalog::schema::Cli::Func | crate::catalog::schema::Cli::Kubectl => {
            step.argv.len().min(2)
        }
    };
    if parsed.iter().take(path_end).skip(1).any(|p| has_var(p)) {
        return Err(at("a variable can't be part of the command path."));
    }
    for (el, p) in step.argv.iter().zip(&parsed) {
        if el.starts_with('-') {
            let mut after_eq = false;
            for part in p {
                match part {
                    Part::Lit(l) => after_eq |= l.contains('='),
                    Part::Var(_) if !after_eq => return Err(at("a variable can't be part of a flag name.")),
                    Part::Var(_) => {}
                }
            }
        }
        for part in p {
            if let Part::Var(v) = part {
                if !rb.variables.contains_key(v) {
                    return Err(at(&format!("${{{v}}} isn't a declared variable.")));
                }
            }
        }
    }
    check_secrets(rb, &at, step, &parsed, None)
}

fn is_azd_env_set(argv: &[String]) -> bool {
    argv.first().map(String::as_str) == Some("azd")
        && argv.get(1).map(String::as_str) == Some("env")
        && argv.get(2).map(String::as_str) == Some("set")
}

/// True when element `i` (parsed as `p`) is a secret variable standing as the whole value of a flag:
/// `${s}` directly after a flag, `<flag>=${s}`, or (for `azd env set`) positional `KEY ${s}` / `KEY=${s}`.
pub(crate) fn secret_placed(rb: &RunbookFile, step: &Step, i: usize, p: &[Part]) -> bool {
    let is_secret = |v: &str| rb.variables.get(v).is_some_and(|x| x.secret);
    let after_flag = i
        .checked_sub(1)
        .and_then(|j| step.argv.get(j))
        .is_some_and(|a| a.starts_with('-') && !a.contains('=') && !a.contains("${"));
    let azd_positional = is_azd_env_set(&step.argv) && i >= 3;
    let azd_after_key = azd_positional
        && i.checked_sub(1)
            .and_then(|j| step.argv.get(j))
            .is_some_and(|a| !a.starts_with('-') && !a.contains('='));
    match p {
        [Part::Var(v)] => is_secret(v) && (after_flag || azd_after_key),
        [Part::Lit(l), Part::Var(v)] => {
            is_secret(v)
                && l.ends_with('=')
                && (l.starts_with('-') || (azd_positional && l.len() > 1 && !l.starts_with('-')))
        }
        _ => false,
    }
}

/// The secret checks. `validate` runs them with no schema (heuristic redaction only); `inspect` repeats
/// them with the step's catalog schema.
/// - A secret variable is exactly `${s}` (directly after a flag) or `<flag>=${s}`.
/// - Whatever the redactor masks must be such a placeholder, so no literal secret is saved.
pub(crate) fn check_secrets(
    rb: &RunbookFile,
    at: &dyn Fn(&str) -> String,
    step: &Step,
    parsed: &[Vec<Part>],
    schema: Option<&CommandSchema>,
) -> Result<(), String> {
    let is_secret = |v: &str| rb.variables.get(v).is_some_and(|x| x.secret);
    let masked = crate::redact::redact(&step.argv, schema);
    for (i, p) in parsed.iter().enumerate() {
        let placed = secret_placed(rb, step, i, p);
        let secret_var = p.iter().find_map(|x| match x {
            Part::Var(v) if is_secret(v) => Some(v.as_str()),
            _ => None,
        });
        if let Some(v) = secret_var.filter(|_| !placed) {
            return Err(at(&format!("${{{v}}} is secret, so it can only be the value of a secret flag such as --password.")));
        }
        if masked.get(i) != step.argv.get(i) && !placed {
            let flag = step.argv[i]
                .split_once('=')
                .filter(|(f, _)| f.starts_with('-'))
                .map(|(f, _)| f.to_string())
                .or_else(|| step.argv[..i].iter().rev().find(|a| a.starts_with('-')).cloned())
                .unwrap_or_default();
            return Err(at(&format!("make the value of {flag} a secret variable.")));
        }
    }
    Ok(())
}

/// Every rule that needs no catalog. The first error wins.
pub fn validate(rb: &RunbookFile) -> Result<(), String> {
    if !one_line(&rb.name) {
        return Err(format!("The name must be one line of at most {MAX_LINE} characters."));
    }
    check_variables(rb)?;
    for (i, step) in rb.steps.iter().enumerate() {
        check_step(rb, i + 1, step)?;
    }
    flow::check_flow(rb)?;
    Ok(())
}

pub fn parse_yaml(text: &str) -> Result<RunbookFile, String> {
    let rb: RunbookFile = serde_yaml::from_str(text).map_err(|e| e.to_string())?;
    validate(&rb)?;
    Ok(rb)
}

const WINDOWS_RESERVED_SLUGS: &[&str] = &[
    "con", "prn", "aux", "nul",
    "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8", "com9",
    "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9",
];

fn is_windows_reserved_slug(s: &str) -> bool {
    WINDOWS_RESERVED_SLUGS.contains(&s)
}

pub fn slugify(name: &str) -> String {
    let mut out = String::new();
    for c in name.to_lowercase().chars() {
        if c.is_ascii_lowercase() || c.is_ascii_digit() {
            out.push(c);
        } else if !out.is_empty() && !out.ends_with('-') {
            out.push('-');
        }
    }
    out.truncate(60);
    let out = out.trim_end_matches('-');
    if out.is_empty() {
        "runbook".to_string()
    } else if is_windows_reserved_slug(out) {
        format!("{out}-runbook")
    } else {
        out.to_string()
    }
}

/// `^[a-z0-9][a-z0-9-]{0,59}$`, excluding Windows reserved DOS device names (`con`, `nul`, `com1`, etc.).
pub fn valid_slug(s: &str) -> bool {
    let mut chars = s.chars();
    chars.next().is_some_and(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
        && s.len() <= 60
        && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
        && !is_windows_reserved_slug(s)
}

/// A YAML single-quoted string scalar. Inputs are single-line (validated), so no escapes are needed.
pub fn yaml_str(s: &str) -> String {
    format!("'{}'", s.replace('\'', "''"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rb(vars: &str, argv: &str) -> Result<RunbookFile, String> {
        parse_yaml(&format!("name: T\nvariables:\n{vars}\nsteps:\n  - title: S\n    argv: {argv}\n"))
    }

    #[test]
    fn the_spec_example_parses_in_order() {
        let rb = parse_yaml(include_str!("../../../tests/fixtures/runbooks/rotate.yaml")).unwrap();
        assert_eq!(rb.variables.keys().collect::<Vec<_>>(), ["vault", "name", "value"]);
        assert!(rb.steps[0].stop_on_failure);
        assert!(!rb.steps[1].stop_on_failure);
    }

    #[test]
    fn parts_split_literals_and_vars() {
        assert_eq!(parts("--tags=env=${env}").unwrap(), vec![Part::Lit("--tags=env=".into()), Part::Var("env".into())]);
        assert_eq!(parts("${a}${b}").unwrap(), vec![Part::Var("a".into()), Part::Var("b".into())]);
        assert_eq!(parts("cost $${x}").unwrap(), vec![Part::Lit("cost ${x}".into())]);
        assert_eq!(parts("").unwrap(), vec![Part::Lit(String::new())]);
        assert_eq!(parts("a$b").unwrap(), vec![Part::Lit("a$b".into())]);
        assert!(parts("${open").is_err());
        assert!(parts("${Bad}").is_err());
        assert!(parts("${}").is_err());
    }

    #[test]
    fn a_secret_variable_with_a_default_is_refused() {
        let e = rb("  value: { secret: true, default: x }", r#"["az", "group", "list"]"#).unwrap_err();
        assert!(e.contains("Variable value: a secret can't have a default."), "{e}");
    }

    #[test]
    fn placeholders_cannot_change_the_command_path() {
        let v = "  grp: {}\n  cli: {}\n  pod: {}\n  sec: { secret: true }";
        for argv in [r#"["az", "${grp}", "delete"]"#, r#"["${cli}", "group", "list"]"#, r#"["kubectl", "${grp}", "pods"]"#] {
            assert_eq!(rb(v, argv).unwrap_err(), "Step 1: a variable can't be part of the command path.", "{argv}");
        }
        // Positional arguments in kubectl/azd/func may use variables, including azd env set secrets.
        assert!(rb(v, r#"["kubectl", "get", "pods", "${pod}"]"#).is_ok());
        assert!(rb(v, r#"["func", "azure", "functionapp", "publish", "${pod}"]"#).is_ok());
        assert!(rb(v, r#"["azd", "env", "set", "API_KEY", "${sec}"]"#).is_ok());
        assert!(rb(v, r#"["azd", "env", "set", "API_KEY=${sec}"]"#).is_ok());
    }

    #[test]
    fn placeholders_in_flag_names_are_refused_but_after_equals_is_fine() {
        let v = "  f: {}\n  env: {}";
        assert_eq!(
            rb(v, r#"["az", "group", "list", "--${f}"]"#).unwrap_err(),
            "Step 1: a variable can't be part of a flag name."
        );
        assert!(rb(v, r#"["az", "group", "create", "--tags=env=${env}"]"#).is_ok());
        assert!(rb(v, r#"["az", "group", "create", "--tags", "${env}"]"#).is_ok());
    }

    #[test]
    fn undeclared_reserved_and_badly_named_variables_are_refused() {
        assert_eq!(
            rb("  a: {}", r#"["az", "group", "list", "--name", "${nope}"]"#).unwrap_err(),
            "Step 1: ${nope} isn't a declared variable."
        );
        assert_eq!(rb("  path: {}", "[]").unwrap_err(), "Variable path: this name is reserved. Pick another.");
        assert_eq!(rb("  uid: {}", "[]").unwrap_err(), "Variable uid: this name is reserved. Pick another.");
        // PowerShell constants and automatic variables (M3): `$IsWindows` is read-only, so a param fails.
        for name in ["iswindows", "psscriptroot", "pscmdlet", "switch"] {
            assert_eq!(
                rb(&format!("  {name}: {{}}"), "[]").unwrap_err(),
                format!("Variable {name}: this name is reserved. Pick another.")
            );
        }
        assert_eq!(
            rb("  UID: {}", "[]").unwrap_err(),
            "Variable UID: use lowercase letters, digits and _ (start with a letter)."
        );
        assert_eq!(
            rb("  Vault: {}", "[]").unwrap_err(),
            "Variable Vault: use lowercase letters, digits and _ (start with a letter)."
        );
    }

    #[test]
    fn a_secret_variable_must_be_a_secret_flags_value() {
        let v = "  value: { secret: true }";
        let set = |tail: &str| format!(r#"["az", "keyvault", "secret", "set", {tail}]"#);
        let msg = "Step 1: ${value} is secret, so it can only be the value of a secret flag such as --password.";
        assert!(rb(v, &set(r#""--value", "${value}""#)).is_ok());
        assert!(rb(v, &set(r#""--value=${value}""#)).is_ok());
        for tail in [r#""--value", "x${value}""#, r#""--value=x${value}""#, r#""--name", "a", "${value}""#] {
            assert_eq!(rb(v, &set(tail)).unwrap_err(), msg, "{tail}");
        }
    }

    #[test]
    fn a_literal_under_a_secret_flag_is_refused() {
        let v = "  p: {}";
        let msg = "Step 1: make the value of --password a secret variable.";
        assert_eq!(rb(v, r#"["az", "login", "--password", "hunter2"]"#).unwrap_err(), msg);
        assert_eq!(rb(v, r#"["az", "login", "--password=hunter2"]"#).unwrap_err(), msg);
        // A non-secret variable under a secret flag would reach history in clear.
        assert_eq!(rb(v, r#"["az", "login", "--password", "${p}"]"#).unwrap_err(), msg);
        assert!(rb("  p: { secret: true }", r#"["az", "login", "--password", "${p}"]"#).is_ok());
    }

    #[test]
    fn multi_line_names_titles_labels_and_defaults_are_refused() {
        let long = "x".repeat(201);
        let one = |text: &str| parse_yaml(text).unwrap_err();
        for e in [
            one("name: \"a\\nb\"\n"),
            one(&format!("name: {long}\n")),
            one("name: T\nsteps:\n  - title: \"a\\nb\"\n    argv: [ az ]\n"),
            one("name: T\nvariables:\n  a: { label: \"a\\nb\" }\n"),
            one("name: T\nvariables:\n  a: { default: \"a\\nb\" }\n"),
        ] {
            assert!(e.contains("must be one line of at most 200 characters."), "{e}");
        }
        assert!(parse_yaml("name: T\ndescription: \"a\\nb\"\n").is_ok());
    }

    #[test]
    fn argv_must_start_with_a_known_cli() {
        let e = "Step 1: only az, pac, azd, func and kubectl commands can run from Bridge.";
        assert_eq!(rb("  a: {}", r#"["aws", "s3", "ls"]"#).unwrap_err(), e);
        assert_eq!(rb("  a: {}", "[]").unwrap_err(), e);
        assert!(rb("  a: {}", r#"["pac", "env", "list"]"#).is_ok());
        assert!(rb("  a: {}", r#"["kubectl", "get", "pods"]"#).is_ok());
        assert!(rb("  a: {}", r#"["azd", "up"]"#).is_ok());
        assert!(rb("  a: {}", r#"["func", "start"]"#).is_ok());
    }

    #[test]
    fn unknown_fields_and_bad_yaml_are_refused() {
        assert!(parse_yaml("name: T\nbogus: 1\n").is_err());
        assert!(parse_yaml("steps: []\n").is_err());
        assert!(parse_yaml(": : :").is_err());
    }

    #[test]
    fn serialization_omits_unset_options_and_defaults() {
        let rb = parse_yaml(include_str!("../../../tests/fixtures/runbooks/rotate.yaml")).unwrap();
        let json = serde_json::to_value(&rb).unwrap();
        assert!(json["variables"]["name"].get("default").is_none());
        assert!(json["variables"]["name"].get("secret").is_none());
        assert_eq!(json["variables"]["value"]["secret"], true);
        assert!(json["steps"][0].get("stopOnFailure").is_none());
        assert_eq!(json["steps"][1]["stopOnFailure"], false);
        let bare = parse_yaml("name: T\n").unwrap();
        assert!(serde_json::to_value(&bare).unwrap().get("description").is_none());
    }

    #[test]
    fn slugs() {
        assert_eq!(slugify("Rotate a Key Vault secret!"), "rotate-a-key-vault-secret");
        assert_eq!(slugify("  ***  "), "runbook");
        assert_eq!(slugify(&"x".repeat(80)).len(), 60);
        assert!(valid_slug("rotate-1"));
        for bad in ["", "../x", "A", "-x", "a/b", "a.b", &"a".repeat(61)] {
            assert!(!valid_slug(bad), "{bad}");
        }
        assert!(valid_slug(&slugify("Ünïcode ☃ name")));
    }

    #[test]
    fn yaml_strings() {
        assert_eq!(yaml_str("it's"), "'it''s'");
        assert_eq!(yaml_str(""), "''");
        assert_eq!(yaml_str("a: b # c"), "'a: b # c'");
        let back: String = serde_yaml::from_str(&yaml_str("it's: 'x' # y")).unwrap();
        assert_eq!(back, "it's: 'x' # y");
    }
}
