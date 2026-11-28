//! Which confirmation a run needs. Pure, so the backend check and the UI prompt share one rule.
use serde::Serialize;

use crate::catalog::risk::risk_for_verb;
use crate::catalog::schema::Risk;

/// Flag groups whose value names the thing a command acts on, in priority order.
/// Equivalent aliases share one group so last-wins scanning works across e.g. `--name` and `-n`.
const TARGET_FLAG_GROUPS: &[&[&str]] = &[
    &["--name", "-n"],
    &["--resource-group", "-g"],
    &["--environment", "-env", "-e"],
    &["--id"],
];

fn is_false(b: &bool) -> bool {
    !*b
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Gate {
    None,
    Repeat,
    /// `hint` names where `expected` came from (a flag, or "context name"); it is what an error may show.
    #[serde(rename_all = "camelCase")]
    TypeName {
        expected: String,
        hint: String,
        #[serde(default, skip_serializing_if = "is_false")]
        policy_triggered: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        policy_reason: Option<String>,
    },
    /// Blocked by organization policy (or a corrupt/unreadable policy file).
    Blocked { reason: String },
}

/// Builds a `Gate::TypeName` for `argv`, using the highest-priority target flag or `context_name`.
pub fn typed_confirm_gate(argv: &[String], context_name: &str) -> Gate {
    match target(argv) {
        Some((flag, value)) => Gate::TypeName { expected: value, hint: flag, policy_triggered: false, policy_reason: None },
        None => Gate::TypeName {
            expected: context_name.to_string(),
            hint: "context name".into(),
            policy_triggered: false,
            policy_reason: None,
        },
    }
}

/// Builds a policy-escalated `Gate::TypeName` carrying the optional org policy reason.
pub fn policy_typed_confirm_gate(argv: &[String], context_name: &str, reason: Option<String>) -> Gate {
    match target(argv) {
        Some((flag, value)) => Gate::TypeName { expected: value, hint: flag, policy_triggered: true, policy_reason: reason },
        None => Gate::TypeName {
            expected: context_name.to_string(),
            hint: "context name".into(),
            policy_triggered: true,
            policy_reason: reason,
        },
    }
}

pub fn gate(risk: Risk, production: bool, argv: &[String], context_name: &str) -> Gate {
    if risk != Risk::High {
        return Gate::None;
    }
    if !production {
        return Gate::Repeat;
    }
    typed_confirm_gate(argv, context_name)
}

/// The last target-flag value present in argv for the highest-priority flag group, as (flag, value).
/// Handles `--flag value` and `--flag=value`; an empty `--flag=` counts as missing; stops at `--`.
/// Taking the last occurrence across all aliases in a group matches argparse/pflag last-wins semantics
/// so a decoy flag (e.g. `--name decoy -n real`) cannot spoof the confirmation target.
fn target(argv: &[String]) -> Option<(String, String)> {
    let end = argv.iter().position(|a| a == "--").unwrap_or(argv.len());
    let slice = &argv[..end];
    for group in TARGET_FLAG_GROUPS {
        let mut found: Option<(String, String)> = None;
        for (i, arg) in slice.iter().enumerate() {
            for &flag in *group {
                if arg == flag {
                    if let Some(v) = slice.get(i + 1).filter(|v| !v.is_empty() && (!v.starts_with('-') || v.len() == 1)) {
                        found = Some((flag.to_string(), v.clone()));
                    }
                    break;
                } else if let Some(v) = arg.strip_prefix(flag).and_then(|rest| rest.strip_prefix('=')).filter(|v| !v.is_empty()) {
                    found = Some((flag.to_string(), v.to_string()));
                    break;
                }
            }
        }
        if found.is_some() {
            return found;
        }
    }
    None
}

/// The verb heuristic on the last path token. `effective_risk` uses it only when the catalog knows
/// argv's own path (so the path is trusted to end there); an unknown path reads every word instead.
pub fn risk_for_argv(argv: &[String]) -> Risk {
    argv.iter().skip(1).take_while(|a| !a.starts_with('-')).last().map(|v| risk_for_verb(v)).unwrap_or(Risk::Low)
}

/// The catalog id `argv` names: the program plus the path tokens before the first flag.
pub fn id_from_argv(argv: &[String]) -> String {
    argv.iter().take(1).chain(argv.iter().skip(1).take_while(|a| !a.starts_with('-'))).cloned().collect::<Vec<_>>().join(" ")
}

/// Longest catalog id formed by leading non-flag tokens of `argv` (ignoring trailing positional args).
pub fn match_catalog_id(argv: &[String], known: impl Fn(&str) -> bool) -> Option<String> {
    let mut id = String::new();
    let mut matched = None;
    for (i, word) in argv.iter().enumerate() {
        if i > 0 && word.starts_with('-') {
            break;
        }
        if i > 0 {
            id.push(' ');
        }
        id.push_str(word);
        if known(&id) {
            matched = Some(id.clone());
        }
    }
    matched
}

/// True when no flag interrupts the command path. Checks both boolean flags and value-taking flags
/// interleaved between subcommand words (e.g. `az keyvault --subscription s1 secret show`). When no
/// id is known, argv must be the program followed by a non-flag word.
pub fn path_is_clean(argv: &[String], known: impl Fn(&str) -> bool) -> bool {
    let Some(first) = argv.first() else {
        return false;
    };
    let first_flag = argv.iter().position(|a| a.starts_with('-'));
    // Fast path: no flags at all — just need program + at least one word.
    let Some(flag_pos) = first_flag else {
        return argv.len() >= 2;
    };
    if flag_pos <= 1 {
        return false;
    }

    // Explore subsequences that skip flags (and optionally 1 following non-flag value token for
    // flags without `=`) to detect if any known catalog command extends past `flag_pos`.
    // Fails closed (`return false`) if the exploration budget or branch cap is exhausted while
    // non-flag tokens still remain after `flag_pos`.
    let mut states: Vec<(usize, String, usize, u8)> = vec![(1, first.clone(), 0, 0)];
    let mut budget = 64usize;
    while let Some((idx, id, words, branches)) = states.pop() {
        if idx >= argv.len() || words >= 6 {
            continue;
        }
        if budget == 0 {
            return false;
        }
        budget -= 1;
        let tok = &argv[idx];
        if tok.starts_with('-') {
            // Treat flag as boolean (skip 1 token).
            states.push((idx + 1, id.clone(), words, branches));
            // Also treat flag as value-taking (skip 2 tokens) when it has no `=`.
            if !tok.contains('=') && argv.get(idx + 1).is_some_and(|n| !n.starts_with('-')) {
                if branches >= 4 {
                    // Too many ambiguous value flags to rule out an interleaved subcommand; fail closed
                    // only if there are remaining non-flag tokens after this flag+value pair.
                    if argv.get(idx + 2..).is_some_and(|rest| rest.iter().any(|r| !r.starts_with('-'))) {
                        return false;
                    }
                } else {
                    states.push((idx + 2, id, words, branches + 1));
                }
            }
            continue;
        }
        let next_id = format!("{id} {tok}");
        if known(&next_id) && idx > flag_pos {
            return false;
        }
        states.push((idx + 1, next_id, words + 1, branches));
    }
    true
}

fn is_truthy_force_flag(arg: &str) -> bool {
    if arg == "--force" {
        return true;
    }
    let Some(val) = arg.strip_prefix("--force=") else {
        return false;
    };
    !matches!(val.to_ascii_lowercase().as_str(), "false" | "0" | "f")
}

/// Flag- or CLI-specific risk elevations that depend on the full argv (e.g. `kubectl replace --force`, `azd down`).
fn argv_risk_override(argv: &[String]) -> Option<Risk> {
    let program = argv.first().map(String::as_str)?;
    let path: Vec<&str> = argv.iter().skip(1).take_while(|a| !a.starts_with('-')).map(String::as_str).collect();
    match (program, path.as_slice()) {
        ("kubectl", ["replace", ..]) if argv.iter().any(|a| is_truthy_force_flag(a)) => Some(Risk::High),
        ("kubectl", ["rollout", sub, ..]) if !matches!(*sub, "status" | "history") => Some(Risk::Medium),
        ("azd", ["down", ..]) => Some(Risk::High),
        ("azd", ["up", ..]) => Some(Risk::Medium),
        _ => None,
    }
}

/// The risk a run is gated on: the highest of the catalog risk for `command_id`, the catalog risk
/// for the longest known command prefix in `argv`, argv-specific elevations, and the verb heuristic.
/// A caller can't lower it by sending a low-risk id with a high-risk argv.
pub fn effective_risk(command_id: Option<&str>, argv: &[String], catalog_risk: impl Fn(&str) -> Option<Risk>) -> Risk {
    let matched_id = match_catalog_id(argv, |id| catalog_risk(id).is_some());
    let argv_risk = matched_id.as_deref().and_then(&catalog_risk);
    // An argv path the catalog doesn't know can hide its verb behind a flag, so every word counts.
    // A known argv path uses its matched command path's verb (not trailing positional resource names).
    let verb = match &matched_id {
        Some(id) => id.split_whitespace().skip(1).last().map(risk_for_verb).unwrap_or(Risk::Low),
        None => risk_for_any_word(argv),
    };
    [command_id.and_then(&catalog_risk), argv_risk, argv_risk_override(argv), Some(verb)]
        .into_iter()
        .flatten()
        .max()
        .unwrap_or(Risk::Low)
}

/// The highest verb-heuristic risk of any non-flag word after the program.
fn risk_for_any_word(argv: &[String]) -> Risk {
    argv.iter().skip(1).filter(|a| !a.starts_with('-')).map(|a| risk_for_verb(a)).max().unwrap_or(Risk::Low)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn v(items: &[&str]) -> Vec<String> {
        items.iter().map(|s| s.to_string()).collect()
    }

    fn tn(expected: &str, hint: &str) -> Gate {
        Gate::TypeName { expected: expected.into(), hint: hint.into(), policy_triggered: false, policy_reason: None }
    }

    #[test]
    fn table() {
        let argv = v(&["az", "group", "delete", "--name", "rg-x"]);
        assert_eq!(gate(Risk::Low, false, &argv, "C"), Gate::None);
        assert_eq!(gate(Risk::Low, true, &argv, "C"), Gate::None);
        assert_eq!(gate(Risk::Medium, false, &argv, "C"), Gate::None);
        assert_eq!(gate(Risk::Medium, true, &argv, "C"), Gate::None);
        assert_eq!(gate(Risk::High, false, &argv, "C"), Gate::Repeat);
        assert_eq!(gate(Risk::High, true, &argv, "C"), tn("rg-x", "--name"));
    }

    #[test]
    fn expected_name_follows_flag_priority_and_forms() {
        let t = |a: &[&str]| gate(Risk::High, true, &v(a), "Contoso");
        assert_eq!(t(&["az", "x", "delete", "-g", "rg", "-n", "vm1"]), tn("vm1", "-n"));
        assert_eq!(t(&["az", "group", "delete", "--resource-group=rg-y"]), tn("rg-y", "--resource-group"));
        assert_eq!(t(&["pac", "env", "delete", "-env", "https://c.crm.dynamics.com/"]), tn("https://c.crm.dynamics.com/", "-env"));
        assert_eq!(t(&["az", "x", "delete", "--id", "/subs/1"]), tn("/subs/1", "--id"));
        assert_eq!(t(&["az", "x", "purge", "--yes"]), tn("Contoso", "context name"));
    }

    #[test]
    fn a_flag_without_a_value_is_skipped() {
        assert_eq!(
            gate(Risk::High, true, &v(&["az", "x", "delete", "--name", "--yes"]), "Contoso"),
            tn("Contoso", "context name")
        );
    }

    #[test]
    fn an_empty_equals_value_is_skipped() {
        // Otherwise `expected` would be "" and an empty confirmation would pass.
        assert_eq!(
            gate(Risk::High, true, &v(&["az", "x", "delete", "--name="]), "Contoso"),
            tn("Contoso", "context name")
        );
        // The same hole through `--name ""` (an empty argv element).
        assert_eq!(
            gate(Risk::High, true, &v(&["az", "x", "delete", "--name", ""]), "Contoso"),
            tn("Contoso", "context name")
        );
    }

    #[test]
    fn serializes_for_the_ui() {
        let j = serde_json::to_value(tn("a", "--name")).unwrap();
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

    #[test]
    fn an_unknown_command_reads_every_word_for_risk() {
        // A global flag before the path hides `delete` from the last-token reading; the catalog knows nothing here.
        let argv = v(&["az", "group", "--only-show-errors", "delete", "-n", "x"]);
        let risk = effective_risk(None, &argv, |_| None);
        assert_eq!(risk, Risk::High);
        assert_eq!(gate(risk, true, &argv, "C"), tn("x", "-n"));
    }

    #[test]
    fn a_known_low_command_id_cannot_vouch_for_an_unknown_argv_path() {
        let catalog = |id: &str| if id == "az group list" { Some(Risk::Low) } else { None };
        let argv = v(&["az", "group", "--only-show-errors", "delete", "-n", "x"]);
        assert_eq!(effective_risk(Some("az group list"), &argv, catalog), Risk::High);
    }

    #[test]
    fn the_path_check_alone_accepts_a_flag_before_the_path_when_nothing_is_known() {
        // Documents the fallback: path_is_clean does not catch this; effective_risk must.
        assert!(path_is_clean(&v(&["az", "group", "--only-show-errors", "delete"]), |_| false));
    }

    #[test]
    fn kubectl_replace_force_and_azd_down_are_high_risk() {
        let replace_only = v(&["kubectl", "replace", "-f", "pod.yaml"]);
        let replace_force = v(&["kubectl", "replace", "-f", "pod.yaml", "--force"]);
        let replace_force_eq = v(&["kubectl", "replace", "-f", "pod.yaml", "--force=true"]);
        let catalog = |id: &str| if id == "kubectl replace" { Some(Risk::Medium) } else { None };

        assert_eq!(effective_risk(Some("kubectl replace"), &replace_only, catalog), Risk::Medium);
        assert_eq!(effective_risk(Some("kubectl replace"), &replace_force, catalog), Risk::High);
        assert_eq!(effective_risk(Some("kubectl replace"), &replace_force_eq, catalog), Risk::High);

        let down = v(&["azd", "down", "-e", "prod"]);
        assert_eq!(effective_risk(None, &down, |_| None), Risk::High);
        assert_eq!(gate(Risk::High, true, &down, "Contoso"), tn("prod", "-e"));
    }

    #[test]
    fn path_must_come_before_flags() {
        let known = |id: &str| matches!(id, "az group delete" | "az group list" | "pac env list");
        assert!(path_is_clean(&v(&["az", "group", "delete", "--name", "rg"]), known));
        // Flag values are words too; the longest known id still ends at "list".
        assert!(path_is_clean(&v(&["az", "group", "list", "--query", "[].name"]), known));
        assert!(!path_is_clean(&v(&["az", "--debug", "group", "delete", "--name", "rg"]), known));
        assert!(!path_is_clean(&v(&["az", "group", "--debug", "delete"]), known));
        assert!(path_is_clean(&v(&["pac", "env", "list"]), known));
        // Unknown commands: a word right after the program, and no flag before it.
        assert!(path_is_clean(&v(&["az", "widget", "frob", "--x", "1"]), known));
        assert!(!path_is_clean(&v(&["az", "--x", "widget"]), known));
        assert!(!path_is_clean(&v(&["az"]), known));
    }

    #[test]
    fn value_taking_flags_between_subcommands_are_rejected_and_positional_args_preserve_catalog_risk() {
        let known = |id: &str| {
            matches!(
                id,
                "az keyvault secret show" | "kubectl create secret" | "kubectl get" | "kubectl replace" | "azd env set"
            )
        };
        assert!(!path_is_clean(&v(&["az", "keyvault", "--subscription", "s1", "secret", "show"]), known));
        assert!(!path_is_clean(&v(&["az", "keyvault", "--debug", "--subscription", "s1", "secret", "show"]), known));
        assert!(!path_is_clean(&v(&["kubectl", "create", "-n", "prod", "secret", "generic", "db"]), known));
        assert!(!path_is_clean(&v(&["azd", "env", "-e", "prod", "set", "API_KEY", "s3cr3t"]), known));
        assert!(path_is_clean(&v(&["kubectl", "get", "-n", "prod", "pods"]), known));

        let catalog = |id: &str| match id {
            "kubectl get" => Some(Risk::Low),
            "kubectl replace" => Some(Risk::Medium),
            _ => None,
        };
        // Positional resource name containing "delete" must not elevate `kubectl get` to High.
        assert_eq!(effective_risk(None, &v(&["kubectl", "get", "pod", "delete-job-1"]), catalog), Risk::Low);
        // pflag truthy forms for --force elevate `kubectl replace` to High.
        assert_eq!(effective_risk(None, &v(&["kubectl", "replace", "--force=1", "-f", "pod.yaml"]), catalog), Risk::High);
        assert_eq!(effective_risk(None, &v(&["kubectl", "replace", "--force=t", "-f", "pod.yaml"]), catalog), Risk::High);
        assert_eq!(effective_risk(None, &v(&["kubectl", "replace", "--force=false", "-f", "pod.yaml"]), catalog), Risk::Medium);
        // Duplicate target flags (including across aliases `--name` / `-n`) use last-wins so a decoy cannot spoof the confirmation target.
        assert_eq!(
            gate(Risk::High, true, &v(&["az", "group", "delete", "--name", "decoy", "--name", "prod-rg"]), "C"),
            tn("prod-rg", "--name")
        );
        assert_eq!(
            gate(Risk::High, true, &v(&["az", "group", "delete", "--name", "decoy", "-n", "prod-rg"]), "C"),
            tn("prod-rg", "-n")
        );
        // 5+ interleaved value flags before a subcommand must fail closed instead of exhausting branch budget and passing.
        assert!(!path_is_clean(
            &v(&["az", "keyvault", "-s", "1", "-s", "2", "-s", "3", "-s", "4", "-s", "5", "secret", "show"]),
            known
        ));
    }
}
