//! The only way a command reaches history or logs. Secret values become "***".
use crate::catalog::schema::CommandSchema;

pub const REDACTED: &str = "***";
const SECRET_FLAGS: [&str; 9] = [
    "--password", "--client-secret", "--clientsecret", "--secret", "--certificatepassword",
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

pub fn redact(argv: &[String], schema: Option<&CommandSchema>) -> Vec<String> {
    let path: Vec<String> = argv.iter().skip(1).take_while(|a| !a.starts_with('-')).cloned().collect();
    let secret = |flag: &str| -> bool {
        let from_schema = schema.and_then(|s| {
            s.params
                .iter()
                .find(|p| p.name == flag || p.aliases.iter().any(|a| a == flag))
                .map(|p| p.secret.unwrap_or(false))
        });
        from_schema.unwrap_or(false) || is_secret_flag(flag, &path)
    };
    let mut out = Vec::with_capacity(argv.len());
    let mut mask_next = false;
    for arg in argv {
        if mask_next && !arg.starts_with("--") {
            out.push(REDACTED.to_string());
            mask_next = false;
            continue;
        }
        mask_next = false;
        if let Some((flag, _)) = arg.split_once('=').filter(|(f, _)| f.starts_with('-')) {
            if secret(flag) {
                out.push(format!("{flag}={REDACTED}"));
                continue;
            }
        }
        if arg.starts_with('-') && secret(arg) {
            mask_next = true;
        }
        out.push(arg.clone());
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::catalog::schema::{Cli, GeneratedFrom, ParamSchema, ParamType, Risk, Source};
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
}
