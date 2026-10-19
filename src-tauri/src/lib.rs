pub mod catalog;
pub mod contexts;
pub mod error;
pub mod history;
pub mod ipc;
pub mod paths;
pub mod redact;
pub mod runner;

use std::path::PathBuf;
use std::sync::Arc;

use catalog::adapter::{CliAdapter, Launcher};
use catalog::az::AzAdapter;
use catalog::pac::PacAdapter;
use catalog::service::CatalogService;
use tauri::{Emitter, Manager};

/// `BRIDGE_FAKE_RUNNER=1` (e2e only): fixture catalog and an echo "CLI".
pub fn fake_mode() -> bool {
    std::env::var("BRIDGE_FAKE_RUNNER").is_ok_and(|v| v == "1")
}

/// Dev builds read straight from the repo; release builds from bundled resources.
fn resource(app: &tauri::App, bundled: &str, dev: &str) -> PathBuf {
    if cfg!(debug_assertions) {
        return PathBuf::from(env!("CARGO_MANIFEST_DIR")).join(dev);
    }
    app.path().resource_dir().map(|d| d.join(bundled)).unwrap_or_else(|_| PathBuf::from(bundled))
}

struct FakeAdapter;

impl CliAdapter for FakeAdapter {
    fn cli(&self) -> catalog::schema::Cli {
        catalog::schema::Cli::Az
    }
    fn locate(&self) -> Option<Launcher> {
        // fake-cli.exe (src/bin/fake_cli.rs) sits next to bridge.exe and echoes its argv,
        // so e2e can assert that exactly the previewed argv ran. No shell is involved.
        let program = std::env::current_exe().ok()?.with_file_name("fake-cli.exe");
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
        .setup(|app| {
            let (adapters, snapshot): (Vec<Arc<dyn CliAdapter>>, PathBuf) = if fake_mode() {
                (vec![Arc::new(FakeAdapter)], paths::fixtures_dir().join("catalog").join("snapshot"))
            } else {
                let script = resource(app, "scripts/az_dump_commands.py", "scripts/az_dump_commands.py");
                (
                    vec![Arc::new(AzAdapter::new(script)), Arc::new(PacAdapter::new())],
                    resource(app, "catalog", "resources/catalog"),
                )
            };
            let cache_dir = if fake_mode() { paths::bridge_home().join("catalog-fake") } else { paths::bridge_home().join("catalog") };
            let overlays = resource(app, "overlays", "../catalog/overlays");
            let catalog = Arc::new(CatalogService::new(adapters, cache_dir, Some(snapshot), Some(overlays)));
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
            let history = tauri::async_runtime::block_on(history::History::open(&paths::bridge_home().join("history.db")))?;
            app.manage(ipc::AppState { catalog, runner, contexts, history });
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
            ipc::list_history,
        ])
        .run(tauri::generate_context!());
    if let Err(err) = result {
        eprintln!("Bridge failed to start: {err}");
    }
}
