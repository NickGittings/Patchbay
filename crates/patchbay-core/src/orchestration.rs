//! Persistent scan findings and coordinated implementation. Stored beside tasks, never in source.
//! Launch identities are persisted before spawning; integrations record intent before touching Git.
use crate::agent_bridge::{LaunchContext, Role, new_id};
use crate::context::{self, ContextSection};
use crate::git::{git, run};
use crate::model::{COORDINATOR_SCOPE, Project, SCAN_SCOPE, TerminalSpec, WORKER_SCOPE};
use crate::recovery::{self, Choice, Damage};
use crate::{policy::AllowAll, pty::SessionSpec, session::Record, tasks};
use anyhow::{Context, Result, anyhow, ensure};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::hash::{Hash, Hasher};
use std::path::{Path, PathBuf};

/// Environment variable naming a quick task's output folder under `<git-common-dir>/patchbay/outputs/`.
pub const OUTPUTS_ENV: &str = "PATCHBAY_OUTPUTS";

/// The output folder for quick task `id`, created if needed and canonical, so it can be granted
/// to the task agent (`--add-dir`) without dirtying the repo.
///
/// # Errors
/// Fails when `root` isn't in a git repo, `id` isn't a valid id, or the folder can't be created.
pub fn outputs_dir(root: &Path, id: &str) -> Result<PathBuf> {
    valid_id(id)?;
    let dir = tasks::store_dir(root)?.join("outputs").join(id);
    std::fs::create_dir_all(&dir)?;
    Ok(dir.canonicalize()?)
}

/// The outputs root folder when it exists, canonical and without creating it, for checking a resume.
#[must_use]
pub fn existing_outputs_root(root: &Path) -> Option<PathBuf> {
    tasks::store_dir(root)
        .ok()?
        .join("outputs")
        .canonicalize()
        .ok()
}

/// Set on runs and teams that a restart paused; Stop clears only this notice.
pub const RESTART_NOTICE: &str = "Paused after restart";
/// Set on teams and runs restored from a previous copy. Unlike [`RESTART_NOTICE`], nothing resumes
/// these automatically: the copy may predate finished work.
pub const RECOVERY_NOTICE: &str =
    "Paused after restoring a previous copy. Check for finished work before continuing.";

/// How a reconcile treats the first look at a project after Patchbay started.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Restoring {
    /// Not a restart.
    No,
    /// A restart: pause the Chat teams whose work it interrupted; an idle team keeps running.
    Interrupted,
}
impl From<bool> for Restoring {
    fn from(restoring: bool) -> Self {
        if restoring {
            Self::Interrupted
        } else {
            Self::No
        }
    }
}
use std::sync::Mutex;

mod archive;
pub mod chat;
pub(crate) mod chat_settings;
pub(crate) mod chat_stages;
pub(crate) mod chat_view;
pub mod poll;

static PROCESS_DRIVER_TOKEN: std::sync::LazyLock<String> =
    std::sync::LazyLock::new(|| uuid::Uuid::new_v4().to_string());

/// Shown when another Patchbay process already drives this project's orchestration.
pub const DRIVEN_ELSEWHERE: &str = "Another Patchbay is coordinating this project. Continue there, or close the project there first.";

fn store_lock(root: &Path) -> Result<crate::workspace::StoreGuard> {
    crate::workspace::store_lock(&tasks::store_dir(root)?.join("orchestration.lock"))
}

struct WorkGuard {
    file: Option<fs::File>,
    _fallback: Option<crate::session::operations::Guard<'static>>,
}

impl Drop for WorkGuard {
    fn drop(&mut self) {
        if let Some(file) = self.file.take() {
            let _ = file.unlock();
        }
    }
}

fn project_lock_path(root: &Path, project_id: &str, name: &str) -> Result<PathBuf> {
    let key = crate::workspace::session_id(project_id, &format!("@{name}"), "");
    Ok(tasks::store_dir(root)?.join(format!("{name}-{key}.lock")))
}

fn project_lock(path: &Path) -> Result<WorkGuard> {
    let file = crate::workspace::private_lock(path)?;
    match file.lock() {
        Ok(()) => Ok(WorkGuard {
            file: Some(file),
            _fallback: None,
        }),
        Err(error) if crate::workspace::locks_unsupported(&error) => Ok(WorkGuard {
            file: None,
            _fallback: Some(crate::workspace::path_lock(path)),
        }),
        Err(error) => Err(error.into()),
    }
}

/// Whether someone, this process included, holds the lock at `path`.
fn project_lock_held(path: Result<PathBuf>) -> bool {
    let Ok(path) = path else {
        return false;
    };
    let Ok(file) = fs::OpenOptions::new().read(true).write(true).open(&path) else {
        return false;
    };
    match file.try_lock() {
        Ok(()) => {
            let _ = file.unlock();
            false
        }
        Err(fs::TryLockError::WouldBlock) => true,
        Err(fs::TryLockError::Error(error)) if crate::workspace::locks_unsupported(&error) => {
            crate::workspace::PATHS
                .acquire(vec![path], Some(std::time::Duration::ZERO))
                .is_none()
        }
        Err(fs::TryLockError::Error(_)) => false,
    }
}

fn work_lock_path(root: &Path, project_id: &str) -> Result<PathBuf> {
    project_lock_path(root, project_id, "work")
}

fn work_lock(root: &Path, project_id: &str) -> Result<WorkGuard> {
    project_lock(&work_lock_path(root, project_id)?)
}

fn try_work_lock(root: &Path, project_id: &str) -> Result<Option<WorkGuard>> {
    let path = work_lock_path(root, project_id)?;
    let file = crate::workspace::private_lock(&path)?;
    match file.try_lock() {
        Ok(()) => Ok(Some(WorkGuard {
            file: Some(file),
            _fallback: None,
        })),
        Err(fs::TryLockError::WouldBlock) => Ok(None),
        Err(fs::TryLockError::Error(error)) if crate::workspace::locks_unsupported(&error) => {
            Ok(crate::workspace::PATHS
                .acquire(vec![path], Some(std::time::Duration::ZERO))
                .map(|guard| WorkGuard {
                    file: None,
                    _fallback: Some(guard),
                }))
        }
        Err(fs::TryLockError::Error(error)) => Err(error.into()),
    }
}

fn work_busy(root: &Path, project_id: &str) -> bool {
    project_lock_held(work_lock_path(root, project_id))
}

/// Held, under the work lock, from before an integration is saved until it settles. Other work
/// also takes the work lock, so only this one tells a running merge from one a crash cut off.
fn merge_lock(root: &Path, project_id: &str) -> Result<WorkGuard> {
    project_lock(&project_lock_path(root, project_id, "merge")?)
}

fn merging(root: &Path, project_id: &str) -> bool {
    project_lock_held(project_lock_path(root, project_id, "merge"))
}

/// Exclusive process-level ownership of driving a project's orchestration.
#[derive(Debug)]
pub struct Driver {
    file: Option<fs::File>,
    path: PathBuf,
    taken_over: bool,
}

impl Driver {
    /// Lock file path, used to detect when a project relinks to another repository.
    #[must_use]
    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Whether another process drove this project since this process last did.
    #[must_use]
    pub fn taken_over(&self) -> bool {
        self.taken_over
    }
}

impl Drop for Driver {
    fn drop(&mut self) {
        if let Some(file) = self.file.take() {
            let _ = file.unlock();
        }
    }
}

/// Path of the per-project driver lock file.
///
/// # Errors
/// Fails when `root` is not inside a Git repository.
pub fn driver_path(root: &Path, project_id: &str) -> Result<PathBuf> {
    let key = crate::workspace::session_id(project_id, "@driver", "");
    Ok(tasks::store_dir(root)?.join(format!("driver-{key}.lock")))
}

/// Try to claim driver ownership for `project_id` using `token`.
///
/// Returns `Ok(None)` when another process currently holds the driver lock. On a filesystem
/// without file locks no process can be excluded: every one drives, as before driver locks, and
/// the shared token is left alone since nothing guards rewriting it.
///
/// # Errors
/// Fails if the lock file cannot be opened, locked, read, or updated.
pub fn drive_as(root: &Path, project_id: &str, token: &str) -> Result<Option<Driver>> {
    use std::io::{Read, Seek, SeekFrom, Write};
    let path = driver_path(root, project_id)?;
    let mut file = crate::workspace::private_lock(&path)?;
    match file.try_lock() {
        Ok(()) => {}
        Err(fs::TryLockError::WouldBlock) => return Ok(None),
        Err(fs::TryLockError::Error(error)) if crate::workspace::locks_unsupported(&error) => {
            return Ok(Some(unlocked_driver(path, token)));
        }
        Err(fs::TryLockError::Error(error)) => return Err(error.into()),
    }
    let mut previous = String::new();
    file.seek(SeekFrom::Start(0))?;
    file.read_to_string(&mut previous)?;
    let taken_over = previous.trim() != token;
    if taken_over {
        file.set_len(0)?;
        file.seek(SeekFrom::Start(0))?;
        file.write_all(token.as_bytes())?;
        file.sync_all()?;
    }
    Ok(Some(Driver {
        file: Some(file),
        path,
        taken_over,
    }))
}

/// A driver without a lock. Only its first drive of the project in this process counts as taking
/// over, so reopening the project doesn't pause its work as a restart would.
fn unlocked_driver(path: PathBuf, token: &str) -> Driver {
    static DRIVEN: Mutex<Option<HashSet<(PathBuf, String)>>> = Mutex::new(None);
    let taken_over = DRIVEN
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .get_or_insert_default()
        .insert((path.clone(), token.to_owned()));
    Driver {
        file: None,
        path,
        taken_over,
    }
}

/// Try to claim driver ownership for `project_id` for the current process.
///
/// Returns `Ok(None)` when another process currently holds the driver lock.
///
/// # Errors
/// Fails if the lock file cannot be opened, locked, read, or updated.
pub fn drive(root: &Path, project_id: &str) -> Result<Option<Driver>> {
    drive_as(root, project_id, &PROCESS_DRIVER_TOKEN)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Kind {
    Scan,
    Implementation,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum State {
    Running,
    Paused,
    Stopped,
    Complete,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum JobState {
    Pending,
    Launching,
    Running,
    Complete,
    Failed,
    Integrating,
    Integrated,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ScanReport {
    pub references: Vec<String>,
    pub findings: String,
    pub uncertainties: String,
    pub suggested_work: String,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Job {
    #[serde(default)]
    pub shared_worktree: bool,
    #[serde(default)]
    pub paths: Vec<String>,
    #[serde(default)]
    pub result_kind: ResultKind,
    pub id: String,
    pub preset: String,
    pub terminal: TerminalSpec,
    pub state: JobState,
    pub request_id: String,
    pub session_id: Option<String>,
    pub error: Option<String>,
    pub report: Option<ScanReport>,
    pub instructions: String,
    pub components: Vec<String>,
    pub dependencies: Vec<String>,
    pub task: Option<String>,
    pub base: Option<String>,
    pub commit: Option<String>,
    pub summary: Option<String>,
    /// Absolute file paths submitted via `team-report --output` for task results.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub outputs: Vec<String>,
    /// When the job submitted its explicit report, in Unix milliseconds.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reported_ms: Option<u64>,
    pub integration_base: Option<String>,
    pub integrated_head: Option<String>,
    #[serde(default)]
    pub observed_working: bool,
    #[serde(default)]
    pub launched_ms: u64,
    /// A failed chat assignment the user discarded or the lead closed. It holds nothing back.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub discarded: bool,
    /// A chat assignment the user stopped from the Agents canvas. Stays visible as Stopped until
    /// dismissed or retried, while still unblocking its round like a discarded job.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub stopped: bool,
}
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ResultKind {
    Report,
    #[default]
    Code,
    Task,
}

impl Job {
    fn new(terminal: TerminalSpec) -> Self {
        let preset = terminal.id.clone();
        Self {
            result_kind: ResultKind::Code,
            shared_worktree: false,
            paths: vec![],
            id: new_id(),
            preset,
            terminal,
            state: JobState::Pending,
            request_id: new_id(),
            session_id: None,
            error: None,
            report: None,
            instructions: String::new(),
            components: vec![],
            dependencies: vec![],
            task: None,
            base: None,
            commit: None,
            summary: None,
            outputs: vec![],
            reported_ms: None,
            integration_base: None,
            integrated_head: None,
            observed_working: false,
            launched_ms: 0,
            discarded: false,
            stopped: false,
        }
    }
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Run {
    #[serde(default)]
    pub chat_team: Option<String>,
    #[serde(default)]
    pub auto: Option<context::AutoBrief>,
    pub id: String,
    pub project_id: String,
    pub task: Option<String>,
    pub kind: Kind,
    pub state: State,
    pub goal: String,
    pub components: Vec<String>,
    pub target: String,
    pub branch: String,
    pub source_revision: String,
    #[serde(default)]
    pub source_roots: Vec<String>,
    pub integrated_head: String,
    pub jobs: Vec<Job>,
    pub coordinator: Option<Job>,
    pub workers: Vec<TerminalSpec>,
    pub sealed: bool,
    pub accepted_partial: bool,
    /// A planner started with this scan's findings.
    #[serde(default)]
    pub planned: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created_ms: Option<u64>,
    pub error: Option<String>,
}
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Draft {
    #[serde(default)]
    pub auto: Option<context::AutoBrief>,
    /// Client-generated identity makes creation safe after a lost reply.
    pub id: String,
    pub kind: Kind,
    pub goal: String,
    #[serde(default)]
    pub components: Vec<String>,
    pub task: Option<String>,
    pub presets: Vec<TerminalSpec>,
    pub coordinator: Option<TerminalSpec>,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AssignmentDraft {
    #[serde(default)]
    pub paths: Vec<String>,
    #[serde(default)]
    pub result_kind: ResultKind,
    pub id: String,
    pub instructions: String,
    pub components: Vec<String>,
    pub dependencies: Vec<String>,
    pub preset: String,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum Command {
    Inspect,
    SubmitScan { report: ScanReport },
    CreateAssignments { assignments: Vec<AssignmentDraft> },
    SealAssignments,
    SubmitWorker { summary: String, commit: String },
    Integrate { assignment: String },
}
#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum Control {
    Pause,
    Resume,
    Stop,
    Retry {
        job: String,
        /// Run the job on this agent instead of the one that failed.
        #[serde(default)]
        terminal: Option<TerminalSpec>,
    },
    ContinueJob {
        job: String,
        #[serde(rename = "requestId")]
        request_id: String,
    },
    ContinueScan,
}
#[derive(Default, Serialize, Deserialize)]
struct Store {
    #[serde(default)]
    ledger: Option<archive::Ledger>,
    #[serde(default)]
    teams: Vec<chat::Team>,
    #[serde(default)]
    owners: Vec<chat::Owner>,
    runs: Vec<Run>,
}
fn file(root: &Path) -> Result<PathBuf> {
    Ok(tasks::store_dir(root)?.join("orchestration.json"))
}
fn settled(state: State, job: &Job) -> bool {
    job.state == JobState::Integrated || matches!(state, State::Complete | State::Stopped)
}
fn journal_name(run: &str, job: &str) -> String {
    format!("integration-{run}-{job}.json")
}

fn read_store(path: &Path) -> Result<Store> {
    let bytes = fs::read(path).with_context(|| format!("Cannot read {}", path.display()))?;
    serde_json::from_slice(&bytes).with_context(|| format!("Cannot parse {}", path.display()))
}

fn load(root: &Path) -> Result<Store> {
    Ok(load_adopting(root)?.0)
}

/// [`load`], and whether it adopted an interrupted integration that isn't saved yet.
fn load_adopting(root: &Path) -> Result<(Store, bool)> {
    let path = file(root)?;
    let mut store = match read_store(&path) {
        Ok(s) => s,
        Err(e)
            if e.downcast_ref::<std::io::Error>()
                .is_some_and(|e| e.kind() == std::io::ErrorKind::NotFound) =>
        {
            Store::default()
        }
        Err(e) => return Err(e),
    };
    let rebuild = (store.ledger.is_none()
        || store
            .ledger
            .as_ref()
            .is_some_and(archive::Ledger::needs_outputs_rebuild))
        && path.with_file_name(archive::ARCHIVE).try_exists()?;
    archive::attach(&path, &mut store)?;
    let mut adopted = rebuild;
    let mut damaged = Vec::new();
    for r in &mut store.runs {
        for j in &mut r.jobs {
            if settled(r.state, j) {
                continue;
            }
            let journal = path.with_file_name(journal_name(&r.id, &j.id));
            let Ok(bytes) = fs::read(&journal) else {
                continue;
            };
            match serde_json::from_slice::<Job>(&bytes) {
                Ok(intent) => {
                    if j.state == JobState::Integrating
                        && j.commit == intent.commit
                        && j.integration_base == intent.integration_base
                        && merging(root, &r.project_id)
                    {
                        continue;
                    }
                    adopted |= r.state != State::Paused
                        || j.state != JobState::Integrating
                        || j.commit.is_none()
                        || j.integration_base != intent.integration_base;
                    r.state = State::Paused;
                    if j.commit.is_none() {
                        j.commit = intent.commit;
                        j.summary = intent.summary;
                        j.task = intent.task;
                        j.base = intent.base;
                    }
                    j.state = JobState::Integrating;
                    j.integration_base = intent.integration_base;
                }
                Err(e) => {
                    r.state = State::Paused;
                    let (state, next) = if j.commit.is_some() {
                        (JobState::Integrating, "integrate again")
                    } else {
                        (JobState::Failed, "retry the job")
                    };
                    j.state = state;
                    let kept =
                        recovery::stable_damaged_path(&journal).unwrap_or_else(|_| journal.clone());
                    j.error = Some(format!(
                        "Invalid integration journal ({e}). Kept at {}. Check the target branch, then {next}.",
                        kept.display()
                    ));
                    r.error.clone_from(&j.error);
                    damaged.push((journal, kept));
                }
            }
        }
    }
    // A journal that could not be moved is found again by every load; saving it once is enough.
    let kept = |store: &Store| -> Result<()> {
        if serde_json::to_vec(&read_store(&path)?)? == serde_json::to_vec(store)? {
            return Ok(());
        }
        save(root, store)
    };
    if !damaged.is_empty() && kept(&store).is_ok() {
        for (journal, kept) in damaged {
            let _ = fs::rename(journal, kept);
        }
    }
    Ok((store, adopted))
}

/// Remove the journals of settled work in a saved `store`.
fn sweep(root: &Path, store: &Store) {
    let Ok(dir) = tasks::store_dir(root) else {
        return;
    };
    let Ok(entries) = fs::read_dir(&dir) else {
        return;
    };
    let names: HashSet<_> = entries
        .flatten()
        .filter_map(|e| e.file_name().into_string().ok())
        .filter(|n| n.starts_with("integration-"))
        .collect();
    for r in &store.runs {
        for j in &r.jobs {
            if !settled(r.state, j) {
                continue;
            }
            let name = journal_name(&r.id, &j.id);
            if !names.contains(&name) {
                continue;
            }
            let path = dir.join(name);
            if let Ok(bytes) = fs::read(&path) {
                if serde_json::from_slice::<Job>(&bytes).is_ok() {
                    let _ = fs::remove_file(path);
                } else {
                    let _ = recovery::set_aside(&path);
                }
            }
        }
    }
}

fn save(root: &Path, store: &Store) -> Result<()> {
    let path = file(root)?;
    let bytes = serde_json::to_vec(store)?;
    let _ = recovery::keep_previous(&path);
    crate::workspace::atomic_write(&path, &bytes)
}

/// Inspect the project's coordination state.
/// # Errors
/// Fails if the store path cannot be resolved inside Git.
pub fn damage(root: &Path) -> Result<Option<Damage>> {
    let Ok(path) = file(root) else {
        return Ok(None);
    };
    if matches!(path.try_exists(), Ok(false)) {
        return Ok(None);
    }
    let _guard = store_lock(root)?;
    Ok(load(root)
        .err()
        .map(|e| Damage::new::<Store>(&path, format!("{e:#}"))))
}

/// Preserve broken state and optionally restore the previous snapshot.
/// # Errors
/// Fails if the snapshot is invalid or the files cannot be preserved or replaced.
pub fn recover(root: &Path, choice: Choice) -> Result<()> {
    let _guard = store_lock(root)?;
    if load(root).is_ok() {
        return Ok(());
    }
    let path = file(root)?;
    if matches!(choice, Choice::SetAside) {
        // A fresh store must not adopt the old one's archived rounds and messages.
        let archive = path.with_file_name(archive::ARCHIVE);
        let kept = recovery::damaged_path(&archive)?;
        let moved = match fs::rename(&archive, &kept) {
            Ok(()) => true,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => false,
            Err(e) => return Err(e.into()),
        };
        return recovery::set_aside(&path).inspect_err(|_| {
            if moved {
                let _ = fs::rename(&kept, &archive);
            }
        });
    }
    let mut store = read_store(&recovery::previous(&path))?;
    store.ledger = None;
    archive::attach(&path, &mut store)?;
    for project in store
        .teams
        .iter()
        .map(|t| t.project_id.clone())
        .collect::<HashSet<_>>()
    {
        chat::restore(&mut store, &project);
    }
    for t in &mut store.teams {
        if t.state == State::Running || t.error.as_deref() == Some(RESTART_NOTICE) {
            t.state = State::Paused;
            t.error = Some(RECOVERY_NOTICE.into());
        }
        // A chosen lead launches even while work is paused, so hold it until the user resumes.
        if let Some(reset) = &mut t.reset
            && reset.phase == chat::ResetPhase::Queued
        {
            reset.phase = chat::ResetPhase::Failed;
            reset.error = Some(RECOVERY_NOTICE.into());
        }
        for m in &mut t.messages {
            if !m.passive && m.state == chat::DeliveryState::Pending {
                m.state = chat::DeliveryState::Uncertain;
            }
        }
    }
    for r in &mut store.runs {
        if r.state == State::Running || r.error.as_deref() == Some(RESTART_NOTICE) {
            r.state = State::Paused;
            r.error = Some(RECOVERY_NOTICE.into());
        }
        let tree = target(r).ok().map(Path::to_path_buf);
        for j in &mut r.jobs {
            if j.state == JobState::Complete
                && j.result_kind == ResultKind::Code
                && !j.shared_worktree
                && let (Some(tree), Some(commit)) = (&tree, &j.commit)
                && ancestor(tree, commit, "HEAD").unwrap_or(false)
            {
                j.state = JobState::Integrating;
            }
        }
    }
    recovery::replace_damaged(&path, &serde_json::to_vec(&store)?)
}
fn modify<T>(root: &Path, f: impl FnOnce(&mut Store) -> Result<T>) -> Result<T> {
    let _guard = store_lock(root)?;
    let (mut store, adopted) = load_adopting(root)?;
    let before = serde_json::to_vec(&store)?;
    let result = f(&mut store);
    // Failures (notably merge conflicts) also have durable state; unchanged polls do no I/O.
    // An adopted integration is saved too, so later loads agree on it whoever is merging then.
    if adopted || before != serde_json::to_vec(&store)? {
        save(root, &store)?;
        sweep(root, &store);
    }
    result
}
fn get<'a>(store: &'a mut Store, id: &str) -> Result<&'a mut Run> {
    store
        .runs
        .iter_mut()
        .find(|r| r.id == id)
        .ok_or_else(|| anyhow!("Unknown provider run"))
}
fn head(root: &Path) -> Result<String> {
    run(git(root).args(["rev-parse", "HEAD"]))
}
fn branch(root: &Path) -> Result<String> {
    run(git(root).args(["symbolic-ref", "--short", "HEAD"]))
}
fn clean(root: &Path) -> Result<()> {
    ensure!(
        run(git(root).args(["status", "--porcelain", "--untracked-files=all"]))?.is_empty(),
        "Coordinated implementation requires a clean target; commit or move your changes first"
    );
    ensure!(
        !git(root)
            .args(["rev-parse", "--verify", "MERGE_HEAD"])
            .output()?
            .status
            .success(),
        "Resolve the target's merge first"
    );
    Ok(())
}
fn ancestor(root: &Path, a: &str, b: &str) -> Result<bool> {
    Ok(git(root)
        .args(["merge-base", "--is-ancestor", a, b])
        .output()?
        .status
        .success())
}
/// Includes local edits and untracked contents: a report of the same HEAD can still be stale.
fn revision(root: &Path) -> Result<String> {
    let mut hash = std::collections::hash_map::DefaultHasher::new();
    head(root)?.hash(&mut hash);
    branch(root)?.hash(&mut hash);
    let diff = git(root).args(["diff", "HEAD", "--binary"]).output()?;
    ensure!(diff.status.success(), "Cannot fingerprint source changes");
    diff.stdout.hash(&mut hash);
    let files = git(root)
        .args(["ls-files", "--others", "--exclude-standard", "-z"])
        .output()?;
    ensure!(files.status.success(), "Cannot fingerprint untracked files");
    for name in files.stdout.split(|b| *b == 0).filter(|s| !s.is_empty()) {
        name.hash(&mut hash);
        let path = root.join(std::str::from_utf8(name)?);
        let is_symlink = std::fs::symlink_metadata(&path)?.file_type().is_symlink();
        is_symlink.hash(&mut hash);
        if is_symlink {
            std::fs::read_link(path)?.hash(&mut hash);
        } else {
            std::fs::read(path)?.hash(&mut hash);
        }
    }
    Ok(format!("{:016x}", hash.finish()))
}
fn revision_of_roots(target: &Path, source_roots: &[String]) -> Result<String> {
    if source_roots.is_empty() {
        return revision(target);
    }
    let mut hash = std::collections::hash_map::DefaultHasher::new();
    for root in source_roots {
        root.hash(&mut hash);
        revision(Path::new(root))?.hash(&mut hash);
    }
    Ok(format!("{:016x}", hash.finish()))
}
fn source_revision(r: &Run) -> Result<String> {
    revision_of_roots(target(r)?, &r.source_roots)
}
fn target_project(project: &Project, task: Option<&str>, components: &[String]) -> Result<Project> {
    task.map_or_else(
        || Ok(project.clone()),
        |id| {
            tasks::project_in(
                project,
                &tasks::find(Path::new(&project.root), id)?,
                components,
            )
            .map(|(p, _)| p)
        },
    )
}
fn target(run: &Run) -> Result<&Path> {
    let root = Path::new(&run.target);
    ensure!(
        branch(root)? == run.branch,
        "The run's target branch changed"
    );
    Ok(root)
}
const ID_LIMIT: usize = 80;

fn valid_id(id: &str) -> Result<()> {
    validate_id_length_and_chars(id, ID_LIMIT)
}

fn validate_id_length_and_chars(id: &str, limit: usize) -> Result<()> {
    ensure!(
        !id.is_empty()
            && id.len() <= limit
            && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-'),
        "Invalid run or assignment id"
    );
    Ok(())
}
/// Create an optional scan round or an implementation run after plan acceptance.
pub fn create(project: &Project, project_id: &str, draft: Draft) -> Result<Run> {
    valid_id(&draft.id)?;
    ensure!(!draft.goal.trim().is_empty(), "Describe the goal first");
    ensure!(!draft.presets.is_empty(), "Choose agent presets");
    for terminal in draft.presets.iter().chain(draft.coordinator.iter()) {
        ensure!(
            terminal.kind == crate::TerminalKind::Agent && !terminal.command.trim().is_empty(),
            "Choose agent presets"
        );
    }
    for id in &draft.components {
        ensure!(project.component(id).is_some(), "Unknown component {id}");
    }
    let mut components = if draft.kind == Kind::Implementation && draft.components.is_empty() {
        project.components.iter().map(|c| c.id.clone()).collect()
    } else {
        draft.components.clone()
    };
    components.sort();
    components.dedup();
    let mapped = target_project(project, draft.task.as_deref(), &components)?;
    let root = Path::new(&mapped.root);
    // A project rooted in a subfolder still uses the complete worktree for Git checks.
    let root = crate::git::repo_root(root)
        .ok_or_else(|| anyhow!("Provider runs need a Git repository"))?;
    let mut source_roots = vec![root.display().to_string()];
    let mut outside_target = false;
    for c in mapped
        .components
        .iter()
        .filter(|c| components.is_empty() || components.contains(&c.id))
    {
        if let Some(repo) = crate::git::repo_root(&mapped.component_dir(c)) {
            if draft.kind == Kind::Implementation && repo != root {
                outside_target = true;
            }
            let repo = repo.display().to_string();
            if !source_roots.contains(&repo) {
                source_roots.push(repo);
            }
        }
    }
    let implementation = draft.kind == Kind::Implementation;
    let (auto, coordinated) = (draft.auto.is_some(), draft.coordinator.is_some());
    let startable = |store: &Store| -> Result<()> {
        ensure!(
            !store.runs.iter().any(|r| Path::new(&r.target) == root
                && matches!(r.state, State::Running | State::Paused)),
            "An unfinished provider run already exists in this task"
        );
        chat::ensure_available(store, project_id, &root, auto)?;
        ensure!(
            !implementation || coordinated,
            "Choose an implementation coordinator"
        );
        ensure!(
            !outside_target,
            "Coordinated implementation requires components in the target repository"
        );
        Ok(())
    };
    // Reading the whole worktree is slow, so only for a run that would otherwise be created.
    let wanted = {
        let _guard = store_lock(Path::new(&project.root))?;
        let store = load(Path::new(&project.root))?;
        !store.runs.iter().any(|r| r.id == draft.id) && startable(&store).is_ok()
    };
    let checked = wanted.then(|| {
        if implementation {
            clean(&root)?;
        }
        revision_of_roots(&root, &source_roots)
    });
    modify(Path::new(&project.root), |store| {
        if let Some(existing) = archive::lookup(Path::new(&project.root), store, &draft.id)? {
            ensure!(
                existing.project_id == project_id
                    && existing.task == draft.task
                    && existing.kind == draft.kind
                    && existing.goal == draft.goal
                    && existing.components == components,
                "Run identity belongs to different inputs"
            );
            return Ok(existing.clone());
        }
        startable(store)?;
        let source_revision =
            checked.context("Provider runs changed while checking the worktree; try again")??;
        let run = Run {
            chat_team: None,
            auto: draft.auto,
            id: draft.id,
            project_id: project_id.into(),
            task: draft.task,
            kind: draft.kind,
            state: State::Running,
            goal: draft.goal,
            components,
            target: root.display().to_string(),
            branch: branch(&root)?,
            source_revision,
            source_roots,
            integrated_head: head(&root)?,
            jobs: if draft.kind == Kind::Scan {
                draft.presets.iter().cloned().map(Job::new).collect()
            } else {
                vec![]
            },
            coordinator: draft.coordinator.map(Job::new),
            workers: if draft.kind == Kind::Implementation {
                draft.presets
            } else {
                vec![]
            },
            sealed: false,
            accepted_partial: false,
            planned: false,
            created_ms: Some(crate::pty::now_ms()),
            error: None,
        };
        store.runs.push(run.clone());
        Ok(run)
    })
}
/// All records are retained, including stopped runs and worker worktrees.
pub fn list(root: &Path, project_id: &str) -> Result<Vec<Run>> {
    let path = file(root)?;
    if matches!(path.try_exists(), Ok(false)) {
        return Ok(vec![]);
    }
    let _guard = store_lock(root)?;
    Ok(load(root)?
        .runs
        .into_iter()
        .filter(|r| r.project_id == project_id)
        .collect())
}
/// Read a hot or archived provider run.
/// # Errors
/// Fails if history cannot be read.
pub fn find(root: &Path, project_id: &str, id: &str) -> Result<Option<Run>> {
    let path = file(root)?;
    if matches!(path.try_exists(), Ok(false)) {
        return Ok(None);
    }
    let _guard = store_lock(root)?;
    match archive::lookup(root, &load(root)?, id) {
        Err(e) if e.is::<archive::Removed>() => Ok(None),
        result => result.map(|run| run.filter(|r| r.project_id == project_id)),
    }
}
pub fn read(root: &Path, project_id: &str, id: &str) -> Result<Run> {
    find(root, project_id, id)?.ok_or_else(|| anyhow!("Unknown provider run"))
}
/// Archived quick-task rounds for Chat history, excluding hot copies.
///
/// # Errors
/// Fails if the orchestration store or archive cannot be read.
pub fn archived_task_runs(root: &Path, project_id: &str) -> Result<Vec<Run>> {
    if !file(root)?.try_exists()? {
        return Ok(vec![]);
    }
    let _guard = store_lock(root)?;
    archive::task_runs(root, &load(root)?, project_id)
}
/// Recorded job outputs across hot and archived provider runs for `project_id`.
///
/// # Errors
/// Fails if the orchestration store or archive cannot be read.
pub fn recorded_outputs(root: &Path, project_id: &str) -> Result<Vec<String>> {
    let path = file(root)?;
    if matches!(path.try_exists(), Ok(false)) {
        return Ok(vec![]);
    }
    let _guard = store_lock(root)?;
    archive::recorded_outputs(root, project_id, &load(root)?)
}
/// Validation and review of a target wait for its complete implementation assignment list.
/// A paused run still holds them back, and the refusal says how to release it.
///
/// # Errors
/// Fails while an unstopped implementation run of `worktree` has assignments left to
/// integrate, or when the runs can't be read.
pub fn ensure_integrated(root: &Path, project_id: &str, worktree: &Path) -> Result<()> {
    let worktree = crate::git::repo_root(worktree).unwrap_or_else(|| worktree.to_path_buf());
    // Projects outside Git have no provider runs.
    if crate::git::repo_root(root).is_none() {
        return Ok(());
    }
    for r in list(root, project_id)? {
        if r.kind == Kind::Implementation
            && Path::new(&r.target) == worktree
            && r.state != State::Stopped
        {
            let integrated = r.sealed && !r.jobs.is_empty() && r.jobs.iter().all(job_done);
            ensure!(
                integrated || r.state != State::Paused,
                "The coordinated build \"{}\" is paused before all its assignments were integrated. Resume it to finish integrating, or stop it to validate or review the work as it is.",
                r.goal
            );
            ensure!(
                integrated,
                "All implementation assignments must be integrated before validation or review"
            );
        }
    }
    Ok(())
}

fn finished(run: &mut Run) {
    if run.chat_team.is_some() {
        return;
    }
    if run.kind == Kind::Scan {
        if run.jobs.iter().all(|j| j.report.is_some()) {
            run.state = State::Complete;
            run.error = None;
        }
    } else if run.sealed
        && !run.jobs.is_empty()
        && run.jobs.iter().all(|j| j.state == JobState::Integrated)
    {
        run.state = State::Complete;
        run.error = None;
        if let Some(coordinator) = &mut run.coordinator {
            coordinator.state = JobState::Complete;
        }
    }
}
/// Reconcile only known launch request IDs. Explicit submissions, never process exit, finish jobs.
/// Restored runs pause before new work can start; existing sessions and reports remain attached.
#[must_use]
pub fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
}

pub fn reconcile(
    root: &Path,
    project_id: &str,
    records: &[Record],
    restoring: impl Into<Restoring>,
) -> Result<Vec<Run>> {
    reconcile_at(root, project_id, records, restoring, now_ms())
}
const LIMIT_STOPPED: &str =
    "Stopped at its usage limit. Retry on another agent, or after the limit resets";
/// `sampled_ms` is captured before listing sessions; snapshots cannot judge later launches.
pub fn reconcile_at(
    root: &Path,
    project_id: &str,
    records: &[Record],
    restoring: impl Into<Restoring>,
    sampled_ms: u64,
) -> Result<Vec<Run>> {
    let mode = restoring.into();
    let restoring = mode != Restoring::No;
    modify(root, |store| {
        let mut busy: Option<bool> = None;
        let mut is_busy = || *busy.get_or_insert_with(|| work_busy(root, project_id));
        // Teams a restart left running keep their rounds running too.
        let kept = if restoring {
            // Patchbay may have exited after saving an integration but before removing its journal.
            sweep(root, store);
            chat::restore(store, project_id)
        } else {
            HashSet::new()
        };
        for r in store.runs.iter_mut().filter(|r| r.project_id == project_id) {
            if restoring
                && r.state == State::Running
                && r.chat_team.as_ref().is_none_or(|t| !kept.contains(t))
            {
                r.state = State::Paused;
                r.error = Some(RESTART_NOTICE.into());
            }
            if matches!(r.state, State::Complete | State::Stopped) {
                continue;
            }
            let kind = r.kind;
            for (j, coordinates) in r.jobs.iter_mut().map(|j| (j, false)).chain(
                r.coordinator
                    .iter_mut()
                    .filter(|_| r.chat_team.is_none())
                    .map(|j| (j, true)),
            ) {
                if !matches!(
                    j.state,
                    JobState::Launching | JobState::Running | JobState::Pending
                ) || j.launched_ms > sampled_ms
                {
                    continue;
                }
                if !restoring && j.state == JobState::Launching && is_busy() {
                    continue;
                }
                let record = records.iter().find(|record| {
                    record.metadata.project_id == project_id
                        && record.request_ids.contains(&j.request_id)
                });
                if j.state == JobState::Pending && j.session_id.is_none() && record.is_none() {
                    continue;
                }
                if let Some(record) = record {
                    j.session_id = Some(record.id.clone());
                    let agent = record
                        .snapshot
                        .as_ref()
                        .and_then(|s| s.status.agent.as_ref());
                    if agent.is_some_and(|a| {
                        a.authoritative
                            && matches!(
                                a.state,
                                crate::status::AgentState::Working
                                    | crate::status::AgentState::NeedsInput
                            )
                    }) {
                        j.observed_working = true;
                    }
                    let idle = agent.is_some_and(|a| {
                        a.authoritative
                            && ((a.state == crate::status::AgentState::Review
                                // The agent is woken to submit once it finishes.
                                && !a.background_work)
                                || a.state == crate::status::AgentState::Ended
                                || (a.state == crate::status::AgentState::Idle
                                    && j.observed_working))
                    });
                    if let Some(rejected) = record
                        .snapshot
                        .as_ref()
                        .and_then(|s| s.status.model_rejected.as_ref())
                    {
                        let role = match (coordinates, kind, j.result_kind) {
                            (true, _, _) => "Builder",
                            (_, Kind::Scan, _) => "Scanner",
                            (_, _, ResultKind::Task) => "Task",
                            _ => "Sub-builder",
                        };
                        j.state = JobState::Failed;
                        j.error = Some(crate::adapters::rejection_message(
                            role,
                            record.metadata.model.as_deref().unwrap_or("default"),
                            record.metadata.adapter,
                            rejected,
                        ));
                        r.state = State::Paused;
                        r.error.clone_from(&j.error);
                    } else if agent.is_some_and(|a| a.limit_stopped_ms.is_some()) {
                        j.state = JobState::Failed;
                        j.error = Some(LIMIT_STOPPED.into());
                        r.state = State::Paused;
                        r.error.clone_from(&j.error);
                    } else if record
                        .snapshot
                        .as_ref()
                        .is_some_and(|s| !s.running || s.status.stopped)
                        || idle
                    {
                        j.state = JobState::Failed;
                        j.error = Some("Agent finished without the required submission".into());
                        r.state = State::Paused;
                        r.error.clone_from(&j.error);
                    } else {
                        j.state = JobState::Running;
                        j.error = None;
                    }
                } else if restoring
                    || j.error.is_some()
                    || (j.state == JobState::Running
                        && sampled_ms.saturating_sub(j.launched_ms) > 5000)
                {
                    j.state = if j.state == JobState::Running {
                        JobState::Failed
                    } else {
                        JobState::Launching
                    };
                    j.error.get_or_insert_with(|| {
                        "Launch could not be reconciled; Retry to continue".into()
                    });
                    r.state = State::Paused;
                    r.error.clone_from(&j.error);
                }
            }
            finished(r);
        }
        Ok(store
            .runs
            .iter()
            .filter(|r| r.project_id == project_id)
            .cloned()
            .collect())
    })
}
/// Give the preset's unlaunched jobs and later assignments the model `terminal` carries, so one
/// its provider refused is not launched again.
fn share_model(r: &mut Run, terminal: &TerminalSpec) {
    let unlaunched = r
        .jobs
        .iter_mut()
        .filter(|j| j.state == JobState::Pending)
        .map(|j| &mut j.terminal);
    for t in r.workers.iter_mut().chain(unlaunched) {
        if t.id == terminal.id {
            t.model.clone_from(&terminal.model);
        }
    }
}
/// Manual controls do not delete artifacts or reset a worker's preserved checkout.
pub fn control(root: &Path, project_id: &str, id: &str, control: Control) -> Result<Run> {
    let _work = work_lock(root, project_id)?;
    let scan_rev = if matches!(control, Control::ContinueScan | Control::Retry { .. }) {
        let snap = {
            let _guard = store_lock(root)?;
            let store = load(root)?;
            archive::lookup(root, &store, id)?.filter(|r| {
                r.project_id == project_id
                    && r.kind == Kind::Scan
                    && r.chat_team.is_none()
                    && match control {
                        Control::ContinueScan => {
                            r.state != State::Stopped && r.jobs.iter().any(|j| j.report.is_some())
                        }
                        _ => !matches!(r.state, State::Stopped | State::Complete),
                    }
            })
        };
        snap.map(|r| {
            let rev = source_revision(&r);
            (r.target, r.branch, r.source_roots, rev)
        })
    } else {
        None
    };
    modify(root, |store| {
        if !store.runs.iter().any(|r| r.id == id)
            && let Some(archived) = archive::lookup(root, store, id)?
        {
            ensure!(
                archived.project_id == project_id,
                "Run belongs to another project"
            );
            ensure!(
                archived.chat_team.is_none(),
                "Use Chat Sub-builder controls for chat-owned rounds"
            );
            if matches!(control, Control::Stop) {
                return Ok(archived);
            }
            ensure!(archived.state != State::Stopped, "This run was stopped");
            if archived.state == State::Complete {
                match control {
                    Control::Pause | Control::Resume => return Ok(archived),
                    Control::ContinueScan => {
                        ensure!(
                            archived.kind == Kind::Scan
                                && archived.jobs.iter().any(|j| j.report.is_some()),
                            "No completed scan reports are available"
                        );
                        let current_rev = match scan_rev {
                            Some((target, branch_name, source_roots, rev))
                                if archived.target == target
                                    && archived.branch == branch_name
                                    && archived.source_roots == source_roots =>
                            {
                                rev?
                            }
                            _ => anyhow::bail!("Run target changed while checking scan reports"),
                        };
                        ensure!(
                            current_rev == archived.source_revision,
                            "Scan reports are stale; start a new round"
                        );
                        return Ok(archived);
                    }
                    _ => {}
                }
            }
            anyhow::bail!("Unknown provider run");
        }
        let r = get(store, id)?;
        ensure!(r.project_id == project_id, "Run belongs to another project");
        ensure!(
            r.chat_team.is_none(),
            "Use Chat Sub-builder controls for chat-owned rounds"
        );
        if r.state == State::Stopped && matches!(control, Control::Stop) {
            return Ok(r.clone());
        }
        ensure!(r.state != State::Stopped, "This run was stopped");
        match control {
            Control::Pause => {
                if r.state != State::Complete {
                    r.state = State::Paused;
                }
            }
            Control::Stop => {
                if r.state != State::Complete {
                    r.state = State::Stopped;
                    clear_restart_notice(&mut r.error);
                }
            }
            Control::Resume => {
                if r.state == State::Complete {
                    return Ok(r.clone());
                }
                target(r)?;
                ensure!(
                    !r.jobs
                        .iter()
                        .chain(r.coordinator.iter())
                        .any(|j| j.state == JobState::Failed),
                    "Retry failed assignments or continue with available scan findings"
                );
                r.state = State::Running;
                r.error = None;
                finished(r);
            }
            Control::ContinueScan => {
                ensure!(
                    r.kind == Kind::Scan && r.jobs.iter().any(|j| j.report.is_some()),
                    "No completed scan reports are available"
                );
                let current_rev = match scan_rev {
                    Some((target, branch_name, source_roots, rev))
                        if r.target == target
                            && r.branch == branch_name
                            && r.source_roots == source_roots =>
                    {
                        rev?
                    }
                    _ => anyhow::bail!("Run target changed while checking scan reports"),
                };
                ensure!(
                    current_rev == r.source_revision,
                    "Scan reports are stale; start a new round"
                );
                r.accepted_partial = true;
                r.state = State::Complete;
                r.error = None;
            }
            Control::ContinueJob { job, request_id } => {
                target(r)?;
                let j = r
                    .jobs
                    .iter_mut()
                    .chain(r.coordinator.iter_mut())
                    .find(|j| j.id == job)
                    .ok_or_else(|| anyhow!("Unknown job"))?;
                ensure!(
                    j.state == JobState::Failed
                        && j.session_id.is_some()
                        && j.request_id == request_id,
                    "Only the current failed job can continue its conversation"
                );
                j.state = JobState::Running;
                j.error = None;
                r.state = if r
                    .jobs
                    .iter()
                    .chain(r.coordinator.iter())
                    .any(|j| j.state == JobState::Failed)
                {
                    State::Paused
                } else {
                    State::Running
                };
                r.error = None;
            }
            Control::Retry { job, terminal } => {
                ensure!(r.state != State::Complete, "Run is complete");
                ensure!(
                    terminal.as_ref().is_none_or(chat::supported),
                    "Choose a supported agent preset"
                );
                if r.kind == Kind::Scan {
                    let current_rev = match scan_rev {
                        Some((target, branch_name, source_roots, rev))
                            if r.target == target
                                && r.branch == branch_name
                                && r.source_roots == source_roots =>
                        {
                            rev?
                        }
                        _ => anyhow::bail!("Run target changed while checking scan reports"),
                    };
                    ensure!(
                        current_rev == r.source_revision,
                        "Scan reports are stale; start a new round"
                    );
                }
                let j = r
                    .jobs
                    .iter_mut()
                    .chain(r.coordinator.iter_mut())
                    .find(|j| j.id == job)
                    .ok_or_else(|| anyhow!("Unknown job"))?;
                ensure!(
                    matches!(j.state, JobState::Failed | JobState::Launching),
                    "Only failed or unconfirmed jobs may be retried"
                );
                // An unconfirmed launch may still be live under its original agent.
                ensure!(
                    terminal.is_none() || j.state == JobState::Failed,
                    "Only a failed job can change agent"
                );
                if j.state != JobState::Launching {
                    j.request_id = new_id();
                    j.session_id = None;
                }
                if let Some(terminal) = &terminal {
                    j.terminal = terminal.clone();
                }
                j.state = JobState::Pending;
                j.error = None;
                j.observed_working = false;
                // The Builder's model is its own role's; scanners and sub-builders share theirs.
                if let Some(terminal) = terminal
                    && r.coordinator.as_ref().is_none_or(|c| c.id != job)
                    // A model matched to a backup replaces only the job that ran out.
                    && (terminal.model.is_none() || terminal.model != terminal.backup_model)
                {
                    share_model(r, &terminal);
                }
                r.state = if r
                    .jobs
                    .iter()
                    .chain(r.coordinator.iter())
                    .any(|j| j.state == JobState::Failed)
                {
                    State::Paused
                } else {
                    State::Running
                };
                r.error = None;
            }
        }
        Ok(r.clone())
    })
}
/// Complete reports for exactly the goal, scope and revision that scanners investigated.
pub fn planner_section(
    root: &Path,
    project_id: &str,
    id: &str,
    goal: &str,
    components: &[String],
) -> Result<ContextSection> {
    let r = read(root, project_id, id)?;
    let mut scope = components.to_vec();
    scope.sort();
    scope.dedup();
    ensure!(
        r.kind == Kind::Scan && r.state == State::Complete,
        "Finish scans or choose Continue with available findings"
    );
    ensure!(
        r.goal == goal && r.components == scope && source_revision(&r)? == r.source_revision,
        "Scan reports are stale: goal, scope or source changed"
    );
    Ok(ContextSection {
        source: None,
        title: "Scan findings".into(),
        body: format!(
            "Goal: {}\nSource revision: {}\nSource checkout: {}\nSource branch: {}\nSource HEAD: {}\nCode references are relative to the source checkout; investigate there when resolving disagreements. Reports are independent investigations, not review verdicts.\n{}",
            r.goal,
            r.source_revision,
            r.target,
            r.branch,
            r.integrated_head,
            r.jobs
                .iter()
                .filter_map(|j| j.report.as_ref().map(|report| format!(
                    "\n### {} ({})\n{}",
                    j.terminal.name,
                    j.preset,
                    serde_json::to_string_pretty(report).unwrap()
                )))
                .collect::<String>()
        ),
    })
}
/// Record that a planner started with a scan's findings, so later scope changes aren't drift.
///
/// # Errors
/// Fails if the scan is unknown to the project or the store can't be saved.
pub fn mark_planned(root: &Path, project_id: &str, id: &str) -> Result<()> {
    modify(root, |s| {
        let r = get(s, id)?;
        ensure!(
            r.project_id == project_id && r.kind == Kind::Scan,
            "Unknown scan round"
        );
        r.planned = true;
        Ok(())
    })
}
/// [`planner_section`] for a round recovered from a planner's earlier launch. A restart must still
/// work once that round is out of date, so its findings are left out and the notice says why.
#[must_use]
pub fn recovered_planner_section(
    root: &Path,
    project_id: &str,
    id: &str,
    goal: &str,
    components: &[String],
) -> (Option<ContextSection>, Option<String>) {
    match planner_section(root, project_id, id, goal, components) {
        Ok(section) => (Some(section), None),
        Err(error) => (None, Some(format!("Scan findings left out · {error}"))),
    }
}
fn authorize(run: &Run, launch: &LaunchContext) -> Result<()> {
    ensure!(
        run.project_id == launch.project_id && run.state != State::Stopped,
        "Run is unavailable to this session"
    );
    Ok(())
}
fn session_run<'a>(runs: &'a [Run], session: &str) -> Option<&'a Run> {
    runs.iter().find(|r| {
        r.coordinator
            .iter()
            .chain(r.jobs.iter())
            .any(|j| j.session_id.as_deref() == Some(session))
    })
}

/// Agent commands derive the owning run from the authenticated session, never caller input.
pub fn command(root: &Path, launch: &LaunchContext, command: Command) -> Result<Run> {
    if let Command::Integrate { assignment } = command {
        return integrate_command(root, launch, &assignment);
    }
    // Cheap refusals first: `modify` reports them, and only a valid submission reads worktrees.
    let submittable = |r: &&Run| authorize(r, launch).is_ok() && r.chat_team.is_none();
    let scan_rev = if let Command::SubmitScan { report } = &command
        && launch.role == Role::Scanner
        && !report.findings.trim().is_empty()
    {
        let snap = {
            let _guard = store_lock(root)?;
            session_run(&load(root)?.runs, &launch.agent_session)
                .filter(submittable)
                .filter(|r| r.kind == Kind::Scan)
                .cloned()
        };
        snap.map(|r| {
            let rev = source_revision(&r);
            (r.id, r.target, r.branch, r.source_roots, rev)
        })
    } else {
        None
    };
    let worker_check = if let Command::SubmitWorker { summary, .. } = &command
        && launch.role == Role::Worker
        && !summary.trim().is_empty()
    {
        let snap = {
            let _guard = store_lock(root)?;
            let runs = load(root)?.runs;
            session_run(&runs, &launch.agent_session)
                .filter(submittable)
                .and_then(|r| {
                    r.jobs
                        .iter()
                        .find(|j| j.session_id.as_deref() == Some(&launch.agent_session))
                        .map(|j| (j.request_id.clone(), j.task.clone(), j.base.clone()))
                })
        };
        snap.and_then(|(request_id, task_id, base)| {
            let id = task_id.as_deref()?;
            let task = tasks::find(root, id);
            let clean_res = task.as_ref().ok().map(|t| clean(Path::new(&t.worktree)));
            Some((request_id, task_id, base, task, clean_res))
        })
    } else {
        None
    };
    modify(root, |store| {
        let r = store
            .runs
            .iter_mut()
            .find(|r| {
                r.coordinator
                    .iter()
                    .chain(r.jobs.iter())
                    .any(|j| j.session_id.as_deref() == Some(&launch.agent_session))
            })
            .ok_or_else(|| anyhow!("Session does not own a provider run"))?;
        authorize(r, launch)?;
        ensure!(
            r.chat_team.is_none(),
            "Use chat-team commands for chat-owned rounds"
        );
        let coordinator = launch.role == Role::Coordinator
            && r.coordinator
                .as_ref()
                .is_some_and(|j| j.session_id.as_deref() == Some(&launch.agent_session));
        match command {
            Command::Inspect => {}
            Command::SubmitScan { report } => {
                ensure!(
                    launch.role == Role::Scanner && r.kind == Kind::Scan,
                    "Only a scanner can submit a scan report"
                );
                ensure!(
                    !report.findings.trim().is_empty(),
                    "Report findings are empty"
                );
                let current_rev = match scan_rev {
                    Some((run_id, target, branch_name, source_roots, rev))
                        if r.id == run_id
                            && r.target == target
                            && r.branch == branch_name
                            && r.source_roots == source_roots =>
                    {
                        rev?
                    }
                    _ => anyhow::bail!("Run target changed while checking scan report"),
                };
                ensure!(
                    current_rev == r.source_revision,
                    "Source changed; scan report is stale"
                );
                let completed = r.state == State::Complete;
                let j = r
                    .jobs
                    .iter_mut()
                    .find(|j| j.session_id.as_deref() == Some(&launch.agent_session))
                    .ok_or_else(|| anyhow!("Scanner does not own this report"))?;
                ensure!(
                    !completed || j.report.is_some(),
                    "This scan round has already been handed off"
                );
                if let Some(previous) = &j.report {
                    ensure!(previous == &report, "Report already submitted");
                }
                j.report = Some(report);
                j.state = JobState::Complete;
                j.error = None;
                finished(r);
            }
            Command::CreateAssignments { assignments } => {
                ensure!(
                    coordinator && r.state == State::Running && !r.sealed,
                    "Only the active coordinator can create assignments before sealing"
                );
                let previous = r.jobs.clone();
                let result = add_assignments(r, assignments);
                if result.is_err() {
                    r.jobs = previous;
                }
                result?;
            }
            Command::SealAssignments => {
                ensure!(
                    coordinator && !r.jobs.is_empty(),
                    "Only the coordinator can seal a nonempty assignment list"
                );
                r.sealed = true;
                finished(r);
            }
            Command::SubmitWorker { summary, commit } => {
                ensure!(
                    launch.role == Role::Worker && !summary.trim().is_empty(),
                    "Workers must submit a completion summary"
                );
                let j = r
                    .jobs
                    .iter_mut()
                    .find(|j| j.session_id.as_deref() == Some(&launch.agent_session))
                    .ok_or_else(|| anyhow!("Sub-builder does not own this assignment"))?;
                let _task_id = j
                    .task
                    .as_deref()
                    .ok_or_else(|| anyhow!("Sub-builder has no checkout"))?;
                let (task, clean_res) = match worker_check {
                    Some((request_id, task_id, base, task_res, clean_res))
                        if j.request_id == request_id && j.task == task_id && j.base == base =>
                    {
                        (task_res?, clean_res)
                    }
                    _ => anyhow::bail!("Sub-builder assignment changed while checking worktree"),
                };
                let tree = Path::new(&task.worktree);
                clean_res.unwrap_or_else(|| clean(tree))?;
                ensure!(
                    commit == head(tree)? && commit.chars().all(|c| c.is_ascii_hexdigit()),
                    "Submit the worker checkout's committed HEAD"
                );
                let base = j
                    .base
                    .as_deref()
                    .ok_or_else(|| anyhow!("Sub-builder has no base revision"))?;
                ensure!(
                    commit != base && ancestor(tree, base, &commit)?,
                    "Sub-builder result must contain commits based on its assigned revision"
                );
                ensure!(
                    matches!(
                        j.state,
                        JobState::Running | JobState::Failed | JobState::Complete
                    ),
                    "Assignment is already integrating or integrated"
                );
                j.commit = Some(commit);
                j.summary = Some(summary);
                j.state = JobState::Complete;
                j.error = None;
            }
            Command::Integrate { .. } => unreachable!(),
        }
        Ok(r.clone())
    })
}

fn integrate_command(root: &Path, launch: &LaunchContext, assignment: &str) -> Result<Run> {
    let _work = work_lock(root, &launch.project_id)?;
    let _merge = merge_lock(root, &launch.project_id)?;
    let inspected = {
        let tree = {
            let _guard = store_lock(root)?;
            session_run(&load(root)?.runs, &launch.agent_session).map(|r| PathBuf::from(&r.target))
        };
        tree.map(|tree| {
            let res = clean(&tree);
            (tree, res)
        })
    };
    enum Step {
        Done(Box<Run>),
        Merge {
            run_id: String,
            tree: PathBuf,
            commit: String,
            intent: Box<Job>,
        },
    }
    let step = modify(root, |store| {
        let r = store
            .runs
            .iter_mut()
            .find(|r| {
                r.coordinator
                    .iter()
                    .chain(r.jobs.iter())
                    .any(|j| j.session_id.as_deref() == Some(&launch.agent_session))
            })
            .ok_or_else(|| anyhow!("Session does not own a provider run"))?;
        authorize(r, launch)?;
        ensure!(
            r.chat_team.is_none(),
            "Use chat-team commands for chat-owned rounds"
        );
        let coordinator = launch.role == Role::Coordinator
            && r.coordinator
                .as_ref()
                .is_some_and(|j| j.session_id.as_deref() == Some(&launch.agent_session));
        ensure!(
            coordinator,
            "Only the owning coordinator can integrate assignments"
        );
        match prepare_integrate(
            r,
            assignment,
            inspected.as_ref().map(|(tree, res)| (tree.as_path(), res)),
        )? {
            IntegratePlan::AlreadyDone => Ok(Step::Done(Box::new(r.clone()))),
            IntegratePlan::Adopted => {
                finished(r);
                Ok(Step::Done(Box::new(r.clone())))
            }
            IntegratePlan::Merge {
                run_id,
                tree,
                commit,
                intent,
            } => Ok(Step::Merge {
                run_id,
                tree,
                commit,
                intent,
            }),
        }
    })?;
    let Step::Merge {
        run_id,
        tree,
        commit,
        intent,
    } = step
    else {
        let Step::Done(run) = step else {
            unreachable!()
        };
        return Ok(*run);
    };
    let merge_result = write_journal_and_merge(&tree, &run_id, assignment, &commit, &intent)?;
    modify(root, |store| {
        let r = get(store, &run_id)?;
        let index = r
            .jobs
            .iter()
            .position(|j| j.id == assignment)
            .ok_or_else(|| anyhow!("Unknown assignment"))?;
        match merge_result {
            Ok(()) => {
                finish_integrate(r, index, &tree)?;
                finished(r);
                Ok(r.clone())
            }
            Err(error) => {
                fail_integrate(r, index, assignment, &error);
                Err(error)
            }
        }
    })
}
fn add_assignments(r: &mut Run, drafts: Vec<AssignmentDraft>) -> Result<()> {
    for mut draft in drafts {
        ensure!(
            r.chat_team.is_some() || draft.result_kind == ResultKind::Code,
            "Report assignments require a chat-owned round"
        );
        valid_id(&draft.id)?;
        chat::validate_paths(&draft.paths)?;
        ensure!(
            !draft.instructions.trim().is_empty(),
            "Assignment instructions are empty"
        );
        // Empty means the selected run scope, not every component in the project map.
        // Normalize before comparing a retried assignment to its persisted form.
        if draft.components.is_empty() {
            draft.components.clone_from(&r.components);
        }
        ensure!(
            draft.components.iter().all(|id| r.components.contains(id)),
            "Assignment is outside the run scope"
        );
        let terminal = r
            .workers
            .iter()
            .find(|t| t.id == draft.preset)
            .ok_or_else(|| anyhow!("Sub-builder preset was not selected for this run"))?
            .clone();
        if let Some(j) = r.jobs.iter().find(|j| j.id == draft.id) {
            ensure!(
                j.paths == draft.paths
                    && j.instructions == draft.instructions
                    && j.components == draft.components
                    && j.dependencies == draft.dependencies
                    && j.preset == draft.preset
                    && j.result_kind == draft.result_kind,
                "Assignment id already has different instructions"
            );
            continue;
        }
        let mut j = Job::new(terminal);
        j.result_kind = draft.result_kind;
        j.paths = draft.paths;
        j.id = draft.id;
        j.instructions = draft.instructions;
        j.components = draft.components;
        j.dependencies = draft.dependencies;
        r.jobs.push(j);
    }
    fn visit(
        id: &str,
        jobs: &[Job],
        visiting: &mut HashSet<String>,
        done: &mut HashSet<String>,
    ) -> Result<()> {
        if done.contains(id) {
            return Ok(());
        }
        ensure!(
            visiting.insert(id.into()),
            "Assignment dependencies contain a cycle"
        );
        let j = jobs
            .iter()
            .find(|j| j.id == id)
            .ok_or_else(|| anyhow!("Unknown assignment dependency {id}"))?;
        for dep in &j.dependencies {
            visit(dep, jobs, visiting, done)?;
        }
        visiting.remove(id);
        done.insert(id.into());
        Ok(())
    }
    let mut done = HashSet::new();
    for j in &r.jobs {
        visit(&j.id, &r.jobs, &mut HashSet::new(), &mut done)?;
    }
    Ok(())
}
fn job_done(j: &Job) -> bool {
    j.state == JobState::Integrated
        || ((matches!(j.result_kind, ResultKind::Report | ResultKind::Task) || j.shared_worktree)
            && j.state == JobState::Complete
            && j.summary.is_some())
}
enum IntegratePlan {
    AlreadyDone,
    Adopted,
    Merge {
        run_id: String,
        tree: PathBuf,
        commit: String,
        intent: Box<Job>,
    },
}

fn check_inspected_clean(tree: &Path, inspected: Option<(&Path, &Result<()>)>) -> Result<()> {
    match inspected {
        Some((path, Ok(()))) if path == tree => Ok(()),
        Some((path, Err(e))) if path == tree => Err(anyhow!("{e:#}")),
        _ => anyhow::bail!("Run target changed while checking worktree cleanliness"),
    }
}

fn prepare_integrate(
    r: &mut Run,
    id: &str,
    inspected: Option<(&Path, &Result<()>)>,
) -> Result<IntegratePlan> {
    let tree = target(r)?.to_path_buf();
    let index = r
        .jobs
        .iter()
        .position(|j| j.id == id)
        .ok_or_else(|| anyhow!("Unknown assignment"))?;
    let j = &r.jobs[index];
    ensure!(
        j.result_kind == ResultKind::Code,
        "Reports do not require integration"
    );
    if j.state == JobState::Integrated {
        return Ok(IntegratePlan::AlreadyDone);
    }
    ensure!(
        matches!(j.state, JobState::Complete | JobState::Integrating),
        "Sub-builder must submit a committed result first"
    );
    ensure!(
        j.dependencies
            .iter()
            .all(|id| r.jobs.iter().any(|j| &j.id == id && job_done(j))),
        "Dependencies are not integrated"
    );
    let commit = j
        .commit
        .clone()
        .ok_or_else(|| anyhow!("Sub-builder has no committed result"))?;
    // The intent was saved before merge: adopt a merge completed before a lost reply or crash.
    if j.state == JobState::Integrating && ancestor(&tree, &commit, "HEAD")? {
        check_inspected_clean(&tree, inspected)?;
        finish_integrate(r, index, &tree)?;
        return Ok(IntegratePlan::Adopted);
    }
    check_inspected_clean(&tree, inspected)?;
    ensure!(
        head(&tree)? == r.integrated_head,
        "Target changed outside this run; inspect it before continuing"
    );
    ensure!(
        !r.jobs
            .iter()
            .enumerate()
            .any(|(i, j)| i != index && j.state == JobState::Integrating),
        "Resolve the current integration first"
    );
    r.jobs[index].state = JobState::Integrating;
    r.jobs[index].integration_base = Some(r.integrated_head.clone());
    Ok(IntegratePlan::Merge {
        run_id: r.id.clone(),
        tree,
        commit,
        intent: Box::new(r.jobs[index].clone()),
    })
}

/// Write the integration journal (after `Integrating` is saved) and execute `git merge`.
/// Returns `Err` if writing the journal failed, or `Ok(merge_result)` for the Git merge outcome.
fn write_journal_and_merge(
    tree: &Path,
    run_id: &str,
    assignment: &str,
    commit: &str,
    intent: &Job,
) -> Result<Result<()>> {
    let journal = tasks::store_dir(tree)?.join(journal_name(run_id, assignment));
    crate::workspace::atomic_write(&journal, &serde_json::to_vec(intent)?)?;
    Ok(run(git(tree).args(["merge", "--no-ff", "--no-edit", commit])).map(|_| ()))
}

fn finish_integrate(r: &mut Run, index: usize, tree: &Path) -> Result<()> {
    let integrated = head(tree)?;
    r.jobs[index].state = JobState::Integrated;
    r.jobs[index].integrated_head = Some(integrated.clone());
    // The run repeats its job's error; another job's stays.
    let error = r.jobs[index].error.take();
    if error.is_some() && r.error == error {
        r.error = None;
    }
    r.integrated_head = integrated;
    Ok(())
}

fn fail_integrate(r: &mut Run, index: usize, id: &str, error: &anyhow::Error) {
    r.state = State::Paused;
    r.error = Some(format!(
        "Integration conflict in {id}: {error}. Resolve and commit in the target, then integrate again."
    ));
    r.jobs[index].error.clone_from(&r.error);
}
/// A launch prepared in core, with immutable identity and a role-specific briefing.
pub struct Launch {
    pub project: Project,
    pub terminal: TerminalSpec,
    pub scope: &'static str,
    pub task: Option<String>,
    pub spec: SessionSpec,
    pub request_id: String,
}
/// Prepare and persist one ready job; the caller launches it via the existing session service.
/// `dispatch` must reconcile a lost launch reply using the persisted request id.
pub fn launch(
    root: &Path,
    project_id: &str,
    id: &str,
    job_id: &str,
    project: &Project,
    dispatch: impl FnOnce(Launch) -> Result<String>,
) -> Result<Run> {
    let _work = work_lock(root, project_id)?;
    let step1 = modify(root, |store| {
        chat::reserve_check(store, project_id, id, job_id)?;
        let r = get(store, id)?;
        ensure!(
            r.project_id == project_id && r.state == State::Running,
            "Provider run is paused or unavailable"
        );
        let is_coordinator = r.coordinator.as_ref().is_some_and(|j| j.id == job_id);
        let index = r.jobs.iter().position(|j| j.id == job_id);
        let j = if is_coordinator {
            r.coordinator.as_ref().unwrap()
        } else {
            &r.jobs[index.ok_or_else(|| anyhow!("Unknown job"))?]
        };
        // A retry of the same launch request is idempotent in the service.
        ensure!(
            matches!(j.state, JobState::Pending | JobState::Launching),
            "Job already launched"
        );
        ensure!(
            j.dependencies
                .iter()
                .all(|dep| r.jobs.iter().any(|j| &j.id == dep && job_done(j))),
            "Dependencies are not integrated"
        );
        Ok((r.clone(), is_coordinator, index, j.request_id.clone()))
    });
    let (r, is_coordinator, index, request_id) = match step1 {
        Ok(values) => values,
        Err(error) => {
            record_waiting(root, project_id, id, job_id, &error)?;
            return Err(error);
        }
    };
    let prepared: Result<_> = (|| {
        target(&r)?;
        if r.kind == Kind::Scan {
            ensure!(
                source_revision(&r)? == r.source_revision,
                "Source changed; start a new scan round"
            );
        }
        let scope = if is_coordinator {
            COORDINATOR_SCOPE
        } else if r.kind == Kind::Scan {
            SCAN_SCOPE
        } else {
            WORKER_SCOPE
        };
        let mut mapped = target_project(project, r.task.as_deref(), &r.components)?;
        let task = if scope == WORKER_SCOPE && !r.jobs[index.unwrap()].shared_worktree {
            if r.jobs[index.unwrap()].result_kind == ResultKind::Code {
                clean(target(&r)?)?;
                ensure!(
                    head(target(&r)?)? == r.integrated_head,
                    "Target changed outside this run"
                );
            }
            let j = &r.jobs[index.unwrap()];
            let chosen = if j.task.is_none() {
                // Adopt an already-created worktree after a crash between Git and saving the run.
                let worker_branch = format!("patchbay/worker/{}/{}", r.id, j.id);
                let task = tasks::list(root)?
                    .into_iter()
                    .find(|t| t.branch.as_deref() == Some(&worker_branch))
                    .map(Ok)
                    .unwrap_or_else(|| {
                        tasks::create(
                            root,
                            tasks::TaskDraft {
                                title: format!(
                                    "Worker: {}",
                                    j.instructions.lines().next().unwrap_or(&j.id)
                                ),
                                branch: worker_branch,
                                base: Some(r.integrated_head.clone()),
                                components: j.components.clone(),
                            },
                        )
                    })?;
                // Saved now, so a launch refused or failed from here still names its worktree.
                modify(root, |store| {
                    let r = get(store, id)?;
                    let j = r
                        .jobs
                        .iter_mut()
                        .find(|j| j.id == job_id && j.request_id == request_id)
                        .ok_or_else(|| anyhow!("Unknown job"))?;
                    if j.task.is_none() {
                        j.base.clone_from(&task.base);
                        j.task = Some(task.id.clone());
                    }
                    Ok(())
                })?;
                Some(task.id)
            } else {
                j.task.clone()
            };
            mapped = target_project(project, chosen.as_deref(), &j.components)?;
            chosen
        } else {
            r.task.clone()
        };
        let j = if is_coordinator {
            r.coordinator.as_ref().unwrap()
        } else {
            &r.jobs[index.unwrap()]
        };
        let mut terminal = j.terminal.clone();
        terminal.id = j.request_id.clone();
        // The continuation section calls every change in the checkout the stopped agent's. That
        // holds only in a checkout of the job's own, for a job that edits it.
        let report_only = scope == SCAN_SCOPE || j.result_kind != ResultKind::Code;
        let shared_from = if report_only {
            terminal.continuation = None;
            None
        } else if j.shared_worktree {
            terminal.continuation.take()
        } else {
            None
        };
        let body = if j.result_kind == ResultKind::Task {
            format!(
                "Do only this task in this folder. You may run tools and create files. Don't edit tracked source or Git state unless the task asks you to. Save files you create under {} unless the task names a place. Finish with {} (repeat --output for each file the user should see; omit --output when there are no files). For iOS simulator work, you can use `xcrun simctl io booted screenshot <path>` or `xcrun simctl io booted recordVideo <path>`. Contact the lead using {}. A final reply or process exit is not completion. Do not use provider-native subagents.",
                context::env_var(OUTPUTS_ENV),
                context::agent_command("team-report --summary <what you did> --output <path>"),
                context::agent_command("team-send --id <id> --to lead --text <question>"),
            )
        } else if j.shared_worktree && j.result_kind == ResultKind::Report {
            format!(
                "Inspect the live shared worktree without editing code or Git state. Other agents may be working; state what you observed and any validation limits. Submit {}. Contact the lead using {}. Do not use provider-native subagents.",
                context::agent_command("team-report --summary <report>"),
                context::agent_command("team-send --id <id> --to lead --text <question>"),
            )
        } else if j.shared_worktree {
            format!(
                "Work ONLY on your assigned scope in this shared worktree. Other agents may be editing independent files. Ask the lead with {} before expanding scope or changing overlapping files. Never commit, stash, reset, merge, or alter other agents' changes. Report changed files and validation explicitly using {}. A final reply or process exit is not completion. Do not use provider-native subagents.",
                context::agent_command("team-send --id <id> --to lead --text <question>"),
                context::agent_command("team-report --summary <report>"),
            )
        } else if j.result_kind == ResultKind::Report && scope == WORKER_SCOPE {
            format!(
                "Investigate ONLY your assignment in this isolated committed baseline. Do not edit source or Git state. Submit an explicit report using {}. Include the baseline revision and validation limitations. A final reply or process exit does not complete your assignment. Ask your lead questions with {}. Never use provider-native subagents.",
                context::agent_command("team-report --summary <report>"),
                context::agent_command("team-send --id <unique-id> --to lead --text <question>"),
            )
        } else {
            match scope {
                SCAN_SCOPE => format!(
                    "Investigate the goal and selected component scope without changing code or Git state. Submit an explicit report using: {}. JSON fields: references (array of file:line strings), findings, uncertainties, suggestedWork (strings). A final reply alone does not complete a scan. Write temporary report JSON outside the source tree.",
                    context::agent_command("scan-report --file report.json"),
                ),
                COORDINATOR_SCOPE => format!(
                    "Coordinate implementation of the approved shared plan using only the selected workers. On restart inspect the existing assignments first; preserve and continue them rather than creating duplicates. Do not use provider-native subagents. Create assignments with {} (array of {{id,instructions,components,dependencies,preset}}). IDs must be unique ASCII letters/digits/hyphens; dependencies refer to assignment IDs. Independent jobs launch concurrently; dependencies launch only after integration. Seal the list using {}. Poll {} to inspect progress. Workers use isolated worktrees. Integrate completed assignments SERIALly with {}. Resolve any conflicts in this target checkout, commit, then repeat integration. Do not finish until all assignments are integrated. Never delete worker worktrees or branches. Validation and review run only afterward.",
                    context::agent_command("assignments-create --file assignments.json"),
                    context::agent_command("assignments-seal"),
                    context::agent_command("assignments"),
                    context::agent_command("assignment-integrate <id>"),
                ),
                _ => format!(
                    "Implement ONLY your assignment in this isolated task worktree. Do not use provider-native subagents. Run relevant checks, commit your changes, leave the worktree clean, then submit {}. Do not merge into the target, modify other worker checkouts, or delete worktrees. A final reply alone does not complete this assignment.",
                    context::agent_command(
                        "worker-result --commit <HEAD-sha> --summary <completion-summary>"
                    ),
                ),
            }
        };
        let scope_ids = if scope == WORKER_SCOPE {
            &j.components
        } else {
            &r.components
        };
        let map_context = format!(
            "# Patchbay provider context\n\nProject: {}\nRoot: {}\nSelected components (paths relative to root):\n{}\nDependencies:\n{}",
            mapped.name,
            mapped.root,
            serde_json::to_string_pretty(
                &mapped
                    .components
                    .iter()
                    .filter(|c| scope_ids.is_empty() || scope_ids.contains(&c.id))
                    .collect::<Vec<_>>()
            )?,
            serde_json::to_string_pretty(&mapped.links)?
        );
        let mut text = format!(
            "{}\n\n## Provider run\nRun: {}\nGoal: {}\nComponents: {}\n{}\n\nAssignment: {}\nInstructions: {}\nSelected worker presets: {}\nShared plan:\n{}",
            map_context,
            r.id,
            r.goal,
            scope_ids.join(", "),
            body,
            j.id,
            j.instructions,
            r.workers
                .iter()
                .map(|w| w.id.as_str())
                .collect::<Vec<_>>()
                .join(", "),
            crate::plans::read(root, crate::planning::artifact_task(r.task.as_deref()))
                .map(|p| p.text)
                .unwrap_or_default()
        );
        if j.shared_worktree && j.result_kind != ResultKind::Task {
            text.push_str(&format!("\nReserved paths (empty means component scope): {}. Do not expand this scope without the lead's agreement.\n", j.paths.join(", ")));
        }
        if let Some(from) = shared_from {
            text.push_str(&format!(
                "\n{} had this assignment and stopped at its usage limit before finishing. Its conversation isn't available. Changes inside your assigned scope may be its unfinished work: check them before continuing. Every other change in this worktree belongs to another agent.\n",
                from.agent.replace(['\n', '\r', '`'], " "),
            ));
        }
        if let Some(auto) = &r.auto {
            text.push_str(&auto.markdown(if scope == SCAN_SCOPE {
                "scan"
            } else {
                "implement"
            }));
        }
        if r.chat_team.is_some() && !j.shared_worktree {
            text.push_str(&format!(
                "\nThis is a coordinated chat assignment. Use {} for code results, {} for report assignments, {} to inspect, and {} to contact the lead. Only your lead routes dependencies.\n",
                context::agent_command("team-result --commit <HEAD-sha> --summary <summary>"),
                context::agent_command("team-report --summary <report>"),
                context::agent_command("team"),
                context::agent_command("team-send --id <unique-id> --to lead --text <question>"),
            ));
        }
        let mut extra_dirs = vec![];
        let mut extra_env = BTreeMap::from([
            ("PATCHBAY_RUN_ID".into(), r.id.clone()),
            ("PATCHBAY_ASSIGNMENT_ID".into(), j.id.clone()),
        ]);
        if j.result_kind == ResultKind::Task {
            let out_dir = outputs_dir(root, &j.id)?;
            extra_env.insert(
                OUTPUTS_ENV.into(),
                crate::model::launch_dir(&out_dir).display().to_string(),
            );
            extra_dirs.push(out_dir);
        }
        let spec = context::job_agent_spec(
            &mapped,
            &terminal,
            &text,
            extra_dirs,
            scope,
            "Carry out the Provider run instructions in your Patchbay briefing and submit the required results using Patchbay agent commands.",
            extra_env,
            &AllowAll,
        )?;
        let session_id =
            crate::model::task_session_id(project_id, scope, &terminal.id, task.as_deref());
        let launch = Launch {
            project: mapped,
            terminal,
            scope,
            task,
            spec,
            request_id: request_id.clone(),
        };
        Ok((session_id, launch))
    })();
    let (session_id, launch) = match prepared {
        Ok(values) => values,
        Err(error) => {
            let _ = modify(root, |store| {
                let r = get(store, id)?;
                let j = r
                    .jobs
                    .iter_mut()
                    .chain(r.coordinator.iter_mut())
                    .find(|j| j.id == job_id);
                if let Some(j) = j
                    && j.state == JobState::Pending
                    && j.request_id == request_id
                {
                    j.state = JobState::Failed;
                    j.error = Some(error.to_string());
                    r.state = State::Paused;
                    r.error = Some(error.to_string());
                }
                Ok(())
            });
            return Err(error);
        }
    };
    // Setup or a pause between steps 1 and 3 may defer dispatch before the transport owns this briefing.
    let _pending = crate::session::PendingBriefing::new(&launch.spec);
    let step3 = modify(root, |store| {
        if let Err(error) = chat::reserve_check(store, project_id, id, job_id) {
            let msg = error.to_string();
            if msg.contains("paused or replacing") {
                anyhow::bail!("Waiting for coordination: {msg}");
            }
            return Err(error);
        }
        let r = get(store, id)?;
        if r.project_id != project_id || r.state != State::Running {
            anyhow::bail!("Waiting for coordination: provider run is paused or unavailable");
        }
        let j = if is_coordinator {
            r.coordinator
                .as_ref()
                .ok_or_else(|| anyhow!("Unknown job"))?
        } else {
            r.jobs
                .iter()
                .find(|j| j.id == job_id)
                .ok_or_else(|| anyhow!("Unknown job"))?
        };
        ensure!(
            j.request_id == request_id
                && matches!(j.state, JobState::Pending | JobState::Launching),
            "Waiting for coordination: job state changed before launch"
        );
        // `Control::Catalog` changes a waiting job's model without the work lock.
        ensure!(
            j.terminal.model == launch.terminal.model,
            "Waiting for coordination: the model changed while this launch was prepared"
        );
        ensure!(
            j.dependencies.iter().all(|dep| r
                .jobs
                .iter()
                .any(|other| &other.id == dep && job_done(other))),
            "Dependencies are not integrated"
        );
        let j = if is_coordinator {
            r.coordinator.as_mut().unwrap()
        } else {
            r.jobs.iter_mut().find(|j| j.id == job_id).unwrap()
        };
        j.session_id = Some(session_id);
        j.state = JobState::Launching;
        j.error = None;
        j.launched_ms = now_ms();
        Ok(())
    });
    if let Err(error) = step3 {
        record_waiting(root, project_id, id, job_id, &error)?;
        return Err(error);
    }
    let result = dispatch(launch);
    modify(root, |store| {
        let r = get(store, id)?;
        let j = if is_coordinator {
            r.coordinator
                .as_mut()
                .ok_or_else(|| anyhow!("Unknown job"))?
        } else {
            r.jobs
                .iter_mut()
                .find(|j| j.id == job_id)
                .ok_or_else(|| anyhow!("Unknown job"))?
        };
        if j.request_id == request_id {
            match result {
                Ok(sid) => {
                    j.session_id = Some(sid);
                    if j.state == JobState::Launching {
                        j.state = JobState::Running;
                    }
                }
                Err(error)
                    if error
                        .downcast_ref::<crate::worktree_setup::Pending>()
                        .is_some() =>
                {
                    if j.state == JobState::Launching {
                        j.state = JobState::Pending;
                        j.session_id = None;
                        j.launched_ms = 0;
                    }
                }
                Err(error) => {
                    if j.state == JobState::Launching {
                        j.error = Some(error.to_string());
                        r.error = Some(format!(
                            "Launch unconfirmed: {error}. Reconcile before retrying."
                        ));
                    }
                }
            }
        }
        Ok(r.clone())
    })
}

fn record_waiting(
    root: &Path,
    project_id: &str,
    id: &str,
    job_id: &str,
    error: &anyhow::Error,
) -> Result<()> {
    if error.to_string().contains("Waiting for coordination")
        || error.to_string().contains("concurrency limit")
    {
        chat::waiting(root, project_id, id, job_id, &error.to_string())?;
    }
    Ok(())
}

/// Whether work is paused only by a restart or a restored copy, not by a problem of its own.
pub(crate) fn restart_notice(error: Option<&str>) -> bool {
    matches!(error, Some(RESTART_NOTICE | RECOVERY_NOTICE))
}

/// Stopped work no longer waits to resume, so its restart notice is stale. Other errors stay.
pub(crate) fn clear_restart_notice(error: &mut Option<String>) {
    if restart_notice(error.as_deref()) {
        *error = None;
    }
}

pub const HISTORY_DAYS_SETTING: &str = "historyDays";
pub const DEFAULT_HISTORY_DAYS: u64 = 30;

/// A zero setting keeps history forever.
#[must_use]
pub fn history_retention_ms(settings: &serde_json::Value) -> Option<u64> {
    const DAY: u64 = 86_400_000;
    match settings[HISTORY_DAYS_SETTING]
        .as_u64()
        .and_then(|days| days.checked_mul(DAY))
    {
        Some(0) => None,
        value => Some(value.unwrap_or(DEFAULT_HISTORY_DAYS * DAY)),
    }
}

/// How much [`expire_history`] would remove from one project.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryPreview {
    pub messages: usize,
    pub runs: usize,
}

/// Count what [`expire_history`] would remove now, without changing the store or archive.
///
/// # Errors
/// Returns an error if the store or archive cannot be read.
pub fn preview_history(
    root: &Path,
    project_id: &str,
    keep_ms: u64,
    needed: &dyn Fn(&str) -> bool,
) -> Result<HistoryPreview> {
    let path = file(root)?;
    if !path.try_exists()? {
        return Ok(HistoryPreview::default());
    }
    let _guard = store_lock(root)?;
    // Expiry only needs teams and runs. Loading for recovery can write damaged journals.
    archive::preview(
        root,
        &read_store(&path)?,
        project_id,
        keep_ms,
        now_ms(),
        needed,
    )
}

/// Remove old settled history while preserving IDs and workspace references.
///
/// # Errors
/// Returns an error if the store or archive cannot be read or persisted.
pub fn expire_history(
    root: &Path,
    project_id: &str,
    keep_ms: u64,
    needed: &dyn Fn(&str) -> bool,
) -> Result<()> {
    if !file(root)?.try_exists()? {
        return Ok(());
    }
    modify(root, |store| {
        archive::expire(root, store, project_id, keep_ms, now_ms(), needed)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::TerminalKind;

    #[test]
    fn history_days_default_on_invalid_values_and_zero_disables_expiry() {
        use serde_json::json;
        for days in [
            json!(null),
            json!(30),
            json!(-1),
            json!("7"),
            json!(1.5),
            json!(u64::MAX),
        ] {
            assert_eq!(
                history_retention_ms(&json!({"historyDays":days})),
                Some(30 * 86_400_000)
            );
        }
        assert_eq!(history_retention_ms(&json!({})), Some(30 * 86_400_000));
        assert_eq!(history_retention_ms(&json!({"historyDays":0})), None);
        assert_eq!(
            history_retention_ms(&json!({"historyDays":7})),
            Some(7 * 86_400_000)
        );
    }

    struct Fixture {
        dir: PathBuf,
        root: PathBuf,
        project: Project,
    }
    impl Fixture {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!("patchbay-providers-{}", new_id()));
            let root = dir.join("repo");
            std::fs::create_dir_all(&root).unwrap();
            run(git(&root).args(["init", "-b", "main"])).unwrap();
            run(git(&root).args(["config", "user.email", "test@example.invalid"])).unwrap();
            run(git(&root).args(["config", "user.name", "Test"])).unwrap();
            std::fs::write(root.join("shared.txt"), "base\n").unwrap();
            run(git(&root).args(["add", "."])).unwrap();
            run(git(&root).args(["commit", "-m", "Initial"])).unwrap();
            let root = root.canonicalize().unwrap();
            let project = Project {
                worktree_setup: None,
                name: "test".into(),
                root: root.display().to_string(),
                components: vec![],
                links: vec![],
                groups: vec![],
                schema_version: 4,
                instances: None,
            };
            Self { dir, root, project }
        }
        fn create(&self, kind: Kind) -> Run {
            create(
                &self.project,
                "p",
                Draft {
                    auto: None,
                    id: new_id(),
                    kind,
                    goal: "goal".into(),
                    components: vec![],
                    task: None,
                    presets: vec![terminal("claude"), terminal("codex")],
                    coordinator: (kind == Kind::Implementation).then(|| terminal("claude")),
                },
            )
            .unwrap()
        }
        fn launch(&self, r: &Run, job: &str) -> Run {
            launch(&self.root, "p", &r.id, job, &self.project, |l| {
                // Real service derives the same metadata identity and retains a briefing copy.
                let id =
                    crate::model::task_session_id("p", l.scope, &l.terminal.id, l.task.as_deref());
                if let Some(file) = context::owned_briefing(&l.spec) {
                    context::remove_owned_briefing_file(&file);
                }
                Ok(id)
            })
            .unwrap()
        }
        fn coordinator(&self, r: &Run) -> (Run, LaunchContext) {
            let r = self.launch(r, &r.coordinator.as_ref().unwrap().id);
            let launch = auth(&r, r.coordinator.as_ref().unwrap(), Role::Coordinator);
            (r, launch)
        }
        fn assignments(&self, r: &Run, launch: &LaunchContext, dependencies: Vec<String>) -> Run {
            command(
                &self.root,
                launch,
                Command::CreateAssignments {
                    assignments: vec![assignment("a", vec![]), assignment("b", dependencies)],
                },
            )
            .unwrap();
            command(&self.root, launch, Command::SealAssignments).unwrap();
            read(&self.root, "p", &r.id).unwrap()
        }
        fn complete_worker(&self, r: &Run, job: &str, file: &str, contents: &str) -> Run {
            let r = self.launch(r, job);
            let j = r.jobs.iter().find(|j| j.id == job).unwrap();
            let task = tasks::find(&self.root, j.task.as_deref().unwrap()).unwrap();
            let tree = Path::new(&task.worktree);
            std::fs::write(tree.join(file), contents).unwrap();
            run(git(tree).args(["add", file])).unwrap();
            run(git(tree).args(["commit", "-m", job])).unwrap();
            command(
                &self.root,
                &auth(&r, j, Role::Worker),
                Command::SubmitWorker {
                    summary: format!("Implemented {job}"),
                    commit: head(tree).unwrap(),
                },
            )
            .unwrap()
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }
    fn terminal(id: &str) -> TerminalSpec {
        serde_json::from_value(serde_json::json!({"id":id, "name":id, "kind":"agent", "command":"echo fake", "adapter":null})).unwrap()
    }
    fn auth(r: &Run, j: &Job, role: Role) -> LaunchContext {
        LaunchContext {
            generation: None,
            project_id: r.project_id.clone(),
            task: j.task.clone().or_else(|| r.task.clone()),
            agent_session: j.session_id.clone().unwrap(),
            role,
        }
    }
    fn report() -> ScanReport {
        ScanReport {
            references: vec!["shared.txt:1".into()],
            findings: "Finding".into(),
            uncertainties: "Unknown".into(),
            suggested_work: "Suggested change".into(),
        }
    }
    fn assignment(id: &str, dependencies: Vec<String>) -> AssignmentDraft {
        AssignmentDraft {
            paths: vec![],
            result_kind: ResultKind::Code,
            id: id.into(),
            instructions: format!("Implement {id}"),
            components: vec![],
            dependencies,
            preset: if id == "a" { "claude" } else { "codex" }.into(),
        }
    }

    #[test]
    fn continuing_a_provider_conversation_preserves_its_launch_and_artifacts() {
        let f = Fixture::new();
        let r = f.create(Kind::Scan);
        let r = f.launch(&r, &r.jobs[0].id);
        let job = r.jobs[0].clone();
        modify(&f.root, |store| {
            let r = get(store, &r.id)?;
            r.state = State::Paused;
            r.jobs[0].state = JobState::Failed;
            r.jobs[0].error = Some("Missing submission".into());
            Ok(())
        })
        .unwrap();
        assert!(
            control(
                &f.root,
                "p",
                &r.id,
                Control::ContinueJob {
                    job: job.id.clone(),
                    request_id: "another-launch".into(),
                }
            )
            .is_err()
        );
        let continued = control(
            &f.root,
            "p",
            &r.id,
            Control::ContinueJob {
                job: job.id.clone(),
                request_id: job.request_id.clone(),
            },
        )
        .unwrap();
        assert_eq!(continued.state, State::Running);
        assert_eq!(continued.jobs[0].state, JobState::Running);
        assert_eq!(continued.jobs[0].session_id, job.session_id);
        assert_eq!(continued.jobs[0].request_id, job.request_id);
        assert!(continued.jobs[0].error.is_none());
    }

    #[test]
    fn autonomous_provider_briefings_survive_persistence_without_changing_command_scope() {
        let f = Fixture::new();
        let r = f.create(Kind::Scan);
        modify(&f.root, |store| {
            get(store, &r.id)?.auto = Some(context::AutoBrief {
                imported_from: None,
                autonomous: true,
                goal: "goal".into(),
                fix_floor: None,
                effort_note: "Save required reports".into(),
                commit: false,
            });
            Ok(())
        })
        .unwrap();
        let saved = read(&f.root, "p", &r.id).unwrap();
        assert!(saved.auto.as_ref().unwrap().autonomous);
        launch(&f.root, "p", &r.id, &r.jobs[0].id, &f.project, |l| {
            let file = context::owned_briefing(&l.spec).unwrap();
            let text = std::fs::read_to_string(&file).unwrap();
            assert!(text.contains("Autonomous execution: make reasonable task decisions"));
            assert!(text.contains("Preserve command permissions"));
            assert!(text.contains("without changing code or Git state"));
            assert_eq!(l.scope, SCAN_SCOPE);
            context::remove_owned_briefing_file(&file);
            Ok("scan-session".into())
        })
        .unwrap();
    }

    #[test]
    fn setup_wait_keeps_worker_checkout_pending_until_dispatch_is_ready() {
        let f = Fixture::new();
        let r = f.create(Kind::Implementation);
        let (r, coordinator) = f.coordinator(&r);
        let r = f.assignments(&r, &coordinator, vec![]);
        let mut waiting = r;
        let mut briefings = Vec::new();
        for _ in 0..3 {
            waiting = launch(&f.root, "p", &waiting.id, "a", &f.project, |l| {
                let file = context::owned_briefing(&l.spec).unwrap();
                assert!(file.exists());
                briefings.push(file);
                Err(crate::worktree_setup::Pending.into())
            })
            .unwrap();
            assert!(briefings.iter().all(|file| !file.exists()));
        }
        let worker = waiting.jobs.iter().find(|j| j.id == "a").unwrap();
        assert_eq!(worker.state, JobState::Pending);
        assert!(worker.session_id.is_none());
        assert!(worker.error.is_none());
        let task = worker.task.clone().unwrap();
        let launched = f.launch(&waiting, "a");
        let worker = launched.jobs.iter().find(|j| j.id == "a").unwrap();
        assert_eq!(worker.state, JobState::Running);
        assert_eq!(worker.task.as_deref(), Some(task.as_str()));
        assert_eq!(tasks::list(&f.root).unwrap().len(), 1);
    }

    #[test]
    fn reports_require_an_owning_scanner_and_explicit_submission() {
        let f = Fixture::new();
        let r = f.create(Kind::Scan);
        let r = f.launch(&r, &r.jobs[0].id);
        let scanner = auth(&r, &r.jobs[0], Role::Scanner);
        let mut wrong = scanner.clone();
        wrong.role = Role::Worker;
        assert!(command(&f.root, &wrong, Command::SubmitScan { report: report() }).is_err());
        wrong.role = Role::Scanner;
        wrong.project_id = "other".into();
        assert!(command(&f.root, &wrong, Command::SubmitScan { report: report() }).is_err());
        let r = command(&f.root, &scanner, Command::SubmitScan { report: report() }).unwrap();
        assert_eq!(r.state, State::Running);
        let r = f.launch(&r, &r.jobs[1].id);
        let scanner = auth(&r, &r.jobs[1], Role::Scanner);
        let r = command(&f.root, &scanner, Command::SubmitScan { report: report() }).unwrap();
        assert_eq!(r.state, State::Complete);
        let section = planner_section(&f.root, "p", &r.id, "goal", &[]).unwrap();
        assert!(section.body.contains("claude") && section.body.contains("codex"));
        assert!(planner_section(&f.root, "p", &r.id, "different goal", &[]).is_err());
        let (section, notice) = recovered_planner_section(&f.root, "p", &r.id, "goal", &[]);
        assert!(section.is_some() && notice.is_none());
        let (section, notice) =
            recovered_planner_section(&f.root, "p", &r.id, "goal", &["other".into()]);
        assert!(section.is_none() && notice.unwrap().contains("stale"));
        assert!(planner_section(&f.root, "p", &r.id, "goal", &["other".into()]).is_err());
    }
    #[test]
    fn a_scan_records_that_a_planner_started_with_its_findings() {
        let f = Fixture::new();
        let scan = f.create(Kind::Scan);
        assert!(!scan.planned);
        assert!(mark_planned(&f.root, "other", &scan.id).is_err());
        assert!(!read(&f.root, "p", &scan.id).unwrap().planned);
        mark_planned(&f.root, "p", &scan.id).unwrap();
        assert!(read(&f.root, "p", &scan.id).unwrap().planned);
    }
    #[test]
    fn reports_are_invalidated_by_edits_untracked_contents_and_new_revisions() {
        let f = Fixture::new();
        std::fs::write(f.root.join("untracked.txt"), "first").unwrap();
        let r = f.create(Kind::Scan);
        let r = f.launch(&r, &r.jobs[0].id);
        let scanner = auth(&r, &r.jobs[0], Role::Scanner);
        command(&f.root, &scanner, Command::SubmitScan { report: report() }).unwrap();
        control(&f.root, "p", &r.id, Control::ContinueScan).unwrap();
        std::fs::write(f.root.join("untracked.txt"), "second").unwrap();
        assert!(planner_section(&f.root, "p", &r.id, "goal", &[]).is_err());
        std::fs::write(f.root.join("untracked.txt"), "first").unwrap();
        assert!(planner_section(&f.root, "p", &r.id, "goal", &[]).is_ok());
        std::fs::write(f.root.join("shared.txt"), "edited").unwrap();
        assert!(planner_section(&f.root, "p", &r.id, "goal", &[]).is_err());
        run(git(&f.root).args(["add", "."])).unwrap();
        run(git(&f.root).args(["commit", "-m", "edit"])).unwrap();
        assert!(planner_section(&f.root, "p", &r.id, "goal", &[]).is_err());
    }
    #[test]
    #[cfg(unix)]
    fn scans_fingerprint_untracked_symlink_targets_without_following_them() {
        use std::os::unix::fs::symlink;

        let f = Fixture::new();
        let directory = f.dir.join("external");
        std::fs::create_dir(&directory).unwrap();
        std::fs::write(directory.join("file"), "first").unwrap();
        symlink(&directory, f.root.join("directory-link")).unwrap();
        let dangling = f.root.join("dangling-link");
        symlink("missing", &dangling).unwrap();
        symlink("shared.txt", f.root.join("file-link")).unwrap();
        let r = f.create(Kind::Scan);
        assert_eq!(source_revision(&r).unwrap(), r.source_revision);

        // Changes outside the checkout are not part of the scan's source.
        std::fs::write(directory.join("file"), "second").unwrap();
        assert_eq!(source_revision(&r).unwrap(), r.source_revision);
        std::fs::remove_file(&dangling).unwrap();
        symlink("another-missing-target", &dangling).unwrap();
        assert_ne!(source_revision(&r).unwrap(), r.source_revision);

        std::fs::remove_file(&dangling).unwrap();
        symlink("missing", &dangling).unwrap();
        assert_eq!(source_revision(&r).unwrap(), r.source_revision);
        std::fs::remove_file(&dangling).unwrap();
        std::fs::write(&dangling, "missing").unwrap();
        assert_ne!(source_revision(&r).unwrap(), r.source_revision);
    }
    #[test]
    fn partial_scan_failure_preserves_success_and_requires_an_explicit_choice() {
        let f = Fixture::new();
        let r = f.create(Kind::Scan);
        let r = f.launch(&r, &r.jobs[0].id);
        command(
            &f.root,
            &auth(&r, &r.jobs[0], Role::Scanner),
            Command::SubmitScan { report: report() },
        )
        .unwrap();
        let r = f.launch(&r, &r.jobs[1].id);
        let runs = reconcile(&f.root, "p", &[], true).unwrap();
        assert_eq!(runs[0].state, State::Paused);
        assert!(runs[0].jobs[0].report.is_some());
        assert!(control(&f.root, "p", &r.id, Control::Resume).is_err());
        let r = control(&f.root, "p", &r.id, Control::ContinueScan).unwrap();
        assert_eq!(r.state, State::Complete);
        assert!(r.accepted_partial);
    }
    #[test]
    fn stopping_a_restored_run_clears_the_restart_notice() {
        let f = Fixture::new();
        let r = f.create(Kind::Scan);
        let runs = reconcile(&f.root, "p", &[], true).unwrap();
        assert_eq!(runs[0].error.as_deref(), Some("Paused after restart"));
        let r = control(&f.root, "p", &r.id, Control::Stop).unwrap();
        assert_eq!(r.state, State::Stopped);
        assert_eq!(r.error, None);
    }
    #[test]
    fn dependency_validation_is_atomic_and_rejects_cycles_missing_ids_and_wrong_presets() {
        let f = Fixture::new();
        let r = f.create(Kind::Implementation);
        let (r, launch) = f.coordinator(&r);
        for drafts in [
            vec![assignment("a", vec!["missing".into()])],
            vec![
                assignment("a", vec!["b".into()]),
                assignment("b", vec!["a".into()]),
            ],
        ] {
            assert!(
                command(
                    &f.root,
                    &launch,
                    Command::CreateAssignments {
                        assignments: drafts
                    }
                )
                .is_err()
            );
            assert!(read(&f.root, "p", &r.id).unwrap().jobs.is_empty());
        }
        let mut bad = assignment("a", vec![]);
        bad.preset = "unselected".into();
        assert!(
            command(
                &f.root,
                &launch,
                Command::CreateAssignments {
                    assignments: vec![bad]
                }
            )
            .is_err()
        );
        let mut bad = assignment("a", vec![]);
        bad.components = vec!["outside".into()];
        assert!(
            command(
                &f.root,
                &launch,
                Command::CreateAssignments {
                    assignments: vec![bad]
                }
            )
            .is_err()
        );
    }
    #[test]
    fn empty_assignment_scope_inherits_run_scope_in_worker_task_and_briefing() {
        let mut f = Fixture::new();
        f.project.components = ["selected", "unrelated"]
            .into_iter()
            .map(|id| {
                serde_json::from_value(serde_json::json!({"id": id, "name": id, "path": "."}))
                    .unwrap()
            })
            .collect();
        let r = create(
            &f.project,
            "p",
            Draft {
                auto: None,
                id: new_id(),
                kind: Kind::Implementation,
                goal: "goal".into(),
                components: vec!["selected".into()],
                task: None,
                presets: vec![terminal("claude")],
                coordinator: Some(terminal("codex")),
            },
        )
        .unwrap();
        let (r, coordinator) = f.coordinator(&r);
        for _ in 0..2 {
            let updated = command(
                &f.root,
                &coordinator,
                Command::CreateAssignments {
                    assignments: vec![assignment("a", vec![])],
                },
            )
            .unwrap();
            assert_eq!(updated.jobs.len(), 1);
            assert_eq!(updated.jobs[0].components, ["selected"]);
        }
        let r = launch(&f.root, "p", &r.id, "a", &f.project, |l| {
            let file = context::owned_briefing(&l.spec).unwrap();
            let briefing = std::fs::read_to_string(&file).unwrap();
            assert!(briefing.contains("selected"));
            assert!(!briefing.contains("unrelated"));
            context::remove_owned_briefing_file(&file);
            Ok(crate::model::task_session_id(
                "p",
                l.scope,
                &l.terminal.id,
                l.task.as_deref(),
            ))
        })
        .unwrap();
        let task = tasks::find(&f.root, r.jobs[0].task.as_deref().unwrap()).unwrap();
        assert_eq!(task.components, ["selected"]);
    }
    #[test]
    fn implementation_requires_a_clean_target_before_creation_and_worker_launch() {
        let f = Fixture::new();
        std::fs::write(f.root.join("dirty"), "dirty").unwrap();
        let draft = Draft {
            auto: None,
            id: new_id(),
            kind: Kind::Implementation,
            goal: "goal".into(),
            components: vec![],
            task: None,
            presets: vec![terminal("claude")],
            coordinator: Some(terminal("codex")),
        };
        assert!(create(&f.project, "p", draft).is_err());
        std::fs::remove_file(f.root.join("dirty")).unwrap();
        let r = f.create(Kind::Implementation);
        let (r, launch_context) = f.coordinator(&r);
        let r = f.assignments(&r, &launch_context, vec![]);
        std::fs::write(f.root.join("dirty"), "dirty").unwrap();
        assert!(
            launch(&f.root, "p", &r.id, "a", &f.project, |_| panic!(
                "must not spawn"
            ))
            .is_err()
        );
    }
    #[test]
    fn independent_workers_are_isolated_and_dependent_workers_seed_after_integration() {
        let f = Fixture::new();
        let r = f.create(Kind::Implementation);
        let (r, coordinator) = f.coordinator(&r);
        let r = f.assignments(&r, &coordinator, vec!["a".into()]);
        assert!(
            launch(&f.root, "p", &r.id, "b", &f.project, |_| panic!(
                "blocked dependency"
            ))
            .is_err()
        );
        let _r = f.complete_worker(&r, "a", "a.txt", "a");
        assert!(!f.root.join("a.txt").exists());
        let r = command(
            &f.root,
            &coordinator,
            Command::Integrate {
                assignment: "a".into(),
            },
        )
        .unwrap();
        let base = r.integrated_head.clone();
        let r = f.launch(&r, "b");
        let b = &r.jobs[1];
        assert_eq!(b.base.as_deref(), Some(base.as_str()));
        let task = tasks::find(&f.root, b.task.as_deref().unwrap()).unwrap();
        assert!(Path::new(&task.worktree).join("a.txt").exists());
        assert_ne!(task.worktree, r.target);
        let worker = auth(&r, b, Role::Worker);
        assert!(
            command(
                &f.root,
                &worker,
                Command::Integrate {
                    assignment: "a".into()
                }
            )
            .is_err()
        );
        assert!(
            command(
                &f.root,
                &worker,
                Command::SubmitWorker {
                    summary: "done".into(),
                    commit: base
                }
            )
            .is_err()
        );
        let j = &r.jobs[0];
        assert!(
            Path::new(
                &tasks::find(&f.root, j.task.as_deref().unwrap())
                    .unwrap()
                    .worktree
            )
            .exists()
        );
    }
    #[test]
    fn workers_integrate_serially_and_repeated_integration_is_idempotent() {
        let f = Fixture::new();
        let r = f.create(Kind::Implementation);
        let (r, coordinator) = f.coordinator(&r);
        let r = f.assignments(&r, &coordinator, vec![]);
        let r = f.complete_worker(&r, "a", "a.txt", "a");
        let r = f.complete_worker(&r, "b", "b.txt", "b");
        assert_ne!(r.jobs[0].task, r.jobs[1].task);
        assert_eq!(r.jobs[0].base, r.jobs[1].base);
        let r = command(
            &f.root,
            &coordinator,
            Command::Integrate {
                assignment: "a".into(),
            },
        )
        .unwrap();
        assert_ne!(r.state, State::Complete);
        let r = command(
            &f.root,
            &coordinator,
            Command::Integrate {
                assignment: "b".into(),
            },
        )
        .unwrap();
        assert_eq!(r.state, State::Complete);
        let integrated = head(&f.root).unwrap();
        command(
            &f.root,
            &coordinator,
            Command::Integrate {
                assignment: "b".into(),
            },
        )
        .unwrap();
        assert_eq!(head(&f.root).unwrap(), integrated);
        assert!(f.root.join("a.txt").exists() && f.root.join("b.txt").exists());
    }
    #[test]
    fn integration_conflicts_preserve_work_and_can_adopt_a_manual_resolution_after_restart() {
        let f = Fixture::new();
        let r = f.create(Kind::Implementation);
        let (r, coordinator) = f.coordinator(&r);
        let r = f.assignments(&r, &coordinator, vec![]);
        let r = f.complete_worker(&r, "a", "shared.txt", "a\n");
        let _r = f.complete_worker(&r, "b", "shared.txt", "b\n");
        command(
            &f.root,
            &coordinator,
            Command::Integrate {
                assignment: "a".into(),
            },
        )
        .unwrap();
        assert!(
            command(
                &f.root,
                &coordinator,
                Command::Integrate {
                    assignment: "b".into()
                }
            )
            .is_err()
        );
        let journal = tasks::store_dir(&f.root)
            .unwrap()
            .join(journal_name(&r.id, "b"));
        assert!(journal.exists());
        let r = read(&f.root, "p", &r.id).unwrap();
        assert_eq!(r.state, State::Paused);
        assert_eq!(r.jobs[1].state, JobState::Integrating);
        std::fs::write(f.root.join("shared.txt"), "resolved\n").unwrap();
        run(git(&f.root).args(["add", "shared.txt"])).unwrap();
        run(git(&f.root).args(["commit", "-m", "Resolve conflict"])).unwrap();
        let r = command(
            &f.root,
            &coordinator,
            Command::Integrate {
                assignment: "b".into(),
            },
        )
        .unwrap();
        assert!(!journal.exists());
        assert_eq!(r.state, State::Complete);
        assert_eq!(
            std::fs::read_to_string(f.root.join("shared.txt")).unwrap(),
            "resolved\n"
        );
    }
    #[test]
    fn a_retried_sub_builders_new_model_reaches_waiting_and_later_assignments() {
        let f = Fixture::new();
        let r = f.create(Kind::Implementation);
        let (r, coordinator) = f.coordinator(&r);
        let on = |id: &str, preset: &str, dependencies: Vec<String>| AssignmentDraft {
            preset: preset.into(),
            ..assignment(id, dependencies)
        };
        let add = |assignments| {
            command(
                &f.root,
                &coordinator,
                Command::CreateAssignments { assignments },
            )
            .unwrap()
        };
        add(vec![
            on("a", "codex", vec![]),
            on("b", "codex", vec!["a".into()]),
            on("c", "claude", vec!["a".into()]),
        ]);
        let retry = |job: &str, model: &str| {
            modify(&f.root, |store| {
                let r = get(store, &r.id)?;
                r.jobs
                    .iter_mut()
                    .chain(r.coordinator.iter_mut())
                    .find(|j| j.id == job)
                    .unwrap()
                    .state = JobState::Failed;
                Ok(())
            })
            .unwrap();
            let preset = if job == "a" { "codex" } else { "claude" };
            control(
                &f.root,
                "p",
                &r.id,
                Control::Retry {
                    job: job.into(),
                    terminal: Some(TerminalSpec {
                        model: Some(model.into()),
                        command: preset.into(),
                        ..terminal(preset)
                    }),
                },
            )
            .unwrap()
        };
        retry("a", "next");
        let r = add(vec![on("d", "codex", vec![])]);
        let models = |r: &Run| {
            r.jobs
                .iter()
                .map(|j| j.terminal.model.clone())
                .collect::<Vec<_>>()
        };
        let next = Some("next".to_owned());
        let expected = [next.clone(), next.clone(), None, next];
        assert_eq!(models(&r), expected);
        // The Builder's model is its own role's, even on a preset its sub-builders share.
        let r = retry(&r.coordinator.as_ref().unwrap().id, "builder");
        assert_eq!(models(&r), expected);
        assert!(
            r.workers
                .iter()
                .all(|w| w.model.as_deref() != Some("builder"))
        );
    }
    #[test]
    fn only_a_job_with_its_own_checkout_is_told_the_changes_there_are_its_work() {
        let f = Fixture::new();
        let r = f.create(Kind::Implementation);
        let (r, launch_context) = f.coordinator(&r);
        let r = f.assignments(&r, &launch_context, vec![]);
        let briefing = |shared: bool, kind: ResultKind| {
            modify(&f.root, |store| {
                let job = &mut get(store, &r.id)?.jobs[0];
                job.state = JobState::Pending;
                job.shared_worktree = shared;
                job.result_kind = kind;
                job.terminal.continuation = Some(Box::new(crate::model::Continuation {
                    agent: "Codex".into(),
                    stage: "Build".into(),
                    since_ms: None,
                }));
                Ok(())
            })
            .unwrap();
            let mut body = String::new();
            launch(&f.root, "p", &r.id, "a", &f.project, |l| {
                let file = context::owned_briefing(&l.spec).unwrap();
                body = std::fs::read_to_string(&file).unwrap();
                context::remove_owned_briefing_file(&file);
                Ok("session".into())
            })
            .unwrap();
            body
        };
        let shared = briefing(true, ResultKind::Code);
        assert!(!shared.contains("Continuing earlier work"));
        assert!(shared.contains("Codex had this assignment"));
        assert!(shared.contains("belongs to another agent"));
        let report = briefing(true, ResultKind::Report);
        assert!(!report.contains("Continuing earlier work"));
        assert!(!report.contains("had this assignment"));
        let own = briefing(false, ResultKind::Code);
        assert!(own.contains("Continuing earlier work"));
        assert!(!own.contains("belongs to another agent"));
    }
    #[test]
    fn a_backups_matched_model_stays_with_the_job_it_took_over() {
        let f = Fixture::new();
        let r = f.create(Kind::Scan);
        let r = f.launch(&r, &r.jobs[0].id);
        let job = r.jobs[0].id.clone();
        let backup = r.jobs[1].terminal.clone();
        modify(&f.root, |store| {
            get(store, &r.id)?.jobs[0].state = JobState::Failed;
            Ok(())
        })
        .unwrap();
        let r = control(
            &f.root,
            "p",
            &r.id,
            Control::Retry {
                job,
                terminal: Some(TerminalSpec {
                    model: Some("matched".into()),
                    backup_model: Some("matched".into()),
                    command: "codex".into(),
                    ..backup
                }),
            },
        )
        .unwrap();
        assert_eq!(r.jobs[0].terminal.model.as_deref(), Some("matched"));
        assert_eq!(r.jobs[1].terminal.model, None);
    }
    #[test]
    fn creation_and_submission_do_not_accept_a_foreign_session() {
        let f = Fixture::new();
        let r = f.create(Kind::Scan);
        let r = f.launch(&r, &r.jobs[0].id);
        let mut foreign = auth(&r, &r.jobs[0], Role::Scanner);
        foreign.agent_session = "other-session".into();
        assert!(command(&f.root, &foreign, Command::SubmitScan { report: report() }).is_err());
        assert_eq!(terminal("claude").kind, TerminalKind::Agent);
    }
    #[test]
    fn an_older_session_sample_cannot_fail_a_later_launch() {
        let f = Fixture::new();
        let r = f.create(Kind::Scan);
        let r = f.launch(&r, &r.jobs[0].id);
        let sampled = reconcile_at(&f.root, "p", &[], false, 0).unwrap();
        assert_eq!(sampled[0].state, State::Running);
        assert_eq!(sampled[0].jobs[0].state, JobState::Running);
        // Recent launches are also protected while the session service publishes their records.
        let sampled = reconcile_at(&f.root, "p", &[], false, r.jobs[0].launched_ms + 100).unwrap();
        assert_eq!(sampled[0].jobs[0].state, JobState::Running);
    }
    #[test]
    fn a_job_waits_for_background_work_before_failing_without_a_submission() {
        let f = Fixture::new();
        let r = f.create(Kind::Scan);
        let r = f.launch(&r, &r.jobs[0].id);
        let j = r.jobs[0].clone();
        let record = |background_work: bool| -> Record {
            serde_json::from_value(serde_json::json!({
                "id": j.session_id, "requestIds": [j.request_id], "interrupted": false,
                "metadata": {"projectId":"p", "projectName":"p", "projectRoot":f.root, "componentId":"@task", "terminalId":"claude", "name":"fake", "kind":"agent"},
                "spec": {"id": j.session_id, "command":"sh", "cwd":f.root, "env":{}, "ready_when":"", "service":false}, "history": [], "launchCommand": "",
                "snapshot": {"generation":1, "running":true, "exitCode":null, "data":"", "end":0, "truncated":false, "startedMs":0, "exitedMs":null, "status": {
                    "active":false, "ready":false, "stopped":false, "lastOutputMs":null, "agent": {
                        "state":"review", "sinceMs":1, "authoritative":true,
                        "backgroundWork": background_work,
                    }, "url":null, "healthy":null, "seenMs":null,
                }},
            }))
            .unwrap()
        };
        let state = |records: &[Record]| {
            let runs = reconcile_at(&f.root, "p", records, false, u64::MAX).unwrap();
            (runs[0].jobs[0].state, runs[0].jobs[0].error.clone())
        };
        assert_eq!(state(&[record(true)]), (JobState::Running, None));
        assert_eq!(state(&[record(false)]).0, JobState::Failed);
        // It still completes when the woken agent submits.
        control(
            &f.root,
            "p",
            &r.id,
            Control::Retry {
                job: j.id.clone(),
                terminal: None,
            },
        )
        .unwrap();
        let r = f.launch(&read(&f.root, "p", &r.id).unwrap(), &j.id);
        let launch = auth(&r, &r.jobs[0], Role::Scanner);
        let r = command(&f.root, &launch, Command::SubmitScan { report: report() }).unwrap();
        assert_eq!(r.jobs[0].state, JobState::Complete);
    }
    #[test]
    fn an_uncertain_launch_reuses_its_request_and_adopts_the_existing_session() {
        let f = Fixture::new();
        let r = f.create(Kind::Scan);
        let mut record = None;
        let r = launch(&f.root, "p", &r.id, &r.jobs[0].id, &f.project, |l| {
            let id = crate::model::task_session_id("p", l.scope, &l.terminal.id, l.task.as_deref());
            let metadata = serde_json::from_value(serde_json::json!({"projectId":"p", "projectName":"p", "projectRoot":f.root, "componentId":l.scope, "terminalId":l.terminal.id, "task":l.task, "name":"fake", "kind":"agent"})).unwrap();
            if let Some(file) = context::owned_briefing(&l.spec) { context::remove_owned_briefing_file(&file); }
            record = Some(Record { id, metadata, spec:l.spec, snapshot:None, history:vec![], launch_command:String::new(), restart_context:None, briefing_backup:None, role_briefed:false, interrupted:false, request_ids:vec![l.request_id], handed_to:None, conversation_briefing:None });
            Err(anyhow!("lost reply"))
        }).unwrap();
        let request = r.jobs[0].request_id.clone();
        reconcile_at(&f.root, "p", &[], false, u64::MAX).unwrap();
        let retried = control(
            &f.root,
            "p",
            &r.id,
            Control::Retry {
                job: r.jobs[0].id.clone(),
                terminal: None,
            },
        )
        .unwrap();
        assert_eq!(retried.jobs[0].request_id, request);
        assert_eq!(retried.jobs[0].state, JobState::Pending);
        let restored = reconcile(&f.root, "p", &[record.unwrap()], true).unwrap();
        assert_eq!(restored[0].state, State::Paused);
        assert_eq!(restored[0].jobs[0].state, JobState::Running);
        assert_eq!(restored[0].jobs[0].request_id, request);
    }
    #[test]
    fn damaged_store_keeps_both_versions_and_restores_paused() {
        let f = Fixture::new();
        let r = f.create(Kind::Scan);
        let path = file(&f.root).unwrap();
        let first = fs::read(&path).unwrap();
        control(&f.root, "p", &r.id, Control::Pause).unwrap();
        let previous = recovery::previous(&path);
        assert_eq!(fs::read(&previous).unwrap(), first);
        fs::write(&path, b"{").unwrap();
        let issue = damage(&f.root).unwrap().unwrap();
        assert!(issue.reason.contains("line 1"));
        assert!(issue.previous_ms.is_some());
        recover(&f.root, Choice::Restore).unwrap();
        let restored = read(&f.root, "p", &r.id).unwrap();
        assert_eq!(restored.state, State::Paused);
        assert_eq!(restored.error.as_deref(), Some(RECOVERY_NOTICE));
        fs::write(&path, b"broken").unwrap();
        fs::write(&previous, b"invalid").unwrap();
        // A copy that can't be restored is not offered.
        assert_eq!(damage(&f.root).unwrap().unwrap().previous_ms, None);
        assert!(recover(&f.root, Choice::Restore).is_err());
        assert_eq!(fs::read(&path).unwrap(), b"broken");
        recover(&f.root, Choice::SetAside).unwrap();
        assert!(list(&f.root, "p").unwrap().is_empty());
        recovery::keep_previous(&path).unwrap();
        assert_eq!(fs::read(previous).unwrap(), b"invalid");
        let kept: Vec<_> = fs::read_dir(tasks::store_dir(&f.root).unwrap())
            .unwrap()
            .flatten()
            .filter(|e| {
                e.file_name()
                    .to_string_lossy()
                    .starts_with("orchestration.damaged-")
            })
            .map(|e| fs::read(e.path()).unwrap())
            .collect();
        assert_eq!(kept.len(), 2);
        assert!(kept.contains(&b"{".to_vec()) && kept.contains(&b"broken".to_vec()));
    }

    #[test]
    fn invalid_journals_hold_only_their_own_jobs() {
        let f = Fixture::new();
        let r = f.create(Kind::Implementation);
        let (r, coordinator) = f.coordinator(&r);
        let r = f.assignments(&r, &coordinator, vec![]);
        let r = f.complete_worker(&r, "a", "a.txt", "a");
        let mut other = r.clone();
        other.id = new_id();
        other.task = Some("other-task".into());
        modify(&f.root, |store| {
            store.runs.push(other.clone());
            Ok(())
        })
        .unwrap();
        let dir = tasks::store_dir(&f.root).unwrap();
        for id in ["a", "b"] {
            fs::write(dir.join(journal_name(&r.id, id)), b"{").unwrap();
        }
        let runs = list(&f.root, "p").unwrap();
        assert_eq!(
            runs.iter().find(|s| s.id == other.id).unwrap().state,
            State::Running
        );
        let held = read(&f.root, "p", &r.id).unwrap();
        assert_eq!(held.state, State::Paused);
        assert_eq!(held.jobs[0].state, JobState::Integrating);
        assert_eq!(held.jobs[1].state, JobState::Failed);
        for job in &held.jobs {
            let error = job.error.as_ref().unwrap();
            assert!(error.contains("line 1"));
            assert!(
                fs::read_dir(&dir)
                    .unwrap()
                    .flatten()
                    .any(|e| error.contains(&*e.path().display().to_string())
                        && fs::read(e.path()).unwrap() == b"{")
            );
        }
        let done = command(
            &f.root,
            &coordinator,
            Command::Integrate {
                assignment: "a".into(),
            },
        )
        .unwrap();
        assert_eq!(done.jobs[0].state, JobState::Integrated);
        // Job b still holds the run with its own error; a's must not outlive its integration.
        assert_ne!(done.error, held.jobs[0].error);
        let journal = dir.join(journal_name(&r.id, "a"));
        assert!(!journal.exists());
        fs::write(&journal, serde_json::to_vec(&done.jobs[0]).unwrap()).unwrap();
        control(&f.root, "p", &other.id, Control::Pause).unwrap();
        assert!(!journal.exists());
        // Left by an exit between the save and the sweep: the next start removes it.
        fs::write(&journal, serde_json::to_vec(&done.jobs[0]).unwrap()).unwrap();
        reconcile(&f.root, "p", &[], true).unwrap();
        assert!(!journal.exists());
    }

    #[test]
    fn integrating_a_held_job_clears_its_error_from_the_run() {
        let f = Fixture::new();
        let r = f.create(Kind::Implementation);
        let (r, coordinator) = f.coordinator(&r);
        let r = f.assignments(&r, &coordinator, vec![]);
        let r = f.complete_worker(&r, "a", "a.txt", "a");
        let dir = tasks::store_dir(&f.root).unwrap();
        fs::write(dir.join(journal_name(&r.id, "a")), b"{").unwrap();
        let held = read(&f.root, "p", &r.id).unwrap();
        assert!(held.error.is_some());
        assert_eq!(held.error, held.jobs[0].error);
        let done = command(
            &f.root,
            &coordinator,
            Command::Integrate {
                assignment: "a".into(),
            },
        )
        .unwrap();
        assert_eq!(done.error, None);
    }

    #[test]
    fn a_journal_that_cannot_be_moved_is_saved_only_once() {
        let f = Fixture::new();
        let r = f.create(Kind::Implementation);
        let (r, coordinator) = f.coordinator(&r);
        let r = f.assignments(&r, &coordinator, vec![]);
        let path = file(&f.root).unwrap();
        let previous = recovery::previous(&path);
        let dir = tasks::store_dir(&f.root).unwrap();
        let journal = dir.join(journal_name(&r.id, "a"));
        fs::write(&journal, b"{").unwrap();
        let stamp = fs::metadata(&journal).unwrap().modified().unwrap();
        let first = read(&f.root, "p", &r.id).unwrap();
        assert!(!journal.exists());
        let kept = fs::read(&previous).unwrap();
        // Put it back as a failed move would have left it.
        for entry in fs::read_dir(&dir).unwrap().flatten() {
            if entry.file_name().to_string_lossy().contains(".damaged-") {
                fs::remove_file(entry.path()).unwrap();
            }
        }
        fs::write(&journal, b"{").unwrap();
        fs::File::options()
            .write(true)
            .open(&journal)
            .unwrap()
            .set_modified(stamp)
            .unwrap();
        let again = read(&f.root, "p", &r.id).unwrap();
        assert_eq!(again.jobs[0].error, first.jobs[0].error);
        assert_eq!(fs::read(&previous).unwrap(), kept);
    }

    #[test]
    fn a_merge_completed_before_the_reply_is_adopted_without_a_second_merge() {
        let f = Fixture::new();
        let r = f.create(Kind::Implementation);
        let (r, coordinator) = f.coordinator(&r);
        let r = f.assignments(&r, &coordinator, vec![]);
        assert!(ensure_integrated(&f.root, "p", &f.root).is_err());
        // Paused, the refusal names the way out instead of waiting forever.
        let paused = control(&f.root, "p", &r.id, Control::Pause).unwrap();
        assert_eq!(paused.state, State::Paused);
        let refused = ensure_integrated(&f.root, "p", &f.root).unwrap_err();
        assert!(
            refused
                .to_string()
                .contains("Resume it to finish integrating, or stop it")
        );
        let r = control(&f.root, "p", &r.id, Control::Resume).unwrap();
        let r = f.complete_worker(&r, "a", "a.txt", "a");
        let mut intent = r.jobs[0].clone();
        intent.state = JobState::Integrating;
        intent.integration_base = Some(r.integrated_head);
        let journal = tasks::store_dir(&f.root)
            .unwrap()
            .join(format!("integration-{}-a.json", r.id));
        crate::workspace::atomic_write(&journal, &serde_json::to_vec(&intent).unwrap()).unwrap();
        run(git(&f.root).args([
            "merge",
            "--no-ff",
            "--no-edit",
            intent.commit.as_deref().unwrap(),
        ]))
        .unwrap();
        let merged = head(&f.root).unwrap();
        let path = file(&f.root).unwrap();
        recovery::keep_previous(&path).unwrap();
        crate::workspace::atomic_write(&path, b"broken").unwrap();
        recover(&f.root, Choice::Restore).unwrap();
        assert_eq!(
            read_store(&path).unwrap().runs[0].jobs[0].state,
            JobState::Integrating
        );
        let restored = read(&f.root, "p", &r.id).unwrap();
        assert_eq!(restored.jobs[0].state, JobState::Integrating);
        let r = command(
            &f.root,
            &coordinator,
            Command::Integrate {
                assignment: "a".into(),
            },
        )
        .unwrap();
        assert_eq!(r.jobs[0].state, JobState::Integrated);
        assert_eq!(head(&f.root).unwrap(), merged);
    }

    #[test]
    fn concurrent_writers_do_not_lose_orchestration_updates() {
        let mut fixture = None;
        crate::workspace::run_concurrent_writers(
            "orchestration::tests::concurrent_writers_do_not_lose_orchestration_updates",
            4,
            || {
                let f = Fixture::new();
                let root = f.root.clone();
                fixture = Some(f);
                root
            },
            |root, writer| {
                for i in 0..25 {
                    let id = format!("w{writer}-r{i}");
                    modify(root, |store| {
                        store.runs.push(Run {
                            chat_team: None,
                            auto: None,
                            id: id.clone(),
                            project_id: "p".into(),
                            task: None,
                            kind: Kind::Scan,
                            state: State::Stopped,
                            goal: "goal".into(),
                            components: vec![],
                            target: root.display().to_string(),
                            branch: "main".into(),
                            source_revision: "rev".into(),
                            source_roots: vec![],
                            integrated_head: "head".into(),
                            jobs: vec![],
                            coordinator: None,
                            workers: vec![],
                            sealed: false,
                            accepted_partial: false,
                            planned: false,
                            created_ms: Some(1),
                            error: None,
                        });
                        Ok(())
                    })
                    .unwrap();
                }
            },
            |root| {
                let runs = list(root, "p").unwrap();
                assert_eq!(runs.len(), 100);
                for writer in 0..4 {
                    for i in 0..25 {
                        let id = format!("w{writer}-r{i}");
                        assert!(runs.iter().any(|r| r.id == id), "missing run {id}");
                    }
                }
            },
        );
    }

    #[test]
    fn launch_dispatch_does_not_hold_the_store_lock() {
        let f = Fixture::new();
        let r = f.create(Kind::Scan);
        let job_id = r.jobs[0].id.clone();
        let mut second_project_wrote = false;
        let launched = launch(&f.root, "p", &r.id, &job_id, &f.project, |l| {
            // Reads, reconciles and another project's writes all proceed during dispatch.
            let listed = list(&f.root, "p").unwrap();
            assert_eq!(listed[0].jobs[0].state, JobState::Launching);
            let reconciled = reconcile_at(&f.root, "p", &[], false, u64::MAX).unwrap();
            assert_eq!(reconciled[0].jobs[0].state, JobState::Launching);
            assert_eq!(reconciled[0].state, State::Running);
            // A second project can write to the shared store while project "p" dispatches.
            modify(&f.root, |store| {
                store.runs.push(Run {
                    chat_team: None,
                    auto: None,
                    id: "other-project-run".into(),
                    project_id: "p2".into(),
                    task: None,
                    kind: Kind::Scan,
                    state: State::Stopped,
                    goal: "other".into(),
                    components: vec![],
                    target: f.root.display().to_string(),
                    branch: "main".into(),
                    source_revision: "rev".into(),
                    source_roots: vec![],
                    integrated_head: "head".into(),
                    jobs: vec![],
                    coordinator: None,
                    workers: vec![],
                    sealed: false,
                    accepted_partial: false,
                    planned: false,
                    created_ms: Some(1),
                    error: None,
                });
                Ok(())
            })
            .unwrap();
            second_project_wrote = true;
            if let Some(file) = context::owned_briefing(&l.spec) {
                context::remove_owned_briefing_file(&file);
            }
            Ok(crate::model::task_session_id(
                "p",
                l.scope,
                &l.terminal.id,
                l.task.as_deref(),
            ))
        })
        .unwrap();
        assert!(second_project_wrote);
        assert_eq!(launched.jobs[0].state, JobState::Running);
        assert_eq!(list(&f.root, "p2").unwrap().len(), 1);
    }

    #[test]
    fn a_report_submitted_during_dispatch_stays_complete() {
        let f = Fixture::new();
        let r = f.create(Kind::Scan);
        let job_id = r.jobs[0].id.clone();
        let settled = launch(&f.root, "p", &r.id, &job_id, &f.project, |l| {
            let sid =
                crate::model::task_session_id("p", l.scope, &l.terminal.id, l.task.as_deref());
            let launch_ctx = LaunchContext {
                generation: None,
                project_id: "p".into(),
                task: None,
                agent_session: sid.clone(),
                role: Role::Scanner,
            };
            command(
                &f.root,
                &launch_ctx,
                Command::SubmitScan { report: report() },
            )
            .unwrap();
            if let Some(file) = context::owned_briefing(&l.spec) {
                context::remove_owned_briefing_file(&file);
            }
            Ok(sid)
        })
        .unwrap();
        assert_eq!(settled.jobs[0].state, JobState::Complete);
        assert!(settled.jobs[0].report.is_some());
        assert!(settled.jobs[0].session_id.is_some());
    }

    #[cfg(unix)]
    #[test]
    fn post_merge_hook_does_not_block_reads_or_pause_the_run() {
        use std::os::unix::fs::PermissionsExt;
        let f = Fixture::new();
        let r = f.create(Kind::Implementation);
        let (r, coordinator) = f.coordinator(&r);
        let r = f.assignments(&r, &coordinator, vec![]);
        let r = f.complete_worker(&r, "a", "a.txt", "a");
        let _r = f.complete_worker(&r, "b", "b.txt", "b");

        let started = f.dir.join("hook-started");
        let release = f.dir.join("hook-release");
        let hook_dir = f.root.join(".git/hooks");
        fs::create_dir_all(&hook_dir).unwrap();
        let hook = hook_dir.join("post-merge");
        fs::write(
            &hook,
            format!(
                "#!/bin/sh\ntouch '{}'\ni=0\nwhile [ ! -f '{}' ] && [ $i -lt 500 ]; do sleep 0.02; i=$((i+1)); done\n",
                started.display(),
                release.display(),
            ),
        )
        .unwrap();
        fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).unwrap();

        let root_bg = f.root.clone();
        let coord_bg = coordinator.clone();
        let handle = std::thread::spawn(move || {
            command(
                &root_bg,
                &coord_bg,
                Command::Integrate {
                    assignment: "a".into(),
                },
            )
        });
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        while !started.exists() && std::time::Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        assert!(started.exists(), "post-merge hook did not start");

        let coord = r.coordinator.as_ref().unwrap();
        let coord_record: Record = serde_json::from_value(serde_json::json!({
            "id": coord.session_id,
            "requestIds": [coord.request_id],
            "interrupted": false,
            "metadata": {
                "projectId": "p", "projectName": "p", "projectRoot": f.root,
                "componentId": COORDINATOR_SCOPE, "terminalId": "claude",
                "name": "claude", "kind": "agent"
            },
            "spec": {
                "id": coord.session_id, "command": "sh", "cwd": f.root,
                "env": {}, "ready_when": "", "service": false
            },
            "history": [],
            "launchCommand": "",
            "snapshot": {
                "generation": 1, "running": true, "exitCode": null, "data": "", "end": 0,
                "truncated": false, "startedMs": 0, "exitedMs": null,
                "status": crate::status::SessionStatus::default()
            }
        }))
        .unwrap();

        // While git merge's post-merge hook is running, list and reconcile succeed and do not pause the run.
        let listed = list(&f.root, "p").unwrap();
        assert_eq!(listed[0].state, State::Running);
        assert_eq!(listed[0].jobs[0].state, JobState::Integrating);
        let reconciled = reconcile_at(&f.root, "p", &[coord_record], false, u64::MAX).unwrap();
        assert_eq!(reconciled[0].state, State::Running);
        assert_eq!(reconciled[0].jobs[0].state, JobState::Integrating);

        fs::write(&release, b"go").unwrap();
        let integrated = handle.join().unwrap().unwrap();
        assert_eq!(integrated.state, State::Running);
        assert_eq!(integrated.jobs[0].state, JobState::Integrated);
    }

    #[test]
    fn stop_during_dispatch_waits_for_the_launch_to_settle() {
        use std::sync::{
            Arc,
            atomic::{AtomicBool, Ordering},
        };
        let f = Fixture::new();
        let r = f.create(Kind::Scan);
        let job_id = r.jobs[0].id.clone();

        let entered = Arc::new(AtomicBool::new(false));
        let release = Arc::new(AtomicBool::new(false));
        let stop_done = Arc::new(AtomicBool::new(false));

        let entered_bg = Arc::clone(&entered);
        let release_bg = Arc::clone(&release);
        let root_bg = f.root.clone();
        let project_bg = f.project.clone();
        let run_id_bg = r.id.clone();
        let job_id_bg = job_id.clone();
        let launch_thread = std::thread::spawn(move || {
            launch(&root_bg, "p", &run_id_bg, &job_id_bg, &project_bg, |l| {
                entered_bg.store(true, Ordering::SeqCst);
                while !release_bg.load(Ordering::SeqCst) {
                    std::thread::sleep(std::time::Duration::from_millis(5));
                }
                if let Some(file) = context::owned_briefing(&l.spec) {
                    context::remove_owned_briefing_file(&file);
                }
                Ok("settled-session".into())
            })
        });

        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        while !entered.load(Ordering::SeqCst) && std::time::Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        assert!(entered.load(Ordering::SeqCst));

        let root_stop = f.root.clone();
        let run_id_stop = r.id.clone();
        let stop_done_bg = Arc::clone(&stop_done);
        let stop_thread = std::thread::spawn(move || {
            let result = control(&root_stop, "p", &run_id_stop, Control::Stop);
            stop_done_bg.store(true, Ordering::SeqCst);
            result
        });

        std::thread::sleep(std::time::Duration::from_millis(50));
        assert!(
            !stop_done.load(Ordering::SeqCst),
            "Stop returned before the in-flight launch settled"
        );

        release.store(true, Ordering::SeqCst);
        launch_thread.join().unwrap().unwrap();
        let stopped = stop_thread.join().unwrap().unwrap();
        assert_eq!(stopped.state, State::Stopped);
        assert_eq!(
            stopped.jobs[0].session_id.as_deref(),
            Some("settled-session")
        );
    }

    #[test]
    fn an_interrupted_merge_pauses_its_run_while_other_work_is_busy() {
        let f = Fixture::new();
        let r = f.create(Kind::Implementation);
        let (r, coordinator) = f.coordinator(&r);
        let r = f.assignments(&r, &coordinator, vec![]);
        let r = f.complete_worker(&r, "a", "a.txt", "a");
        let mut intent = r.jobs[0].clone();
        intent.state = JobState::Integrating;
        intent.integration_base = Some(r.integrated_head.clone());
        modify(&f.root, |store| {
            get(store, &r.id)?.jobs[0] = intent.clone();
            Ok(())
        })
        .unwrap();
        let journal = tasks::store_dir(&f.root)
            .unwrap()
            .join(journal_name(&r.id, "a"));
        crate::workspace::atomic_write(&journal, &serde_json::to_vec(&intent).unwrap()).unwrap();

        let _work = work_lock(&f.root, "p").unwrap();
        {
            let _merge = merge_lock(&f.root, "p").unwrap();
            assert_eq!(list(&f.root, "p").unwrap()[0].state, State::Running);
        }
        assert_eq!(list(&f.root, "p").unwrap()[0].state, State::Paused);
        // A write saves the pause, so another merge in the project can't hide it.
        modify(&f.root, |_| Ok(())).unwrap();
        let _merge = merge_lock(&f.root, "p").unwrap();
        assert_eq!(list(&f.root, "p").unwrap()[0].state, State::Paused);
    }

    #[test]
    fn a_driver_without_file_locks_takes_over_once_per_process() {
        let path = PathBuf::from(format!("/unlocked-{}", new_id()));
        assert!(unlocked_driver(path.clone(), "a").taken_over());
        assert!(!unlocked_driver(path.clone(), "a").taken_over());
        assert!(unlocked_driver(path, "b").taken_over());
    }

    #[test]
    fn driven_elsewhere_matches_the_frontend() {
        // Mirrors DRIVEN_ELSEWHERE in lib/orchestration.ts, which the watcher matches on.
        assert_eq!(
            DRIVEN_ELSEWHERE,
            "Another Patchbay is coordinating this project. Continue there, or close the project there first."
        );
    }

    #[test]
    fn driver_lock_is_exclusive_and_detects_takeover() {
        let f = Fixture::new();
        let first = drive_as(&f.root, "p", "proc-a").unwrap().unwrap();
        assert!(first.taken_over());
        assert!(drive_as(&f.root, "p", "proc-b").unwrap().is_none());
        assert!(drive_as(&f.root, "p", "proc-a").unwrap().is_none());
        drop(first);

        let same = drive_as(&f.root, "p", "proc-a").unwrap().unwrap();
        assert!(!same.taken_over());
        drop(same);

        let takeover = drive_as(&f.root, "p", "proc-b").unwrap().unwrap();
        assert!(takeover.taken_over());
        drop(takeover);

        let back = drive_as(&f.root, "p", "proc-a").unwrap().unwrap();
        assert!(back.taken_over());
    }
}
