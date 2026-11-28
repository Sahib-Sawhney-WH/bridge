use std::path::Path;

use serde::{Deserialize, Serialize};
use sqlx::sqlite::{SqliteConnectOptions, SqlitePool, SqlitePoolOptions};
use sqlx::{QueryBuilder, Row, Sqlite};

use crate::error::AppResult;

fn is_false(b: &bool) -> bool {
    !*b
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HistoryEntry {
    pub id: i64,
    pub ts: i64,
    pub cli: String,
    pub command_id: Option<String>,
    pub argv: Vec<String>,
    pub context: serde_json::Value,
    pub exit_code: Option<i32>,
    pub duration_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub confirmation: Option<String>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub policy_blocked: bool,
}

#[derive(Debug, Clone)]
pub struct NewEntry {
    pub ts: i64,
    pub cli: String,
    pub command_id: Option<String>,
    /// Must already be redacted.
    pub argv: Vec<String>,
    pub context: serde_json::Value,
    pub exit_code: Option<i32>,
    pub duration_ms: i64,
    pub confirmation: Option<String>,
    pub policy_blocked: bool,
}

#[derive(Deserialize, Serialize, Clone, Copy, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum AuditOutcome {
    #[default]
    All,
    Success,
    Failed,
    Blocked,
}

#[derive(Deserialize, Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct HistoryFilter {
    pub query: Option<String>,
    pub cli: Option<String>,
    pub context_name: Option<String>,
    pub from_ts: Option<i64>,
    pub to_ts: Option<i64>,
    pub outcome: Option<AuditOutcome>,
    pub production_only: Option<bool>,
    pub limit: Option<i64>,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AuditQueryResult {
    pub total: i64,
    pub entries: Vec<HistoryEntry>,
    pub contexts: Vec<String>,
}

#[derive(Clone)]
pub struct History {
    pool: SqlitePool,
}

fn like_terms(query: Option<&str>) -> Vec<String> {
    query
        .unwrap_or("")
        .split_whitespace()
        .map(|t| {
            // `argv_redacted` is JSON-encoded, so match JSON-escaped `\` and `"` inside strings,
            // then escape `\`, `%`, `_` for `LIKE ... ESCAPE '\'`.
            let json_escaped = serde_json::to_string(t)
                .ok()
                .and_then(|s| s.strip_prefix('"').and_then(|s| s.strip_suffix('"')).map(String::from))
                .unwrap_or_else(|| t.replace('\\', "\\\\").replace('"', "\\\""));
            let like_escaped = json_escaped.replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_");
            format!("%{like_escaped}%")
        })
        .collect()
}

fn push_filter_where<'a>(qb: &mut QueryBuilder<'a, Sqlite>, filter: &'a HistoryFilter, terms: &'a [String]) {
    let mut has_where = false;
    let mut sep = |qb: &mut QueryBuilder<'a, Sqlite>| {
        if has_where {
            qb.push(" AND ");
        } else {
            qb.push(" WHERE ");
            has_where = true;
        }
    };
    for term in terms {
        sep(qb);
        qb.push("argv_redacted LIKE ").push_bind(term.as_str()).push(" ESCAPE '\\'");
    }
    if let Some(cli) = filter.cli.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        sep(qb);
        qb.push("cli = ").push_bind(cli);
    }
    if let Some(ctx) = filter.context_name.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        sep(qb);
        qb.push("json_extract(context, '$.contextName') = ").push_bind(ctx);
    }
    if let Some(from_ts) = filter.from_ts {
        sep(qb);
        qb.push("ts >= ").push_bind(from_ts);
    }
    if let Some(to_ts) = filter.to_ts {
        sep(qb);
        qb.push("ts <= ").push_bind(to_ts);
    }
    if filter.production_only == Some(true) {
        sep(qb);
        qb.push("json_extract(context, '$.production') = 1");
    }
    match filter.outcome.unwrap_or(AuditOutcome::All) {
        AuditOutcome::All => {}
        AuditOutcome::Success => {
            sep(qb);
            qb.push("policy_blocked = 0 AND exit_code = 0");
        }
        AuditOutcome::Failed => {
            sep(qb);
            qb.push("policy_blocked = 0 AND (exit_code IS NULL OR exit_code != 0)");
        }
        AuditOutcome::Blocked => {
            sep(qb);
            qb.push("policy_blocked = 1");
        }
    }
}

fn row_to_entry(r: sqlx::sqlite::SqliteRow) -> AppResult<HistoryEntry> {
    Ok(HistoryEntry {
        id: r.try_get("id")?,
        ts: r.try_get("ts")?,
        cli: r.try_get("cli")?,
        command_id: r.try_get("command_id")?,
        argv: serde_json::from_str(&r.try_get::<String, _>("argv_redacted")?)?,
        context: serde_json::from_str(&r.try_get::<String, _>("context")?)?,
        exit_code: r.try_get("exit_code")?,
        duration_ms: r.try_get("duration_ms")?,
        confirmation: r.try_get("confirmation")?,
        policy_blocked: r.try_get::<i64, _>("policy_blocked")? != 0,
    })
}

impl History {
    pub async fn open(path: &Path) -> AppResult<Self> {
        if let Some(dir) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
            std::fs::create_dir_all(dir)?;
        }
        // filename() avoids URL-parsing a Windows path like C:\Users\...
        let opts = SqliteConnectOptions::new().filename(path).create_if_missing(true);
        let pool = SqlitePoolOptions::new().max_connections(4).connect_with(opts).await?;
        Self::migrate(pool).await
    }

    pub async fn in_memory() -> AppResult<Self> {
        // One connection, or each connection would get its own empty in-memory DB.
        let pool = SqlitePoolOptions::new().max_connections(1).connect("sqlite::memory:").await?;
        Self::migrate(pool).await
    }

    async fn migrate(pool: SqlitePool) -> AppResult<Self> {
        let mut conn = pool.acquire().await?;
        sqlx::query("BEGIN IMMEDIATE").execute(&mut *conn).await?;
        let step: AppResult<()> = async {
            sqlx::query(
                "CREATE TABLE IF NOT EXISTS history (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    ts INTEGER NOT NULL,
                    cli TEXT NOT NULL,
                    command_id TEXT,
                    argv_redacted TEXT NOT NULL,
                    context TEXT NOT NULL,
                    exit_code INTEGER,
                    duration_ms INTEGER NOT NULL,
                    confirmation TEXT,
                    policy_blocked INTEGER NOT NULL DEFAULT 0
                )",
            )
            .execute(&mut *conn)
            .await?;
            let cols: Vec<String> = sqlx::query("PRAGMA table_info(history)")
                .fetch_all(&mut *conn)
                .await?
                .into_iter()
                .filter_map(|r| r.try_get::<String, _>("name").ok())
                .collect();
            if !cols.iter().any(|c| c.eq_ignore_ascii_case("confirmation")) {
                if let Err(err) = sqlx::query("ALTER TABLE history ADD COLUMN confirmation TEXT").execute(&mut *conn).await {
                    if !err.to_string().to_ascii_lowercase().contains("duplicate column name") {
                        return Err(err.into());
                    }
                }
            }
            if !cols.iter().any(|c| c.eq_ignore_ascii_case("policy_blocked")) {
                if let Err(err) = sqlx::query("ALTER TABLE history ADD COLUMN policy_blocked INTEGER NOT NULL DEFAULT 0")
                    .execute(&mut *conn)
                    .await
                {
                    if !err.to_string().to_ascii_lowercase().contains("duplicate column name") {
                        return Err(err.into());
                    }
                }
            }
            sqlx::query("CREATE INDEX IF NOT EXISTS history_ts ON history (ts DESC)").execute(&mut *conn).await?;
            Ok(())
        }
        .await;
        match step {
            Ok(()) => {
                sqlx::query("COMMIT").execute(&mut *conn).await?;
                Ok(History { pool })
            }
            Err(err) => {
                let _ = sqlx::query("ROLLBACK").execute(&mut *conn).await;
                Err(err)
            }
        }
    }

    pub async fn record(&self, e: NewEntry) -> AppResult<i64> {
        let result = sqlx::query(
            "INSERT INTO history (ts, cli, command_id, argv_redacted, context, exit_code, duration_ms, confirmation, policy_blocked)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(e.ts)
        .bind(&e.cli)
        .bind(&e.command_id)
        .bind(serde_json::to_string(&e.argv)?)
        .bind(e.context.to_string())
        .bind(e.exit_code)
        .bind(e.duration_ms)
        .bind(&e.confirmation)
        .bind(if e.policy_blocked { 1i64 } else { 0i64 })
        .execute(&self.pool)
        .await?;
        Ok(result.last_insert_rowid())
    }

    pub async fn list(&self, query: Option<&str>, limit: i64) -> AppResult<Vec<HistoryEntry>> {
        let filter = HistoryFilter { query: query.map(String::from), ..Default::default() };
        let terms = like_terms(filter.query.as_deref());
        let mut qb = QueryBuilder::<Sqlite>::new(
            "SELECT id, ts, cli, command_id, argv_redacted, context, exit_code, duration_ms, confirmation, policy_blocked FROM history",
        );
        push_filter_where(&mut qb, &filter, &terms);
        qb.push(" ORDER BY ts DESC, id DESC LIMIT ").push_bind(limit);
        let rows = qb.build().fetch_all(&self.pool).await?;
        rows.into_iter().map(row_to_entry).collect()
    }

    /// Queries history with full audit filters, returning exact matching total, up to `max_rows`
    /// entries newest-first, and distinct known context names for filter pickers.
    pub async fn query_filtered(&self, filter: &HistoryFilter, max_rows: i64) -> AppResult<AuditQueryResult> {
        self.query_filtered_opts(filter, max_rows, true).await
    }

    pub async fn query_filtered_opts(
        &self,
        filter: &HistoryFilter,
        max_rows: i64,
        include_contexts: bool,
    ) -> AppResult<AuditQueryResult> {
        let cap = max_rows.max(1);
        let terms = like_terms(filter.query.as_deref());
        let mut tx = self.pool.begin().await?;

        let mut count_qb = QueryBuilder::<Sqlite>::new("SELECT COUNT(*) AS cnt FROM history");
        push_filter_where(&mut count_qb, filter, &terms);
        let total: i64 = count_qb.build().fetch_one(&mut *tx).await?.try_get("cnt")?;

        let limit = filter.limit.unwrap_or(cap).clamp(1, cap);
        let mut rows_qb = QueryBuilder::<Sqlite>::new(
            "SELECT id, ts, cli, command_id, argv_redacted, context, exit_code, duration_ms, confirmation, policy_blocked FROM history",
        );
        push_filter_where(&mut rows_qb, filter, &terms);
        rows_qb.push(" ORDER BY ts DESC, id DESC LIMIT ").push_bind(limit);
        let entries = rows_qb
            .build()
            .fetch_all(&mut *tx)
            .await?
            .into_iter()
            .map(row_to_entry)
            .collect::<AppResult<Vec<_>>>()?;

        let contexts: Vec<String> = if include_contexts {
            sqlx::query(
                "SELECT DISTINCT json_extract(context, '$.contextName') AS name FROM history
                 WHERE json_extract(context, '$.contextName') IS NOT NULL
                   AND json_extract(context, '$.contextName') != ''
                 ORDER BY name COLLATE NOCASE ASC",
            )
            .fetch_all(&mut *tx)
            .await?
            .into_iter()
            .filter_map(|r| r.try_get::<String, _>("name").ok())
            .collect()
        } else {
            vec![]
        };

        tx.commit().await?;
        Ok(AuditQueryResult { total, entries, contexts })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(ts: i64, argv: &[&str]) -> NewEntry {
        NewEntry {
            ts,
            cli: "az".into(),
            command_id: Some("az group list".into()),
            argv: argv.iter().map(|s| s.to_string()).collect(),
            context: serde_json::json!({ "subscription": "Prod-01", "contextName": "Default", "production": false }),
            exit_code: Some(0),
            duration_ms: 1200,
            confirmation: None,
            policy_blocked: false,
        }
    }

    #[tokio::test]
    async fn records_and_lists_newest_first() {
        let h = History::in_memory().await.unwrap();
        h.record(entry(1, &["az", "group", "list"])).await.unwrap();
        h.record(entry(2, &["az", "keyvault", "secret", "set", "--value", "***"])).await.unwrap();
        let all = h.list(None, 10).await.unwrap();
        assert_eq!(all.len(), 2);
        assert_eq!(all[0].ts, 2);
        assert_eq!(all[0].argv.last().unwrap(), "***");
        assert_eq!(all[1].context["subscription"], "Prod-01");
    }

    #[tokio::test]
    async fn filters_by_text_and_limits() {
        let h = History::in_memory().await.unwrap();
        for i in 0..5 {
            h.record(entry(i, &["az", "group", "list"])).await.unwrap();
        }
        h.record(entry(9, &["pac", "env", "list"])).await.unwrap();
        assert_eq!(h.list(Some("pac"), 10).await.unwrap().len(), 1);
        assert_eq!(h.list(None, 3).await.unwrap().len(), 3);
        assert_eq!(h.list(Some("100%"), 10).await.unwrap().len(), 0);
        h.record(entry(10, &["az", "deployment", "-f", r"C:\Users\alex\main.bicep"])).await.unwrap();
        assert_eq!(h.list(Some(r"C:\Users\alex"), 10).await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn secret_value_never_reaches_the_stored_row() {
        let h = History::in_memory().await.unwrap();
        let argv: Vec<String> =
            ["az", "keyvault", "secret", "set", "--name", "n", "--value", "hunter2"].iter().map(|s| s.to_string()).collect();
        let redacted = crate::redact::redact(&argv, None);
        h.record(NewEntry { argv: redacted, ..entry(1, &[]) }).await.unwrap();
        let rows = h.list(None, 10).await.unwrap();
        assert!(!rows[0].argv.iter().any(|a| a.contains("hunter2")));
        assert!(h.list(Some("hunter2"), 10).await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn migrates_v1_history_table_preserving_rows() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("v1.db");
        let opts = SqliteConnectOptions::new().filename(&db).create_if_missing(true);
        let pool = SqlitePoolOptions::new().max_connections(1).connect_with(opts).await.unwrap();
        sqlx::query(
            "CREATE TABLE history (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                ts INTEGER NOT NULL,
                cli TEXT NOT NULL,
                command_id TEXT,
                argv_redacted TEXT NOT NULL,
                context TEXT NOT NULL,
                exit_code INTEGER,
                duration_ms INTEGER NOT NULL
            )",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO history (ts, cli, command_id, argv_redacted, context, exit_code, duration_ms)
             VALUES (1000, 'az', 'az group list', '[\"az\",\"group\",\"list\"]', '{\"contextName\":\"Legacy\"}', 0, 50)",
        )
        .execute(&pool)
        .await
        .unwrap();
        pool.close().await;

        let h = History::open(&db).await.unwrap();
        let rows = h.list(None, 10).await.unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].context["contextName"], "Legacy");
        assert_eq!(rows[0].confirmation, None);
        assert!(!rows[0].policy_blocked);
    }

    #[tokio::test]
    async fn query_filtered_combines_cli_context_date_outcome_and_production() {
        let h = History::in_memory().await.unwrap();
        h.record(entry(1000, &["az", "group", "list"])).await.unwrap();
        h.record(NewEntry {
            ts: 2000,
            cli: "kubectl".into(),
            command_id: Some("kubectl delete".into()),
            argv: vec!["kubectl".into(), "delete".into(), "pod".into(), "p1".into()],
            context: serde_json::json!({ "contextName": "Contoso", "production": true }),
            exit_code: Some(1),
            duration_ms: 300,
            confirmation: Some("typeName".into()),
            policy_blocked: false,
        })
        .await
        .unwrap();
        h.record(NewEntry {
            ts: 3000,
            cli: "az".into(),
            command_id: Some("az role assignment delete".into()),
            argv: vec!["az".into(), "role".into(), "assignment".into(), "delete".into()],
            context: serde_json::json!({ "contextName": "Contoso", "production": true }),
            exit_code: None,
            duration_ms: 0,
            confirmation: None,
            policy_blocked: true,
        })
        .await
        .unwrap();

        let all = h.query_filtered(&HistoryFilter::default(), 50).await.unwrap();
        assert_eq!(all.total, 3);
        assert_eq!(all.contexts, vec!["Contoso".to_string(), "Default".to_string()]);

        let prod_failed = h
            .query_filtered(
                &HistoryFilter {
                    cli: Some("kubectl".into()),
                    context_name: Some("Contoso".into()),
                    production_only: Some(true),
                    outcome: Some(AuditOutcome::Failed),
                    from_ts: Some(1500),
                    to_ts: Some(2500),
                    ..Default::default()
                },
                50,
            )
            .await
            .unwrap();
        assert_eq!(prod_failed.total, 1);
        assert_eq!(prod_failed.entries[0].cli, "kubectl");
        assert_eq!(prod_failed.entries[0].confirmation.as_deref(), Some("typeName"));

        let blocked = h
            .query_filtered(&HistoryFilter { outcome: Some(AuditOutcome::Blocked), ..Default::default() }, 50)
            .await
            .unwrap();
        assert_eq!(blocked.total, 1);
        assert!(blocked.entries[0].policy_blocked);
    }
}
