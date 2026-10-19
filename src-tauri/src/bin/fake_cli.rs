//! Stand-in for az/pac when BRIDGE_FAKE_RUNNER=1. Echoes its arguments.
//! An argument "slow" makes it take 4 s; "fail" makes it exit 1. Used for e2e state screenshots.
//! Resolvers: `group list -o json` prints the resource-group fixture, and any other JSON `list`
//! call prints `[]`, so dropdowns are testable end to end without a real az.
const GROUP_LIST: &str = include_str!("../../../tests/fixtures/resolvers/az-group-list.json");

/// The canned JSON for a resolver-style call, or `None` when the args are an ordinary command.
fn json_fixture(args: &[String]) -> Option<&'static str> {
    if args == ["group", "list", "-o", "json"] {
        return Some(GROUP_LIST);
    }
    let json = args.windows(2).any(|w| w[0] == "-o" && w[1] == "json");
    if json && args.iter().any(|a| a.starts_with("list")) {
        return Some("[]");
    }
    None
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
