//! Administrator policy.
//! On Windows, `%ProgramData%\Bridge\policy.json` holds structured org rules, and
//! `HKLM\Software\Policies\Bridge` supports `PolicyPath` (overrides file path) and
//! backwards-compatible `UpdateUrl` (overrides `updateUrl`).
//! On macOS and Linux, `/etc/bridge/policy.json` holds the same structured JSON.
//!
//! Missing policy means defaults (no restrictions). Any unreadable, malformed, or invalid
//! policy file fails closed: updates off, AI locked off, and commands blocked.

use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use serde::Serialize;
use tauri::Url;

use crate::contexts::{AzState, KubeState};

pub const CORRUPT_POLICY_MSG: &str =
    "Your organization's policy file couldn't be read. Contact your administrator.";
pub const DEFAULT_BLOCK_REASON: &str = "Blocked by your organization's policy.";

#[derive(Debug, Clone, PartialEq)]
pub enum UpdatePolicy {
    /// No policy: Settings decides.
    Unset,
    /// A valid https address, used and locked.
    UpdateUrl(Url),
    /// Policy exists but is empty, invalid or unreadable: updates are off and locked.
    UpdatesOff,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommandRule {
    pub pattern: String,
    pub tokens: Vec<String>,
    pub reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PolicyLibrary {
    pub name: String,
    pub path: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct AdminPolicy {
    pub active: bool,
    pub corrupt: Option<String>,
    pub update: UpdatePolicy,
    pub blocked_commands: Vec<CommandRule>,
    pub require_typed_confirm: Vec<CommandRule>,
    pub production_tenants: Vec<String>,
    pub production_subscriptions: Vec<String>,
    pub production_kube_contexts: Vec<String>,
    pub allow_ai: Option<bool>,
    pub allowed_ai_endpoints: Vec<String>,
    pub runbook_libraries: Vec<PolicyLibrary>,
}

impl Default for AdminPolicy {
    fn default() -> Self {
        Self::unset()
    }
}

#[derive(Serialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PolicySummary {
    pub active: bool,
    pub corrupt: bool,
    pub blocked_count: usize,
    pub confirm_count: usize,
    pub production_rule_count: usize,
    pub ai_locked_off: bool,
    pub allowed_ai_endpoints_count: usize,
    pub runbook_library_count: usize,
}

impl AdminPolicy {
    pub fn unset() -> Self {
        Self {
            active: false,
            corrupt: None,
            update: UpdatePolicy::Unset,
            blocked_commands: vec![],
            require_typed_confirm: vec![],
            production_tenants: vec![],
            production_subscriptions: vec![],
            production_kube_contexts: vec![],
            allow_ai: None,
            allowed_ai_endpoints: vec![],
            runbook_libraries: vec![],
        }
    }

    pub fn corrupt(reason: impl Into<String>) -> Self {
        Self {
            active: true,
            corrupt: Some(reason.into()),
            update: UpdatePolicy::UpdatesOff,
            blocked_commands: vec![],
            require_typed_confirm: vec![],
            production_tenants: vec![],
            production_subscriptions: vec![],
            production_kube_contexts: vec![],
            allow_ai: Some(false),
            allowed_ai_endpoints: vec![],
            runbook_libraries: vec![],
        }
    }

    pub fn summary(&self) -> PolicySummary {
        PolicySummary {
            active: self.active,
            corrupt: self.corrupt.is_some(),
            blocked_count: self.blocked_commands.len(),
            confirm_count: self.require_typed_confirm.len(),
            production_rule_count: self.production_tenants.len()
                + self.production_subscriptions.len()
                + self.production_kube_contexts.len(),
            ai_locked_off: self.corrupt.is_some() || self.allow_ai == Some(false),
            allowed_ai_endpoints_count: self.allowed_ai_endpoints.len(),
            runbook_library_count: self.runbook_libraries.len(),
        }
    }

    /// Returns the plain-English refusal reason if this command is blocked by policy (or if the
    /// policy file itself is corrupt/unreadable).
    pub fn blocked_reason(&self, command_id: Option<&str>, argv: &[String]) -> Option<String> {
        if self.corrupt.is_some() {
            return Some(CORRUPT_POLICY_MSG.into());
        }
        self.blocked_commands
            .iter()
            .find(|r| matches_rule(&r.tokens, command_id, argv))
            .map(|r| r.reason.clone().unwrap_or_else(|| DEFAULT_BLOCK_REASON.into()))
    }

    /// Returns `Some(reason)` when a `requireTypedConfirm` rule matches this command.
    pub fn requires_typed_confirm(&self, command_id: Option<&str>, argv: &[String]) -> Option<Option<String>> {
        if self.corrupt.is_some() {
            return None;
        }
        self.require_typed_confirm
            .iter()
            .find(|r| matches_rule(&r.tokens, command_id, argv))
            .map(|r| r.reason.clone())
    }

    /// True when the active Azure tenant/subscription or Kubernetes context matches an org production rule.
    pub fn is_policy_production(&self, az: &AzState, kube: &KubeState) -> bool {
        if let AzState::SignedIn { tenant_id, tenant_name, subscription_id, subscription_name, .. } = az {
            if self.production_tenants.iter().any(|t| {
                t.eq_ignore_ascii_case(tenant_id)
                    || tenant_name.as_deref().is_some_and(|n| t.eq_ignore_ascii_case(n))
            }) {
                return true;
            }
            if self.production_subscriptions.iter().any(|s| {
                s.eq_ignore_ascii_case(subscription_id) || s.eq_ignore_ascii_case(subscription_name)
            }) {
                return true;
            }
        }
        if let KubeState::Active { context, .. } = kube {
            if self.production_kube_contexts.iter().any(|pat| glob_match_ci(pat, context)) {
                return true;
            }
        }
        false
    }

    /// True when AI assist is locked off (either explicitly via `allowAi: false` or via a corrupt policy).
    pub fn ai_locked_off(&self) -> bool {
        self.corrupt.is_some() || self.allow_ai == Some(false)
    }

    /// Checks whether AI assist may be used against `endpoint` under this policy.
    pub fn check_ai_endpoint(&self, endpoint: &Url) -> crate::error::AppResult<()> {
        if self.corrupt.is_some() {
            return Err(crate::error::AppError::PolicyBlocked(CORRUPT_POLICY_MSG.into()));
        }
        if self.allow_ai == Some(false) {
            return Err(crate::error::AppError::PolicyBlocked(
                "AI assist is disabled by your organization's policy.".into(),
            ));
        }
        if has_url_credentials_or_fragment(endpoint) {
            return Err(crate::error::AppError::Invalid(
                "AI endpoint addresses cannot contain credentials or fragments.".into(),
            ));
        }
        if !self.allowed_ai_endpoints.is_empty() {
            let Some(actual) = normalized_origin(endpoint) else {
                return Err(crate::error::AppError::PolicyBlocked(
                    "That AI endpoint isn't allowed by your organization's policy.".into(),
                ));
            };
            let actual_path = endpoint.path().trim_end_matches('/');
            let allowed = self.allowed_ai_endpoints.iter().any(|entry| {
                let Ok(allowed_url) = entry.parse::<Url>() else { return false };
                if normalized_origin(&allowed_url).as_deref() != Some(actual.as_str()) {
                    return false;
                }
                let allowed_path = allowed_url.path().trim_end_matches('/');
                if allowed_path.is_empty() {
                    true
                } else {
                    actual_path == allowed_path
                        || actual_path
                            .strip_prefix(allowed_path)
                            .is_some_and(|rest| rest.starts_with('/'))
                }
            });
            if !allowed {
                return Err(crate::error::AppError::PolicyBlocked(
                    "That AI endpoint isn't allowed by your organization's policy.".into(),
                ));
            }
        }
        Ok(())
    }
}

/// True when `host` is a loopback address (`localhost`, `127.0.0.0/8`, or `::1`).
pub fn is_loopback_host(host: &str) -> bool {
    if host.eq_ignore_ascii_case("localhost") {
        return true;
    }
    let bare = host.strip_prefix('[').and_then(|s| s.strip_suffix(']')).unwrap_or(host);
    bare.parse::<std::net::IpAddr>().is_ok_and(|ip| ip.is_loopback())
}

/// True when a URL carries embedded credentials (`user:pass@`) or a `#fragment`.
pub fn has_url_credentials_or_fragment(url: &Url) -> bool {
    !url.username().is_empty() || url.password().is_some() || url.fragment().is_some()
}

/// Normalizes an HTTP/HTTPS URL's origin (`scheme://host[:port]`) for policy allowlist matching.
fn normalized_origin(url: &Url) -> Option<String> {
    let scheme = url.scheme().to_ascii_lowercase();
    if scheme != "http" && scheme != "https" {
        return None;
    }
    let host = url.host_str()?.to_ascii_lowercase();
    let port = url.port_or_known_default();
    let omit_port = (scheme == "https" && port == Some(443)) || (scheme == "http" && port == Some(80));
    match port {
        Some(p) if !omit_port => Some(format!("{scheme}://{host}:{p}")),
        _ => Some(format!("{scheme}://{host}")),
    }
}

/// Matches a rule prefix (case-insensitive per token) against `command_id` and `argv`.
/// Handles interleaved flags (boolean and flag+value) so inserting e.g. `--force` or
/// `--context prod` before a subcommand or positional resource type cannot bypass a policy rule.
/// Also handles `kubectl` `TYPE/NAME` slash syntax (e.g. `namespace/prod` matches `namespace`).
fn matches_rule(rule_tokens: &[String], command_id: Option<&str>, argv: &[String]) -> bool {
    if rule_tokens.is_empty() {
        return false;
    }
    if let Some(id) = command_id {
        let id_tokens: Vec<&str> = id.split_whitespace().collect();
        if starts_with_ci(&id_tokens, rule_tokens) {
            return true;
        }
    }
    let Some(first) = argv.first() else {
        return false;
    };
    if !first.eq_ignore_ascii_case(&rule_tokens[0]) {
        return false;
    }
    if rule_tokens.len() == 1 {
        return true;
    }
    let is_kubectl = rule_tokens[0].eq_ignore_ascii_case("kubectl");
    // Bounded DFS over argv[1..]: match rule_tokens[1..] while skipping flags (1 token for boolean
    // flags, or 2 tokens for flags without `=`). Fails closed if exploration budget runs out.
    let mut stack: Vec<(usize, usize, u8)> = vec![(1, 1, 0)];
    let mut budget = 128usize;
    while let Some((arg_idx, rule_idx, branches)) = stack.pop() {
        if rule_idx >= rule_tokens.len() {
            return true;
        }
        if arg_idx >= argv.len() {
            continue;
        }
        if budget == 0 {
            return true;
        }
        budget -= 1;
        let tok = &argv[arg_idx];
        if tok == "--" {
            // Remaining args are positional; check straight prefix without skipping flags.
            let rest: Vec<&str> = argv[arg_idx + 1..].iter().map(String::as_str).collect();
            if rest.len() >= rule_tokens.len() - rule_idx
                && rest
                    .iter()
                    .zip(rule_tokens[rule_idx..].iter())
                    .all(|(c, p)| token_matches(c, p, is_kubectl))
            {
                return true;
            }
            continue;
        }
        if tok.starts_with('-') {
            stack.push((arg_idx + 1, rule_idx, branches));
            if !tok.contains('=') && argv.get(arg_idx + 1).is_some_and(|n| !n.starts_with('-')) {
                if branches >= 6 {
                    return true;
                }
                stack.push((arg_idx + 2, rule_idx, branches + 1));
            }
            continue;
        }
        if token_matches(tok, &rule_tokens[rule_idx], is_kubectl) {
            stack.push((arg_idx + 1, rule_idx + 1, branches));
        }
    }
    false
}

fn token_matches(candidate: &str, rule: &str, is_kubectl: bool) -> bool {
    candidate.eq_ignore_ascii_case(rule)
        || (is_kubectl && candidate.split('/').next().is_some_and(|head| head.eq_ignore_ascii_case(rule)))
}

fn starts_with_ci(candidate: &[&str], prefix: &[String]) -> bool {
    candidate.len() >= prefix.len()
        && candidate.iter().zip(prefix.iter()).all(|(c, p)| c.eq_ignore_ascii_case(p))
}

/// Iterative ASCII case-insensitive `*` wildcard glob matcher (linear/bounded, no regex).
pub fn glob_match_ci(pattern: &str, text: &str) -> bool {
    let p: Vec<char> = pattern.chars().map(|c| c.to_ascii_lowercase()).collect();
    let t: Vec<char> = text.chars().map(|c| c.to_ascii_lowercase()).collect();
    let (mut pi, mut ti) = (0usize, 0usize);
    let mut star_pi: Option<usize> = None;
    let mut star_ti = 0usize;
    while ti < t.len() {
        if pi < p.len() && p[pi] == t[ti] {
            pi += 1;
            ti += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star_pi = Some(pi);
            star_ti = ti;
            pi += 1;
        } else if let Some(sp) = star_pi {
            pi = sp + 1;
            star_ti += 1;
            ti = star_ti;
        } else {
            return false;
        }
    }
    while pi < p.len() && p[pi] == '*' {
        pi += 1;
    }
    pi == p.len()
}

/// A missing value is `Unset`. A present value must be an https URL with a host and no credentials, otherwise updates are off.
pub fn parse_policy(raw: Option<String>) -> UpdatePolicy {
    let Some(raw) = raw else { return UpdatePolicy::Unset };
    match raw.trim().parse::<Url>() {
        Ok(url)
            if url.scheme() == "https"
                && url.host_str().is_some_and(|h| !h.is_empty())
                && !has_url_credentials_or_fragment(&url) =>
        {
            UpdatePolicy::UpdateUrl(url)
        }
        _ => UpdatePolicy::UpdatesOff,
    }
}

fn parse_command_rules(val: &serde_json::Value) -> Result<Vec<CommandRule>, &'static str> {
    let arr = val.as_array().ok_or("command rule list must be an array")?;
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let (raw_pat, reason) = match item {
            serde_json::Value::String(s) => (s.as_str(), None),
            serde_json::Value::Object(obj) => {
                let pat = obj
                    .get("pattern")
                    .and_then(|v| v.as_str())
                    .ok_or("command rule must have a string pattern")?;
                let reason = match obj.get("reason") {
                    None | Some(serde_json::Value::Null) => None,
                    Some(serde_json::Value::String(r)) => {
                        let trimmed = r.trim();
                        if trimmed.is_empty() { None } else { Some(trimmed.to_string()) }
                    }
                    Some(_) => return Err("command rule reason must be a string"),
                };
                (pat, reason)
            }
            _ => return Err("command rule must be a string or object"),
        };
        let tokens: Vec<String> = raw_pat.split_whitespace().map(String::from).collect();
        if tokens.is_empty() {
            return Err("command rule pattern cannot be empty");
        }
        out.push(CommandRule { pattern: tokens.join(" "), tokens, reason });
    }
    Ok(out)
}

fn parse_string_list(val: &serde_json::Value) -> Result<Vec<String>, &'static str> {
    let arr = val.as_array().ok_or("expected string array")?;
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let s = item.as_str().ok_or("expected string element")?.trim();
        if s.is_empty() {
            return Err("empty entry in string array");
        }
        out.push(s.to_string());
    }
    Ok(out)
}

fn parse_allowed_endpoints(val: &serde_json::Value) -> Result<Vec<String>, &'static str> {
    let list = parse_string_list(val)?;
    if list.is_empty() {
        return Err("allowedAiEndpoints cannot be empty (use allowAi: false to disable AI)");
    }
    for raw in &list {
        let url = raw.parse::<Url>().map_err(|_| "invalid endpoint URL")?;
        if has_url_credentials_or_fragment(&url) {
            return Err("allowedAiEndpoints entries cannot contain credentials or fragments");
        }
        let host = url.host_str().unwrap_or("");
        let ok = match url.scheme() {
            "https" => !host.is_empty(),
            "http" => is_loopback_host(host),
            _ => false,
        };
        if !ok {
            return Err("allowedAiEndpoints entries must be https:// or localhost http://");
        }
    }
    Ok(list)
}

fn parse_libraries(val: &serde_json::Value) -> Result<Vec<PolicyLibrary>, &'static str> {
    let arr = val.as_array().ok_or("runbookLibraries must be an array")?;
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let obj = item.as_object().ok_or("library entry must be an object")?;
        let name = obj.get("name").and_then(|v| v.as_str()).map(str::trim).unwrap_or("");
        let path = obj.get("path").and_then(|v| v.as_str()).map(str::trim).unwrap_or("");
        if name.is_empty() || path.is_empty() {
            return Err("library entry needs non-empty name and path");
        }
        out.push(PolicyLibrary { name: name.to_string(), path: path.to_string() });
    }
    Ok(out)
}

/// Parses a structured JSON policy document. Malformed JSON, non-object roots, unsupported
/// versions, or invalid rule fields fail closed (`AdminPolicy::corrupt`).
pub fn parse_policy_json(bytes: &[u8]) -> AdminPolicy {
    // Windows PowerShell 5.1 and Notepad frequently save UTF-8 JSON with a BOM.
    let bytes = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(bytes);
    let Ok(serde_json::Value::Object(map)) = serde_json::from_slice::<serde_json::Value>(bytes) else {
        return AdminPolicy::corrupt("policy file is not a JSON object");
    };
    if let Some(v) = map.get("version") {
        if v.as_u64() != Some(1) {
            return AdminPolicy::corrupt("unsupported policy version");
        }
    }
    let update = match map.get("updateUrl") {
        None => UpdatePolicy::Unset,
        Some(serde_json::Value::String(v)) => parse_policy(Some(v.clone())),
        Some(_) => UpdatePolicy::UpdatesOff,
    };
    let blocked_commands = match map.get("blockedCommands") {
        None => vec![],
        Some(v) => match parse_command_rules(v) {
            Ok(rules) => rules,
            Err(e) => return AdminPolicy::corrupt(e),
        },
    };
    let require_typed_confirm = match map.get("requireTypedConfirm") {
        None => vec![],
        Some(v) => match parse_command_rules(v) {
            Ok(rules) => rules,
            Err(e) => return AdminPolicy::corrupt(e),
        },
    };
    let production_tenants = match map.get("productionTenants") {
        None => vec![],
        Some(v) => match parse_string_list(v) {
            Ok(list) => list,
            Err(e) => return AdminPolicy::corrupt(e),
        },
    };
    let production_subscriptions = match map.get("productionSubscriptions") {
        None => vec![],
        Some(v) => match parse_string_list(v) {
            Ok(list) => list,
            Err(e) => return AdminPolicy::corrupt(e),
        },
    };
    let production_kube_contexts = match map.get("productionKubeContexts") {
        None => vec![],
        Some(v) => match parse_string_list(v) {
            Ok(list) => list,
            Err(e) => return AdminPolicy::corrupt(e),
        },
    };
    let allow_ai = match map.get("allowAi") {
        None => None,
        Some(serde_json::Value::Bool(b)) => Some(*b),
        Some(_) => return AdminPolicy::corrupt("allowAi must be a boolean"),
    };
    let allowed_ai_endpoints = match map.get("allowedAiEndpoints") {
        None => vec![],
        Some(v) => match parse_allowed_endpoints(v) {
            Ok(list) => list,
            Err(e) => return AdminPolicy::corrupt(e),
        },
    };
    let runbook_libraries = match map.get("runbookLibraries") {
        None => vec![],
        Some(v) => match parse_libraries(v) {
            Ok(list) => list,
            Err(e) => return AdminPolicy::corrupt(e),
        },
    };
    let active = update != UpdatePolicy::Unset
        || !blocked_commands.is_empty()
        || !require_typed_confirm.is_empty()
        || !production_tenants.is_empty()
        || !production_subscriptions.is_empty()
        || !production_kube_contexts.is_empty()
        || allow_ai.is_some()
        || !allowed_ai_endpoints.is_empty()
        || !runbook_libraries.is_empty();
    AdminPolicy {
        active,
        corrupt: None,
        update,
        blocked_commands,
        require_typed_confirm,
        production_tenants,
        production_subscriptions,
        production_kube_contexts,
        allow_ai,
        allowed_ai_endpoints,
        runbook_libraries,
    }
}

/// Reads an `AdminPolicy` from `path`. Missing file is `AdminPolicy::unset()`.
/// Any unreadable or corrupt file fails closed (`AdminPolicy::corrupt`).
pub fn read_admin_policy_file(path: &Path) -> AdminPolicy {
    let bytes = match std::fs::read(path) {
        Ok(b) => b,
        Err(e) if e.kind() == ErrorKind::NotFound => return AdminPolicy::unset(),
        Err(_) => return AdminPolicy::corrupt("policy file could not be read"),
    };
    parse_policy_json(&bytes)
}

/// Reads the update policy portion of `path` (backwards-compatible helper).
pub fn read_policy_file(path: &Path) -> UpdatePolicy {
    read_admin_policy_file(path).update
}

fn default_policy_file_path() -> PathBuf {
    #[cfg(windows)]
    {
        // Never read %ProgramData% from the process environment: an unprivileged user can override it
        // to bypass organization policy. Read the machine-wide HKLM ProfileList setting instead.
        use winreg::{enums::HKEY_LOCAL_MACHINE, RegKey};
        let base = RegKey::predef(HKEY_LOCAL_MACHINE)
            .open_subkey(r"SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList")
            .ok()
            .and_then(|k| k.get_value::<String, _>("ProgramData").ok())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty() && !s.contains('%'))
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(r"C:\ProgramData"));
        base.join("Bridge").join("policy.json")
    }
    #[cfg(not(windows))]
    {
        PathBuf::from("/etc/bridge/policy.json")
    }
}

/// Debug/test-only policy path override (`BRIDGE_POLICY_PATH`). Compiled out of release builds
/// so a non-admin user can never bypass organization policy via environment variables.
#[cfg(any(test, debug_assertions))]
fn dev_policy_override() -> Option<PathBuf> {
    std::env::var_os("BRIDGE_POLICY_PATH").filter(|v| !v.is_empty()).map(PathBuf::from)
}

/// Loads the effective `AdminPolicy` from the machine policy location.
pub fn read_admin_policy() -> AdminPolicy {
    #[cfg(any(test, debug_assertions))]
    if let Some(override_path) = dev_policy_override() {
        return read_admin_policy_file(&override_path);
    }

    #[cfg(windows)]
    {
        use winreg::{enums::HKEY_LOCAL_MACHINE, RegKey};
        read_windows_admin_policy(
            &RegKey::predef(HKEY_LOCAL_MACHINE),
            r"Software\Policies\Bridge",
            &default_policy_file_path(),
        )
    }

    #[cfg(not(windows))]
    {
        read_admin_policy_file(&default_policy_file_path())
    }
}

/// Reads the effective `UpdatePolicy` (used by settings and updater).
pub fn read_policy() -> UpdatePolicy {
    read_admin_policy().update
}

#[cfg(windows)]
pub fn read_policy_at(root: &winreg::RegKey, subkey: &str) -> UpdatePolicy {
    use winreg::enums::KEY_READ;
    let key = match root.open_subkey_with_flags(subkey, KEY_READ) {
        Ok(k) => k,
        Err(e) if e.kind() == ErrorKind::NotFound => return UpdatePolicy::Unset,
        Err(_) => return UpdatePolicy::UpdatesOff,
    };
    match key.get_value::<String, _>("UpdateUrl") {
        Ok(v) => parse_policy(Some(v)),
        Err(e) if e.kind() == ErrorKind::NotFound => UpdatePolicy::Unset,
        Err(_) => UpdatePolicy::UpdatesOff,
    }
}

/// Combines Windows HKLM `UpdateUrl` / `PolicyPath` with the structured `policy.json` file.
#[cfg(windows)]
pub fn read_windows_admin_policy(root: &winreg::RegKey, subkey: &str, default_file: &Path) -> AdminPolicy {
    use winreg::enums::KEY_READ;
    let (reg_update, reg_path) = match root.open_subkey_with_flags(subkey, KEY_READ) {
        Ok(key) => {
            let reg_update = match key.get_value::<String, _>("UpdateUrl") {
                Ok(v) => parse_policy(Some(v)),
                Err(e) if e.kind() == ErrorKind::NotFound => UpdatePolicy::Unset,
                Err(_) => UpdatePolicy::UpdatesOff,
            };
            let reg_path = match key.get_value::<String, _>("PolicyPath") {
                Ok(v) => {
                    let trimmed = v.trim();
                    if trimmed.is_empty() {
                        return AdminPolicy::corrupt("empty PolicyPath in registry");
                    }
                    Some(PathBuf::from(trimmed))
                }
                Err(e) if e.kind() == ErrorKind::NotFound => None,
                Err(_) => return AdminPolicy::corrupt("unreadable PolicyPath in registry"),
            };
            (reg_update, reg_path)
        }
        Err(e) if e.kind() == ErrorKind::NotFound => (UpdatePolicy::Unset, None),
        Err(_) => return AdminPolicy::corrupt("unreadable policy registry key"),
    };

    let mut policy = match reg_path {
        Some(explicit) => {
            // When an admin explicitly configures PolicyPath, a missing file fails closed.
            match std::fs::read(&explicit) {
                Ok(bytes) => parse_policy_json(&bytes),
                Err(_) => AdminPolicy::corrupt("configured PolicyPath could not be read"),
            }
        }
        None => read_admin_policy_file(default_file),
    };

    if policy.corrupt.is_none() && reg_update != UpdatePolicy::Unset {
        policy.update = reg_update;
        policy.active = true;
    }
    policy
}

#[cfg(test)]
mod tests {
    use super::*;

    fn argv(items: &[&str]) -> Vec<String> {
        items.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn empty_or_invalid_policy_turns_updates_off_and_locks() {
        assert_eq!(parse_policy(None), UpdatePolicy::Unset);
        assert_eq!(parse_policy(Some("".into())), UpdatePolicy::UpdatesOff);
        assert_eq!(parse_policy(Some("  ".into())), UpdatePolicy::UpdatesOff);
        assert_eq!(parse_policy(Some("http://corp.example/u.json".into())), UpdatePolicy::UpdatesOff);
        assert_eq!(
            parse_policy(Some(" https://corp.example/u.json ".into())),
            UpdatePolicy::UpdateUrl("https://corp.example/u.json".parse().unwrap())
        );
    }

    #[test]
    fn policy_file_missing_or_without_key_is_unset() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("policy.json");
        assert_eq!(read_policy_file(&path), UpdatePolicy::Unset);
        assert!(!read_admin_policy_file(&path).active);

        std::fs::write(&path, r#"{"other": true}"#).unwrap();
        assert_eq!(read_policy_file(&path), UpdatePolicy::Unset);
        assert!(!read_admin_policy_file(&path).active);
    }

    #[test]
    fn policy_file_valid_https_sets_url() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("policy.json");
        std::fs::write(&path, r#"{"updateUrl": " https://corp.example/u.json "}"#).unwrap();
        assert_eq!(read_policy_file(&path), UpdatePolicy::UpdateUrl("https://corp.example/u.json".parse().unwrap()));
        assert!(read_admin_policy_file(&path).active);
    }

    #[test]
    fn policy_file_empty_null_http_or_corrupt_turns_updates_off() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("policy.json");
        for bad in [
            r#"{"updateUrl": ""}"#,
            r#"{"updateUrl": "   "}"#,
            r#"{"updateUrl": null}"#,
            r#"{"updateUrl": 42}"#,
            r#"{"updateUrl": "http://corp.example/u.json"}"#,
            "[]",
            "{ not json",
        ] {
            std::fs::write(&path, bad).unwrap();
            assert_eq!(read_policy_file(&path), UpdatePolicy::UpdatesOff, "case: {bad}");
        }
        // A directory where policy.json should be is unreadable -> fail closed.
        let as_dir = dir.path().join("dir-policy");
        std::fs::create_dir_all(&as_dir).unwrap();
        let p = read_admin_policy_file(&as_dir);
        assert_eq!(p.update, UpdatePolicy::UpdatesOff);
        assert!(p.corrupt.is_some());
        assert_eq!(p.blocked_reason(Some("az group list"), &argv(&["az", "group", "list"])).as_deref(), Some(CORRUPT_POLICY_MSG));
    }

    #[test]
    fn corrupt_rules_or_unknown_version_fail_closed() {
        for bad in [
            r#"{"version": 2}"#,
            r#"{"version": "1"}"#,
            r#"{"blockedCommands": [""]}"#,
            r#"{"blockedCommands": [{"pattern": "   "}]}"#,
            r#"{"blockedCommands": "az group delete"}"#,
            r#"{"requireTypedConfirm": [123]}"#,
            r#"{"productionTenants": [""]}"#,
            r#"{"allowAi": "no"}"#,
            r#"{"allowedAiEndpoints": ["http://remote.example/v1"]}"#,
            r#"{"runbookLibraries": [{"name": "Ops", "path": ""}]}"#,
        ] {
            let p = parse_policy_json(bad.as_bytes());
            assert!(p.corrupt.is_some(), "expected corrupt for {bad}");
            assert_eq!(p.update, UpdatePolicy::UpdatesOff);
            assert!(p.summary().ai_locked_off);
            assert!(p.blocked_reason(Some("az group list"), &argv(&["az", "group", "list"])).is_some());
        }
    }

    #[test]
    fn command_prefix_matching_blocks_and_escalates() {
        let json = r#"{
            "version": 1,
            "blockedCommands": [
                { "pattern": "az role assignment delete", "reason": "Use PIM for role changes." },
                "kubectl delete namespace"
            ],
            "requireTypedConfirm": [
                { "pattern": "az group delete", "reason": "Always confirm RG deletion." },
                "azd down"
            ],
            "allowAi": false,
            "allowedAiEndpoints": ["https://contoso.openai.azure.com", "http://localhost:11434/v1"],
            "runbookLibraries": [{ "name": "Ops", "path": "/opt/runbooks" }]
        }"#;
        let p = parse_policy_json(json.as_bytes());
        assert!(p.corrupt.is_none());
        assert!(p.active);
        assert_eq!(
            p.blocked_reason(Some("az role assignment delete"), &argv(&["az", "role", "assignment", "delete"])).as_deref(),
            Some("Use PIM for role changes.")
        );
        // Case-insensitive + deeper subcommand prefix match + argv fallback when command_id is None.
        assert_eq!(
            p.blocked_reason(None, &argv(&["KUBECTL", "delete", "namespace", "prod"])).as_deref(),
            Some(DEFAULT_BLOCK_REASON)
        );
        // Unrelated command is not blocked.
        assert_eq!(p.blocked_reason(Some("az role assignment list"), &argv(&["az", "role", "assignment", "list"])), None);
        // Typed confirmation rules.
        assert_eq!(
            p.requires_typed_confirm(Some("az group delete"), &argv(&["az", "group", "delete", "-n", "rg"])),
            Some(Some("Always confirm RG deletion.".into()))
        );
        assert_eq!(p.requires_typed_confirm(None, &argv(&["azd", "down", "--force"])), Some(None));
        assert_eq!(p.requires_typed_confirm(Some("azd up"), &argv(&["azd", "up"])), None);

        let s = p.summary();
        assert_eq!(s.blocked_count, 2);
        assert_eq!(s.confirm_count, 2);
        assert!(s.ai_locked_off);
        assert_eq!(s.allowed_ai_endpoints_count, 2);
        assert_eq!(s.runbook_library_count, 1);
    }

    #[test]
    fn production_rules_match_tenant_subscription_and_kube_glob() {
        let p = parse_policy_json(
            br#"{
                "version": 1,
                "productionTenants": ["11111111-2222-3333-4444-555555555555", "Contoso Corp"],
                "productionSubscriptions": ["sub-prod-01"],
                "productionKubeContexts": ["aks-*-prod", "prod-*"]
            }"#,
        );
        let az_dev = AzState::SignedIn {
            tenant_id: "dev-tenant".into(),
            tenant_name: Some("Dev".into()),
            subscription_id: "sub-dev".into(),
            subscription_name: "Dev Sub".into(),
            user: "a@b".into(),
        };
        let az_prod_tenant = AzState::SignedIn {
            tenant_id: "11111111-2222-3333-4444-555555555555".into(),
            tenant_name: None,
            subscription_id: "sub-dev".into(),
            subscription_name: "Dev".into(),
            user: "a@b".into(),
        };
        let az_prod_sub = AzState::SignedIn {
            tenant_id: "other".into(),
            tenant_name: None,
            subscription_id: "SUB-PROD-01".into(),
            subscription_name: "Other".into(),
            user: "a@b".into(),
        };
        let kube_dev = KubeState::Active { context: "aks-northwind-dev".into(), cluster: None, namespace: None };
        let kube_prod = KubeState::Active { context: "aks-northwind-PROD".into(), cluster: None, namespace: None };

        assert!(!p.is_policy_production(&az_dev, &kube_dev));
        assert!(p.is_policy_production(&az_prod_tenant, &kube_dev));
        assert!(p.is_policy_production(&az_prod_sub, &kube_dev));
        assert!(p.is_policy_production(&az_dev, &kube_prod));
        assert!(p.is_policy_production(&AzState::SignedOut, &kube_prod));
        assert!(!p.is_policy_production(&AzState::SignedOut, &KubeState::NoContext));
    }

    #[test]
    fn glob_matcher_handles_wildcards() {
        assert!(glob_match_ci("aks-*-prod", "aks-northwind-prod"));
        assert!(glob_match_ci("aks-*-prod", "AKS--PROD"));
        assert!(!glob_match_ci("aks-*-prod", "aks-northwind-dev"));
        assert!(glob_match_ci("*prod*", "my-prod-cluster"));
        assert!(glob_match_ci("exact", "EXACT"));
        assert!(!glob_match_ci("exact", "exact2"));
    }

    #[test]
    fn ai_policy_lock_and_endpoint_allowlist() {
        let mut p = AdminPolicy::unset();
        let azure: Url = "https://northwind.openai.azure.com/openai/deployments/gpt4o/chat/completions".parse().unwrap();
        let other: Url = "https://api.openai.com/v1/chat/completions".parse().unwrap();
        let local: Url = "http://localhost:11434/v1/chat/completions".parse().unwrap();

        assert!(!p.ai_locked_off());
        assert!(p.check_ai_endpoint(&azure).is_ok());

        p.allow_ai = Some(false);
        assert!(p.ai_locked_off());
        assert!(matches!(p.check_ai_endpoint(&azure), Err(crate::error::AppError::PolicyBlocked(_))));

        p.allow_ai = Some(true);
        p.allowed_ai_endpoints = vec![
            "https://NORTHWIND.openai.azure.com:443".into(),
            "http://localhost:11434".into(),
        ];
        assert!(p.check_ai_endpoint(&azure).is_ok());
        assert!(p.check_ai_endpoint(&local).is_ok());
        assert!(matches!(p.check_ai_endpoint(&other), Err(crate::error::AppError::PolicyBlocked(_))));
        let wrong_port: Url = "http://localhost:8080/v1/chat/completions".parse().unwrap();
        assert!(matches!(p.check_ai_endpoint(&wrong_port), Err(crate::error::AppError::PolicyBlocked(_))));

        let corrupt = AdminPolicy::corrupt("bad json");
        assert!(corrupt.ai_locked_off());
        assert!(matches!(corrupt.check_ai_endpoint(&azure), Err(crate::error::AppError::PolicyBlocked(_))));

        // UTF-8 BOM parses cleanly; empty allowedAiEndpoints fails closed; interleaved flags & kubectl TYPE/NAME match.
        let with_bom = [
            &[0xEF, 0xBB, 0xBF][..],
            br#"{"version":1,"blockedCommands":["kubectl delete namespace"],"allowedAiEndpoints":["https://gw.corp.com/team-a"]}"#,
        ]
        .concat();
        let bp = parse_policy_json(&with_bom);
        assert!(bp.corrupt.is_none());
        assert!(bp.blocked_reason(None, &["kubectl".into(), "delete".into(), "--force".into(), "namespace".into(), "prod".into()]).is_some());
        assert!(bp.blocked_reason(None, &["kubectl".into(), "delete".into(), "namespace/prod".into()]).is_some());
        assert!(bp.check_ai_endpoint(&"https://gw.corp.com/team-a/v1/chat/completions".parse().unwrap()).is_ok());
        assert!(bp.check_ai_endpoint(&"https://gw.corp.com/team-b/v1/chat/completions".parse().unwrap()).is_err());

        let empty_allowlist = parse_policy_json(br#"{"version":1,"allowedAiEndpoints":[]}"#);
        assert!(empty_allowlist.corrupt.is_some());
    }

    #[cfg(windows)]
    #[test]
    fn reads_the_registry_value_and_policy_path() {
        use winreg::{enums::HKEY_CURRENT_USER, RegKey};
        let dir = tempfile::tempdir().unwrap();
        let default_file = dir.path().join("default-policy.json");
        let custom_file = dir.path().join("custom-policy.json");
        std::fs::write(&custom_file, r#"{"version": 1, "blockedCommands": ["az group delete"]}"#).unwrap();

        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        let sub = format!(r"Software\BridgeTest-{}\Policies\Bridge", std::process::id());
        assert_eq!(read_policy_at(&hkcu, &sub), UpdatePolicy::Unset);
        let (key, _) = hkcu.create_subkey(&sub).unwrap();
        key.set_value("UpdateUrl", &"https://corp.example/u.json").unwrap();
        key.set_value("PolicyPath", &custom_file.to_string_lossy().as_ref()).unwrap();

        assert_eq!(read_policy_at(&hkcu, &sub), UpdatePolicy::UpdateUrl("https://corp.example/u.json".parse().unwrap()));
        let combined = read_windows_admin_policy(&hkcu, &sub, &default_file);
        assert!(combined.corrupt.is_none());
        assert_eq!(combined.update, UpdatePolicy::UpdateUrl("https://corp.example/u.json".parse().unwrap()));
        assert_eq!(combined.blocked_commands.len(), 1);

        // Missing explicit PolicyPath fails closed.
        key.set_value("PolicyPath", &dir.path().join("missing.json").to_string_lossy().as_ref()).unwrap();
        assert!(read_windows_admin_policy(&hkcu, &sub, &default_file).corrupt.is_some());

        let _ = hkcu.delete_subkey_all(format!(r"Software\BridgeTest-{}", std::process::id()));
    }
}
