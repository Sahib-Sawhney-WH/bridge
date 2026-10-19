//! Stand-in for az/pac when BRIDGE_FAKE_RUNNER=1. Echoes its arguments.
//! An argument "slow" makes it take 4 s; "fail" makes it exit 1. Used for e2e state screenshots.
//! JSON output (`-o json` / `--output json`): `group list` prints the resource-group fixture, and any other JSON `list`
//! call prints `[]`, so dropdowns are testable end to end without a real az.
const GROUP_LIST: &str = include_str!("../../../tests/fixtures/resolvers/az-group-list.json");

/// The canned JSON for a JSON-output call, or `None` when the args are an ordinary command.
/// Matches the command path (the leading non-flag words), so extra flags such as `--tag` are fine.
fn json_fixture(args: &[String]) -> Option<&'static str> {
    let wants_json = args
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
        _ if path.last().is_some_and(|w| w.starts_with("list")) => Some("[]"),
        _ => None,
    }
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
    if args.iter().any(|a| a == "fail") {
        eprintln!("simulated failure");
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::json_fixture;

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
    fn other_commands_and_formats_keep_echoing() {
        assert!(json_fixture(&args(&["group", "list"])).is_none());
        assert!(json_fixture(&args(&["group", "list", "-o", "table"])).is_none());
        assert!(json_fixture(&args(&["keyvault", "secret", "set", "-o", "json"])).is_none());
        assert!(json_fixture(&args(&["keyvault", "secret", "set", "--name", "list-x", "-o", "json"])).is_none());
    }
}
