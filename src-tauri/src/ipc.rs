use std::sync::Arc;
use std::time::Instant;

use serde::Serialize;
use tauri::{AppHandle, Emitter, State};

use crate::catalog::schema::{Cli, CommandSchema, IndexEntry};
use crate::catalog::service::{CatalogService, CatalogStatus};
use crate::error::{AppError, AppResult};
use crate::history::{History, NewEntry};
use crate::runner::Runner;

pub struct AppState {
    pub catalog: Arc<CatalogService>,
    pub runner: Arc<Runner>,
    pub contexts: Arc<crate::contexts::Contexts>,
    pub history: crate::history::History,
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

/// `argv` is the logical command (`["az", "group", "list"]`); the runner swaps `argv[0]` for the
/// CLI's real launcher. Nothing here logs argv; history stores only the redacted logical argv.
#[allow(clippy::too_many_arguments)] // mirrors the IPC payload
#[tauri::command]
pub fn run_command(
    app: AppHandle,
    state: State<'_, AppState>,
    run_id: String,
    command_id: Option<String>,
    argv: Vec<String>,
    cols: u16,
    rows: u16,
) -> AppResult<()> {
    let cli = argv
        .first()
        .and_then(|p| Cli::from_program(p))
        .ok_or_else(|| AppError::Invalid("Only az and pac commands can run from Bridge.".into()))?;
    let launcher = state.catalog.launcher(cli).ok_or_else(|| AppError::CliMissing(cli.program().into()))?;
    let schema = command_id.as_deref().and_then(|id| state.catalog.command(id));
    // Built before the run so a spawn failure is recorded too. Only redacted logical argv is stored.
    let base = NewEntry {
        ts: crate::catalog::cache::now_ms() as i64,
        cli: cli.program().into(),
        command_id,
        argv: crate::redact::redact(&argv, schema.as_ref()),
        context: state.contexts.snapshot(),
        exit_code: None,
        duration_ms: 0,
    };
    let started = Instant::now();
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
        move |code| {
            let duration_ms = started.elapsed().as_millis() as u64;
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
pub fn run_write(state: State<'_, AppState>, run_id: String, data: String) -> AppResult<()> {
    state.runner.write(&run_id, &data)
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
pub fn shell_start(app: AppHandle, state: State<'_, AppState>, cols: u16, rows: u16) -> AppResult<()> {
    let out = app.clone();
    state.runner.start_shell(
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
pub fn shell_write(state: State<'_, AppState>, data: String) -> AppResult<()> {
    state.runner.shell_write(&data)
}

#[tauri::command]
pub fn shell_resize(state: State<'_, AppState>, cols: u16, rows: u16) -> AppResult<()> {
    state.runner.shell_resize(cols, rows)
}

use crate::contexts::{self, AppContext, PacProfile, Subscription};

fn launcher_for(state: &AppState, cli: Cli) -> AppResult<crate::catalog::adapter::Launcher> {
    state.catalog.launcher(cli).ok_or_else(|| AppError::CliMissing(cli.program().into()))
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> AppResult<T> + Send + 'static) -> AppResult<T> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| AppError::Process(e.to_string()))?
}

#[tauri::command]
pub async fn get_context(state: State<'_, AppState>) -> AppResult<AppContext> {
    let az = state.catalog.launcher(Cli::Az);
    let pac = state.catalog.launcher(Cli::Pac);
    let az_task = tauri::async_runtime::spawn_blocking(move || contexts::az::state(az.as_ref()));
    let pac_task = tauri::async_runtime::spawn_blocking(move || contexts::pac::state(pac.as_ref()));
    let ctx = AppContext {
        az: az_task.await.map_err(|e| AppError::Process(e.to_string()))?,
        pac: pac_task.await.map_err(|e| AppError::Process(e.to_string()))?,
    };
    state.contexts.remember(&ctx);
    Ok(ctx)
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
