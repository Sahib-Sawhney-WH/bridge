use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, State};
use tauri_plugin_dialog::DialogExt;

use crate::catalog::schema::{Cli, CommandSchema, IndexEntry};
use crate::catalog::service::{CatalogService, CatalogStatus};
use crate::error::{poisoned, AppError, AppResult};
use crate::history::{History, NewEntry};
use crate::runner::Runner;

pub struct AppState {
    pub catalog: Arc<CatalogService>,
    pub runner: Arc<Runner>,
    pub contexts: Arc<crate::contexts::Contexts>,
    pub history: crate::history::History,
    pub store: Arc<crate::contexts::store::ContextStore>,
    /// Held across a whole switch (set_active + after_switch), so two never interleave.
    pub switching: tokio::sync::Mutex<()>,
    /// Serializes run_command start with switch_context's is_running() check. Never held across `.await`.
    pub run_gate: std::sync::Mutex<()>,
    /// True while a context switch is in progress (set under `run_gate`, cleared on Drop).
    pub switch_in_progress: AtomicBool,
    pub resolver_cache: Arc<crate::resolvers::cache::ResolverCache>,
    /// Bumped at the start and end of every switch. In-flight resolves and get_context checks skip caching on mismatch.
    pub resolver_epoch: AtomicU64,
    pub runbooks: crate::runbooks::store::RunbookStore,
}

struct SwitchFlag<'a>(&'a AtomicBool);
impl Drop for SwitchFlag<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

/// Which runbook step a run came from. Stored in history as `context.runbook`.
#[derive(Deserialize, Serialize, Clone, Debug, PartialEq)]
pub struct RunbookTag {
    pub name: String,
    /// 1-based step number.
    pub step: u32,
    /// 1-based loop item, when the step ran once per item.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub item: Option<u32>,
}

const TAG_NAME_MAX: usize = 200;

/// Adds the runbook tag (name capped at 200 characters) to the history context.
pub fn with_runbook(mut context: serde_json::Value, tag: Option<&RunbookTag>) -> serde_json::Value {
    if let (Some(tag), Some(obj)) = (tag, context.as_object_mut()) {
        let name: String = tag.name.chars().take(TAG_NAME_MAX).collect();
        let mut value = serde_json::json!({ "name": name, "step": tag.step });
        if let (Some(item), Some(map)) = (tag.item, value.as_object_mut()) {
            map.insert("item".into(), item.into());
        }
        obj.insert("runbook".into(), value);
    }
    context
}

#[tauri::command]
pub fn search_index(state: State<'_, AppState>) -> Vec<IndexEntry> {
    state.catalog.index()
}

#[tauri::command]
pub fn get_command(state: State<'_, AppState>, id: String) -> AppResult<CommandSchema> {
    state.catalog.command(&id).ok_or(AppError::NotFound(id))
}

#[tauri::command]
pub fn catalog_status(state: State<'_, AppState>) -> Vec<CatalogStatus> {
    state.catalog.statuses()
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct OutputEvent {
    run_id: String,
    data: String,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct ExitEvent {
    run_id: String,
    code: Option<i32>,
    duration_ms: u64,
}

#[derive(Serialize, Clone)]
struct ShellOutput {
    data: String,
}

#[derive(Serialize, Clone)]
struct ShellRestarting {
    label: String,
}

/// `argv` is the logical command (`["az", "group", "list"]`); the runner swaps `argv[0]` for the
/// CLI's real launcher. Nothing here logs argv; history stores only the redacted logical argv.
#[allow(clippy::too_many_arguments)] // mirrors the IPC payload
#[tauri::command]
pub fn run_command(
    app: AppHandle,
    state: State<'_, AppState>,
    updates: State<'_, crate::update::UpdateState>,
    run_id: String,
    command_id: Option<String>,
    argv: Vec<String>,
    cols: u16,
    rows: u16,
    confirmation: Option<String>,
    runbook: Option<RunbookTag>,
) -> AppResult<()> {
    // Held until the runner has registered this run, so an install or context switch can't slip in between.
    // Both are std mutexes: only ever held in sync code, never across an await.
    let _update_gate = updates.gate()?;
    refuse_if_installing(&updates)?;
    let _run_gate = state.run_gate.lock().map_err(poisoned)?;
    if state.switch_in_progress.load(Ordering::SeqCst) {
        return Err(AppError::Invalid("Switching context. Try again.".into()));
    }
    let cli = argv
        .first()
        .and_then(|p| Cli::from_program(p))
        .ok_or_else(|| AppError::Invalid("Only az, pac, azd, func and kubectl commands can run from Bridge.".into()))?;
    check_path(&state.catalog, &argv)?;
    // Snapshot the active context, live sign-in state, and policy once so the gate, launcher, and history row agree.
    let ctx = state.store.active();
    let app_ctx = state.contexts.last_state();
    let policy = policy::read_admin_policy();
    let gate = gate_with(&state.catalog, &ctx, app_ctx.as_ref(), &policy, command_id.as_deref(), &argv);
    let policy_confirm = policy.requires_typed_confirm(command_id.as_deref(), &argv).is_some();
    let matched_id = crate::guardrails::match_catalog_id(&argv, |id| state.catalog.command(id).is_some());
    // Prefer the argv-derived schema for secret redaction so a spoofed/stale command_id cannot
    // skip schema-only secret params; if caller command_id resolves to a distinct schema, apply both.
    let argv_schema = matched_id.as_deref().and_then(|id| state.catalog.command(id));
    let caller_schema = command_id
        .as_deref()
        .and_then(|id| state.catalog.command(id))
        .filter(|c| argv_schema.as_ref().is_none_or(|a| !a.id.eq_ignore_ascii_case(&c.id)));
    let effective_production = ctx.production
        || app_ctx.as_ref().is_some_and(|c| policy.is_policy_production(&c.az, &c.kube));
    let mut context = state.contexts.snapshot();
    if let Some(obj) = context.as_object_mut() {
        obj.insert("contextId".into(), ctx.id.clone().into());
        obj.insert("contextName".into(), ctx.name.clone().into());
        obj.insert("production".into(), effective_production.into());
    }
    let context = with_runbook(context, runbook.as_ref());
    if let Err(err) = check_confirmation(&gate, confirmation.as_deref()) {
        if let AppError::PolicyBlocked(ref reason) = err {
            let mut blocked_ctx = context;
            if let Some(obj) = blocked_ctx.as_object_mut() {
                obj.insert("policyBlockedReason".into(), reason.clone().into());
            }
            let mut blocked_entry = build_entry_multi(
                crate::catalog::cache::now_ms() as i64,
                cli,
                command_id,
                &argv,
                argv_schema.as_ref(),
                caller_schema.as_ref(),
                blocked_ctx,
            );
            blocked_entry.policy_blocked = true;
            let history = state.history.clone();
            tauri::async_runtime::spawn(async move {
                record_run(&history, blocked_entry, None, 0).await;
            });
        }
        return Err(err);
    }
    let launcher = launcher_for_ctx(&state, cli, &ctx)?;
    // Built before the run so a spawn failure is recorded too. Only redacted logical argv is stored.
    let mut base = build_entry_multi(
        crate::catalog::cache::now_ms() as i64,
        cli,
        command_id,
        &argv,
        argv_schema.as_ref(),
        caller_schema.as_ref(),
        context,
    );
    base.confirmation = Some(match gate {
        crate::guardrails::Gate::TypeName { .. } if policy_confirm => "policy_typeName".into(),
        crate::guardrails::Gate::TypeName { .. } => "typeName".into(),
        crate::guardrails::Gate::Repeat => "repeat".into(),
        crate::guardrails::Gate::None | crate::guardrails::Gate::Blocked { .. } => "none".into(),
    });
    let (out_app, out_id) = (app.clone(), run_id.clone());
    let (exit_app, exit_id) = (app, run_id.clone());
    let history = state.history.clone();
    let on_exit_entry = base.clone();
    let spawned = state.runner.start_run(
        &run_id,
        &launcher,
        &argv[1..],
        cols,
        rows,
        move |data| {
            let _ = out_app.emit("runner://output", OutputEvent { run_id: out_id.clone(), data });
        },
        move |code, duration_ms| {
            // The frontend refetches history on exit, so the row must exist before the event.
            tauri::async_runtime::spawn(async move {
                record_run(&history, on_exit_entry, code, duration_ms).await;
                let _ = exit_app.emit("runner://exit", ExitEvent { run_id: exit_id, code, duration_ms });
            });
        },
    );
    if let Err(err) = spawned {
        let history = state.history.clone();
        tauri::async_runtime::spawn(async move {
            record_run(&history, base, Some(-1), 0).await;
        });
        return Err(err);
    }
    Ok(())
}

/// Runs are refused while an update downloads and installs, because the restart would cut them off.
pub fn refuse_if_installing(updates: &crate::update::UpdateState) -> AppResult<()> {
    if updates.installing() {
        return Err(AppError::Process("Bridge is installing an update.".into()));
    }
    Ok(())
}

/// The confirmation check `run_command` applies before spawning. `Repeat` is a UI step only:
/// a second click proves nothing to the backend. `Blocked` always refuses.
pub fn check_confirmation(gate: &crate::guardrails::Gate, confirmation: Option<&str>) -> AppResult<()> {
    match gate {
        crate::guardrails::Gate::Blocked { reason } => Err(AppError::PolicyBlocked(reason.clone())),
        crate::guardrails::Gate::TypeName { expected, hint, policy_triggered, policy_reason }
            if confirmation != Some(expected.as_str()) =>
        {
            let msg = if *policy_triggered {
                match policy_reason {
                    Some(reason) => format!("{reason} Type the {hint} to confirm."),
                    None => format!("Your organization's policy requires confirmation for this command. Type the {hint} to confirm."),
                }
            } else {
                format!("This is a high-risk command in a production context. Type the {hint} to confirm.")
            };
            Err(AppError::ConfirmationRequired(msg))
        }
        _ => Ok(()),
    }
}

/// Refuses argv whose command path is interrupted by a flag, so the gate and history always read
/// the path the CLI will run. A refused run is not recorded: nothing ran.
fn check_path(catalog: &CatalogService, argv: &[String]) -> AppResult<()> {
    if crate::guardrails::path_is_clean(argv, |id| catalog.command(id).is_some()) {
        Ok(())
    } else {
        Err(AppError::Invalid("Put the command path before any flags.".into()))
    }
}

fn gate_for(state: &AppState, command_id: Option<&str>, argv: &[String]) -> crate::guardrails::Gate {
    let policy = policy::read_admin_policy();
    gate_with(&state.catalog, &state.store.active(), state.contexts.last_state().as_ref(), &policy, command_id, argv)
}

/// The gate for `argv` in `ctx` under `policy`. Testable without Tauri state.
fn gate_with(
    catalog: &CatalogService,
    ctx: &Context,
    app_ctx: Option<&AppContext>,
    policy: &policy::AdminPolicy,
    command_id: Option<&str>,
    argv: &[String],
) -> crate::guardrails::Gate {
    if let Some(reason) = policy.blocked_reason(command_id, argv) {
        return crate::guardrails::Gate::Blocked { reason };
    }
    let effective_production = ctx.production
        || app_ctx.is_some_and(|c| policy.is_policy_production(&c.az, &c.kube));
    if let Some(reason) = policy.requires_typed_confirm(command_id, argv) {
        return if effective_production && reason.is_none() {
            crate::guardrails::typed_confirm_gate(argv, &ctx.name)
        } else {
            crate::guardrails::policy_typed_confirm_gate(argv, &ctx.name, reason)
        };
    }
    let risk = crate::guardrails::effective_risk(command_id, argv, |id| catalog.command(id).map(|c| c.risk));
    crate::guardrails::gate(risk, effective_production, argv, &ctx.name)
}

#[tauri::command]
pub fn run_gate(state: State<'_, AppState>, command_id: Option<String>, argv: Vec<String>) -> crate::guardrails::Gate {
    gate_for(&state, command_id.as_deref(), &argv)
}

/// The history row for a run, before it finishes. Pure, so the redaction of what gets stored is
/// testable without a PTY. `argv` is the logical command; only its redacted form is kept.
pub fn build_entry(
    ts: i64,
    cli: Cli,
    command_id: Option<String>,
    argv: &[String],
    schema: Option<&CommandSchema>,
    context: serde_json::Value,
) -> NewEntry {
    build_entry_multi(ts, cli, command_id, argv, schema, None, context)
}

fn build_entry_multi(
    ts: i64,
    cli: Cli,
    command_id: Option<String>,
    argv: &[String],
    primary: Option<&CommandSchema>,
    secondary: Option<&CommandSchema>,
    context: serde_json::Value,
) -> NewEntry {
    let mut redacted = crate::redact::redact(argv, primary);
    if let Some(sec) = secondary {
        redacted = crate::redact::redact(&redacted, Some(sec));
    }
    NewEntry {
        ts,
        cli: cli.program().into(),
        command_id,
        argv: redacted,
        context,
        exit_code: None,
        duration_ms: 0,
        confirmation: None,
        policy_blocked: false,
    }
}

/// Single place a finished (or failed-to-start) run is written to history.
async fn record_run(history: &History, base: NewEntry, exit_code: Option<i32>, duration_ms: u64) {
    let entry = NewEntry { exit_code, duration_ms: duration_ms as i64, ..base };
    // A history failure must never break the run itself.
    let _ = history.record(entry).await;
}

#[tauri::command]
pub async fn list_history(state: State<'_, AppState>, query: Option<String>, limit: i64) -> AppResult<Vec<crate::history::HistoryEntry>> {
    state.history.list(query.as_deref().filter(|q| !q.is_empty()), limit.clamp(1, 500)).await
}

#[tauri::command]
pub async fn query_audit(
    state: State<'_, AppState>,
    filter: crate::history::HistoryFilter,
) -> AppResult<crate::history::AuditQueryResult> {
    state.history.query_filtered(&filter, 50).await
}

#[tauri::command]
pub async fn export_audit(
    app: AppHandle,
    state: State<'_, AppState>,
    filter: crate::history::HistoryFilter,
    format: crate::audit::AuditFormat,
) -> AppResult<Option<crate::audit::AuditExportResult>> {
    let mut full_filter = filter.clone();
    full_filter.limit = None;
    let queried = state.history.query_filtered_opts(&full_filter, 100_000, false).await?;
    let count = queried.entries.len();
    let total = queried.total;
    let truncated = total > count as i64;
    let exported_at = crate::catalog::cache::now_ms() as i64;
    let version = app.package_info().version.to_string();
    let text = crate::audit::format_audit_with_total(&queried.entries, total, &full_filter, format, exported_at, &version)?;
    let ext = format.extension();
    let file_name = format!("bridge-audit.{ext}");
    let path = blocking(move || {
        let path = if crate::fake_mode() {
            let dir = crate::paths::bridge_home().join("exports");
            std::fs::create_dir_all(&dir)?;
            dir.join(&file_name)
        } else {
            let picked = app
                .dialog()
                .file()
                .set_file_name(&file_name)
                .add_filter(format.filter_label(), &[ext])
                .blocking_save_file();
            match picked {
                Some(p) => p.into_path().map_err(|e| AppError::Process(e.to_string()))?,
                None => return Ok(None),
            }
        };
        crate::audit::write_atomic(&path, text.as_bytes())?;
        Ok(Some(path.to_string_lossy().into_owned()))
    })
    .await?;
    Ok(path.map(|p| crate::audit::AuditExportResult { path: p, count, total, truncated }))
}

#[tauri::command]
pub async fn run_write(state: State<'_, AppState>, run_id: String, data: String) -> AppResult<()> {
    let runner = Arc::clone(&state.runner);
    blocking(move || runner.write(&run_id, &data)).await
}

#[tauri::command]
pub fn run_resize(state: State<'_, AppState>, run_id: String, cols: u16, rows: u16) -> AppResult<()> {
    state.runner.resize(&run_id, cols, rows)
}

#[tauri::command]
pub fn cancel_run(state: State<'_, AppState>, run_id: String) -> AppResult<()> {
    state.runner.cancel(&run_id)
}

#[tauri::command]
pub fn shell_start(
    app: AppHandle,
    state: State<'_, AppState>,
    settings: State<'_, SettingsState>,
    cols: u16,
    rows: u16,
) -> AppResult<()> {
    let out = app.clone();
    let ctx = state.store.active();
    crate::contexts::store::ensure_context_dirs(&ctx);
    let env = crate::contexts::store::env_for(&ctx);
    let preferred = settings.store.get().ok().and_then(|s| s.default_shell);
    let launcher = crate::runner::shell::resolve_shell(preferred.as_deref(), env).launcher;
    state.runner.start_shell(
        launcher,
        cols,
        rows,
        move |data| {
            let _ = out.emit("shell://output", ShellOutput { data });
        },
        move || {
            let _ = app.emit("shell://exit", ());
        },
    )
}

#[tauri::command]
pub async fn shell_write(state: State<'_, AppState>, data: String) -> AppResult<()> {
    let runner = Arc::clone(&state.runner);
    blocking(move || runner.shell_write(&data)).await
}

#[tauri::command]
pub fn shell_resize(state: State<'_, AppState>, cols: u16, rows: u16) -> AppResult<()> {
    state.runner.shell_resize(cols, rows)
}

use crate::contexts::{self, AppContext, KubeContext, PacProfile, Subscription};

/// Every CLI launcher Bridge uses carries the active context's isolated environment
/// (`AZURE_CONFIG_DIR`, `KUBECONFIG`, `AZD_CONFIG_DIR`).
fn launcher_for_ctx(state: &AppState, cli: Cli, ctx: &Context) -> AppResult<crate::catalog::adapter::Launcher> {
    let mut l = state.catalog.launcher(cli).ok_or_else(|| AppError::CliMissing(cli.program().into()))?;
    crate::contexts::store::ensure_context_dirs(ctx);
    l.env.extend(crate::contexts::store::env_for(ctx));
    Ok(l)
}

fn launcher_for(state: &AppState, cli: Cli) -> AppResult<crate::catalog::adapter::Launcher> {
    launcher_for_ctx(state, cli, &state.store.active())
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> AppResult<T> + Send + 'static) -> AppResult<T> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| AppError::Process(e.to_string()))?
}

#[tauri::command]
pub async fn get_context(state: State<'_, AppState>) -> AppResult<AppContext> {
    let started = state.resolver_epoch.load(Ordering::SeqCst);
    let ctx = state.store.active();
    crate::contexts::store::ensure_context_dirs(&ctx);
    let env = crate::contexts::store::env_for(&ctx);
    let with_env = |l: Option<crate::catalog::adapter::Launcher>| {
        l.map(|mut l| {
            l.env.extend(env.clone());
            l
        })
    };
    let az = with_env(state.catalog.launcher(Cli::Az));
    let pac = with_env(state.catalog.launcher(Cli::Pac));
    let kube = with_env(state.catalog.launcher(Cli::Kubectl));
    let az_task = tauri::async_runtime::spawn_blocking(move || contexts::az::state(az.as_ref()));
    let pac_task = tauri::async_runtime::spawn_blocking(move || contexts::pac::state(pac.as_ref()));
    let kube_task = tauri::async_runtime::spawn_blocking(move || contexts::kube::state(kube.as_ref()));
    let az = az_task.await.map_err(|e| AppError::Process(e.to_string()))?;
    let pac = pac_task.await.map_err(|e| AppError::Process(e.to_string()))?;
    let kube = kube_task.await.map_err(|e| AppError::Process(e.to_string()))?;
    let policy_production = {
        let az_c = az.clone();
        let kube_c = kube.clone();
        tauri::async_runtime::spawn_blocking(move || policy::read_admin_policy().is_policy_production(&az_c, &kube_c))
            .await
            .map_err(|e| AppError::Process(e.to_string()))?
    };
    let result = AppContext { az, pac, kube, policy_production };
    // Never overwrite the remembered context if a switch began or finished while probing the old one.
    if state.resolver_epoch.load(Ordering::SeqCst) == started && !state.switch_in_progress.load(Ordering::SeqCst) {
        state.contexts.remember(&result);
    }
    Ok(result)
}

#[tauri::command]
pub async fn list_kube_contexts(state: State<'_, AppState>) -> AppResult<Vec<KubeContext>> {
    let l = launcher_for(&state, Cli::Kubectl)?;
    blocking(move || contexts::kube::list(&l)).await
}

#[tauri::command]
pub async fn select_kube_context(state: State<'_, AppState>, name: String) -> AppResult<()> {
    let l = launcher_for(&state, Cli::Kubectl)?;
    blocking(move || contexts::kube::use_context(&l, &name)).await
}

#[tauri::command]
pub async fn list_subscriptions(state: State<'_, AppState>) -> AppResult<Vec<Subscription>> {
    let l = launcher_for(&state, Cli::Az)?;
    blocking(move || contexts::az::list(&l)).await
}

#[tauri::command]
pub async fn set_subscription(state: State<'_, AppState>, id: String) -> AppResult<()> {
    let l = launcher_for(&state, Cli::Az)?;
    blocking(move || contexts::az::set(&l, &id)).await
}

#[tauri::command]
pub async fn list_pac_profiles(state: State<'_, AppState>) -> AppResult<Vec<PacProfile>> {
    let l = launcher_for(&state, Cli::Pac)?;
    blocking(move || contexts::pac::profiles(&l)).await
}

#[tauri::command]
pub async fn select_pac_profile(state: State<'_, AppState>, index: u32) -> AppResult<()> {
    let l = launcher_for(&state, Cli::Pac)?;
    blocking(move || contexts::pac::select_profile(&l, index)).await
}

#[tauri::command]
pub async fn select_environment(state: State<'_, AppState>, environment: String) -> AppResult<()> {
    let l = launcher_for(&state, Cli::Pac)?;
    blocking(move || contexts::pac::select_environment(&l, &environment)).await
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
    let before = state.store.active();
    let updated = state.store.update(&id, patch).await?;
    if before.id == updated.id && before.pac_profile != updated.pac_profile {
        state.contexts.forget();
        state.resolver_cache.clear();
        state.resolver_epoch.fetch_add(1, Ordering::SeqCst);
        if let (Some(profile), Ok(l)) = (updated.pac_profile.clone(), launcher_for_ctx(&state, Cli::Pac, &updated)) {
            let _ = blocking(move || {
                let index = contexts::pac::profile_index(&contexts::pac::profiles(&l)?, &profile)
                    .ok_or(AppError::NotFound(profile))?;
                contexts::pac::select_profile(&l, index)
            })
            .await;
        }
    }
    Ok(updated)
}

/// What a switch did. `pac_profile_missing` names the context's pac profile when Bridge couldn't
/// select it (gone, or `pac auth select` failed), so pac still points at the previous profile.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SwitchResult {
    pub context: Context,
    pub pac_profile_missing: Option<String>,
}

fn begin_switch(lock: &tokio::sync::Mutex<()>) -> AppResult<tokio::sync::MutexGuard<'_, ()>> {
    lock.try_lock().map_err(|_| AppError::Invalid("A switch is already in progress.".into()))
}

fn claim_switch<'a>(state: &'a AppState) -> AppResult<SwitchFlag<'a>> {
    let _gate = state.run_gate.lock().map_err(poisoned)?;
    if state.runner.is_running() {
        return Err(AppError::Invalid("Wait for the current run to finish.".into()));
    }
    state.switch_in_progress.store(true, Ordering::SeqCst);
    Ok(SwitchFlag(&state.switch_in_progress))
}

/// Returns the switch result when deleting the active context fell back to Default.
#[tauri::command]
pub async fn delete_context(app: AppHandle, state: State<'_, AppState>, id: String) -> AppResult<Option<SwitchResult>> {
    let _switching = begin_switch(&state.switching)?;
    let was_active = state.store.active().id == id;
    let _flag = if was_active { Some(claim_switch(&state)?) } else { None };
    state.store.delete(&id).await?;
    if !was_active {
        return Ok(None);
    }
    Ok(Some(after_switch(&app, &state).await))
}

#[tauri::command]
pub async fn switch_context(app: AppHandle, state: State<'_, AppState>, id: String) -> AppResult<SwitchResult> {
    let _switching = begin_switch(&state.switching)?;
    let _flag = claim_switch(&state)?;
    state.store.set_active(&id).await?;
    Ok(after_switch(&app, &state).await)
}

/// Points pac at the context's profile, restarts the shell so it inherits the new env, and tells
/// the UI. The switch succeeds even when the profile can't be selected; the result says so.
async fn after_switch(app: &AppHandle, state: &AppState) -> SwitchResult {
    // Bump epoch at start AND end so in-flight get_context/resolve calls started before or during
    // the switch never write stale data into caches.
    state.resolver_epoch.fetch_add(1, Ordering::SeqCst);
    let ctx = state.store.active();
    state.contexts.forget();
    state.resolver_cache.clear();
    let pac_profile_missing = match (ctx.pac_profile.clone(), launcher_for_ctx(state, Cli::Pac, &ctx)) {
        (Some(profile), Ok(l)) => {
            let name = profile.clone();
            let selected = blocking(move || {
                let index = contexts::pac::profile_index(&contexts::pac::profiles(&l)?, &name).ok_or(AppError::NotFound(name))?;
                contexts::pac::select_profile(&l, index)
            })
            .await;
            selected.is_err().then_some(profile)
        }
        // No profile named, or pac isn't installed (the pac segment already says so).
        _ => None,
    };
    // The event goes first, so the UI expects the shell exit that stop_shell causes.
    let _ = app.emit("context://switched", ctx.clone());
    let _ = state.runner.stop_shell();
    // pac's profile is machine-wide, so a resolve that ran while it was being selected may hold the
    // old tenant's answer. Clear again now the switch is done, and make in-flight resolves skip caching.
    state.resolver_cache.clear();
    state.resolver_epoch.fetch_add(1, Ordering::SeqCst);
    SwitchResult { context: ctx, pac_profile_missing }
}

#[tauri::command]
pub async fn environment_type(state: State<'_, AppState>, url: String) -> AppResult<Option<String>> {
    let Ok(l) = launcher_for(&state, Cli::Pac) else { return Ok(None) };
    blocking(move || Ok(contexts::pac::environment_type(&l, &url))).await
}

use crate::resolvers::{self, ResolveResult, Resolver};

const RESOLVE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(20);

/// The resolver `resolver_id`, if it may run: loaded for `command_id`'s CLI (any CLI, in fixed
/// order, when that command isn't known) and still low risk by the current catalog (overlays included).
fn usable_resolver(catalog: &CatalogService, resolver_id: &str, command_id: Option<&str>) -> Option<Resolver> {
    let r = match command_id.and_then(|id| catalog.command(id)) {
        Some(c) => catalog.resolver(c.cli, resolver_id)?,
        None => Cli::ALL.iter().find_map(|&cli| catalog.resolver(cli, resolver_id))?,
    };
    let risk = crate::guardrails::effective_risk(None, &r.argv, |id| catalog.command(id).map(|c| c.risk));
    if risk != crate::catalog::schema::Risk::Low {
        return None;
    }
    Some(r)
}

/// A switch selects pac's machine-wide profile partway through, so nothing resolves until it ends.
/// Only checks the lock; holding it would block the switch.
fn refuse_while_switching(lock: &tokio::sync::Mutex<()>) -> Option<ResolveResult> {
    lock.try_lock().is_err().then(|| ResolveResult::failed("Switching context. Try again."))
}

/// Caches a successful `result` unless a switch finished since `started` was read from `epoch`.
fn cache_if_current(
    cache: &crate::resolvers::cache::ResolverCache,
    epoch: &AtomicU64,
    started: u64,
    context_id: &str,
    resolver_id: &str,
    result: &ResolveResult,
) {
    if result.error.is_none() && epoch.load(Ordering::SeqCst) == started {
        cache.put(context_id, resolver_id, result.options.clone());
    }
}

/// Options for a resolver-backed field. The UI calls this only on focus, open, refresh or retry,
/// never on command selection. It runs in the active context with the same env as a run, via
/// `run_capture`, not the PTY. Output is parsed in memory, cached for five minutes per context, and
/// never logged or written to history. Errors come back redacted in `error`, never as `Err`.
#[tauri::command]
pub async fn resolve(state: State<'_, AppState>, resolver_id: String, command_id: Option<String>, fresh: bool) -> AppResult<ResolveResult> {
    if let Some(refused) = refuse_while_switching(&state.switching) {
        return Ok(refused);
    }
    let started = state.resolver_epoch.load(Ordering::SeqCst);
    let Some(r) = usable_resolver(&state.catalog, &resolver_id, command_id.as_deref()) else {
        return Ok(ResolveResult::failed("This list isn't available."));
    };
    let ctx = state.store.active();
    if state.switch_in_progress.load(Ordering::SeqCst) || state.resolver_epoch.load(Ordering::SeqCst) != started {
        return Ok(ResolveResult::failed("Switching context. Try again."));
    }
    if !fresh {
        if let Some(options) = state.resolver_cache.get(&ctx.id, &r.id) {
            return Ok(ResolveResult::ok(options));
        }
    }
    let Some(mut launcher) = state.catalog.launcher(r.cli) else {
        return Ok(ResolveResult::failed(AppError::CliMissing(r.cli.program().into()).to_string()));
    };
    // The env of the context captured above, so a switch mid-call can't mix contexts.
    crate::contexts::store::ensure_context_dirs(&ctx);
    launcher.env.extend(crate::contexts::store::env_for(&ctx));
    let job = r.clone();
    let result = tauri::async_runtime::spawn_blocking(move || resolvers::run(&job, &launcher, RESOLVE_TIMEOUT))
        .await
        .unwrap_or_else(|_| ResolveResult::failed("The list couldn't be loaded."));
    if state.switch_in_progress.load(Ordering::SeqCst) || state.resolver_epoch.load(Ordering::SeqCst) != started {
        return Ok(ResolveResult::failed("Switching context. Try again."));
    }
    cache_if_current(&state.resolver_cache, &state.resolver_epoch, started, &ctx.id, &r.id, &result);
    Ok(result)
}

// ---- Runbooks ----

use crate::runbooks::export::{export, export_bytes, ExportPreview, Target};
use crate::runbooks::library::{git_pull, resolve_libraries, resolve_library_by_id, LibraryInfo};
use crate::runbooks::store::{LoadedRunbook, RunbookList, RunbookStore};

/// Resolves a store by optional `library_id` on a blocking thread, touching only the target library.
fn resolve_store_blocking(
    personal: &RunbookStore,
    settings: &Settings,
    policy: &AdminPolicy,
    library_id: Option<&str>,
) -> AppResult<RunbookStore> {
    let Some(id) = library_id.filter(|s| !s.is_empty()) else {
        return Ok(personal.clone());
    };
    resolve_library_by_id(settings, policy, id)
        .map(|m| m.store)
        .ok_or_else(|| AppError::NotFound(id.to_string()))
}

#[tauri::command]
pub async fn list_runbooks(state: State<'_, AppState>, settings: State<'_, SettingsState>) -> AppResult<RunbookList> {
    let personal = state.runbooks.clone();
    let catalog = Arc::clone(&state.catalog);
    let s = settings.store.get()?;
    blocking(move || {
        let p = policy::read_admin_policy();
        let libs = resolve_libraries(&s, &p);
        let cmd = |id: &str| catalog.command(id);
        let mut combined = personal.list_with_policy(&cmd, &p);
        for lib in libs {
            if !lib.info.missing {
                let mut part = lib.store.list_with_policy(&cmd, &p);
                combined.runbooks.append(&mut part.runbooks);
                combined.skipped.append(&mut part.skipped);
            }
            combined.libraries.push(lib.info);
        }
        Ok(combined)
    })
    .await
}

#[tauri::command]
pub async fn get_runbook(
    state: State<'_, AppState>,
    settings: State<'_, SettingsState>,
    slug: String,
    library_id: Option<String>,
) -> AppResult<LoadedRunbook> {
    let personal = state.runbooks.clone();
    let s = settings.store.get()?;
    let catalog = Arc::clone(&state.catalog);
    blocking(move || {
        let p = policy::read_admin_policy();
        let store = resolve_store_blocking(&personal, &s, &p, library_id.as_deref())?;
        store.get_with_policy(&slug, &|id| catalog.command(id), &p)
    })
    .await
}

#[tauri::command]
pub async fn create_runbook(state: State<'_, AppState>, name: String) -> AppResult<LoadedRunbook> {
    let (store, catalog) = (state.runbooks.clone(), Arc::clone(&state.catalog));
    blocking(move || store.create(&name, &|id| catalog.command(id))).await
}

/// `text` is the whole edited YAML. It is validated, then written byte for byte.
#[tauri::command]
pub async fn save_runbook(
    state: State<'_, AppState>,
    settings: State<'_, SettingsState>,
    slug: String,
    text: String,
    expected_modified: u64,
    library_id: Option<String>,
) -> AppResult<LoadedRunbook> {
    let personal = state.runbooks.clone();
    let s = settings.store.get()?;
    let catalog = Arc::clone(&state.catalog);
    blocking(move || {
        let p = policy::read_admin_policy();
        let store = resolve_store_blocking(&personal, &s, &p, library_id.as_deref())?;
        store.save(&slug, &text, expected_modified, &|id| catalog.command(id))
    })
    .await
}

/// Exports a runbook that already passed validation (it is loaded through the store first).
fn export_loaded(
    store: &RunbookStore,
    catalog: &CatalogService,
    slug: &str,
    target: Target,
    policy: &AdminPolicy,
) -> AppResult<ExportPreview> {
    let loaded = store.get_with_policy(slug, &|id| catalog.command(id), policy)?;
    export(&loaded.runbook, target).map_err(AppError::Invalid)
}

#[tauri::command]
pub async fn export_runbook(
    state: State<'_, AppState>,
    settings: State<'_, SettingsState>,
    slug: String,
    target: Target,
    library_id: Option<String>,
) -> AppResult<ExportPreview> {
    let personal = state.runbooks.clone();
    let s = settings.store.get()?;
    let catalog = Arc::clone(&state.catalog);
    blocking(move || {
        let p = policy::read_admin_policy();
        let store = resolve_store_blocking(&personal, &s, &p, library_id.as_deref())?;
        export_loaded(&store, &catalog, &slug, target, &p)
    })
    .await
}

fn target_label(target: Target) -> &'static str {
    match target {
        Target::PowerShell => "PowerShell script",
        Target::Bash => "Shell script",
        Target::GitHubActions | Target::AzureDevOps => "YAML file",
    }
}

/// Saves the export through a native dialog (or straight into `<bridge_home>/exports` in fake mode).
/// Returns the saved path, or `None` when the dialog was cancelled.
#[tauri::command]
pub async fn save_export(
    app: AppHandle,
    state: State<'_, AppState>,
    settings: State<'_, SettingsState>,
    slug: String,
    target: Target,
    library_id: Option<String>,
) -> AppResult<Option<String>> {
    let personal = state.runbooks.clone();
    let s = settings.store.get()?;
    let catalog = Arc::clone(&state.catalog);
    blocking(move || {
        let p = policy::read_admin_policy();
        let store = resolve_store_blocking(&personal, &s, &p, library_id.as_deref())?;
        let preview = export_loaded(&store, &catalog, &slug, target, &p)?;
        let ext = target.extension();
        let file_name = format!("{slug}.{ext}");
        let path = if crate::fake_mode() {
            let dir = crate::paths::bridge_home().join("exports");
            std::fs::create_dir_all(&dir)?;
            dir.join(&file_name)
        } else {
            let filter_ext = ext.rsplit('.').next().unwrap_or(ext);
            let picked = app.dialog().file().set_file_name(&file_name).add_filter(target_label(target), &[filter_ext]).blocking_save_file();
            match picked {
                Some(p) => p.into_path().map_err(|e| AppError::Process(e.to_string()))?,
                None => return Ok(None),
            }
        };
        crate::audit::write_atomic(&path, &export_bytes(target, &preview.text))?;
        Ok(Some(path.to_string_lossy().into_owned()))
    })
    .await
}

/// Picks a YAML file with a native dialog and imports it. `None` when the dialog was cancelled.
#[tauri::command]
pub async fn import_runbook(app: AppHandle, state: State<'_, AppState>) -> AppResult<Option<LoadedRunbook>> {
    let (store, catalog) = (state.runbooks.clone(), Arc::clone(&state.catalog));
    blocking(move || {
        let Some(picked) = app.dialog().file().add_filter("Runbook (YAML)", &["yaml", "yml"]).blocking_pick_file() else {
            return Ok(None);
        };
        let path = picked.into_path().map_err(|e| AppError::Process(e.to_string()))?;
        store.import_file(&path, &|id| catalog.command(id)).map(Some)
    })
    .await
}

#[tauri::command]
pub async fn list_runbook_libraries(settings: State<'_, SettingsState>) -> AppResult<Vec<LibraryInfo>> {
    let s = settings.store.get()?;
    blocking(move || {
        let p = policy::read_admin_policy();
        Ok(resolve_libraries(&s, &p).into_iter().map(|m| m.info).collect())
    })
    .await
}

#[tauri::command]
pub async fn pick_runbook_library_folder(app: AppHandle) -> AppResult<Option<String>> {
    blocking(move || {
        let Some(picked) = app.dialog().file().blocking_pick_folder() else {
            return Ok(None);
        };
        let path = picked.into_path().map_err(|e| AppError::Process(e.to_string()))?;
        Ok(Some(path.to_string_lossy().into_owned()))
    })
    .await
}

#[tauri::command]
pub async fn add_runbook_library(
    state: State<'_, AppState>,
    settings: State<'_, SettingsState>,
    name: String,
    path: String,
    read_only: bool,
) -> AppResult<LibraryInfo> {
    let store = Arc::clone(&settings.store);
    let personal_dir = state.runbooks.dir().to_path_buf();
    blocking(move || {
        let p = policy::read_admin_policy();
        let added = store.add_library(&name, &path, read_only, &p, &personal_dir)?;
        let s = store.get()?;
        resolve_library_by_id(&s, &p, &added.id)
            .map(|m| m.info)
            .ok_or_else(|| AppError::Process("Added library couldn't be read back.".into()))
    })
    .await
}

#[tauri::command]
pub async fn remove_runbook_library(settings: State<'_, SettingsState>, id: String) -> AppResult<()> {
    let store = Arc::clone(&settings.store);
    blocking(move || store.remove_library(&id)).await
}

#[tauri::command]
pub async fn copy_runbook_to_personal(
    state: State<'_, AppState>,
    settings: State<'_, SettingsState>,
    library_id: String,
    slug: String,
) -> AppResult<LoadedRunbook> {
    let dst = state.runbooks.clone();
    let s = settings.store.get()?;
    let catalog = Arc::clone(&state.catalog);
    blocking(move || {
        let p = policy::read_admin_policy();
        let src = resolve_store_blocking(&dst, &s, &p, Some(&library_id))?;
        let cmd = |id: &str| catalog.command(id);
        let loaded = src.get_with_policy(&slug, &cmd, &p)?;
        dst.copy_yaml(&loaded.text, &cmd)
    })
    .await
}

#[tauri::command]
pub async fn refresh_runbook_library(settings: State<'_, SettingsState>, id: String) -> AppResult<String> {
    let s = settings.store.get()?;
    blocking(move || {
        let p = policy::read_admin_policy();
        let lib = resolve_library_by_id(&s, &p, &id).ok_or_else(|| AppError::NotFound(id))?;
        git_pull(&std::path::PathBuf::from(lib.info.path))
    })
    .await
}

// ---- Settings ----

use crate::ai::{AiKeySource, AiKeyStatus, AiSuggestResult, AiTestResult};
use crate::policy::{self, AdminPolicy, PolicySummary};
use crate::settings::{update_config, AiSettings, Settings, SettingsPatch, SettingsStore, Theme};

pub struct SettingsState {
    pub store: Arc<SettingsStore>,
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SettingsView {
    pub theme: Theme,
    /// The effective address: the policy's when locked.
    pub update_url: Option<String>,
    pub update_url_locked: bool,
    pub can_update: bool,
    pub default_shell: Option<String>,
    pub available_shells: Vec<crate::runner::shell::ShellChoice>,
    pub active_shell_label: String,
    pub policy: PolicySummary,
    pub ai: AiSettings,
    pub ai_locked_off: bool,
    pub ai_allowed_endpoints: Vec<String>,
    pub ai_has_api_key: bool,
    pub ai_key_source: AiKeySource,
}

fn view_with_key(settings: &Settings, policy: &AdminPolicy, key: AiKeyStatus) -> SettingsView {
    let config = update_config(settings, &policy.update);
    let resolved = crate::runner::shell::resolve_shell(settings.default_shell.as_deref(), vec![]);
    let mut ai = settings.ai.clone();
    if policy.ai_locked_off() {
        ai.enabled = false;
    }
    SettingsView {
        theme: settings.theme,
        update_url: config.url.map(String::from),
        update_url_locked: config.locked,
        can_update: crate::update::can_update_here(),
        default_shell: settings.default_shell.clone(),
        available_shells: crate::runner::shell::available_shells(),
        active_shell_label: resolved.label,
        policy: policy.summary(),
        ai,
        ai_locked_off: policy.ai_locked_off(),
        ai_allowed_endpoints: policy.allowed_ai_endpoints.clone(),
        ai_has_api_key: key.has_api_key,
        ai_key_source: key.source,
    }
}

/// Never fails: an unreadable exe path only means this process can't update.
/// Skips OS keyring reads when policy locks AI off.
fn view(settings: &Settings, policy: &AdminPolicy) -> SettingsView {
    let key = if policy.ai_locked_off() {
        AiKeyStatus { has_api_key: false, source: AiKeySource::None }
    } else {
        crate::ai::key_status()
    };
    view_with_key(settings, policy, key)
}

/// Sets the native title bar theme (System follows the OS). Errors are ignored: the theme is cosmetic.
pub fn apply_window_theme(app: &AppHandle, theme: Theme) {
    use tauri::Manager;
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.set_theme(match theme {
            Theme::System => None,
            Theme::Light => Some(tauri::Theme::Light),
            Theme::Dark => Some(tauri::Theme::Dark),
        });
    }
}

#[tauri::command]
pub async fn get_settings(settings: State<'_, SettingsState>) -> AppResult<SettingsView> {
    let store = Arc::clone(&settings.store);
    blocking(move || Ok(view(&store.get()?, &policy::read_admin_policy()))).await
}

#[tauri::command]
pub fn policy_status() -> PolicySummary {
    policy::read_admin_policy().summary()
}

#[tauri::command]
pub fn command_block(command_id: Option<String>, argv: Vec<String>) -> Option<String> {
    policy::read_admin_policy().blocked_reason(command_id.as_deref(), &argv)
}

#[tauri::command]
pub async fn set_settings(
    app: AppHandle,
    state: State<'_, AppState>,
    settings: State<'_, SettingsState>,
    updates: State<'_, UpdateState>,
    patch: SettingsPatch,
) -> AppResult<SettingsView> {
    let store = Arc::clone(&settings.store);
    let (result, theme, shell_changed, before, after) = blocking(move || {
        let policy = policy::read_admin_policy();
        let current = store.get()?;
        let before = update_config(&current, &policy.update).url;
        let before_shell = current.default_shell.clone();
        let shells = crate::runner::shell::available_shells();
        let allowed: Vec<&str> = shells.iter().map(|s| s.id.as_str()).collect();
        let updated = store.update(patch, &policy, &allowed)?;
        let result = view(&updated, &policy);
        let after = update_config(&updated, &policy.update).url;
        let shell_changed = before_shell != updated.default_shell;
        Ok((result, updated.theme, shell_changed, before, after))
    })
    .await?;
    apply_window_theme(&app, theme);
    if shell_changed {
        // Tell the terminal pane first so the restarter expects the exit without counting it as a crash.
        let _ = app.emit("shell://restarting", ShellRestarting { label: result.active_shell_label.clone() });
        let _ = state.runner.stop_shell();
    }
    if before != after {
        // An update found at the old address must never be offered or installed. The settings are
        // already saved, so a poisoned lock is logged rather than reported as a failed save.
        match updates.clear_pending() {
            Ok(true) => crate::update::emit_cleared(&app),
            Ok(false) => {}
            Err(err) => eprintln!("Could not forget the previous update: {err}"),
        }
    }
    if should_check_after_save(before.as_ref(), after.as_ref()) {
        tauri::async_runtime::spawn(async move {
            crate::update::check_now(&app).await;
        });
    }
    Ok(result)
}

/// A newly set or changed address is checked right away. Turning updates off checks nothing.
fn should_check_after_save(before: Option<&tauri::Url>, after: Option<&tauri::Url>) -> bool {
    after.is_some() && before != after
}

// ---- AI Assist ----

#[tauri::command]
pub async fn ai_suggest(
    state: State<'_, AppState>,
    settings: State<'_, SettingsState>,
    prompt: String,
) -> AppResult<AiSuggestResult> {
    let cfg = settings.store.get()?.ai;
    let policy = blocking(|| Ok(policy::read_admin_policy())).await?;
    let az_launcher = launcher_for(&state, Cli::Az).ok();
    let catalog = Arc::clone(&state.catalog);
    crate::ai::suggest(&cfg, &policy, &catalog, az_launcher, &prompt).await
}

#[tauri::command]
pub async fn ai_test_connection(
    state: State<'_, AppState>,
    settings: State<'_, SettingsState>,
    candidate: Option<AiSettings>,
) -> AppResult<AiTestResult> {
    let cfg = match candidate {
        Some(c) => c,
        None => settings.store.get()?.ai,
    };
    let policy = blocking(|| Ok(policy::read_admin_policy())).await?;
    let az_launcher = launcher_for(&state, Cli::Az).ok();
    crate::ai::test_connection(&cfg, &policy, az_launcher).await
}

#[tauri::command]
pub async fn ai_set_api_key(key: String) -> AppResult<AiKeyStatus> {
    blocking(move || crate::ai::set_api_key(&key)).await
}

#[tauri::command]
pub async fn ai_clear_api_key() -> AppResult<AiKeyStatus> {
    blocking(crate::ai::clear_api_key).await
}

// ---- Updates ----

use crate::update::{UpdateInfo, UpdateState};

#[tauri::command]
pub fn update_status(updates: State<'_, UpdateState>) -> AppResult<Option<UpdateInfo>> {
    updates.info()
}

#[tauri::command]
pub async fn check_for_updates(app: AppHandle) -> AppResult<Option<UpdateInfo>> {
    Ok(crate::update::check_now(&app).await)
}

/// Refused while a run is active. The UI also disables the button during a runbook Run all.
#[tauri::command]
pub async fn install_update(app: AppHandle, state: State<'_, AppState>) -> AppResult<()> {
    let runner = Arc::clone(&state.runner);
    crate::update::install(&app, move || runner.is_running()).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::catalog::schema::{GeneratedFrom, ParamSchema, ParamType, Risk, Source};

    #[test]
    fn run_refused_while_installing() {
        let updates = crate::update::UpdateState::new();
        assert!(refuse_if_installing(&updates).is_ok());
        updates.set_installing_for_test(true);
        assert_eq!(refuse_if_installing(&updates).unwrap_err().to_string(), "Bridge is installing an update.");
    }

    #[test]
    fn only_a_new_address_triggers_a_check() {
        let a: tauri::Url = "https://a.example/u.json".parse().unwrap();
        let b: tauri::Url = "https://b.example/u.json".parse().unwrap();
        assert!(should_check_after_save(None, Some(&a)));
        assert!(should_check_after_save(Some(&a), Some(&b)));
        assert!(!should_check_after_save(Some(&a), Some(&a)), "a theme change doesn't check");
        assert!(!should_check_after_save(Some(&a), None));
        assert!(!should_check_after_save(None, None));
    }

    #[test]
    fn settings_view_serializes_available_shells_and_active_label() {
        let v = view_with_key(
            &Settings::default(),
            &AdminPolicy::unset(),
            AiKeyStatus { has_api_key: false, source: AiKeySource::None },
        );
        let j = serde_json::to_value(&v).unwrap();
        assert!(j["availableShells"].is_array());
        assert!(j["activeShellLabel"].as_str().is_some_and(|s| !s.is_empty()));
        assert_eq!(j["policy"]["active"], false);
    }

    #[test]
    fn the_webview_gets_no_updater_permissions() {
        let caps = std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/capabilities/default.json")).unwrap();
        assert!(!caps.contains("updater:"), "the frontend must not call the updater directly");
    }

    fn v(items: &[&str]) -> Vec<String> {
        items.iter().map(|s| s.to_string()).collect()
    }

    fn param(name: &str, kind: ParamType, secret: bool) -> ParamSchema {
        ParamSchema {
            name: name.into(),
            aliases: vec![],
            kind,
            required: false,
            default: None,
            choices: None,
            help: String::new(),
            secret: secret.then_some(true),
            resolver: None,
            group: None,
        }
    }

    fn schema() -> CommandSchema {
        CommandSchema {
            id: "az demo token set".into(),
            cli: Cli::Az,
            path: v(&["demo", "token", "set"]),
            summary: "Set tokens".into(),
            description: None,
            examples: vec![],
            risk: Risk::Medium,
            status: None,
            supports_json_output: false,
            result_fields: vec![],
            params: vec![
                param("--payloads", ParamType::List, true),
                param("--secrets", ParamType::List, false),
                param("--name", ParamType::String, false),
            ],
            source: Source { generated_from: GeneratedFrom::Knack, cli_version: "1.0.0".into(), overlay: None },
        }
    }

    #[test]
    fn entry_never_stores_secret_list_values() {
        let argv = v(&[
            "az", "demo", "token", "set", "--payloads", "p-one", "p-two", "--secrets", "s=one", "s=two", "--name", "app",
        ]);
        let schema = schema();
        let ctx = serde_json::json!({"tenant": "Contoso"});
        let entry = build_entry(7, Cli::Az, Some("az demo token set".into()), &argv, Some(&schema), ctx.clone());
        let stored = serde_json::to_string(&entry.argv).unwrap_or_default();
        for secret in ["p-one", "p-two", "s=one", "s=two"] {
            assert!(!stored.contains(secret), "{secret} leaked: {stored}");
        }
        assert_eq!(
            entry.argv,
            v(&["az", "demo", "token", "set", "--payloads", "***", "***", "--secrets", "***", "***", "--name", "app"])
        );
        assert_eq!((entry.ts, entry.cli.as_str(), entry.context), (7, "az", ctx));
        assert_eq!(entry.command_id.as_deref(), Some("az demo token set"));
        assert_eq!((entry.exit_code, entry.duration_ms), (None, 0));
    }

    #[test]
    fn typed_name_must_match_exactly() {
        use crate::guardrails::Gate;
        let g = Gate::TypeName { expected: "rg-x".into(), hint: "--resource-group".into(), policy_triggered: false, policy_reason: None };
        assert!(check_confirmation(&g, Some("rg-x")).is_ok());
        for wrong in [None, Some("RG-X"), Some("rg-x "), Some("")] {
            let err = check_confirmation(&g, wrong).unwrap_err().to_string();
            assert!(err.contains("--resource-group") && !err.contains("rg-x"), "{err}");
        }
        assert!(check_confirmation(&Gate::Repeat, None).is_ok());
        assert!(check_confirmation(&Gate::None, None).is_ok());
    }

    struct OfflineAz;
    impl crate::catalog::adapter::CliAdapter for OfflineAz {
        fn cli(&self) -> Cli {
            Cli::Az
        }
        fn locate(&self) -> Option<crate::catalog::adapter::Launcher> {
            None
        }
        fn version(&self, _: &crate::catalog::adapter::Launcher) -> AppResult<String> {
            Err(AppError::Process("offline".into()))
        }
        fn dump(&self, _: &crate::catalog::adapter::Launcher, _: &str) -> AppResult<crate::catalog::adapter::DumpResult> {
            Err(AppError::Process("offline".into()))
        }
    }

    fn cmd(id: &str, risk: Risk) -> CommandSchema {
        CommandSchema { id: id.into(), path: id.split(' ').skip(1).map(String::from).collect(), risk, params: vec![], ..schema() }
    }

    /// A cached az catalog with the repo's real overlays applied, as the app loads it.
    fn catalog(dir: &std::path::Path) -> CatalogService {
        let commands = vec![
            cmd("az group list", Risk::Low),
            cmd("az group delete", Risk::High),
            cmd("az keyvault secret show", Risk::Low),
        ];
        let file = crate::catalog::cache::CatalogFile { cli: Cli::Az, version: "1".into(), generated_at: 1, commands, skipped: vec![] };
        crate::catalog::cache::write(dir, &file).unwrap();
        let overlays = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..").join("catalog").join("overlays");
        let resolvers = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..").join("resolvers");
        let svc = CatalogService::new(vec![Arc::new(OfflineAz)], dir.to_path_buf(), None, Some(overlays)).with_resolver_dir(Some(resolvers));
        svc.load_cached();
        svc
    }

    fn prod() -> Context {
        Context {
            id: "c1".into(),
            name: "Contoso".into(),
            production: true,
            az_config_dir: None,
            pac_profile: None,
            pac_environment: None,
            created_at: 0,
        }
    }

    #[test]
    fn a_low_risk_id_cannot_hide_a_delete_argv() {
        use crate::guardrails::Gate;
        let dir = tempfile::tempdir().unwrap();
        let svc = catalog(dir.path());
        let p = AdminPolicy::unset();
        let argv = v(&["az", "group", "delete", "--name", "rg-x"]);
        let want = Gate::TypeName { expected: "rg-x".into(), hint: "--name".into(), policy_triggered: false, policy_reason: None };
        assert_eq!(gate_with(&svc, &prod(), None, &p, Some("az group list"), &argv), want);
        // An id the catalog doesn't know falls back to the argv's own command.
        assert_eq!(gate_with(&svc, &prod(), None, &p, Some("az nope"), &argv), want);
    }

    #[test]
    fn without_an_id_the_argv_command_keeps_its_overlay_risk() {
        use crate::guardrails::Gate;
        let dir = tempfile::tempdir().unwrap();
        let svc = catalog(dir.path());
        let p = AdminPolicy::unset();
        assert_eq!(svc.command("az keyvault secret show").map(|c| c.risk), Some(Risk::High), "overlay must apply");
        let argv = v(&["az", "keyvault", "secret", "show", "--vault-name", "kv", "--name", "s1"]);
        assert_eq!(
            gate_with(&svc, &prod(), None, &p, None, &argv),
            Gate::TypeName { expected: "s1".into(), hint: "--name".into(), policy_triggered: false, policy_reason: None }
        );
        // A low-risk command still runs without a gate.
        assert_eq!(gate_with(&svc, &prod(), None, &p, Some("az group list"), &v(&["az", "group", "list"])), Gate::None);
    }

    #[test]
    fn policy_blocks_escalates_and_elevates_production() {
        use crate::guardrails::Gate;
        let dir = tempfile::tempdir().unwrap();
        let svc = catalog(dir.path());
        let dev = Context { production: false, name: "Default".into(), ..prod() };
        let p = policy::parse_policy_json(
            br#"{
                "version": 1,
                "blockedCommands": [{ "pattern": "az group list", "reason": "No listing." }],
                "requireTypedConfirm": [{ "pattern": "az keyvault secret show", "reason": "Verify vault access." }],
                "productionKubeContexts": ["aks-*-prod"]
            }"#,
        );
        // Blocked takes priority and check_confirmation rejects it even if a confirmation string is supplied.
        let blocked = gate_with(&svc, &dev, None, &p, Some("az group list"), &v(&["az", "group", "list"]));
        assert_eq!(blocked, Gate::Blocked { reason: "No listing.".into() });
        assert_eq!(check_confirmation(&blocked, Some("Default")).unwrap_err().to_string(), "No listing.");

        // requireTypedConfirm escalates even in non-PROD context and carries policy_triggered + reason.
        let escalated = gate_with(&svc, &dev, None, &p, Some("az keyvault secret show"), &v(&["az", "keyvault", "secret", "show", "--name", "s1"]));
        assert_eq!(
            escalated,
            Gate::TypeName {
                expected: "s1".into(),
                hint: "--name".into(),
                policy_triggered: true,
                policy_reason: Some("Verify vault access.".into()),
            }
        );

        // Policy production kube context elevates a non-PROD Bridge context to TypeName for high-risk commands.
        let live_prod_kube = AppContext {
            az: contexts::AzState::SignedOut,
            pac: contexts::PacState::SignedOut,
            kube: contexts::KubeState::Active { context: "aks-east-prod".into(), cluster: None, namespace: None },
            policy_production: true,
        };
        let elevated = gate_with(&svc, &dev, Some(&live_prod_kube), &p, Some("az group delete"), &v(&["az", "group", "delete", "--name", "rg-1"]));
        assert_eq!(
            elevated,
            Gate::TypeName { expected: "rg-1".into(), hint: "--name".into(), policy_triggered: false, policy_reason: None }
        );
    }

    #[test]
    fn a_second_switch_is_refused_while_one_is_in_progress() {
        let lock = tokio::sync::Mutex::new(());
        let first = begin_switch(&lock).unwrap();
        assert_eq!(begin_switch(&lock).unwrap_err().to_string(), "A switch is already in progress.");
        drop(first);
        assert!(begin_switch(&lock).is_ok());
    }

    #[test]
    fn switch_result_serializes_for_the_ui() {
        let j = serde_json::to_value(SwitchResult { context: prod(), pac_profile_missing: Some("old".into()) }).unwrap();
        assert_eq!(j["context"]["name"], "Contoso");
        assert_eq!(j["pacProfileMissing"], "old");
        let j = serde_json::to_value(SwitchResult { context: prod(), pac_profile_missing: None }).unwrap();
        assert!(j["pacProfileMissing"].is_null());
    }

    #[test]
    fn entry_redacts_secrets_without_a_schema() {
        let argv = v(&["az", "containerapp", "secret", "set", "--secrets", "a=1", "b=2"]);
        let entry = build_entry(1, Cli::Az, None, &argv, None, serde_json::json!({}));
        assert!(!entry.argv.iter().any(|a| a == "a=1" || a == "b=2"), "{:?}", entry.argv);
    }

    #[test]
    fn a_flag_inside_the_command_path_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let svc = catalog(dir.path());
        assert!(check_path(&svc, &v(&["az", "group", "delete", "--name", "rg-x"])).is_ok());
        let err = check_path(&svc, &v(&["az", "--only-show-errors", "group", "delete", "--name", "rg-x"])).unwrap_err();
        assert_eq!(err.to_string(), "Put the command path before any flags.");
        assert!(check_path(&svc, &v(&["az", "group", "--debug", "delete"])).is_err());
        assert!(check_path(&svc, &v(&["az", "--x", "unknown"])).is_err());
        assert!(check_path(&svc, &v(&["az", "unknown", "thing", "--x"])).is_ok());
    }

    #[test]
    fn only_loaded_low_risk_resolvers_can_run() {
        let dir = tempfile::tempdir().unwrap();
        let svc = catalog(dir.path());
        assert_eq!(usable_resolver(&svc, "resource-group", Some("az group delete")).map(|r| r.id), Some("resource-group".into()));
        // An unknown command id doesn't block; no id at all is fine too (runbook variables).
        assert!(usable_resolver(&svc, "resource-group", Some("az nope")).is_some());
        assert!(usable_resolver(&svc, "resource-group", None).is_some());
        // Unknown ids, and pac resolvers when no pac catalog is installed, are unavailable.
        assert!(usable_resolver(&svc, "nope", None).is_none());
        assert!(usable_resolver(&svc, "environment", None).is_none());
    }

    #[test]
    fn a_resolver_is_looked_up_for_the_commands_own_cli() {
        let dir = tempfile::tempdir().unwrap();
        let svc = catalog(dir.path());
        assert_eq!(svc.resolver(Cli::Az, "resource-group").map(|r| r.cli), Some(Cli::Az));
        assert!(svc.resolver(Cli::Pac, "resource-group").is_none(), "an az resolver is never found for pac");
    }

    #[test]
    fn resolve_is_refused_while_a_switch_holds_the_lock() {
        let lock = tokio::sync::Mutex::new(());
        assert_eq!(refuse_while_switching(&lock), None);
        let held = begin_switch(&lock).unwrap();
        assert_eq!(refuse_while_switching(&lock), Some(ResolveResult::failed("Switching context. Try again.")));
        drop(held);
        assert_eq!(refuse_while_switching(&lock), None);
        // Checking never holds the lock, so a switch can still start.
        assert!(begin_switch(&lock).is_ok());
    }

    #[test]
    fn a_result_is_cached_only_when_no_switch_finished_while_it_ran() {
        use std::sync::atomic::{AtomicU64, Ordering};
        let opts = vec![crate::resolvers::ResolverOption { value: "env-a".into(), label: None }];
        let cache = crate::resolvers::cache::ResolverCache::new();
        let epoch = AtomicU64::new(0);

        let started = epoch.load(Ordering::SeqCst);
        cache_if_current(&cache, &epoch, started, "c1", "environment", &ResolveResult::ok(opts.clone()));
        assert_eq!(cache.get("c1", "environment"), Some(opts.clone()));

        cache.clear();
        let started = epoch.load(Ordering::SeqCst);
        epoch.fetch_add(1, Ordering::SeqCst); // a switch finished mid-run
        cache_if_current(&cache, &epoch, started, "c1", "environment", &ResolveResult::ok(opts.clone()));
        assert_eq!(cache.get("c1", "environment"), None, "an answer from before the switch is never cached");

        // A failure is never cached either.
        let started = epoch.load(Ordering::SeqCst);
        cache_if_current(&cache, &epoch, started, "c1", "environment", &ResolveResult::failed("x"));
        assert_eq!(cache.get("c1", "environment"), None);
    }

    #[test]
    fn a_runbook_tag_lands_in_the_history_context() {
        let tag = RunbookTag { name: "x".repeat(300), step: 2, item: None };
        let out = with_runbook(serde_json::json!({"contextName": "C"}), Some(&tag));
        assert_eq!(out["runbook"], serde_json::json!({"name": "x".repeat(200), "step": 2}));
        assert_eq!(out["contextName"], "C");
        let v = serde_json::json!({"contextName": "C"});
        assert_eq!(with_runbook(v.clone(), None), v);
    }

    #[test]
    fn the_history_tag_carries_the_item() {
        let tag = RunbookTag { name: "Ops".into(), step: 3, item: Some(2) };
        let out = with_runbook(serde_json::json!({}), Some(&tag));
        assert_eq!(out, serde_json::json!({"runbook": {"name": "Ops", "step": 3, "item": 2}}));
        let tag = RunbookTag { name: "Ops".into(), step: 3, item: None };
        let out = with_runbook(serde_json::json!({}), Some(&tag));
        assert!(out["runbook"].get("item").is_none());
    }

    #[test]
    fn runbook_types_serialize_for_the_ui() {
        use crate::runbooks::export::Target;
        use crate::runbooks::inspect::StepInfo;
        use crate::runbooks::store::LoadedRunbook;
        use crate::runbooks::{RunbookFile, Step};
        let step = |stop| Step { title: "T".into(), argv: v(&["az", "group", "delete"]), stop_on_failure: stop, keep: Default::default(), for_each: None };
        let loaded = LoadedRunbook {
            slug: "s".into(),
            text: "name: R
".into(),
            runbook: RunbookFile { name: "R".into(), description: None, variables: Default::default(), steps: vec![step(false), step(true)] },
            steps: vec![
                StepInfo { command_id: Some("az group delete".into()), risk: Risk::High, blocked_reason: None },
                StepInfo { command_id: None, risk: Risk::Low, blocked_reason: None },
            ],
            warnings: vec![],
            modified: 5,
            library_id: None,
            library_name: None,
            read_only: false,
        };
        let j = serde_json::to_value(&loaded).unwrap_or_default();
        assert_eq!((j["slug"].as_str(), j["modified"].as_u64()), (Some("s"), Some(5)));
        assert!(j["text"].is_string());
        let steps = &j["runbook"]["steps"];
        assert_eq!(steps[0]["stopOnFailure"], serde_json::json!(false));
        assert!(steps[1].get("stopOnFailure").is_none(), "a default step omits stopOnFailure");
        assert!(j["runbook"].get("description").is_none(), "absent keys are missing, not null");
        assert_eq!(j["steps"][0]["commandId"], "az group delete");
        assert_eq!(j["steps"][0]["risk"], "high");
        assert!(j["steps"][1].get("commandId").is_none());
        assert_eq!(serde_json::to_value(Target::GitHubActions).unwrap_or_default(), "gitHubActions");
    }

    #[test]
    fn ps1_exports_are_written_with_a_bom() {
        use crate::runbooks::export::Target;
        let bom = [0xEF, 0xBB, 0xBF];
        assert_eq!(crate::runbooks::export::export_bytes(Target::PowerShell, "hi"), [&bom[..], b"hi"].concat());
        for t in [Target::Bash, Target::GitHubActions, Target::AzureDevOps] {
            assert_eq!(crate::runbooks::export::export_bytes(t, "hi"), b"hi".to_vec());
        }
    }
}
