//! The only way a command reaches history or logs. Secret values become "***".
use crate::catalog::schema::{CommandSchema, ParamType};

pub const REDACTED: &str = "***";
const SECRET_FLAGS: [&str; 10] = [
    "--password", "--client-secret", "--clientsecret", "--secret", "--secrets", "--certificatepassword",
    "--certificate-password", "--token", "--sas-token", "--connection-string",
];

/// Words that make a result field look secret. Mirrored in `src/features/runbooks/keep.ts`.
pub const SECRET_FIELD_WORDS: &[&str] = &["secret", "password", "passwd", "token", "credential", "connectionstring"];

/// True when a result field (a dotted path, judged by its last segment) looks like it holds a secret:
/// lowercased with `_` and `-` removed, it contains a secret word or ends with `key` or `keys`.
pub fn is_secret_field(field: &str) -> bool {
    let last = field.rsplit('.').next().unwrap_or(field);
    let name: String = last.chars().filter(|c| *c != '_' && *c != '-').collect::<String>().to_lowercase();
    SECRET_FIELD_WORDS.iter().any(|w| name.contains(w)) || name.ends_with("key") || name.ends_with("keys")
}

/// Flag-name heuristic, used when the schema doesn't say (or isn't known).
pub fn is_secret_flag(flag: &str, path: &[String]) -> bool {
    let f = flag.to_ascii_lowercase();
    let norm: String = f.trim_start_matches('-').chars().filter(|c| *c != '-' && *c != '_').collect();
    if SECRET_FLAGS.contains(&f.as_str())
        || f.ends_with("-key")
        || f.ends_with("-password")
        || f.ends_with("-token")
        || f.ends_with("-secret")
        || (f.starts_with("--")
            && (norm.ends_with("password")
                || norm.ends_with("passwd")
                || norm.ends_with("secret")
                || norm.ends_with("secrets")
                || norm.ends_with("token")
                || norm.ends_with("apikey")
                || norm.ends_with("clientkey")
                || norm.ends_with("privatekey")
                || norm.ends_with("accesskey")
                || norm.ends_with("accountkey")
                || norm.ends_with("primarykey")
                || norm.ends_with("secondarykey")
                || norm.ends_with("signingkey")
                || norm.ends_with("masterkey")
                || norm.ends_with("encryptionkey")))
    {
        return true;
    }
    // `az login -p` is the short alias of `--password`.
    if f == "-p" && path.first().is_some_and(|p| p == "login") {
        return true;
    }
    // `az keyvault secret set --value` carries the secret itself.
    if f == "--value" && path.iter().any(|p| p == "secret") {
        return true;
    }
    // `kubectl create secret ... --from-literal` carries secret key=value pairs.
    f == "--from-literal" && path.iter().any(|p| p == "create") && path.iter().any(|p| p == "secret")
}

/// Extracts subcommand words from `argv[1..]`, skipping common global value-taking flags
/// (e.g., `kubectl create -n prod secret ...` or `azd env -e prod set ...`) so flag placement
/// between subcommands cannot defeat subcommand-aware secret redaction.
fn subcommand_words(argv: &[String]) -> Vec<String> {
    const GLOBAL_VALUE_FLAGS: [&str; 9] = [
        "-n", "--namespace", "-e", "--environment", "--subscription", "--context", "-C", "--cwd", "--output",
    ];
    let mut words = Vec::new();
    let mut skip_next = false;
    for arg in argv.iter().skip(1) {
        if skip_next {
            skip_next = false;
            continue;
        }
        if arg == "--" {
            break;
        }
        if arg.starts_with('-') {
            if !arg.contains('=') && (GLOBAL_VALUE_FLAGS.contains(&arg.as_str()) || arg == "-o") {
                skip_next = true;
            }
            continue;
        }
        words.push(arg.clone());
        if words.len() >= 4 {
            break;
        }
    }
    words
}

/// `azd env set <KEY> <VALUE>` (or `azd env set <KEY>=<VALUE>`) takes its value positionally;
/// treat every value as secret so it never reaches history, logs, or saved runbooks.
fn mask_azd_env_set(argv: &[String], out: &mut [String]) {
    if argv.first().map(String::as_str) != Some("azd") {
        return;
    }
    const VALUE_FLAGS: [&str; 6] = ["-e", "--environment", "-C", "--cwd", "--output", "-o"];
    const BOOL_FLAGS: [&str; 4] = ["-h", "--help", "--debug", "--no-prompt"];
    // Locate `env` then `set` even if flags (like `-e prod`) appear between them.
    let mut skip_next = false;
    let mut seen_env = false;
    let mut set_idx = None;
    for (i, arg) in argv.iter().enumerate().skip(1) {
        if skip_next {
            skip_next = false;
            continue;
        }
        if arg == "--" {
            break;
        }
        if arg.starts_with('-') {
            if !arg.contains('=') && VALUE_FLAGS.contains(&arg.as_str()) {
                skip_next = true;
            }
            continue;
        }
        if !seen_env {
            if arg != "env" {
                return;
            }
            seen_env = true;
        } else {
            if arg != "set" {
                return;
            }
            set_idx = Some(i);
            break;
        }
    }
    let Some(start) = set_idx.map(|i| i + 1) else {
        return;
    };
    let mut skip_next = false;
    let mut after_double_dash = false;
    let mut positional = 0usize;
    for (i, arg) in argv.iter().enumerate().skip(start) {
        if skip_next {
            skip_next = false;
            continue;
        }
        if !after_double_dash {
            if arg == "--" {
                after_double_dash = true;
                continue;
            }
            let is_known_flag = VALUE_FLAGS.contains(&arg.as_str())
                || BOOL_FLAGS.contains(&arg.as_str())
                || VALUE_FLAGS.iter().any(|f| arg.strip_prefix(f).is_some_and(|r| r.starts_with('=')));
            if is_known_flag {
                if !arg.contains('=') && VALUE_FLAGS.contains(&arg.as_str()) {
                    skip_next = true;
                }
                continue;
            }
            // Before we have a KEY, skip any unrecognized flags; once KEY is seen, a `-`-prefixed
            // token that isn't a known azd flag is treated as the secret VALUE (e.g. `-mysecret`).
            if positional == 0 && arg.starts_with('-') {
                continue;
            }
        }
        if positional == 0 {
            if let Some((key, _)) = arg.split_once('=') {
                if !key.is_empty() {
                    out[i] = format!("{key}={REDACTED}");
                } else {
                    out[i] = REDACTED.to_string();
                }
                continue;
            }
        }
        positional += 1;
        if positional >= 2 {
            out[i] = REDACTED.to_string();
        }
    }
}

/// Masks every value of a secret flag. List params arrive as one token per item, so every token
/// after a secret flag is masked up to the next token that starts with `-`. When the schema says the
/// secret param takes a value, its first value is masked even if it starts with `-`. Without a schema
/// entry, the first value is masked unless it starts with `--`, so `--password -Xy` stays hidden.
pub fn redact(argv: &[String], schema: Option<&CommandSchema>) -> Vec<String> {
    let path = subcommand_words(argv);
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
        // Python argparse accepts attached short values like `az login -phunter2`.
        if arg.len() > 2 && arg.starts_with("-p") && !arg.starts_with("--") && secret("-p") {
            out.push(format!("-p{REDACTED}"));
            continue;
        }
        if arg.starts_with('-') && secret(arg) {
            masking = true;
            force_next = takes_value(arg);
            loose_next = param(arg).is_none();
        }
        out.push(arg.clone());
    }
    mask_azd_env_set(argv, &mut out);
    out
}

fn secret_pairs() -> Option<&'static regex::Regex> {
    static RE: std::sync::OnceLock<Option<regex::Regex>> = std::sync::OnceLock::new();
    RE.get_or_init(|| {
        regex::Regex::new(r#"(?i)((?:api[-_]?key|authorization|password|secret|token|key|sig)"?\s*[:=]\s*"?)[^&\s",}]+"#).ok()
    })
    .as_ref()
}

fn bearer_tokens() -> Option<&'static regex::Regex> {
    static RE: std::sync::OnceLock<Option<regex::Regex>> = std::sync::OnceLock::new();
    RE.get_or_init(|| regex::Regex::new(r#"(?i)(\bbearer\s+)[^\s"',}]+"#).ok()).as_ref()
}

fn url_userinfo() -> Option<&'static regex::Regex> {
    static RE: std::sync::OnceLock<Option<regex::Regex>> = std::sync::OnceLock::new();
    RE.get_or_init(|| regex::Regex::new(r"(://)[^/\s@]+@").ok()).as_ref()
}

fn jwts() -> Option<&'static regex::Regex> {
    static RE: std::sync::OnceLock<Option<regex::Regex>> = std::sync::OnceLock::new();
    RE.get_or_init(|| regex::Regex::new(r"eyJ[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]+){1,2}").ok()).as_ref()
}

/// Scrubs secret patterns from a single string while preserving its whitespace (used for
/// defensive re-redaction of individual argv elements and context values in audit exports).
pub fn scrub_secret_patterns(text: &str) -> String {
    let mut out = text.to_string();
    if let Some(re) = url_userinfo() {
        out = re.replace_all(&out, format!("${{1}}{REDACTED}@")).into_owned();
    }
    if let Some(re) = bearer_tokens() {
        out = re.replace_all(&out, format!("${{1}}{REDACTED}")).into_owned();
    }
    if let Some(re) = secret_pairs() {
        out = re.replace_all(&out, format!("${{1}}{REDACTED}")).into_owned();
    }
    if let Some(re) = jwts() {
        out = re.replace_all(&out, REDACTED).into_owned();
    }
    out
}

/// Free text from a CLI (an error line) with secret-looking values masked:
/// - values after secret flags, by `redact`'s rules;
/// - URL userinfo (`https://user:pass@host`);
/// - values after `password=`, `secret=`, `token=`, `key=`, `sig=`, and `api-key:`;
/// - the token after "Bearer" (including JSON-quoted forms);
/// - anything shaped like a JWT.
///
/// Whitespace collapses to single spaces.
pub fn redact_text(text: &str) -> String {
    let words: Vec<String> = text.split_whitespace().map(String::from).collect();
    let after_bearer: Vec<bool> = std::iter::once(false).chain(words.iter().map(|w| w.eq_ignore_ascii_case("bearer"))).collect();
    let joined = redact(&words, None)
        .into_iter()
        .zip(after_bearer)
        .map(|(w, bearer)| if bearer { REDACTED.to_string() } else { w })
        .collect::<Vec<_>>()
        .join(" ");
    scrub_secret_patterns(&joined)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::catalog::schema::{Cli, GeneratedFrom, ParamSchema, Risk, Source};
    use crate::paths::fixtures_dir;

    #[test]
    fn secret_looking_fields() {
        for f in ["password", "clientSecret", "properties.primaryKey", "accessToken", "connection_string", "sasKeys", "tokenExpiry"] {
            assert!(is_secret_field(f), "{f}");
        }
        for f in ["EnvironmentId", "keyVaultId", "userPrincipalName", "monkeyName", "displayName"] {
            assert!(!is_secret_field(f), "{f}");
        }
    }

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
            result_fields: vec![],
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
            result_fields: vec![],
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

    #[test]
    fn masks_kubectl_secrets_and_azd_env_set_values() {
        // kubectl token, password, client-key, and create secret --from-literal
        assert_eq!(redact(&v(&["kubectl", "get", "pods", "--token", "tok1"]), None).last().unwrap(), "***");
        assert_eq!(redact(&v(&["kubectl", "get", "pods", "--password", "pw1"]), None).last().unwrap(), "***");
        assert_eq!(redact(&v(&["kubectl", "get", "pods", "--client-key", "k1"]), None).last().unwrap(), "***");
        assert_eq!(
            redact(&v(&["kubectl", "create", "secret", "generic", "db", "--from-literal=pw=hunter2"]), None),
            v(&["kubectl", "create", "secret", "generic", "db", "--from-literal=***"])
        );
        assert_eq!(
            redact(&v(&["kubectl", "create", "secret", "generic", "db", "--from-literal", "pw=hunter2"]), None),
            v(&["kubectl", "create", "secret", "generic", "db", "--from-literal", "***"])
        );
        // --from-literal on configmap (not secret) stays visible.
        assert_eq!(
            redact(&v(&["kubectl", "create", "configmap", "cfg", "--from-literal=env=dev"]), None).last().unwrap(),
            "--from-literal=env=dev"
        );
        // azd env set positional value (both `KEY VALUE` and `KEY=VALUE`, with flags before or after).
        assert_eq!(
            redact(&v(&["azd", "env", "set", "API_KEY", "s3cr3t"]), None),
            v(&["azd", "env", "set", "API_KEY", "***"])
        );
        assert_eq!(
            redact(&v(&["azd", "env", "set", "-e", "prod", "API_KEY", "s3cr3t"]), None),
            v(&["azd", "env", "set", "-e", "prod", "API_KEY", "***"])
        );
        assert_eq!(
            redact(&v(&["azd", "env", "set", "API_KEY=s3cr3t", "--environment", "prod"]), None),
            v(&["azd", "env", "set", "API_KEY=***", "--environment", "prod"])
        );
    }

    #[test]
    fn free_text_masks_each_pattern_on_its_own() {
        // One input per pattern: a combined input would let earlier rules hide a missing later one.
        let cases = [
            ("failed --password hunter2 now", "hunter2"),
            ("sent Authorization: Bearer abc.def rejected", "abc.def"),
            ("https://x.blob.core.windows.net/c?sv=1&sig=SIGVALUE&se=2", "SIGVALUE"),
            ("bad token=TOK here", "TOK"),
            ("bad password=PW1 here", "PW1"),
            ("bad secret=SEC1 here", "SEC1"),
            ("bad key=KEY1 here", "KEY1"),
            ("bad TOKEN=UP1 here", "UP1"),
            ("jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2ln end", "eyJhbGci"),
        ];
        for (input, leaked) in cases {
            let t = redact_text(input);
            assert!(!t.contains(leaked), "{leaked} leaked from {input:?}: {t}");
            assert!(t.contains("***"), "nothing masked in {input:?}: {t}");
        }
        assert_eq!(redact_text("login failed for --password hunter2"), "login failed for --password ***");
        assert_eq!(redact_text("https://h/c?sv=1&sig=S&se=2"), "https://h/c?sv=1&sig=***&se=2");
    }

    #[test]
    fn free_text_keeps_ordinary_messages() {
        assert_eq!(redact_text("ERROR: Please run 'az login' to setup account."), "ERROR: Please run 'az login' to setup account.");
        assert_eq!(redact_text("  two   spaces\there "), "two spaces here");
    }

    #[test]
    fn masks_interleaved_flags_dash_prefixed_azd_values_and_camelcase_flags() {
        assert_eq!(
            redact(&v(&["kubectl", "create", "-n", "prod", "secret", "generic", "db", "--from-literal=pw=hunter2"]), None),
            v(&["kubectl", "create", "-n", "prod", "secret", "generic", "db", "--from-literal=***"])
        );
        assert_eq!(
            redact(&v(&["azd", "env", "-e", "prod", "set", "API_KEY", "s3cr3t"]), None),
            v(&["azd", "env", "-e", "prod", "set", "API_KEY", "***"])
        );
        assert_eq!(
            redact(&v(&["azd", "env", "set", "API_KEY", "-mysecret"]), None),
            v(&["azd", "env", "set", "API_KEY", "***"])
        );
        assert_eq!(
            redact(&v(&["azd", "env", "set", "--", "API_KEY", "-mysecret"]), None),
            v(&["azd", "env", "set", "--", "API_KEY", "***"])
        );
        for flag in ["--apiKey", "--accessToken", "--adminPassword", "--appSecret"] {
            assert_eq!(redact(&v(&["pac", "auth", "create", flag, "val"]), None).last().unwrap(), "***", "{flag}");
        }
        assert_eq!(redact(&v(&["az", "login", "-phunter2"]), None), v(&["az", "login", "-p***"]));
    }
}
