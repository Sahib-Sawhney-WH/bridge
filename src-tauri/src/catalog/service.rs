use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, RwLock};

use serde::Serialize;

use super::adapter::{CliAdapter, Launcher};
use super::cache::{self, CatalogFile};
use super::overlay;
use super::schema::{Cli, CommandSchema, IndexEntry};
use crate::resolvers::{self, Resolver};

#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum CatalogState {
    Ready,
    Building,
    Missing,
    Error,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CatalogStatus {
    pub cli: Cli,
    pub state: CatalogState,
    pub version: Option<String>,
    pub commands: usize,
    pub generated_at: Option<u64>,
    pub skipped: Vec<String>,
    pub message: Option<String>,
}

#[derive(Clone)]
struct Entry {
    status: CatalogStatus,
    commands: Arc<Vec<CommandSchema>>,
    launcher: Option<Launcher>,
    resolvers: Arc<Vec<Resolver>>,
}

pub struct CatalogService {
    adapters: Vec<Arc<dyn CliAdapter>>,
    cache_dir: PathBuf,
    snapshot_dir: Option<PathBuf>,
    overlay_dir: Option<PathBuf>,
    resolver_dir: Option<PathBuf>,
    entries: RwLock<HashMap<Cli, Entry>>,
}

impl CatalogService {
    pub fn new(adapters: Vec<Arc<dyn CliAdapter>>, cache_dir: PathBuf, snapshot_dir: Option<PathBuf>, overlay_dir: Option<PathBuf>) -> Self {
        let entries = adapters
            .iter()
            .map(|a| {
                let status = CatalogStatus {
                    cli: a.cli(),
                    state: CatalogState::Building,
                    version: None,
                    commands: 0,
                    generated_at: None,
                    skipped: vec![],
                    message: None,
                };
                (a.cli(), Entry { status, commands: Arc::new(vec![]), launcher: None, resolvers: Arc::new(vec![]) })
            })
            .collect();
        CatalogService { adapters, cache_dir, snapshot_dir, overlay_dir, resolver_dir: None, entries: RwLock::new(entries) }
    }

    fn dirs(&self) -> Vec<PathBuf> {
        std::iter::once(self.cache_dir.clone()).chain(self.snapshot_dir.clone()).collect()
    }

    fn set(&self, cli: Cli, update: impl FnOnce(&mut Entry)) {
        if let Ok(mut entries) = self.entries.write() {
            if let Some(e) = entries.get_mut(&cli) {
                update(e);
            }
        }
    }

    fn load_overlays(&self) -> Vec<(String, overlay::OverlayFile)> {
        // A broken overlay file must never block the catalog or other overlays; overlays are optional by design.
        self.overlay_dir.as_deref().map(overlay::load_dir_lenient).unwrap_or_default()
    }

    /// Where `resolvers/*.yaml` live. Without it no field gets a dropdown.
    pub fn with_resolver_dir(mut self, dir: Option<PathBuf>) -> Self {
        self.resolver_dir = dir;
        self
    }

    /// `cli`'s resolvers, vetted against `commands` (this catalog, overlays applied). Each skipped
    /// one is logged by file, id and reason; never its argv or any output.
    fn load_resolvers(&self, cli: Cli, commands: &[CommandSchema]) -> Vec<Resolver> {
        let Some(dir) = self.resolver_dir.as_deref() else { return vec![] };
        let loaded = resolvers::load_dir(dir, cli, |id| commands.iter().find(|c| c.id == id).map(|c| c.risk));
        for reason in &loaded.skipped {
            eprintln!("Resolver skipped: {reason}");
        }
        loaded.resolvers
    }

    /// Every path that fills `entries` (cache, bundled snapshot, rebuild) comes through here,
    /// so overlays and resolvers always apply. Applying them twice is harmless.
    fn install(&self, mut file: CatalogFile, state: CatalogState) {
        overlay::apply(&mut file.commands, &self.load_overlays());
        let loaded = self.load_resolvers(file.cli, &file.commands);
        resolvers::assign(&mut file.commands, &loaded);
        self.set(file.cli, |e| {
            e.status.state = state;
            e.status.version = Some(file.version.clone());
            e.status.commands = file.commands.len();
            e.status.generated_at = Some(file.generated_at);
            e.status.skipped = file.skipped.clone();
            e.status.message = None;
            e.commands = Arc::new(file.commands);
            e.resolvers = Arc::new(loaded);
        });
    }

    /// `cli`'s loaded resolver `id`. Ids are unique across CLIs (enforced at load).
    pub fn resolver(&self, cli: Cli, id: &str) -> Option<Resolver> {
        let entries = self.entries.read().ok()?;
        entries.get(&cli)?.resolvers.iter().find(|r| r.id == id).cloned()
    }

    /// Fast startup path: newest valid cache or bundled snapshot per CLI, no process launches.
    pub fn load_cached(&self) {
        for a in &self.adapters {
            if let Some(file) = cache::read_first(&self.dirs(), a.cli(), None) {
                self.install(file, CatalogState::Building);
            }
        }
    }

    /// Slow path (run off the UI thread): locate each CLI, check its version, rebuild if needed.
    pub fn refresh(&self, on_change: &dyn Fn(Vec<CatalogStatus>)) {
        for a in &self.adapters {
            let cli = a.cli();
            let Some(launcher) = a.locate() else {
                self.set(cli, |e| {
                    e.status.state = CatalogState::Missing;
                    e.status.message = Some(format!("{} not found", cli.program()));
                    e.status.commands = 0;
                    e.commands = Arc::new(vec![]);
                    e.resolvers = Arc::new(vec![]);
                    e.launcher = None;
                });
                on_change(self.statuses());
                continue;
            };
            self.set(cli, |e| e.launcher = Some(launcher.clone()));
            let version = match a.version(&launcher) {
                Ok(v) => v,
                Err(err) => {
                    self.set(cli, |e| {
                        e.status.state = CatalogState::Error;
                        e.status.message = Some(err.to_string());
                    });
                    on_change(self.statuses());
                    continue;
                }
            };
            let current = self.entries.read().ok().and_then(|m| m.get(&cli).and_then(|e| e.status.version.clone()));
            if current.as_deref() == Some(version.as_str()) {
                self.set(cli, |e| {
                    e.status.state = CatalogState::Ready;
                    e.status.message = None;
                });
                on_change(self.statuses());
                continue;
            }
            if let Some(file) = cache::read_first(&self.dirs(), cli, Some(&version)) {
                self.install(file, CatalogState::Ready);
                on_change(self.statuses());
                continue;
            }
            self.set(cli, |e| e.status.state = CatalogState::Building);
            on_change(self.statuses());
            match a.dump(&launcher, &version) {
                Ok(dump) => {
                    // Cache the raw generated catalog without overlays baked in; `install` applies
                    // overlays on every load so overlay edits/removals take effect immediately.
                    let file = CatalogFile { cli, version, generated_at: cache::now_ms(), commands: dump.commands, skipped: dump.skipped };
                    let write_error = cache::write(&self.cache_dir, &file).err();
                    self.install(file, CatalogState::Ready);
                    if let Some(err) = write_error {
                        self.set(cli, |e| e.status.message = Some(format!("Catalog not saved: {err}")));
                    }
                }
                Err(err) => self.set(cli, |e| {
                    e.status.state = CatalogState::Error;
                    e.status.message = Some(err.to_string());
                }),
            }
            on_change(self.statuses());
        }
    }

    pub fn statuses(&self) -> Vec<CatalogStatus> {
        let Ok(entries) = self.entries.read() else { return vec![] };
        Cli::ALL.iter().filter_map(|c| entries.get(c).map(|e| e.status.clone())).collect()
    }

    pub fn index(&self) -> Vec<IndexEntry> {
        let Ok(entries) = self.entries.read() else { return vec![] };
        entries.values().flat_map(|e| e.commands.iter().map(IndexEntry::from)).collect()
    }

    pub fn command(&self, id: &str) -> Option<CommandSchema> {
        let entries = self.entries.read().ok()?;
        entries.values().find_map(|e| e.commands.iter().find(|c| c.id.eq_ignore_ascii_case(id)).cloned())
    }

    pub fn all_commands(&self) -> Vec<CommandSchema> {
        let Ok(entries) = self.entries.read() else { return vec![] };
        Cli::ALL
            .iter()
            .filter_map(|c| entries.get(c))
            .flat_map(|e| e.commands.iter().cloned())
            .collect()
    }

    pub fn launcher(&self, cli: Cli) -> Option<Launcher> {
        let cached = self.entries.read().ok()?.get(&cli)?.launcher.clone();
        cached.or_else(|| self.adapters.iter().find(|a| a.cli() == cli)?.locate())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::catalog::adapter::DumpResult;
    use crate::catalog::schema::*;
    use crate::error::{AppError, AppResult};
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct Fake {
        version: &'static str,
        present: bool,
        dumps: AtomicUsize,
    }

    fn cmd(id: &str) -> CommandSchema {
        CommandSchema {
            id: id.into(),
            cli: Cli::Az,
            path: id.split(' ').skip(1).map(String::from).collect(),
            summary: "Thing".into(),
            description: None,
            examples: vec![],
            risk: Risk::Low,
            status: None,
            supports_json_output: true,
            result_fields: vec![],
            params: vec![],
            source: Source { generated_from: GeneratedFrom::Knack, cli_version: "1".into(), overlay: None },
        }
    }

    impl CliAdapter for Fake {
        fn cli(&self) -> Cli {
            Cli::Az
        }
        fn locate(&self) -> Option<Launcher> {
            self.present.then(|| Launcher { program: "python.exe".into(), prefix_args: vec![], env: vec![] })
        }
        fn version(&self, _: &Launcher) -> AppResult<String> {
            Ok(self.version.into())
        }
        fn dump(&self, _: &Launcher, _: &str) -> AppResult<DumpResult> {
            self.dumps.fetch_add(1, Ordering::SeqCst);
            if self.version == "broken" {
                return Err(AppError::Process("boom".into()));
            }
            Ok(DumpResult { commands: vec![cmd("az group list")], skipped: vec!["x: y".into()] })
        }
    }

    fn service(fake: Arc<Fake>, dir: &std::path::Path) -> CatalogService {
        CatalogService::new(vec![fake], dir.to_path_buf(), None, None)
    }

    #[test]
    fn builds_once_then_uses_cache() {
        let dir = tempfile::tempdir().unwrap();
        let fake = Arc::new(Fake { version: "2.81.0", present: true, dumps: AtomicUsize::new(0) });
        let s = service(fake.clone(), dir.path());
        s.refresh(&|_| {});
        assert_eq!(fake.dumps.load(Ordering::SeqCst), 1);
        assert_eq!(s.statuses()[0].state, CatalogState::Ready);
        assert_eq!(s.statuses()[0].skipped.len(), 1);
        assert_eq!(s.index()[0].id, "az group list");
        assert!(s.command("az group list").is_some());
        assert!(s.launcher(Cli::Az).is_some());

        let s2 = service(fake.clone(), dir.path());
        s2.load_cached();
        assert_eq!(s2.index().len(), 1);
        s2.refresh(&|_| {});
        assert_eq!(fake.dumps.load(Ordering::SeqCst), 1, "same version must not rebuild");
    }

    #[test]
    fn missing_cli_is_reported() {
        let dir = tempfile::tempdir().unwrap();
        let s = service(Arc::new(Fake { version: "1", present: false, dumps: AtomicUsize::new(0) }), dir.path());
        s.refresh(&|_| {});
        assert_eq!(s.statuses()[0].state, CatalogState::Missing);
        assert_eq!(s.statuses()[0].message.as_deref(), Some("az not found"));
    }

    #[test]
    fn failed_dump_keeps_previous_commands() {
        let dir = tempfile::tempdir().unwrap();
        let good = Arc::new(Fake { version: "1", present: true, dumps: AtomicUsize::new(0) });
        service(good, dir.path()).refresh(&|_| {});
        let s = service(Arc::new(Fake { version: "broken", present: true, dumps: AtomicUsize::new(0) }), dir.path());
        s.load_cached();
        s.refresh(&|_| {});
        assert_eq!(s.statuses()[0].state, CatalogState::Error);
        assert_eq!(s.index().len(), 1);
    }

    #[test]
    fn overlays_apply_to_cached_catalogs() {
        let cache_dir = tempfile::tempdir().unwrap();
        let overlay_dir = tempfile::tempdir().unwrap();
        let mut show = cmd("az demo show");
        show.risk = Risk::Low;
        let mut del = cmd("az demo delete");
        del.risk = Risk::High;
        let file = CatalogFile { cli: Cli::Az, version: "1".into(), generated_at: 1, commands: vec![show, del], skipped: vec![] };
        cache::write(cache_dir.path(), &file).unwrap();
        std::fs::write(
            overlay_dir.path().join("x.yaml"),
            "commands:
  \"az demo show\":
    risk: high
    summary: Shows a secret value.
",
        )
        .unwrap();
        let fake = Arc::new(Fake { version: "1", present: true, dumps: AtomicUsize::new(0) });
        let svc = CatalogService::new(vec![fake], cache_dir.path().to_path_buf(), None, Some(overlay_dir.path().to_path_buf()));
        svc.load_cached();
        let c = svc.command("az demo show").unwrap();
        assert_eq!(c.risk, Risk::High);
        assert_eq!(c.summary, "Shows a secret value.");
        assert_eq!(c.source.overlay.as_deref(), Some("x.yaml"));
        assert!(svc.index().iter().any(|e| e.id == "az demo show" && e.risk == Risk::High));
    }

    fn string_param(name: &str, aliases: &[&str]) -> ParamSchema {
        ParamSchema {
            name: name.into(),
            aliases: aliases.iter().map(|a| a.to_string()).collect(),
            kind: ParamType::String,
            required: true,
            default: None,
            choices: None,
            help: String::new(),
            secret: None,
            resolver: None,
            group: None,
        }
    }

    #[test]
    fn resolvers_are_assigned_on_load_and_risky_ones_refused() {
        let cache_dir = tempfile::tempdir().unwrap();
        let resolver_dir = tempfile::tempdir().unwrap();
        let mut del = cmd("az group delete");
        del.risk = Risk::High;
        del.params = vec![string_param("--resource-group", &["-g"])];
        let file = CatalogFile { cli: Cli::Az, version: "1".into(), generated_at: 1, commands: vec![cmd("az group list"), del], skipped: vec![] };
        cache::write(cache_dir.path(), &file).unwrap();
        std::fs::write(
            resolver_dir.path().join("az.yaml"),
            r#"resolvers:
  resource-group: { params: ["--resource-group", "-g"], cli: az, argv: ["az", "group", "list", "-o", "json"], parse: json, value: name }
  wipe: { params: ["--name"], cli: az, argv: ["az", "group", "delete", "--yes"], parse: json, value: name }
"#,
        )
        .unwrap();
        let fake = Arc::new(Fake { version: "1", present: true, dumps: AtomicUsize::new(0) });
        let svc = CatalogService::new(vec![fake], cache_dir.path().to_path_buf(), None, None)
            .with_resolver_dir(Some(resolver_dir.path().to_path_buf()));
        svc.load_cached();
        let c = svc.command("az group delete").unwrap();
        assert_eq!(c.params[0].resolver.as_deref(), Some("resource-group"));
        assert_eq!(svc.resolver(Cli::Az, "resource-group").map(|r| r.argv), Some(vec!["az".into(), "group".into(), "list".into(), "-o".into(), "json".into()]));
        assert!(svc.resolver(Cli::Pac, "resource-group").is_none(), "looked up for one CLI only");
        assert!(svc.resolver(Cli::Az, "wipe").is_none(), "a delete can never be a resolver");
        assert!(svc.resolver(Cli::Az, "nope").is_none());
    }

    #[test]
    fn without_a_resolver_dir_nothing_is_assigned() {
        let cache_dir = tempfile::tempdir().unwrap();
        let mut del = cmd("az group delete");
        del.params = vec![string_param("--resource-group", &["-g"])];
        let file = CatalogFile { cli: Cli::Az, version: "1".into(), generated_at: 1, commands: vec![del], skipped: vec![] };
        cache::write(cache_dir.path(), &file).unwrap();
        let fake = Arc::new(Fake { version: "1", present: true, dumps: AtomicUsize::new(0) });
        let svc = service(fake, cache_dir.path());
        svc.load_cached();
        assert_eq!(svc.command("az group delete").unwrap().params[0].resolver, None);
    }
}
