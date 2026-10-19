//! The only way a command reaches history or logs. Secret values become "***".
use crate::catalog::schema::CommandSchema;

pub const REDACTED: &str = "***";
const SECRET_FLAGS: [&str; 8] = [
    "--password", "--client-secret", "--clientsecret", "--secret", "--certificatepassword",
    "--certificate-password", "--token", "--sas-token",
];

/// Flag-name heuristic, used when the schema doesn't say (or isn't known).
pub fn is_secret_flag(flag: &str, path: &[String]) -> bool {
    let f = flag.to_ascii_lowercase();
    if SECRET_FLAGS.contains(&f.as_str()) || f.ends_with("-key") || f.ends_with("-password") {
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
}
