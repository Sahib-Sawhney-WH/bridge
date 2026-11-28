use std::path::Path;

use serde::Serialize;
use sqlx::sqlite::{SqliteConnectOptions, SqlitePool, SqlitePoolOptions};
use sqlx::Row;

use crate::error::AppResult;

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
}

#[derive(Clone)]
pub struct History {
    pool: SqlitePool,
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
        sqlx::query(
            "CREATE TABLE IF NOT EXISTS history (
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
        .await?;
        sqlx::query("CREATE INDEX IF NOT EXISTS history_ts ON history (ts DESC)").execute(&pool).await?;
        Ok(History { pool })
    }

    pub async fn record(&self, e: NewEntry) -> AppResult<i64> {
        let result = sqlx::query(
            "INSERT INTO history (ts, cli, command_id, argv_redacted, context, exit_code, duration_ms) VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(e.ts)
        .bind(&e.cli)
        .bind(&e.command_id)
        .bind(serde_json::to_string(&e.argv)?)
        .bind(e.context.to_string())
        .bind(e.exit_code)
        .bind(e.duration_ms)
        .execute(&self.pool)
        .await?;
        Ok(result.last_insert_rowid())
    }

    pub async fn list(&self, query: Option<&str>, limit: i64) -> AppResult<Vec<HistoryEntry>> {
        let terms: Vec<String> = query
            .unwrap_or("")
            .split_whitespace()
            .map(|t| {
                // `argv_redacted` is JSON-encoded, so a literal `\` is stored as `\\`,
                // and `LIKE ... ESCAPE '\'` needs each `\` doubled again.
                let json_escaped = t.replace('\\', "\\\\");
                let like_escaped = json_escaped.replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_");
                format!("%{like_escaped}%")
            })
            .collect();
        let rows = if terms.is_empty() {
            sqlx::query(
                "SELECT id, ts, cli, command_id, argv_redacted, context, exit_code, duration_ms FROM history
                 ORDER BY ts DESC, id DESC LIMIT ?",
            )
            .bind(limit)
            .fetch_all(&self.pool)
            .await?
        } else {
            let where_clause = vec!["argv_redacted LIKE ? ESCAPE '\\'"; terms.len()].join(" AND ");
            let sql = format!(
                "SELECT id, ts, cli, command_id, argv_redacted, context, exit_code, duration_ms FROM history
                 WHERE {where_clause} ORDER BY ts DESC, id DESC LIMIT ?"
            );
            let mut q = sqlx::query(&sql);
            for term in &terms {
                q = q.bind(term);
            }
            q.bind(limit).fetch_all(&self.pool).await?
        };
        rows.into_iter()
            .map(|r| {
                Ok(HistoryEntry {
                    id: r.try_get("id")?,
                    ts: r.try_get("ts")?,
                    cli: r.try_get("cli")?,
                    command_id: r.try_get("command_id")?,
                    argv: serde_json::from_str(&r.try_get::<String, _>("argv_redacted")?)?,
                    context: serde_json::from_str(&r.try_get::<String, _>("context")?)?,
                    exit_code: r.try_get("exit_code")?,
                    duration_ms: r.try_get("duration_ms")?,
                })
            })
            .collect()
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
            context: serde_json::json!({ "subscription": "Prod-01" }),
            exit_code: Some(0),
            duration_ms: 1200,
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
}
