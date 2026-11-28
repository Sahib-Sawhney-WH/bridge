use super::schema::{Cli, Risk};

const HIGH: [&str; 9] = ["delete", "purge", "remove", "reset", "restore", "revoke", "disable", "drain", "cordon"];
const MEDIUM: [&str; 16] = [
    "create", "update", "set", "assign", "add", "apply", "scale", "rollout", "deploy", "publish",
    "replace", "patch", "edit", "taint", "uncordon", "provision",
];

/// Base risk from the command's last path segment. pac verbs are hyphenated
/// ("delete-billing-policy"), so the first word decides.
pub fn risk_for_verb(verb: &str) -> Risk {
    let lower = verb.to_ascii_lowercase();
    let first = lower.split('-').next().unwrap_or(&lower);
    if HIGH.contains(&first) {
        Risk::High
    } else if MEDIUM.contains(&first) {
        Risk::Medium
    } else {
        Risk::Low
    }
}

/// CLI- and path-aware base risk so safety does not rely solely on overlays loading.
pub fn risk_for_path(cli: Cli, path: &[String]) -> Risk {
    let verb = path.last().map(|s| risk_for_verb(s)).unwrap_or(Risk::Low);
    let extra = match (cli, path.first().map(String::as_str)) {
        (Cli::Azd, Some("down")) => Risk::High,
        (Cli::Azd, Some("up")) => Risk::Medium,
        (Cli::Kubectl, Some("rollout")) => match path.get(1).map(String::as_str) {
            Some("status" | "history") => Risk::Low,
            _ => Risk::Medium,
        },
        _ => Risk::Low,
    };
    verb.max(extra)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_verbs() {
        assert_eq!(risk_for_verb("delete"), Risk::High);
        assert_eq!(risk_for_verb("delete-billing-policy"), Risk::High);
        assert_eq!(risk_for_verb("purge"), Risk::High);
        assert_eq!(risk_for_verb("drain"), Risk::High);
        assert_eq!(risk_for_verb("cordon"), Risk::High);
        assert_eq!(risk_for_verb("set"), Risk::Medium);
        assert_eq!(risk_for_verb("apply"), Risk::Medium);
        assert_eq!(risk_for_verb("scale"), Risk::Medium);
        assert_eq!(risk_for_verb("deploy"), Risk::Medium);
        assert_eq!(risk_for_verb("publish"), Risk::Medium);
        assert_eq!(risk_for_verb("create-service-principal"), Risk::Medium);
        assert_eq!(risk_for_verb("list"), Risk::Low);
        assert_eq!(risk_for_verb("show"), Risk::Low);
        assert_eq!(risk_for_verb("who"), Risk::Low);
    }
}
