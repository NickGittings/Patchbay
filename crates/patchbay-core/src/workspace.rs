//! Machine-local identities and recovery state; never written into patchbay.json.
use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};
use std::fs::{File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, PoisonError};

pub const VERSION: u32 = 1;
/// Patchbay's machine-local state folder (`$PATCHBAY_STATE_DIR` or `~/.patchbay`).
///
/// # Errors
/// Fails if `PATCHBAY_STATE_DIR` is relative or there is no home directory.
pub fn home() -> Result<PathBuf> {
    if let Some(dir) = std::env::var_os("PATCHBAY_STATE_DIR") {
        let dir = PathBuf::from(dir);
        anyhow::ensure!(dir.is_absolute(), "PATCHBAY_STATE_DIR must be absolute");
        return Ok(dir);
    }
    Ok(dirs::home_dir()
        .context("No home directory")?
        .join(".patchbay"))
}

/// The desktop and the persistent session service share the machine-local workspace.
///
/// # Errors
/// Fails if the Patchbay state directory cannot be determined.
pub fn default_path() -> Result<PathBuf> {
    Ok(home()?.join("workspaces/default.json"))
}

const DANGEROUSLY_APPROVE_PERMISSIONS: &str = "dangerouslyApprovePermissions";
/// Scheduled usage-limit resumes, keyed per stop (mirrors `USAGE_RESUMES` in `usageResume.ts`).
pub const USAGE_RESUMES: &str = "usageResumes";

// Unit tests must never inherit permissions from the developer's workspace.
#[cfg(test)]
thread_local! {
    pub(crate) static PERMISSIONS_WORKSPACE: std::cell::RefCell<Option<(PathBuf, bool)>> = const { std::cell::RefCell::new(None) };
}

pub(crate) fn agent_permissions() -> Option<bool> {
    #[cfg(not(test))]
    {
        Some(default_path().is_ok_and(|path| auto_approve_at(&path, cfg!(windows))))
    }
    #[cfg(test)]
    PERMISSIONS_WORKSPACE.with_borrow(|path| {
        path.as_ref()
            .map(|(path, default)| auto_approve_at(path, *default))
    })
}

// Only a genuinely missing path gets defaults. A dangling link can make
// every descendant look missing, so check the nearest existing entry.
fn read_workspace(path: &Path) -> std::io::Result<Option<Vec<u8>>> {
    use std::io::ErrorKind::NotFound;
    match std::fs::read(path) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(error) if error.kind() == NotFound => {
            for entry in path.ancestors() {
                match std::fs::symlink_metadata(entry) {
                    Err(e) if e.kind() == NotFound => continue,
                    Ok(_) if entry != path && std::fs::metadata(entry)?.is_dir() => break,
                    _ => return Err(error),
                }
            }
            Ok(None)
        }
        Err(error) => Err(error),
    }
}

fn auto_approve_at(path: &Path, default_on: bool) -> bool {
    // A running service may predate the app's project draft format.
    #[derive(Deserialize)]
    struct Saved {
        version: u32,
        #[serde(default)]
        settings: serde_json::Value,
    }
    let bytes = match read_workspace(path) {
        Ok(Some(bytes)) => bytes,
        Ok(None) => return default_on,
        Err(_) => return false,
    };
    // Serde also accepts positional arrays for structs. Require a JSON object.
    if bytes.iter().find(|b| !b.is_ascii_whitespace()) != Some(&b'{') {
        return false;
    }
    let Ok(saved) = serde_json::from_slice::<Saved>(&bytes) else {
        return false;
    };
    if saved.version != VERSION || !(saved.settings.is_null() || saved.settings.is_object()) {
        return false;
    };
    match saved.settings.get(DANGEROUSLY_APPROVE_PERMISSIONS) {
        None => default_on,
        Some(value) => value.as_bool() == Some(true),
    }
}

/// Private directories also protect endpoint credentials and captured terminal output.
///
/// # Errors
/// Fails if the folder can't be created, is a symlink or file, or can't be restricted.
pub fn private_dir(dir: &Path) -> Result<()> {
    std::fs::create_dir_all(dir)?;
    let meta = std::fs::symlink_metadata(dir)?;
    if !meta.is_dir() || meta.file_type().is_symlink() {
        bail!("Invalid private directory: {}", dir.display());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))?;
    }
    #[cfg(windows)]
    {
        let identity = crate::process::background_command("powershell.exe")
            .args([
                "-NoProfile",
                "-Command",
                "[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value",
            ])
            .output()?;
        anyhow::ensure!(
            identity.status.success(),
            "Cannot determine Windows user SID"
        );
        let sid = String::from_utf8(identity.stdout)?;
        let status = crate::process::background_command("icacls.exe")
            .arg(dir)
            .args([
                "/inheritance:r",
                "/grant:r",
                &format!("*{}:(OI)(CI)F", sid.trim()),
            ])
            .stdout(std::process::Stdio::null())
            .status()?;
        anyhow::ensure!(status.success(), "Cannot protect private directory");
    }
    Ok(())
}

/// Open (creating) a lock file, owner-only.
///
/// # Errors
/// Fails if the file can't be opened.
pub fn lock(path: &Path) -> Result<File> {
    let mut options = OpenOptions::new();
    options.read(true).write(true).create(true).truncate(false);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    Ok(options.open(path)?)
}

/// Open the lock file at `path`, protecting its folder the first time this process uses it.
/// Polls take these locks constantly, and [`private_dir`] starts two processes on Windows.
///
/// # Errors
/// Fails if the parent directory cannot be prepared or the lock file cannot be opened.
pub(crate) fn private_lock(path: &Path) -> Result<File> {
    static PROTECTED: Mutex<Option<HashSet<PathBuf>>> = Mutex::new(None);
    let parent = path.parent().context("Missing parent directory")?;
    let known = PROTECTED
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .as_ref()
        .is_some_and(|dirs| dirs.contains(parent));
    // A folder deleted since is created and protected again.
    if known && parent.is_dir() {
        return lock(path);
    }
    private_dir(parent)?;
    PROTECTED
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .get_or_insert_default()
        .insert(parent.to_path_buf());
    lock(path)
}

/// Whether the filesystem has no working file locks, as on some network and mounted volumes.
/// macOS reports `ENOTSUP`, and network volumes `ENOLCK`, without a stable [`std::io::ErrorKind`].
pub(crate) fn locks_unsupported(error: &std::io::Error) -> bool {
    if error.kind() == std::io::ErrorKind::Unsupported {
        return true;
    }
    #[cfg(unix)]
    {
        use rustix::io::Errno;
        Errno::from_io_error(error)
            .is_some_and(|e| e == Errno::NOTSUP || e == Errno::OPNOTSUPP || e == Errno::NOLCK)
    }
    #[cfg(not(unix))]
    false
}

pub(crate) static PATHS: std::sync::LazyLock<crate::session::operations::Keys> =
    std::sync::LazyLock::new(Default::default);
pub(crate) fn path_lock(path: &Path) -> crate::session::operations::Guard<'static> {
    PATHS.acquire(vec![path.to_owned()], None).unwrap()
}
/// Holds a cross-process file lock and an in-process mutex for a shared store.
/// The file lock is released before the in-process mutex on drop.
pub struct StoreGuard {
    file: Option<File>,
    _process: crate::session::operations::Guard<'static>,
}

impl Drop for StoreGuard {
    fn drop(&mut self) {
        if let Some(file) = self.file.take() {
            let _ = file.unlock();
        }
    }
}

/// Acquire an in-process mutex and a cross-process file lock at `path`.
///
/// Falls back to in-process locking when the filesystem has no working file locks.
///
/// # Errors
/// Fails if the parent directory cannot be prepared, the lock file cannot be opened, or
/// locking fails although the filesystem supports it.
pub fn store_lock(path: &Path) -> Result<StoreGuard> {
    let guard = path_lock(path);
    let file = private_lock(path)?;
    match file.lock() {
        Ok(()) => Ok(StoreGuard {
            file: Some(file),
            _process: guard,
        }),
        Err(error) if locks_unsupported(&error) => Ok(StoreGuard {
            file: None,
            _process: guard,
        }),
        Err(error) => Err(error.into()),
    }
}

/// Write then rename, owner-only, synced to disk.
///
/// # Errors
/// Fails if the parent can't be made private or the write or rename fails.
pub fn atomic_write(path: &Path, bytes: &[u8]) -> Result<()> {
    let parent = path.parent().context("Missing parent directory")?;
    private_dir(parent)?;
    write_prepared(path, bytes)
}
pub(crate) fn write_prepared(path: &Path, bytes: &[u8]) -> Result<()> {
    let parent = path.parent().context("Missing parent directory")?;
    let tmp = parent.join(format!(".{}.tmp", uuid::Uuid::new_v4()));
    let result = (|| {
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&tmp)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        std::fs::rename(&tmp, path)?;
        #[cfg(unix)]
        File::open(parent)?.sync_all()?;
        Ok(())
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(tmp);
    }
    result
}

/// Length-separated UTF-8 input, two independent 64-bit hashes. Treat the result as opaque.
/// Mirrored in types.ts; metadata is always stored separately, never decoded from the id.
#[must_use]
pub fn session_id(project: &str, component: &str, terminal: &str) -> String {
    let mut a: u64 = 0xcbf2_9ce4_8422_2325;
    let mut b: u64 = 0x8422_2325_cbf2_9ce4;
    for value in [project, component, terminal] {
        let bytes = value.as_bytes();
        for byte in (bytes.len() as u64).to_le_bytes().iter().chain(bytes) {
            a = (a ^ u64::from(*byte)).wrapping_mul(0x100_0000_01b3);
            b = (b ^ u64::from(*byte)).wrapping_mul(0x100_0000_01b3);
        }
    }
    format!("s-{a:016x}{b:016x}")
}

/// A digest of the saved `patchbay.json`, or `"absent"`, to notice edits made elsewhere.
///
/// # Errors
/// Fails if the file exists but can't be read or isn't UTF-8.
pub fn fingerprint(root: &Path) -> Result<String> {
    match std::fs::read(root.join("patchbay.json")) {
        Ok(bytes) => Ok(session_id("map", "", &String::from_utf8(bytes)?)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok("absent".into()),
        Err(e) => Err(e.into()),
    }
}

/// The stable local identity of the project at `root`, assigned on first use.
///
/// # Errors
/// Fails if the identity store can't be locked, read or written, or `root` doesn't exist.
pub fn project_id(dir: &Path, root: &Path) -> Result<String> {
    private_dir(dir)?;
    let guard = lock(&dir.join("identities.lock"))?;
    guard.lock()?;
    let path = dir.join("identities.json");
    let mut ids: BTreeMap<PathBuf, String> = if path.exists() {
        serde_json::from_slice(&std::fs::read(&path)?)?
    } else {
        BTreeMap::new()
    };
    let root = root.canonicalize()?;
    let id = ids
        .entry(root)
        .or_insert_with(|| uuid::Uuid::new_v4().to_string())
        .clone();
    atomic_write(&path, &serde_json::to_vec(&ids)?)?;
    Ok(id)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Workspace {
    pub version: u32,
    #[serde(default)]
    pub projects: Vec<WorkspaceProject>,
    #[serde(default)]
    pub active_project: Option<String>,
    #[serde(default)]
    pub windows: serde_json::Value,
    #[serde(default)]
    pub settings: serde_json::Value,
}
impl Default for Workspace {
    fn default() -> Self {
        Self {
            version: VERSION,
            projects: vec![],
            active_project: None,
            windows: serde_json::Value::Null,
            settings: serde_json::Value::Null,
        }
    }
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceProject {
    pub id: String,
    pub root: String,
    pub name: String,
    #[serde(default)]
    pub saved_fingerprint: String,
    #[serde(default)]
    pub draft: Option<crate::Project>,
    #[serde(default)]
    pub layout: serde_json::Value,
}
#[must_use]
pub fn window_label(project_id: &str) -> String {
    format!("project-{project_id}")
}

impl Workspace {
    #[must_use]
    pub fn owner(&self, id: &str) -> &str {
        self.windows
            .as_object()
            .and_then(|w| w.get_key_value(&window_label(id)))
            .map_or("main", |(key, _)| key.as_str())
    }
    /// Merge one webview's snapshot without replacing another owner's projects or geometry.
    pub fn merge_window(&mut self, label: &str, incoming: Self) {
        let mut projects = std::mem::take(&mut self.projects);
        projects.retain(|p| self.owner(&p.id) != label);
        projects.extend(
            incoming
                .projects
                .into_iter()
                .filter(|p| self.owner(&p.id) == label),
        );
        self.projects = projects;
        if label == "main" {
            self.active_project = incoming.active_project;
        }
        if let serde_json::Value::Object(changes) = incoming.settings {
            for (key, mut value) in changes {
                if key == "mergeCleanupJobs" {
                    let owned = |job: &serde_json::Value| {
                        self.owner(job["projectId"].as_str().unwrap_or_default()) == label
                    };
                    let mut jobs: Vec<_> = self.settings[&key]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter(|job| !owned(job))
                        .cloned()
                        .collect();
                    jobs.extend(
                        value
                            .as_array()
                            .into_iter()
                            .flatten()
                            .filter(|job| owned(job))
                            .cloned(),
                    );
                    value = serde_json::Value::Array(jobs);
                } else if key == USAGE_RESUMES {
                    let owned = |resume: &serde_json::Value| {
                        self.owner(resume["projectId"].as_str().unwrap_or_default()) == label
                    };
                    let mut resumes: serde_json::Map<_, _> = self.settings[&key]
                        .as_object()
                        .into_iter()
                        .flatten()
                        .filter(|(_, resume)| !owned(resume))
                        .map(|(k, v)| (k.clone(), v.clone()))
                        .collect();
                    resumes.extend(
                        value
                            .as_object()
                            .into_iter()
                            .flatten()
                            .filter(|(_, resume)| owned(resume))
                            .map(|(k, v)| (k.clone(), v.clone())),
                    );
                    value = serde_json::Value::Object(resumes);
                }
                self.settings[key] = value;
            }
        }
    }

    /// # Errors
    /// Fails if the file can't be read, is invalid, or has another version.
    pub fn load(path: &Path) -> Result<Self> {
        let Some(bytes) = read_workspace(path)? else {
            return Ok(Self::default());
        };
        let doc: Self =
            serde_json::from_slice(&bytes).context("Invalid workspace; original file retained")?;
        anyhow::ensure!(
            doc.settings.is_null() || doc.settings.is_object(),
            "Invalid workspace settings"
        );
        doc.validate()?;
        Ok(doc)
    }
    /// # Errors
    /// Fails on an unsupported version, duplicate or empty ids, relative roots or invalid drafts.
    pub fn validate(&self) -> Result<()> {
        anyhow::ensure!(
            self.version == VERSION,
            "Unsupported workspace version {}",
            self.version
        );
        let mut ids = std::collections::HashSet::new();
        for p in &self.projects {
            anyhow::ensure!(
                !p.id.is_empty() && ids.insert(&p.id),
                "Invalid or duplicate project identity"
            );
            anyhow::ensure!(
                Path::new(&p.root).is_absolute(),
                "Project root must be absolute"
            );
            if let Some(draft) = &p.draft {
                draft.validate()?;
            }
        }
        Ok(())
    }
    /// # Errors
    /// Fails if the document is invalid or can't be written.
    pub fn save(&self, path: &Path) -> Result<()> {
        self.validate()?;
        atomic_write(path, &serde_json::to_vec(self)?)
    }
}

/// Explicit user relinking preserves the project's local identity at its new root.
///
/// # Errors
/// Fails if the identity store can't be locked, read or written, or `root` doesn't exist.
pub fn relink(dir: &Path, id: &str, root: &Path) -> Result<()> {
    private_dir(dir)?;
    let guard = lock(&dir.join("identities.lock"))?;
    guard.lock()?;
    let path = dir.join("identities.json");
    let mut ids: BTreeMap<PathBuf, String> = if path.exists() {
        serde_json::from_slice(&std::fs::read(&path)?)?
    } else {
        BTreeMap::new()
    };
    ids.retain(|_, existing| existing != id);
    ids.insert(root.canonicalize()?, id.into());
    atomic_write(&path, &serde_json::to_vec(&ids)?)
}

/// A project opened from disk: its saved map (or a detected one) and local identity.
pub struct Loaded {
    pub id: String,
    pub root: PathBuf,
    pub project: crate::Project,
    /// True when no `patchbay.json` existed and the map was detected.
    pub detected: bool,
    pub fingerprint: String,
}

/// Open the project at `root`: its saved map or a detected one, its local
/// identity and the saved map's fingerprint.
///
/// # Errors
/// Fails if `root` doesn't exist, the saved map is invalid, detection fails, or
/// the identity store can't be used.
pub fn load_project(
    root: &Path,
    detectors: &[crate::extensions::DetectorContribution],
) -> Result<Loaded> {
    let root = root.canonicalize()?;
    let (project, detected) = match crate::Project::load(&root)? {
        Some(project) => (project, false),
        None => (crate::detect::detect_with(&root, detectors)?, true),
    };
    let id = project_id(&home()?.join("workspaces"), &root)?;
    let fingerprint = fingerprint(&root)?;
    Ok(Loaded {
        id,
        root,
        project,
        detected,
        fingerprint,
    })
}

/// Restore a workspace entry: the project must still be at its recorded root
/// under the same identity, or the user has to locate it explicitly.
///
/// # Errors
/// As for `load_project`, or if the folder now belongs to another identity.
pub fn restore_project(
    entry: &WorkspaceProject,
    detectors: &[crate::extensions::DetectorContribution],
) -> Result<Loaded> {
    let loaded = load_project(Path::new(&entry.root), detectors)?;
    anyhow::ensure!(
        loaded.id == entry.id,
        "Project identity changed; locate its folder explicitly"
    );
    Ok(loaded)
}

/// Point workspace entry `id` at the folder the user located, keeping its identity.
///
/// # Errors
/// Fails if `id` isn't in `workspace`, the folder is another open project, or
/// the identity store can't be updated.
pub fn relink_project(workspace: &Workspace, id: &str, chosen: &Loaded) -> Result<()> {
    anyhow::ensure!(
        workspace.projects.iter().any(|p| p.id == id),
        "Unknown unavailable project"
    );
    anyhow::ensure!(
        chosen.id == id || !workspace.projects.iter().any(|p| p.id == chosen.id),
        "That folder is already another open project. Select its tab instead."
    );
    relink(&home()?.join("workspaces"), id, &chosen.root)
}

/// Re-run `test_name` across `writers` child processes released together via a start file.
///
/// In a child process, waits for the start file, executes `child`, and returns without running
/// `setup` or `verify`. In the parent process, runs `setup`, spawns all children, releases them
/// together once ready, waits for success, and runs `verify`.
#[cfg(test)]
pub(crate) fn run_concurrent_writers(
    test_name: &str,
    writers: usize,
    setup: impl FnOnce() -> PathBuf,
    child: impl FnOnce(&Path, usize),
    verify: impl FnOnce(&Path),
) {
    const ROOT_ENV: &str = "PATCHBAY_CONCURRENT_WRITER_ROOT";
    const ID_ENV: &str = "PATCHBAY_CONCURRENT_WRITER_ID";
    const START_ENV: &str = "PATCHBAY_CONCURRENT_WRITER_START";
    const READY_ENV: &str = "PATCHBAY_CONCURRENT_WRITER_READY";
    if let (Some(child_root), Some(id), Some(start), Some(ready)) = (
        std::env::var_os(ROOT_ENV),
        std::env::var_os(ID_ENV),
        std::env::var_os(START_ENV),
        std::env::var_os(READY_ENV),
    ) {
        let id: usize = id.to_string_lossy().parse().unwrap();
        std::fs::write(PathBuf::from(ready).join(format!("ready-{id}")), b"1").unwrap();
        let start = PathBuf::from(start);
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
        while !start.exists() && std::time::Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        assert!(
            start.exists(),
            "Timed out waiting for concurrent writer start"
        );
        child(Path::new(&child_root), id);
        return;
    }
    let root = setup();
    let sync_dir = std::env::temp_dir().join(format!("patchbay-sync-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&sync_dir).unwrap();
    let start = sync_dir.join("start");
    let exe = std::env::current_exe().unwrap();
    let mut children = Vec::with_capacity(writers);
    for id in 0..writers {
        children.push(
            std::process::Command::new(&exe)
                .args(["--exact", test_name, "--nocapture"])
                .env(ROOT_ENV, &root)
                .env(ID_ENV, id.to_string())
                .env(START_ENV, &start)
                .env(READY_ENV, &sync_dir)
                .stdout(std::process::Stdio::piped())
                .stderr(std::process::Stdio::piped())
                .spawn()
                .unwrap(),
        );
    }
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
    while std::time::Instant::now() < deadline {
        if (0..writers).all(|id| sync_dir.join(format!("ready-{id}")).exists()) {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
    std::fs::write(&start, b"go").unwrap();
    for (id, child) in children.into_iter().enumerate() {
        let output = child.wait_with_output().unwrap();
        assert!(
            output.status.success(),
            "concurrent writer {id} failed ({:?}):\nstdout:\n{}\nstderr:\n{}",
            output.status,
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr),
        );
    }
    let _ = std::fs::remove_dir_all(&sync_dir);
    verify(&root);
}

#[cfg(test)]
mod tests {
    #[test]
    fn saves_respect_window_ownership() {
        use serde_json::json;
        let doc = |ids: &[&str], settings: serde_json::Value| super::Workspace {
            projects: ids
                .iter()
                .map(|id| serde_json::from_value(json!({"id":id,"name":id,"root":id})).unwrap())
                .collect(),
            settings,
            ..Default::default()
        };
        let mut w = doc(
            &["a", "b"],
            json!({"one":true,"mergeCleanupJobs":[{"projectId":"b"}]}),
        );
        w.windows = json!({"project-b":{},"component-a":{}});
        assert_eq!(w.owner("a"), "main");
        assert_eq!(w.owner("b"), "project-b");
        w.merge_window(
            "main",
            doc(
                &["c", "b"],
                json!({"two":true,"mergeCleanupJobs":[{"projectId":"c"}]}),
            ),
        );
        assert_eq!(
            w.projects.iter().map(|p| p.id.as_str()).collect::<Vec<_>>(),
            ["b", "c"]
        );
        assert_eq!(
            w.settings,
            json!({"one":true,"two":true,"mergeCleanupJobs":[{"projectId":"b"},{"projectId":"c"}]})
        );
    }

    #[test]
    fn saves_keep_other_windows_usage_resumes() {
        use serde_json::json;
        let doc = |settings: serde_json::Value| super::Workspace {
            settings,
            ..Default::default()
        };
        let mut w =
            doc(json!({"usageResumes":{"mine":{"projectId":"a"},"theirs":{"projectId":"b"}}}));
        w.windows = json!({"project-b":{}});
        w.merge_window("main", doc(json!({"usageResumes":{}})));
        assert_eq!(
            w.settings,
            json!({"usageResumes":{"theirs":{"projectId":"b"}}})
        );
    }

    use super::*;
    #[test]
    fn identities_isolate_worktrees_and_slashes() {
        assert_ne!(session_id("a", "x/y", "z"), session_id("a", "x", "y/z"));
        assert_ne!(session_id("a", "x", "shell"), session_id("b", "x", "shell"));
        assert_eq!(
            session_id("a", "x", "shell"),
            "s-0e178a53a901740b2d3a424757a0e01c"
        );
    }
    /// Pinned in `apps/desktop/src/types.test.ts` too: the frontend hashes the same ids.
    #[test]
    fn session_ids_match_the_frontend() {
        assert_eq!(
            session_id("p-1", "web", "dev"),
            "s-d17ed5ac1fb0a47bcad00e0ba048bc44"
        );
        assert_eq!(
            crate::model::task_session_id("p-1", "web", "dev", Some("abc123")),
            "s-1fd83100e66d2b3b3496518fcb3a11f0"
        );
        assert_eq!(session_id("", "", ""), "s-81d23fd7003c2305f25b4ea0b7d9da64");
        assert_eq!(
            session_id("p-1", "ünï", "dev"),
            "s-63e96d0c28b3d68802aa56d2aaa35d63"
        );
    }

    fn scratch() -> PathBuf {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        private_dir(&dir).unwrap();
        dir
    }

    #[cfg(unix)]
    #[test]
    fn volumes_without_file_locks_are_recognized() {
        use rustix::io::Errno;
        for errno in [Errno::NOTSUP, Errno::OPNOTSUPP, Errno::NOLCK] {
            assert!(locks_unsupported(&errno.into()), "{errno:?}");
        }
        for errno in [Errno::WOULDBLOCK, Errno::ACCESS, Errno::IO] {
            assert!(!locks_unsupported(&errno.into()), "{errno:?}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn repeated_locks_protect_their_folder_only_once() {
        use std::os::unix::fs::PermissionsExt;
        let dir = scratch().join("store");
        let path = dir.join("store.lock");
        let mode = || std::fs::metadata(&dir).unwrap().permissions().mode() & 0o777;
        std::fs::create_dir(&dir).unwrap();
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o755)).unwrap();
        private_lock(&path).unwrap();
        assert_eq!(mode(), 0o700);
        // Left as changed: a later lock doesn't pay for protecting the folder again.
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o755)).unwrap();
        private_lock(&path).unwrap();
        assert_eq!(mode(), 0o755);
        // A deleted folder comes back protected.
        std::fs::remove_dir_all(&dir).unwrap();
        private_lock(&path).unwrap();
        assert_eq!(mode(), 0o700);
        std::fs::remove_dir_all(dir.parent().unwrap()).unwrap();
    }

    #[test]
    fn identities_follow_folders_and_relinking() {
        let dir = scratch();
        let state = dir.join("state");
        let (one, two, moved) = (dir.join("one"), dir.join("two"), dir.join("moved"));
        for folder in [&one, &two, &moved] {
            std::fs::create_dir(folder).unwrap();
        }
        let first = project_id(&state, &one).unwrap();
        assert_ne!(first, project_id(&state, &two).unwrap());
        // The same folder through a non-canonical path keeps its identity.
        assert_eq!(first, project_id(&state, &one.join("../one")).unwrap());
        relink(&state, &first, &moved).unwrap();
        assert_eq!(first, project_id(&state, &moved).unwrap());
        assert_ne!(first, project_id(&state, &one).unwrap());
        assert!(project_id(&state, &dir.join("missing")).is_err());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn permissions_follow_platform_defaults_and_fail_closed() {
        let dir = scratch();
        for default_on in [false, true] {
            let path = dir.join(format!("{default_on}.json"));
            assert_eq!(auto_approve_at(&path, default_on), default_on);
            let mut doc = Workspace::default();
            doc.save(&path).unwrap();
            assert_eq!(auto_approve_at(&path, default_on), default_on);
            for value in [
                serde_json::json!(false),
                serde_json::json!("true"),
                serde_json::json!(true),
            ] {
                doc.settings = serde_json::json!({"dangerouslyApprovePermissions":value});
                doc.save(&path).unwrap();
                assert_eq!(auto_approve_at(&path, default_on), value == true);
            }
            for (key, value) in [
                ("version", serde_json::json!(999)),
                ("settings", serde_json::json!([])),
            ] {
                let mut damaged = serde_json::to_value(&doc).unwrap();
                damaged[key] = value;
                atomic_write(&path, &serde_json::to_vec(&damaged).unwrap()).unwrap();
                assert!(!auto_approve_at(&path, default_on));
            }
            atomic_write(&path, br#"{"version":1,"projects":[{"draft":"future"}],"settings":{"dangerouslyApprovePermissions":true}}"#).unwrap();
            assert!(Workspace::load(&path).is_err());
            assert!(auto_approve_at(&path, default_on));
            atomic_write(&path, br#"[1,{"dangerouslyApprovePermissions":true}]"#).unwrap();
            assert!(!auto_approve_at(&path, default_on));
            atomic_write(&path, b"broken").unwrap();
            assert!(!auto_approve_at(&path, default_on));
            assert!(!auto_approve_at(&dir, default_on));
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn dangling_workspace_link_disables_permissions_even_with_windows_defaults() {
        let dir = scratch();
        let nested = dir.join("state/workspaces/default.json");
        assert!(Workspace::load(&nested).is_ok());
        assert!(auto_approve_at(&nested, true));
        std::os::unix::fs::symlink(dir.join("missing"), dir.join("state")).unwrap();
        assert!(Workspace::load(&nested).is_err());
        assert!(!auto_approve_at(&nested, true));
        let path = dir.join("default.json");
        std::os::unix::fs::symlink(dir.join("missing.json"), &path).unwrap();
        assert!(Workspace::load(&path).is_err());
        assert!(!auto_approve_at(&path, true));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn permissions_only_apply_to_agents() {
        use crate::context::runtime_command;
        use crate::model::TerminalKind;
        let dir = scratch();
        PERMISSIONS_WORKSPACE.set(Some((dir.join("workspace.json"), true)));
        for kind in [TerminalKind::Shell, TerminalKind::Task] {
            assert!(
                runtime_command(kind, "codex", &BTreeMap::new())
                    .unwrap()
                    .is_none()
            );
        }
        PERMISSIONS_WORKSPACE.set(None);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn workspace_settings_round_trip_and_legacy_default() {
        let dir = scratch();
        let path = dir.join("workspace.json");
        atomic_write(&path, br#"{"version":1,"projects":[],"windows":{}}"#).unwrap();
        let mut doc = Workspace::load(&path).unwrap();
        assert!(doc.settings.is_null());
        doc.settings = serde_json::json!({"notifications": {"enabled": false}, "future": 42});
        doc.save(&path).unwrap();
        assert_eq!(Workspace::load(&path).unwrap().settings, doc.settings);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn workspaces_round_trip_and_reject_invalid_entries() {
        let dir = scratch();
        let path = dir.join("workspace.json");
        let entry = |id: &str, root: &str| WorkspaceProject {
            id: id.into(),
            root: root.into(),
            name: "Shop".into(),
            saved_fingerprint: "absent".into(),
            draft: None,
            layout: serde_json::json!({ "zoom": 2 }),
        };
        let root = dir.to_string_lossy().into_owned();
        let doc = Workspace {
            projects: vec![entry("a", &root), entry("b", &root)],
            active_project: Some("b".into()),
            ..Workspace::default()
        };
        doc.save(&path).unwrap();
        let loaded = Workspace::load(&path).unwrap();
        assert_eq!(loaded.active_project.as_deref(), Some("b"));
        assert_eq!(loaded.projects[0].layout["zoom"], 2);

        for projects in [
            vec![entry("a", &root), entry("a", &root)],
            vec![entry("", &root)],
            vec![entry("a", "relative/root")],
        ] {
            let bad = Workspace {
                projects,
                ..Workspace::default()
            };
            assert!(bad.save(&path).is_err());
        }
        // A rejected save leaves the previous document in place.
        assert_eq!(Workspace::load(&path).unwrap().projects.len(), 2);
        // A missing file is an empty workspace; an unreadable one is an error, kept on disk.
        assert!(
            Workspace::load(&dir.join("none.json"))
                .unwrap()
                .projects
                .is_empty()
        );
        atomic_write(&path, b"{not json").unwrap();
        assert!(Workspace::load(&path).is_err());
        assert_eq!(std::fs::read(&path).unwrap(), b"{not json");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn atomic_recovery_and_conflicts() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        private_dir(&dir).unwrap();
        let id = project_id(&dir.join("state"), &dir).unwrap();
        assert_eq!(id, project_id(&dir.join("state"), &dir).unwrap());
        let before = fingerprint(&dir).unwrap();
        atomic_write(&dir.join("patchbay.json"), b"{}").unwrap();
        assert_ne!(before, fingerprint(&dir).unwrap());
        let path = dir.join("workspace.json");
        Workspace::default().save(&path).unwrap();
        assert!(Workspace::load(&path).unwrap().projects.is_empty());
        atomic_write(&path, br#"{"version":999}"#).unwrap();
        assert!(Workspace::load(&path).is_err());
        std::fs::remove_dir_all(dir).unwrap();
    }
}
