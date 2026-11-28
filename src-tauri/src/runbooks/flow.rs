//! Load-time rules for steps that pass results forward: `keep`, `forEach` and `list` variables.
use super::{parts, Part, RunbookFile, Step};

const MAX_FIELD: usize = 100;

/// `^[A-Za-z0-9_@-]+(\.[A-Za-z0-9_@-]+)*$`, at most 100 characters. Mirrored in `keep.ts`.
pub fn valid_field(path: &str) -> bool {
    path.chars().count() <= MAX_FIELD
        && path
            .split('.')
            .all(|seg| !seg.is_empty() && seg.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '@' | '-')))
}

/// True when the template asks for JSON: `--json` on pac, or `-o json` / `--output json` / `-o=json` / `--output=json`. Mirrored by `requestsJson`.
pub fn requests_json(argv: &[String]) -> bool {
    let flag = argv.first().is_some_and(|p| p == "pac") && argv.iter().any(|a| a == "--json");
    let pair = argv.windows(2).any(|w| (w[0] == "-o" || w[0] == "--output") && w[1] == "json");
    let equals = argv.iter().any(|a| a == "-o=json" || a == "--output=json");
    flag || pair || equals
}

/// The 0-based step that keeps `var`, if any.
pub fn keeper(rb: &RunbookFile, var: &str) -> Option<usize> {
    rb.steps.iter().position(|s| s.keep.contains_key(var))
}

/// Every variable the step's argv uses. `validate` has already parsed the argv, so a parse error means none.
fn used(step: &Step) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for a in &step.argv {
        for p in parts(a).unwrap_or_default() {
            if let Part::Var(v) = p {
                if !out.contains(&v) {
                    out.push(v);
                }
            }
        }
    }
    out
}

/// The rules for `keep` and `forEach`. Steps are checked in file order; the first error wins.
pub fn check_flow(rb: &RunbookFile) -> Result<(), String> {
    let is_list = |v: &str| rb.variables.get(v).is_some_and(|x| x.list);
    for (i, step) in rb.steps.iter().enumerate() {
        let at = |msg: &str| format!("Step {}: {msg}", i + 1);
        let uses = used(step);
        for v in &uses {
            if keeper(rb, v).is_some_and(|k| k > i) {
                let k = keeper(rb, v).map_or(0, |k| k + 1);
                return Err(at(&format!("${{{v}}} is kept by step {k}, so only later steps can use it.")));
            }
        }
        if let Some(each) = &step.for_each {
            if !is_list(each) {
                return Err(at("forEach must name a list variable."));
            }
            if !uses.contains(each) {
                return Err(at(&format!("the step must use ${{{each}}} to run once for each item.")));
            }
        }
        for v in &uses {
            if is_list(v) && step.for_each.as_deref() != Some(v.as_str()) {
                return Err(at(&format!(
                    "${{{v}}} is a list, so only a step that runs once for each item in it can use it."
                )));
            }
        }
        if step.keep.is_empty() {
            continue;
        }
        if step.for_each.is_some() {
            return Err(at("a step that runs once for each item can't keep values."));
        }
        for (v, field) in &step.keep {
            let Some(var) = rb.variables.get(v) else {
                return Err(at(&format!("it keeps ${{{v}}}, which isn't a declared variable.")));
            };
            if let Some(k) = keeper(rb, v).filter(|k| *k < i) {
                return Err(at(&format!("${{{v}}} is already kept by step {}.", k + 1)));
            }
            if uses.contains(v) {
                return Err(at(&format!("this step uses ${{{v}}}, so it can't keep it.")));
            }
            if var.default.is_some() {
                return Err(at(&format!("${{{v}}} has a default, so it can't be kept.")));
            }
            if !valid_field(field) {
                return Err(at(&format!(
                    "{field} isn't a field name Bridge can read. Use letters, digits, _, @ and -, with dots between nested names."
                )));
            }
            if crate::redact::is_secret_field(field) && !var.secret {
                return Err(at(&format!("{field} looks secret, so ${{{v}}} must be a secret variable.")));
            }
        }
        if !requests_json(&step.argv) {
            return Err(at("to keep a value, the step must ask for JSON output (-o json, or --json for pac)."));
        }
        if !step.stop_on_failure {
            return Err(at("a step that keeps values always stops if it fails. Remove stopOnFailure: false."));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::runbooks::parse_yaml;

    fn v(items: &[&str]) -> Vec<String> {
        items.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn the_setup_fixture_parses_with_keep_and_for_each() {
        let rb = parse_yaml(include_str!("../../../tests/fixtures/runbooks/setup.yaml")).unwrap();
        assert_eq!(rb.steps[0].keep.get("env").map(String::as_str), Some("EnvironmentId"));
        assert_eq!(rb.steps[2].for_each.as_deref(), Some("members"));
        assert!(rb.variables["members"].list);
        let json = serde_json::to_value(&rb).unwrap();
        assert_eq!(json["steps"][0]["keep"]["env"], "EnvironmentId");
        assert!(json["steps"][0].get("forEach").is_none());
        assert_eq!(json["steps"][2]["forEach"], "members");
        assert!(json["variables"]["env"].get("list").is_none());
        assert_eq!(json["variables"]["members"]["list"], true);
        assert_eq!(keeper(&rb, "env"), Some(0));
        assert_eq!(keeper(&rb, "members"), Some(1));
        assert_eq!(keeper(&rb, "name"), None);
    }

    #[test]
    fn the_spec_example_parses() {
        let rb = parse_yaml(include_str!("../../../tests/fixtures/runbooks/team.yaml")).unwrap();
        assert!(!rb.variables["env"].list);
        assert!(rb.variables["members"].list);
        assert_eq!(rb.steps[1].for_each.as_deref(), Some("members"));
        assert!(serde_json::to_value(&rb).unwrap()["variables"]["env"].get("list").is_none());
    }

    fn no_key(v: &serde_json::Value) -> bool {
        match v {
            serde_json::Value::Object(m) => {
                m.iter().all(|(k, x)| !["keep", "forEach", "list"].contains(&k.as_str()) && no_key(x))
            }
            serde_json::Value::Array(a) => a.iter().all(no_key),
            _ => true,
        }
    }

    #[test]
    fn files_without_the_new_keys_serialize_as_before() {
        for text in [
            include_str!("../../../tests/fixtures/runbooks/rotate.yaml"),
            include_str!("../../../tests/fixtures/runbooks/tricky.yaml"),
        ] {
            let rb = parse_yaml(text).unwrap();
            assert!(no_key(&serde_json::to_value(&rb).unwrap()));
        }
    }

    const JSON_STEP: &str = r#"["pac", "admin", "create", "--name", "${a}", "--json"]"#;

    fn load(vars: &str, steps: &str) -> Result<(), String> {
        parse_yaml(&format!("name: T\nvariables:\n{vars}\nsteps:\n{steps}\n")).map(|_| ())
    }

    fn step(argv: &str, extra: &str) -> String {
        format!("  - title: S\n    argv: {argv}\n{extra}")
    }

    #[test]
    fn flow_rules_refuse_with_plain_messages() {
        let keep = |v: &str, f: &str| format!("    keep:\n      {v}: {f}\n");
        let plain = r#"["az", "group", "list", "--name", "${v}"]"#;
        let cases: Vec<(String, String, &str)> = vec![
            ("  m: { list: true, secret: true }".into(), step(plain, ""), "Variable m: a list can't be secret."),
            ("  m: { list: true, default: x }".into(), step(plain, ""), "Variable m: a list can't have a default."),
            ("  a: {}".into(), step(JSON_STEP, &keep("x", "id")), "Step 1: it keeps ${x}, which isn't a declared variable."),
            (
                "  a: {}\n  v: {}".into(),
                format!("{}{}", step(JSON_STEP, &keep("v", "id")), step(JSON_STEP, &keep("v", "id"))),
                "Step 2: ${v} is already kept by step 1.",
            ),
            (
                "  a: {}\n  v: {}".into(),
                step(r#"["pac", "admin", "create", "--name", "${v}", "--json"]"#, &keep("v", "id")),
                "Step 1: this step uses ${v}, so it can't keep it.",
            ),
            (
                "  a: {}\n  v: {}".into(),
                format!(
                    "{}{}",
                    step(r#"["az", "group", "list", "--name", "${v}"]"#, ""),
                    step(JSON_STEP, &keep("v", "id"))
                ),
                "Step 1: ${v} is kept by step 2, so only later steps can use it.",
            ),
            (
                "  a: {}\n  v: { default: d }".into(),
                step(JSON_STEP, &keep("v", "id")),
                "Step 1: ${v} has a default, so it can't be kept.",
            ),
            (
                "  a: {}\n  v: {}".into(),
                step(JSON_STEP, &keep("v", "a..b")),
                "Step 1: a..b isn't a field name Bridge can read. Use letters, digits, _, @ and -, with dots between nested names.",
            ),
            (
                "  a: {}\n  v: {}".into(),
                step(r#"["az", "group", "show", "--name", "${a}"]"#, &keep("v", "id")),
                "Step 1: to keep a value, the step must ask for JSON output (-o json, or --json for pac).",
            ),
            (
                "  a: {}\n  v: {}".into(),
                step(JSON_STEP, &keep("v", "clientSecret")),
                "Step 1: clientSecret looks secret, so ${v} must be a secret variable.",
            ),
            (
                "  a: {}\n  v: {}".into(),
                step(JSON_STEP, &format!("{}    stopOnFailure: false\n", keep("v", "id"))),
                "Step 1: a step that keeps values always stops if it fails. Remove stopOnFailure: false.",
            ),
            ("  v: {}".into(), step(plain, "    forEach: v\n"), "Step 1: forEach must name a list variable."),
            ("  v: {}".into(), step(plain, "    forEach: nope\n"), "Step 1: forEach must name a list variable."),
            (
                "  m: { list: true }".into(),
                step(r#"["az", "group", "list"]"#, "    forEach: m\n"),
                "Step 1: the step must use ${m} to run once for each item.",
            ),
            (
                "  a: {}\n  m: { list: true }\n  v: {}".into(),
                step(
                    r#"["pac", "admin", "create", "--name", "${m}", "--json"]"#,
                    &format!("    forEach: m\n{}", keep("v", "id")),
                ),
                "Step 1: a step that runs once for each item can't keep values.",
            ),
            (
                "  m: { list: true }".into(),
                step(r#"["az", "group", "list", "--name", "${m}"]"#, ""),
                "Step 1: ${m} is a list, so only a step that runs once for each item in it can use it.",
            ),
        ];
        for (vars, steps, want) in cases {
            assert_eq!(load(&vars, &steps).unwrap_err(), want, "{steps}");
        }
    }

    #[test]
    fn a_kept_secret_still_must_be_a_secret_flags_value() {
        let vars = "  a: {}\n  pw: { secret: true }";
        let ok = step(JSON_STEP, "    keep:\n      pw: password\n");
        let use_pw = |tail: &str| format!("{}{}", ok, step(&format!(r#"["az", "login", {tail}]"#), ""));
        assert!(load(vars, &use_pw(r#""--password", "${pw}""#)).is_ok());
        assert_eq!(
            load(vars, &use_pw(r#""--name", "a", "${pw}""#)).unwrap_err(),
            "Step 2: ${pw} is secret, so it can only be the value of a secret flag such as --password."
        );
    }

    #[test]
    fn field_paths() {
        for ok in ["EnvironmentId", "properties.id", "@odata-type", "a_b.c-d.e1", &"a".repeat(100)] {
            assert!(valid_field(ok), "{ok}");
        }
        for bad in ["", "a..b", ".a", "a.", "a b", "a$b", "a[0]", "a.b(", &"a".repeat(101)] {
            assert!(!valid_field(bad), "{bad}");
        }
    }

    #[test]
    fn requests_json_reads_the_template() {
        assert!(requests_json(&v(&["pac", "admin", "create", "--json"])));
        assert!(requests_json(&v(&["az", "group", "list", "-o", "json"])));
        assert!(requests_json(&v(&["az", "group", "list", "--output", "json"])));
        assert!(!requests_json(&v(&["az", "group", "list", "-o", "table"])));
        assert!(!requests_json(&v(&["az", "group", "list", "--json"])));
        assert!(!requests_json(&v(&["az", "group", "list", "-o"])));
    }

    #[test]
    fn rb_names_are_reserved() {
        for n in ["rb_out", "rb_item", "rb_failed", "rb_total", "rb_status"] {
            assert_eq!(
                load(&format!("  {n}: {{}}"), "  - title: S\n    argv: [az]").unwrap_err(),
                format!("Variable {n}: this name is reserved. Pick another.")
            );
        }
    }
}
