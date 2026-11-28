//! Optional, policy-controllable, strictly catalog-grounded AI command assist.
//!
//! Security & privacy invariants:
//! - Off by default (`settings.ai.enabled == false`): zero network calls when disabled.
//! - Enforces Admin Policy (`allowAi: false`, corrupt policy, and `allowedAiEndpoints`).
//! - Never stores API keys in `settings.json` or returns them to the frontend.
//! - Sends only the user's prompt and up to 20 locally matched catalog schemas (secret params omitted).
//! - Validates every returned suggestion against `CatalogService`: drops unknown command IDs,
//!   drops unknown flags, strips all secret params, validates/normalizes types, and checks policy.
//! - Never auto-executes any command.

use std::collections::{HashMap, HashSet};
use std::time::Duration;

use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use tauri::Url;

use crate::catalog::adapter::{run_capture, Launcher};
use crate::catalog::schema::{CommandSchema, ParamSchema, ParamType, Risk};
use crate::catalog::service::CatalogService;
use crate::error::{AppError, AppResult};
use crate::policy::AdminPolicy;
use crate::redact::redact_text;
use crate::settings::{validate_ai_endpoint, AiProvider, AiSettings, AzureAuthMode};

pub const DEFAULT_AZURE_API_VERSION: &str = "2024-10-21";
const KEYRING_SERVICE: &str = "Bridge";
const KEYRING_USER: &str = "ai_api_key";
const ENV_API_KEY: &str = "BRIDGE_AI_API_KEY";
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_CANDIDATES: usize = 20;
const MAX_SUGGESTIONS: usize = 3;
const MAX_RAW_SUGGESTIONS: usize = 20;
const MAX_VALUES_PER_SUGGESTION: usize = 32;
const MAX_VALUE_CHARS: usize = 2000;
const MAX_PROMPT_CHARS: usize = 600;
const MAX_RESPONSE_BYTES: usize = 512 * 1024;

#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum AiKeySource {
    Env,
    Keychain,
    None,
}

#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AiKeyStatus {
    pub has_api_key: bool,
    pub source: AiKeySource,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AiSuggestion {
    pub command_id: String,
    pub summary: String,
    pub risk: Risk,
    pub explanation: String,
    pub values: IndexMap<String, serde_json::Value>,
    pub dropped_flags: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub blocked_reason: Option<String>,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AiSuggestResult {
    pub suggestions: Vec<AiSuggestion>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AiTestResult {
    pub ok: bool,
    pub message: String,
}

// ---- API key storage (env var or OS credential store; never settings.json) ----

fn env_api_key() -> Option<String> {
    std::env::var(ENV_API_KEY).ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
}

fn keyring_entry() -> AppResult<keyring::Entry> {
    keyring::Entry::new(KEYRING_SERVICE, KEYRING_USER)
        .map_err(|err| AppError::Invalid(format!("Couldn't access the OS credential store: {err}")))
}

pub fn key_status() -> AiKeyStatus {
    if env_api_key().is_some() {
        return AiKeyStatus { has_api_key: true, source: AiKeySource::Env };
    }
    let in_keyring = keyring_entry()
        .ok()
        .and_then(|e| e.get_password().ok())
        .is_some_and(|s| !s.trim().is_empty());
    if in_keyring {
        AiKeyStatus { has_api_key: true, source: AiKeySource::Keychain }
    } else {
        AiKeyStatus { has_api_key: false, source: AiKeySource::None }
    }
}

pub fn set_api_key(key: &str) -> AppResult<AiKeyStatus> {
    let key = key.trim();
    if key.is_empty() {
        return Err(AppError::Invalid("Enter an API key to save.".into()));
    }
    let entry = keyring_entry()?;
    entry
        .set_password(key)
        .map_err(|err| AppError::Invalid(format!("Couldn't save the API key in the OS credential store: {err}")))?;
    Ok(key_status())
}

pub fn clear_api_key() -> AppResult<AiKeyStatus> {
    let entry = keyring_entry()?;
    match entry.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => {}
        Err(err) => {
            return Err(AppError::Invalid(format!(
                "Couldn't remove the API key from the OS credential store: {err}"
            )));
        }
    }
    Ok(key_status())
}

fn is_safe_url_token(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 128
        && !s.contains("..")
        && s.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

fn resolve_api_key() -> Option<String> {
    if let Some(k) = env_api_key() {
        return Some(k);
    }
    keyring_entry()
        .ok()
        .and_then(|e| e.get_password().ok())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

// ---- Endpoint URL construction ----

/// Builds the exact OpenAI Chat Completions URL for the configured provider, enforcing
/// scheme/loopback rules, safe URL mutation, and Admin Policy endpoint allowlists.
pub fn build_chat_url(settings: &AiSettings, policy: &AdminPolicy) -> AppResult<Url> {
    let raw = settings
        .endpoint
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| AppError::Invalid("Configure an AI endpoint in Settings first.".into()))?;
    let mut base = validate_ai_endpoint(settings.provider, raw)?
        .ok_or_else(|| AppError::Invalid("Configure an AI endpoint in Settings first.".into()))?;
    policy.check_ai_endpoint(&base)?;

    let normalized_path = base.path().trim_end_matches('/').to_ascii_lowercase();
    let already_completions = normalized_path.ends_with("/chat/completions");

    match settings.provider {
        AiProvider::AzureOpenAi => {
            if already_completions {
                return Ok(base);
            }
            if base.query().is_some() {
                return Err(AppError::Invalid(
                    "Remove query parameters from the base Azure OpenAI endpoint (use the API version field instead).".into(),
                ));
            }
            let deployment = settings
                .deployment
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| AppError::Invalid("Enter an Azure OpenAI deployment name in Settings.".into()))?;
            if !is_safe_url_token(deployment) {
                return Err(AppError::Invalid(
                    "Deployment name may only contain letters, digits, hyphens, underscores, and dots.".into(),
                ));
            }
            let api_version = settings
                .api_version
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(DEFAULT_AZURE_API_VERSION);
            if !is_safe_url_token(api_version) {
                return Err(AppError::Invalid(
                    "API version may only contain letters, digits, hyphens, underscores, and dots.".into(),
                ));
            }
            {
                let mut segs = base
                    .path_segments_mut()
                    .map_err(|_| AppError::Invalid("Couldn't build the Azure OpenAI request address.".into()))?;
                segs.pop_if_empty();
                segs.extend(["openai", "deployments", deployment, "chat", "completions"]);
            }
            base.query_pairs_mut().clear().append_pair("api-version", api_version);
            policy.check_ai_endpoint(&base)?;
            Ok(base)
        }
        AiProvider::Local | AiProvider::OpenAiCompatible => {
            if already_completions {
                return Ok(base);
            }
            if base.query().is_some() {
                return Err(AppError::Invalid("Remove query parameters from the base AI endpoint.".into()));
            }
            let ends_v1 = normalized_path.ends_with("/v1");
            {
                let mut segs = base
                    .path_segments_mut()
                    .map_err(|_| AppError::Invalid("Couldn't build the AI request address.".into()))?;
                segs.pop_if_empty();
                if ends_v1 {
                    segs.extend(["chat", "completions"]);
                } else {
                    segs.extend(["v1", "chat", "completions"]);
                }
            }
            policy.check_ai_endpoint(&base)?;
            Ok(base)
        }
    }
}

// ---- Local catalog candidate selection (zero secrets, zero history) ----

const STOP_WORDS: &[&str] = &[
    "a", "an", "and", "are", "as", "at", "be", "by", "can", "do", "for", "from", "how", "i", "in", "is", "it",
    "me", "my", "of", "on", "or", "please", "the", "this", "to", "want", "with", "would",
];

fn tokenize(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    for part in text.split(|c: char| !c.is_ascii_alphanumeric()) {
        let lower = part.to_ascii_lowercase();
        if lower.len() < 2 || STOP_WORDS.contains(&lower.as_str()) {
            continue;
        }
        if !out.contains(&lower) {
            out.push(lower);
        }
    }
    out
}

/// Defense-in-depth secret check: combines schema `secret: true` with `redact::is_secret_flag`
/// across both canonical name and aliases so unflagged password/token flags are never sent or pre-filled.
fn is_secret_param(cmd: &CommandSchema, p: &ParamSchema) -> bool {
    p.secret == Some(true)
        || crate::redact::is_secret_flag(&p.name, &cmd.path)
        || p.aliases.iter().any(|a| crate::redact::is_secret_flag(a, &cmd.path))
}

fn score_command(cmd: &CommandSchema, tokens: &[String]) -> u32 {
    if tokens.is_empty() {
        return 0;
    }
    let id_lower = cmd.id.to_ascii_lowercase();
    let summary_lower = cmd.summary.to_ascii_lowercase();
    let desc_lower = cmd.description.as_deref().unwrap_or("").to_ascii_lowercase();
    let cli = cmd.cli.program();
    let path_lower: Vec<String> = cmd.path.iter().map(|p| p.to_ascii_lowercase()).collect();

    let mut score: u32 = 0;
    for tok in tokens {
        if cli == tok {
            score += 8;
        }
        if path_lower.iter().any(|p| p == tok) {
            score += 12;
        } else if path_lower.iter().any(|p| p.contains(tok.as_str())) {
            score += 6;
        } else if id_lower.contains(tok.as_str()) {
            score += 5;
        }
        if summary_lower.contains(tok.as_str()) {
            score += 4;
        }
        if desc_lower.contains(tok.as_str()) {
            score += 2;
        }
        if cmd.params.iter().any(|p| {
            !is_secret_param(cmd, p)
                && (p.name.to_ascii_lowercase().contains(tok.as_str())
                    || p.help.to_ascii_lowercase().contains(tok.as_str()))
        }) {
            score += 2;
        }
    }
    score
}

/// Selects up to `max` catalog commands most relevant to `prompt`.
pub fn select_candidates(commands: &[CommandSchema], prompt: &str, max: usize) -> Vec<CommandSchema> {
    let tokens = tokenize(prompt);
    let mut scored: Vec<(u32, usize, &CommandSchema)> = commands
        .iter()
        .enumerate()
        .map(|(i, c)| (score_command(c, &tokens), i, c))
        .collect();
    scored.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    let positive: Vec<CommandSchema> = scored.iter().filter(|(s, _, _)| *s > 0).take(max).map(|(_, _, c)| (*c).clone()).collect();
    if !positive.is_empty() {
        return positive;
    }
    scored.into_iter().take(max).map(|(_, _, c)| c.clone()).collect()
}

/// Compact, secret-free catalog JSON sent to the model.
pub fn candidates_payload(candidates: &[CommandSchema]) -> serde_json::Value {
    let list: Vec<serde_json::Value> = candidates
        .iter()
        .map(|c| {
            let params: Vec<serde_json::Value> = c
                .params
                .iter()
                .filter(|p| !is_secret_param(c, p))
                .take(24)
                .map(|p| {
                    let mut obj = serde_json::Map::new();
                    obj.insert("name".into(), p.name.clone().into());
                    obj.insert("type".into(), serde_json::to_value(p.kind).unwrap_or("string".into()));
                    if p.required {
                        obj.insert("required".into(), true.into());
                    }
                    if let Some(choices) = &p.choices {
                        if !choices.is_empty() {
                            obj.insert("choices".into(), choices.clone().into());
                        }
                    }
                    let help: String = p.help.chars().take(120).collect();
                    if !help.is_empty() {
                        obj.insert("help".into(), help.into());
                    }
                    serde_json::Value::Object(obj)
                })
                .collect();
            serde_json::json!({
                "id": c.id,
                "summary": c.summary,
                "risk": c.risk,
                "params": params,
            })
        })
        .collect();
    serde_json::Value::Array(list)
}

fn build_messages(prompt: &str, candidates: &[CommandSchema]) -> serde_json::Value {
    let system = "You are a command assistant for Bridge (a GUI for az, pac, azd, func, and kubectl). \
Given a user request and a JSON array of allowed catalog commands, respond ONLY with valid JSON of the form: \
{\"suggestions\":[{\"commandId\":\"<exact id from catalog>\",\"explanation\":\"<one plain-English sentence>\",\"values\":{\"<exact param name>\":<string or boolean>}}]}. \
Rules: (1) Suggest 1 to 3 commands using ONLY exact commandId values present in the catalog list; if none fit, return {\"suggestions\":[]}. \
(2) Use ONLY exact parameter names listed for that command. Never invent flags. \
(3) Never include passwords, tokens, keys, or secrets in values. \
(4) Only include parameter values that the user explicitly asked for or clearly implied; leave unknowns omitted.";

    let user = serde_json::json!({
        "request": prompt,
        "catalog": candidates_payload(candidates),
    })
    .to_string();

    serde_json::json!([
        { "role": "system", "content": system },
        { "role": "user", "content": user }
    ])
}

// ---- Strict response parsing & catalog grounding ----

#[derive(Deserialize, Default)]
struct ModelReply {
    #[serde(default)]
    suggestions: Vec<RawSuggestion>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RawSuggestion {
    #[serde(default)]
    command_id: String,
    #[serde(default)]
    explanation: String,
    #[serde(default)]
    values: HashMap<String, serde_json::Value>,
}

pub fn parse_model_json(content: &str) -> AppResult<Vec<RawSuggestion>> {
    let trimmed = content.trim();
    if let Ok(reply) = serde_json::from_str::<ModelReply>(trimmed) {
        return Ok(reply.suggestions);
    }
    // Strip optional ```json ... ``` markdown fence.
    let unfenced = trimmed
        .strip_prefix("```json")
        .or_else(|| trimmed.strip_prefix("```"))
        .map(str::trim)
        .and_then(|s| s.strip_suffix("```"))
        .map(str::trim);
    if let Some(inner) = unfenced {
        if let Ok(reply) = serde_json::from_str::<ModelReply>(inner) {
            return Ok(reply.suggestions);
        }
    }
    // Fallback: slice outermost `{ ... }`.
    if let (Some(start), Some(end)) = (trimmed.find('{'), trimmed.rfind('}')) {
        if start < end {
            if let Ok(reply) = serde_json::from_str::<ModelReply>(&trimmed[start..=end]) {
                return Ok(reply.suggestions);
            }
        }
    }
    Err(AppError::Process("The AI response wasn't valid JSON. Try rephrasing or switching models.".into()))
}

fn find_param<'a>(cmd: &'a CommandSchema, key: &str) -> Option<&'a ParamSchema> {
    let k = key.trim();
    if k.is_empty() {
        return None;
    }
    if let Some(p) = cmd.params.iter().find(|p| p.name == k || p.aliases.iter().any(|a| a == k)) {
        return Some(p);
    }
    if !k.starts_with('-') {
        let dashed = format!("--{k}");
        if let Some(p) = cmd.params.iter().find(|p| p.name == dashed || p.aliases.contains(&dashed)) {
            return Some(p);
        }
    }
    None
}

fn clean_scalar(s: &str, allow_newlines: bool) -> Option<String> {
    let t = s.trim();
    if t.is_empty() || t.chars().count() > MAX_VALUE_CHARS {
        return None;
    }
    let bad = t.chars().any(|c| {
        c == '\0' || (c.is_control() && !(allow_newlines && matches!(c, '\n' | '\r' | '\t')))
    });
    (!bad).then(|| t.to_string())
}

fn validate_value(param: &ParamSchema, raw: &serde_json::Value) -> Option<serde_json::Value> {
    match param.kind {
        ParamType::Bool => raw.as_bool().map(serde_json::Value::Bool),
        ParamType::Int => {
            if let Some(n) = raw.as_i64() {
                Some(serde_json::Value::String(n.to_string()))
            } else if let Some(s) = raw.as_str() {
                s.trim().parse::<i64>().ok().map(|n| serde_json::Value::String(n.to_string()))
            } else {
                None
            }
        }
        ParamType::Enum => {
            let text = match raw {
                serde_json::Value::String(s) => clean_scalar(s, false)?,
                serde_json::Value::Number(n) => n.to_string(),
                _ => return None,
            };
            if let Some(choices) = &param.choices {
                if !choices.is_empty() {
                    return choices
                        .iter()
                        .find(|c| c.eq_ignore_ascii_case(&text))
                        .cloned()
                        .map(serde_json::Value::String);
                }
            }
            Some(serde_json::Value::String(text))
        }
        ParamType::List => {
            // `argv.ts` splits list values on whitespace into separate argv tokens; reject any
            // token starting with `-` so a prompt-injected model cannot smuggle unvalidated flags.
            let tokens: Vec<String> = match raw {
                serde_json::Value::String(s) => clean_scalar(s, false)?
                    .split_whitespace()
                    .map(String::from)
                    .collect(),
                serde_json::Value::Array(arr) => arr
                    .iter()
                    .filter_map(|v| v.as_str().and_then(|s| clean_scalar(s, false)))
                    .flat_map(|s| s.split_whitespace().map(String::from).collect::<Vec<_>>())
                    .collect(),
                _ => return None,
            };
            if tokens.is_empty() || tokens.iter().any(|t| t.starts_with('-')) {
                return None;
            }
            let joined = tokens.join(" ");
            (joined.chars().count() <= MAX_VALUE_CHARS).then_some(serde_json::Value::String(joined))
        }
        ParamType::Json => raw
            .as_str()
            .and_then(|s| clean_scalar(s, true))
            .map(serde_json::Value::String),
        ParamType::String | ParamType::File => raw
            .as_str()
            .and_then(|s| clean_scalar(s, false))
            .map(serde_json::Value::String),
    }
}

/// Strictly validates model suggestions against `catalog` and `policy`.
/// Unknown command IDs, unknown flags, invalid values, and ALL secret params are dropped.
pub fn validate_suggestions(
    raw: Vec<RawSuggestion>,
    catalog: &CatalogService,
    policy: &AdminPolicy,
) -> Vec<AiSuggestion> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for item in raw.into_iter().take(MAX_RAW_SUGGESTIONS) {
        let id = item.command_id.trim();
        if id.is_empty() || !seen.insert(id.to_ascii_lowercase()) {
            continue;
        }
        let Some(cmd) = catalog.command(id) else {
            continue;
        };
        let mut values = IndexMap::new();
        let mut dropped_flags: usize = 0;
        let mut pairs: Vec<(String, serde_json::Value)> = item.values.into_iter().collect();
        pairs.sort_by(|a, b| a.0.cmp(&b.0));

        for (k, v) in pairs.into_iter().take(MAX_VALUES_PER_SUGGESTION) {
            let Some(param) = find_param(&cmd, &k) else {
                dropped_flags += 1;
                continue;
            };
            // Secret parameters are ALWAYS stripped — AI can never pre-fill a password, token, or key.
            if is_secret_param(&cmd, param) {
                continue;
            }
            if let Some(valid) = validate_value(param, &v) {
                values.insert(param.name.clone(), valid);
            }
        }

        let mut argv = vec![cmd.cli.program().to_string()];
        argv.extend(cmd.path.clone());
        let blocked_reason = policy.blocked_reason(Some(&cmd.id), &argv);
        let explanation = {
            let trimmed = item.explanation.trim();
            if trimmed.is_empty() {
                cmd.summary.clone()
            } else {
                trimmed.chars().take(240).collect()
            }
        };

        out.push(AiSuggestion {
            command_id: cmd.id,
            summary: cmd.summary,
            risk: cmd.risk,
            explanation,
            values,
            dropped_flags,
            blocked_reason,
        });
        if out.len() >= MAX_SUGGESTIONS {
            break;
        }
    }
    out
}

// ---- Auth & HTTP ----

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AzTokenResponse {
    access_token: String,
}

fn fetch_entra_token(launcher: Option<&Launcher>) -> AppResult<String> {
    let launcher = launcher.ok_or_else(|| {
        AppError::Invalid("Azure CLI (az) is needed for Entra ID auth. Sign in with az or switch to API key auth.".into())
    })?;
    let mut args = launcher.prefix_args.clone();
    args.extend([
        "account".to_string(),
        "get-access-token".to_string(),
        "--resource".to_string(),
        "https://cognitiveservices.azure.com".to_string(),
        "-o".to_string(),
        "json".to_string(),
        "--only-show-errors".to_string(),
    ]);
    let (code, stdout, stderr) = run_capture(&launcher.program, &args, &launcher.env)?;
    if code != 0 {
        let msg = redact_text(stderr.trim());
        return Err(AppError::Process(if msg.is_empty() {
            "Couldn't get an Entra ID token from Azure CLI. Sign in with `az login` first.".into()
        } else {
            format!("Couldn't get an Entra ID token from Azure CLI: {msg}")
        }));
    }
    let parsed: AzTokenResponse = serde_json::from_str(&stdout)
        .map_err(|_| AppError::Process("Azure CLI returned an unexpected token format.".into()))?;
    let token = parsed.access_token.trim().to_string();
    if token.is_empty() {
        return Err(AppError::Process("Azure CLI returned an empty access token.".into()));
    }
    Ok(token)
}

enum AuthHeader {
    None,
    Bearer(String),
    AzureApiKey(String),
}

async fn resolve_auth(settings: &AiSettings, az_launcher: Option<Launcher>) -> AppResult<AuthHeader> {
    match settings.provider {
        AiProvider::Local => Ok(AuthHeader::None),
        AiProvider::OpenAiCompatible => {
            let key = tokio::task::spawn_blocking(resolve_api_key)
                .await
                .map_err(|err| AppError::Process(err.to_string()))?
                .ok_or_else(|| {
                    AppError::Invalid(format!(
                        "Save an API key in Settings or set {ENV_API_KEY} before using this provider."
                    ))
                })?;
            Ok(AuthHeader::Bearer(key))
        }
        AiProvider::AzureOpenAi => match settings.azure_auth {
            AzureAuthMode::EntraId => {
                let token = tokio::task::spawn_blocking(move || fetch_entra_token(az_launcher.as_ref()))
                    .await
                    .map_err(|err| AppError::Process(err.to_string()))??;
                Ok(AuthHeader::Bearer(token))
            }
            AzureAuthMode::ApiKey => {
                let key = tokio::task::spawn_blocking(resolve_api_key)
                    .await
                    .map_err(|err| AppError::Process(err.to_string()))?
                    .ok_or_else(|| {
                        AppError::Invalid(format!(
                            "Save an API key in Settings or set {ENV_API_KEY}, or switch Azure auth to Entra ID."
                        ))
                    })?;
                Ok(AuthHeader::AzureApiKey(key))
            }
        },
    }
}

#[derive(Deserialize)]
struct ChatCompletionResponse {
    #[serde(default)]
    choices: Vec<ChatChoice>,
}

#[derive(Deserialize)]
struct ChatChoice {
    #[serde(default)]
    message: ChatMessage,
}

#[derive(Deserialize, Default)]
struct ChatMessage {
    #[serde(default)]
    content: Option<String>,
}

fn http_client(is_local: bool) -> AppResult<&'static reqwest::Client> {
    use std::sync::OnceLock;
    if is_local {
        static LOCAL: OnceLock<Result<reqwest::Client, String>> = OnceLock::new();
        LOCAL
            .get_or_init(|| {
                reqwest::Client::builder()
                    .timeout(REQUEST_TIMEOUT)
                    .redirect(reqwest::redirect::Policy::none())
                    .no_proxy()
                    .build()
                    .map_err(|e| e.to_string())
            })
            .as_ref()
            .map_err(|err| AppError::Process(format!("Couldn't initialize HTTP client: {err}")))
    } else {
        static CLOUD: OnceLock<Result<reqwest::Client, String>> = OnceLock::new();
        CLOUD
            .get_or_init(|| {
                reqwest::Client::builder()
                    .timeout(REQUEST_TIMEOUT)
                    .redirect(reqwest::redirect::Policy::none())
                    .https_only(true)
                    .build()
                    .map_err(|e| e.to_string())
            })
            .as_ref()
            .map_err(|err| AppError::Process(format!("Couldn't initialize HTTP client: {err}")))
    }
}

fn scrub_secret(text: &str, secret: Option<&str>) -> String {
    let mut s = redact_text(text);
    if let Some(tok) = secret.filter(|t| !t.is_empty()) {
        s = s.replace(tok, crate::redact::REDACTED);
    }
    s
}

async fn read_bounded_text(mut resp: reqwest::Response) -> AppResult<String> {
    if let Some(len) = resp.content_length() {
        if len > MAX_RESPONSE_BYTES as u64 {
            return Err(AppError::Process("AI endpoint response was too large.".into()));
        }
    }
    let mut buf = Vec::new();
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|err| AppError::Process(format!("Couldn't read AI endpoint response: {}", redact_text(&err.to_string()))))?
    {
        if buf.len().saturating_add(chunk.len()) > MAX_RESPONSE_BYTES {
            return Err(AppError::Process("AI endpoint response was too large.".into()));
        }
        buf.extend_from_slice(&chunk);
    }
    Ok(String::from_utf8_lossy(&buf).into_owned())
}

async fn post_chat(
    url: Url,
    auth: AuthHeader,
    body: serde_json::Value,
    is_local: bool,
) -> AppResult<String> {
    let client = http_client(is_local)?;
    let secret_val = match &auth {
        AuthHeader::None => None,
        AuthHeader::Bearer(t) | AuthHeader::AzureApiKey(t) => Some(t.clone()),
    };
    let mut req = client.post(url).json(&body);
    req = match auth {
        AuthHeader::None => req,
        AuthHeader::Bearer(tok) => req.bearer_auth(tok),
        AuthHeader::AzureApiKey(key) => req.header("api-key", key),
    };
    let resp = req.send().await.map_err(|err| {
        if err.is_timeout() {
            AppError::Process("AI request timed out after 30 seconds.".into())
        } else {
            AppError::Process(format!(
                "Couldn't reach the AI endpoint: {}",
                scrub_secret(&err.to_string(), secret_val.as_deref())
            ))
        }
    })?;
    let status = resp.status();
    if status.is_redirection() {
        return Err(AppError::Process(
            "AI endpoint redirected the request. Redirects are disabled for security — configure the final endpoint URL directly.".into(),
        ));
    }
    let text = read_bounded_text(resp).await?;
    if !status.is_success() {
        let snippet: String = scrub_secret(text.trim(), secret_val.as_deref()).chars().take(200).collect();
        return Err(AppError::Process(if snippet.is_empty() {
            format!("AI endpoint returned HTTP {}.", status.as_u16())
        } else {
            format!("AI endpoint returned HTTP {}: {snippet}", status.as_u16())
        }));
    }
    let parsed: ChatCompletionResponse = serde_json::from_str(&text)
        .map_err(|_| AppError::Process("AI endpoint returned an unexpected response format.".into()))?;
    let content = parsed
        .choices
        .into_iter()
        .find_map(|c| c.message.content)
        .unwrap_or_default();
    if content.trim().is_empty() {
        return Err(AppError::Process("AI endpoint returned an empty response.".into()));
    }
    Ok(content)
}

fn request_body(settings: &AiSettings, messages: serde_json::Value, max_tokens: u32, json_mode: bool) -> AppResult<serde_json::Value> {
    let mut body = serde_json::Map::new();
    match settings.provider {
        AiProvider::AzureOpenAi => {
            // Azure deployment endpoints take the deployment from the URL; Foundry endpoints may also want `model`.
            if let Some(model) = settings.model.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                body.insert("model".into(), model.into());
            }
        }
        AiProvider::Local | AiProvider::OpenAiCompatible => {
            let model = settings
                .model
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| AppError::Invalid("Enter a model name in Settings first.".into()))?;
            body.insert("model".into(), model.into());
        }
    }
    body.insert("messages".into(), messages);
    body.insert("temperature".into(), serde_json::json!(0));
    body.insert("max_tokens".into(), max_tokens.into());
    if json_mode {
        body.insert("response_format".into(), serde_json::json!({ "type": "json_object" }));
    }
    Ok(serde_json::Value::Object(body))
}

// ---- Public async entry points ----

pub async fn suggest(
    settings: &AiSettings,
    policy: &AdminPolicy,
    catalog: &CatalogService,
    az_launcher: Option<Launcher>,
    prompt: &str,
) -> AppResult<AiSuggestResult> {
    if policy.ai_locked_off() {
        return Err(AppError::PolicyBlocked(if policy.corrupt.is_some() {
            crate::policy::CORRUPT_POLICY_MSG.into()
        } else {
            "AI assist is disabled by your organization's policy.".into()
        }));
    }
    if !settings.enabled {
        return Err(AppError::Invalid("AI assist is turned off. Enable it in Settings first.".into()));
    }
    let prompt = prompt.trim();
    if prompt.is_empty() {
        return Err(AppError::Invalid("Describe what you want to do first.".into()));
    }
    let prompt: String = prompt.chars().take(MAX_PROMPT_CHARS).collect();
    let url = build_chat_url(settings, policy)?;

    let all = catalog.all_commands();
    if all.is_empty() {
        return Ok(AiSuggestResult {
            suggestions: vec![],
            note: Some("No CLI commands are loaded in the catalog yet.".into()),
        });
    }
    let is_local = settings.provider == AiProvider::Local;
    let outbound_prompt = if is_local { prompt.clone() } else { redact_text(&prompt) };
    let candidates = select_candidates(&all, &prompt, MAX_CANDIDATES);
    let messages = build_messages(&outbound_prompt, &candidates);
    let json_mode = !is_local;
    let body = request_body(settings, messages, 600, json_mode)?;
    let auth = resolve_auth(settings, az_launcher).await?;

    let content = post_chat(url, auth, body, is_local).await?;
    let raw = parse_model_json(&content)?;
    let total_raw = raw.len();
    let suggestions = validate_suggestions(raw, catalog, policy);
    let note = if suggestions.is_empty() {
        Some(if total_raw > 0 {
            "The model suggested commands that aren't in your installed CLI catalog.".into()
        } else {
            "No matching catalog commands were suggested. Try rephrasing.".into()
        })
    } else {
        None
    };
    Ok(AiSuggestResult { suggestions, note })
}

pub async fn test_connection(
    settings: &AiSettings,
    policy: &AdminPolicy,
    az_launcher: Option<Launcher>,
) -> AppResult<AiTestResult> {
    if policy.ai_locked_off() {
        return Err(AppError::PolicyBlocked(if policy.corrupt.is_some() {
            crate::policy::CORRUPT_POLICY_MSG.into()
        } else {
            "AI assist is disabled by your organization's policy.".into()
        }));
    }
    let url = build_chat_url(settings, policy)?;
    let messages = serde_json::json!([
        { "role": "user", "content": "Reply with the single word OK." }
    ]);
    let body = request_body(settings, messages, 16, false)?;
    let auth = resolve_auth(settings, az_launcher).await?;
    let is_local = settings.provider == AiProvider::Local;
    post_chat(url, auth, body, is_local).await?;
    Ok(AiTestResult {
        ok: true,
        message: "Connection succeeded.".into(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    use crate::catalog::adapter::{CliAdapter, DumpResult};
    use crate::catalog::schema::{Cli, GeneratedFrom, Source};

    fn param(name: &str, aliases: &[&str], kind: ParamType, choices: Option<&[&str]>, secret: bool) -> ParamSchema {
        ParamSchema {
            name: name.into(),
            aliases: aliases.iter().map(|s| (*s).to_string()).collect(),
            kind,
            required: false,
            default: None,
            choices: choices.map(|c| c.iter().map(|s| (*s).to_string()).collect()),
            help: format!("Help for {name}"),
            secret: secret.then_some(true),
            resolver: None,
            group: None,
        }
    }

    fn cmd(id: &str, cli: Cli, summary: &str, risk: Risk, params: Vec<ParamSchema>) -> CommandSchema {
        CommandSchema {
            id: id.into(),
            cli,
            path: id.split(' ').skip(1).map(String::from).collect(),
            summary: summary.into(),
            description: None,
            examples: vec![],
            risk,
            status: None,
            supports_json_output: true,
            result_fields: vec![],
            params,
            source: Source { generated_from: GeneratedFrom::Knack, cli_version: "1.0.0".into(), overlay: None },
        }
    }

    struct StaticAdapter {
        cli: Cli,
        commands: Vec<CommandSchema>,
    }

    impl CliAdapter for StaticAdapter {
        fn cli(&self) -> Cli {
            self.cli
        }
        fn locate(&self) -> Option<Launcher> {
            Some(Launcher { program: "az".into(), prefix_args: vec![], env: vec![] })
        }
        fn version(&self, _: &Launcher) -> AppResult<String> {
            Ok("1.0.0".into())
        }
        fn dump(&self, _: &Launcher, _: &str) -> AppResult<DumpResult> {
            Ok(DumpResult { commands: self.commands.clone(), skipped: vec![] })
        }
    }

    fn test_catalog(dir: &std::path::Path) -> CatalogService {
        let commands = vec![
            cmd(
                "az group list",
                Cli::Az,
                "List resource groups.",
                Risk::Low,
                vec![param("--tag", &[], ParamType::String, None, false)],
            ),
            cmd(
                "az group delete",
                Cli::Az,
                "Delete a resource group.",
                Risk::High,
                vec![
                    param("--name", &["-n", "--resource-group"], ParamType::String, None, false),
                    param("--yes", &["-y"], ParamType::Bool, None, false),
                ],
            ),
            cmd(
                "az keyvault secret set",
                Cli::Az,
                "Create a secret in a Key Vault.",
                Risk::Medium,
                vec![
                    param("--vault-name", &[], ParamType::String, None, false),
                    param("--name", &["-n"], ParamType::String, None, false),
                    param("--value", &[], ParamType::String, None, true),
                    param("--encoding", &[], ParamType::Enum, Some(&["utf-8", "base64"]), false),
                    param("--max-results", &[], ParamType::Int, None, false),
                ],
            ),
        ];
        let svc = CatalogService::new(
            vec![Arc::new(StaticAdapter { cli: Cli::Az, commands })],
            dir.to_path_buf(),
            None,
            None,
        );
        svc.refresh(&|_| {});
        svc
    }

    #[test]
    fn candidates_rank_relevant_and_omit_secret_params() {
        let dir = tempfile::tempdir().unwrap();
        let cat = test_catalog(dir.path());
        let all = cat.all_commands();
        let picked = select_candidates(&all, "set a keyvault secret", 2);
        assert_eq!(picked[0].id, "az keyvault secret set");
        let payload = candidates_payload(&picked);
        let text = payload.to_string();
        assert!(text.contains("--vault-name"));
        assert!(!text.contains("--value"), "secret param must be omitted from prompt payload: {text}");
    }

    #[test]
    fn strict_grounding_drops_hallucinations_unknown_flags_invalid_types_and_secrets() {
        let dir = tempfile::tempdir().unwrap();
        let cat = test_catalog(dir.path());
        let policy = crate::policy::parse_policy_json(
            br#"{"version":1,"blockedCommands":[{"pattern":"az group delete","reason":"Use Terraform"}]}"#,
        );

        let raw = parse_model_json(
            r#"```json
            {
              "suggestions": [
                {
                  "commandId": "az fake hallucinated",
                  "explanation": "Does not exist",
                  "values": {"--foo": "bar"}
                },
                {
                  "commandId": "az keyvault secret set",
                  "explanation": "Create a Key Vault secret.",
                  "values": {
                    "--vault-name": "kv-prod",
                    "-n": "db-pass",
                    "--value": "SUPER_SECRET_SHOULD_BE_STRIPPED",
                    "--encoding": "UTF-8",
                    "--max-results": 25,
                    "--invented-flag": "oops"
                  }
                },
                {
                  "commandId": "az group delete",
                  "explanation": "Delete a resource group.",
                  "values": {
                    "-n": "rg-old",
                    "--yes": true
                  }
                }
              ]
            }
            ```"#,
        )
        .unwrap();

        let validated = validate_suggestions(raw, &cat, &policy);
        assert_eq!(validated.len(), 2);

        let kv = &validated[0];
        assert_eq!(kv.command_id, "az keyvault secret set");
        assert_eq!(kv.dropped_flags, 1);
        assert_eq!(kv.values.get("--vault-name"), Some(&serde_json::json!("kv-prod")));
        assert_eq!(kv.values.get("--name"), Some(&serde_json::json!("db-pass")), "alias normalized to canonical name");
        assert_eq!(kv.values.get("--encoding"), Some(&serde_json::json!("utf-8")), "enum normalized to choice casing");
        assert_eq!(kv.values.get("--max-results"), Some(&serde_json::json!("25")));
        assert!(!kv.values.contains_key("--value"), "secret param must NEVER be pre-filled");
        assert!(!kv.values.contains_key("--invented-flag"));
        assert!(kv.blocked_reason.is_none());

        let del = &validated[1];
        assert_eq!(del.command_id, "az group delete");
        assert_eq!(del.risk, Risk::High);
        assert_eq!(del.values.get("--name"), Some(&serde_json::json!("rg-old")));
        assert_eq!(del.values.get("--yes"), Some(&serde_json::json!(true)));
        assert_eq!(del.blocked_reason.as_deref(), Some("Use Terraform"));
    }

    #[test]
    fn url_builder_handles_all_three_providers_and_enforces_loopback_and_policy() {
        let policy = AdminPolicy::unset();

        let azure = AiSettings {
            enabled: true,
            provider: AiProvider::AzureOpenAi,
            endpoint: Some("https://contoso.openai.azure.com/".into()),
            deployment: Some("gpt-4o".into()),
            api_version: None,
            ..Default::default()
        };
        assert_eq!(
            build_chat_url(&azure, &policy).unwrap().as_str(),
            "https://contoso.openai.azure.com/openai/deployments/gpt-4o/chat/completions?api-version=2024-10-21"
        );

        let foundry = AiSettings {
            enabled: true,
            provider: AiProvider::AzureOpenAi,
            endpoint: Some("https://contoso.services.ai.azure.com/models/chat/completions".into()),
            ..Default::default()
        };
        assert_eq!(
            build_chat_url(&foundry, &policy).unwrap().as_str(),
            "https://contoso.services.ai.azure.com/models/chat/completions"
        );

        let ollama_base = AiSettings {
            enabled: true,
            provider: AiProvider::Local,
            endpoint: Some("http://localhost:11434".into()),
            model: Some("llama3.1".into()),
            ..Default::default()
        };
        assert_eq!(
            build_chat_url(&ollama_base, &policy).unwrap().as_str(),
            "http://localhost:11434/v1/chat/completions"
        );

        let non_loopback = AiSettings {
            enabled: true,
            provider: AiProvider::Local,
            endpoint: Some("http://192.168.1.50:11434".into()),
            model: Some("llama3.1".into()),
            ..Default::default()
        };
        assert!(build_chat_url(&non_loopback, &policy).is_err());

        let oai = AiSettings {
            enabled: true,
            provider: AiProvider::OpenAiCompatible,
            endpoint: Some("https://api.example.com/v1".into()),
            model: Some("gpt-4o-mini".into()),
            ..Default::default()
        };
        assert_eq!(
            build_chat_url(&oai, &policy).unwrap().as_str(),
            "https://api.example.com/v1/chat/completions"
        );

        let mut restricted = AdminPolicy::unset();
        restricted.allowed_ai_endpoints = vec!["https://contoso.openai.azure.com".into()];
        assert!(build_chat_url(&azure, &restricted).is_ok());
        assert!(matches!(build_chat_url(&oai, &restricted), Err(AppError::PolicyBlocked(_))));
    }

    async fn spawn_mock_server(reply_json: String) -> (String, tokio::sync::oneshot::Receiver<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let (tx, rx) = tokio::sync::oneshot::channel();
        tokio::spawn(async move {
            if let Ok((mut sock, _)) = listener.accept().await {
                let mut buf = vec![0u8; 32768];
                let n = sock.read(&mut buf).await.unwrap_or(0);
                let _ = tx.send(String::from_utf8_lossy(&buf[..n]).to_string());
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    reply_json.len(),
                    reply_json
                );
                let _ = sock.write_all(resp.as_bytes()).await;
            }
        });
        (format!("http://127.0.0.1:{}", addr.port()), rx)
    }

    #[tokio::test]
    async fn local_provider_round_trip_with_mock_http_server() {
        let dir = tempfile::tempdir().unwrap();
        let cat = test_catalog(dir.path());
        let model_content = serde_json::json!({
            "suggestions": [
                {
                    "commandId": "az group list",
                    "explanation": "Lists every resource group in the subscription.",
                    "values": { "--tag": "env=dev", "--bogus": "x" }
                },
                {
                    "commandId": "az nonexistent",
                    "explanation": "Should be dropped",
                    "values": {}
                }
            ]
        })
        .to_string();
        let completion = serde_json::json!({
            "choices": [{ "message": { "content": model_content } }]
        })
        .to_string();

        let (endpoint, captured_req) = spawn_mock_server(completion).await;
        let settings = AiSettings {
            enabled: true,
            provider: AiProvider::Local,
            endpoint: Some(endpoint),
            model: Some("qwen2.5-coder".into()),
            ..Default::default()
        };

        let result = suggest(&settings, &AdminPolicy::unset(), &cat, None, "list resource groups").await.unwrap();
        assert_eq!(result.suggestions.len(), 1);
        assert_eq!(result.suggestions[0].command_id, "az group list");
        assert_eq!(result.suggestions[0].dropped_flags, 1);
        assert_eq!(result.suggestions[0].values.get("--tag"), Some(&serde_json::json!("env=dev")));

        let raw_http = captured_req.await.unwrap();
        assert!(raw_http.starts_with("POST /v1/chat/completions HTTP/1.1"), "{raw_http}");
        assert!(!raw_http.to_ascii_lowercase().contains("authorization:"), "local provider sends no auth header");
        assert!(raw_http.contains("qwen2.5-coder"));
        assert!(!raw_http.contains("--value"), "secret param must not appear in HTTP payload");
    }

    #[tokio::test]
    async fn post_chat_sends_azure_and_bearer_auth_headers() {
        let ok_body = serde_json::json!({"choices":[{"message":{"content":"OK"}}]}).to_string();

        let (base1, req1) = spawn_mock_server(ok_body.clone()).await;
        let url1: Url = format!("{base1}/openai/deployments/gpt4o/chat/completions?api-version=2024-10-21").parse().unwrap();
        let out1 = post_chat(url1, AuthHeader::AzureApiKey("az-key-123".into()), serde_json::json!({}), true).await.unwrap();
        assert_eq!(out1, "OK");
        let raw1 = req1.await.unwrap();
        assert!(raw1.to_ascii_lowercase().contains("api-key: az-key-123"), "{raw1}");

        let (base2, req2) = spawn_mock_server(ok_body).await;
        let url2: Url = format!("{base2}/v1/chat/completions").parse().unwrap();
        let out2 = post_chat(url2, AuthHeader::Bearer("bearer-tok-999".into()), serde_json::json!({}), true).await.unwrap();
        assert_eq!(out2, "OK");
        let raw2 = req2.await.unwrap();
        assert!(raw2.to_ascii_lowercase().contains("authorization: bearer bearer-tok-999"), "{raw2}");
    }

    #[tokio::test]
    async fn post_chat_rejects_redirects_and_oversized_bodies() {
        // 302 redirect must be refused without following or leaking headers.
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            if let Ok((mut sock, _)) = listener.accept().await {
                let mut buf = vec![0u8; 4096];
                let _ = sock.read(&mut buf).await;
                let resp = "HTTP/1.1 302 Found\r\nLocation: http://169.254.169.254/latest/meta-data\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
                let _ = sock.write_all(resp.as_bytes()).await;
            }
        });
        let url: Url = format!("http://127.0.0.1:{}/v1/chat/completions", addr.port()).parse().unwrap();
        let err = post_chat(url, AuthHeader::AzureApiKey("az-secret-999".into()), serde_json::json!({}), true)
            .await
            .unwrap_err()
            .to_string();
        assert!(err.contains("Redirects are disabled"), "{err}");

        // Oversized response body (> MAX_RESPONSE_BYTES) must be rejected.
        let listener2 = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr2 = listener2.local_addr().unwrap();
        tokio::spawn(async move {
            if let Ok((mut sock, _)) = listener2.accept().await {
                let mut buf = vec![0u8; 4096];
                let _ = sock.read(&mut buf).await;
                let big_len = MAX_RESPONSE_BYTES + 1024;
                let resp = format!("HTTP/1.1 200 OK\r\nContent-Length: {big_len}\r\nConnection: close\r\n\r\n");
                let _ = sock.write_all(resp.as_bytes()).await;
            }
        });
        let url2: Url = format!("http://127.0.0.1:{}/v1/chat/completions", addr2.port()).parse().unwrap();
        let err2 = post_chat(url2, AuthHeader::None, serde_json::json!({}), true)
            .await
            .unwrap_err()
            .to_string();
        assert!(err2.contains("too large"), "{err2}");
    }

    #[test]
    fn list_flag_smuggling_and_url_userinfo_are_rejected() {
        let dir = tempfile::tempdir().unwrap();
        let list_cmd = cmd(
            "az group list",
            Cli::Az,
            "List groups",
            Risk::Low,
            vec![
                param("--tags", &[], ParamType::List, None, false),
                // Unflagged `--password` without `secret: true` must still be stripped via is_secret_flag.
                param("--password", &[], ParamType::String, None, false),
            ],
        );
        let svc = CatalogService::new(
            vec![Arc::new(StaticAdapter { cli: Cli::Az, commands: vec![list_cmd] })],
            dir.path().to_path_buf(),
            None,
            None,
        );
        svc.refresh(&|_| {});

        let raw = parse_model_json(
            r#"{"suggestions":[{"commandId":"az group list","explanation":"x","values":{"--tags":"env=dev --yes","--password":"leaked"}}]}"#,
        )
        .unwrap();
        let out = validate_suggestions(raw, &svc, &AdminPolicy::unset());
        assert_eq!(out.len(), 1);
        assert!(!out[0].values.contains_key("--tags"), "flag smuggling via list must be rejected");
        assert!(!out[0].values.contains_key("--password"), "heuristic secret flag must be stripped even without secret:true");

        let bad_creds = AiSettings {
            enabled: true,
            provider: AiProvider::OpenAiCompatible,
            endpoint: Some("https://user:pass@api.example.com/v1".into()),
            model: Some("gpt-4o".into()),
            ..Default::default()
        };
        assert!(build_chat_url(&bad_creds, &AdminPolicy::unset()).is_err());

        let bad_deploy = AiSettings {
            enabled: true,
            provider: AiProvider::AzureOpenAi,
            endpoint: Some("https://contoso.openai.azure.com".into()),
            deployment: Some(r"gpt4\..\..\evil".into()),
            ..Default::default()
        };
        assert!(build_chat_url(&bad_deploy, &AdminPolicy::unset()).is_err());
    }

    #[tokio::test]
    async fn suggest_refuses_when_disabled_or_policy_locked_without_network() {
        let dir = tempfile::tempdir().unwrap();
        let cat = test_catalog(dir.path());
        let off = AiSettings::default();
        assert!(suggest(&off, &AdminPolicy::unset(), &cat, None, "list groups").await.is_err());

        let on = AiSettings {
            enabled: true,
            provider: AiProvider::Local,
            endpoint: Some("http://localhost:11434".into()),
            model: Some("llama3.1".into()),
            ..Default::default()
        };
        let mut locked = AdminPolicy::unset();
        locked.allow_ai = Some(false);
        assert!(matches!(
            suggest(&on, &locked, &cat, None, "list groups").await,
            Err(AppError::PolicyBlocked(_))
        ));
        assert!(matches!(
            test_connection(&on, &locked, None).await,
            Err(AppError::PolicyBlocked(_))
        ));
    }
}
