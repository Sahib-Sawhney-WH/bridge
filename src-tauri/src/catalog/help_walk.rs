//! Shared recursive `--help` walker for Cobra-style CLIs (`azd`, `kubectl`) and Azure Functions Core Tools (`func`).
//! Generalized from `pac.rs`: each CLI supplies a `HelpSpec` (dialect, depth cap, skipped commands, JSON rule)
//! and gets normalized `CommandSchema` entries without hand-writing commands.

use std::sync::LazyLock;

use regex::Regex;

use super::adapter::DumpResult;
use super::risk::risk_for_path;
use super::schema::{Cli, CommandSchema, GeneratedFrom, ParamSchema, ParamType, Source, Status};
use crate::error::AppResult;
use crate::redact::is_secret_flag;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HelpDialect {
    /// Cobra (`azd`, `kubectl`): `*Commands*:` sections and `Flags:` / `Global Flags:` / `Options:`.
    Cobra,
    /// Azure Functions Core Tools (`func`): `Contexts:` / `Actions:` and `Options:` / `Arguments:`.
    Func,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ListingItem {
    pub name: String,
    pub summary: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct HelpFlag {
    pub name: String,
    pub aliases: Vec<String>,
    pub kind: ParamType,
    pub required: bool,
    pub help: String,
    pub group: Option<String>,
}

#[derive(Debug, PartialEq)]
pub struct HelpPage {
    pub subcommands: Vec<ListingItem>,
    pub flags: Vec<HelpFlag>,
}

pub struct HelpSpec {
    pub cli: Cli,
    pub dialect: HelpDialect,
    pub depth_cap: usize,
    pub skip_subcommands: &'static [&'static str],
    pub supports_json: fn(path: &[String], params: &[ParamSchema]) -> bool,
}

static SUBCMD_RE: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"^\s{2,}([a-z0-9][a-z0-9_-]*)\s{2,}(.+)$").ok());
// Cobra standard: `  -e, --environment string   help` or `      --debug   help`
static COBRA_FLAG_RE: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r"^\s{2,}(?:(-[A-Za-z0-9]),\s+)?(--[A-Za-z0-9][A-Za-z0-9_-]*)(?:\s+([A-Za-z0-9_<>\[\]|.-]+))?\s{2,}(.+)$").ok());
// kubectl Options style: `    -A, --all-namespaces=false:` or `    --address='127.0.0.1:8001':`
static KUBECTL_OPT_RE: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r"^\s{2,}(?:(-[A-Za-z0-9]),\s+)?(--[A-Za-z0-9][A-Za-z0-9_-]*)=(.*):\s*$").ok());
// func Options style: `  --slot [-s]                Deployment slot name`
static FUNC_FLAG_RE: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r"^\s{2,}(--[A-Za-z0-9][A-Za-z0-9_-]*)(?:\s+\[(-[A-Za-z0-9]+)\])?\s{2,}(.+)$").ok());
static CONT_RE: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"^\s{6,}(\S.*)$").ok());

const FUNC_SWITCH_NAMES: [&str; 9] = [
    "--force", "--overwrite", "--no-build", "--build-remote", "--build-native-deps",
    "--publish-local-settings", "--yes", "--verbose", "--javascript",
];
const FUNC_SWITCH_PREFIXES: [&str; 6] = ["force ", "perform ", "publish ", "when set", "skip ", "do not "];

fn cobra_type(flag: &str, type_hint: Option<&str>) -> ParamType {
    if let Some(hint) = type_hint {
        let lower = hint.to_ascii_lowercase();
        if lower == "bool" || lower == "false" || lower == "true" {
            return ParamType::Bool;
        }
        if matches!(lower.as_str(), "int" | "int32" | "int64" | "uint" | "uint32" | "uint64") || lower.parse::<i64>().is_ok() {
            return ParamType::Int;
        }
        if lower.contains("array") || lower.contains("slice") || lower == "strings" || lower == "[]" {
            return ParamType::List;
        }
        if flag == "--file" || flag == "--filename" || flag.ends_with("-file") {
            return ParamType::File;
        }
        return ParamType::String;
    }
    ParamType::Bool
}

fn func_type(flag: &str, help: &str) -> ParamType {
    let lower = help.to_ascii_lowercase();
    if FUNC_SWITCH_NAMES.contains(&flag) || FUNC_SWITCH_PREFIXES.iter().any(|p| lower.starts_with(p)) {
        ParamType::Bool
    } else if flag == "--port" {
        ParamType::Int
    } else if flag.ends_with("-file") || flag == "--file" {
        ParamType::File
    } else {
        ParamType::String
    }
}

pub fn parse_page(dialect: HelpDialect, text: &str) -> HelpPage {
    match dialect {
        HelpDialect::Cobra => parse_cobra(text),
        HelpDialect::Func => parse_func(text),
    }
}

fn parse_cobra(text: &str) -> HelpPage {
    let (Some(sub_re), Some(flag_re), Some(kopt_re), Some(cont_re)) =
        (SUBCMD_RE.as_ref(), COBRA_FLAG_RE.as_ref(), KUBECTL_OPT_RE.as_ref(), CONT_RE.as_ref())
    else {
        return HelpPage { subcommands: vec![], flags: vec![] };
    };

    enum Section {
        None,
        Subcommands,
        Flags(Option<String>),
    }
    let mut section = Section::None;
    let mut subcommands = Vec::new();
    let mut flags: Vec<HelpFlag> = Vec::new();
    let mut skipping_flag = false;

    for raw_line in text.lines() {
        let line = raw_line.trim_end();
        if line.is_empty() {
            continue;
        }
        if !line.starts_with(' ') && line.ends_with(':') {
            let header = line.trim_end_matches(':');
            skipping_flag = false;
            section = if header.contains("Commands") {
                Section::Subcommands
            } else if header == "Global Flags" {
                Section::Flags(Some("Global".into()))
            } else if header == "Flags" || header == "Options" || header.ends_with("Flags") {
                Section::Flags(None)
            } else {
                Section::None
            };
            continue;
        }
        match &section {
            Section::Subcommands => {
                if let Some(c) = sub_re.captures(line) {
                    subcommands.push(ListingItem { name: c[1].to_string(), summary: c[2].trim().to_string() });
                }
            }
            Section::Flags(group) => {
                if let Some(c) = kopt_re.captures(line) {
                    let name = c[2].to_string();
                    if name == "--help" {
                        skipping_flag = true;
                        continue;
                    }
                    skipping_flag = false;
                    let aliases = c.get(1).map(|m| m.as_str().to_string()).into_iter().collect();
                    let raw_def = c[3].trim();
                    let kind = cobra_type(&name, Some(raw_def));
                    flags.push(HelpFlag { name, aliases, kind, required: false, help: String::new(), group: group.clone() });
                } else if let Some(c) = flag_re.captures(line) {
                    let name = c[2].to_string();
                    if name == "--help" {
                        skipping_flag = true;
                        continue;
                    }
                    skipping_flag = false;
                    let aliases = c.get(1).map(|m| m.as_str().to_string()).into_iter().collect();
                    let kind = cobra_type(&name, c.get(3).map(|m| m.as_str()));
                    let help = c[4].trim().to_string();
                    let required = help.contains("(required)") || help.contains("[Required]");
                    flags.push(HelpFlag { name, aliases, kind, required, help, group: group.clone() });
                } else if !skipping_flag {
                    if let (Some(c), Some(last)) = (cont_re.captures(line), flags.last_mut()) {
                        let extra = c[1].trim();
                        if !extra.starts_with('-') {
                            if !last.help.is_empty() {
                                last.help.push(' ');
                            }
                            last.help.push_str(extra);
                        }
                    }
                }
            }
            Section::None => {}
        }
    }
    HelpPage { subcommands, flags }
}

fn parse_func(text: &str) -> HelpPage {
    let (Some(sub_re), Some(flag_re), Some(cont_re)) = (SUBCMD_RE.as_ref(), FUNC_FLAG_RE.as_ref(), CONT_RE.as_ref()) else {
        return HelpPage { subcommands: vec![], flags: vec![] };
    };
    enum Section {
        None,
        Subcommands,
        Flags,
    }
    let mut section = Section::None;
    let mut subcommands = Vec::new();
    let mut flags: Vec<HelpFlag> = Vec::new();
    let mut skipping_flag = false;

    for raw_line in text.lines() {
        let line = raw_line.trim_end();
        if line.is_empty() {
            continue;
        }
        if !line.starts_with(' ') && line.ends_with(':') {
            let header = line.trim_end_matches(':');
            skipping_flag = false;
            section = match header {
                "Contexts" | "Actions" => Section::Subcommands,
                "Options" | "Arguments" => Section::Flags,
                _ => Section::None,
            };
            continue;
        }
        match section {
            Section::Subcommands => {
                if let Some(c) = sub_re.captures(line) {
                    subcommands.push(ListingItem { name: c[1].to_string(), summary: c[2].trim().to_string() });
                }
            }
            Section::Flags => {
                if let Some(c) = flag_re.captures(line) {
                    let name = c[1].to_string();
                    if name == "--help" {
                        skipping_flag = true;
                        continue;
                    }
                    skipping_flag = false;
                    let aliases = c.get(2).map(|m| m.as_str().to_string()).into_iter().collect();
                    let help = c[3].trim().to_string();
                    let kind = func_type(&name, &help);
                    flags.push(HelpFlag { name, aliases, kind, required: false, help, group: None });
                } else if !skipping_flag {
                    if let (Some(c), Some(last)) = (cont_re.captures(line), flags.last_mut()) {
                        let extra = c[1].trim();
                        if !extra.starts_with('-') {
                            if !last.help.is_empty() {
                                last.help.push(' ');
                            }
                            last.help.push_str(extra);
                        }
                    }
                }
            }
            Section::None => {}
        }
    }
    HelpPage { subcommands, flags }
}

fn to_schema(spec: &HelpSpec, path: &[String], summary: &str, flags: Vec<HelpFlag>, version: &str) -> CommandSchema {
    let params: Vec<ParamSchema> = flags
        .into_iter()
        .map(|f| {
            let secret = std::iter::once(&f.name)
                .chain(f.aliases.iter())
                .any(|o| is_secret_flag(o, path));
            ParamSchema {
                name: f.name,
                aliases: f.aliases,
                kind: f.kind,
                required: f.required,
                default: None,
                choices: None,
                help: f.help,
                secret: secret.then_some(true),
                resolver: None,
                group: f.group,
            }
        })
        .collect();
    let supports_json_output = (spec.supports_json)(path, &params);
    CommandSchema {
        id: format!("{} {}", spec.cli.program(), path.join(" ")),
        cli: spec.cli,
        path: path.to_vec(),
        summary: if summary.trim().is_empty() { path.join(" ") } else { summary.trim().to_string() },
        description: None,
        examples: vec![],
        risk: risk_for_path(spec.cli, path),
        status: Some(Status::Ga),
        supports_json_output,
        result_fields: vec![],
        params,
        source: Source { generated_from: GeneratedFrom::Help, cli_version: version.to_string(), overlay: None },
    }
}

/// Walk `<cli> <path...> --help` recursively in bounded parallel chunks.
pub fn walk(spec: &HelpSpec, run: &(dyn Fn(&[String]) -> AppResult<String> + Sync), version: &str) -> DumpResult {
    let mut result = DumpResult::default();
    let root = match run(&[]) {
        Ok(text) => text,
        Err(e) => {
            result.skipped.push(format!("{} --help: {e}", spec.cli.program()));
            return result;
        }
    };
    let page = parse_page(spec.dialect, &root);
    let top: Vec<ListingItem> = page
        .subcommands
        .into_iter()
        .filter(|item| !spec.skip_subcommands.contains(&item.name.as_str()))
        .collect();
    for chunk in top.chunks(6) {
        let partials: Vec<DumpResult> = std::thread::scope(|s| {
            let handles: Vec<_> = chunk
                .iter()
                .map(|item| s.spawn(move || walk_node(spec, run, vec![item.name.clone()], &item.summary, version)))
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

fn walk_node(
    spec: &HelpSpec,
    run: &(dyn Fn(&[String]) -> AppResult<String> + Sync),
    path: Vec<String>,
    summary: &str,
    version: &str,
) -> DumpResult {
    let mut result = DumpResult::default();
    if path.len() > spec.depth_cap {
        result.skipped.push(format!("{} {}: deeper than {} levels, not walked", spec.cli.program(), path.join(" "), spec.depth_cap));
        return result;
    }
    let page = match run(&path) {
        Ok(text) => parse_page(spec.dialect, &text),
        Err(e) => {
            result.skipped.push(format!("{} {}: {e}", spec.cli.program(), path.join(" ")));
            return result;
        }
    };
    let children: Vec<ListingItem> = page
        .subcommands
        .into_iter()
        .filter(|item| !spec.skip_subcommands.contains(&item.name.as_str()))
        .collect();
    if children.is_empty() {
        result.commands.push(to_schema(spec, &path, summary, page.flags, version));
    } else {
        for child in children {
            let mut next = path.clone();
            next.push(child.name);
            let sub = walk_node(spec, run, next, &child.summary, version);
            result.commands.extend(sub.commands);
            result.skipped.extend(sub.skipped);
        }
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::error::AppError;
    use std::collections::HashMap;

    #[test]
    fn walk_stops_on_looping_help_at_depth_cap() {
        let spec = HelpSpec {
            cli: Cli::Azd,
            dialect: HelpDialect::Cobra,
            depth_cap: 4,
            skip_subcommands: &["help"],
            supports_json: |_, _| false,
        };
        let run = |_: &[String]| -> AppResult<String> {
            Ok("Available Commands:\n  loop   Loops forever.\n".into())
        };
        let r = walk(&spec, &run, "1.0.0");
        assert!(r.commands.is_empty());
        assert_eq!(r.skipped.len(), 1);
        assert!(r.skipped[0].contains("deeper than 4 levels"));
    }

    #[test]
    fn cobra_skips_help_and_records_failed_branches() {
        let spec = HelpSpec {
            cli: Cli::Azd,
            dialect: HelpDialect::Cobra,
            depth_cap: 5,
            skip_subcommands: &["help"],
            supports_json: |_, params| params.iter().any(|p| p.name == "--output"),
        };
        let mut pages: HashMap<String, String> = HashMap::new();
        pages.insert("".into(), "Available Commands:\n  good   Works.\n  broken   Fails.\n  help   Help.\n".into());
        pages.insert("good".into(), "Flags:\n  -o, --output string   Output format.\n  -h, --help            Help.\n".into());
        let run = |path: &[String]| -> AppResult<String> {
            pages.get(&path.join(" ")).cloned().ok_or_else(|| AppError::Process("boom".into()))
        };
        let r = walk(&spec, &run, "1.9.0");
        assert_eq!(r.commands.len(), 1);
        assert_eq!(r.commands[0].id, "azd good");
        assert!(r.commands[0].supports_json_output);
        assert_eq!(r.commands[0].params.len(), 1);
        assert_eq!(r.skipped.len(), 1);
        assert!(r.skipped[0].starts_with("azd broken"));
    }

    #[test]
    fn kubectl_options_handle_colons_negative_ints_and_skip_help_continuations() {
        let text = concat!(
            "Options:\n",
            "    --address='127.0.0.1:8001':\n",
            "        The IP address on which to serve.\n",
            "    --grace-period=-1:\n",
            "        Period of time in seconds.\n",
            "    -h, --help=false:\n",
            "        Help for this command.\n",
            "    --tail=500:\n",
            "        Lines of recent log file to display.\n",
        );
        let page = parse_page(HelpDialect::Cobra, text);
        assert_eq!(page.flags.len(), 3);
        assert_eq!(page.flags[0].name, "--address");
        assert_eq!(page.flags[0].kind, ParamType::String);
        assert_eq!(page.flags[1].name, "--grace-period");
        assert_eq!(page.flags[1].kind, ParamType::Int);
        assert!(!page.flags[1].help.contains("Help for this command"), "{}", page.flags[1].help);
        assert_eq!(page.flags[2].name, "--tail");
        assert_eq!(page.flags[2].kind, ParamType::Int);
    }
}
