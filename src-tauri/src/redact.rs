//! The only way a command reaches history or logs. Secret values become "***".
use crate::catalog::schema::{CommandSchema, ParamType};

pub const REDACTED: &str = "***";
const SECRET_FLAGS: [&str; 10] = [
    "--password", "--client-secret", "--clientsecret", "--secret", "--secrets", "--certificatepassword",
    "--certificate-password", "--token", "--sas-token", "--connection-string",
];

/// Flag-name heuristic, used when the schema doesn't say (or isn't known).
pub fn is_secret_flag(flag: &str, path: &[String]) -> bool {
    let f = flag.to_ascii_lowercase();
    if SECRET_FLAGS.contains(&f.as_str())
        || f.ends_with("-key")
        || f.ends_with("-password")
        || f.ends_with("-token")
        || f.ends_with("-secret")
    {
        return true;
    }
    // `az login -p` is the short alias of `--password`.
    if f == "-p" && path.first().is_some_and(|p| p == "login") {
        return true;
    }
    // `az keyvault secret set --value` carries the secret itself.
    f == "--value" && path.iter().any(|p| p == "secret")
}

/// Masks every value of a secret flag. List params arrive as one token per item, so every token
/// after a secret flag is masked up to the next token that starts with `-`. When the schema says the
/// secret param takes a value, its first value is masked even if it starts with `-`. Without a schema
/// entry, the first value is masked unless it starts with `--`, so `--password -Xy` stays hidden.
pub fn redact(argv: &[String], schema: Option<&CommandSchema>) -> Vec<String> {
    let path: Vec<String> = argv.iter().skip(1).take_while(|a| !a.starts_with('-')).cloned().collect();
    let param = |flag: &str| {
        schema.and_then(|s| s.params.iter().find(|p| p.name == flag || p.aliases.iter().any(|a| a == flag)))
    };
    let secret = |flag: &str| -> bool {
        param(flag).is_some_and(|p| p.secret.unwrap_or(false)) || is_secret_flag(flag, &path)
    };
    // Only the schema can say a secret param takes a value; the heuristic alone can't.
    let takes_value = |flag: &str| -> bool {
        param(flag).is_some_and(|p| p.secret.unwrap_or(false) && p.kind != ParamType::Bool)
    };
    let mut out = Vec::with_capacity(argv.len());
    let mut masking = false;
    let mut force_next = false;
    let mut loose_next = false;
    for arg in argv {
        if force_next || (loose_next && !arg.starts_with("--")) || (masking && !arg.starts_with('-')) {
            out.push(REDACTED.to_string());
            force_next = false;
            loose_next = false;
            continue;
        }
        masking = false;
        loose_next = false;
        if let Some((flag, _)) = arg.split_once('=').filter(|(f, _)| f.starts_with('-')) {
            if secret(flag) {
                out.push(format!("{flag}={REDACTED}"));
                masking = true;
                continue;
            }
        }
        if arg.starts_with('-') && secret(arg) {
            masking = true;
            force_next = takes_value(arg);
            loose_next = param(arg).is_none();
        }
        out.push(arg.clone());
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::catalog::schema::{Cli, GeneratedFrom, ParamSchema, Risk, Source};
    use crate::paths::fixtures_dir;

    fn v(items: &[&str]) -> Vec<String> {
        items.iter().map(|s| s.to_string()).collect()
    }

    fn fixture() -> CommandSchema {
        let path = fixtures_dir().join("catalog").join("keyvault-secret-set.json");
        serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
    }

    #[test]
    fn masks_schema_secret() {
        let argv = v(&["az", "keyvault", "secret", "set", "--name", "s", "--value", "hunter2"]);
        let out = redact(&argv, Some(&fixture()));
        assert_eq!(out, v(&["az", "keyvault", "secret", "set", "--name", "s", "--value", "***"]));
    }

    #[test]
    fn masks_by_flag_name_without_schema() {
        let argv = v(&["pac", "auth", "create", "--clientSecret", "abc", "--tenant", "t1"]);
        assert_eq!(redact(&argv, None), v(&["pac", "auth", "create", "--clientSecret", "***", "--tenant", "t1"]));
        let argv = v(&["az", "storage", "account", "keys", "renew", "--account-key", "k"]);
        assert_eq!(redact(&argv, None).last().unwrap(), "***");
    }

    #[test]
    fn masks_equals_form_and_leaves_others() {
        let argv = v(&["az", "login", "--password=pw", "--tenant", "t"]);
        assert_eq!(redact(&argv, None), v(&["az", "login", "--password=***", "--tenant", "t"]));
    }

    #[test]
    fn value_outside_secret_commands_is_kept() {
        let argv = v(&["az", "appconfig", "kv", "set", "--value", "hello"]);
        assert_eq!(redact(&argv, None).last().unwrap(), "hello");
    }

    #[test]
    fn masks_connection_string_token_and_secret_suffixes_without_schema() {
        let cases = [
            v(&["az", "storage", "account", "show-connection-string", "--connection-string", "cs"]),
            v(&["az", "devops", "login", "--git-token", "t"]),
            v(&["az", "webapp", "config", "--access-token", "t"]),
            v(&["az", "ad", "app", "--app-secret", "s"]),
            v(&["az", "ad", "app", "--APP-SECRET", "s"]),
        ];
        for argv in cases {
            assert_eq!(redact(&argv, None).last().unwrap(), "***", "argv: {argv:?}");
        }
    }

    #[test]
    fn short_p_is_secret_only_for_login() {
        let login = v(&["az", "login", "-p", "pw"]);
        assert_eq!(redact(&login, None).last().unwrap(), "***");
        let other = v(&["az", "vm", "start", "-p", "keep"]);
        assert_eq!(redact(&other, None).last().unwrap(), "keep");
    }

    #[test]
    fn schema_only_secret_is_masked_by_name_and_alias() {
        let schema = CommandSchema {
            id: "demo payload set".into(),
            cli: Cli::Az,
            path: v(&["demo", "payload", "set"]),
            summary: "Set a payload".into(),
            description: None,
            examples: vec![],
            risk: Risk::Medium,
            status: None,
            supports_json_output: false,
            params: vec![
                ParamSchema {
                    name: "--payload".into(),
                    aliases: vec![],
                    kind: ParamType::String,
                    required: false,
                    default: None,
                    choices: None,
                    help: String::new(),
                    secret: Some(true),
                    resolver: None,
                    group: None,
                },
                ParamSchema {
                    name: "--body-data".into(),
                    aliases: vec!["-d".into()],
                    kind: ParamType::String,
                    required: false,
                    default: None,
                    choices: None,
                    help: String::new(),
                    secret: Some(true),
                    resolver: None,
                    group: None,
                },
            ],
            source: Source { generated_from: GeneratedFrom::Help, cli_version: "1.0.0".into(), overlay: None },
        };
        let by_name = v(&["az", "demo", "payload", "set", "--payload", "hidden"]);
        assert_eq!(redact(&by_name, Some(&schema)).last().unwrap(), "***");
        assert_eq!(redact(&by_name, None).last().unwrap(), "hidden");

        let by_alias = v(&["az", "demo", "payload", "set", "-d", "hidden"]);
        assert_eq!(redact(&by_alias, Some(&schema)).last().unwrap(), "***");
        assert_eq!(redact(&by_alias, None).last().unwrap(), "hidden");
    }

    fn param(name: &str, kind: ParamType, secret: bool) -> ParamSchema {
        ParamSchema {
            name: name.into(),
            aliases: vec![],
            kind,
            required: false,
            default: None,
            choices: None,
            help: String::new(),
            secret: secret.then_some(true),
            resolver: None,
            group: None,
        }
    }

    fn schema_with(params: Vec<ParamSchema>) -> CommandSchema {
        CommandSchema {
            id: "containerapp secret set".into(),
            cli: Cli::Az,
            path: v(&["containerapp", "secret", "set"]),
            summary: "Set secrets".into(),
            description: None,
            examples: vec![],
            risk: Risk::Medium,
            status: None,
            supports_json_output: false,
            params,
            source: Source { generated_from: GeneratedFrom::Knack, cli_version: "1.0.0".into(), overlay: None },
        }
    }

    #[test]
    fn masks_every_list_item_after_a_secret_flag() {
        let argv = v(&["az", "containerapp", "secret", "set", "--secrets", "a=1", "b=2", "c=3", "--name", "app"]);
        let expected = v(&["az", "containerapp", "secret", "set", "--secrets", "***", "***", "***", "--name", "app"]);
        assert_eq!(redact(&argv, None), expected);
        let schema = schema_with(vec![param("--secrets", ParamType::List, true), param("--name", ParamType::String, false)]);
        assert_eq!(redact(&argv, Some(&schema)), expected);
    }

    #[test]
    fn secrets_flag_is_secret_by_name() {
        assert!(is_secret_flag("--secrets", &[]));
        let argv = v(&["az", "container", "create", "--secrets", "pw=x"]);
        assert_eq!(redact(&argv, None).last().unwrap(), "***");
    }

    #[test]
    fn schema_secret_value_starting_with_dashes_is_masked() {
        let schema = schema_with(vec![param("--secrets", ParamType::List, true), param("--name", ParamType::String, false)]);
        let argv = v(&["az", "containerapp", "secret", "set", "--secrets", "--weird=1", "--name", "app"]);
        assert_eq!(
            redact(&argv, Some(&schema)),
            v(&["az", "containerapp", "secret", "set", "--secrets", "***", "--name", "app"])
        );
    }

    #[test]
    fn secret_bool_flag_does_not_swallow_the_next_flag() {
        let schema = schema_with(vec![param("--use-secret", ParamType::Bool, true), param("--name", ParamType::String, false)]);
        let argv = v(&["az", "demo", "--use-secret", "--name", "app"]);
        assert_eq!(redact(&argv, Some(&schema)), argv);
    }

    #[test]
    fn schemaless_secret_value_starting_with_one_dash_is_masked() {
        let argv = v(&["az", "login", "--password", "-Xy", "--tenant", "t"]);
        assert_eq!(redact(&argv, None), v(&["az", "login", "--password", "***", "--tenant", "t"]));
    }

    #[test]
    fn masking_stops_at_the_next_flag() {
        let argv = v(&["az", "login", "--password", "pw", "--tenant", "t"]);
        assert_eq!(redact(&argv, None), v(&["az", "login", "--password", "***", "--tenant", "t"]));
    }
}
