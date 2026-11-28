# Bridge v2 — Part B: Audit Export Implementation Plan

**Date:** 2026-11-28
**Spec:** [2026-11-28-bridge-v2-design.md](../specs/2026-11-28-bridge-v2-design.md) (Part B)
**Branch:** `feat/v2-part-b-audit-export`

## Goal

Let administrators and MSPs filter their redacted command history (by date range, context, CLI, outcome, production status, and search text) and export compliance-ready audit logs to **CSV**, **JSON**, or **JSON Lines (JSONL)** — while keeping the strict invariant that secrets never reach history or exported files.

---

## Task 1: SQLite Audit Enrichment & Filtered Queries (`src-tauri/src/history.rs`, `ipc.rs`)

1. **Backwards-compatible migration in `src-tauri/src/history.rs`:**
   - Check `PRAGMA table_info(history)` in `History::migrate` and run `ALTER TABLE history ADD COLUMN` if absent for:
     - `confirmation TEXT` (`"none" | "repeat" | "typeName" | "policy_typeName"`)
     - `policy_blocked INTEGER NOT NULL DEFAULT 0`
   - Add optional `confirmation: Option<String>` and `policy_blocked: bool` (omitted when `false`) to `HistoryEntry` and `NewEntry`.
2. **Filtered queries (`History::query_filtered`):**
   - Define `AuditOutcome` (`All | Success | Failed | Blocked`) and `HistoryFilter` (`query`, `cli`, `context_name`, `from_ts`, `to_ts`, `outcome`, `production_only`, `limit`).
   - Define `AuditQueryResult`: `{ total: i64, entries: Vec<HistoryEntry>, contexts: Vec<String> }`.
   - Build parameterized SQL `WHERE` clauses supporting multi-term backslash-safe `argv_redacted LIKE`, `cli = ?`, `json_extract(context, '$.contextName') = ?`, `ts >= ?`, `ts <= ?`, `json_extract(context, '$.production') = 1`, and outcome (`exit_code = 0`, `policy_blocked = 0 AND (exit_code IS NULL OR exit_code != 0)`, `policy_blocked = 1`).
   - Return exact matching `total`, up to `max_rows` entries ordered newest-first, and distinct non-empty context names sorted alphabetically.
3. **Record confirmation & policy-blocked attempts in `src-tauri/src/ipc.rs`:**
   - Tag `NewEntry.confirmation` based on the gate that allowed the run (`"policy_typeName"`, `"typeName"`, or `"none"`).
   - When `check_confirmation` returns `AppError::PolicyBlocked(reason)`, record a redacted audit row with `policy_blocked: true`, `exit_code: None`, `duration_ms: 0`, and `policyBlockedReason` in `context` before returning the error.

## Task 2: Audit Formatter & Atomic Export IPC (`src-tauri/src/audit.rs`, `ipc.rs`, `lib.rs`)

1. **New module `src-tauri/src/audit.rs`:**
   - `AuditFormat`: `Csv | Json | Jsonl` (camelCase) with file extension & dialog filter label helpers.
   - Pure UTC ISO-8601 timestamp formatter (`format_utc_ms(ts_ms: i64) -> String`, e.g. `2026-11-28T19:45:12.345Z`).
   - Defensive re-redaction (`crate::redact::redact(&e.argv, None)`) on every exported entry.
   - **CSV:** RFC 4180 CRLF with spreadsheet formula-injection neutralization (text starting with `=`, `+`, `-`, `@`, `\t`, `\r` prefixed with `'`). Columns: `timestamp_utc,cli,command_id,command,context_name,production,tenant,subscription,environment,kube_context,runbook,confirmation,policy_blocked,exit_code,duration_ms`.
   - **JSON:** `{ exportedAt, bridgeVersion, filters, count, entries }`.
   - **JSONL:** one JSON object per line (SIEM-friendly).
   - `write_atomic(path, bytes)` using a sibling UUID `.tmp` file + rename + error cleanup.
2. **IPC commands in `src-tauri/src/ipc.rs` & `lib.rs`:**
   - `query_audit(filter: HistoryFilter) -> AppResult<AuditQueryResult>` (returns up to 50 preview rows + exact `total` + `contexts`).
   - `export_audit(app, state, filter: HistoryFilter, format: AuditFormat) -> AppResult<Option<AuditExportResult>>` (`{ path, count }`, up to 100,000 rows; uses native save dialog, or `<bridge_home>/exports/bridge-audit.<ext>` in `fake_mode()`).

## Task 3: Frontend Audit Export Dialog & Entry Points (`src/`)

1. **`src/lib/schema.ts`, `src/lib/ipc.ts`, `src/lib/store.ts`:**
   - Add `AuditFormat`, `AuditOutcome`, `HistoryFilter`, `AuditQueryResult`, `AuditExportResult`, `ipc.queryAudit`, `ipc.exportAudit`, plus optional `confirmation` / `policyBlocked` on `HistoryEntry`.
   - Add `auditExportOpen`, `setAuditExportOpen`, `openAuditExport` to `useBridge`.
2. **`src/features/audit/AuditExportDialog.tsx`:**
   - Modal dialog using `acquireModal()`.
   - Filters: date range preset (`All time`, `Today`, `Last 7 days`, `Last 30 days`, `Custom` start/end dates), Context selector, CLI selector, Outcome selector, `Production only` checkbox, and text search box.
   - Live matching count + preview of up to 5 latest matching rows.
   - Format picker (`CSV (.csv)`, `JSON (.json)`, `JSON Lines (.jsonl)`).
   - **Export…** button writing via `ipc.exportAudit` and showing plain confirmation or error alert.
3. **Entry points & mounting:**
   - Mount `<AuditExportDialog />` in `src/App.tsx`.
   - Add **Export audit…** button to the Palette's History tab footer (plus a `Blocked` label on policy-blocked history rows).
   - Add an **Audit log** section with **Export audit log…** button in `SettingsDialog.tsx`.

## Task 4: Tests, E2E & Docs

1. **Rust tests:**
   - `history.rs`: v1-to-v2 `ALTER TABLE` migration preserving existing rows, filtered queries across CLI/context/date/outcome/production/text.
   - `audit.rs`: UTC timestamp formatting, CSV RFC 4180 + formula-injection neutralization, JSON & JSONL round-trip, defensive redaction.
2. **Vitest tests:**
   - `src/features/audit/AuditExportDialog.test.tsx`: filter changes re-query preview, format switching, export confirmation & error handling, modal guard.
3. **Playwright E2E (`e2e/audit.spec.ts`):**
   - Run commands (including one with a secret), open Export audit from the Palette's History tab, export CSV, JSON, and JSONL, verify files exist with expected rows and zero secrets.
4. **Docs & full verification:**
   - Document Audit Export in `README.md`.
   - Run `pnpm lint`, `pnpm typecheck`, `pnpm test`, `cargo test --features dev-bins`, `cargo clippy --all-targets -- -D warnings` (default + `dev-bins`), and `pnpm e2e`.
