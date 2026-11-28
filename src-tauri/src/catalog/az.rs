use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use regex::Regex;
use serde::Deserialize;

use super::adapter::{run_capture, CliAdapter, DumpResult, Launcher};
use super::risk::risk_for_verb;
use super::schema::{Cli, CommandSchema, Example, GeneratedFrom, ParamSchema, ParamType, Source, Status};
use crate::error::{AppError, AppResult};
use crate::redact::is_secret_flag;

#[derive(Deserialize)]
pub struct RawDump {
    pub commands: Vec<RawCommand>,
    #[serde(default)]
    pub skipped: Vec<String>,
}

#[derive(Deserialize)]
pub struct RawCommand {
    pub name: String,
    pub summary: Option<String>,
    pub description: Option<String>,
    #[serde(default)]
    pub examples: Vec<Example>,
    #[serde(default)]
    pub preview: bool,
    #[serde(default)]
    pub experimental: bool,
    #[serde(default)]
    pub deprecated: bool,
    #[serde(default)]
    pub args: Vec<RawArg>,
}

#[derive(Deserialize)]
pub struct RawArg {
    pub options: Vec<String>,
    #[serde(default)]
    pub required: bool,
    pub choices: Option<Vec<String>>,
    pub default: Option<serde_json::Value>,
    #[serde(default)]
    pub help: String,
    pub nargs: Option<String>,
    pub action: Option<String>,
    pub type_name: Option<String>,
    pub group: Option<String>,
}

pub struct AzAdapter {
    script: PathBuf,
}

impl AzAdapter {
    pub fn new(script: PathBuf) -> Self {
        AzAdapter { script }
    }
}

#[cfg(windows)]
const INSTALL_DIRS: [&str; 2] = [
    r"C:\Program Files\Microsoft SDKs\Azure\CLI2",
    r"C:\Program Files (x86)\Microsoft SDKs\Azure\CLI2",
];

#[cfg_attr(windows, allow(dead_code))]
const UNIX_PYTHON_PATHS: [&str; 6] = [
    "/opt/az/bin/python3",
    "/usr/lib64/az/bin/python3",
    "/opt/homebrew/opt/azure-cli/libexec/bin/python3",
    "/opt/homebrew/opt/azure-cli/libexec/bin/python",
    "/usr/local/opt/azure-cli/libexec/bin/python3",
    "/usr/local/opt/azure-cli/libexec/bin/python",
];

/// Split a shell line into simple tokens, honouring single and double quotes.
fn shell_tokens(line: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut quote: Option<char> = None;
    let mut chars = line.chars().peekable();
    while let Some(c) = chars.next() {
        match quote {
            Some(q) if c == q => quote = None,
            Some(_) => cur.push(c),
            None if c == '\'' || c == '"' => quote = Some(c),
            None if c.is_whitespace() => {
                if !cur.is_empty() {
                    out.push(std::mem::take(&mut cur));
                }
            }
            None if c == '\\' => {
                if let Some(next) = chars.next() {
                    cur.push(next);
                }
            }
            None => cur.push(c),
        }
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}

fn looks_like_python_name(token: &str) -> bool {
    let base = token.rsplit('/').next().unwrap_or(token);
    base == "python"
        || base.starts_with("python3")
        || base.strip_prefix("python").is_some_and(|rest| rest.starts_with(|c: char| c.is_ascii_digit()))
}

/// Resolve a `$(dirname "$0")/...` or `${0%/*}/...` expression relative to `script_path`'s folder.
fn expand_script_dir(token: &str, script_path: &Path) -> String {
    let Some(dir) = script_path.parent().map(|p| p.to_string_lossy().into_owned()) else {
        return token.to_string();
    };
    let dir = dir.trim_end_matches('/');
    token
        .replace("$(dirname \"$0\")", dir)
        .replace("$(dirname '$0')", dir)
        .replace("$(dirname $0)", dir)
        .replace("`dirname \"$0\"`", dir)
        .replace("`dirname $0`", dir)
        .replace("${0%/*}", dir)
}

/// Inspect a Unix `az` wrapper or pip entrypoint script to find its Python interpreter.
pub fn parse_unix_az_script(
    script_path: &Path,
    content: &str,
    resolve_cmd: &dyn Fn(&str) -> Option<PathBuf>,
) -> Option<PathBuf> {
    let mut lines = content.lines();
    if let Some(first) = lines.next() {
        if let Some(shebang) = first.strip_prefix("#!") {
            let parts: Vec<&str> = shebang.split_whitespace().collect();
            if let Some(&interp) = parts.first() {
                if interp.ends_with("/env") || interp == "env" {
                    let cmd = parts.iter().skip(1).find(|p| !p.starts_with('-')).copied();
                    if let Some(cmd) = cmd.filter(|c| looks_like_python_name(c)) {
                        return resolve_cmd(cmd);
                    }
                } else if looks_like_python_name(interp) {
                    return Some(PathBuf::from(interp));
                }
            }
        }
    }
    for line in lines {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') || !trimmed.contains("azure.cli") {
            continue;
        }
        let expanded = expand_script_dir(trimmed, script_path);
        for tok in shell_tokens(&expanded) {
            if tok == "exec" || tok.contains('=') && !tok.starts_with('/') {
                continue;
            }
            if looks_like_python_name(&tok) {
                if tok.contains('/') {
                    return Some(PathBuf::from(tok));
                }
                if let Some(found) = resolve_cmd(&tok) {
                    return Some(found);
                }
            }
        }
    }
    None
}

/// For Homebrew installs (`<prefix>/bin/az` → `<prefix>/libexec/bin/python{3,}`), check the sibling libexec Python.
fn homebrew_sibling_python(az_path: &Path, exists: &dyn Fn(&Path) -> bool) -> Option<PathBuf> {
    let bin = az_path.parent()?;
    if bin.file_name().and_then(|n| n.to_str()) != Some("bin") {
        return None;
    }
    let prefix = bin.parent()?;
    for name in ["python3", "python"] {
        let candidate = prefix.join("libexec").join("bin").join(name);
        if exists(&candidate) {
            return Some(candidate);
        }
    }
    None
}

#[cfg_attr(windows, allow(dead_code))]
fn locate_unix_with(
    az_path: Option<PathBuf>,
    read_text: &dyn Fn(&Path) -> Option<String>,
    canonicalize: &dyn Fn(&Path) -> Option<PathBuf>,
    exists: &dyn Fn(&Path) -> bool,
    resolve_cmd: &dyn Fn(&str) -> Option<PathBuf>,
) -> Option<Launcher> {
    let python_launcher = |program: PathBuf| Launcher {
        program,
        prefix_args: vec!["-IBm".into(), "azure.cli".into()],
        env: vec![],
    };

    if let Some(ref az) = az_path {
        if let Some(content) = read_text(az) {
            if let Some(py) = parse_unix_az_script(az, &content, resolve_cmd).filter(|p| exists(p)) {
                return Some(python_launcher(py));
            }
        }
        if let Some(canon) = canonicalize(az) {
            if let Some(py) = homebrew_sibling_python(&canon, exists) {
                return Some(python_launcher(py));
            }
        }
        if let Some(py) = homebrew_sibling_python(az, exists) {
            return Some(python_launcher(py));
        }
    }

    if let Some(py) = UNIX_PYTHON_PATHS.iter().map(PathBuf::from).find(|p| exists(p)) {
        return Some(python_launcher(py));
    }

    // Fallback: invoke `az` directly and parse `--help` when no bundled Python was found.
    az_path.map(|program| Launcher { program, prefix_args: vec![], env: vec![] })
}

#[cfg(not(windows))]
fn unix_az_extra_dirs() -> Vec<PathBuf> {
    let mut dirs = vec![
        PathBuf::from("/opt/homebrew/bin"),
        PathBuf::from("/usr/local/bin"),
        PathBuf::from("/usr/bin"),
    ];
    if let Some(home) = dirs::home_dir() {
        dirs.push(home.join(".local").join("bin"));
    }
    dirs
}

/// True when `launcher` starts az via its Python interpreter (`python -IBm azure.cli`).
pub fn is_python_launcher(launcher: &Launcher) -> bool {
    launcher.prefix_args.iter().any(|a| a == "azure.cli")
}

/// Extract the `azure-cli` version string from `az version -o json`.
pub fn parse_az_version_json(json: &str) -> Option<String> {
    let value: serde_json::Value = serde_json::from_str(json).ok()?;
    value
        .get("azure-cli")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
}

// ---- Fallback `az --help` parser (used only when launching `az` directly without its Python) ----

#[derive(Debug, Clone, PartialEq)]
pub struct AzListingItem {
    pub name: String,
    pub summary: String,
    pub status: Status,
}

#[derive(Debug, Clone, PartialEq)]
pub struct AzHelpFlag {
    pub options: Vec<String>,
    pub required: bool,
    pub help: String,
    pub choices: Option<Vec<String>>,
    pub group: Option<String>,
}

#[derive(Debug, PartialEq)]
pub enum AzHelp {
    Group { subgroups: Vec<AzListingItem>, commands: Vec<AzListingItem> },
    Leaf(Vec<AzHelpFlag>),
}

static AZ_HELP_ENTRY: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"^\s{2,}(.+?)\s+:\s*(.*)$").ok());
static AZ_HELP_CONT: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"^\s{10,}(\S.*)$").ok());

fn parse_status_tag(raw: &str) -> (String, Status) {
    let mut name = raw.trim().to_string();
    let status = if let Some(s) = name.strip_suffix("[Deprecated]") {
        name = s.trim().to_string();
        Status::Deprecated
    } else if let Some(s) = name.strip_suffix("[Preview]") {
        name = s.trim().to_string();
        Status::Preview
    } else if let Some(s) = name.strip_suffix("[Experimental]") {
        name = s.trim().to_string();
        Status::Experimental
    } else {
        Status::Ga
    };
    (name, status)
}

fn extract_allowed_values(help: &str) -> (String, Option<Vec<String>>) {
    let Some(idx) = help.find("Allowed values:") else {
        return (help.trim().to_string(), None);
    };
    let before = help[..idx].trim().to_string();
    let after = help[idx + "Allowed values:".len()..].trim();
    // Allowed values themselves can contain dots (e.g. Microsoft.Compute/virtualMachines), so end
    // the list only at a sentence boundary (". ") or a trailing period.
    let slice = after
        .find(". ")
        .map(|i| &after[..i])
        .unwrap_or(after)
        .trim_end_matches('.');
    let values: Vec<String> = slice
        .split(',')
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
        .collect();
    if values.is_empty() {
        (help.trim().to_string(), None)
    } else {
        (before, Some(values))
    }
}

/// Parse `az <path> --help` output into either a group listing (subgroups/commands) or a leaf's flags.
pub fn parse_az_help(text: &str) -> AzHelp {
    let (Some(entry_re), Some(cont_re)) = (AZ_HELP_ENTRY.as_ref(), AZ_HELP_CONT.as_ref()) else {
        return AzHelp::Leaf(vec![]);
    };
    enum Section {
        None,
        Subgroups,
        Commands,
        Args(Option<String>),
    }
    let mut section = Section::None;
    let mut subgroups = Vec::new();
    let mut commands = Vec::new();
    let mut flags: Vec<AzHelpFlag> = Vec::new();

    for raw_line in text.lines() {
        let line = raw_line.trim_end();
        if line.is_empty() {
            continue;
        }
        if !line.starts_with(' ') {
            let header = line.trim_end_matches(':');
            section = match header {
                "Subgroups" => Section::Subgroups,
                "Commands" => Section::Commands,
                "Arguments" => Section::Args(None),
                h if h.ends_with("Arguments") => Section::Args(Some(h.to_string())),
                _ => Section::None,
            };
            continue;
        }
        match &section {
            Section::Subgroups | Section::Commands => {
                if let Some(c) = entry_re.captures(line) {
                    let (name, status) = parse_status_tag(&c[1]);
                    if !name.is_empty() && !name.contains(' ') {
                        let item = AzListingItem { name, summary: c[2].trim().to_string(), status };
                        if matches!(section, Section::Subgroups) {
                            subgroups.push(item);
                        } else {
                            commands.push(item);
                        }
                    }
                }
            }
            Section::Args(group) => {
                if let Some(c) = entry_re.captures(line) {
                    let lhs = c[1].trim();
                    let required = lhs.contains("[Required]");
                    let options: Vec<String> = lhs
                        .split_whitespace()
                        .filter(|t| t.starts_with('-'))
                        .map(String::from)
                        .collect();
                    if !options.is_empty() {
                        flags.push(AzHelpFlag {
                            options,
                            required,
                            help: c[2].trim().to_string(),
                            choices: None,
                            group: group.clone(),
                        });
                    }
                } else if let (Some(c), Some(last)) = (cont_re.captures(line), flags.last_mut()) {
                    if !last.help.is_empty() {
                        last.help.push(' ');
                    }
                    last.help.push_str(c[1].trim());
                }
            }
            Section::None => {}
        }
    }

    for f in &mut flags {
        let (clean, choices) = extract_allowed_values(&f.help);
        f.help = clean;
        f.choices = choices;
    }

    if !subgroups.is_empty() || !commands.is_empty() {
        AzHelp::Group { subgroups, commands }
    } else {
        AzHelp::Leaf(flags)
    }
}

fn help_leaf_to_schema(path: &[String], summary: &str, status: Status, flags: Vec<AzHelpFlag>, version: &str) -> CommandSchema {
    let verb = path.last().cloned().unwrap_or_default();
    let params = flags
        .into_iter()
        .map(|f| {
            let long: Vec<&String> = f.options.iter().filter(|o| o.starts_with("--")).collect();
            let name = long
                .iter()
                .max_by_key(|o| o.len())
                .map(|o| (*o).clone())
                .unwrap_or_else(|| f.options.first().cloned().unwrap_or_default());
            let aliases = f.options.iter().filter(|o| **o != name).cloned().collect();
            let kind = if f.choices.is_some() {
                ParamType::Enum
            } else if f.options.iter().any(|o| matches!(o.as_str(), "--yes" | "--no-wait" | "--debug" | "--verbose" | "--force")) {
                ParamType::Bool
            } else if f.options.iter().any(|o| o == "--file" || o.ends_with("-file")) {
                ParamType::File
            } else {
                ParamType::String
            };
            let secret = f.options.iter().any(|o| is_secret_flag(o, path));
            ParamSchema {
                name,
                aliases,
                kind,
                required: f.required,
                default: None,
                choices: f.choices,
                help: f.help,
                secret: secret.then_some(true),
                resolver: None,
                group: f.group,
            }
        })
        .collect();
    CommandSchema {
        id: format!("az {}", path.join(" ")),
        cli: Cli::Az,
        path: path.to_vec(),
        summary: if summary.is_empty() { path.join(" ") } else { summary.to_string() },
        description: None,
        examples: vec![],
        risk: risk_for_verb(&verb),
        status: Some(status),
        supports_json_output: true,
        result_fields: vec![],
        params,
        source: Source { generated_from: GeneratedFrom::Help, cli_version: version.to_string(), overlay: None },
    }
}

const MAX_HELP_DEPTH: usize = 6;

/// Walk `az --help` recursively when no bundled Python interpreter is available.
pub fn walk_az_help(run: &(dyn Fn(&[String]) -> AppResult<String> + Sync), version: &str) -> DumpResult {
    let mut result = DumpResult::default();
    let root = match run(&[]) {
        Ok(text) => text,
        Err(e) => {
            result.skipped.push(format!("az --help: {e}"));
            return result;
        }
    };
    let AzHelp::Group { subgroups, commands } = parse_az_help(&root) else {
        return result;
    };
    for cmd in commands {
        let path = vec![cmd.name.clone()];
        match run(&path).map(|t| parse_az_help(&t)) {
            Ok(AzHelp::Leaf(flags)) => result.commands.push(help_leaf_to_schema(&path, &cmd.summary, cmd.status, flags, version)),
            Ok(_) => {}
            Err(e) => result.skipped.push(format!("az {}: {e}", cmd.name)),
        }
    }
    for chunk in subgroups.chunks(6) {
        let partials: Vec<DumpResult> = std::thread::scope(|s| {
            let handles: Vec<_> = chunk
                .iter()
                .map(|g| s.spawn(move || walk_az_group(run, vec![g.name.clone()], version)))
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

fn walk_az_group(run: &(dyn Fn(&[String]) -> AppResult<String> + Sync), path: Vec<String>, version: &str) -> DumpResult {
    let mut result = DumpResult::default();
    if path.len() > MAX_HELP_DEPTH {
        result.skipped.push(format!("az {}: deeper than {MAX_HELP_DEPTH} levels, not walked", path.join(" ")));
        return result;
    }
    match run(&path).map(|t| parse_az_help(&t)) {
        Err(e) => result.skipped.push(format!("az {}: {e}", path.join(" "))),
        Ok(AzHelp::Leaf(_)) => {}
        Ok(AzHelp::Group { subgroups, commands }) => {
            for cmd in commands {
                let mut cmd_path = path.clone();
                cmd_path.push(cmd.name.clone());
                match run(&cmd_path).map(|t| parse_az_help(&t)) {
                    Ok(AzHelp::Leaf(flags)) => result.commands.push(help_leaf_to_schema(&cmd_path, &cmd.summary, cmd.status, flags, version)),
                    Ok(_) => {}
                    Err(e) => result.skipped.push(format!("az {}: {e}", cmd_path.join(" "))),
                }
            }
            for sub in subgroups {
                let mut sub_path = path.clone();
                sub_path.push(sub.name);
                let part = walk_az_group(run, sub_path, version);
                result.commands.extend(part.commands);
                result.skipped.extend(part.skipped);
            }
        }
    }
    result
}

impl CliAdapter for AzAdapter {
    fn cli(&self) -> Cli {
        Cli::Az
    }

    #[cfg(windows)]
    fn locate(&self) -> Option<Launcher> {
        // az.cmd lives in <CLI2>\wbin and runs "<CLI2>\python.exe -IBm azure.cli %*".
        let from_path = crate::paths::find_on_path(&["az.cmd"])
            .and_then(|cmd| cmd.parent()?.parent().map(|dir| dir.join("python.exe")));
        from_path
            .into_iter()
            .chain(INSTALL_DIRS.iter().map(|d| PathBuf::from(d).join("python.exe")))
            .find(|p| p.is_file())
            .map(|python| Launcher {
                program: python,
                prefix_args: vec!["-IBm".into(), "azure.cli".into()],
                env: vec![("AZ_INSTALLER".into(), "MSI".into())],
            })
    }

    #[cfg(not(windows))]
    fn locate(&self) -> Option<Launcher> {
        let extra = unix_az_extra_dirs();
        let az_path = crate::paths::find_on_path_or(&["az"], &extra);
        let read_text = |p: &Path| {
            // Only read small wrapper scripts, never large native binaries.
            let len = std::fs::metadata(p).ok()?.len();
            if len > 64 * 1024 {
                return None;
            }
            std::fs::read_to_string(p).ok()
        };
        let canonicalize = |p: &Path| std::fs::canonicalize(p).ok();
        let resolve_cmd = |name: &str| crate::paths::find_on_path_or(&[name], &extra);
        locate_unix_with(az_path, &read_text, &canonicalize, &crate::paths::is_executable, &resolve_cmd)
    }

    fn version(&self, launcher: &Launcher) -> AppResult<String> {
        if is_python_launcher(launcher) {
            let args = ["-I", "-c", "import azure.cli.core as c; print(c.__version__)"].map(String::from);
            let (code, out, err) = run_capture(&launcher.program, &args, &launcher.env)?;
            let version = out.trim().to_string();
            if code != 0 || version.is_empty() {
                return Err(AppError::Process(format!("could not read the az version: {}", err.trim())));
            }
            return Ok(version);
        }
        let mut args = launcher.prefix_args.clone();
        args.extend(["version".into(), "-o".into(), "json".into()]);
        let (code, out, err) = run_capture(&launcher.program, &args, &launcher.env)?;
        if code != 0 {
            return Err(AppError::Process(format!("could not read the az version: {}", err.trim())));
        }
        parse_az_version_json(&out).ok_or_else(|| AppError::Process("could not read the az version".into()))
    }

    fn dump(&self, launcher: &Launcher, version: &str) -> AppResult<DumpResult> {
        if is_python_launcher(launcher) {
            let args = vec!["-I".to_string(), self.script.to_string_lossy().into_owned()];
            let (code, out, err) = run_capture(&launcher.program, &args, &launcher.env)?;
            if code != 0 {
                let last = err.lines().last().unwrap_or("unknown error");
                return Err(AppError::Process(format!("az catalog dump failed: {last}")));
            }
            let raw: RawDump = serde_json::from_str(&out)?;
            return Ok(map_dump(raw, version));
        }
        let run = |path: &[String]| -> AppResult<String> {
            let mut args = launcher.prefix_args.clone();
            args.extend(path.iter().cloned());
            args.push("--help".into());
            let (code, out, err) = run_capture(&launcher.program, &args, &launcher.env)?;
            if code != 0 && out.trim().is_empty() {
                return Err(AppError::Process(err.trim().to_string()));
            }
            Ok(if out.trim().is_empty() { err } else { out })
        };
        Ok(walk_az_help(&run, version))
    }
}

pub fn map_dump(raw: RawDump, version: &str) -> DumpResult {
    let commands = raw.commands.into_iter().map(|c| map_command(c, version)).collect();
    DumpResult { commands, skipped: raw.skipped }
}

fn map_command(raw: RawCommand, version: &str) -> CommandSchema {
    let path: Vec<String> = raw.name.split(' ').map(String::from).collect();
    let verb = path.last().cloned().unwrap_or_default();
    let status = if raw.deprecated {
        Status::Deprecated
    } else if raw.preview {
        Status::Preview
    } else if raw.experimental {
        Status::Experimental
    } else {
        Status::Ga
    };
    let params = raw.args.iter().map(|a| map_arg(a, &path)).collect();
    CommandSchema {
        id: format!("az {}", raw.name),
        cli: Cli::Az,
        summary: raw.summary.unwrap_or_else(|| raw.name.clone()),
        description: raw.description,
        examples: raw.examples,
        risk: risk_for_verb(&verb),
        status: Some(status),
        supports_json_output: true,
        result_fields: vec![],
        params,
        source: Source { generated_from: GeneratedFrom::Knack, cli_version: version.to_string(), overlay: None },
        path,
    }
}

fn map_arg(a: &RawArg, path: &[String]) -> ParamSchema {
    let long: Vec<&String> = a.options.iter().filter(|o| o.starts_with("--")).collect();
    let name = long
        .iter()
        .max_by_key(|o| o.len())
        .map(|o| o.to_string())
        .unwrap_or_else(|| a.options.first().cloned().unwrap_or_default());
    let aliases = a.options.iter().filter(|o| **o != name).cloned().collect();
    let kind = param_type(a);
    let secret = a.options.iter().any(|o| is_secret_flag(o, path));
    ParamSchema {
        name,
        aliases,
        kind,
        required: a.required,
        default: if kind == ParamType::Bool { None } else { a.default.clone().filter(|d| !d.is_null()) },
        choices: a.choices.clone().filter(|c| !c.is_empty()),
        help: a.help.clone(),
        secret: secret.then_some(true),
        resolver: None,
        group: a.group.clone(),
    }
}

fn param_type(a: &RawArg) -> ParamType {
    let action = a.action.as_deref().unwrap_or("");
    if action.contains("store_true") || action.contains("store_false") {
        ParamType::Bool
    } else if a.choices.as_ref().is_some_and(|c| !c.is_empty()) {
        ParamType::Enum
    } else if matches!(a.nargs.as_deref(), Some("+") | Some("*")) {
        ParamType::List
    } else if a.type_name.as_deref() == Some("int") {
        ParamType::Int
    } else if a.options.iter().any(|o| o == "--file" || o.ends_with("-file")) {
        ParamType::File
    } else {
        ParamType::String
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::catalog::schema::Risk;
    use crate::paths::fixtures_dir;
    use std::collections::{HashMap, HashSet};

    fn sample() -> DumpResult {
        let text = std::fs::read_to_string(fixtures_dir().join("catalog").join("az-raw-sample.json")).unwrap();
        map_dump(serde_json::from_str(&text).unwrap(), "2.81.0")
    }

    fn find<'a>(r: &'a DumpResult, id: &str) -> &'a CommandSchema {
        r.commands.iter().find(|c| c.id == id).unwrap()
    }

    #[test]
    fn maps_to_the_shared_fixture() {
        let r = sample();
        let expected: CommandSchema = serde_json::from_str(
            &std::fs::read_to_string(fixtures_dir().join("catalog").join("keyvault-secret-set.json")).unwrap(),
        )
        .unwrap();
        let mut got = find(&r, "az keyvault secret set").clone();
        // The raw sample also has --file; the shared fixture has --expires instead.
        got.params.retain(|p| p.name != "--file");
        let mut want = expected.clone();
        want.params.retain(|p| p.name != "--expires");
        assert_eq!(got, want);
    }

    #[test]
    fn infers_types_risk_and_status() {
        let r = sample();
        let del = find(&r, "az group delete");
        assert_eq!(del.risk, Risk::High);
        assert_eq!(del.params[0].name, "--resource-group");
        assert_eq!(del.params[0].aliases, vec!["--name", "-n", "-g"]);
        assert_eq!(del.params[1].kind, ParamType::Bool);
        assert_eq!(del.params[1].default, None);
        assert_eq!(del.params[2].kind, ParamType::Enum);
        let vm = find(&r, "az vm list");
        assert_eq!(vm.status, Some(Status::Preview));
        assert_eq!(vm.params[0].kind, ParamType::Int);
        let kv = find(&r, "az keyvault secret set");
        assert_eq!(kv.params.iter().find(|p| p.name == "--file").unwrap().kind, ParamType::File);
        assert_eq!(kv.params.iter().find(|p| p.name == "--tags").unwrap().kind, ParamType::List);
        assert_eq!(r.skipped.len(), 1);
    }

    #[test]
    fn parses_homebrew_apt_rpm_and_pip_scripts() {
        let no_resolve = |_: &str| None;

        // Homebrew wrapper
        let brew = "#!/bin/bash\nAZ_INSTALLER=HOMEBREW exec /opt/homebrew/Cellar/azure-cli/2.81.0/libexec/bin/python -IBm azure.cli \"$@\"\n";
        assert_eq!(
            parse_unix_az_script(Path::new("/opt/homebrew/bin/az"), brew, &no_resolve),
            Some(PathBuf::from("/opt/homebrew/Cellar/azure-cli/2.81.0/libexec/bin/python"))
        );

        // apt wrapper (Ubuntu/Debian)
        let apt = "#!/usr/bin/env bash\nAZ_INSTALLER=DEB /opt/az/bin/python3 -Im azure.cli \"$@\"\n";
        assert_eq!(
            parse_unix_az_script(Path::new("/usr/bin/az"), apt, &no_resolve),
            Some(PathBuf::from("/opt/az/bin/python3"))
        );

        // rpm wrapper (RHEL/Fedora)
        let rpm = "#!/usr/bin/env bash\n/usr/lib64/az/bin/python3 -Im azure.cli \"$@\"\n";
        assert_eq!(
            parse_unix_az_script(Path::new("/usr/bin/az"), rpm, &no_resolve),
            Some(PathBuf::from("/usr/lib64/az/bin/python3"))
        );

        // pip venv entrypoint with direct Python shebang
        let pip = "#!/home/alex/.local/pipx/venvs/azure-cli/bin/python\nimport sys\n";
        assert_eq!(
            parse_unix_az_script(Path::new("/home/alex/.local/bin/az"), pip, &no_resolve),
            Some(PathBuf::from("/home/alex/.local/pipx/venvs/azure-cli/bin/python"))
        );

        // env python3 shebang
        let env_pip = "#!/usr/bin/env python3\nimport azure.cli\n";
        assert_eq!(
            parse_unix_az_script(Path::new("/usr/local/bin/az"), env_pip, &|n| (n == "python3").then(|| PathBuf::from("/usr/bin/python3"))),
            Some(PathBuf::from("/usr/bin/python3"))
        );

        // Relative wrapper using $(dirname "$0")
        let rel = "#!/bin/sh\nexec \"$(dirname \"$0\")/../libexec/bin/python\" -IBm azure.cli \"$@\"\n";
        assert_eq!(
            parse_unix_az_script(Path::new("/opt/homebrew/opt/azure-cli/bin/az"), rel, &no_resolve),
            Some(PathBuf::from("/opt/homebrew/opt/azure-cli/bin/../libexec/bin/python"))
        );
    }

    #[test]
    fn locate_unix_prefers_python_and_falls_back_to_direct_az() {
        let no_resolve = |_: &str| None;

        // Homebrew symlink with sibling libexec/bin/python
        let brew_files: HashSet<PathBuf> = [
            PathBuf::from("/opt/homebrew/bin/az"),
            PathBuf::from("/opt/homebrew/Cellar/azure-cli/2.81.0/libexec/bin/python"),
        ]
        .into_iter()
        .collect();
        let l = locate_unix_with(
            Some(PathBuf::from("/opt/homebrew/bin/az")),
            &|_| None,
            &|_| Some(PathBuf::from("/opt/homebrew/Cellar/azure-cli/2.81.0/bin/az")),
            &|p| brew_files.contains(p),
            &no_resolve,
        )
        .unwrap();
        assert!(is_python_launcher(&l));
        assert_eq!(l.program, PathBuf::from("/opt/homebrew/Cellar/azure-cli/2.81.0/libexec/bin/python"));
        assert_eq!(l.prefix_args, vec!["-IBm", "azure.cli"]);

        // Unknown wrapper with no Python falls back to direct `az` launcher.
        let direct_files: HashSet<PathBuf> = [PathBuf::from("/usr/local/bin/az")].into_iter().collect();
        let l = locate_unix_with(
            Some(PathBuf::from("/usr/local/bin/az")),
            &|_| Some("#!/bin/sh\nexec /custom/wrapper \"$@\"\n".into()),
            &|p| Some(p.to_path_buf()),
            &|p| direct_files.contains(p),
            &no_resolve,
        )
        .unwrap();
        assert!(!is_python_launcher(&l));
        assert_eq!(l.program, PathBuf::from("/usr/local/bin/az"));
        assert!(l.prefix_args.is_empty());
    }

    #[test]
    fn parses_az_version_json() {
        assert_eq!(
            parse_az_version_json(r#"{"azure-cli": "2.81.0", "azure-cli-core": "2.81.0"}"#).as_deref(),
            Some("2.81.0")
        );
        assert_eq!(parse_az_version_json("{}"), None);
        assert_eq!(parse_az_version_json("not json"), None);
    }

    #[test]
    fn parses_and_walks_az_help_fallback() {
        let dir = fixtures_dir().join("catalog");
        let root = std::fs::read_to_string(dir.join("az-help-root.txt")).unwrap();
        let group = std::fs::read_to_string(dir.join("az-help-group.txt")).unwrap();
        let leaf = std::fs::read_to_string(dir.join("az-help-leaf.txt")).unwrap();

        let mut pages: HashMap<String, String> = HashMap::new();
        pages.insert("".into(), root);
        pages.insert("group".into(), group);
        pages.insert("group delete".into(), leaf);
        let run = |path: &[String]| -> AppResult<String> {
            pages.get(&path.join(" ")).cloned().ok_or_else(|| AppError::Process("missing".into()))
        };

        let dumped = walk_az_help(&run, "2.81.0");
        let del = dumped.commands.iter().find(|c| c.id == "az group delete").unwrap();
        assert_eq!(del.source.generated_from, GeneratedFrom::Help);
        assert_eq!(del.risk, Risk::High);
        assert!(del.supports_json_output);
        let rg = del.params.iter().find(|p| p.name == "--resource-group").unwrap();
        assert!(rg.required);
        assert!(rg.aliases.contains(&"--name".to_string()));
        assert!(rg.aliases.contains(&"-g".to_string()));
        let force = del.params.iter().find(|p| p.name == "--force-deletion-types").unwrap();
        assert_eq!(force.kind, ParamType::Enum);
        assert_eq!(force.choices.as_ref().map(Vec::len), Some(2));
        let yes = del.params.iter().find(|p| p.name == "--yes").unwrap();
        assert_eq!(yes.kind, ParamType::Bool);
        let output = del.params.iter().find(|p| p.name == "--output").unwrap();
        assert_eq!(output.group.as_deref(), Some("Global Arguments"));
        assert!(!dumped.skipped.is_empty());

        // A looping help page stops at MAX_HELP_DEPTH instead of overflowing the stack.
        let loop_run = |_: &[String]| -> AppResult<String> {
            Ok("Group\n    az\n\nSubgroups:\n    loop : Loops forever.\n".into())
        };
        let looped = walk_az_help(&loop_run, "2.81.0");
        assert!(looped.commands.is_empty());
        assert_eq!(looped.skipped.len(), 1);
        assert!(looped.skipped[0].contains("deeper than 6 levels"));
    }

    #[test]
    #[ignore = "needs a real az install; run with BRIDGE_LIVE=1 cargo test -- --ignored"]
    fn live_dump() {
        let script = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("scripts").join("az_dump_commands.py");
        let adapter = AzAdapter::new(script);
        let launcher = adapter.locate().expect("az installed");
        let version = adapter.version(&launcher).unwrap();
        let r = adapter.dump(&launcher, &version).unwrap();
        assert!(r.commands.len() > 3000);
        let kv = r.commands.iter().find(|c| c.id == "az keyvault secret set").unwrap();
        assert!(kv.summary.to_lowercase().contains("secret"));
        assert!(kv.params.iter().any(|p| p.name == "--vault-name" && p.required));
    }
}
