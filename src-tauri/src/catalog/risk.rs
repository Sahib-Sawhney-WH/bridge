use super::schema::Risk;

const HIGH: [&str; 7] = ["delete", "purge", "remove", "reset", "restore", "revoke", "disable"];
const MEDIUM: [&str; 5] = ["create", "update", "set", "assign", "add"];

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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_verbs() {
        assert_eq!(risk_for_verb("delete"), Risk::High);
        assert_eq!(risk_for_verb("delete-billing-policy"), Risk::High);
        assert_eq!(risk_for_verb("purge"), Risk::High);
        assert_eq!(risk_for_verb("set"), Risk::Medium);
        assert_eq!(risk_for_verb("create-service-principal"), Risk::Medium);
        assert_eq!(risk_for_verb("list"), Risk::Low);
        assert_eq!(risk_for_verb("show"), Risk::Low);
        assert_eq!(risk_for_verb("who"), Risk::Low);
    }
}
