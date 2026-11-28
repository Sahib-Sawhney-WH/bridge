//! Reads a runbook against the catalog: each step's command id and risk, the refusals that need the
//! catalog (path order, secret placement by schema) and the warnings that never refuse.
use super::{check_secrets, parts, secret_placed, Part, RunbookFile, Step};
use crate::catalog::schema::{CommandSchema, Risk};
use crate::guardrails::{effective_risk, id_from_argv, path_is_clean};
use serde::Serialize;

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct StepInfo {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command_id: Option<String>,
    pub risk: Risk,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub blocked_reason: Option<String>,
}

/// Flags every az command accepts, so a catalog that omits them never causes a warning.
const AZ_GLOBAL_FLAGS: &[&str] =
    &["-o", "--output", "--query", "--subscription", "--only-show-errors", "--debug", "--verbose", "-h", "--help"];

/// The longest catalog id made of the step's non-flag words (the same walk as `path_is_clean`).
fn command_id(argv: &[String], known: &dyn Fn(&str) -> bool) -> Option<String> {
    let mut id = String::new();
    let mut found = None;
    for (n, word) in argv.iter().filter(|a| !a.starts_with('-')).enumerate() {
        if n > 0 {
            id.push(' ');
        }
        id.push_str(word);
        if known(&id) {
            found = Some(id.clone());
        }
    }
    found
}

fn unknown_flags(step: &Step, schema: &CommandSchema) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for el in step.argv.iter().skip(1).filter(|a| a.starts_with('-') && a.len() > 1 && a.parse::<f64>().is_err()) {
        let flag = el.split_once('=').map_or(el.as_str(), |(f, _)| f);
        let global = schema.cli.program() == "az" && AZ_GLOBAL_FLAGS.contains(&flag);
        let known = schema.params.iter().any(|p| p.name == flag || p.aliases.iter().any(|a| a == flag));
        if !global && !known && !out.iter().any(|f| f == flag) {
            out.push(flag.to_string());
        }
    }
    out
}

/// Refusals first (the first one wins), then warnings. Risk and policy blocks are evaluated on
/// every call, never read from the file.
pub fn inspect(
    rb: &RunbookFile,
    command: &dyn Fn(&str) -> Option<CommandSchema>,
) -> Result<(Vec<StepInfo>, Vec<String>), String> {
    inspect_with_policy(rb, command, &crate::policy::AdminPolicy::unset())
}

pub fn inspect_with_policy(
    rb: &RunbookFile,
    command: &dyn Fn(&str) -> Option<CommandSchema>,
    policy: &crate::policy::AdminPolicy,
) -> Result<(Vec<StepInfo>, Vec<String>), String> {
    let known = |id: &str| command(id).is_some();
    let mut infos = Vec::new();
    let mut warnings = Vec::new();
    for (i, step) in rb.steps.iter().enumerate() {
        let n = i + 1;
        let at = |msg: &str| format!("Step {n}: {msg}");
        if !path_is_clean(&step.argv, known) {
            return Err(at("put the command path before any flags."));
        }
        let id = command_id(&step.argv, &known);
        let schema = id.as_deref().and_then(command);
        let parsed: Vec<Vec<Part>> = step.argv.iter().map(|a| parts(a).map_err(|e| at(&e))).collect::<Result<_, _>>()?;
        if let Some(ref matched) = id {
            let path_words = matched.split_whitespace().count();
            if parsed.iter().take(path_words).any(|p| p.iter().any(|x| matches!(x, Part::Var(_)))) {
                return Err(at("a variable can't be part of the command path."));
            }
        }
        check_secrets(rb, &at, step, &parsed, schema.as_ref())?;
        // A secret variable must sit on a flag the redactor masks, or it would reach history in clear.
        let masked = crate::redact::redact(&step.argv, schema.as_ref());
        for (j, p) in parsed.iter().enumerate() {
            if secret_placed(rb, step, j, p) && masked.get(j) == step.argv.get(j) {
                let v = p
                    .iter()
                    .find_map(|x| if let Part::Var(v) = x { Some(v.as_str()) } else { None })
                    .unwrap_or_default();
                return Err(at(&format!(
                    "${{{v}}} is secret, so it can only be the value of a secret flag such as --password."
                )));
            }
        }
        let risk = effective_risk(id.as_deref(), &step.argv, |id| command(id).map(|c| c.risk));
        match &schema {
            Some(s) => {
                for flag in unknown_flags(step, s) {
                    warnings.push(at(&format!("{flag} isn't a flag of {}.", s.id)));
                }
            }
            None => {
                let cli = step.argv.first().map_or("", String::as_str);
                warnings.push(at(&format!("{} isn't in the {cli} catalog.", id_from_argv(&step.argv))));
            }
        }
        let blocked_reason = policy.blocked_reason(id.as_deref(), &step.argv);
        infos.push(StepInfo { command_id: id, risk, blocked_reason });
    }
    Ok((infos, warnings))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::catalog::schema::{Cli, GeneratedFrom, ParamSchema, ParamType, Source};
    use crate::runbooks::parse_yaml;

    fn param(name: &str, secret: bool) -> ParamSchema {
        ParamSchema {
            name: name.into(),
            aliases: vec![],
            kind: ParamType::String,
            required: false,
            default: None,
            choices: None,
            help: String::new(),
            secret: secret.then_some(true),
            resolver: None,
            group: None,
        }
    }

    fn cmd(id: &str, risk: Risk, params: Vec<ParamSchema>) -> CommandSchema {
        CommandSchema {
            id: id.into(),
            cli: Cli::Az,
            path: id.split(' ').skip(1).map(String::from).collect(),
            summary: String::new(),
            description: None,
            examples: vec![],
            risk,
            status: None,
            supports_json_output: true,
            result_fields: vec![],
            params,
            source: Source { generated_from: GeneratedFrom::Knack, cli_version: "1".into(), overlay: None },
        }
    }

    fn catalog(id: &str) -> Option<CommandSchema> {
        match id {
            "az group list" => Some(cmd(id, Risk::Low, vec![param("--name", false)])),
            "az group delete" => Some(cmd(id, Risk::High, vec![param("--name", false)])),
            "az demo set" => Some(cmd(id, Risk::Medium, vec![param("--admin-pass", true), param("--name", false)])),
            "az keyvault secret set" => Some(cmd(id, Risk::Medium, vec![param("--name", false), param("--value", false)])),
            _ => None,
        }
    }

    fn run(vars: &str, argv: &str) -> Result<(Vec<StepInfo>, Vec<String>), String> {
        let rb = parse_yaml(&format!("name: T\nvariables:\n{vars}\nsteps:\n  - title: S\n    argv: {argv}\n"))?;
        inspect(&rb, &catalog)
    }

    #[test]
    fn steps_get_their_catalog_id_and_risk() {
        let text = concat!(
            "name: T\nvariables:\n  g: {}\nsteps:\n",
            "  - title: A\n    argv: [\"az\", \"group\", \"list\", \"-o\", \"json\"]\n",
            "  - title: B\n    argv: [\"az\", \"group\", \"delete\", \"--name\", \"${g}\"]\n",
            "  - title: C\n    argv: [\"az\", \"widget\", \"purge\"]\n",
        );
        let (infos, _) = inspect(&parse_yaml(text).unwrap(), &catalog).unwrap();
        let ids: Vec<_> = infos.iter().map(|s| s.command_id.as_deref()).collect();
        assert_eq!(ids, [Some("az group list"), Some("az group delete"), None]);
        let risks: Vec<_> = infos.iter().map(|s| s.risk).collect();
        assert_eq!(risks, [Risk::Low, Risk::High, Risk::High]);
    }

    #[test]
    fn a_literal_secret_value_is_refused() {
        let msg = "Step 1: make the value of --admin-pass a secret variable.";
        assert_eq!(run("  p: {}", r#"["az", "demo", "set", "--admin-pass", "hunter2"]"#).unwrap_err(), msg);
        assert_eq!(run("  p: {}", r#"["az", "demo", "set", "--admin-pass=hunter2"]"#).unwrap_err(), msg);
        assert!(run("  p: { secret: true }", r#"["az", "demo", "set", "--admin-pass", "${p}"]"#).is_ok());
        assert!(run("  p: { secret: true }", r#"["az", "demo", "set", "--admin-pass=${p}"]"#).is_ok());
    }

    #[test]
    fn a_secret_variable_on_a_flag_that_is_not_masked_is_refused() {
        let msg = "Step 1: ${value} is secret, so it can only be the value of a secret flag such as --password.";
        let v = "  value: { secret: true }";
        assert_eq!(run(v, r#"["az", "keyvault", "secret", "set", "--name", "${value}"]"#).unwrap_err(), msg);
        // Unknown command: no schema, so a schema-only secret flag is not masked.
        assert_eq!(run(v, r#"["az", "other", "set", "--admin-pass", "${value}"]"#).unwrap_err(), msg);
        assert!(run(v, r#"["az", "keyvault", "secret", "set", "--value", "${value}"]"#).is_ok());
    }

    #[test]
    fn a_flag_inside_the_path_is_refused() {
        assert_eq!(
            run("  a: {}", r#"["az", "--debug", "group", "list"]"#).unwrap_err(),
            "Step 1: put the command path before any flags."
        );
    }

    #[test]
    fn unknown_commands_and_flags_warn_but_load() {
        let (_, w) = run("  a: {}", r#"["az", "nope", "thing"]"#).unwrap();
        assert_eq!(w, ["Step 1: az nope thing isn't in the az catalog."]);
        let argv = r#"["az", "group", "list", "--bogus", "1", "-o", "json", "--query", "[]"]"#;
        let (_, w) = run("  a: {}", argv).unwrap();
        assert_eq!(w, ["Step 1: --bogus isn't a flag of az group list."]);
        let (_, w) = run("  a: {}", r#"["az", "group", "list", "--name", "x", "--name=y"]"#).unwrap();
        assert!(w.is_empty(), "{w:?}");
    }

    #[test]
    fn policy_blocked_steps_carry_their_reason() {
        let rb = parse_yaml("name: T\nsteps:\n  - title: Del\n    argv: [\"az\", \"group\", \"delete\", \"--name\", \"rg\"]\n").unwrap();
        let p = crate::policy::parse_policy_json(
            br#"{"version": 1, "blockedCommands": [{"pattern": "az group delete", "reason": "Blocked in CI."}]}"#,
        );
        let (infos, _) = inspect_with_policy(&rb, &catalog, &p).unwrap();
        assert_eq!(infos[0].blocked_reason.as_deref(), Some("Blocked in CI."));
    }
}
