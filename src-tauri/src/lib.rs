pub mod ai;
pub mod audit;
pub mod catalog;
pub mod contexts;
pub mod error;
pub mod guardrails;
pub mod history;
pub mod ipc;
pub mod paths;
pub mod policy;
pub mod redact;
pub mod resolvers;
pub mod runbooks;
pub mod runner;
pub mod settings;
pub mod update;

use std::path::PathBuf;
use std::sync::Arc;

use catalog::adapter::{CliAdapter, Launcher};
use catalog::az::AzAdapter;
use catalog::azd::AzdAdapter;
use catalog::func::FuncAdapter;
use catalog::kubectl::KubectlAdapter;
use catalog::pac::PacAdapter;
use catalog::service::CatalogService;
use tauri::{Emitter, Manager};

/// `BRIDGE_FAKE_RUNNER=1` (e2e only): fixture catalog and an echo "CLI".
/// Compiled out of release builds, so an installed Bridge can never swap in the echo binary.
#[cfg(any(debug_assertions, feature = "dev-bins"))]
pub fn fake_mode() -> bool {
    std::env::var("BRIDGE_FAKE_RUNNER").is_ok_and(|v| v == "1")
}

#[cfg(not(any(debug_assertions, feature = "dev-bins")))]
pub fn fake_mode() -> bool {
    false
}

/// Dev builds (and fake-mode release e2e runs) read straight from the repo; release builds from bundled resources.
fn resource(app: &tauri::App, bundled: &str, dev: &str) -> PathBuf {
    if cfg!(debug_assertions) || fake_mode() {
        return PathBuf::from(env!("CARGO_MANIFEST_DIR")).join(dev);
    }
    app.path().resource_dir().map(|d| d.join(bundled)).unwrap_or_else(|_| PathBuf::from(bundled))
}

/// One per CLI, so az and pac commands both run through fake-cli in e2e.
struct FakeAdapter(catalog::schema::Cli);

impl CliAdapter for FakeAdapter {
    fn cli(&self) -> catalog::schema::Cli {
        self.0
    }
    fn locate(&self) -> Option<Launcher> {
        // fake-cli (src/bin/fake_cli.rs) sits next to bridge and echoes its argv,
        // so e2e can assert that exactly the previewed argv ran. No shell is involved.
        let name = format!("fake-cli{}", std::env::consts::EXE_SUFFIX);
        let program = std::env::current_exe().ok()?.with_file_name(name);
        Some(Launcher { program, prefix_args: vec![], env: vec![] })
    }
    fn version(&self, _: &Launcher) -> error::AppResult<String> {
        Ok("fixture".into())
    }
    fn dump(&self, _: &Launcher, _: &str) -> error::AppResult<catalog::adapter::DumpResult> {
        Err(error::AppError::Process("fixture catalog is never rebuilt".into()))
    }
}

pub fn run() {
    let result = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().pubkey(update::UPDATER_PUBKEY).build())
        .setup(|app| {
            let (adapters, snapshot): (Vec<Arc<dyn CliAdapter>>, PathBuf) = if fake_mode() {
                let mut list: Vec<Arc<dyn CliAdapter>> = vec![
                    Arc::new(FakeAdapter(catalog::schema::Cli::Az)),
                    Arc::new(FakeAdapter(catalog::schema::Cli::Pac)),
                ];
                if std::env::var("BRIDGE_FAKE_OPTIONAL_CLIS").is_ok_and(|v| v == "1") {
                    list.push(Arc::new(FakeAdapter(catalog::schema::Cli::Azd)));
                    list.push(Arc::new(FakeAdapter(catalog::schema::Cli::Func)));
                    list.push(Arc::new(FakeAdapter(catalog::schema::Cli::Kubectl)));
                }
                (list, paths::fixtures_dir().join("catalog").join("snapshot"))
            } else {
                let script = resource(app, "scripts/az_dump_commands.py", "scripts/az_dump_commands.py");
                (
                    vec![
                        Arc::new(AzAdapter::new(script)),
                        Arc::new(PacAdapter::new()),
                        Arc::new(AzdAdapter::new()),
                        Arc::new(FuncAdapter::new()),
                        Arc::new(KubectlAdapter::new()),
                    ],
                    resource(app, "catalog", "resources/catalog"),
                )
            };
            let cache_dir = if fake_mode() { paths::bridge_home().join("catalog-fake") } else { paths::bridge_home().join("catalog") };
            let overlays = resource(app, "overlays", "../catalog/overlays");
            let resolver_dir = resource(app, "resolvers", "../resolvers");
            let catalog = Arc::new(
                CatalogService::new(adapters, cache_dir, Some(snapshot), Some(overlays)).with_resolver_dir(Some(resolver_dir)),
            );
            catalog.load_cached();
            let handle = app.handle().clone();
            let bg = Arc::clone(&catalog);
            std::thread::spawn(move || {
                bg.refresh(&|statuses| {
                    let _ = handle.emit("catalog://updated", statuses);
                });
            });
            let runner = Arc::new(runner::Runner::new());
            let contexts = Arc::new(contexts::Contexts::new());
            let history = tauri::async_runtime::block_on(open_history(&paths::bridge_home().join("history.db")))?;
            let store = Arc::new(tauri::async_runtime::block_on(open_contexts(&paths::bridge_home()))?);
            app.manage(ipc::AppState {
                catalog,
                runner,
                contexts,
                history,
                store,
                switching: tokio::sync::Mutex::new(()),
                run_gate: std::sync::Mutex::new(()),
                switch_in_progress: std::sync::atomic::AtomicBool::new(false),
                resolver_cache: Arc::new(resolvers::cache::ResolverCache::new()),
                resolver_epoch: std::sync::atomic::AtomicU64::new(0),
                runbooks: runbooks::store::RunbookStore::new(paths::bridge_home().join("runbooks")),
            });
            let settings = ipc::SettingsState {
                store: Arc::new(settings::SettingsStore::open(paths::bridge_home().join("settings.json"))),
            };
            let theme = settings.store.get().ok().map(|s| s.theme);
            app.manage(settings);
            app.manage(update::UpdateState::new());
            // Create the main window after state + history.db are ready, and in debug/fake-runner
            // mode pass WebView2 CDP args + data_directory via API (WebView2 150+ ignores env vars
            // when running elevated, e.g. on GitHub Actions windows-latest).
            if let Some(mut win_cfg) = app.config().app.windows.first().cloned() {
                win_cfg.create = true;
                #[cfg(all(windows, any(debug_assertions, feature = "dev-bins")))]
                if fake_mode() {
                    if let Ok(args) = std::env::var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS") {
                        let trimmed = args.trim();
                        if !trimmed.is_empty() {
                            win_cfg.additional_browser_args = Some(trimmed.to_string());
                        }
                    }
                }
                #[allow(unused_mut)]
                let mut builder = tauri::WebviewWindowBuilder::from_config(app.handle(), &win_cfg)?;
                #[cfg(all(windows, any(debug_assertions, feature = "dev-bins")))]
                if fake_mode() {
                    if let Ok(dir) = std::env::var("WEBVIEW2_USER_DATA_FOLDER") {
                        let trimmed = dir.trim();
                        if !trimmed.is_empty() {
                            builder = builder.data_directory(PathBuf::from(trimmed));
                        }
                    }
                }
                builder.build()?;
            }
            if let Some(t) = theme {
                ipc::apply_window_theme(app.handle(), t);
            }
            update::spawn_loop(app.handle().clone());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            ipc::search_index,
            ipc::get_command,
            ipc::catalog_status,
            ipc::run_command,
            ipc::run_write,
            ipc::run_resize,
            ipc::cancel_run,
            ipc::shell_start,
            ipc::shell_write,
            ipc::shell_resize,
            ipc::get_context,
            ipc::list_subscriptions,
            ipc::set_subscription,
            ipc::list_pac_profiles,
            ipc::select_pac_profile,
            ipc::select_environment,
            ipc::list_kube_contexts,
            ipc::select_kube_context,
            ipc::list_history,
            ipc::query_audit,
            ipc::export_audit,
            ipc::run_gate,
            ipc::list_contexts,
            ipc::active_context,
            ipc::create_context,
            ipc::update_context,
            ipc::delete_context,
            ipc::switch_context,
            ipc::environment_type,
            ipc::resolve,
            ipc::list_runbooks,
            ipc::get_runbook,
            ipc::create_runbook,
            ipc::save_runbook,
            ipc::export_runbook,
            ipc::save_export,
            ipc::import_runbook,
            ipc::list_runbook_libraries,
            ipc::pick_runbook_library_folder,
            ipc::add_runbook_library,
            ipc::remove_runbook_library,
            ipc::copy_runbook_to_personal,
            ipc::refresh_runbook_library,
            ipc::get_settings,
            ipc::set_settings,
            ipc::ai_suggest,
            ipc::ai_test_connection,
            ipc::ai_set_api_key,
            ipc::ai_clear_api_key,
            ipc::policy_status,
            ipc::command_block,
            ipc::update_status,
            ipc::check_for_updates,
            ipc::install_update,
        ])
        .run(tauri::generate_context!());
    if let Err(err) = result {
        eprintln!("Bridge failed to start: {err}");
        std::process::exit(1);
    }
}

/// History is nice to have; a locked, read-only or corrupt `history.db` must never stop Bridge
/// from launching. Fall back to an in-memory history for this session.
async fn open_history(path: &std::path::Path) -> error::AppResult<history::History> {
    match history::History::open(path).await {
        Ok(h) => Ok(h),
        Err(err) => {
            eprintln!("History could not be opened, so this session keeps it in memory: {err}");
            history::History::in_memory().await
        }
    }
}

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

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn unopenable_history_falls_back_to_memory() {
        // A directory where the DB file should be can never be opened as SQLite.
        let dir = std::env::temp_dir().join(format!("bridge-history-dir-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        assert!(history::History::open(&dir).await.is_err());
        let h = open_history(&dir).await.unwrap();
        let id = h
            .record(history::NewEntry {
                ts: 1,
                cli: "az".into(),
                command_id: None,
                argv: vec!["az".into()],
                context: serde_json::json!({}),
                exit_code: Some(0),
                duration_ms: 0,
                confirmation: None,
                policy_blocked: false,
            })
            .await
            .unwrap();
        assert!(id > 0);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
