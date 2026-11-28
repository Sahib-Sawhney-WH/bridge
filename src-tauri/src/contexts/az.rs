use serde::Deserialize;

use super::{AzState, Subscription};
use crate::catalog::adapter::{run_capture, Launcher};
use crate::error::{AppError, AppResult};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Account {
    id: String,
    name: String,
    tenant_id: String,
    tenant_display_name: Option<String>,
    #[serde(default)]
    is_default: bool,
    user: Option<User>,
}

#[derive(Deserialize)]
struct User {
    name: String,
}

pub fn parse_account(json: &str) -> AppResult<AzState> {
    let a: Account = serde_json::from_str(json)?;
    Ok(AzState::SignedIn {
        tenant_id: a.tenant_id,
        tenant_name: a.tenant_display_name.filter(|n| !n.is_empty()),
        subscription_id: a.id,
        subscription_name: a.name,
        user: a.user.map(|u| u.name).unwrap_or_default(),
    })
}

pub fn parse_subscriptions(json: &str) -> AppResult<Vec<Subscription>> {
    let list: Vec<Account> = serde_json::from_str(json)?;
    Ok(list.into_iter().map(|a| Subscription { id: a.id, name: a.name, tenant_id: a.tenant_id, is_default: a.is_default }).collect())
}

fn az(launcher: &Launcher, args: &[&str]) -> AppResult<(i32, String, String)> {
    let mut full = launcher.prefix_args.clone();
    full.extend(args.iter().map(|s| s.to_string()));
    run_capture(&launcher.program, &full, &launcher.env)
}

pub fn state(launcher: Option<&Launcher>) -> AzState {
    let Some(l) = launcher else { return AzState::Missing };
    match az(l, &["account", "show", "-o", "json", "--only-show-errors"]) {
        Ok((0, out, _)) => parse_account(&out).unwrap_or(AzState::SignedOut),
        _ => AzState::SignedOut,
    }
}

pub fn list(launcher: &Launcher) -> AppResult<Vec<Subscription>> {
    let (code, out, err) = az(launcher, &["account", "list", "-o", "json", "--only-show-errors"])?;
    if code != 0 {
        return Err(AppError::Process(crate::redact::redact_text(err.trim())));
    }
    parse_subscriptions(&out)
}

pub fn set(launcher: &Launcher, id: &str) -> AppResult<()> {
    let id = id.trim();
    if id.is_empty() || id.starts_with('-') {
        return Err(AppError::Invalid("Choose a subscription.".into()));
    }
    let (code, _, err) = az(launcher, &["account", "set", "--subscription", id, "--only-show-errors"])?;
    if code != 0 {
        return Err(AppError::Process(crate::redact::redact_text(err.trim())));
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
    fn parses_account_show() {
        let AzState::SignedIn { tenant_name, subscription_name, user, .. } = parse_account(&fixture("az-account-show.json")).unwrap() else {
            panic!("expected signed in")
        };
        assert_eq!(tenant_name.as_deref(), Some("Northwind Traders"));
        assert_eq!(subscription_name, "Northwind-Prod-01");
        assert_eq!(user, "ines.okafor@northwindtraders.com");
    }

    #[test]
    fn parses_account_list() {
        let subs = parse_subscriptions(&fixture("az-account-list.json")).unwrap();
        assert_eq!(subs.len(), 2);
        assert!(subs[0].is_default);
        assert_eq!(subs[1].name, "Northwind-Dev");
    }

    #[test]
    fn missing_cli_reports_missing() {
        assert_eq!(state(None), AzState::Missing);
    }
}
