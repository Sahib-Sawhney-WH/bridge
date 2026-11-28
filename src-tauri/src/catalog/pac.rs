use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::LazyLock;

use regex::Regex;

use super::adapter::{run_capture, CliAdapter, DumpResult, Launcher};
use super::risk::risk_for_verb;
use super::schema::{Cli, CommandSchema, GeneratedFrom, ParamSchema, ParamType, Source, Status};
use crate::error::{AppError, AppResult};
use crate::redact::is_secret_flag;

#[derive(Debug, Clone, PartialEq)]
pub struct ListingItem {
    pub name: String,
    pub summary: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct PacFlag {
    pub name: String,
    pub alias: Option<String>,
    pub help: String,
    pub required: bool,
    pub choices: Option<Vec<String>>,
}

#[derive(Debug, PartialEq)]
pub enum PacHelp {
    Group(Vec<ListingItem>),
    Leaf(Vec<PacFlag>),
}

/// Flags pac documents as switches (they take no value). The help text doesn't say so.
const SWITCH_NAMES: [&str; 10] = [
    "--async", "--deviceCode", "--managedIdentity", "--githubFederated", "--azureDevOpsFederated",
    "--overwrite", "--force", "--json", "--verbose", "--wait",
];
const SWITCH_PREFIXES: [&str; 10] = [
    "use ", "enable ", "disable ", "skip ", "include ", "overwrite", "force", "indicates ",
    "if specified", "do not ",
];

// The patterns are constant, so `Regex::new` cannot fail; `Option` keeps `expect` out of non-test code.
static ENTRY: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"^  (\S+)\s{2,}(.*)$").ok());
static CONTINUATION: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"^\s{6,}(\S.*)$").ok());
static ALIAS: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"\s*\(alias: (-[^)\s]+)\)\s*$").ok());

pub fn parse_help(text: &str) -> PacHelp {
    let (Some(entry), Some(continuation), Some(alias)) = (ENTRY.as_ref(), CONTINUATION.as_ref(), ALIAS.as_ref()) else {
        return PacHelp::Leaf(vec![]);
    };

    let mut required: HashSet<String> = HashSet::new();
    let mut items = Vec::new();
    let mut flags: Vec<PacFlag> = Vec::new();
    let mut seen_usage = false;
    for line in text.lines() {
        let line = line.trim_end();
        if let Some(usage) = line.trim_start().strip_prefix("Usage:") {
            seen_usage = true;
            required = usage.split_whitespace().filter(|t| t.starts_with("--")).map(String::from).collect();
            continue;
        }
        if !seen_usage {
            continue;
        }
        if let Some(c) = entry.captures(line) {
            let name = c[1].to_string();
            let mut help = c[2].trim().to_string();
            if name.starts_with("--") {
                let alias_value = alias.captures(&help).map(|a| a[1].to_string());
                help = alias.replace(&help, "").trim().to_string();
                flags.push(PacFlag { required: required.contains(&name), name, alias: alias_value, help, choices: None });
            } else {
                items.push(ListingItem { name, summary: help });
            }
        } else if let (Some(c), Some(last)) = (continuation.captures(line), flags.last_mut()) {
            let extra = c[1].trim();
            if let Some(values) = extra.strip_prefix("Values:") {
                let choices: Vec<String> = values.split(',').map(|v| v.trim().to_string()).filter(|v| !v.is_empty()).collect();
                if !choices.is_empty() {
                    last.choices = Some(choices);
                }
            } else {
                last.help = format!("{} {extra}", last.help);
            }
        }
    }
    if items.is_empty() { PacHelp::Leaf(flags) } else { PacHelp::Group(items) }
}

/// Help text without pac's "Optional:" / "Required:" lead-in.
fn strip_optionality(help: &str) -> &str {
    let help = help.trim_start();
    help.strip_prefix("Optional:").or_else(|| help.strip_prefix("Required:")).unwrap_or(help).trim()
}

fn looks_like_switch(flag: &PacFlag) -> bool {
    let help = strip_optionality(&flag.help).to_ascii_lowercase();
    SWITCH_NAMES.contains(&flag.name.as_str()) || SWITCH_PREFIXES.iter().any(|p| help.starts_with(p))
}

fn is_deprecated(flag: &PacFlag) -> bool {
    strip_optionality(&flag.help).to_ascii_lowercase().starts_with("(deprecated)")
}

fn strip_preview(summary: &str) -> (String, bool) {
    match summary.strip_prefix("(Preview)") {
        Some(rest) => (rest.trim().to_string(), true),
        None => (summary.trim().to_string(), false),
    }
}

fn to_schema(path: &[String], summary: &str, flags: Vec<PacFlag>, version: &str) -> CommandSchema {
    let (summary, preview) = strip_preview(summary);
    let params = flags
        .into_iter()
        .map(|f| {
            let deprecated = is_deprecated(&f);
            let kind = if f.choices.is_some() {
                ParamType::Enum
            } else if looks_like_switch(&f) {
                ParamType::Bool
            } else {
                ParamType::String
            };
            ParamSchema {
                secret: is_secret_flag(&f.name, path).then_some(true),
                aliases: f.alias.clone().into_iter().collect(),
                kind,
                required: f.required,
                default: None,
                help: strip_optionality(&f.help).to_string(),
                choices: f.choices,
                resolver: None,
                group: deprecated.then(|| "Deprecated".to_string()),
                name: f.name,
            }
        })
        .collect();
    CommandSchema {
        id: format!("pac {}", path.join(" ")),
        cli: Cli::Pac,
        path: path.to_vec(),
        summary,
        description: None,
        examples: vec![],
        risk: risk_for_verb(path.last().map(String::as_str).unwrap_or("")),
        status: Some(if preview { Status::Preview } else { Status::Ga }),
        supports_json_output: false,
        result_fields: vec![],
        params,
        source: Source { generated_from: GeneratedFrom::Help, cli_version: version.to_string(), overlay: None },
    }
}

/// Walk pac's help tree. `run(path)` returns the help text for `pac <path...>`
/// (`pac help` for the empty path). Branches that fail are reported in `skipped`.
pub fn walk(run: &(dyn Fn(&[String]) -> AppResult<String> + Sync), version: &str) -> DumpResult {
    let mut result = DumpResult::default();
    let root = match run(&[]) {
        Ok(text) => text,
        Err(e) => {
            result.skipped.push(format!("pac help: {e}"));
            return result;
        }
    };
    let PacHelp::Group(nouns) = parse_help(&root) else { return result };
    let nouns: Vec<ListingItem> = nouns.into_iter().filter(|n| n.name != "help").collect();
    // pac starts a .NET process per call, so walk a few top-level groups at a time.
    for chunk in nouns.chunks(6) {
        let partials: Vec<DumpResult> = std::thread::scope(|s| {
            let handles: Vec<_> = chunk
                .iter()
                .map(|noun| s.spawn(move || walk_node(run, vec![noun.name.clone()], &noun.summary, version)))
                .collect();
            handles.into_iter().filter_map(|h| h.join().ok()).collect()
        });
        for p in partials {
            result.commands.extend(p.commands);
            result.skipped.extend(p.skipped);
        }
    }
    result.commands.sort_by(|a, b| a.id.cmp(&b.id));
    result
}

/// pac's deepest real command today is 3 words below `pac`; anything well past that
/// means the help tree loops (a child echoing its parent's help), which would overflow the stack.
const MAX_DEPTH: usize = 6;

fn walk_node(run: &(dyn Fn(&[String]) -> AppResult<String> + Sync), path: Vec<String>, summary: &str, version: &str) -> DumpResult {
    let mut result = DumpResult::default();
    if path.len() > MAX_DEPTH {
        result.skipped.push(format!("pac {}: deeper than {MAX_DEPTH} levels, not walked", path.join(" ")));
        return result;
    }
    match run(&path).map(|t| parse_help(&t)) {
        Err(e) => result.skipped.push(format!("pac {}: {e}", path.join(" "))),
        Ok(PacHelp::Leaf(flags)) => result.commands.push(to_schema(&path, summary, flags, version)),
        Ok(PacHelp::Group(children)) => {
            for child in children {
                let mut child_path = path.clone();
                child_path.push(child.name.clone());
                let sub = walk_node(run, child_path, &child.summary, version);
                result.commands.extend(sub.commands);
                result.skipped.extend(sub.skipped);
            }
        }
    }
    result
}

pub struct PacAdapter;

impl PacAdapter {
    pub fn new() -> Self {
        PacAdapter
    }
}

impl Default for PacAdapter {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg_attr(not(windows), allow(dead_code))]
fn locate_pac_windows(
    pac_cmd_on_path: Option<PathBuf>,
    pac_exe_on_path: Option<PathBuf>,
    local_app_data: Option<PathBuf>,
    home_dir: Option<PathBuf>,
    exists: &dyn Fn(&std::path::Path) -> bool,
) -> Option<Launcher> {
    // pac.cmd is a one-line shim around pac.launcher.exe in the same folder.
    let from_cmd = pac_cmd_on_path.and_then(|c| c.parent().map(|d| d.join("pac.launcher.exe")));
    let msi_default = local_app_data.map(|d| d.join("Microsoft").join("PowerAppsCLI").join("pac.launcher.exe"));
    let dotnet_tool = home_dir.map(|h| h.join(".dotnet").join("tools").join("pac.exe"));
    from_cmd
        .into_iter()
        .chain(msi_default)
        .chain(dotnet_tool)
        .chain(pac_exe_on_path)
        .find(|p: &PathBuf| exists(p))
        .map(|program| Launcher { program, prefix_args: vec![], env: vec![] })
}

#[cfg_attr(windows, allow(dead_code))]
fn locate_pac_unix(
    on_path: Option<PathBuf>,
    home_dir: Option<PathBuf>,
    exists: &dyn Fn(&std::path::Path) -> bool,
) -> Option<Launcher> {
    let dotnet_tool = home_dir.map(|h| h.join(".dotnet").join("tools").join("pac"));
    let extra = [PathBuf::from("/opt/homebrew/bin/pac"), PathBuf::from("/usr/local/bin/pac")];
    on_path
        .into_iter()
        .chain(dotnet_tool)
        .chain(extra)
        .find(|p: &PathBuf| exists(p))
        .map(|program| Launcher { program, prefix_args: vec![], env: vec![] })
}

impl CliAdapter for PacAdapter {
    fn cli(&self) -> Cli {
        Cli::Pac
    }

    #[cfg(windows)]
    fn locate(&self) -> Option<Launcher> {
        locate_pac_windows(
            crate::paths::find_on_path(&["pac.cmd"]),
            crate::paths::find_on_path(&["pac.exe"]),
            dirs::data_local_dir(),
            dirs::home_dir(),
            &|p| p.is_file(),
        )
    }

    #[cfg(not(windows))]
    fn locate(&self) -> Option<Launcher> {
        locate_pac_unix(
            crate::paths::find_on_path(&["pac"]),
            dirs::home_dir(),
            &crate::paths::is_executable,
        )
    }

    fn version(&self, launcher: &Launcher) -> AppResult<String> {
        // `pac` with no arguments prints the banner ("Version: 2.13.1+g251dee1 ...") and exits non-zero.
        let (_, out, _) = run_capture(&launcher.program, &[], &launcher.env)?;
        out.lines()
            .find_map(|l| l.trim().strip_prefix("Version:"))
            .and_then(|v| v.split_whitespace().next())
            .map(String::from)
            .ok_or_else(|| AppError::Process("could not read the pac version".into()))
    }

    fn dump(&self, launcher: &Launcher, version: &str) -> AppResult<DumpResult> {
        let run = |path: &[String]| -> AppResult<String> {
            let mut args: Vec<String> = path.to_vec();
            args.push(if path.is_empty() { "help".into() } else { "--help".into() });
            // pac exits non-zero for --help but still prints usage, so the exit code is ignored.
            let (_, out, err) = run_capture(&launcher.program, &args, &launcher.env)?;
            Ok(if out.trim().is_empty() { err } else { out })
        };
        Ok(walk(&run, version))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::paths::fixtures_dir;
    use std::collections::HashMap;

    fn fixture(name: &str) -> String {
        std::fs::read_to_string(fixtures_dir().join("catalog").join("pac").join(name)).unwrap()
    }

    #[test]
    fn parses_group_listing() {
        let PacHelp::Group(items) = parse_help(&fixture("admin.txt")) else { panic!("expected group") };
        assert!(items.iter().any(|i| i.name == "list" && i.summary.contains("environments")));
        assert!(items.iter().any(|i| i.name == "application"));
    }

    #[test]
    fn parses_leaf_flags_aliases_choices() {
        let PacHelp::Leaf(flags) = parse_help(&fixture("auth-create.txt")) else { panic!("expected leaf") };
        let cloud = flags.iter().find(|f| f.name == "--cloud").unwrap();
        assert_eq!(cloud.alias.as_deref(), Some("-ci"));
        assert_eq!(cloud.choices.as_ref().unwrap()[0], "Public");
        assert!(!cloud.help.contains("alias"));
        assert!(flags.iter().all(|f| !f.required));
    }

    #[test]
    fn required_flags_come_from_usage() {
        let PacHelp::Leaf(flags) = parse_help(&fixture("admin-assign-user.txt")) else { panic!("expected leaf") };
        let req: Vec<&str> = flags.iter().filter(|f| f.required).map(|f| f.name.as_str()).collect();
        assert_eq!(req, vec!["--user", "--role"]);
    }

    #[test]
    fn schema_types_and_secrets() {
        let PacHelp::Leaf(flags) = parse_help(&fixture("auth-create.txt")) else { panic!() };
        let s = to_schema(&["auth".into(), "create".into()], "Create and store authentication profiles.", flags, "2.13.1");
        let by = |n: &str| s.params.iter().find(|p| p.name == n).unwrap();
        assert_eq!(by("--deviceCode").kind, ParamType::Bool);
        assert_eq!(by("--cloud").kind, ParamType::Enum);
        assert_eq!(by("--username").kind, ParamType::String);
        assert_eq!(by("--clientSecret").secret, Some(true));
        assert_eq!(by("--url").group.as_deref(), Some("Deprecated"));
        assert_eq!(s.risk, crate::catalog::schema::Risk::Medium);
    }

    #[test]
    fn deprecation_ignores_optional_prefix_and_case() {
        let flag = |help: &str| PacFlag { name: "--x".into(), alias: None, help: help.into(), required: false, choices: None };
        assert!(is_deprecated(&flag("Optional: (Deprecated) Old flag.")));
        assert!(is_deprecated(&flag("(deprecated) Old flag.")));
        assert!(!is_deprecated(&flag("Optional: The flag.")));
    }

    #[test]
    fn walk_recurses_and_reports_failures() {
        let mut pages: HashMap<String, String> = HashMap::new();
        pages.insert("".into(), "Usage: pac [auth] [admin]\n\n  auth     Manage auth.\n  admin    (Preview) Admin things.\n".into());
        pages.insert("auth".into(), "Usage: pac auth [create]\n\n  create     Create a profile.\n".into());
        pages.insert("auth create".into(), fixture("auth-create.txt"));
        let run = |path: &[String]| -> AppResult<String> {
            pages.get(&path.join(" ")).cloned().ok_or_else(|| AppError::Process("no page".into()))
        };
        let r = walk(&run, "2.13.1");
        assert_eq!(r.commands.len(), 1);
        assert_eq!(r.commands[0].id, "pac auth create");
        assert_eq!(r.commands[0].summary, "Create a profile.");
        assert_eq!(r.skipped.len(), 1);
        assert!(r.skipped[0].starts_with("pac admin"));
    }

    #[test]
    fn walk_stops_when_help_echoes_the_parent_forever() {
        // Every path returns the same group listing, so an unbounded walk would never end.
        let run = |_: &[String]| -> AppResult<String> {
            Ok("Usage: pac [loop]

  loop     Loops forever.
".to_string())
        };
        let r = walk(&run, "2.13.1");
        assert!(r.commands.is_empty());
        assert_eq!(r.skipped.len(), 1, "{:?}", r.skipped);
        assert!(r.skipped[0].contains("deeper than 6 levels"), "{:?}", r.skipped);
        assert_eq!(r.skipped[0].split(' ').filter(|w| w.starts_with("loop")).count(), MAX_DEPTH + 1);
    }

    #[test]
    fn locate_finds_dotnet_tool_on_all_platforms() {
        let dotnet_win = PathBuf::from("/home/alex/.dotnet/tools/pac.exe");
        let l = locate_pac_windows(None, None, None, Some(PathBuf::from("/home/alex")), &|p| p == dotnet_win).unwrap();
        assert_eq!(l.program, dotnet_win);

        let dotnet_unix = PathBuf::from("/home/alex/.dotnet/tools/pac");
        let l = locate_pac_unix(None, Some(PathBuf::from("/home/alex")), &|p| p == dotnet_unix).unwrap();
        assert_eq!(l.program, dotnet_unix);

        let on_path = PathBuf::from("/usr/local/bin/pac");
        let l = locate_pac_unix(Some(on_path.clone()), Some(PathBuf::from("/home/alex")), &|p| p == on_path || p == dotnet_unix).unwrap();
        assert_eq!(l.program, on_path);
    }

    #[test]
    #[ignore = "needs a real pac install; run with BRIDGE_LIVE=1 cargo test -- --ignored"]
    fn live_dump() {
        let a = PacAdapter::new();
        let l = a.locate().expect("pac installed");
        let v = a.version(&l).unwrap();
        let r = a.dump(&l, &v).unwrap();
        assert!(r.commands.len() > 150, "got {}", r.commands.len());
        assert!(r.commands.iter().any(|c| c.id == "pac env list"));
    }
}
