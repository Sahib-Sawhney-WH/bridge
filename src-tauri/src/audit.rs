//! Compliance-ready redacted audit export in CSV, JSON, and JSON Lines (JSONL).

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::error::AppResult;
use crate::history::{HistoryEntry, HistoryFilter};

#[derive(Deserialize, Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum AuditFormat {
    Csv,
    Json,
    Jsonl,
}

impl AuditFormat {
    pub fn extension(self) -> &'static str {
        match self {
            AuditFormat::Csv => "csv",
            AuditFormat::Json => "json",
            AuditFormat::Jsonl => "jsonl",
        }
    }

    pub fn filter_label(self) -> &'static str {
        match self {
            AuditFormat::Csv => "CSV file",
            AuditFormat::Json => "JSON file",
            AuditFormat::Jsonl => "JSON Lines file",
        }
    }
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AuditExportResult {
    pub path: String,
    pub count: usize,
    pub total: i64,
    pub truncated: bool,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
struct AuditRecord {
    timestamp_utc: String,
    ts: i64,
    cli: String,
    command_id: Option<String>,
    argv: Vec<String>,
    command: String,
    context_name: Option<String>,
    production: bool,
    tenant: Option<String>,
    subscription: Option<String>,
    environment: Option<String>,
    kube_context: Option<String>,
    runbook: Option<String>,
    confirmation: Option<String>,
    policy_blocked: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    policy_blocked_reason: Option<String>,
    exit_code: Option<i32>,
    duration_ms: i64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct JsonEnvelope<'a> {
    exported_at: String,
    bridge_version: &'a str,
    filters: &'a HistoryFilter,
    count: usize,
    total: i64,
    truncated: bool,
    entries: Vec<AuditRecord>,
}

/// Formats epoch milliseconds as ISO-8601 UTC (`YYYY-MM-DDTHH:MM:SS.mmmZ`).
/// Uses Howard Hinnant's civil-from-days algorithm so no external date crate is needed.
pub fn format_utc_ms(ts_ms: i64) -> String {
    let secs = ts_ms.div_euclid(1000);
    let millis = ts_ms.rem_euclid(1000);
    let days = secs.div_euclid(86_400);
    let secs_of_day = secs.rem_euclid(86_400);
    let hour = secs_of_day / 3600;
    let minute = (secs_of_day % 3600) / 60;
    let second = secs_of_day % 60;

    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + i64::from(m <= 2);

    format!("{year:04}-{m:02}-{d:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z")
}

fn str_field(obj: &serde_json::Value, key: &str) -> Option<String> {
    obj.get(key)
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(crate::redact::scrub_secret_patterns)
}

fn runbook_label(ctx: &serde_json::Value) -> Option<String> {
    let rb = ctx.get("runbook")?.as_object()?;
    let name = crate::redact::scrub_secret_patterns(rb.get("name")?.as_str()?);
    let step = rb.get("step")?.as_u64()?;
    match rb.get("item").and_then(|v| v.as_u64()) {
        Some(item) => Some(format!("{name} · step {step} · item {item}")),
        None => Some(format!("{name} · step {step}")),
    }
}

fn to_record(e: &HistoryEntry) -> AuditRecord {
    // Defensive re-redaction: history.db already stores redacted argv, but audit exports
    // enforce both flag redaction and secret-pattern scrubbing so raw secrets can never escape.
    let argv: Vec<String> = crate::redact::redact(&e.argv, None)
        .into_iter()
        .map(|arg| crate::redact::scrub_secret_patterns(&arg))
        .collect();
    let command = argv.join(" ");
    AuditRecord {
        timestamp_utc: format_utc_ms(e.ts),
        ts: e.ts,
        cli: e.cli.clone(),
        command_id: e.command_id.clone(),
        argv,
        command,
        context_name: str_field(&e.context, "contextName"),
        production: e.context.get("production").and_then(|v| v.as_bool()).unwrap_or(false),
        tenant: str_field(&e.context, "tenant"),
        subscription: str_field(&e.context, "subscription"),
        environment: str_field(&e.context, "environment"),
        kube_context: str_field(&e.context, "kubeContext"),
        runbook: runbook_label(&e.context),
        confirmation: e.confirmation.clone(),
        policy_blocked: e.policy_blocked,
        policy_blocked_reason: str_field(&e.context, "policyBlockedReason"),
        exit_code: e.exit_code,
        duration_ms: e.duration_ms,
    }
}

/// RFC 4180 CSV field quoting with spreadsheet formula-injection neutralization on text fields.
fn csv_field(raw: &str, text: bool) -> String {
    let trimmed = raw.trim_start_matches(|c: char| c.is_whitespace() || c.is_control());
    let needs_prefix = text
        && (raw.starts_with(['\t', '\r', '\n']) || trimmed.starts_with(['=', '+', '-', '@']));
    let safe = if needs_prefix {
        format!("'{raw}")
    } else {
        raw.to_string()
    };
    let needs_quote = safe.contains([',', '"', '\r', '\n'])
        || safe.chars().next().is_some_and(char::is_whitespace)
        || safe.chars().last().is_some_and(char::is_whitespace);
    if needs_quote {
        format!("\"{}\"", safe.replace('"', "\"\""))
    } else {
        safe
    }
}

const CSV_HEADER: &str = "timestamp_utc,cli,command_id,command,context_name,production,tenant,subscription,environment,kube_context,runbook,confirmation,policy_blocked,policy_blocked_reason,exit_code,duration_ms";

pub fn format_audit(
    entries: &[HistoryEntry],
    filter: &HistoryFilter,
    format: AuditFormat,
    exported_at_ms: i64,
    bridge_version: &str,
) -> AppResult<String> {
    format_audit_with_total(entries, entries.len() as i64, filter, format, exported_at_ms, bridge_version)
}

pub fn format_audit_with_total(
    entries: &[HistoryEntry],
    total: i64,
    filter: &HistoryFilter,
    format: AuditFormat,
    exported_at_ms: i64,
    bridge_version: &str,
) -> AppResult<String> {
    let records: Vec<AuditRecord> = entries.iter().map(to_record).collect();
    let count = records.len();
    let truncated = total > count as i64;
    match format {
        AuditFormat::Csv => {
            let mut lines = Vec::with_capacity(records.len() + 1);
            lines.push(CSV_HEADER.to_string());
            for r in &records {
                let row = [
                    csv_field(&r.timestamp_utc, false),
                    csv_field(&r.cli, true),
                    csv_field(r.command_id.as_deref().unwrap_or(""), true),
                    csv_field(&r.command, true),
                    csv_field(r.context_name.as_deref().unwrap_or(""), true),
                    csv_field(if r.production { "true" } else { "false" }, false),
                    csv_field(r.tenant.as_deref().unwrap_or(""), true),
                    csv_field(r.subscription.as_deref().unwrap_or(""), true),
                    csv_field(r.environment.as_deref().unwrap_or(""), true),
                    csv_field(r.kube_context.as_deref().unwrap_or(""), true),
                    csv_field(r.runbook.as_deref().unwrap_or(""), true),
                    csv_field(r.confirmation.as_deref().unwrap_or(""), true),
                    csv_field(if r.policy_blocked { "true" } else { "false" }, false),
                    csv_field(r.policy_blocked_reason.as_deref().unwrap_or(""), true),
                    csv_field(&r.exit_code.map_or_else(String::new, |c| c.to_string()), false),
                    csv_field(&r.duration_ms.to_string(), false),
                ]
                .join(",");
                lines.push(row);
            }
            Ok(format!("{}\r\n", lines.join("\r\n")))
        }
        AuditFormat::Json => {
            let env = JsonEnvelope {
                exported_at: format_utc_ms(exported_at_ms),
                bridge_version,
                filters: filter,
                count,
                total,
                truncated,
                entries: records,
            };
            Ok(format!("{}\n", serde_json::to_string_pretty(&env)?))
        }
        AuditFormat::Jsonl => {
            let mut out = String::new();
            for r in &records {
                out.push_str(&serde_json::to_string(r)?);
                out.push('\n');
            }
            Ok(out)
        }
    }
}

/// Atomically writes `bytes` to `path` via a unique sibling `.tmp` file (0o600 on Unix).
pub fn write_atomic(path: &Path, bytes: &[u8]) -> AppResult<()> {
    use std::io::Write;
    if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
        std::fs::create_dir_all(parent)?;
    }
    let suffix = &uuid::Uuid::new_v4().simple().to_string()[..8];
    let mut tmp = path.as_os_str().to_os_string();
    tmp.push(format!(".{suffix}.tmp"));
    let tmp = PathBuf::from(tmp);
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let res = opts
        .open(&tmp)
        .and_then(|mut f| f.write_all(bytes))
        .and_then(|()| std::fs::rename(&tmp, path));
    if res.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    Ok(res?)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_entry() -> HistoryEntry {
        HistoryEntry {
            id: 1,
            ts: 1_764_355_200_123, // 2025-11-28T18:40:00.123Z
            cli: "az".into(),
            command_id: Some("az keyvault secret set".into()),
            argv: vec![
                "az".into(),
                "keyvault".into(),
                "secret".into(),
                "set".into(),
                "--name".into(),
                "api-key".into(),
                "--value".into(),
                "should-still-redact".into(),
            ],
            context: serde_json::json!({
                "contextName": "=SUM(A1:A2)",
                "production": true,
                "tenant": "Contoso",
                "subscription": "Prod-01",
                "kubeContext": "aks-prod",
                "runbook": { "name": "Rotate", "step": 2 }
            }),
            exit_code: Some(0),
            duration_ms: 450,
            confirmation: Some("typeName".into()),
            policy_blocked: false,
        }
    }

    #[test]
    fn formats_utc_timestamps_accurately() {
        assert_eq!(format_utc_ms(0), "1970-01-01T00:00:00.000Z");
        // 2024-02-29T23:59:59.999Z (leap day)
        assert_eq!(format_utc_ms(1_709_251_199_999), "2024-02-29T23:59:59.999Z");
    }

    #[test]
    fn csv_neutralizes_formulas_and_redacts_secrets() {
        let out = format_audit(&[sample_entry()], &HistoryFilter::default(), AuditFormat::Csv, 0, "0.1.0").unwrap();
        assert!(!out.contains("should-still-redact"), "defensive redaction failed: {out}");
        assert!(out.contains("'=SUM(A1:A2)"), "formula neutralization missing: {out}");
        assert!(out.contains("Rotate · step 2"));
        assert!(out.contains("typeName"));
        assert!(out.ends_with("\r\n"));
    }

    #[test]
    fn json_and_jsonl_round_trip_without_secrets() {
        let entries = [sample_entry()];
        let json_out = format_audit(&entries, &HistoryFilter::default(), AuditFormat::Json, 0, "0.1.0").unwrap();
        assert!(!json_out.contains("should-still-redact"));
        let parsed: serde_json::Value = serde_json::from_str(&json_out).unwrap();
        assert_eq!(parsed["count"], 1);
        assert_eq!(parsed["bridgeVersion"], "0.1.0");
        assert_eq!(parsed["entries"][0]["argv"].as_array().unwrap().last().unwrap(), "***");

        let jsonl_out = format_audit(&entries, &HistoryFilter::default(), AuditFormat::Jsonl, 0, "0.1.0").unwrap();
        let lines: Vec<&str> = jsonl_out.lines().collect();
        assert_eq!(lines.len(), 1);
        let row: serde_json::Value = serde_json::from_str(lines[0]).unwrap();
        assert_eq!(row["confirmation"], "typeName");
        assert!(!jsonl_out.contains("should-still-redact"));
    }
}
