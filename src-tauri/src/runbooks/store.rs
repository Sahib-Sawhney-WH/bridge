//! The runbook folder: one `<slug>.yaml` per runbook. Text in, text out: the store never re-serializes
//! a file, so hand-written comments and layout survive every save.
use super::inspect::{inspect_with_policy, StepInfo};
use super::library::LibraryInfo;
use super::{parse_yaml, slugify, valid_slug, validate, yaml_str, RunbookFile};
use crate::catalog::schema::{CommandSchema, Risk};
use crate::error::{AppError, AppResult};
use serde::Serialize;
use std::path::{Path, PathBuf};

const MAX_BYTES: usize = 1024 * 1024;
const TOO_BIG: &str = "This file is too big to be a runbook (over 1 MB).";
const STALE: &str = "This runbook changed on disk. Reopen it to see the changes.";
pub const READ_ONLY_MSG: &str = "This runbook library is read-only. Copy the runbook to Personal to edit it.";

type Command<'a> = &'a dyn Fn(&str) -> Option<CommandSchema>;

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct LoadedRunbook {
    pub slug: String,
    /// The file's exact content. The UI edits it in place.
    pub text: String,
    /// The parsed view of `text`, for display only.
    pub runbook: RunbookFile,
    pub steps: Vec<StepInfo>,
    pub warnings: Vec<String>,
    /// The file's modified time, in ms since the epoch.
    pub modified: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub library_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub library_name: Option<String>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub read_only: bool,
}

fn is_false(b: &bool) -> bool {
    !*b
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RunbookSummary {
    pub slug: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub step_count: usize,
    pub has_high_risk: bool,
    #[serde(default, skip_serializing_if = "is_false")]
    pub has_blocked: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub library_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub library_name: Option<String>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub read_only: bool,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RunbookList {
    pub runbooks: Vec<RunbookSummary>,
    /// "file: reason" for each file that couldn't be read as a runbook.
    pub skipped: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub libraries: Vec<LibraryInfo>,
}

#[derive(Clone, Debug)]
pub struct RunbookStore {
    dir: PathBuf,
    library_id: Option<String>,
    library_name: Option<String>,
    read_only: bool,
}

fn invalid(msg: impl Into<String>) -> AppError {
    AppError::Invalid(msg.into())
}

fn modified_ms(path: &Path) -> AppResult<u64> {
    let t = std::fs::metadata(path)?.modified()?;
    Ok(t.duration_since(std::time::UNIX_EPOCH).map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX)))
}

/// Parses, validates and inspects `text` under `policy`. The first refusal wins.
fn check_with_policy(
    text: &str,
    command: Command,
    policy: &crate::policy::AdminPolicy,
) -> AppResult<(RunbookFile, Vec<StepInfo>, Vec<String>)> {
    if text.len() > MAX_BYTES {
        return Err(invalid(TOO_BIG));
    }
    let rb = parse_yaml(text).map_err(invalid)?;
    let (steps, warnings) = inspect_with_policy(&rb, command, policy).map_err(invalid)?;
    Ok((rb, steps, warnings))
}

fn check(text: &str, command: Command) -> AppResult<(RunbookFile, Vec<StepInfo>, Vec<String>)> {
    let policy = crate::policy::read_admin_policy();
    check_with_policy(text, command, &policy)
}

impl RunbookStore {
    pub fn new(dir: PathBuf) -> Self {
        RunbookStore { dir, library_id: None, library_name: None, read_only: false }
    }

    pub fn for_library(dir: PathBuf, id: String, name: String, read_only: bool) -> Self {
        RunbookStore { dir, library_id: Some(id), library_name: Some(name), read_only }
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    pub fn is_read_only(&self) -> bool {
        self.read_only
    }

    fn verify_contained(&self, file: &Path) -> AppResult<()> {
        let root = std::fs::canonicalize(&self.dir)?;
        let target = std::fs::canonicalize(file)?;
        if !target.starts_with(&root) {
            return Err(invalid("Runbook file points outside its library folder."));
        }
        Ok(())
    }

    fn path(&self, slug: &str) -> AppResult<PathBuf> {
        if !valid_slug(slug) {
            return Err(invalid("That isn't a valid runbook name."));
        }
        Ok(self.dir.join(format!("{slug}.yaml")))
    }

    /// Creates a brand-new runbook file exclusively (`create_new(true)`), advancing `-2`, `-3`, ...
    /// on collision so concurrent creates/copies can never silently overwrite each other.
    fn write_exclusive(&self, name: &str, bytes: &[u8]) -> AppResult<String> {
        use std::io::Write;
        std::fs::create_dir_all(&self.dir)?;
        let base = slugify(name);
        let mut slug = base.clone();
        let mut n = 2usize;
        loop {
            let target = self.dir.join(format!("{slug}.yaml"));
            // Skip broken symlinks as well as existing files.
            if std::fs::symlink_metadata(&target).is_err() {
                match std::fs::OpenOptions::new().write(true).create_new(true).open(&target) {
                    Ok(mut file) => {
                        if let Err(err) = file.write_all(bytes) {
                            let _ = std::fs::remove_file(&target);
                            return Err(err.into());
                        }
                        return Ok(slug);
                    }
                    Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {}
                    Err(err) => return Err(err.into()),
                }
            }
            let suffix = format!("-{n}");
            let keep = base.chars().take(60 - suffix.len()).collect::<String>();
            slug = format!("{}{suffix}", keep.trim_end_matches('-'));
            n += 1;
        }
    }

    /// Writes a unique temp file, then renames it over the target (which replaces an existing file).
    fn write_atomic(&self, slug: &str, bytes: &[u8]) -> AppResult<()> {
        std::fs::create_dir_all(&self.dir)?;
        let target = self.dir.join(format!("{slug}.yaml"));
        let tmp = self.dir.join(format!("{slug}.{}.yaml.tmp", uuid::Uuid::new_v4()));
        let result = std::fs::write(&tmp, bytes).and_then(|()| std::fs::rename(&tmp, &target));
        if result.is_err() {
            let _ = std::fs::remove_file(&tmp);
        }
        Ok(result?)
    }

    fn loaded_with_policy(
        &self,
        slug: &str,
        text: String,
        command: Command,
        policy: &crate::policy::AdminPolicy,
    ) -> AppResult<LoadedRunbook> {
        let (runbook, steps, warnings) = check_with_policy(&text, command, policy)?;
        let modified = modified_ms(&self.dir.join(format!("{slug}.yaml")))?;
        Ok(LoadedRunbook {
            slug: slug.to_string(),
            text,
            runbook,
            steps,
            warnings,
            modified,
            library_id: self.library_id.clone(),
            library_name: self.library_name.clone(),
            read_only: self.read_only,
        })
    }

    pub fn list(&self, command: Command) -> RunbookList {
        let policy = crate::policy::read_admin_policy();
        self.list_with_policy(command, &policy)
    }

    pub fn list_with_policy(&self, command: Command, policy: &crate::policy::AdminPolicy) -> RunbookList {
        let mut runbooks = Vec::new();
        let mut skipped = Vec::new();
        let entries = std::fs::read_dir(&self.dir).map(|e| e.flatten().collect::<Vec<_>>()).unwrap_or_default();
        let mut files: Vec<String> = entries
            .iter()
            .filter(|e| e.path().extension().is_some_and(|x| x == "yaml"))
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        files.sort();
        for file in files {
            let slug = file.strip_suffix(".yaml").unwrap_or(&file);
            match self.get_with_policy(slug, command, policy) {
                Ok(l) => runbooks.push(RunbookSummary {
                    slug: l.slug,
                    name: l.runbook.name.clone(),
                    description: l.runbook.description.clone(),
                    step_count: l.runbook.steps.len(),
                    has_high_risk: l.steps.iter().any(|s| s.risk == Risk::High),
                    has_blocked: l.steps.iter().any(|s| s.blocked_reason.is_some()),
                    library_id: self.library_id.clone(),
                    library_name: self.library_name.clone(),
                    read_only: self.read_only,
                }),
                Err(e) => {
                    let prefix = self.library_name.as_deref().map_or_else(String::new, |n| format!("{n}/"));
                    skipped.push(format!("{prefix}{file}: {e}"));
                }
            }
        }
        runbooks.sort_by_key(|r| r.name.to_lowercase());
        RunbookList { runbooks, skipped, libraries: vec![] }
    }

    pub fn get(&self, slug: &str, command: Command) -> AppResult<LoadedRunbook> {
        let policy = crate::policy::read_admin_policy();
        self.get_with_policy(slug, command, &policy)
    }

    pub fn get_with_policy(
        &self,
        slug: &str,
        command: Command,
        policy: &crate::policy::AdminPolicy,
    ) -> AppResult<LoadedRunbook> {
        let path = self.path(slug)?;
        // Check symlink_metadata + containment before following symlinks or reading target metadata.
        match std::fs::symlink_metadata(&path) {
            Ok(_) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Err(AppError::NotFound(slug.to_string())),
            Err(e) => return Err(e.into()),
        }
        self.verify_contained(&path)?;
        let meta = match std::fs::metadata(&path) {
            Ok(m) => m,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Err(AppError::NotFound(slug.to_string())),
            Err(e) => return Err(e.into()),
        };
        if !meta.is_file() {
            return Err(invalid("That runbook isn't a regular file."));
        }
        if usize::try_from(meta.len()).map_or(true, |n| n > MAX_BYTES) {
            return Err(invalid(TOO_BIG));
        }
        let bytes = match std::fs::read(&path) {
            Ok(b) => b,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Err(AppError::NotFound(slug.to_string())),
            Err(e) => return Err(e.into()),
        };
        let text = String::from_utf8(bytes).map_err(|_| invalid("This file isn't text."))?;
        self.loaded_with_policy(slug, text, command, policy)
    }

    pub fn create(&self, name: &str, command: Command) -> AppResult<LoadedRunbook> {
        if self.read_only {
            return Err(invalid(READ_ONLY_MSG));
        }
        let probe = RunbookFile { name: name.to_string(), description: None, variables: Default::default(), steps: vec![] };
        validate(&probe).map_err(invalid)?;
        let text = format!("name: {}\nsteps: []\n", yaml_str(name));
        // Validate the serialized YAML before touching disk so create() never leaves an unreadable file behind.
        let (runbook, steps, warnings) = check(&text, command)?;
        let slug = self.write_exclusive(name, text.as_bytes())?;
        let modified = modified_ms(&self.dir.join(format!("{slug}.yaml")))?;
        Ok(LoadedRunbook {
            slug,
            text,
            runbook,
            steps,
            warnings,
            modified,
            library_id: self.library_id.clone(),
            library_name: self.library_name.clone(),
            read_only: self.read_only,
        })
    }

    pub fn save(&self, slug: &str, text: &str, expected_modified: u64, command: Command) -> AppResult<LoadedRunbook> {
        if self.read_only {
            return Err(invalid(READ_ONLY_MSG));
        }
        let path = self.path(slug)?;
        let (runbook, steps, warnings) = check(text, command)?;
        match std::fs::symlink_metadata(&path) {
            Ok(_) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Err(AppError::NotFound(slug.to_string())),
            Err(e) => return Err(e.into()),
        }
        self.verify_contained(&path)?;
        let current = match modified_ms(&path) {
            Ok(m) => m,
            Err(AppError::Io(e)) if e.kind() == std::io::ErrorKind::NotFound => return Err(AppError::NotFound(slug.to_string())),
            Err(e) => return Err(e),
        };
        if current != expected_modified {
            return Err(invalid(STALE));
        }
        self.write_atomic(slug, text.as_bytes())?;
        let modified = modified_ms(&path)?;
        Ok(LoadedRunbook {
            slug: slug.to_string(),
            text: text.to_string(),
            runbook,
            steps,
            warnings,
            modified,
            library_id: self.library_id.clone(),
            library_name: self.library_name.clone(),
            read_only: self.read_only,
        })
    }

    pub fn copy_yaml(&self, text: &str, command: Command) -> AppResult<LoadedRunbook> {
        if self.read_only {
            return Err(invalid(READ_ONLY_MSG));
        }
        let (runbook, steps, warnings) = check(text, command)?;
        let slug = self.write_exclusive(&runbook.name, text.as_bytes())?;
        let modified = modified_ms(&self.dir.join(format!("{slug}.yaml")))?;
        Ok(LoadedRunbook {
            slug,
            text: text.to_string(),
            runbook,
            steps,
            warnings,
            modified,
            library_id: self.library_id.clone(),
            library_name: self.library_name.clone(),
            read_only: self.read_only,
        })
    }

    pub fn import_file(&self, path: &Path, command: Command) -> AppResult<LoadedRunbook> {
        if self.read_only {
            return Err(invalid(READ_ONLY_MSG));
        }
        if usize::try_from(std::fs::metadata(path)?.len()).map_or(true, |n| n > MAX_BYTES) {
            return Err(invalid(TOO_BIG));
        }
        let bytes = std::fs::read(path)?;
        let text = String::from_utf8(bytes).map_err(|_| invalid("This file isn't text."))?;
        self.copy_yaml(&text, command)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, SystemTime};

    const NONE: Command<'static> = &|_| None;
    const SECRET_DEFAULT: &str = "name: X\nvariables:\n  p: { secret: true, default: x }\nsteps: []\n";

    fn store() -> (tempfile::TempDir, RunbookStore) {
        let dir = tempfile::tempdir().unwrap();
        let s = RunbookStore::new(dir.path().to_path_buf());
        (dir, s)
    }

    fn fixture() -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..").join("tests").join("fixtures").join("runbooks").join("rotate.yaml")
    }

    fn no_tmp_files(dir: &Path) -> bool {
        std::fs::read_dir(dir).unwrap().flatten().all(|e| !e.file_name().to_string_lossy().ends_with(".tmp"))
    }

    #[test]
    fn create_writes_the_template_and_avoids_taken_slugs() {
        let (dir, store) = store();
        let a = store.create("Rotate secrets", NONE).unwrap();
        assert_eq!(a.slug, "rotate-secrets");
        let on_disk = std::fs::read_to_string(dir.path().join("rotate-secrets.yaml")).unwrap();
        assert_eq!(on_disk, "name: 'Rotate secrets'\nsteps: []\n");
        assert_eq!(store.create("Rotate secrets", NONE).unwrap().slug, "rotate-secrets-2");
        assert!(no_tmp_files(dir.path()));
    }

    #[test]
    fn create_checks_the_name_before_writing_anything() {
        let (dir, store) = store();
        for bad in ["a\nb".to_string(), "x".repeat(201)] {
            let e = store.create(&bad, NONE).unwrap_err().to_string();
            assert_eq!(e, "The name must be one line of at most 200 characters.");
        }
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 0);
        let q = store.create("It's: a # name", NONE).unwrap();
        assert_eq!(q.runbook.name, "It's: a # name");
    }

    #[test]
    fn long_names_still_get_a_valid_numbered_slug() {
        let (_dir, store) = store();
        let name = "x".repeat(100);
        let a = store.create(&name, NONE).unwrap();
        let b = store.create(&name, NONE).unwrap();
        assert_eq!(a.slug.len(), 60);
        assert!(valid_slug(&b.slug) && b.slug.ends_with("-2") && b.slug.len() <= 60, "{}", b.slug);
    }

    #[test]
    fn save_writes_the_exact_text_comments_and_all() {
        let (dir, store) = store();
        let a = store.create("X", NONE).unwrap();
        let text = "# Owned by ops.\nname: X # inline\nsteps:\n  # first\n  - title: List\n    argv: [ \"az\", \"group\", \"list\" ]\n";
        let saved = store.save(&a.slug, text, a.modified, NONE).unwrap();
        assert_eq!(std::fs::read_to_string(dir.path().join("x.yaml")).unwrap(), text);
        assert_eq!(saved.text, text);
        assert_eq!(saved.runbook.steps[0].title, "List");
        assert!(no_tmp_files(dir.path()));
        let again = store.save(&a.slug, text, saved.modified, NONE).unwrap();
        assert_eq!(again.text, text);
    }

    #[test]
    fn save_refuses_invalid_text_and_leaves_the_file_alone() {
        let (dir, store) = store();
        let a = store.create("X", NONE).unwrap();
        let e = store.save(&a.slug, SECRET_DEFAULT, a.modified, NONE).unwrap_err();
        assert!(matches!(&e, AppError::Invalid(m) if m.contains("a secret can't have a default.")), "{e}");
        assert!(matches!(store.save(&a.slug, "name: [", a.modified, NONE), Err(AppError::Invalid(_))));
        let big = format!("name: X\ndescription: {}\n", "y".repeat(MAX_BYTES));
        assert!(matches!(store.save(&a.slug, &big, a.modified, NONE), Err(AppError::Invalid(m)) if m == TOO_BIG));
        assert_eq!(std::fs::read_to_string(dir.path().join("x.yaml")).unwrap(), a.text);
    }

    #[test]
    fn save_refuses_a_stale_file() {
        let (dir, store) = store();
        let a = store.create("X", NONE).unwrap();
        let path = dir.path().join("x.yaml");
        std::fs::write(&path, "name: X\ndescription: external\nsteps: []\n").unwrap();
        let f = std::fs::OpenOptions::new().write(true).open(&path).unwrap();
        f.set_modified(SystemTime::now() + Duration::from_secs(2)).unwrap();
        drop(f);
        let e = store.save(&a.slug, "name: X\nsteps: []\n", a.modified, NONE).unwrap_err();
        assert!(matches!(&e, AppError::Invalid(m) if m == STALE), "{e}");
        assert!(std::fs::read_to_string(&path).unwrap().contains("external"));
    }

    #[test]
    fn save_to_a_missing_slug_is_not_found() {
        let (_dir, store) = store();
        assert!(matches!(store.save("nope", "name: X\n", 0, NONE), Err(AppError::NotFound(_))));
        assert!(matches!(store.get("nope", NONE), Err(AppError::NotFound(_))));
    }

    #[test]
    fn list_skips_malformed_files_with_a_reason() {
        let (dir, store) = store();
        std::fs::write(dir.path().join("good.yaml"), "name: good\nsteps:\n  - title: s\n    argv: [ az, group, delete ]\n").unwrap();
        std::fs::write(dir.path().join("bad.yaml"), "name: [").unwrap();
        std::fs::write(dir.path().join("secret-default.yaml"), SECRET_DEFAULT).unwrap();
        std::fs::write(dir.path().join("notes.txt"), "ignored").unwrap();
        let list = store.list(NONE);
        assert_eq!(list.runbooks.len(), 1);
        let r = &list.runbooks[0];
        assert_eq!((r.slug.as_str(), r.name.as_str(), r.step_count, r.has_high_risk), ("good", "good", 1, true));
        assert_eq!(list.skipped.len(), 2);
        assert!(list.skipped[0].starts_with("bad.yaml: "), "{:?}", list.skipped);
        assert!(list.skipped[1].starts_with("secret-default.yaml: "), "{:?}", list.skipped);
    }

    #[test]
    fn list_sorts_by_name_ignoring_case_and_tolerates_a_missing_folder() {
        let (dir, store) = store();
        assert!(RunbookStore::new(dir.path().join("none")).list(NONE).runbooks.is_empty());
        store.create("beta", NONE).unwrap();
        store.create("Alpha", NONE).unwrap();
        store.create("charlie", NONE).unwrap();
        let names: Vec<_> = store.list(NONE).runbooks.into_iter().map(|r| r.name).collect();
        assert_eq!(names, ["Alpha", "beta", "charlie"]);
    }

    #[test]
    fn slugs_are_checked_before_the_disk() {
        let (dir, store) = store();
        assert!(matches!(store.get("../etc", NONE), Err(AppError::Invalid(_))));
        assert!(matches!(store.save("A", "name: X\n", 0, NONE), Err(AppError::Invalid(_))));
        assert!(matches!(store.save("a/b", "name: X\n", 0, NONE), Err(AppError::Invalid(_))));
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 0);
    }

    #[test]
    fn import_copies_valid_files_and_refuses_invalid_ones() {
        let (dir, store) = store();
        let a = store.import_file(&fixture(), NONE).unwrap();
        assert_eq!(a.slug, "rotate-a-key-vault-secret");
        assert_eq!(std::fs::read(dir.path().join("rotate-a-key-vault-secret.yaml")).unwrap(), std::fs::read(fixture()).unwrap());
        assert_eq!(store.import_file(&fixture(), NONE).unwrap().slug, "rotate-a-key-vault-secret-2");

        let src = tempfile::tempdir().unwrap();
        let big = src.path().join("big.yaml");
        std::fs::write(&big, vec![b'a'; 2 * 1024 * 1024]).unwrap();
        assert!(matches!(store.import_file(&big, NONE), Err(AppError::Invalid(m)) if m == TOO_BIG));

        let before = std::fs::read_dir(dir.path()).unwrap().count();
        let bad = src.path().join("bad.yaml");
        std::fs::write(&bad, SECRET_DEFAULT).unwrap();
        let e = store.import_file(&bad, NONE).unwrap_err();
        assert!(matches!(&e, AppError::Invalid(m) if m.contains("a secret can't have a default.")), "{e}");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), before);
    }
}
