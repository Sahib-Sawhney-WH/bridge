use super::{PacProfile, PacState};
use crate::catalog::adapter::{run_capture, Launcher};
use crate::error::{AppError, AppResult};

const COLUMNS: [&str; 9] = ["Index", "Active", "Kind", "Name", "User", "Cloud", "Type", "Environment", "Environment Url"];

/// Slices `line` by character offsets `[start..end)` (clamped to length) so multi-byte UTF-8
/// characters in earlier columns never shift or break subsequent column slices.
fn char_slice(line: &str, start: usize, end: usize) -> &str {
    if start >= end {
        return "";
    }
    let mut b_start = line.len();
    let mut b_end = line.len();
    for (ci, (bi, _)) in line.char_indices().enumerate() {
        if ci == start {
            b_start = bi;
        }
        if ci == end {
            b_end = bi;
            break;
        }
    }
    &line[b_start..b_end]
}

/// `pac auth list` prints a fixed-width table. Columns are sliced by header character offsets,
/// because empty cells make whitespace splitting unreliable and non-ASCII names shift byte offsets.
pub fn parse_auth_list(text: &str) -> Vec<PacProfile> {
    let mut lines = text.lines().skip_while(|l| !l.trim_start().starts_with("Index"));
    let Some(header) = lines.next() else { return vec![] };
    let mut starts: Vec<(usize, &str)> = Vec::new();
    let mut from = 0;
    for col in COLUMNS {
        // "Environment" also prefixes "Environment Url", so search after the previous column.
        match header[from..].find(col) {
            Some(pos) => {
                let char_start = header[..from + pos].chars().count();
                starts.push((char_start, col));
                from += pos + col.len();
            }
            None => return vec![],
        }
    }
    let cell = |line: &str, i: usize| -> Option<String> {
        let start = starts[i].0;
        let end = starts.get(i + 1).map(|s| s.0).unwrap_or(usize::MAX);
        let trimmed = char_slice(line, start, end).trim();
        (!trimmed.is_empty()).then(|| trimmed.to_string())
    };
    lines
        .filter(|l| l.trim_start().starts_with('['))
        .filter_map(|l| {
            let index = cell(l, 0)?.trim_matches(|c| c == '[' || c == ']').parse().ok()?;
            Some(PacProfile {
                index,
                active: cell(l, 1).is_some_and(|a| a == "*"),
                name: cell(l, 3),
                user: cell(l, 4).unwrap_or_default(),
                cloud: cell(l, 5),
                environment_name: cell(l, 7),
                environment_url: cell(l, 8),
            })
        })
        .collect()
}

/// (Friendly name, Org URL) from `pac env who`.
pub fn parse_env_who(text: &str) -> (Option<String>, Option<String>) {
    let value = |key: &str| {
        text.lines()
            .find_map(|l| l.trim().strip_prefix(key).map(|v| v.trim().to_string()))
            .filter(|v| !v.is_empty())
    };
    (value("Friendly Name:"), value("Org URL:"))
}

fn pac(launcher: &Launcher, args: &[&str]) -> AppResult<(i32, String, String)> {
    let mut full = launcher.prefix_args.clone();
    full.extend(args.iter().map(|s| s.to_string()));
    run_capture(&launcher.program, &full, &launcher.env)
}

pub fn profiles(launcher: &Launcher) -> AppResult<Vec<PacProfile>> {
    let (_, out, _) = pac(launcher, &["auth", "list"])?;
    Ok(parse_auth_list(&out))
}

pub fn state(launcher: Option<&Launcher>) -> PacState {
    let Some(l) = launcher else { return PacState::Missing };
    let Ok(list) = profiles(l) else { return PacState::SignedOut };
    let Some(active) = list.into_iter().find(|p| p.active) else { return PacState::SignedOut };
    let (who_name, who_url) = match pac(l, &["env", "who"]) {
        Ok((0, out, _)) => parse_env_who(&out),
        _ => (None, None),
    };
    PacState::SignedIn {
        profile_name: active.name,
        user: active.user,
        environment_name: who_name.or(active.environment_name),
        environment_url: who_url.or(active.environment_url),
    }
}

/// The `pac auth select --index` value for the profile named `name`, if it still exists.
pub fn profile_index(profiles: &[PacProfile], name: &str) -> Option<u32> {
    profiles.iter().find(|p| p.name.as_deref() == Some(name)).map(|p| p.index)
}

pub fn select_profile(launcher: &Launcher, index: u32) -> AppResult<()> {
    let idx = index.to_string();
    let (code, out, err) = pac(launcher, &["auth", "select", "--index", &idx])?;
    if code != 0 {
        let msg = if err.trim().is_empty() { out } else { err };
        return Err(AppError::Process(crate::redact::redact_text(msg.trim())));
    }
    Ok(())
}

pub fn select_environment(launcher: &Launcher, environment: &str) -> AppResult<()> {
    let environment = environment.trim();
    if environment.is_empty() || environment.starts_with('-') {
        return Err(AppError::Invalid("Choose an environment.".into()));
    }
    let (code, out, err) = pac(launcher, &["env", "select", "--environment", environment])?;
    if code != 0 {
        let msg = if err.trim().is_empty() { out } else { err };
        return Err(AppError::Process(crate::redact::redact_text(msg.trim())));
    }
    Ok(())
}

/// (environment URL, type) pairs from `pac admin list`. Columns are found from the header, so
/// extra or reordered columns don't break it; a header without "Environment Url" and "Type" yields nothing.
pub fn parse_admin_types(text: &str) -> Vec<(String, String)> {
    let mut lines = text.lines().skip_while(|l| !l.contains("Environment Url"));
    let Some(header) = lines.next() else { return vec![] };
    let (Some(url_byte), Some(type_byte)) = (header.find("Environment Url"), header.find("Type")) else { return vec![] };
    let next_col = |from: usize| {
        // Start of the next header word after `from`'s column name.
        header[from..]
            .find("  ")
            .and_then(|gap| header[from + gap..].find(|c: char| c != ' ').map(|w| header[..from + gap + w].chars().count()))
            .unwrap_or(usize::MAX)
    };
    let (url_at, type_at) = (header[..url_byte].chars().count(), header[..type_byte].chars().count());
    let (url_end, type_end) = (next_col(url_byte), next_col(type_byte));
    let cell = |l: &str, a: usize, b: usize| char_slice(l, a, b).trim().to_string();
    lines
        .map(|l| (cell(l, url_at, url_end), cell(l, type_at, type_end)))
        .filter(|(u, t)| u.starts_with("https://") && !t.is_empty())
        .collect()
}

fn same_url(a: &str, b: &str) -> bool {
    a.trim_end_matches('/').eq_ignore_ascii_case(b.trim_end_matches('/'))
}

/// The environment's type in lower case ("production", "sandbox", ...), or None on any failure.
pub fn environment_type(launcher: &Launcher, url: &str) -> Option<String> {
    let (code, out, _) = pac(launcher, &["admin", "list"]).ok()?;
    if code != 0 {
        return None;
    }
    parse_admin_types(&out).into_iter().find(|(u, _)| same_url(u, url)).map(|(_, t)| t.to_ascii_lowercase())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::paths::fixtures_dir;

    fn fixture(name: &str) -> String {
        std::fs::read_to_string(fixtures_dir().join("contexts").join(name)).unwrap()
    }

    #[test]
    fn parses_auth_table() {
        let p = parse_auth_list(&fixture("pac-auth-list.txt"));
        assert_eq!(p.len(), 2);
        assert!(!p[0].active);
        assert!(p[1].active);
        assert_eq!(p[1].index, 2);
        assert_eq!(p[1].name.as_deref(), Some("prod"));
        assert_eq!(p[1].environment_name.as_deref(), Some("Northwind (default)"));
        assert_eq!(p[1].environment_url.as_deref(), Some("https://northwind.crm.dynamics.com/"));
    }

    #[test]
    fn finds_a_profile_by_name() {
        let p = parse_auth_list(&fixture("pac-auth-list.txt"));
        assert_eq!(profile_index(&p, "prod"), Some(2));
        assert_eq!(profile_index(&p, "gone"), None);
        assert_eq!(profile_index(&[], "prod"), None);
    }

    #[test]
    fn no_profiles_message_is_empty() {
        assert!(parse_auth_list("No profiles were found on this computer. Please run 'pac auth create' to create one.").is_empty());
    }

    #[test]
    fn parses_env_who() {
        let (name, url) = parse_env_who(&fixture("pac-env-who.txt"));
        assert_eq!(name.as_deref(), Some("Northwind (default)"));
        assert_eq!(url.as_deref(), Some("https://northwind.crm.dynamics.com/"));
    }

    #[test]
    fn parses_admin_types() {
        let t = parse_admin_types(&fixture("pac-admin-list.txt"));
        assert_eq!(t.len(), 3);
        assert!(t.contains(&("https://northwind-prod.crm.dynamics.com/".into(), "Production".into())));
        assert!(t.contains(&("https://northwind-dev.crm.dynamics.com/".into(), "Sandbox".into())));
        assert!(parse_admin_types("Error: not signed in").is_empty());
    }

    #[test]
    fn urls_match_ignoring_case_and_trailing_slash() {
        assert!(same_url("https://A.crm.dynamics.com/", "https://a.crm.dynamics.com"));
    }

    #[test]
    fn parses_non_ascii_admin_types_without_byte_drift() {
        let row = |a: &str, b: &str, c: &str| format!("{a:<20}{b:<42}{c}");
        let table = [
            row("Environment", "Environment Url", "Type"),
            row("München – Prod", "https://munich.crm.dynamics.com/", "Production"),
        ]
        .join("\n");
        let parsed = parse_admin_types(&table);
        assert_eq!(parsed, vec![("https://munich.crm.dynamics.com/".into(), "Production".into())]);
    }
}
