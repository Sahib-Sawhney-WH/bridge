use super::{PacProfile, PacState};
use crate::catalog::adapter::{run_capture, Launcher};
use crate::error::{AppError, AppResult};

const COLUMNS: [&str; 9] = ["Index", "Active", "Kind", "Name", "User", "Cloud", "Type", "Environment", "Environment Url"];

/// `pac auth list` prints a fixed-width table. Columns are sliced by header offsets,
/// because empty cells make whitespace splitting unreliable.
pub fn parse_auth_list(text: &str) -> Vec<PacProfile> {
    let mut lines = text.lines().skip_while(|l| !l.trim_start().starts_with("Index"));
    let Some(header) = lines.next() else { return vec![] };
    let mut starts: Vec<(usize, &str)> = Vec::new();
    let mut from = 0;
    for col in COLUMNS {
        // "Environment" also prefixes "Environment Url", so search after the previous column.
        match header[from..].find(col) {
            Some(pos) => {
                starts.push((from + pos, col));
                from += pos + col.len();
            }
            None => return vec![],
        }
    }
    let cell = |line: &str, i: usize| -> Option<String> {
        let start = starts[i].0;
        let end = starts.get(i + 1).map(|s| s.0).unwrap_or(line.len());
        line.get(start.min(line.len())..end.min(line.len())).map(str::trim).filter(|s| !s.is_empty()).map(String::from)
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
    let args: Vec<String> = args.iter().map(|s| s.to_string()).collect();
    run_capture(&launcher.program, &args, &launcher.env)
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

pub fn select_profile(launcher: &Launcher, index: u32) -> AppResult<()> {
    let idx = index.to_string();
    let (code, out, err) = pac(launcher, &["auth", "select", "--index", &idx])?;
    if code != 0 {
        return Err(AppError::Process(if err.trim().is_empty() { out } else { err }.trim().to_string()));
    }
    Ok(())
}

pub fn select_environment(launcher: &Launcher, environment: &str) -> AppResult<()> {
    let (code, out, err) = pac(launcher, &["env", "select", "--environment", environment])?;
    if code != 0 {
        return Err(AppError::Process(if err.trim().is_empty() { out } else { err }.trim().to_string()));
    }
    Ok(())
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
    fn no_profiles_message_is_empty() {
        assert!(parse_auth_list("No profiles were found on this computer. Please run 'pac auth create' to create one.").is_empty());
    }

    #[test]
    fn parses_env_who() {
        let (name, url) = parse_env_who(&fixture("pac-env-who.txt"));
        assert_eq!(name.as_deref(), Some("Northwind (default)"));
        assert_eq!(url.as_deref(), Some("https://northwind.crm.dynamics.com/"));
    }
}
