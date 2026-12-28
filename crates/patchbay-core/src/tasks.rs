//! Tasks: named pieces of work, each on its own branch and worktree of the
//! project's repo, sharing the project's map. Terminals started for a task run
//! in its worktree (see [`project_in`]), so several tasks can run the same
//! component's terminals side by side.
//!
//! Tasks belong to the user, not the project: they are stored in the repo's
//! common git directory (`<git-common-dir>/patchbay/tasks.json`), which every
//! worktree shares and nothing commits.

use crate::context::ContextSection;
use crate::detect::slug;
use crate::git::{self, git, nearest_repo, run};
use crate::model::{Project, launch_dir};
use anyhow::{Context, Result, anyhow, bail};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};
use std::fmt::Write as _;
use std::path::{Path, PathBuf};
#[cfg(test)]
use std::process::Command;
#[cfg(test)]
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

const STORE_VERSION: u32 = 1;
/// This checkout's app instance: 0 for the main checkout, else the task's [`Task::instance`].
pub const INSTANCE_ENV: &str = "PATCHBAY_INSTANCE";
/// `main`, or the task id.
pub const INSTANCE_ID_ENV: &str = "PATCHBAY_INSTANCE_ID";
/// The main checkout's root.
pub const PROJECT_ROOT_ENV: &str = "PATCHBAY_PROJECT_ROOT";
/// The root of the checkout the terminal runs in.
pub const WORKTREE_ROOT_ENV: &str = "PATCHBAY_WORKTREE_ROOT";

/// Serializes read-modify-write cycles of the store within this process.

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Task {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub setup: Option<crate::worktree_setup::Setup>,
    /// ASCII letters and digits only, so it can end a session id.
    pub id: String,
    pub title: String,
    /// Canonical worktree folder, as [`git::worktrees`] lists it.
    pub worktree: String,
    /// The branch checked out there when last listed; absent when detached.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    /// What the branch was created from, when Patchbay created it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base: Option<String>,
    /// Components the task is about, as the user picked them.
    #[serde(default)]
    pub components: Vec<String>,
    #[serde(default)]
    pub notes: String,
    #[serde(default)]
    pub created_ms: u64,
    /// The worktree no longer exists. Recomputed on every listing.
    #[serde(default)]
    pub missing: bool,
    /// The project is open in this worktree. Recomputed on every listing.
    #[serde(default)]
    pub current: bool,
    /// This worktree's app instance (`PATCHBAY_INSTANCE`): the lowest number from 1 no other
    /// task holds, so parallel copies can derive their own ports and names. The main
    /// checkout is 0; a task saved before instances existed gets one the next time the
    /// store is written ([`modify`]).
    #[serde(default)]
    pub instance: u32,
}

/// Number every task without an instance, lowest free first.
fn assign_instances(tasks: &mut [Task]) {
    let mut used: HashSet<u32> = tasks.iter().map(|t| t.instance).collect();
    for task in tasks.iter_mut().filter(|t| t.instance == 0) {
        let free = (1..).find(|n| !used.contains(n)).unwrap_or(u32::MAX);
        used.insert(free);
        task.instance = free;
    }
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct Store {
    #[serde(default)]
    version: u32,
    #[serde(default)]
    tasks: Vec<Task>,
}

/// A task to create on a new (or existing, unchecked-out) branch.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskDraft {
    pub title: String,
    pub branch: String,
    /// Commit-ish to branch from; the open worktree's `HEAD` when absent.
    #[serde(default)]
    pub base: Option<String>,
    #[serde(default)]
    pub components: Vec<String>,
}

/// Fields of a task the user can edit.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskPatch {
    pub title: Option<String>,
    pub notes: Option<String>,
    pub components: Option<Vec<String>>,
}

fn repo_of(root: &Path) -> Result<PathBuf> {
    nearest_repo(root).ok_or_else(|| anyhow!("Tasks need the project to be in a git repo"))
}

/// Patchbay's per-user folder in the repo's common git directory, shared by
/// every worktree and never committed.
///
/// # Errors
/// Fails when `root` isn't in a git repo or git fails.
pub fn store_dir(root: &Path) -> Result<PathBuf> {
    let repo = repo_of(root)?;
    Ok(git::common_dir(&repo)?.join("patchbay"))
}

fn store_file(root: &Path) -> Result<PathBuf> {
    Ok(store_dir(root)?.join("tasks.json"))
}

fn store_lock(root: &Path) -> Result<crate::workspace::StoreGuard> {
    crate::workspace::store_lock(&store_dir(root)?.join("tasks.lock"))
}

fn load(file: &Path) -> Result<Store> {
    match std::fs::read_to_string(file) {
        Ok(text) => {
            serde_json::from_str(&text).with_context(|| format!("parsing {}", file.display()))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Store::default()),
        Err(e) => Err(e.into()),
    }
}

fn save(file: &Path, store: &mut Store) -> Result<()> {
    store.version = STORE_VERSION;
    let dir = file
        .parent()
        .ok_or_else(|| anyhow!("bad task store path"))?;
    std::fs::create_dir_all(dir)?;
    let mut text = serde_json::to_string_pretty(store)?;
    text.push('\n');
    let tmp = dir.join(format!(".tasks.{}.tmp", std::process::id()));
    std::fs::write(&tmp, text)?;
    if let Err(e) = std::fs::rename(&tmp, file) {
        let _ = std::fs::remove_file(&tmp);
        return Err(e.into());
    }
    Ok(())
}

/// Update the derived fields (`branch`, `missing`, `current`) from git. A
/// failed listing is an error rather than an empty one, which would mark every
/// task missing and drop the user out of the active task.
fn reconcile(root: &Path, tasks: &mut [Task]) -> Result<()> {
    if tasks.is_empty() {
        return Ok(());
    }
    let trees = git::try_worktrees(root)?;
    for task in tasks {
        if let Some(w) = trees.iter().find(|w| w.path == task.worktree) {
            task.missing = false;
            task.current = w.current;
            task.branch.clone_from(&w.branch);
        } else {
            task.missing = true;
            task.current = false;
        }
    }
    Ok(())
}

/// Load, change and save the store under the lock.
pub(crate) fn modify<T>(
    root: &Path,
    change: impl FnOnce(&mut Vec<Task>) -> Result<T>,
) -> Result<T> {
    let file = store_file(root)?;
    let _guard = store_lock(root)?;
    let mut store = load(&file)?;
    let out = change(&mut store.tasks)?;
    assign_instances(&mut store.tasks);
    save(&file, &mut store)?;
    Ok(out)
}

/// `PATCHBAY_INSTANCE` and friends for a terminal of the checkout at `root`: 0 and `main`
/// without a task, else the task's instance (assigned now for a legacy task) and id, with
/// the main checkout and this worktree. Best effort: variables that can't be worked out
/// are left out, so a launch never fails for them.
#[must_use]
pub fn instance_env(root: &Path, task: Option<&str>) -> BTreeMap<String, String> {
    let mut env = BTreeMap::new();
    let Some(id) = task else {
        let root = launch_dir(root).display().to_string();
        env.insert(INSTANCE_ENV.into(), "0".into());
        env.insert(INSTANCE_ID_ENV.into(), "main".into());
        env.insert(PROJECT_ROOT_ENV.into(), root.clone());
        env.insert(WORKTREE_ROOT_ENV.into(), root);
        return env;
    };
    env.insert(INSTANCE_ID_ENV.into(), id.into());
    let Ok(task) = stored(root, id) else {
        return env;
    };
    let main = git::worktrees(root)
        .into_iter()
        .find(|w| w.main)
        .map(|w| w.path);
    // A task attached to the main checkout shares the main instance.
    let instance = if main.as_deref() == Some(task.worktree.as_str()) {
        Some(0)
    } else if task.instance == 0 {
        modify(root, |tasks| {
            Ok(tasks.iter().find(|t| t.id == id).map(|t| t.instance))
        })
        .ok()
        .flatten()
    } else {
        Some(task.instance)
    };
    if let Some(instance) = instance {
        env.insert(INSTANCE_ENV.into(), instance.to_string());
    }
    if let Some(main) = main {
        env.insert(PROJECT_ROOT_ENV.into(), launch_root(&main));
    }
    env.insert(WORKTREE_ROOT_ENV.into(), launch_root(&task.worktree));
    env
}

/// A root as [`PROJECT_ROOT_ENV`] and [`WORKTREE_ROOT_ENV`] give it to commands.
pub(crate) fn launch_root(root: &str) -> String {
    launch_dir(Path::new(root)).display().to_string()
}

/// The tasks of the repo containing `root` (canonical), oldest first.
///
/// # Errors
/// Fails if `root` isn't in a repo, the store can't be read, or git can't list
/// the worktrees.
pub fn list(root: &Path) -> Result<Vec<Task>> {
    let file = store_file(root)?;
    let mut tasks = {
        let _guard = crate::workspace::path_lock(&file.with_file_name("tasks.lock"));
        load(&file)?.tasks
    };
    reconcile(root, &mut tasks)?;
    Ok(tasks)
}

/// Remove deleted map components from every task scope in one store transaction.
/// # Errors
/// Fails if the task store cannot be read or written. Projects without git have no task store.
pub fn prune_components(root: &Path, removed: &[String]) -> Result<()> {
    if removed.is_empty() || nearest_repo(root).is_none() {
        return Ok(());
    }
    let file = store_file(root)?;
    let _guard = store_lock(root)?;
    let mut store = load(&file)?;
    let mut changed = false;
    for task in &mut store.tasks {
        let count = task.components.len();
        task.components.retain(|id| !removed.contains(id));
        changed |= count != task.components.len();
    }
    if changed {
        save(&file, &mut store)?;
    }
    Ok(())
}

/// A task as stored, without asking git about its worktree. For callers that
/// validate the worktree themselves ([`git::in_worktree`] does).
///
/// # Errors
/// Fails if the store can't be read or there is no such task.
pub fn stored(root: &Path, id: &str) -> Result<Task> {
    let file = store_file(root)?;
    let _guard = crate::workspace::path_lock(&file.with_file_name("tasks.lock"));
    load(&file)?
        .tasks
        .into_iter()
        .find(|t| t.id == id)
        .ok_or_else(|| anyhow!("There is no task {id}"))
}

/// The stored task holding the canonical `worktree`, without asking git; for
/// callers that checked the worktree themselves.
///
/// # Errors
/// Fails if the store can't be read.
pub fn stored_at(root: &Path, worktree: &Path) -> Result<Option<Task>> {
    let file = store_file(root)?;
    let _guard = crate::workspace::path_lock(&file.with_file_name("tasks.lock"));
    Ok(load(&file)?
        .tasks
        .into_iter()
        .find(|t| Path::new(&t.worktree) == worktree))
}

/// One task whose worktree exists.
///
/// # Errors
/// Fails if there is no such task or its worktree is gone.
pub fn find(root: &Path, id: &str) -> Result<Task> {
    let task = list(root)?
        .into_iter()
        .find(|t| t.id == id)
        .ok_or_else(|| anyhow!("There is no task {id}"))?;
    if task.missing {
        bail!("The worktree of “{}” no longer exists", task.title);
    }
    Ok(task)
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
}

fn new_id() -> String {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let mut n = now_ms()
        .wrapping_mul(1000)
        .wrapping_add(NEXT.fetch_add(1, Ordering::Relaxed) % 1000);
    let mut digits = Vec::new();
    while n > 0 {
        let d = u32::try_from(n % 36).unwrap_or(0);
        digits.push(char::from_digit(d, 36).unwrap_or('0'));
        n /= 36;
    }
    format!("t{}", digits.iter().rev().collect::<String>())
}

/// Reject anything git could read as an option.
fn not_an_option(value: &str, what: &str) -> Result<()> {
    if value.is_empty() || value.starts_with('-') {
        bail!("That isn't a valid {what}");
    }
    Ok(())
}

pub(crate) fn check_branch(repo: &Path, branch: &str) -> Result<()> {
    not_an_option(branch, "branch name")?;
    run(git(repo).args(["check-ref-format", "--branch", branch]))
        .map_err(|_| anyhow!("“{branch}” isn't a valid branch name"))?;
    Ok(())
}

/// Whether exactly one remote has `branch`, so `git worktree add <path> <branch>`
/// creates a local branch tracking it.
fn on_one_remote(repo: &Path, branch: &str) -> bool {
    run(git(repo).args(["for-each-ref", "--format=%(refname)", "refs/remotes"])).is_ok_and(|out| {
        out.lines()
            .filter(|r| {
                r.ends_with(&format!("/{branch}"))
                    && r.split('/').count() == branch.split('/').count() + 3
            })
            .count()
            == 1
    })
}

pub(crate) fn verifies(repo: &Path, rev: &str) -> bool {
    run(git(repo).args(["rev-parse", "--verify", "-q", rev])).is_ok()
}

/// A folder beside the main worktree named after it and the branch, e.g.
/// `shop-fix-login` for branch `fix/login` of `shop`.
fn free_path(main: &Path, branch: &str) -> Result<PathBuf> {
    let parent = main
        .parent()
        .ok_or_else(|| anyhow!("The repo has no parent folder for worktrees"))?;
    let name = main
        .file_name()
        .map_or_else(|| "repo".into(), |n| n.to_string_lossy().into_owned());
    let base = format!("{name}-{}", slug(branch));
    (1..100)
        .map(|i| {
            if i == 1 {
                parent.join(&base)
            } else {
                parent.join(format!("{base}-{i}"))
            }
        })
        .find(|p| !p.exists())
        .ok_or_else(|| anyhow!("No free folder for the worktree beside {}", main.display()))
}

/// Create a worktree beside the repo's main worktree for `draft.branch`
/// (created from `draft.base`, or the open `HEAD`, unless it already exists),
/// and a task for it.
///
/// # Errors
/// Fails for an invalid branch or base, or if git refuses (for example when
/// the branch is checked out elsewhere).
pub fn create(root: &Path, draft: TaskDraft) -> Result<Task> {
    create_inner(root, draft, false)
}

/// Create a normal task worktree, but never recreate a deleted destination branch.
pub(crate) fn create_existing(root: &Path, branch: &str) -> Result<Task> {
    create_inner(
        root,
        TaskDraft {
            title: branch.into(),
            branch: branch.into(),
            base: None,
            components: vec![],
        },
        true,
    )
}

fn create_inner(root: &Path, draft: TaskDraft, require_existing: bool) -> Result<Task> {
    let title = draft.title.trim();
    if title.is_empty() {
        bail!("Give the worktree a name");
    }
    let repo = repo_of(root)?;
    let branch = draft.branch.trim();
    check_branch(&repo, branch)?;
    let base = draft
        .base
        .as_deref()
        .map(str::trim)
        .filter(|b| !b.is_empty());
    if let Some(base) = base {
        not_an_option(base, "base")?;
        if !verifies(&repo, &format!("{base}^{{commit}}")) {
            bail!("“{base}” isn't a branch or commit");
        }
    }
    let main = git::worktrees(root)
        .into_iter()
        .find(|w| w.main)
        .map_or_else(|| repo.clone(), |w| PathBuf::from(w.path));
    let path = free_path(&main, branch)?;
    // Fail before touching git if the store can't be read.
    load(&store_file(root)?)?;
    let setup = crate::model::Project::load(root)?
        .and_then(|p| p.worktree_setup)
        .filter(|s| !s.command.trim().is_empty())
        .map(|s| crate::worktree_setup::Setup::new(s.command));
    let existing = verifies(&repo, &format!("refs/heads/{branch}"));
    if require_existing && !existing {
        bail!("Destination branch {branch} no longer exists; refresh and choose a local branch");
    }
    if existing && base.is_some() {
        bail!("Branch {branch} already exists; leave the base empty to use it");
    }
    // For a branch on one remote, git checks out a local branch tracking it.
    let checks_out = existing || (base.is_none() && on_one_remote(&repo, branch));
    let mut cmd = if require_existing {
        git::worktree_command(&repo, &["add", "--no-guess"], &path)
    } else if checks_out {
        git::worktree_command(&repo, &["add"], &path)
    } else {
        git::worktree_command(&repo, &["add", "-b", branch], &path)
    };
    if checks_out {
        cmd.arg(branch);
    } else {
        cmd.args(base);
    }
    run(&mut cmd)?;
    let worktree = path.canonicalize()?.to_string_lossy().into_owned();
    let task = Task {
        setup,
        id: new_id(),
        title: title.to_string(),
        worktree,
        branch: Some(branch.to_string()),
        base: base.map(str::to_string),
        components: draft.components,
        notes: String::new(),
        created_ms: now_ms(),
        missing: false,
        current: false,
        instance: 0,
    };
    let saved = modify(root, |tasks| {
        tasks.push(task.clone());
        Ok(())
    });
    if let Err(e) = saved {
        // Don't leave a worktree (and branch) behind that no task knows about.
        let _ = run(&mut git::worktree_command(
            &repo,
            &["remove", "--force"],
            &path,
        ));
        if !existing {
            let _ = run(git(&repo).args(["branch", "-D", branch]));
        }
        return Err(e);
    }
    find(root, &task.id)
}

/// Make a task of an existing worktree of the repo (one [`git::worktrees`]
/// lists, including the open one).
///
/// # Errors
/// Fails if `worktree` isn't one of the repo's worktrees. An assigned checkout
/// returns its existing task, without changing its title or scope.
pub fn attach(
    root: &Path,
    worktree: &str,
    title: Option<String>,
    components: Vec<String>,
) -> Result<Task> {
    let canonical = Path::new(worktree).canonicalize()?;
    let tree = git::try_worktrees(root)?
        .into_iter()
        .find(|w| Path::new(&w.path) == canonical)
        .ok_or_else(|| anyhow!("{worktree} isn't a worktree of this repo"))?;
    let title = title
        .map(|t| t.trim().to_string())
        .filter(|t| !t.is_empty())
        .or_else(|| tree.branch.clone())
        .unwrap_or_else(|| {
            Path::new(&tree.path)
                .file_name()
                .map_or_else(String::new, |n| n.to_string_lossy().into_owned())
        });
    let task = Task {
        setup: None,
        id: new_id(),
        title,
        worktree: tree.path.clone(),
        branch: tree.branch,
        base: None,
        components,
        notes: String::new(),
        created_ms: now_ms(),
        missing: false,
        current: false,
        instance: 0,
    };
    let id = modify(root, |tasks| {
        if let Some(existing) = tasks.iter().find(|t| t.worktree == tree.path) {
            return Ok(existing.id.clone());
        }
        tasks.push(task.clone());
        Ok(task.id.clone())
    })?;
    find(root, &id)
}

/// Edit a task's title, notes or components.
///
/// # Errors
/// Fails if there is no such task or the store can't be written.
pub fn update(root: &Path, id: &str, patch: TaskPatch) -> Result<Task> {
    let mut task = modify(root, |tasks| {
        let task = tasks
            .iter_mut()
            .find(|t| t.id == id)
            .ok_or_else(|| anyhow!("There is no task {id}"))?;
        if let Some(title) = patch.title.map(|t| t.trim().to_string()) {
            if title.is_empty() {
                bail!("Give the worktree a name");
            }
            task.title = title;
        }
        if let Some(notes) = patch.notes {
            task.notes = notes;
        }
        if let Some(components) = patch.components {
            task.components = components;
        }
        Ok(task.clone())
    })?;
    // The change is saved already; a failed listing only leaves the derived
    // fields as stored, and the next list corrects them.
    let _ = reconcile(root, std::slice::from_mut(&mut task));
    Ok(task)
}

/// Check that [`remove`] with `delete_worktree` would succeed: the project
/// isn't open in the task's worktree and it has no uncommitted or untracked
/// changes. Lets callers ask before stopping the task's terminals.
///
/// # Errors
/// Fails with the reason the worktree can't be removed.
pub fn check_removable(root: &Path, id: &str) -> Result<Task> {
    let task = list(root)?
        .into_iter()
        .find(|t| t.id == id)
        .ok_or_else(|| anyhow!("There is no task {id}"))?;
    if task.missing {
        return Ok(task);
    }
    if task.current {
        bail!("The project is open in this task's worktree");
    }
    let dirty = run(git(Path::new(&task.worktree)).args(["status", "--porcelain"]))?;
    if !dirty.is_empty() {
        bail!(
            "“{}” has uncommitted or untracked changes; commit or discard them first",
            task.title
        );
    }
    Ok(task)
}

/// Forget a task and, with `delete_worktree`, remove its worktree. git refuses
/// to remove a worktree with uncommitted or untracked changes, and the branch
/// is always kept.
///
/// # Errors
/// Fails if there is no such task, the project is open in its worktree, or git
/// refuses to remove it.
pub fn remove(root: &Path, id: &str, delete_worktree: bool) -> Result<()> {
    let task = if delete_worktree {
        check_removable(root, id)?
    } else {
        list(root)?
            .into_iter()
            .find(|t| t.id == id)
            .ok_or_else(|| anyhow!("There is no task {id}"))?
    };
    if delete_worktree && !task.missing {
        run(&mut git::worktree_command(
            &repo_of(root)?,
            &["remove"],
            Path::new(&task.worktree),
        ))?;
    }
    modify(root, |tasks| {
        tasks.retain(|t| t.id != id);
        Ok(())
    })?;
    // The plan was for this task only. The task is gone already, so a plan that
    // can't be deleted (held open on Windows) doesn't fail the removal.
    let _ = crate::plans::remove(root, Some(id));
    // Findings belong to the branch, which outlives a forgotten task; only removing
    // the worktree retires them (prune drops the rest once the branch is deleted).
    // A missing task's branch may since be checked out and reviewed elsewhere.
    if delete_worktree
        && let Some(branch) = &task.branch
        && !crate::git::worktrees(root)
            .iter()
            .any(|w| w.branch.as_deref() == Some(branch.as_str()))
    {
        let _ = crate::reviews::remove(root, branch);
    }
    let _ = crate::proposals::remove(root, Some(id));
    Ok(())
}

/// What removing a task needs from whatever runs its terminals.
pub trait TaskSessions {
    /// Stop every session of `task`, in any project; with `forget`, also drop their records.
    ///
    /// # Errors
    /// Fails if the sessions can't be reached or don't stop.
    fn end_task(&self, task: &str, forget: bool) -> Result<()>;
}

/// The outcome of [`remove_with_sessions`].
#[derive(Debug)]
pub struct Removed {
    /// The task as it was before removal.
    pub task: Task,
    /// Whether the task's session records were dropped; the removal stands either way.
    pub sessions_cleared: bool,
}

/// [`remove`] for a task that may have terminals: check the worktree can go
/// first, stop the task's sessions so none outlives its folder, remove, then
/// forget the sessions, which can't resume once the task is gone.
///
/// # Errors
/// Fails, removing nothing, if the task or its worktree can't be removed or
/// its sessions don't stop.
pub fn remove_with_sessions(
    root: &Path,
    id: &str,
    delete_worktree: bool,
    sessions: &dyn TaskSessions,
) -> Result<Removed> {
    let task = if delete_worktree {
        check_removable(root, id)?
    } else {
        stored(root, id)?
    };
    sessions.end_task(id, false)?;
    remove(root, id, delete_worktree)?;
    Ok(Removed {
        task,
        sessions_cleared: sessions.end_task(id, true).is_ok(),
    })
}

/// `project` (already trusted and restricted) as it is in `task`'s worktree:
/// the root moves into the worktree and components that aren't in it (other
/// repos, or folders the branch doesn't have) are dropped with their links.
/// Returns the names of the dropped components too.
///
/// # Errors
/// Fails if the worktree isn't usable, or a `required` component isn't in it.
pub fn project_in(
    project: &Project,
    task: &Task,
    required: &[String],
) -> Result<(Project, Vec<String>)> {
    let components = project
        .components
        .iter()
        .map(|c| (c.id.clone(), project.component_dir(c)))
        .collect();
    let (root, mapped) =
        git::in_worktree(Path::new(&project.root), components, Some(&task.worktree))?;
    let kept: HashSet<String> = mapped.into_iter().map(|(id, _)| id).collect();
    for id in required {
        if !kept.contains(id) {
            let name = project.component(id).map_or(id.as_str(), |c| &c.name);
            bail!("{name} isn't in the worktree of “{}”", task.title);
        }
    }
    let mut out = project.clone();
    out.root = root.display().to_string();
    let dropped = out
        .components
        .iter()
        .filter(|c| !kept.contains(&c.id))
        .map(|c| c.name.clone())
        .collect();
    out.components.retain(|c| kept.contains(&c.id));
    out.links
        .retain(|l| kept.contains(&l.source) && kept.contains(&l.target));
    for group in &mut out.groups {
        group.component_ids.retain(|id| kept.contains(id));
    }
    Ok((out, dropped))
}

/// The briefing section telling an agent which task it works on.
#[must_use]
pub fn context_section(project: &Project, task: &Task, dropped: &[String]) -> ContextSection {
    let mut body = format!("You are working on the task “{}”", task.title);
    if let Some(branch) = &task.branch {
        let _ = write!(body, " on branch `{branch}`");
    }
    let _ = writeln!(
        body,
        ", in its own git worktree at `{}`. Make changes there only.",
        task.worktree
    );
    let names: Vec<&str> = task
        .components
        .iter()
        .filter_map(|id| project.component(id).map(|c| c.name.as_str()))
        .collect();
    if !names.is_empty() {
        let _ = writeln!(body, "\nThe task is about: {}.", names.join(", "));
    } else {
        let _ = writeln!(
            body,
            "\nNo components are scoped yet: work out which ones the task touches from the map."
        );
    }
    if !task.notes.trim().is_empty() {
        let _ = writeln!(body, "\nNotes:\n\n{}", task.notes.trim());
    }
    if !dropped.is_empty() {
        let _ = writeln!(
            body,
            "\nNot in this worktree (in other repos, or not on this branch): {}.",
            dropped.join(", ")
        );
    }
    ContextSection {
        source: None,
        title: "Task".into(),
        body,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{env, fs, process};

    struct Fixture(PathBuf);

    impl Fixture {
        fn new() -> Self {
            static NEXT: AtomicU64 = AtomicU64::new(0);
            let dir = env::temp_dir().join(format!(
                "patchbay-tasks-{}-{}",
                process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            let _ = fs::remove_dir_all(&dir);
            fs::create_dir_all(&dir).unwrap();
            Self(dir.canonicalize().unwrap())
        }

        fn write(&self, rel: &str, text: &str) {
            let p = self.0.join(rel);
            fs::create_dir_all(p.parent().unwrap()).unwrap();
            fs::write(p, text).unwrap();
        }

        fn git(&self, rel: &str, args: &[&str]) -> bool {
            Command::new("git")
                .arg("-C")
                .arg(launch_dir(&self.0.join(rel)))
                .args(["-c", "user.name=t", "-c", "user.email=t@t"])
                .args(["-c", "commit.gpgsign=false"])
                .args(args)
                .output()
                .is_ok_and(|o| o.status.success())
        }

        /// A repo `shop` with `apps/web` committed; false without git.
        fn repo(&self) -> Option<PathBuf> {
            self.write("shop/apps/web/a.ts", "x");
            self.write("billing/b.ts", "x");
            (self.git("shop", &["init", "-q", "-b", "main"])
                && self.git("shop", &["add", "."])
                && self.git("shop", &["commit", "-qm", "init"]))
            .then(|| self.0.join("shop"))
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn project(root: &Path) -> Project {
        serde_json::from_value(serde_json::json!({
            "name": "shop",
            "root": root.display().to_string(),
            "components": [
                { "id": "web", "name": "Web", "path": "apps/web" },
                { "id": "billing", "name": "Billing", "path": "../billing" }
            ],
            "links": [{ "id": "l", "source": "web", "target": "billing" }]
        }))
        .unwrap()
    }

    #[cfg(unix)]
    #[test]
    fn a_slow_worktree_creation_does_not_block_another_repository() {
        use std::os::unix::fs::PermissionsExt;
        use std::time::{Duration, Instant};
        let (slow, fast) = (Fixture::new(), Fixture::new());
        let (Some(slow_root), Some(fast_root)) = (slow.repo(), fast.repo()) else {
            return;
        };
        let gate = |name: &str| slow.0.join(name);
        let hook = slow_root.join(".git/hooks/post-checkout");
        fs::create_dir_all(hook.parent().unwrap()).unwrap();
        let script = format!(
            "#!/bin/sh\ntouch '{}'\nwhile [ ! -f '{}' ]; do sleep 0.01; done\n",
            gate("entered").display(),
            gate("release").display()
        );
        fs::write(&hook, script).unwrap();
        fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).unwrap();
        let start = |root: PathBuf| {
            let (tx, rx) = std::sync::mpsc::channel();
            std::thread::spawn(move || {
                let draft = TaskDraft {
                    title: "work".into(),
                    branch: "work".into(),
                    base: None,
                    components: vec![],
                };
                tx.send(create(&root, draft).map(|t| t.branch))
            });
            rx
        };
        let held = start(slow_root);
        let deadline = Instant::now() + Duration::from_secs(10);
        while !gate("entered").exists() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(10));
        }
        let entered = gate("entered").exists();
        let other = start(fast_root).recv_timeout(Duration::from_secs(10));
        let early = held.try_recv();
        // Release the hook before any assertion, so a failure can't leave Git hanging.
        fs::write(gate("release"), "").unwrap();
        let finished = held.recv_timeout(Duration::from_secs(10));
        assert!(entered && early.is_err());
        assert_eq!(
            other.expect("creation waited").unwrap().as_deref(),
            Some("work")
        );
        assert_eq!(finished.unwrap().unwrap().as_deref(), Some("work"));
    }

    #[test]
    fn setup_captures_configuration_and_preserves_local_lifecycle() {
        use crate::session::Request;
        use crate::worktree_setup::{self as setup, Status};
        let f = Fixture::new();
        let root = f.repo().unwrap();
        let mut project = project(&root);
        project.worktree_setup = Some(crate::model::WorktreeSetup {
            command: "echo prepare".into(),
        });
        project.save().unwrap();
        // Committed, so its command came in through git and waits for approval.
        assert!(f.git("shop", &["add", "patchbay.json"]));
        assert!(f.git("shop", &["commit", "-qm", "map"]));
        let task = create(
            &root,
            TaskDraft {
                title: "Setup".into(),
                branch: "setup".into(),
                base: None,
                components: vec![],
            },
        )
        .unwrap();
        assert_eq!(task.setup.as_ref().unwrap().command, "echo prepare");
        project.worktree_setup = Some(crate::model::WorktreeSetup {
            command: "changed command".into(),
        });
        project.save().unwrap();
        let attached = attach(&root, root.to_str().unwrap(), None, vec![]).unwrap();
        assert!(attached.setup.is_none());
        project.worktree_setup = Some(crate::model::WorktreeSetup {
            command: "echo prepare".into(),
        });
        project.save().unwrap();
        let calls = std::cell::Cell::new(0);
        let running = std::cell::Cell::new(true);
        let code = std::cell::Cell::new(0);
        let mut call = |request| -> Result<serde_json::Value> {
            match request {
                Request::Start { spec, metadata, .. } => {
                    calls.set(calls.get() + 1);
                    assert_eq!(spec.cwd, PathBuf::from(&task.worktree));
                    assert_eq!(spec.env["PATCHBAY_PROJECT_ROOT"], project.root);
                    assert_eq!(spec.env["PATCHBAY_WORKTREE_ROOT"], task.worktree);
                    assert_eq!(metadata.task.as_deref(), Some(task.id.as_str()));
                    assert_eq!(spec.command, "echo prepare");
                    assert_eq!(
                        spec.id,
                        crate::model::task_session_id(
                            &metadata.project_id,
                            &metadata.component_id,
                            &metadata.terminal_id,
                            metadata.task.as_deref()
                        )
                    );
                    Ok(serde_json::json!(spec.id))
                }
                Request::Snapshot { .. } => Ok(serde_json::json!({
                    "data": "", "end": 0, "generation": 1, "running": running.get(),
                    "exitCode": if running.get() { None } else { Some(code.get()) },
                    "startedMs": 0, "status": crate::status::SessionStatus::default(), "notice": null
                })),
                Request::Stop { .. } => Ok(serde_json::Value::Null),
                _ => panic!("unexpected request"),
            }
        };
        assert!(setup::needs_approval(&root, "echo prepare").unwrap());
        assert!(setup::action(&project, "p", &task.id, "start", &mut call).is_err());
        setup::enable(&root, "different").unwrap();
        assert!(!setup::enabled(&root, "echo prepare").unwrap());
        setup::enable(&root, "echo prepare").unwrap();
        assert!(!setup::needs_approval(&root, "echo prepare").unwrap());
        let first = setup::action(&project, "p", &task.id, "start", &mut call)
            .unwrap()
            .unwrap();
        setup::action(&project, "p", &task.id, "start", &mut call).unwrap();
        assert_eq!(calls.get(), 1);
        assert!(setup::require_ready(&root, &task.id, &mut call).is_err());
        // Reopening reads the same running session, without starting another process.
        assert_eq!(
            setup::read(&root, &task.id, &mut call)
                .unwrap()
                .unwrap()
                .session,
            first.session
        );
        running.set(false);
        code.set(1);
        assert_eq!(
            setup::read(&root, &task.id, &mut call)
                .unwrap()
                .unwrap()
                .status,
            Status::Failed
        );
        assert!(Path::new(&task.worktree).exists());
        running.set(true);
        setup::action(&project, "p", &task.id, "start", &mut call).unwrap();
        assert_eq!(calls.get(), 2);
        setup::action(&project, "p", &task.id, "stop", &mut call).unwrap();
        assert!(setup::require_ready(&root, &task.id, &mut call).is_err());
        setup::action(&project, "p", &task.id, "skip", &mut call).unwrap();
        setup::require_ready(&root, &task.id, &mut call).unwrap();
        setup::action(&project, "p", &task.id, "start", &mut call).unwrap();
        running.set(false);
        code.set(0);
        setup::require_ready(&root, &task.id, &mut call).unwrap();
        assert_eq!(
            setup::read(&root, &task.id, &mut call)
                .unwrap()
                .unwrap()
                .status,
            Status::Ready
        );
        assert_eq!(calls.get(), 3);
    }

    /// A fake session service for worktree setup: every start runs until `running` is
    /// cleared, then exits with `code` after printing `output`.
    struct SetupService {
        starts: std::cell::RefCell<Vec<String>>,
        running: std::cell::Cell<bool>,
        code: std::cell::Cell<i32>,
        output: &'static str,
    }
    impl SetupService {
        fn new(output: &'static str) -> Self {
            Self {
                starts: std::cell::RefCell::default(),
                running: std::cell::Cell::new(true),
                code: std::cell::Cell::new(0),
                output,
            }
        }
        fn call(&self, request: crate::session::Request) -> Result<serde_json::Value> {
            use crate::session::Request;
            use base64::Engine;
            match request {
                Request::Start { spec, .. } => {
                    self.starts.borrow_mut().push(spec.command);
                    self.running.set(true);
                    Ok(serde_json::json!(spec.id))
                }
                Request::Snapshot { output_limit, .. } => {
                    let data = if output_limit == Some(0) {
                        ""
                    } else {
                        self.output
                    };
                    Ok(serde_json::json!({
                        "data": base64::engine::general_purpose::STANDARD.encode(data),
                        "end": 0, "generation": 1, "running": self.running.get(),
                        "exitCode": if self.running.get() { None } else { Some(self.code.get()) },
                        "startedMs": 0, "status": crate::status::SessionStatus::default(),
                        "notice": null
                    }))
                }
                Request::Stop { .. } => Ok(serde_json::Value::Null),
                _ => panic!("unexpected request"),
            }
        }
    }

    /// A task in a repo whose (uncommitted) map has `command` as its worktree setup.
    fn setup_task(f: &Fixture, command: &str) -> (PathBuf, Project, Task) {
        let root = f.repo().unwrap();
        let mut project = project(&root);
        project.worktree_setup = Some(crate::model::WorktreeSetup {
            command: command.into(),
        });
        project.save().unwrap();
        let task = create(
            &root,
            TaskDraft {
                title: "Setup".into(),
                branch: "setup".into(),
                base: None,
                components: vec![],
            },
        )
        .unwrap();
        (root, project, task)
    }

    #[test]
    fn an_untracked_setup_command_runs_without_approval() {
        use crate::worktree_setup as setup;
        let f = Fixture::new();
        let (root, project, task) = setup_task(&f, "echo prepare");
        assert!(!setup::needs_approval(&root, "echo prepare").unwrap());
        let service = SetupService::new("");
        setup::action(&project, "p", &task.id, "start", &mut |r| service.call(r)).unwrap();
        assert_eq!(*service.starts.borrow(), ["echo prepare"]);
    }

    #[test]
    fn a_failed_setup_records_its_exit_code_and_last_line() {
        use crate::worktree_setup::{self as setup, Status};
        let f = Fixture::new();
        let (root, project, task) = setup_task(&f, "make bootstrap");
        let service = SetupService::new(
            "Installing\r\n\u{1b}[31mCannot connect to the Docker daemon\u{1b}[0m\r\n\r\n",
        );
        let mut call = |r| service.call(r);
        setup::action(&project, "p", &task.id, "start", &mut call).unwrap();
        service.running.set(false);
        service.code.set(2);
        let failed = setup::read(&root, &task.id, &mut call).unwrap().unwrap();
        assert_eq!(failed.status, Status::Failed);
        assert_eq!(failed.exit_code, Some(2));
        assert_eq!(
            failed.reason.as_deref(),
            Some("Cannot connect to the Docker daemon")
        );
        // A failure never blocks agents: they launch with a warning.
        let warning = setup::require_ready(&root, &task.id, &mut call)
            .unwrap()
            .unwrap();
        assert!(
            warning.contains("failed (exit 2): Cannot connect"),
            "{warning}"
        );
        // Running again clears the last failure.
        let again = setup::action(&project, "p", &task.id, "start", &mut call)
            .unwrap()
            .unwrap();
        assert_eq!((again.exit_code, again.reason), (None, None));
        assert!(setup::require_ready(&root, &task.id, &mut call).is_err());
    }

    #[test]
    fn a_setup_that_has_not_succeeded_runs_the_edited_command() {
        use crate::worktree_setup::{self as setup, Status};
        let f = Fixture::new();
        let (root, mut project, task) = setup_task(&f, "old setup");
        let service = SetupService::new("boom");
        let mut call = |r| service.call(r);
        setup::action(&project, "p", &task.id, "start", &mut call).unwrap();
        service.running.set(false);
        service.code.set(1);
        assert_eq!(
            setup::read(&root, &task.id, &mut call)
                .unwrap()
                .unwrap()
                .status,
            Status::Failed
        );
        project.worktree_setup = Some(crate::model::WorktreeSetup {
            command: "new setup".into(),
        });
        project.save().unwrap();
        // The rail shows the command the next start runs.
        let shown = setup::show(&root, &task.id, &mut call).unwrap().unwrap();
        assert_eq!(shown.command, "new setup");
        assert_eq!(shown.status, Status::Preparing);
        assert_eq!(shown.session, None);
        // Launches still go by what ran: nothing starts the command shown until asked.
        assert_eq!(
            setup::read(&root, &task.id, &mut call)
                .unwrap()
                .unwrap()
                .status,
            Status::Failed
        );
        assert!(
            setup::require_ready(&root, &task.id, &mut call)
                .unwrap()
                .is_some()
        );
        setup::action(&project, "p", &task.id, "start", &mut call).unwrap();
        assert_eq!(*service.starts.borrow(), ["old setup", "new setup"]);
        service.code.set(0);
        service.running.set(false);
        assert_eq!(
            setup::read(&root, &task.id, &mut call)
                .unwrap()
                .unwrap()
                .status,
            Status::Ready
        );
        // A setup that succeeded keeps its command.
        project.worktree_setup = Some(crate::model::WorktreeSetup {
            command: "newer setup".into(),
        });
        project.save().unwrap();
        assert_eq!(
            setup::show(&root, &task.id, &mut call)
                .unwrap()
                .unwrap()
                .command,
            "new setup"
        );
    }

    #[test]
    fn a_task_made_before_setup_was_configured_shows_the_command_to_run() {
        use crate::worktree_setup::{self as setup, Status};
        let f = Fixture::new();
        let root = f.repo().unwrap();
        let mut project = project(&root);
        project.save().unwrap();
        let task = create(
            &root,
            TaskDraft {
                title: "Older".into(),
                branch: "older".into(),
                base: None,
                components: vec![],
            },
        )
        .unwrap();
        project.worktree_setup = Some(crate::model::WorktreeSetup {
            command: "make bootstrap".into(),
        });
        project.save().unwrap();
        let service = SetupService::new("");
        let mut call = |r| service.call(r);
        let shown = setup::show(&root, &task.id, &mut call).unwrap().unwrap();
        assert_eq!(shown.command, "make bootstrap");
        assert_eq!((shown.status, shown.session), (Status::Preparing, None));
        // Shown only: nothing is recorded or started, and launches aren't held.
        assert!(setup::read(&root, &task.id, &mut call).unwrap().is_none());
        assert_eq!(
            setup::require_ready(&root, &task.id, &mut call).unwrap(),
            None
        );
        assert!(service.starts.borrow().is_empty());
        setup::action(&project, "p", &task.id, "start", &mut call).unwrap();
        assert_eq!(*service.starts.borrow(), ["make bootstrap"]);
    }

    #[test]
    fn pruning_removed_components_preserves_task_identity_and_worktree() {
        let f = Fixture::new();
        let Some(root) = f.repo() else {
            return;
        };
        let original = create(
            &root,
            TaskDraft {
                title: "Work".into(),
                branch: "work".into(),
                base: None,
                components: vec!["web".into(), "billing".into()],
            },
        )
        .unwrap();
        prune_components(&root, &["web".into()]).unwrap();
        let tasks = list(&root).unwrap();
        assert_eq!(tasks[0].id, original.id);
        assert_eq!(tasks[0].worktree, original.worktree);
        assert_eq!(tasks[0].components, ["billing"]);
        assert!(Path::new(&tasks[0].worktree).exists());
    }

    #[test]
    fn creates_lists_maps_and_removes_a_task() {
        let f = Fixture::new();
        let Some(root) = f.repo() else {
            return;
        };
        assert!(list(&root).unwrap().is_empty());
        let draft = |branch: &str| TaskDraft {
            title: "Fix login".into(),
            branch: branch.into(),
            base: None,
            components: vec!["web".into()],
        };
        assert!(create(&root, draft("-x")).is_err());
        assert!(create(&root, draft("bad..name")).is_err());
        let task = create(&root, draft("fix/login")).unwrap();
        assert_eq!(task.branch.as_deref(), Some("fix/login"));
        let expected = f.0.join("shop-fix-login");
        assert_eq!(Path::new(&task.worktree), expected);
        assert!(!task.missing && !task.current);
        // The store lives in the common git dir, so the worktree sees it too.
        assert_eq!(list(&expected).unwrap()[0].id, task.id);
        assert!(list(&expected).unwrap()[0].current);
        // Branch already checked out.
        assert!(create(&root, draft("fix/login")).is_err());

        let p = project(&root);
        let (mapped, dropped) = project_in(&p, &task, &["web".into()]).unwrap();
        assert_eq!(Path::new(&mapped.root), expected);
        assert_eq!(dropped, ["Billing"]);
        assert_eq!(mapped.components.len(), 1);
        assert!(mapped.links.is_empty());
        assert_eq!(
            mapped.component_dir(&mapped.components[0]),
            expected.join("apps/web")
        );
        assert!(project_in(&p, &task, &["billing".into()]).is_err());
        let section = context_section(&p, &task, &dropped);
        assert!(section.body.contains("fix/login") && section.body.contains("Web"));
        let unscoped = Task {
            components: Vec::new(),
            ..task.clone()
        };
        assert!(
            context_section(&p, &unscoped, &dropped)
                .body
                .contains("No components are scoped yet")
        );

        let edited = update(
            &root,
            &task.id,
            TaskPatch {
                notes: Some("n".into()),
                ..TaskPatch::default()
            },
        )
        .unwrap();
        assert_eq!(edited.notes, "n");

        // A dirty worktree isn't removed.
        f.write("shop-fix-login/new.txt", "x");
        assert!(remove(&root, &task.id, true).is_err());
        fs::remove_file(expected.join("new.txt")).unwrap();
        remove(&root, &task.id, true).unwrap();
        assert!(!expected.exists());
        assert!(list(&root).unwrap().is_empty());
        // The branch is kept.
        assert!(verifies(&root, "refs/heads/fix/login"));
    }

    #[test]
    fn forgetting_a_task_keeps_findings_until_its_worktree_is_removed() {
        let f = Fixture::new();
        let root = f.repo().expect("test repository");
        let task = create(
            &root,
            TaskDraft {
                title: "Review".into(),
                branch: "feature/review".into(),
                base: Some("main".into()),
                components: vec![],
            },
        )
        .unwrap();
        let terminal = serde_json::from_value(serde_json::json!({
            "id": "review", "name": "Review", "kind": "agent", "command": "claude"
        }))
        .unwrap();
        let prepared = crate::reviews::prepare(
            &project(&root),
            &crate::reviews::ReviewRequest {
                focus: None,
                worktree: task.worktree.clone(),
                branch: "feature/review".into(),
                base: "main".into(),
                lane: None,
                round: None,
                lanes: Vec::new(),
            },
            &terminal,
            &crate::policy::AllowAll,
            None,
        )
        .unwrap();
        let findings = crate::reviews::file(&root, "feature/review").unwrap();
        let sidecar = findings.with_extension("json");
        fs::write(&findings, "saved findings").unwrap();
        let original_sidecar = fs::read(&sidecar).unwrap();

        remove(&root, &task.id, false).unwrap();
        assert!(Path::new(&task.worktree).exists());
        assert!(list(&root).unwrap().is_empty());
        assert_eq!(fs::read(&sidecar).unwrap(), original_sidecar);
        assert_eq!(
            crate::reviews::read(&root, "feature/review").unwrap().text,
            "saved findings"
        );

        let attached = attach(&root, &task.worktree, None, vec![]).unwrap();
        let dirty = Path::new(&task.worktree).join("dirty.txt");
        fs::write(&dirty, "uncommitted").unwrap();
        assert!(remove(&root, &attached.id, true).is_err());
        assert!(findings.exists() && sidecar.exists());
        fs::remove_file(dirty).unwrap();
        remove(&root, &attached.id, true).unwrap();
        assert!(!Path::new(&task.worktree).exists());
        assert!(!findings.exists() && !sidecar.exists());
        assert!(verifies(&root, "refs/heads/feature/review"));
        crate::context::remove_owned_briefing_file(
            &crate::context::owned_briefing(&prepared.job.spec).unwrap(),
        );
    }

    #[test]
    fn a_failed_worktree_listing_errors_instead_of_marking_tasks_missing() {
        let f = Fixture::new();
        let Some(root) = f.repo() else { return };
        let task = create(
            &root,
            TaskDraft {
                title: "Kept".into(),
                branch: "feature/kept".into(),
                base: Some("main".into()),
                components: vec![],
            },
        )
        .unwrap();
        // A `.git` file pointing nowhere: the repo is found, but git fails.
        f.write("broken/.git", "gitdir: /nonexistent/patchbay\n");
        let mut tasks = vec![task];
        assert!(reconcile(&f.0.join("broken"), &mut tasks).is_err());
        assert!(!tasks[0].missing);
    }

    #[test]
    fn removing_a_missing_task_keeps_findings_of_its_branch_checked_out_elsewhere() {
        let f = Fixture::new();
        let root = f.repo().expect("test repository");
        let task = create(
            &root,
            TaskDraft {
                title: "Moved".into(),
                branch: "feature/moved".into(),
                base: Some("main".into()),
                components: vec![],
            },
        )
        .unwrap();
        fs::remove_dir_all(&task.worktree).unwrap();
        run(git(&root).args(["worktree", "prune"])).unwrap();
        run(git(&root).args(["checkout", "-q", "feature/moved"])).unwrap();
        let findings = crate::reviews::file(&root, "feature/moved").unwrap();
        fs::create_dir_all(findings.parent().unwrap()).unwrap();
        fs::write(&findings, "current findings").unwrap();
        assert!(list(&root).unwrap()[0].missing);
        remove(&root, &task.id, true).unwrap();
        assert!(list(&root).unwrap().is_empty());
        assert!(findings.exists());
    }

    #[test]
    fn create_validates_its_draft_before_touching_git() {
        let f = Fixture::new();
        let Some(root) = f.repo() else {
            return;
        };
        let draft = |title: &str, branch: &str, base: Option<&str>| TaskDraft {
            title: title.into(),
            branch: branch.into(),
            base: base.map(Into::into),
            components: vec![],
        };
        assert!(create(&root, draft("  ", "a", None)).is_err());
        assert!(create(&root, draft("A", "a", Some("-x"))).is_err());
        assert!(create(&root, draft("A", "a", Some("no-such-branch"))).is_err());
        assert!(!verifies(&root, "refs/heads/a"));

        // A base names where a new branch starts, never an existing branch.
        let task = create(&root, draft("A", "a", Some(" main "))).unwrap();
        assert_eq!(task.base.as_deref(), Some("main"));
        assert!(f.git("shop", &["branch", "b"]));
        assert!(create(&root, draft("B", "b", Some("main"))).is_err());

        // An unreadable store fails before a worktree or branch exists.
        let store = store_file(&root).unwrap();
        fs::write(&store, "{broken").unwrap();
        assert!(create(&root, draft("C", "c", None)).is_err());
        assert!(!f.0.join("shop-c").exists());
        assert!(!verifies(&root, "refs/heads/c"));
    }

    #[test]
    fn new_worktrees_skip_taken_folders() {
        let f = Fixture::new();
        let Some(root) = f.repo() else {
            return;
        };
        f.write("shop-fix-login/keep.txt", "not a worktree");
        let task = create(
            &root,
            TaskDraft {
                title: "Fix".into(),
                branch: "fix/login".into(),
                base: None,
                components: vec![],
            },
        )
        .unwrap();
        assert_eq!(Path::new(&task.worktree), f.0.join("shop-fix-login-2"));
        assert!(f.0.join("shop-fix-login/keep.txt").exists());
    }

    #[test]
    fn checks_out_a_branch_that_only_a_remote_has() {
        let f = Fixture::new();
        if f.repo().is_none() {
            return;
        }
        assert!(f.git("shop", &["branch", "feature/x"]));
        assert!(f.git(".", &["clone", "-q", "shop", "copy"]));
        let copy = f.0.join("copy");
        assert!(!verifies(&copy, "refs/heads/feature/x"));
        let task = create(
            &copy,
            TaskDraft {
                title: "Remote".into(),
                branch: "feature/x".into(),
                base: None,
                components: vec![],
            },
        )
        .unwrap();
        assert_eq!(task.branch.as_deref(), Some("feature/x"));
        let upstream =
            run(git(Path::new(&task.worktree)).args(["rev-parse", "--abbrev-ref", "@{upstream}"]))
                .unwrap();
        assert_eq!(upstream, "origin/feature/x");
        assert!(check_removable(&copy, &task.id).is_ok());
        f.write("copy-feature-x/dirty.txt", "x");
        assert!(check_removable(&copy, &task.id).is_err());
    }

    #[test]
    fn current_checkout_attaches_once_and_cannot_be_deleted() {
        let f = Fixture::new();
        let Some(root) = f.repo() else { return };
        let task = attach(
            &root,
            root.to_str().unwrap(),
            Some("Fix login".into()),
            vec!["web".into()],
        )
        .unwrap();
        assert!(task.current);
        let same = attach(
            &root,
            &root.join(".").display().to_string(),
            Some("Other".into()),
            vec![],
        )
        .unwrap();
        assert_eq!(same.id, task.id);
        assert_eq!(same.title, "Fix login");
        assert_eq!(list(&root).unwrap().len(), 1);
        assert!(check_removable(&root, &task.id).is_err());
        assert!(remove(&root, &task.id, true).is_err());
        let (mapped, _) = project_in(&project(&root), &task, &["web".into()]).unwrap();
        assert_eq!(Path::new(&mapped.root), root);
        remove(&root, &task.id, false).unwrap();
        assert!(root.exists());
    }

    #[test]
    fn attaches_existing_worktrees_once() {
        let f = Fixture::new();
        let Some(root) = f.repo() else {
            return;
        };
        let wt = f.0.join("elsewhere");
        assert!(f.git(
            "shop",
            &["worktree", "add", "-q", "-b", "side", wt.to_str().unwrap()]
        ));
        let wt = wt.canonicalize().unwrap().to_string_lossy().into_owned();

        assert!(attach(&root, f.0.to_str().unwrap(), None, vec![]).is_err());
        let task = attach(&root, &wt, None, vec![]).unwrap();
        assert_eq!(task.title, "side");
        assert_eq!(attach(&root, &wt, None, vec![]).unwrap().id, task.id);
        fs::remove_dir_all(&wt).unwrap();
        assert!(list(&root).unwrap()[0].missing);
        assert!(find(&root, &task.id).is_err());
        remove(&root, &task.id, true).unwrap();
        assert!(list(&root).unwrap().is_empty());
    }

    #[cfg(windows)]
    #[test]
    fn windows_worktrees_are_created_listed_and_removed_from_a_canonical_root() {
        let f = Fixture::new();
        let root = f.repo().expect("git is needed");
        assert!(root.to_str().unwrap().starts_with(r"\\?\"));
        let draft = |branch: &str, base: Option<&str>| TaskDraft {
            title: branch.into(),
            branch: branch.into(),
            base: base.map(Into::into),
            components: vec![],
        };
        assert!(f.git("shop", &["branch", "existing"]));
        for draft in [
            draft("fix/login", None),
            draft("from-main", Some("main")),
            draft("existing", None),
        ] {
            let task = create(&root, draft).unwrap();
            // Stored paths keep the canonical form that session ids are derived from.
            let folder = Path::new(&task.worktree);
            assert_eq!(folder, folder.canonicalize().unwrap());
            assert!(folder.join("apps/web/a.ts").exists());
            let listed = list(&root).unwrap();
            assert!(listed.iter().any(|t| t.id == task.id && !t.missing));
            // The worktree resolves to the same store as the main checkout.
            assert_eq!(list(folder).unwrap().len(), listed.len());
            project_in(&project(&root), &task, &["web".into()]).unwrap();
            remove(&root, &task.id, true).unwrap();
            assert!(!folder.exists());
            assert!(list(&root).unwrap().is_empty());
        }
        let kept = create_existing(&root, "existing").unwrap();
        remove(&root, &kept.id, true).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn windows_worktrees_made_by_hand_attach_once_in_either_path_form() {
        let f = Fixture::new();
        let root = f.repo().expect("git is needed");
        let plain = launch_dir(&f.0.join("by-hand"));
        let plain = plain.to_str().unwrap();
        assert!(f.git("shop", &["worktree", "add", "-q", "-b", "side", plain]));
        let task = attach(&root, plain, None, vec![]).unwrap();
        assert_eq!(task.branch.as_deref(), Some("side"));
        assert_eq!(
            attach(&root, &task.worktree, None, vec![]).unwrap().id,
            task.id
        );
        assert!(!list(&root).unwrap()[0].missing);
        remove(&root, &task.id, true).unwrap();
        assert!(!Path::new(plain).exists());
    }

    #[derive(Default)]
    struct Sessions {
        calls: Mutex<Vec<(String, bool)>>,
        refuse: Option<bool>,
    }
    impl TaskSessions for Sessions {
        fn end_task(&self, task: &str, forget: bool) -> Result<()> {
            self.calls.lock().unwrap().push((task.into(), forget));
            if self.refuse == Some(forget) {
                bail!("refused");
            }
            Ok(())
        }
    }

    #[test]
    fn removal_stops_sessions_first_and_forgets_them_after() {
        let f = Fixture::new();
        let Some(root) = f.repo() else {
            return;
        };
        let draft = |branch: &str| TaskDraft {
            title: branch.into(),
            branch: branch.into(),
            base: None,
            components: vec![],
        };
        // A dirty worktree is refused before any session is stopped.
        let dirty = create(&root, draft("dirty")).unwrap();
        fs::write(Path::new(&dirty.worktree).join("new.txt"), "x").unwrap();
        let sessions = Sessions::default();
        assert!(remove_with_sessions(&root, &dirty.id, true, &sessions).is_err());
        assert!(sessions.calls.lock().unwrap().is_empty());

        // Sessions that won't stop keep the task and its worktree.
        let task = create(&root, draft("side")).unwrap();
        let refusing = Sessions {
            refuse: Some(false),
            ..Sessions::default()
        };
        assert!(remove_with_sessions(&root, &task.id, true, &refusing).is_err());
        assert!(Path::new(&task.worktree).exists());

        // A failed forget doesn't undo the removal.
        let forgetful = Sessions {
            refuse: Some(true),
            ..Sessions::default()
        };
        let removed = remove_with_sessions(&root, &task.id, true, &forgetful).unwrap();
        assert!(!removed.sessions_cleared);
        assert_eq!(removed.task.id, task.id);
        assert!(!Path::new(&task.worktree).exists());
        assert_eq!(
            *forgetful.calls.lock().unwrap(),
            vec![(task.id.clone(), false), (task.id.clone(), true)]
        );

        // Forgetting the task alone also forgets its sessions, which can't resume without it.
        let removed = remove_with_sessions(&root, &dirty.id, false, &sessions).unwrap();
        assert!(removed.sessions_cleared);
        assert!(Path::new(&dirty.worktree).exists());
        assert_eq!(
            *sessions.calls.lock().unwrap(),
            vec![(dirty.id.clone(), false), (dirty.id.clone(), true)]
        );
    }

    #[test]
    fn instances_are_the_lowest_free_number_and_main_is_zero() {
        let f = Fixture::new();
        let Some(root) = f.repo() else { return };
        let draft = |branch: &str| TaskDraft {
            title: branch.into(),
            branch: branch.into(),
            base: None,
            components: vec![],
        };
        let one = create(&root, draft("one")).unwrap();
        let two = create(&root, draft("two")).unwrap();
        assert_eq!((one.instance, two.instance), (1, 2));
        // A legacy task (no number) gets the lowest free one on the next write.
        modify(&root, |tasks| {
            tasks.retain(|t| t.id != one.id);
            for t in tasks.iter_mut() {
                t.instance = 0;
            }
            Ok(())
        })
        .unwrap();
        assert_eq!(stored(&root, &two.id).unwrap().instance, 1);
        let three = create(&root, draft("three")).unwrap();
        assert_eq!(three.instance, 2);

        let main = instance_env(&root, None);
        assert_eq!(main[INSTANCE_ENV], "0");
        assert_eq!(main[INSTANCE_ID_ENV], "main");
        assert_eq!(main[PROJECT_ROOT_ENV], main[WORKTREE_ROOT_ENV]);
        let task = instance_env(Path::new(&three.worktree), Some(&three.id));
        assert_eq!(task[INSTANCE_ENV], "2");
        assert_eq!(task[INSTANCE_ID_ENV], three.id);
        assert_eq!(task[PROJECT_ROOT_ENV], root.display().to_string());
        assert_eq!(task[WORKTREE_ROOT_ENV], three.worktree);
        // A task of the main checkout runs the main instance.
        let attached = attach(&root, &root.display().to_string(), None, vec![]).unwrap();
        assert_eq!(instance_env(&root, Some(&attached.id))[INSTANCE_ENV], "0");
        // Unknown tasks still name themselves, without failing the launch.
        let unknown = instance_env(&root, Some("gone"));
        assert_eq!(unknown[INSTANCE_ID_ENV], "gone");
        assert!(!unknown.contains_key(INSTANCE_ENV));
    }

    #[test]
    fn concurrent_writers_do_not_lose_task_updates() {
        let mut fixture = None;
        crate::workspace::run_concurrent_writers(
            "tasks::tests::concurrent_writers_do_not_lose_task_updates",
            4,
            || {
                let f = Fixture::new();
                let root = f.repo().unwrap();
                fixture = Some(f);
                root
            },
            |root, writer| {
                for i in 0..25 {
                    let id = format!("w{writer}t{i}");
                    modify(root, |tasks| {
                        tasks.push(Task {
                            setup: None,
                            id: id.clone(),
                            title: format!("Task {writer}-{i}"),
                            worktree: root.display().to_string(),
                            branch: Some("main".into()),
                            base: None,
                            components: vec![],
                            notes: String::new(),
                            created_ms: 1,
                            missing: false,
                            current: false,
                            instance: 0,
                        });
                        Ok(())
                    })
                    .unwrap();
                }
            },
            |root| {
                let tasks = load(&store_file(root).unwrap()).unwrap().tasks;
                assert_eq!(tasks.len(), 100);
                for writer in 0..4 {
                    for i in 0..25 {
                        let id = format!("w{writer}t{i}");
                        assert!(tasks.iter().any(|t| t.id == id), "missing task {id}");
                    }
                }
            },
        );
    }
}
