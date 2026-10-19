# Contexts and Guardrails Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add named contexts (per-context `AZURE_CONFIG_DIR`, a pac profile and environment, a PROD flag) and backend-enforced guardrails (risk tags, a repeat confirm, typing the name in PROD, a what-if preview) to Bridge.

**Architecture:**
- A new Rust `ContextStore` (SQLite table in the existing `history.db`) owns the contexts and the active one.
- The active context's environment is added to every az/pac launcher and to the embedded shell.
- A pure `guardrails::gate()` decides the confirmation. `run_command` re-checks it, and a `run_gate` IPC lets the UI ask the same function rather than duplicating it in TS.

**Tech Stack:** Tauri 2, Rust (tokio, sqlx SQLite, serde, thiserror, uuid), React 18 + TS strict, Radix, TanStack Query, Zustand, Vitest, Playwright over WebView2 CDP.

**Spec:** `docs/superpowers/specs/2026-10-19-guardrails-contexts-design.md`

## Global Constraints

- Never touch credentials. Sign-in is delegated to `az login` / `pac auth create`. No new code reads, stores or logs passwords, secrets or tokens.
- Never auto-execute. Only an explicit Run press, Ctrl+Enter, or the dialog's Run button starts a run.
- Never build a command string by concatenation. Pass argv arrays end to end.
- Never log raw commands. History stores only `redact::redact` output.
- Rust: `cargo clippy --all-targets -- -D warnings` clean, `thiserror` errors, no `unwrap()`/`expect()` outside tests.
- TS strict. No `any` without a comment. All IPC goes through `src/lib/ipc.ts` (ESLint enforces this).
- UI copy is plain English and second person. The flag name appears next to every friendly label. Icons are Phosphor, `weight="regular"`. Colours come only from existing tokens (`text-danger`, `text-warn`, `bg-danger`, …); no hex values in components.
- Accessibility: full keyboard flow, visible focus, WCAG AA contrast, Radix dialogs trap focus and close with Esc.
- Tests that need real CLIs are `#[ignore]` / `test.skip` unless `BRIDGE_LIVE=1`.
- Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Git identity is the repo's configured one.
- Commands: `pnpm test`, `pnpm lint`, `pnpm typecheck`, `cargo test --manifest-path src-tauri/Cargo.toml`, `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings`, `pnpm e2e` (needs `cargo build --manifest-path src-tauri/Cargo.toml` first). In PowerShell, put cargo on PATH with `$env:Path = "$env:USERPROFILE\.cargo\bin;$env:Path"`.

## Plan rulings against the spec

- **The database file:** the spec says `~/.bridge/bridge.db`, but the existing DB is `~/.bridge/history.db` (`lib.rs`). Contexts live in that same file. The spec's intent ("the existing SQLite DB") wins.
- **`Repeat` lives in the UI only, as the spec says. To keep one copy of the rule,** the UI asks Rust for the gate through a new `run_gate` IPC instead of re-implementing `gate()` in TS.
- **Overlays applied on every load:** they currently apply only on rebuild (`service.rs:144`), so the spec's new risk overrides would never reach the bundled snapshot. Task 1 applies overlays on every load.
- **E2E target:** the fixture `az group delete` takes `--resource-group` (not `--name`), so the e2e fills `--resource-group rg-x`.

## File map

| File | Status | Responsibility |
|---|---|---|
| `src-tauri/src/catalog/service.rs` | modify | apply overlays on cached/snapshot load too |
| `catalog/overlays/az.yaml` | modify | risk overrides |
| `src-tauri/src/guardrails.rs` | create | `Gate`, `gate()`, `expected_name()`, `risk_for_argv()` |
| `src-tauri/src/contexts/store.rs` | create | `Context`, `ContextPatch`, `ContextStore` (SQLite + active), `env_for` |
| `src-tauri/src/contexts/pac.rs` | modify | `parse_admin_types`, `environment_type` |
| `src-tauri/src/contexts/mod.rs` | modify | `pub mod store;` |
| `src-tauri/src/runner/mod.rs` | modify | `start_shell(env)`, `stop_shell()`, `is_running()` |
| `src-tauri/src/error.rs` | modify | `ConfirmationRequired` |
| `src-tauri/src/ipc.rs` | modify | context env on launchers, confirmation, context IPC, `run_gate`, `environment_type` |
| `src-tauri/src/lib.rs` | modify | open the store, register the commands |
| `src-tauri/Cargo.toml` | modify | `uuid` |
| `tests/fixtures/contexts/pac-admin-list.txt` | create | the `environment_type` fixture |
| `src/lib/schema.ts` | modify | `Context`, `Gate`, `EnvironmentType` types |
| `src/lib/ipc.ts` | modify | the new wrappers, `runCommand(…, confirmation)` |
| `src/lib/store.ts` | modify | `activeContext`, `--environment` pre-fill, `confirm` state |
| `src/lib/whatif.ts` | create | the create→what-if mapping |
| `src/features/contexts/ContextSwitcher.tsx` | create | switcher, PROD badge, menu |
| `src/features/contexts/ContextDialog.tsx` | create | new/edit/delete dialog with the production hint |
| `src/features/contexts/ContextBar.tsx` | modify | mount the switcher |
| `src/features/guardrails/RiskTag.tsx` | create | the medium/high tag |
| `src/features/guardrails/ConfirmDialog.tsx` | create | the type-the-name dialog |
| `src/features/form/CommandForm.tsx` | modify | the gate-aware run, the repeat button, preview changes, the risk tag |
| `src/features/palette/Palette.tsx` | modify | the risk tag on rows |
| `src/features/terminal/runInTerminal.ts` | modify | pass `confirmation` |
| `src/features/terminal/TerminalPane.tsx` | modify | the notice after a context switch |
| `e2e/guardrails.spec.ts` | create | the PROD confirmation flow |
| `README.md` | modify | contexts, guardrails, the raw-terminal limit |

## Dependency graph

1 → 2 → 3 → 4 → 5 → (6, 7) → 8. Tasks 6 and 7 touch disjoint files but both edit `store.ts`. Task 5 owns all `store.ts` changes, so 6 and 7 only read it and can run in sequence in either order.

---

### Task 1: Overlays on every load, plus risk overrides

**Files:**
- Modify: `src-tauri/src/catalog/service.rs` (the load paths around `load_cached` and the snapshot fallback; the overlays are already loaded at line ~103)
- Modify: `catalog/overlays/az.yaml`
- Test: `src-tauri/src/catalog/service.rs` tests module

**Interfaces:**
- Produces: `CatalogService::command(id)` and `index()` reflect overlay `risk`/`summary` no matter whether the data came from a cache, the snapshot, or a rebuild.

- [ ] **Step 1: Read `service.rs` fully.** Find every place an `entries` map is filled: the constructor, `load_cached`, the snapshot fallback, `refresh`. Overlays are applied only in `refresh` (`overlay::apply(&mut dump.commands, &overlays)`).

- [ ] **Step 2: Write the failing test** in the `service.rs` tests module. Build a temp `cache_dir` holding a cached dump for a fake adapter with one command `az demo delete` (risk high) and `az demo show` (risk low), and an overlay dir with `x.yaml`:

```yaml
commands:
  "az demo show":
    risk: high
    summary: Shows a secret value.
```

Construct `CatalogService::new(adapters, cache_dir, None, Some(overlay_dir))`, call `load_cached()`, and assert:

```rust
let c = svc.command("az demo show").unwrap();
assert_eq!(c.risk, Risk::High);
assert_eq!(c.summary, "Shows a secret value.");
assert_eq!(c.source.overlay.as_deref(), Some("x.yaml"));
assert!(svc.index().iter().any(|e| e.id == "az demo show" && e.risk == Risk::High));
```

Reuse the fixture helpers already in that tests module, which build `CommandSchema` and write a dump file. If a helper for writing a cache file is missing, write the dump JSON with `serde_json::to_string(&dump)` to the path the cache module expects (`cache::path_for(...)` or the equivalent, read from `cache.rs`).

- [ ] **Step 3: Run it to verify it fails.** Run: `cargo test --manifest-path src-tauri/Cargo.toml catalog::service`. Expected: FAIL, risk is Low.

- [ ] **Step 4: Implement.** Add a private helper and call it on every path that inserts commands into `entries` (cache and snapshot loads), not only in `refresh`:

```rust
fn load_overlays(&self) -> Vec<(String, overlay::OverlayFile)> {
    // A broken overlay must never block the catalog; overlays are optional by design.
    self.overlay_dir.as_deref().map(overlay::load_dir).transpose().unwrap_or_default().unwrap_or_default()
}
```

Replace the existing inline expression at line ~103 with `self.load_overlays()`. Apply `overlay::apply(&mut dump.commands, &overlays)` before the dump is stored, in the cached and snapshot paths. Applying an overlay twice is idempotent (it only assigns fields), so it doesn't matter whether `refresh` re-applies.

- [ ] **Step 5: Add the risk overrides** to `catalog/overlays/az.yaml`, keeping the file's existing style:

```yaml
  "az keyvault secret show":
    risk: high
  "az role assignment create":
    risk: high
  "az ad sp credential reset":
    risk: high
```

If a key already exists in the file, add `risk: high` under it instead of duplicating the key.

- [ ] **Step 6: Run the Rust tests and clippy.** Run: `cargo test --manifest-path src-tauri/Cargo.toml` and clippy. Expected: all pass.

- [ ] **Step 7: Commit.**

```bash
git add src-tauri/src/catalog/service.rs catalog/overlays/az.yaml
git commit -m "fix(catalog): apply overlays on every load and raise risk for secret show and role grants

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 2: The guardrails module (pure)

**Files:**
- Create: `src-tauri/src/guardrails.rs`
- Modify: `src-tauri/src/lib.rs` (add `pub mod guardrails;`)
- Modify: `src-tauri/src/error.rs`

**Interfaces:**
- Consumes: `catalog::schema::Risk`, `catalog::risk::risk_for_verb`.
- Produces:
  - `pub enum Gate { None, Repeat, TypeName { expected: String, hint: String } }`. It serializes as `{"kind":"none"}`, `{"kind":"repeat"}` or `{"kind":"typeName","expected":"…","hint":"--name"}`.
  - `pub fn gate(risk: Risk, production: bool, argv: &[String], context_name: &str) -> Gate`
  - `pub fn risk_for_argv(argv: &[String]) -> Risk`
  - `AppError::ConfirmationRequired(String)`, whose string is the hint.

- [ ] **Step 1: Add the error variant** to `error.rs`, after `NotFound`:

```rust
    #[error("This is a high-risk command in a production context. Type the {0} to confirm.")]
    ConfirmationRequired(String),
```

- [ ] **Step 2: Write `guardrails.rs` with its tests first.**

```rust
//! Which confirmation a run needs. Pure, so the backend check and the UI prompt share one rule.
use serde::Serialize;

use crate::catalog::risk::risk_for_verb;
use crate::catalog::schema::Risk;

/// Flags whose value names the thing a command acts on, in priority order.
const TARGET_FLAGS: [&str; 7] = ["--name", "-n", "--resource-group", "-g", "--environment", "-env", "--id"];

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Gate {
    None,
    Repeat,
    /// `hint` names where `expected` came from (a flag, or "context name"); it is what an error may show.
    TypeName { expected: String, hint: String },
}

pub fn gate(risk: Risk, production: bool, argv: &[String], context_name: &str) -> Gate {
    if risk != Risk::High {
        return Gate::None;
    }
    if !production {
        return Gate::Repeat;
    }
    match target(argv) {
        Some((flag, value)) => Gate::TypeName { expected: value, hint: flag },
        None => Gate::TypeName { expected: context_name.to_string(), hint: "context name".into() },
    }
}

/// The first TARGET_FLAGS value present in argv, as (flag, value). Handles `--flag value` and `--flag=value`.
fn target(argv: &[String]) -> Option<(String, String)> {
    for flag in TARGET_FLAGS {
        for (i, arg) in argv.iter().enumerate() {
            if arg == flag {
                if let Some(v) = argv.get(i + 1).filter(|v| !v.starts_with('-') || v.len() == 1) {
                    return Some((flag.to_string(), v.clone()));
                }
            } else if let Some(v) = arg.strip_prefix(flag).and_then(|rest| rest.strip_prefix('=')) {
                return Some((flag.to_string(), v.to_string()));
            }
        }
    }
    None
}

/// Risk when no catalog entry is known: the verb heuristic on the last path token.
pub fn risk_for_argv(argv: &[String]) -> Risk {
    argv.iter().skip(1).take_while(|a| !a.starts_with('-')).last().map(|v| risk_for_verb(v)).unwrap_or(Risk::Low)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn v(items: &[&str]) -> Vec<String> {
        items.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn table() {
        let argv = v(&["az", "group", "delete", "--name", "rg-x"]);
        assert_eq!(gate(Risk::Low, false, &argv, "C"), Gate::None);
        assert_eq!(gate(Risk::Low, true, &argv, "C"), Gate::None);
        assert_eq!(gate(Risk::Medium, false, &argv, "C"), Gate::None);
        assert_eq!(gate(Risk::Medium, true, &argv, "C"), Gate::None);
        assert_eq!(gate(Risk::High, false, &argv, "C"), Gate::Repeat);
        assert_eq!(gate(Risk::High, true, &argv, "C"), Gate::TypeName { expected: "rg-x".into(), hint: "--name".into() });
    }

    #[test]
    fn expected_name_follows_flag_priority_and_forms() {
        let t = |a: &[&str]| gate(Risk::High, true, &v(a), "Contoso");
        assert_eq!(t(&["az", "x", "delete", "-g", "rg", "-n", "vm1"]), Gate::TypeName { expected: "vm1".into(), hint: "-n".into() });
        assert_eq!(t(&["az", "group", "delete", "--resource-group=rg-y"]), Gate::TypeName { expected: "rg-y".into(), hint: "--resource-group".into() });
        assert_eq!(t(&["pac", "env", "delete", "-env", "https://c.crm.dynamics.com/"]), Gate::TypeName { expected: "https://c.crm.dynamics.com/".into(), hint: "-env".into() });
        assert_eq!(t(&["az", "x", "delete", "--id", "/subs/1"]), Gate::TypeName { expected: "/subs/1".into(), hint: "--id".into() });
        assert_eq!(t(&["az", "x", "purge", "--yes"]), Gate::TypeName { expected: "Contoso".into(), hint: "context name".into() });
    }

    #[test]
    fn a_flag_without_a_value_is_skipped() {
        assert_eq!(
            gate(Risk::High, true, &v(&["az", "x", "delete", "--name", "--yes"]), "Contoso"),
            Gate::TypeName { expected: "Contoso".into(), hint: "context name".into() }
        );
    }

    #[test]
    fn serializes_for_the_ui() {
        let j = serde_json::to_value(Gate::TypeName { expected: "a".into(), hint: "--name".into() }).unwrap();
        assert_eq!(j, serde_json::json!({"kind": "typeName", "expected": "a", "hint": "--name"}));
        assert_eq!(serde_json::to_value(Gate::Repeat).unwrap(), serde_json::json!({"kind": "repeat"}));
    }

    #[test]
    fn risk_from_argv_uses_the_last_path_token() {
        assert_eq!(risk_for_argv(&v(&["az", "group", "delete", "-n", "x"])), Risk::High);
        assert_eq!(risk_for_argv(&v(&["az", "group", "list"])), Risk::Low);
        assert_eq!(risk_for_argv(&v(&["pac"])), Risk::Low);
    }
}
```

- [ ] **Step 3: Register the module.** Add `pub mod guardrails;` to `lib.rs` in alphabetical order (after `error`).

- [ ] **Step 4: Run the tests and clippy.** Run: `cargo test --manifest-path src-tauri/Cargo.toml guardrails` and clippy. Expected: 5 pass, clippy clean. If clippy flags `.map(|v| risk_for_verb(v))`, use `.map(|v| risk_for_verb(v.as_str()))` or the suggested form.

- [ ] **Step 5: Commit.**

```bash
git add src-tauri/src/guardrails.rs src-tauri/src/lib.rs src-tauri/src/error.rs
git commit -m "feat(guardrails): decide which confirmation a run needs

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 3: ContextStore

**Files:**
- Create: `src-tauri/src/contexts/store.rs`
- Modify: `src-tauri/src/contexts/mod.rs` (add `pub mod store;`)
- Modify: `src-tauri/Cargo.toml` (`uuid = { version = "1", features = ["v4"] }`)

**Interfaces:**
- Consumes: `paths::bridge_home()`, `AppError`.
- Produces:
  - `Context { id, name, production, az_config_dir: Option<PathBuf>, pac_profile: Option<String>, pac_environment: Option<String>, created_at: i64 }`, which serializes camelCase.
  - `ContextPatch { name: Option<String>, production: Option<bool>, pac_profile: Option<String>, pac_environment: Option<String> }`. It deserializes camelCase, and an empty string clears a pac field.
  - `ContextStore::open(path, contexts_root) -> AppResult<Self>`, `ContextStore::in_memory(contexts_root) -> AppResult<Self>`
  - `list() -> AppResult<Vec<Context>>` (Default first, then by `created_at`), `active() -> Context`, `create(name, production) -> AppResult<Context>`, `update(id, ContextPatch) -> AppResult<Context>`, `delete(id) -> AppResult<()>`, `set_active(id) -> AppResult<Context>`
  - `pub fn env_for(ctx: &Context) -> Vec<(String, String)>`
  - `pub const DEFAULT_ID: &str = "default";`

- [ ] **Step 1: Add the dependency.** Add `uuid = { version = "1", features = ["v4"] }` under `[dependencies]` in `src-tauri/Cargo.toml`, keeping the alphabetical order if the file has one.

- [ ] **Step 2: Write `store.rs` with its tests.**

```rust
//! Named places commands run. Each non-default context has its own az config folder, so its
//! az sign-in is separate; Bridge only points az at the folder and never reads what az stores there.
use std::path::{Path, PathBuf};
use std::sync::RwLock;

use serde::{Deserialize, Serialize};
use sqlx::sqlite::{SqliteConnectOptions, SqlitePool, SqlitePoolOptions};
use sqlx::Row;

use crate::error::{poisoned, AppError, AppResult};

pub const DEFAULT_ID: &str = "default";

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Context {
    pub id: String,
    pub name: String,
    pub production: bool,
    pub az_config_dir: Option<PathBuf>,
    pub pac_profile: Option<String>,
    pub pac_environment: Option<String>,
    pub created_at: i64,
}

#[derive(Deserialize, Default, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ContextPatch {
    pub name: Option<String>,
    pub production: Option<bool>,
    /// "" clears.
    pub pac_profile: Option<String>,
    /// "" clears.
    pub pac_environment: Option<String>,
}

pub fn env_for(ctx: &Context) -> Vec<(String, String)> {
    ctx.az_config_dir.as_ref().map(|d| vec![("AZURE_CONFIG_DIR".to_string(), d.to_string_lossy().into_owned())]).unwrap_or_default()
}

fn default_context() -> Context {
    Context {
        id: DEFAULT_ID.into(),
        name: "Default".into(),
        production: false,
        az_config_dir: None,
        pac_profile: None,
        pac_environment: None,
        created_at: 0,
    }
}

fn clean_name(name: &str) -> AppResult<String> {
    let n = name.trim();
    if n.is_empty() || n.chars().count() > 60 {
        return Err(AppError::Invalid("Give the context a name of 1 to 60 characters.".into()));
    }
    Ok(n.to_string())
}

pub struct ContextStore {
    pool: SqlitePool,
    /// `~/.bridge/contexts`. Per-context folders live directly under it.
    root: PathBuf,
    active: RwLock<Context>,
}

impl ContextStore {
    pub async fn open(path: &Path, root: PathBuf) -> AppResult<Self> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let opts = SqliteConnectOptions::new().filename(path).create_if_missing(true);
        let pool = SqlitePoolOptions::new().max_connections(2).connect_with(opts).await?;
        Self::migrate(pool, root).await
    }

    pub async fn in_memory(root: PathBuf) -> AppResult<Self> {
        let pool = SqlitePoolOptions::new().max_connections(1).connect("sqlite::memory:").await?;
        Self::migrate(pool, root).await
    }

    async fn migrate(pool: SqlitePool, root: PathBuf) -> AppResult<Self> {
        sqlx::query(
            "CREATE TABLE IF NOT EXISTS contexts (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                production INTEGER NOT NULL,
                az_config_dir TEXT,
                pac_profile TEXT,
                pac_environment TEXT,
                created_at INTEGER NOT NULL
            )",
        )
        .execute(&pool)
        .await?;
        sqlx::query("CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)").execute(&pool).await?;
        sqlx::query("INSERT OR IGNORE INTO contexts (id, name, production, created_at) VALUES (?, 'Default', 0, 0)")
            .bind(DEFAULT_ID)
            .execute(&pool)
            .await?;
        let store = ContextStore { pool, root, active: RwLock::new(default_context()) };
        let active_id: Option<String> = sqlx::query("SELECT value FROM settings WHERE key = 'active_context_id'")
            .fetch_optional(&store.pool)
            .await?
            .map(|r| r.try_get("value"))
            .transpose()?;
        let active = match active_id {
            Some(id) => store.get(&id).await?.unwrap_or(store.get(DEFAULT_ID).await?.unwrap_or_else(default_context)),
            None => store.get(DEFAULT_ID).await?.unwrap_or_else(default_context),
        };
        *store.active.write().map_err(poisoned)? = active;
        Ok(store)
    }

    fn row(r: &sqlx::sqlite::SqliteRow) -> AppResult<Context> {
        Ok(Context {
            id: r.try_get("id")?,
            name: r.try_get("name")?,
            production: r.try_get::<i64, _>("production")? != 0,
            az_config_dir: r.try_get::<Option<String>, _>("az_config_dir")?.map(PathBuf::from),
            pac_profile: r.try_get("pac_profile")?,
            pac_environment: r.try_get("pac_environment")?,
            created_at: r.try_get("created_at")?,
        })
    }

    async fn get(&self, id: &str) -> AppResult<Option<Context>> {
        let r = sqlx::query("SELECT * FROM contexts WHERE id = ?").bind(id).fetch_optional(&self.pool).await?;
        r.as_ref().map(Self::row).transpose()
    }

    pub async fn list(&self) -> AppResult<Vec<Context>> {
        let rows = sqlx::query("SELECT * FROM contexts ORDER BY (id = 'default') DESC, created_at ASC").fetch_all(&self.pool).await?;
        rows.iter().map(Self::row).collect()
    }

    /// The active context. A poisoned lock falls back to Default, which has no isolation folder.
    pub fn active(&self) -> Context {
        self.active.read().map(|c| c.clone()).unwrap_or_else(|_| default_context())
    }

    async fn name_taken(&self, name: &str, except: &str) -> AppResult<bool> {
        Ok(self.list().await?.iter().any(|c| c.id != except && c.name.eq_ignore_ascii_case(name)))
    }

    pub async fn create(&self, name: &str, production: bool) -> AppResult<Context> {
        let name = clean_name(name)?;
        if self.name_taken(&name, "").await? {
            return Err(AppError::Invalid(format!("A context called '{name}' already exists.")));
        }
        let id = uuid::Uuid::new_v4().to_string();
        let dir = self.root.join(&id).join("az");
        std::fs::create_dir_all(&dir)?;
        let now = crate::catalog::cache::now_ms() as i64;
        sqlx::query("INSERT INTO contexts (id, name, production, az_config_dir, created_at) VALUES (?, ?, ?, ?, ?)")
            .bind(&id)
            .bind(&name)
            .bind(production as i64)
            .bind(dir.to_string_lossy().into_owned())
            .bind(now)
            .execute(&self.pool)
            .await?;
        self.get(&id).await?.ok_or(AppError::NotFound(id))
    }

    pub async fn update(&self, id: &str, patch: ContextPatch) -> AppResult<Context> {
        let mut ctx = self.get(id).await?.ok_or_else(|| AppError::NotFound(id.to_string()))?;
        if let Some(n) = patch.name {
            let n = clean_name(&n)?;
            if self.name_taken(&n, id).await? {
                return Err(AppError::Invalid(format!("A context called '{n}' already exists.")));
            }
            ctx.name = n;
        }
        if let Some(p) = patch.production {
            ctx.production = p;
        }
        if let Some(p) = patch.pac_profile {
            ctx.pac_profile = Some(p).filter(|s| !s.trim().is_empty());
        }
        if let Some(e) = patch.pac_environment {
            ctx.pac_environment = Some(e.trim().to_string()).filter(|s| !s.is_empty());
        }
        sqlx::query("UPDATE contexts SET name = ?, production = ?, pac_profile = ?, pac_environment = ? WHERE id = ?")
            .bind(&ctx.name)
            .bind(ctx.production as i64)
            .bind(&ctx.pac_profile)
            .bind(&ctx.pac_environment)
            .bind(id)
            .execute(&self.pool)
            .await?;
        let mut active = self.active.write().map_err(poisoned)?;
        if active.id == ctx.id {
            *active = ctx.clone();
        }
        Ok(ctx)
    }

    pub async fn delete(&self, id: &str) -> AppResult<()> {
        if id == DEFAULT_ID {
            return Err(AppError::Invalid("The Default context can't be deleted.".into()));
        }
        let ctx = self.get(id).await?.ok_or_else(|| AppError::NotFound(id.to_string()))?;
        sqlx::query("DELETE FROM contexts WHERE id = ?").bind(id).execute(&self.pool).await?;
        if let Some(dir) = ctx.az_config_dir.as_deref().and_then(Path::parent) {
            if is_under(dir, &self.root) {
                let _ = std::fs::remove_dir_all(dir);
            }
        }
        if self.active().id == id {
            self.set_active(DEFAULT_ID).await?;
        }
        Ok(())
    }

    pub async fn set_active(&self, id: &str) -> AppResult<Context> {
        let ctx = self.get(id).await?.ok_or_else(|| AppError::NotFound(id.to_string()))?;
        sqlx::query("INSERT INTO settings (key, value) VALUES ('active_context_id', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
            .bind(id)
            .execute(&self.pool)
            .await?;
        *self.active.write().map_err(poisoned)? = ctx.clone();
        Ok(ctx)
    }
}

/// True only when `dir` resolves to a strict child of `root`. A path that can't be resolved is
/// treated as outside, so a bad row can never make Bridge delete an arbitrary folder.
fn is_under(dir: &Path, root: &Path) -> bool {
    match (dir.canonicalize(), root.canonicalize()) {
        (Ok(d), Ok(r)) => d != r && d.starts_with(&r),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn root() -> PathBuf {
        let d = std::env::temp_dir().join(format!("bridge-ctx-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[tokio::test]
    async fn starts_with_default_active_and_no_env() {
        let s = ContextStore::in_memory(root()).await.unwrap();
        let a = s.active();
        assert_eq!((a.id.as_str(), a.name.as_str(), a.production), (DEFAULT_ID, "Default", false));
        assert!(env_for(&a).is_empty());
        assert_eq!(s.list().await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn create_makes_an_isolated_folder_and_env() {
        let r = root();
        let s = ContextStore::in_memory(r.clone()).await.unwrap();
        let c = s.create("  Contoso  ", true).await.unwrap();
        assert_eq!((c.name.as_str(), c.production), ("Contoso", true));
        let dir = c.az_config_dir.clone().unwrap();
        assert!(dir.is_dir() && dir.starts_with(&r));
        assert_eq!(env_for(&c), vec![("AZURE_CONFIG_DIR".to_string(), dir.to_string_lossy().into_owned())]);
        assert_eq!(s.list().await.unwrap()[0].id, DEFAULT_ID);
    }

    #[tokio::test]
    async fn names_are_validated_and_unique_ignoring_case() {
        let s = ContextStore::in_memory(root()).await.unwrap();
        assert!(s.create("", false).await.is_err());
        assert!(s.create(&"x".repeat(61), false).await.is_err());
        s.create("Contoso", false).await.unwrap();
        assert!(s.create("contoso", false).await.is_err());
        assert!(s.create("default", false).await.is_err());
    }

    #[tokio::test]
    async fn update_patches_and_clears_and_refreshes_active() {
        let s = ContextStore::in_memory(root()).await.unwrap();
        let c = s.create("Contoso", false).await.unwrap();
        s.set_active(&c.id).await.unwrap();
        let u = s
            .update(&c.id, ContextPatch { production: Some(true), pac_profile: Some("prod".into()), pac_environment: Some(" https://c.crm.dynamics.com/ ".into()), ..Default::default() })
            .await
            .unwrap();
        assert!(u.production);
        assert_eq!(u.pac_environment.as_deref(), Some("https://c.crm.dynamics.com/"));
        assert!(s.active().production);
        let cleared = s.update(&c.id, ContextPatch { pac_profile: Some(String::new()), ..Default::default() }).await.unwrap();
        assert_eq!(cleared.pac_profile, None);
    }

    #[tokio::test]
    async fn delete_removes_folder_falls_back_to_default_and_protects_default() {
        let s = ContextStore::in_memory(root()).await.unwrap();
        let c = s.create("Contoso", false).await.unwrap();
        let ctx_dir = c.az_config_dir.clone().unwrap().parent().unwrap().to_path_buf();
        s.set_active(&c.id).await.unwrap();
        s.delete(&c.id).await.unwrap();
        assert!(!ctx_dir.exists());
        assert_eq!(s.active().id, DEFAULT_ID);
        assert!(s.delete(DEFAULT_ID).await.is_err());
    }

    #[test]
    fn is_under_rejects_outside_and_root_itself() {
        let r = root();
        let inside = r.join("abc");
        std::fs::create_dir_all(&inside).unwrap();
        assert!(is_under(&inside, &r));
        assert!(!is_under(&r, &r));
        assert!(!is_under(&std::env::temp_dir(), &r));
        assert!(!is_under(&r.join("missing"), &r));
    }

    #[tokio::test]
    async fn active_context_survives_reopen() {
        let r = root();
        let db = r.join("t.db");
        let id = {
            let s = ContextStore::open(&db, r.join("contexts")).await.unwrap();
            let c = s.create("Contoso", true).await.unwrap();
            s.set_active(&c.id).await.unwrap();
            c.id
        };
        let s = ContextStore::open(&db, r.join("contexts")).await.unwrap();
        assert_eq!(s.active().id, id);
    }
}
```

- [ ] **Step 3: Register the module.** Add `pub mod store;` to `contexts/mod.rs` after `pub mod pac;`.

- [ ] **Step 4: Run the tests and clippy.** Run: `cargo test --manifest-path src-tauri/Cargo.toml contexts::store` and clippy. Expected: 7 pass. In `create`, `root` may not exist yet; `create_dir_all` handles that. `catalog::cache::now_ms` already exists (`ipc.rs` uses it).

- [ ] **Step 5: Commit.**

```bash
git add src-tauri/Cargo.toml src-tauri/Cargo.lock src-tauri/src/contexts/store.rs src-tauri/src/contexts/mod.rs
git commit -m "feat(contexts): store named contexts with per-context az folders

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 4: Backend wiring (IPC, runner, enforcement, environment type)

**Files:**
- Modify: `src-tauri/src/runner/mod.rs`, `src-tauri/src/ipc.rs`, `src-tauri/src/lib.rs`, `src-tauri/src/contexts/pac.rs`
- Create: `tests/fixtures/contexts/pac-admin-list.txt`

**Interfaces:**
- Consumes: `guardrails::{gate, risk_for_argv, Gate}`, `contexts::store::{ContextStore, Context, ContextPatch, env_for, DEFAULT_ID}`.
- Produces these Tauri commands. JS calls them with camelCase arg names, which Tauri maps to snake_case.
  - `run_command(runId, commandId, argv, cols, rows, confirmation: Option<String>)`, which may now return `ConfirmationRequired`.
  - `run_gate(commandId: Option<String>, argv) -> Gate`
  - `list_contexts() -> Vec<Context>`, `active_context() -> Context`, `create_context(name, production) -> Context`, `update_context(id, patch: ContextPatch) -> Context`, `delete_context(id)`
  - `switch_context(id) -> Context`, which emits `context://switched` with the `Context` payload
  - `environment_type(url) -> Option<String>`
  - `AppState.store: Arc<ContextStore>`
  - Runner: `start_shell(cols, rows, env, on_data, on_exit)`, `stop_shell() -> AppResult<()>`, `is_running() -> bool`.

- [ ] **Step 1: Runner changes (TDD).** Add to the runner `tests` module:

```rust
    #[test]
    fn is_running_tracks_live_runs() {
        let runner = Runner::new();
        assert!(!runner.is_running());
        let ping = Launcher { program: PathBuf::from(r"C:\Windows\System32\PING.EXE"), prefix_args: vec![], env: vec![] };
        let (out_tx, out_rx) = channel();
        let (exit_tx, exit_rx) = channel();
        runner.start_run("r3", &ping, &["-n".into(), "30".into(), "127.0.0.1".into()], 80, 24, move |d| { let _ = out_tx.send(d); }, move |c| { let _ = exit_tx.send(c); }).unwrap();
        assert!(runner.is_running());
        let reply = |s: &str| runner.write("r3", s).unwrap();
        let _ = pump(&out_rx, &exit_rx, &reply, &|o| o.contains("Reply from"), Duration::from_secs(10));
        runner.cancel("r3").unwrap();
        let (_, exited) = pump(&out_rx, &exit_rx, &reply, &|_| false, Duration::from_secs(8));
        assert!(exited.is_some());
        assert!(!runner.is_running());
    }
```

Change the existing `start_shell_twice_keeps_one_session` calls to pass `vec![]` as the new `env` argument. Then end that test with a `stop_shell` check instead of typing `exit`. Keep the `exit` path too; add after it:

```rust
        // stop_shell ends a running session; the exit callback fires (the UI restarts it).
        let (out3_tx, out3_rx) = channel();
        let (exit3_tx, exit3_rx) = channel();
        runner.start_shell(80, 24, vec![], move |d| { let _ = out3_tx.send(d); }, move || { let _ = exit3_tx.send(()); }).unwrap();
        let reply3 = |s: &str| runner.shell_write(s).unwrap();
        let _ = pump(&out3_rx, &exit3_rx, &reply3, &|o| o.contains("PS "), Duration::from_secs(20));
        runner.stop_shell().unwrap();
        let (_, exited) = pump(&out3_rx, &exit3_rx, &reply3, &|_| false, Duration::from_secs(10));
        assert!(exited.is_some(), "stop_shell did not end the session");
```

Implement:

```rust
    pub fn is_running(&self) -> bool {
        self.runs.lock().map(|r| !r.is_empty()).unwrap_or(true)
    }

    /// Ends the embedded PowerShell (used when the context changes). Its exit callback fires,
    /// and the UI's restarter starts a fresh one with the new context's environment.
    pub fn stop_shell(&self) -> AppResult<()> {
        if let Some(h) = self.shell.lock().map_err(poisoned)?.as_mut() {
            h.killer.kill().map_err(pty_err)?;
        }
        Ok(())
    }
```

`start_shell` gains `env: Vec<(String, String)>` after `rows` and builds the launcher with `env`. `is_running` returns `true` on a poisoned lock, so a switch is refused rather than allowed blindly. Check `PtyHandle.killer`'s type in `pty.rs`: if `kill()` returns `io::Result`, use `?` directly, since `AppError: From<io::Error>`.

- [ ] **Step 2: The pac admin type parser (TDD).** Create the fixture `tests/fixtures/contexts/pac-admin-list.txt`. This is synthetic, shaped like `pac admin list` table output; the column order is taken from pac 2.13.1. If a signed-in pac is available, replace it with real output and keep the two rows' URLs/types.

```
Connected as ines.okafor@northwindtraders.com

Active Environment                 Environment ID                       Environment Url                          Type       Organization ID
       Northwind (default)         00000000-0000-0000-0000-000000000001 https://northwind.crm.dynamics.com/      Default    00000000-0000-0000-0000-0000000000a1
*      Northwind Prod              00000000-0000-0000-0000-000000000002 https://northwind-prod.crm.dynamics.com/ Production 00000000-0000-0000-0000-0000000000a2
       Northwind Dev               00000000-0000-0000-0000-000000000003 https://northwind-dev.crm.dynamics.com/  Sandbox    00000000-0000-0000-0000-0000000000a3
```

Add to `pac.rs`:

```rust
/// (environment URL, type) pairs from `pac admin list`. Columns are found from the header, so
/// extra or reordered columns don't break it; a header without "Environment Url" and "Type" yields nothing.
pub fn parse_admin_types(text: &str) -> Vec<(String, String)> {
    let mut lines = text.lines().skip_while(|l| !l.contains("Environment Url"));
    let Some(header) = lines.next() else { return vec![] };
    let (Some(url_at), Some(type_at)) = (header.find("Environment Url"), header.find("Type")) else { return vec![] };
    let next_col = |from: usize| {
        // Start of the next header word after `from`'s column name.
        header[from..].find("  ").and_then(|gap| header[from + gap..].find(|c: char| c != ' ').map(|w| from + gap + w)).unwrap_or(usize::MAX)
    };
    let (url_end, type_end) = (next_col(url_at), next_col(type_at));
    let cell = |l: &str, a: usize, b: usize| l.get(a.min(l.len())..b.min(l.len())).map(str::trim).unwrap_or("").to_string();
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
```

Tests in `pac.rs`:

```rust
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
```

- [ ] **Step 3: Wire AppState and lib.rs.** In `AppState`, add `pub store: Arc<crate::contexts::store::ContextStore>,`. In `lib.rs` setup, after opening history:

```rust
            let store = Arc::new(tauri::async_runtime::block_on(open_contexts(&paths::bridge_home()))?);
```

with:

```rust
/// Contexts share history.db. If it can't be opened, Bridge still starts with only Default, in memory.
async fn open_contexts(home: &std::path::Path) -> error::AppResult<contexts::store::ContextStore> {
    let root = home.join("contexts");
    match contexts::store::ContextStore::open(&home.join("history.db"), root.clone()).await {
        Ok(s) => Ok(s),
        Err(err) => {
            eprintln!("Contexts could not be opened, so this session only has Default: {err}");
            contexts::store::ContextStore::in_memory(root).await
        }
    }
}
```

Register the new commands in `generate_handler!`: `ipc::run_gate, ipc::list_contexts, ipc::active_context, ipc::create_context, ipc::update_context, ipc::delete_context, ipc::switch_context, ipc::environment_type`.

- [ ] **Step 4: Context-aware launchers in `ipc.rs`.** Replace `launcher_for` so that every az/pac launcher used by Bridge carries the active context's env:

```rust
fn launcher_for(state: &AppState, cli: Cli) -> AppResult<crate::catalog::adapter::Launcher> {
    let mut l = state.catalog.launcher(cli).ok_or_else(|| AppError::CliMissing(cli.program().into()))?;
    l.env.extend(crate::contexts::store::env_for(&state.store.active()));
    Ok(l)
}
```

Use `launcher_for` in `run_command` (replacing its inline `state.catalog.launcher(cli)`). In `get_context`, map both optional launchers through the same env extension:

```rust
    let env = crate::contexts::store::env_for(&state.store.active());
    let with_env = |l: Option<crate::catalog::adapter::Launcher>| l.map(|mut l| { l.env.extend(env.clone()); l });
    let az = with_env(state.catalog.launcher(Cli::Az));
    let pac = with_env(state.catalog.launcher(Cli::Pac));
```

In `shell_start`, pass `crate::contexts::store::env_for(&state.store.active())` as the new `env` argument.

- [ ] **Step 5: Enforcement in `run_command` (TDD via a pure helper).** Add a pure function, tested without a PTY:

```rust
/// The confirmation check `run_command` applies before spawning. `Repeat` is a UI step only:
/// a second click proves nothing to the backend.
pub fn check_confirmation(gate: &crate::guardrails::Gate, confirmation: Option<&str>) -> AppResult<()> {
    match gate {
        crate::guardrails::Gate::TypeName { expected, hint } if confirmation != Some(expected.as_str()) => {
            Err(AppError::ConfirmationRequired(hint.clone()))
        }
        _ => Ok(()),
    }
}

fn gate_for(state: &AppState, command_id: Option<&str>, argv: &[String]) -> crate::guardrails::Gate {
    let risk = command_id.and_then(|id| state.catalog.command(id)).map(|c| c.risk).unwrap_or_else(|| crate::guardrails::risk_for_argv(argv));
    let ctx = state.store.active();
    crate::guardrails::gate(risk, ctx.production, argv, &ctx.name)
}
```

Tests in the `ipc` tests module:

```rust
    #[test]
    fn typed_name_must_match_exactly() {
        use crate::guardrails::Gate;
        let g = Gate::TypeName { expected: "rg-x".into(), hint: "--resource-group".into() };
        assert!(check_confirmation(&g, Some("rg-x")).is_ok());
        for wrong in [None, Some("RG-X"), Some("rg-x "), Some("")] {
            let err = check_confirmation(&g, wrong).unwrap_err().to_string();
            assert!(err.contains("--resource-group") && !err.contains("rg-x"), "{err}");
        }
        assert!(check_confirmation(&Gate::Repeat, None).is_ok());
        assert!(check_confirmation(&Gate::None, None).is_ok());
    }
```

In `run_command`, add the parameter `confirmation: Option<String>` (last), and as its first step after resolving `cli`:

```rust
    check_confirmation(&gate_for(&state, command_id.as_deref(), &argv), confirmation.as_deref())?;
```

A refused run is not recorded in history (nothing ran).

- [ ] **Step 6: Record the context in history.** In `run_command`, build the context JSON from the probe snapshot plus the active context:

```rust
    let ctx = state.store.active();
    let mut context = state.contexts.snapshot();
    if let Some(obj) = context.as_object_mut() {
        obj.insert("contextId".into(), ctx.id.clone().into());
        obj.insert("contextName".into(), ctx.name.clone().into());
        obj.insert("production".into(), ctx.production.into());
    }
```

and pass `context` to `build_entry` instead of `state.contexts.snapshot()`.

- [ ] **Step 7: The new commands.**

```rust
#[tauri::command]
pub fn run_gate(state: State<'_, AppState>, command_id: Option<String>, argv: Vec<String>) -> crate::guardrails::Gate {
    gate_for(&state, command_id.as_deref(), &argv)
}

use crate::contexts::store::{Context, ContextPatch};

#[tauri::command]
pub async fn list_contexts(state: State<'_, AppState>) -> AppResult<Vec<Context>> {
    state.store.list().await
}

#[tauri::command]
pub fn active_context(state: State<'_, AppState>) -> Context {
    state.store.active()
}

#[tauri::command]
pub async fn create_context(state: State<'_, AppState>, name: String, production: bool) -> AppResult<Context> {
    state.store.create(&name, production).await
}

#[tauri::command]
pub async fn update_context(state: State<'_, AppState>, id: String, patch: ContextPatch) -> AppResult<Context> {
    state.store.update(&id, patch).await
}

#[tauri::command]
pub async fn delete_context(app: AppHandle, state: State<'_, AppState>, id: String) -> AppResult<()> {
    let was_active = state.store.active().id == id;
    if was_active && state.runner.is_running() {
        return Err(AppError::Invalid("Wait for the current run to finish.".into()));
    }
    state.store.delete(&id).await?;
    if was_active {
        after_switch(&app, &state).await;
    }
    Ok(())
}

#[tauri::command]
pub async fn switch_context(app: AppHandle, state: State<'_, AppState>, id: String) -> AppResult<Context> {
    if state.runner.is_running() {
        return Err(AppError::Invalid("Wait for the current run to finish.".into()));
    }
    state.store.set_active(&id).await?;
    Ok(after_switch(&app, &state).await)
}

/// Points pac at the context's profile (best effort: a missing profile is reported by the pac
/// segment, not here), restarts the shell so it inherits the new env, and tells the UI.
async fn after_switch(app: &AppHandle, state: &AppState) -> Context {
    let ctx = state.store.active();
    if let (Some(profile), Ok(l)) = (ctx.pac_profile.clone(), launcher_for(state, Cli::Pac)) {
        let _ = blocking(move || {
            let found = contexts::pac::profiles(&l)?.into_iter().find(|p| p.name.as_deref() == Some(profile.as_str()));
            match found {
                Some(p) => contexts::pac::select_profile(&l, p.index),
                None => Ok(()),
            }
        })
        .await;
    }
    let _ = state.runner.stop_shell();
    let _ = app.emit("context://switched", ctx.clone());
    ctx
}

#[tauri::command]
pub async fn environment_type(state: State<'_, AppState>, url: String) -> AppResult<Option<String>> {
    let Ok(l) = launcher_for(&state, Cli::Pac) else { return Ok(None) };
    blocking(move || Ok(contexts::pac::environment_type(&l, &url))).await
}
```

`AppState` holds the `Arc`s, and `after_switch` takes `&AppState`. If the borrow checker rejects calling it with `&state` (a `State<'_, AppState>`), pass `&*state`.

- [ ] **Step 8: Run everything.** Run `cargo test` and clippy. Expected: all pass, including the updated runner tests.

- [ ] **Step 9: Commit.**

```bash
git add src-tauri tests/fixtures/contexts/pac-admin-list.txt
git commit -m "feat(contexts): run az, pac and the shell in the active context and enforce PROD confirmation

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 5: Frontend lib (types, IPC, store, what-if)

**Files:**
- Modify: `src/lib/schema.ts`, `src/lib/ipc.ts`, `src/lib/store.ts`, `src/features/terminal/runInTerminal.ts`
- Create: `src/lib/whatif.ts`, `src/lib/whatif.test.ts`
- Test: `src/lib/store.test.ts`, `src/features/terminal/runInTerminal.test.ts`

**Interfaces:**
- Produces (TS):

```ts
export type Context = {
  id: string; name: string; production: boolean; azConfigDir: string | null;
  pacProfile: string | null; pacEnvironment: string | null; createdAt: number;
};
export type ContextPatch = { name?: string; production?: boolean; pacProfile?: string; pacEnvironment?: string };
export type Gate = { kind: "none" } | { kind: "repeat" } | { kind: "typeName"; expected: string; hint: string };
export type EnvironmentType = "production" | "sandbox" | "developer" | "trial" | "default";
```

  - `ipc.runCommand(runId, commandId, argv, cols, rows, confirmation: string | null = null)`
  - `ipc.runGate(commandId, argv)`, `ipc.listContexts()`, `ipc.activeContext()`, `ipc.createContext(name, production)`, `ipc.updateContext(id, patch)`, `ipc.deleteContext(id)`, `ipc.switchContext(id)`
  - `ipc.environmentType(url): Promise<EnvironmentType | null>`
  - `events.onContextSwitched(cb: (c: Context) => void)`
  - Store: `activeContext: Context | null`, `setActiveContext(c)`, `confirm: Confirm | null`, `setConfirm(c)`, where

```ts
export type Confirm =
  | { kind: "repeat"; argv: string[]; until: number }
  | { kind: "typeName"; argv: string[]; display: string; commandId: string | null; expected: string; hint: string };
```

  - `runInTerminal(argv, display, { commandId?, afterExit?, confirmation? })`
  - `whatIfFor(commandId: string): string | null`, `whatIfArgv(argv: string[]): string[]`

- [ ] **Step 1: Types.** Append the four types above to `src/lib/schema.ts`, under a `// Mirror of src-tauri/src/contexts/store.rs and guardrails.rs.` comment.

- [ ] **Step 2: IPC wrappers.** In `ipc.ts`, change `runCommand` and add the new wrappers:

```ts
  runCommand: (runId: string, commandId: string | null, argv: string[], cols: number, rows: number, confirmation: string | null = null) =>
    invoke<void>("run_command", { runId, commandId, argv, cols, rows, confirmation }),
  runGate: (commandId: string | null, argv: string[]) => invoke<Gate>("run_gate", { commandId, argv }),

  listContexts: () => invoke<Context[]>("list_contexts"),
  activeContext: () => invoke<Context>("active_context"),
  createContext: (name: string, production: boolean) => invoke<Context>("create_context", { name, production }),
  updateContext: (id: string, patch: ContextPatch) => invoke<Context>("update_context", { id, patch }),
  deleteContext: (id: string) => invoke<void>("delete_context", { id }),
  switchContext: (id: string) => invoke<Context>("switch_context", { id }),
  environmentType: (url: string) => invoke<EnvironmentType | null>("environment_type", { url }),
```

and in `events`:

```ts
  onContextSwitched: (cb: (c: Context) => void): Promise<Unlisten> => listen<Context>("context://switched", (e) => cb(e.payload)),
```

- [ ] **Step 3: `whatif.ts` (TDD).** Test `src/lib/whatif.test.ts`:

```ts
import { whatIfArgv, whatIfFor } from "./whatif";

test("maps the four deployment creates and nothing else", () => {
  expect(whatIfFor("az deployment group create")).toBe("az deployment group what-if");
  expect(whatIfFor("az deployment sub create")).toBe("az deployment sub what-if");
  expect(whatIfFor("az deployment mg create")).toBe("az deployment mg what-if");
  expect(whatIfFor("az deployment tenant create")).toBe("az deployment tenant what-if");
  expect(whatIfFor("az group create")).toBeNull();
});

test("swaps only the create path token", () => {
  expect(whatIfArgv(["az", "deployment", "group", "create", "-g", "rg", "--name", "create"])).toEqual(
    ["az", "deployment", "group", "what-if", "-g", "rg", "--name", "create"],
  );
});
```

Implementation:

```ts
/** Commands with a native preview. A fixed list: only az deployments have one. */
const WHAT_IF: Record<string, string> = {
  "az deployment group create": "az deployment group what-if",
  "az deployment sub create": "az deployment sub what-if",
  "az deployment mg create": "az deployment mg what-if",
  "az deployment tenant create": "az deployment tenant what-if",
};

export function whatIfFor(commandId: string): string | null {
  return WHAT_IF[commandId] ?? null;
}

/** The same argv with the path's `create` (index 3: az deployment <scope> create) swapped for `what-if`. */
export function whatIfArgv(argv: string[]): string[] {
  return argv.map((a, i) => (i === 3 && a === "create" ? "what-if" : a));
}
```

- [ ] **Step 4: Store (TDD).** Add these tests to `store.test.ts`, reusing its existing helpers for building a `CommandSchema`:

```ts
test("pac --environment starts as the active context's environment", () => {
  useBridge.getState().setActiveContext({ id: "c", name: "Contoso", production: true, azConfigDir: "x", pacProfile: null, pacEnvironment: "https://c.crm.dynamics.com/", createdAt: 1 });
  useBridge.getState().selectCommand(pacCommandWith("--environment"));
  expect(useBridge.getState().values["--environment"]).toBe("https://c.crm.dynamics.com/");
});

test("explicit values (history re-run, examples) are never overridden by the context", () => {
  useBridge.getState().setActiveContext({ id: "c", name: "C", production: false, azConfigDir: null, pacProfile: null, pacEnvironment: "https://c.crm.dynamics.com/", createdAt: 1 });
  useBridge.getState().selectCommand(pacCommandWith("--environment"), { "--environment": "https://other/" });
  expect(useBridge.getState().values["--environment"]).toBe("https://other/");
});

test("az commands are not pre-filled", () => {
  useBridge.getState().setActiveContext({ id: "c", name: "C", production: false, azConfigDir: null, pacProfile: null, pacEnvironment: "https://c/", createdAt: 1 });
  useBridge.getState().selectCommand(azCommandWith("--environment"));
  expect(useBridge.getState().values["--environment"]).toBeUndefined();
});

test("selecting another command clears a pending confirmation", () => {
  useBridge.getState().setConfirm({ kind: "repeat", argv: ["az"], until: Date.now() + 5000 });
  useBridge.getState().selectCommand(azCommandWith("--name"));
  expect(useBridge.getState().confirm).toBeNull();
});
```

`pacCommandWith(name)` and `azCommandWith(name)` are small local helpers that return a minimal `CommandSchema` with `cli` set and one string param `name`. Write them in the test file if no helper exists.

Implementation in `store.ts`: add `activeContext: null`, `confirm: null`, `setActiveContext: (activeContext) => set({ activeContext })` and `setConfirm: (confirm) => set({ confirm })`. Change `selectCommand` to:

```ts
  selectCommand: (command, values) =>
    set((s) => ({ command, values: values ?? withContext(defaults(command), command, s.activeContext), paletteOpen: false, confirm: null })),
```

with:

```ts
/** A pac command's --environment starts as the context's environment: visible and editable, never hidden. */
function withContext(values: FormValues, command: CommandSchema, ctx: Context | null): FormValues {
  const env = ctx?.pacEnvironment;
  if (command.cli !== "pac" || !env || !command.params.some((p) => p.name === "--environment")) return values;
  return { ...values, "--environment": env };
}
```

`clearCommand` also resets `confirm: null`.

- [ ] **Step 5: runInTerminal.** Add `confirmation?: string | null` to `opts` and pass `opts.confirmation ?? null` as the sixth argument of `ipc.runCommand`. Update `runInTerminal.test.ts` so the mock's expected call includes the trailing `null`, and add one test showing that a passed confirmation reaches `ipc.runCommand`.

- [ ] **Step 6: Run the checks.** Run: `pnpm test`, `pnpm lint`, `pnpm typecheck`. Expected: all pass.

- [ ] **Step 7: Commit.**

```bash
git add src/lib src/features/terminal/runInTerminal.ts src/features/terminal/runInTerminal.test.ts
git commit -m "feat(ui): context and gate types, IPC, environment pre-fill and what-if mapping

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 6: Context switcher and dialog

**Files:**
- Create: `src/features/contexts/ContextSwitcher.tsx`, `src/features/contexts/ContextDialog.tsx`, `src/features/contexts/ContextSwitcher.test.tsx`
- Modify: `src/features/contexts/ContextBar.tsx`, `src/features/terminal/TerminalPane.tsx`, `src/App.tsx`
- Check `package.json` for `@radix-ui/react-dropdown-menu` and `@radix-ui/react-dialog`. The palette uses `Dialog`. If the dropdown package is missing, run `pnpm add @radix-ui/react-dropdown-menu`, matching the major version of the other Radix packages.

**Interfaces:**
- Consumes: the Task 5 IPC and store. The existing `segmentClass` and `popoverClass` from `./styles`.
- Produces: `<ContextSwitcher />`, rendered first in `ContextBar`, and `<ContextDialog mode="new" | "edit" context? open onOpenChange />`.

Behaviour (from the spec, section 1, "Context bar"):
- `useQuery(["contexts"], ipc.listContexts)` and `useQuery(["activeContext"], ipc.activeContext)`. Whenever the active context data changes, call `useBridge.getState().setActiveContext(data)`.
- **Trigger:** `aria-label={\`Context: ${name}${production ? ", production" : ""}\`}`. It shows the context name, plus when production a badge `<span className="rounded-ctl bg-danger px-1.5 text-[11px] font-semibold tracking-wide text-on-danger">PROD</span>`.
  - Use the existing token for text on danger. If `text-on-danger` doesn't exist, check `src/styles` for the token names and use the danger foreground pair that meets AA; add a token only if none exists, in the same file as the other tokens.
  - Trigger icon: `Stack` from Phosphor.
- **Disabled while a run is in progress** (`useBridge((s) => s.run?.status === "running")`), with `title="Wait for the current run to finish"`.
- **Menu** (Radix DropdownMenu, `popoverClass` styling):
  - One item per context, with a `Check` icon on the active one and a PROD tag on production ones.
  - A separator, then "New context…" and "Edit '<name>'…".
  - Selecting a context calls `ipc.switchContext(id)`, then invalidates `["contexts"]`, `["activeContext"]`, `["context"]`, `["subscriptions"]` and `["pacProfiles"]` (whatever query keys `AzSegment`/`PacSegment` use; read them). Errors show inline in the menu as `text-danger`.
- **Dialog** (Radix Dialog, focus trapped, Esc closes):
  - Fields: Name (required, label "Name"), and a checkbox "Production" with help text "High-risk commands will ask you to type the resource name."
  - In `edit` mode only:
    - A pac profile `<select>` labelled "pac profile `pac auth select`", with options from `ipc.listPacProfiles()` (value = profile name, plus a "None" option).
    - An input labelled "Environment `--environment`".
  - Save calls `createContext` or `updateContext` and invalidates the queries. A new context does not switch automatically; the dialog's footer note says "Switch to it from the context menu, then sign in."
  - **Production hint:** when `edit` mode has a non-empty environment and the Production box is unticked, call `ipc.environmentType(env)` (debounced 400 ms, or on blur). If it returns `"production"`, show:
    `<p role="status">This environment is a Production type. Mark this context as production? <button>Mark as production</button></p>`.
    The button ticks the checkbox; nothing else does.
  - **Delete** (edit mode, not Default): a secondary "Delete context" button reveals an inline confirm, "Delete '<name>' and its Azure sign-in folder? [Delete] [Cancel]". Delete calls `ipc.deleteContext(id)`, closes the dialog and invalidates the queries.
- **Terminal notice:** in `TerminalPane`, subscribe to `events.onContextSwitched((c) => term.write(\`\r\n\x1b[2mSwitched to ${c.name}. Restarting PowerShell…\x1b[0m\r\n\`))`.
- **App:** in `App.tsx`'s events effect, on `onContextSwitched`, invalidate `["context"]` and `["activeContext"]`, so a delete-driven fallback to Default updates the bar too.

- [ ] **Step 1: Write `ContextSwitcher.test.tsx`.** Mock `../../lib/ipc` the way `ContextBar.test.tsx` does. Tests:
  1. It renders the active name and, when `production: true`, the PROD badge. The trigger's accessible name includes ", production".
  2. Picking another context calls `ipc.switchContext` with its id.
  3. The trigger is disabled while `useBridge.setState({ run: { status: "running", … } })`.
  4. In the edit dialog, typing an environment with `environmentType` mocked to resolve `"production"` shows the hint; clicking "Mark as production" ticks the checkbox; `updateContext` hasn't been called until Save.
  5. With `environmentType` resolving `"sandbox"`, no hint appears.
  6. Delete asks for the inline confirmation before calling `deleteContext`.

  Use `vi.useFakeTimers({ shouldAdvanceTime: true })` if you debounce.

- [ ] **Step 2: Run them to verify they fail.** Run: `pnpm test src/features/contexts`. Expected: FAIL, the modules are missing.

- [ ] **Step 3: Implement** `ContextSwitcher.tsx` and `ContextDialog.tsx` to the behaviour above. Mount `<ContextSwitcher />` first in `ContextBar`, followed by `<span className="h-4 w-px bg-line" aria-hidden />`. The switcher renders outside the `context.data &&` guard, because it has its own queries.

- [ ] **Step 4: Run the checks.** Run: `pnpm test`, `pnpm lint`, `pnpm typecheck`. Expected: all pass, and the existing `ContextBar.test.tsx` still passes. Add `listContexts`/`activeContext` to its ipc mock if the switcher now renders inside it.

- [ ] **Step 5: Commit.**

```bash
git add src package.json pnpm-lock.yaml
git commit -m "feat(contexts): context switcher with PROD badge, edit dialog and production hint

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 7: Risk tags, confirmation and what-if in the form

**Files:**
- Create: `src/features/guardrails/RiskTag.tsx`, `src/features/guardrails/ConfirmDialog.tsx`, `src/features/guardrails/guardrails.test.tsx`
- Modify: `src/features/form/CommandForm.tsx`, `src/features/palette/Palette.tsx`, `src/App.tsx` (mount `<ConfirmDialog />` once)
- Test: `src/features/form/CommandForm.test.tsx`

**Interfaces:**
- Consumes: `ipc.runGate`, the store's `confirm`/`setConfirm`/`activeContext`, `runInTerminal(…, { confirmation })`, `whatIfFor`/`whatIfArgv`, the existing `Preview` component.
- Produces: `RiskTag({ risk })`, `ConfirmDialog()`, and `runCurrentCommand(): Promise<void>` (now async; App's Ctrl+Enter handler calls it with `void`).

- [ ] **Step 1: `RiskTag.tsx`.**

```tsx
import type { Risk } from "../../lib/schema";

/** Nothing for low risk; amber for medium, red for high. Text, not colour alone, carries the meaning. */
export function RiskTag({ risk }: { risk: Risk }) {
  if (risk === "low") return null;
  return (
    <span className={`shrink-0 font-sans text-[12px] ${risk === "high" ? "text-danger" : "text-warn"}`}>
      {risk === "high" ? "High risk" : "Medium risk"}
    </span>
  );
}
```

Palette: render `<RiskTag risk={item.entry.risk} />` right after the preview tag in command rows (Palette.tsx ~line 178). Form header: render it in the `<p className="mt-1 font-mono …">` line after the status tags, inside `<span className="ml-2">`.

- [ ] **Step 2: Gate-aware `runCurrentCommand`.** Replace the function in `CommandForm.tsx`:

```ts
const REPEAT_MS = 5000;

/** Only called from an explicit Run press or Ctrl+Enter. Never from selection or history. */
export async function runCurrentCommand(): Promise<void> {
  const { command, values, run, paletteOpen, confirm, setConfirm } = useBridge.getState();
  // While the palette is open the form's preview is hidden behind the modal; never run unseen.
  if (!command || paletteOpen || run?.status === "running") return;
  if (Object.keys(validate(command, values)).length) return;
  const built = buildCommand(command, values);
  const display = formatForDisplay(built);
  const same = (a: string[]) => a.length === built.argv.length && a.every((x, i) => x === built.argv[i]);
  if (confirm?.kind === "repeat" && same(confirm.argv) && Date.now() < confirm.until) {
    setConfirm(null);
    void runInTerminal(built.argv, display, { commandId: command.id });
    return;
  }
  const gate = await ipc.runGate(command.id, built.argv);
  if (gate.kind === "repeat") {
    setConfirm({ kind: "repeat", argv: built.argv, until: Date.now() + REPEAT_MS });
    return;
  }
  if (gate.kind === "typeName") {
    setConfirm({ kind: "typeName", argv: built.argv, display, commandId: command.id, expected: gate.expected, hint: gate.hint });
    return;
  }
  void runInTerminal(built.argv, display, { commandId: command.id });
}
```

Import `ipc` from `../../lib/ipc`. Changing any value must cancel a pending repeat: in the component, add `useEffect(() => { if (useBridge.getState().confirm?.kind === "repeat") useBridge.getState().setConfirm(null); }, [values])`. A repeat whose `until` passes must reset the button: keep a `useEffect` timer that calls `setConfirm(null)` at `until`.

- [ ] **Step 3: The Run button states.** In the footer, derive `const arming = useBridge((s) => s.confirm?.kind === "repeat")`. While arming:
  - the button reads "Run again to confirm" and uses `bg-danger text-on-danger` (the same token pair as the PROD badge);
  - the status text reads "This is a high-risk command. Press Run again within 5 seconds to run it.";
  - focus stays on the button (it is the same element, so don't remount it; change only its label and classes).

  The `onClick` becomes `() => void runCurrentCommand()`.

- [ ] **Step 4: Preview changes.** When `whatIfFor(command.id)` is non-null, render a secondary button after Run:

```tsx
<button type="button" disabled={!!blocked || running} onClick={() => {
  const id = whatIfFor(command.id);
  if (!id) return;
  const argv = whatIfArgv(built.argv);
  void runInTerminal(argv, argv.join(" "), { commandId: id });
}} className="rounded-ctl border border-line-strong px-3 py-1.5 text-muted hover:text-fg disabled:cursor-not-allowed disabled:opacity-45">
  Preview changes <code className="ml-1 font-mono text-[12px] text-faint">what-if</code>
</button>
```

For `display`, use `formatForDisplay` on a built object if `argv.ts` exposes a way to format an argv with masking. Otherwise `argv.join(" ")` is acceptable only because the form's secret params are masked in `built`. Check `formatForDisplay`'s signature in `src/lib/argv.ts` and prefer it: build `{ ...built, argv }` if its shape allows that. Never show a secret unmasked.

- [ ] **Step 5: `ConfirmDialog.tsx`.** A Radix Dialog, open when `confirm?.kind === "typeName"`.
  - **Title:** "PROD · {activeContext.name}". `PROD` uses the same badge style.
  - **Body:**
    1. `<Preview built={…} />` for the current command (read `command`/`values` from the store and `buildCommand`, so masking is identical to the form).
    2. Then `<label>Type <strong className="font-mono">{expected}</strong> to confirm</label>` with an input (`autoComplete="off"`, `spellCheck={false}`).
  - **Buttons:**
    - Run (danger style), `disabled={typed !== confirm.expected}`.
    - Cancel, which calls `setConfirm(null)`.
  - **Keyboard:** Enter in the input submits when it matches. Esc closes, and closing clears `confirm`.
  - **Submit:** `setConfirm(null)`, then `runInTerminal(confirm.argv, confirm.display, { commandId: confirm.commandId, confirmation: typed })`.
  - **Refusal:** if the backend still refuses, `runInTerminal` already writes the error to the terminal and `failRun` shows it in the status strip. Nothing more is needed.
  - **Mounting:** mount `<ConfirmDialog />` once in `App.tsx`, next to `<Palette />`.

- [ ] **Step 6: Tests** in `guardrails.test.tsx` and `CommandForm.test.tsx`. Mock `ipc.runGate` and `runInTerminal`.
  1. `RiskTag` renders nothing for low, "Medium risk" for medium and "High risk" for high.
  2. A `repeat` gate: the first Run doesn't call `runInTerminal` and the button reads "Run again to confirm". A second Run within 5 s calls it once. After `vi.advanceTimersByTime(5001)` the label is back to "Run" and a press asks for the gate again.
  3. A `repeat` gate is cancelled by changing a field value.
  4. A `typeName` gate opens the dialog. Run is disabled for "rg-X" and "rg-x " and enabled for "rg-x". Submitting calls `runInTerminal` with `{ confirmation: "rg-x" }`. Esc closes the dialog without running.
  5. A `none` gate runs at once.
  6. "Preview changes" appears only for `az deployment group create` and runs the what-if argv with commandId `az deployment group what-if`.

- [ ] **Step 7: Run the checks.** Run: `pnpm test`, `pnpm lint`, `pnpm typecheck`. Expected: all pass. Update `App.tsx`'s Ctrl+Enter call to `void runCurrentCommand();`.

- [ ] **Step 8: Commit.**

```bash
git add src
git commit -m "feat(guardrails): risk tags, repeat and typed-name confirmation, what-if preview

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 8: E2E and README

**Files:**
- Create: `e2e/guardrails.spec.ts`
- Modify: `README.md`

**Interfaces:**
- Consumes: `launchApp()` from `e2e/app.ts`, the fixture catalog (`az group delete`, with params `--resource-group` and `--yes`, risk high), and the UI labels from Tasks 6 and 7.

- [ ] **Step 1: Write the spec.**

```ts
import { expect, test } from "@playwright/test";
import { launchApp } from "./app";

const app = launchApp();

test("a high-risk command in a PROD context needs the typed name", async () => {
  const page = app();

  // Create a production context and switch to it.
  await page.getByRole("button", { name: /^Context: Default/ }).click();
  await page.getByRole("menuitem", { name: "New context…" }).click();
  await page.getByLabel("Name").fill("Contoso PROD");
  await page.getByLabel(/^Production/).check();
  await page.getByRole("button", { name: "Save" }).click();
  await page.getByRole("button", { name: /^Context: Default/ }).click();
  await page.getByRole("menuitemradio", { name: /Contoso PROD/ }).or(page.getByRole("menuitem", { name: /Contoso PROD/ })).click();
  await expect(page.getByRole("button", { name: "Context: Contoso PROD, production" })).toBeVisible();

  // Open az group delete and fill it.
  await page.keyboard.press("Control+K");
  await page.getByRole("textbox", { name: "Search commands" }).fill("az group delete");
  await expect(page.getByRole("option", { selected: true })).toContainText("az group delete");
  await expect(page.getByRole("option", { selected: true })).toContainText("High risk");
  await page.keyboard.press("Enter");
  await page.getByLabel("Resource group", { exact: false }).first().fill("rg-x");

  // Run asks for the name; a wrong value keeps Run disabled.
  await page.keyboard.press("Control+Enter");
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("PROD · Contoso PROD");
  const input = dialog.getByRole("textbox");
  await input.fill("rg-X");
  await expect(dialog.getByRole("button", { name: "Run" })).toBeDisabled();
  await input.fill("rg-x");
  await dialog.getByRole("button", { name: "Run" }).click();

  await expect(page.getByRole("status")).toContainText("Done in", { timeout: 15_000 });
  await expect(page.locator(".xterm-rows")).toContainText("fake-run group delete --resource-group rg-x");
});
```

The field label comes from `labels.ts`. If "Resource group" isn't the friendly label for `--resource-group`, use the label `labels.ts` produces (check `friendlyLabel` or the equivalent). If the menu items render as `menuitem` rather than `menuitemradio`, keep the `.or()`, or tighten it once you know which.

- [ ] **Step 2: Build and run.** Run: `cargo build --manifest-path src-tauri/Cargo.toml` then `pnpm e2e`. Expected: all specs pass (smoke, screens, guardrails). Each spec gets a fresh `BRIDGE_HOME`, so the created context doesn't leak.

- [ ] **Step 3: README.** Add a "Contexts and guardrails" section with these points:
  - Each context has its own Azure sign-in folder (`AZURE_CONFIG_DIR`). Default uses your normal `~/.azure`.
  - pac profiles are machine-wide, so a context only remembers which profile and environment to select.
  - High-risk commands ask you to press Run twice, or in a production context, to type the resource name.
  - **Limit:** commands you type yourself in the PowerShell pane are not checked. That pane is the raw terminal.

- [ ] **Step 4: Run the whole suite.** Run: `pnpm lint && pnpm typecheck && pnpm test`, `cargo test`, clippy, `pnpm e2e`. Expected: all green.

- [ ] **Step 5: Commit.**

```bash
git add e2e/guardrails.spec.ts README.md
git commit -m "test(e2e): PROD context requires the typed name; document contexts and guardrails

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

## Spec coverage check

| Spec requirement | Task |
|---|---|
| Manual production toggle plus hint | 6 (dialog), 4 (`environment_type`) |
| Default = `~/.azure`, others get their own folder | 3, 4 |
| Env on runs, probes and the shell; shell restarts on switch | 4, 6 (notice) |
| Switch refused while running | 4 (backend), 6 (disabled UI) |
| pac profile selected on switch; missing profile tolerated | 4 (`after_switch`) |
| `--environment` pre-fill, visible and editable | 5 |
| History records contextId/name/production | 4 |
| IPC table | 4, 5 |
| Context bar switcher, badge, menu, dialog, delete confirm, keyboard | 6 |
| Risk overlay overrides and tags | 1, 7 |
| Gate table, expected name, exact match | 2 |
| Backend enforcement and an error without the value | 2, 4 |
| Repeat 5 s, TypeName dialog, Ctrl+Enter path | 7 |
| What-if for 4 commands | 5, 7 |
| Raw terminal limit documented | 8 |
| Tests (Rust, Vitest, E2E) | every task, 8 |
