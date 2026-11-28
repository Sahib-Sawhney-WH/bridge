//! Stand-in for az/pac when BRIDGE_FAKE_RUNNER=1. Echoes its arguments.
//! An argument "slow" makes it take 4 s; "fail" makes it exit 1. Used for e2e state screenshots.
//! JSON output (`-o json`, `--output json` or `--json`): `group list` prints the resource-group fixture, and any other JSON
//! `list` call prints `[]`, so dropdowns are testable end to end without a real az. The step-output commands (`pac admin
//! create`, `az ad group member list`, `az ad sp create-for-rbac`) print their fictional fixtures under tests/fixtures/runbooks/outputs.
//! An argument ending in `@fail.example` makes the call fail, like the `fail` argument.
const GROUP_LIST: &str = include_str!("../../../tests/fixtures/resolvers/az-group-list.json");
const KUBECTL_NS_LIST: &str = include_str!("../../../tests/fixtures/resolvers/kubectl-ns-list.json");
const AZD_ENV_LIST: &str = include_str!("../../../tests/fixtures/resolvers/azd-env-list.json");
const KUBECTL_CONFIG_VIEW: &str = include_str!("../../../tests/fixtures/contexts/kubectl-config-view.json");
const PAC_ADMIN_CREATE: &str = include_str!("../../../tests/fixtures/runbooks/outputs/pac-admin-create.json");
const AD_GROUP_MEMBER_LIST: &str = include_str!("../../../tests/fixtures/runbooks/outputs/az-ad-group-member-list.json");
const AD_SP_CREATE_FOR_RBAC: &str = include_str!("../../../tests/fixtures/runbooks/outputs/az-ad-sp-create-for-rbac.json");

/// The canned JSON for a JSON-output call, or `None` when the args are an ordinary command.
/// Matches the command path (the leading non-flag words), so extra flags such as `--tag` are fine.
fn json_fixture(args: &[String]) -> Option<&'static str> {
    let wants_json = args.iter().any(|a| a == "--json")
        || args
            .windows(2)
            .any(|w| matches!(w[0].as_str(), "-o" | "--output") && w[1] == "json");
    if !wants_json {
        return None;
    }
    let path: Vec<&str> = args
        .iter()
        .take_while(|a| !a.starts_with('-'))
        .map(String::as_str)
        .collect();
    match path.as_slice() {
        ["group", "list"] => Some(GROUP_LIST),
        ["get", "ns"] => Some(KUBECTL_NS_LIST),
        ["env", "list"] => Some(AZD_ENV_LIST),
        ["config", "view"] => Some(KUBECTL_CONFIG_VIEW),
        ["admin", "create"] => Some(PAC_ADMIN_CREATE),
        ["ad", "group", "member", "list"] => Some(AD_GROUP_MEMBER_LIST),
        ["ad", "sp", "create-for-rbac"] => Some(AD_SP_CREATE_FOR_RBAC),
        _ if path.last().is_some_and(|w| w.starts_with("list")) => Some("[]"),
        _ => None,
    }
}

/// True when the call should fail: a `fail` argument, or a user ending in `@fail.example`.
fn fails(args: &[String]) -> bool {
    args.iter().any(|a| a == "fail" || a.ends_with("@fail.example"))
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if let Some(out) = json_fixture(&args) {
        print!("{out}");
        return;
    }
    println!("fake-run {}", args.join(" "));
    if args.iter().any(|a| a == "slow") {
        std::thread::sleep(std::time::Duration::from_secs(4));
    }
    if fails(&args) {
        eprintln!("simulated failure");
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::{fails, json_fixture};

    fn args(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn group_list_with_json_output_prints_the_fixture() {
        for flag in ["-o", "--output"] {
            let out = json_fixture(&args(&["group", "list", flag, "json"])).expect("fixture");
            let value: serde_json::Value = serde_json::from_str(out).expect("fixture is JSON");
            assert!(value.as_array().is_some_and(|a| a.len() >= 3));
        }
        assert!(json_fixture(&args(&["group", "list", "--tag", "a=b", "-o", "json"])).is_some());
    }

    #[test]
    fn other_list_commands_with_json_output_print_an_empty_list() {
        assert_eq!(json_fixture(&args(&["keyvault", "list", "-o", "json"])), Some("[]"));
        assert_eq!(json_fixture(&args(&["keyvault", "list", "--output", "json"])), Some("[]"));
    }

    #[test]
    fn pac_json_and_the_c2_paths_print_their_fixtures() {
        let pac = json_fixture(&args(&["admin", "create", "--name", "x", "--json"])).expect("pac fixture");
        let value: serde_json::Value = serde_json::from_str(pac).expect("pac fixture is JSON");
        assert_eq!(value["DisplayName"], "C2 Sandbox");

        let members = json_fixture(&args(&["ad", "group", "member", "list", "--group", "g", "-o", "json"]))
            .expect("members fixture");
        let rows: serde_json::Value = serde_json::from_str(members).expect("members fixture is JSON");
        assert_eq!(rows.as_array().map(Vec::len), Some(4));

        let sp = json_fixture(&args(&["ad", "sp", "create-for-rbac", "--name", "n", "-o", "json"])).expect("sp fixture");
        let value: serde_json::Value = serde_json::from_str(sp).expect("sp fixture is JSON");
        assert_eq!(value["displayName"], "bridge-e2e");
    }

    #[test]
    fn kubectl_and_azd_fixtures_answer_json() {
        let ns = json_fixture(&args(&["get", "ns", "-o", "json"])).expect("ns fixture");
        assert!(ns.contains("kube-system"));
        let cfg = json_fixture(&args(&["config", "view", "-o", "json"])).expect("kubeconfig fixture");
        assert!(cfg.contains("aks-northwind-prod"));
        let env = json_fixture(&args(&["env", "list", "--output", "json"])).expect("azd env fixture");
        assert!(env.contains("prod"));
    }

    #[test]
    fn a_fail_example_user_fails() {
        assert!(fails(&args(&["admin", "assign-user", "--user", "casey@fail.example"])));
        assert!(!fails(&args(&["admin", "assign-user", "--user", "avery@fabrikam.example"])));
        assert!(fails(&args(&["keyvault", "secret", "set", "fail"])));
    }

    #[test]
    fn other_commands_and_formats_keep_echoing() {
        assert!(json_fixture(&args(&["group", "list"])).is_none());
        assert!(json_fixture(&args(&["group", "list", "-o", "table"])).is_none());
        assert!(json_fixture(&args(&["keyvault", "secret", "set", "-o", "json"])).is_none());
        assert!(json_fixture(&args(&["keyvault", "secret", "set", "--name", "list-x", "-o", "json"])).is_none());
    }
}
