//! Which confirmation a run needs. Pure, so the backend check and the UI prompt share one rule.
use serde::Serialize;

use crate::catalog::risk::risk_for_verb;
use crate::catalog::schema::Risk;

/// Flags whose value names the thing a command acts on, in priority order.
const TARGET_FLAGS: [&str; 7] = ["--name", "-n", "--resource-group", "-g", "--environment", "-env", "--id"];

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Gate {
    None,
    Repeat,
    /// `hint` names where `expected` came from (a flag, or "context name"); it is what an error may show.
    TypeName { expected: String, hint: String },
}

pub fn gate(risk: Risk, production: bool, argv: &[String], context_name: &str) -> Gate {
    if risk != Risk::High {
        return Gate::None;
    }
    if !production {
        return Gate::Repeat;
    }
    match target(argv) {
        Some((flag, value)) => Gate::TypeName { expected: value, hint: flag },
        None => Gate::TypeName { expected: context_name.to_string(), hint: "context name".into() },
    }
}

/// The first TARGET_FLAGS value present in argv, as (flag, value). Handles `--flag value` and
/// `--flag=value`; an empty `--flag=` counts as missing.
fn target(argv: &[String]) -> Option<(String, String)> {
    for flag in TARGET_FLAGS {
        for (i, arg) in argv.iter().enumerate() {
            if arg == flag {
                if let Some(v) = argv.get(i + 1).filter(|v| !v.is_empty() && (!v.starts_with('-') || v.len() == 1)) {
                    return Some((flag.to_string(), v.clone()));
                }
            } else if let Some(v) = arg.strip_prefix(flag).and_then(|rest| rest.strip_prefix('=')).filter(|v| !v.is_empty()) {
                return Some((flag.to_string(), v.to_string()));
            }
        }
    }
    None
}

/// Risk when no catalog entry is known: the verb heuristic on the last path token.
pub fn risk_for_argv(argv: &[String]) -> Risk {
    argv.iter().skip(1).take_while(|a| !a.starts_with('-')).last().map(|v| risk_for_verb(v)).unwrap_or(Risk::Low)
}

/// The catalog id `argv` names: the program plus the path tokens before the first flag.
pub fn id_from_argv(argv: &[String]) -> String {
    argv.iter().take(1).chain(argv.iter().skip(1).take_while(|a| !a.starts_with('-'))).cloned().collect::<Vec<_>>().join(" ")
}

/// The risk a run is gated on: the highest of the catalog risk for `command_id`, the catalog risk
/// for the command `argv` itself names, and the verb heuristic on `argv`. A caller can't lower it
/// by sending a low-risk id with a high-risk argv.
pub fn effective_risk(command_id: Option<&str>, argv: &[String], catalog_risk: impl Fn(&str) -> Option<Risk>) -> Risk {
    [command_id.and_then(&catalog_risk), catalog_risk(&id_from_argv(argv)), Some(risk_for_argv(argv))]
        .into_iter()
        .flatten()
        .max()
        .unwrap_or(Risk::Low)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn v(items: &[&str]) -> Vec<String> {
        items.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn table() {
        let argv = v(&["az", "group", "delete", "--name", "rg-x"]);
        assert_eq!(gate(Risk::Low, false, &argv, "C"), Gate::None);
        assert_eq!(gate(Risk::Low, true, &argv, "C"), Gate::None);
        assert_eq!(gate(Risk::Medium, false, &argv, "C"), Gate::None);
        assert_eq!(gate(Risk::Medium, true, &argv, "C"), Gate::None);
        assert_eq!(gate(Risk::High, false, &argv, "C"), Gate::Repeat);
        assert_eq!(gate(Risk::High, true, &argv, "C"), Gate::TypeName { expected: "rg-x".into(), hint: "--name".into() });
    }

    #[test]
    fn expected_name_follows_flag_priority_and_forms() {
        let t = |a: &[&str]| gate(Risk::High, true, &v(a), "Contoso");
        assert_eq!(t(&["az", "x", "delete", "-g", "rg", "-n", "vm1"]), Gate::TypeName { expected: "vm1".into(), hint: "-n".into() });
        assert_eq!(t(&["az", "group", "delete", "--resource-group=rg-y"]), Gate::TypeName { expected: "rg-y".into(), hint: "--resource-group".into() });
        assert_eq!(t(&["pac", "env", "delete", "-env", "https://c.crm.dynamics.com/"]), Gate::TypeName { expected: "https://c.crm.dynamics.com/".into(), hint: "-env".into() });
        assert_eq!(t(&["az", "x", "delete", "--id", "/subs/1"]), Gate::TypeName { expected: "/subs/1".into(), hint: "--id".into() });
        assert_eq!(t(&["az", "x", "purge", "--yes"]), Gate::TypeName { expected: "Contoso".into(), hint: "context name".into() });
    }

    #[test]
    fn a_flag_without_a_value_is_skipped() {
        assert_eq!(
            gate(Risk::High, true, &v(&["az", "x", "delete", "--name", "--yes"]), "Contoso"),
            Gate::TypeName { expected: "Contoso".into(), hint: "context name".into() }
        );
    }

    #[test]
    fn an_empty_equals_value_is_skipped() {
        // Otherwise `expected` would be "" and an empty confirmation would pass.
        assert_eq!(
            gate(Risk::High, true, &v(&["az", "x", "delete", "--name="]), "Contoso"),
            Gate::TypeName { expected: "Contoso".into(), hint: "context name".into() }
        );
        // The same hole through `--name ""` (an empty argv element).
        assert_eq!(
            gate(Risk::High, true, &v(&["az", "x", "delete", "--name", ""]), "Contoso"),
            Gate::TypeName { expected: "Contoso".into(), hint: "context name".into() }
        );
    }

    #[test]
    fn serializes_for_the_ui() {
        let j = serde_json::to_value(Gate::TypeName { expected: "a".into(), hint: "--name".into() }).unwrap();
        assert_eq!(j, serde_json::json!({"kind": "typeName", "expected": "a", "hint": "--name"}));
        assert_eq!(serde_json::to_value(Gate::Repeat).unwrap(), serde_json::json!({"kind": "repeat"}));
    }

    #[test]
    fn id_from_argv_stops_at_the_first_flag() {
        assert_eq!(id_from_argv(&v(&["az", "keyvault", "secret", "show", "--name", "s"])), "az keyvault secret show");
        assert_eq!(id_from_argv(&v(&["pac", "env", "list"])), "pac env list");
        assert_eq!(id_from_argv(&v(&["az"])), "az");
        assert_eq!(id_from_argv(&[]), "");
    }

    #[test]
    fn effective_risk_takes_the_highest_reading() {
        let catalog = |id: &str| match id {
            "az group list" => Some(Risk::Low),
            "az group delete" => Some(Risk::High),
            "az keyvault secret show" => Some(Risk::High),
            "az demo frob" => Some(Risk::Medium),
            _ => None,
        };
        // A low-risk id can't hide a high-risk argv.
        assert_eq!(effective_risk(Some("az group list"), &v(&["az", "group", "delete", "-n", "x"]), catalog), Risk::High);
        // Without an id, the argv's own catalog entry (overlays included) counts.
        assert_eq!(effective_risk(None, &v(&["az", "keyvault", "secret", "show", "-n", "s"]), catalog), Risk::High);
        // Medium beats Low.
        assert_eq!(effective_risk(Some("az group list"), &v(&["az", "demo", "frob"]), catalog), Risk::Medium);
        assert_eq!(effective_risk(Some("az group list"), &v(&["az", "group", "list"]), catalog), Risk::Low);
        // Unknown everywhere: the verb heuristic alone.
        assert_eq!(effective_risk(None, &v(&["az", "x", "purge"]), |_| None), Risk::High);
    }

    #[test]
    fn risk_from_argv_uses_the_last_path_token() {
        assert_eq!(risk_for_argv(&v(&["az", "group", "delete", "-n", "x"])), Risk::High);
        assert_eq!(risk_for_argv(&v(&["az", "group", "list"])), Risk::Low);
        assert_eq!(risk_for_argv(&v(&["pac"])), Risk::Low);
    }
}
