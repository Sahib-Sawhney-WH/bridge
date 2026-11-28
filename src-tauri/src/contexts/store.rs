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

/// Per-context environment variables. Default leaves everything unset (using `~/.azure`, `~/.kube/config`, `~/.azd`).
/// Non-default contexts isolate `az` (`AZURE_CONFIG_DIR`), `kubectl` (`KUBECONFIG`), and `azd` (`AZD_CONFIG_DIR`)
/// under `~/.bridge/contexts/<id>/`. `func` inherits `AZURE_CONFIG_DIR`.
pub fn env_for(ctx: &Context) -> Vec<(String, String)> {
    let Some(az_dir) = ctx.az_config_dir.as_ref() else {
        return vec![];
    };
    let mut env = vec![("AZURE_CONFIG_DIR".to_string(), az_dir.to_string_lossy().into_owned())];
    if let Some(base) = az_dir.parent() {
        env.push(("KUBECONFIG".to_string(), base.join("kube").join("config").to_string_lossy().into_owned()));
        env.push(("AZD_CONFIG_DIR".to_string(), base.join("azd").to_string_lossy().into_owned()));
    }
    env
}

#[cfg(unix)]
fn set_private_dir_perms(path: &Path) {
    use std::os::unix::fs::PermissionsExt;
    let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700));
}

#[cfg(not(unix))]
fn set_private_dir_perms(_path: &Path) {}

fn create_private_dir(path: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(path)?;
    set_private_dir_perms(path);
    Ok(())
}

/// Ensures the per-context `az`, `kube`, and `azd` directories exist (also upgrades contexts created
/// before Part F). Best-effort; Default has no isolated directories.
pub fn ensure_context_dirs(ctx: &Context) {
    let Some(az_dir) = ctx.az_config_dir.as_ref() else {
        return;
    };
    let _ = create_private_dir(az_dir);
    if let Some(base) = az_dir.parent() {
        set_private_dir_perms(base);
        let _ = create_private_dir(&base.join("kube"));
        let _ = create_private_dir(&base.join("azd"));
    }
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
        if let Some(dir) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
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
        let _ = sqlx::query("CREATE UNIQUE INDEX IF NOT EXISTS contexts_name_nocase ON contexts (name COLLATE NOCASE)")
            .execute(&pool)
            .await;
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
        let base = self.root.join(&id);
        let dir = base.join("az");
        create_private_dir(&self.root)?;
        create_private_dir(&base)?;
        create_private_dir(&dir)?;
        create_private_dir(&base.join("kube"))?;
        create_private_dir(&base.join("azd"))?;
        let now = crate::catalog::cache::now_ms() as i64;
        let inserted = sqlx::query("INSERT INTO contexts (id, name, production, az_config_dir, created_at) VALUES (?, ?, ?, ?, ?)")
            .bind(&id)
            .bind(&name)
            .bind(production as i64)
            .bind(dir.to_string_lossy().into_owned())
            .bind(now)
            .execute(&self.pool)
            .await;
        if let Err(err) = inserted {
            let _ = std::fs::remove_dir_all(&base);
            return Err(err.into());
        }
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
            ctx.pac_profile = Some(p.trim().to_string()).filter(|s| !s.is_empty());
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
        if let Some(dir) = ctx.az_config_dir.as_deref().and_then(Path::parent) {
            if is_under(dir, &self.root) {
                match std::fs::remove_dir_all(dir) {
                    Ok(()) => {}
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                    Err(_) => {
                        return Err(AppError::Invalid(format!(
                            "Couldn't remove the sign-in folder for '{}'. Close any az windows using it and try again.",
                            ctx.name
                        )));
                    }
                }
            }
        }
        sqlx::query("DELETE FROM contexts WHERE id = ?").bind(id).execute(&self.pool).await?;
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
        let base = dir.parent().unwrap();
        assert!(dir.is_dir() && dir.starts_with(&r));
        assert!(base.join("kube").is_dir());
        assert!(base.join("azd").is_dir());
        assert_eq!(
            env_for(&c),
            vec![
                ("AZURE_CONFIG_DIR".to_string(), dir.to_string_lossy().into_owned()),
                ("KUBECONFIG".to_string(), base.join("kube").join("config").to_string_lossy().into_owned()),
                ("AZD_CONFIG_DIR".to_string(), base.join("azd").to_string_lossy().into_owned()),
            ]
        );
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
        let trimmed = s.update(&c.id, ContextPatch { pac_profile: Some(" prod ".into()), ..Default::default() }).await.unwrap();
        assert_eq!(trimmed.pac_profile.as_deref(), Some("prod"));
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

    #[tokio::test]
    async fn delete_leaves_a_folder_outside_root_but_removes_the_row() {
        let s = ContextStore::in_memory(root()).await.unwrap();
        let c = s.create("Contoso", false).await.unwrap();
        let outside = root();
        let outside_az = outside.join("az");
        std::fs::create_dir_all(&outside_az).unwrap();
        sqlx::query("UPDATE contexts SET az_config_dir = ? WHERE id = ?")
            .bind(outside_az.to_string_lossy().into_owned())
            .bind(&c.id)
            .execute(&s.pool)
            .await
            .unwrap();
        s.delete(&c.id).await.unwrap();
        assert!(outside.exists());
        assert_eq!(s.list().await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn delete_succeeds_when_the_folder_is_already_gone() {
        let s = ContextStore::in_memory(root()).await.unwrap();
        let c = s.create("Contoso", false).await.unwrap();
        let ctx_dir = c.az_config_dir.clone().unwrap().parent().unwrap().to_path_buf();
        std::fs::remove_dir_all(&ctx_dir).unwrap();
        s.delete(&c.id).await.unwrap();
        assert_eq!(s.list().await.unwrap().len(), 1);
    }

    #[test]
    fn is_under_rejects_outside_and_root_itself() {
        let r = root();
        let inside = r.join("abc");
        let outside = root();
        std::fs::create_dir_all(&inside).unwrap();
        assert!(is_under(&inside, &r));
        assert!(is_under(&inside.join("..").join("abc"), &r));
        assert!(!is_under(&r, &r));
        assert!(!is_under(&inside.join(".."), &r));
        assert!(!is_under(&inside.join("..").join("..").join(outside.file_name().unwrap()), &r));
        assert!(!is_under(&std::env::temp_dir(), &r));
        assert!(!is_under(&r.join("missing"), &r));

        // A symlink inside `root` pointing outside must resolve outside and be rejected.
        let link = r.join("escape");
        #[cfg(unix)]
        let linked = std::os::unix::fs::symlink(&outside, &link).is_ok();
        #[cfg(windows)]
        let linked = std::os::windows::fs::symlink_dir(&outside, &link).is_ok();
        if linked {
            assert!(!is_under(&link, &r));
        }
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
