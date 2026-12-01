//! Worktree setup: the project's command that prepares a new worktree. Creation captures
//! the command; it runs on its own unless it came in through git and the user hasn't
//! approved it ([`needs_approval`]).
use crate::{
    Project,
    pty::{SessionSpec, Snapshot},
    session::{Metadata, Request},
    tasks,
};
use anyhow::{Result, bail};
use serde::{Deserialize, Serialize};
use std::{path::Path, sync::Mutex};

static LOCK: Mutex<()> = Mutex::new(());
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Status {
    Preparing,
    Ready,
    Failed,
    Stopped,
    Skipped,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Setup {
    pub command: String,
    pub status: Status,
    pub session: Option<String>,
    #[serde(default)]
    pub attempt: u64,
    /// How the last run exited, once it ended.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
    /// The last non-empty line the failed run printed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    /// The command must be approved before it runs ([`needs_approval`]). Worked out on
    /// each read, never trusted from the store.
    #[serde(default)]
    pub needs_approval: bool,
}
impl Setup {
    #[must_use]
    pub fn new(command: String) -> Self {
        Self {
            command,
            status: Status::Preparing,
            session: None,
            attempt: 0,
            exit_code: None,
            reason: None,
            needs_approval: false,
        }
    }
}

/// Whether `patchbay.json` is committed in `root`'s repository, so its setup command may
/// have come from someone else.
fn tracked(root: &Path) -> bool {
    crate::git::git(root)
        .args([
            "ls-files",
            "--error-unmatch",
            "--",
            crate::model::PROJECT_FILE,
        ])
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .is_ok_and(|s| s.success())
}

/// Whether `command` waits for the user's approval before it runs: only when it came in
/// through git (`patchbay.json` is tracked) and isn't the command they approved. A
/// gitignored or untracked `patchbay.json` is the user's own, so its command just runs.
/// # Errors
/// Fails when the local store is unavailable.
pub fn needs_approval(root: &Path, command: &str) -> Result<bool> {
    Ok(tracked(root) && !enabled(root, command)?)
}

/// The project's setup command now, if it has one.
fn current_command(root: &Path) -> Option<String> {
    crate::model::Project::load(root)
        .ok()
        .flatten()
        .and_then(|p| p.worktree_setup)
        .map(|s| s.command)
        .filter(|c| !c.trim().is_empty())
}

/// The last non-empty line of terminal output, without escape sequences.
fn last_line(data: &[u8]) -> Option<String> {
    let text = String::from_utf8_lossy(data);
    let mut plain = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        if c != '\u{1b}' {
            plain.push(c);
            continue;
        }
        match chars.next() {
            // CSI: parameters up to a final byte.
            Some('[') => {
                for c in chars.by_ref() {
                    if ('@'..='~').contains(&c) {
                        break;
                    }
                }
            }
            // OSC: up to BEL or ST.
            Some(']') => {
                while let Some(c) = chars.next() {
                    if c == '\u{7}' || (c == '\u{1b}' && chars.next_if_eq(&'\\').is_some()) {
                        break;
                    }
                }
            }
            _ => {}
        }
    }
    plain
        .lines()
        // A carriage return redraws the line: keep what was drawn last.
        .map(|line| {
            line.rsplit('\r')
                .find(|s| !s.trim().is_empty())
                .unwrap_or("")
        })
        .map(str::trim)
        .rfind(|line| !line.is_empty())
        .map(|line| line.chars().take(300).collect())
}
fn write(root: &Path, id: &str, setup: Setup) -> Result<Setup> {
    tasks::modify(root, |tasks| {
        let task = tasks
            .iter_mut()
            .find(|t| t.id == id)
            .ok_or_else(|| anyhow::anyhow!("Unknown task"))?;
        task.setup = Some(setup.clone());
        Ok(setup)
    })
}
/// Enable only this exact command, in the uncommitted common git directory. Returns the
/// command enabled before, so an Undo can put it back.
/// # Errors
/// Fails if the local store cannot be written.
pub fn enable(root: &Path, command: &str) -> Result<Option<String>> {
    // The approval lives beside the tasks store, which `run_now` and `action` already lock.
    let dir = tasks::store_dir(root)?;
    let file = dir.join("setup-enabled.json");
    let previous = std::fs::read(&file)
        .ok()
        .and_then(|b| serde_json::from_slice::<String>(&b).ok());
    std::fs::create_dir_all(&dir)?;
    std::fs::write(file, serde_json::to_vec(command)?)?;
    Ok(previous)
}
/// # Errors
/// Fails when the store is unavailable.
pub fn enabled(root: &Path, command: &str) -> Result<bool> {
    let file = tasks::store_dir(root)?.join("setup-enabled.json");
    Ok(std::fs::read(file)
        .ok()
        .and_then(|b| serde_json::from_slice::<String>(&b).ok())
        .as_deref()
        == Some(command))
}
/// Read and reconcile a saved outcome without ever launching a command.
/// # Errors
/// Fails on store or service errors; disconnection never changes the saved outcome.
pub fn read(
    root: &Path,
    id: &str,
    call: &mut impl FnMut(Request) -> Result<serde_json::Value>,
) -> Result<Option<Setup>> {
    let _guard = LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    reconcile(root, id, call)
}
fn reconcile(
    root: &Path,
    id: &str,
    call: &mut impl FnMut(Request) -> Result<serde_json::Value>,
) -> Result<Option<Setup>> {
    let Some(mut setup) = tasks::stored(root, id)?.setup else {
        return Ok(None);
    };
    if setup.status == Status::Preparing
        && let Some(session) = &setup.session
    {
        let snapshot: Option<Snapshot> = serde_json::from_value(call(Request::Snapshot {
            id: session.clone(),
            output_limit: Some(0),
        })?)?;
        if let Some(s) = snapshot {
            if !s.running {
                setup.exit_code = s.exit_code;
                setup.status = if s.exit_code == Some(0) {
                    Status::Ready
                } else {
                    // Only now read output, for the line that says why.
                    let output: Option<Snapshot> =
                        serde_json::from_value(call(Request::Snapshot {
                            id: session.clone(),
                            output_limit: Some(16 * 1024),
                        })?)?;
                    setup.reason = output.and_then(|o| last_line(&o.data));
                    Status::Failed
                };
                write(root, id, setup.clone())?;
            }
        } else {
            setup.status = Status::Stopped;
            write(root, id, setup.clone())?;
        }
    }
    setup.needs_approval = needs_approval(root, &setup.command)?;
    Ok(Some(setup))
}
/// The project's current command, which a setup that hasn't succeeded or isn't running
/// takes up on its next start, when it differs from the one it has.
fn adoptable(root: &Path, setup: &Setup) -> Option<String> {
    let running = setup.status == Status::Preparing && setup.session.is_some();
    (setup.status != Status::Ready && !running)
        .then(|| current_command(root))
        .flatten()
        .filter(|command| *command != setup.command)
}

/// Take up the project's current command, as not run yet.
fn adopt(setup: &mut Setup, command: String) {
    setup.command = command;
    setup.status = Status::Preparing;
    setup.session = None;
    setup.exit_code = None;
    setup.reason = None;
}

/// [`read`], as the user sees it: a setup that would take up the project's edited command
/// on its next start, or a task made before the project had one, shows that command, not
/// run yet. Never gate launches on it: [`require_ready`] goes by what [`read`] says, and
/// nothing starts the command shown until asked.
/// # Errors
/// As [`read`].
pub fn show(
    root: &Path,
    id: &str,
    call: &mut impl FnMut(Request) -> Result<serde_json::Value>,
) -> Result<Option<Setup>> {
    let Some(mut setup) = read(root, id, call)? else {
        return current_command(root)
            .map(|command| {
                let mut setup = Setup::new(command);
                setup.needs_approval = needs_approval(root, &setup.command)?;
                Ok(setup)
            })
            .transpose();
    };
    if let Some(command) = adoptable(root, &setup) {
        adopt(&mut setup, command);
        setup.needs_approval = needs_approval(root, &setup.command)?;
    }
    Ok(Some(setup))
}

/// Start, stop or explicitly bypass setup. A single lock covers reservation and spawn.
/// Starting runs the project's current command (see [`show`]).
/// # Errors
/// Fails if the command is not locally enabled, already runs, or the service fails.
pub fn action(
    project: &Project,
    project_id: &str,
    id: &str,
    action: &str,
    call: &mut impl FnMut(Request) -> Result<serde_json::Value>,
) -> Result<Option<Setup>> {
    if !matches!(action, "start" | "stop" | "skip") {
        bail!("Unknown setup action");
    }
    let _guard = LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    act(project, project_id, id, action, call, true)
}

fn act(
    project: &Project,
    project_id: &str,
    id: &str,
    action: &str,
    call: &mut impl FnMut(Request) -> Result<serde_json::Value>,
    adopting: bool,
) -> Result<Option<Setup>> {
    let root = Path::new(&project.root);
    // A task made before the project had a setup command takes it up when asked to run.
    if adopting
        && action == "start"
        && tasks::stored(root, id)?.setup.is_none()
        && let Some(command) = current_command(root)
    {
        write(root, id, Setup::new(command))?;
    }
    let Some(mut setup) = reconcile(root, id, call)? else {
        return Ok(None);
    };
    if adopting
        && action == "start"
        && let Some(command) = adoptable(root, &setup)
    {
        adopt(&mut setup, command);
        setup.needs_approval = needs_approval(root, &setup.command)?;
        write(root, id, setup.clone())?;
    }
    let task = tasks::find(root, id)?;
    if action == "stop" || action == "skip" {
        if setup.status == Status::Preparing
            && let Some(session) = &setup.session
        {
            call(Request::Stop {
                id: session.clone(),
            })?;
        }
        setup.status = if action == "skip" {
            Status::Skipped
        } else {
            Status::Stopped
        };
        return write(root, id, setup).map(Some);
    }
    if setup.status == Status::Preparing && setup.session.is_some() {
        return Ok(Some(setup));
    }
    if setup.needs_approval {
        bail!(
            "This worktree setup command came in through git: approve it before it runs \
             (Approve and run in the Stack panel's Worktree setup)"
        );
    }
    setup.attempt += 1;
    setup.exit_code = None;
    setup.reason = None;
    let terminal_id = format!("worktree-setup-{}", setup.attempt);
    let sid = crate::model::task_session_id(
        project_id,
        crate::model::TASK_ROOT_SCOPE,
        &terminal_id,
        Some(id),
    );
    setup.status = Status::Preparing;
    setup.session = Some(sid.clone());
    write(root, id, setup.clone())?;
    let spec = SessionSpec {
        stop_command: String::new(),
        id: sid.clone(),
        command: setup.command.clone(),
        cwd: task.worktree.clone().into(),
        env: {
            let mut env = tasks::instance_env(Path::new(&task.worktree), Some(id));
            env.insert(tasks::PROJECT_ROOT_ENV.into(), project.root.clone());
            env.insert(tasks::WORKTREE_ROOT_ENV.into(), task.worktree.clone());
            env
        },
        purpose: crate::pty::LaunchPurpose::Ordinary,
        resume_command: None,
        rerun_on_resume: false,
        owns_briefing: false,
        briefing_inlined: false,
        exclusive_cwd: false,
        manual: false,
        merge_source: None,
        ready_when: String::new(),
        service: false,
        notice: None,
        dirs: vec![],
    };
    let metadata: Metadata = serde_json::from_value(serde_json::json!({
        "projectId": project_id, "projectName": project.name, "projectRoot": project.root,
        "componentId": crate::model::TASK_ROOT_SCOPE, "terminalId": terminal_id, "task": id,
        "taskTitle": task.title, "name": "Worktree setup", "kind": "task", "command": setup.command
    }))?;
    // Keep the reservation on uncertain transport failure; reconcile before retrying.
    call(Request::Start {
        request_id: sid,
        metadata: Box::new(metadata),
        spec,
    })?;
    Ok(Some(setup))
}
/// Withdraw the approved setup command (Undo of an automatic run & test setup).
/// # Errors
/// Fails if the local store cannot be changed.
pub fn disable(root: &Path) -> Result<()> {
    match std::fs::remove_file(tasks::store_dir(root)?.join("setup-enabled.json")) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.into()),
        _ => Ok(()),
    }
}

/// Run `command` as task `id`'s worktree setup now, recording it on a task created before
/// it was configured, and wait up to `wait` for it to end. It must not need approval. One
/// that fails or outlives `wait` is stopped and marked skipped, so it never gates the
/// worktree's agent launches ([`require_ready`]); the worktree's setup status offers a retry.
/// # Errors
/// Fails if the command isn't enabled, the task is gone, or the service fails.
pub fn run_now(
    project: &Project,
    project_id: &str,
    id: &str,
    command: &str,
    call: &mut impl FnMut(Request) -> Result<serde_json::Value>,
    wait: std::time::Duration,
) -> Result<Setup> {
    let root = Path::new(&project.root);
    {
        let _guard = LOCK
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let current = tasks::stored(root, id)?.setup;
        if let Some(done) = current
            .as_ref()
            .filter(|s| s.command == command && s.status == Status::Ready)
        {
            return Ok(done.clone());
        }
        let fresh = current
            .as_ref()
            .is_none_or(|s| s.command != command || s.status != Status::Preparing);
        if fresh {
            write(root, id, Setup::new(command.into()))?;
        }
    }
    let deadline = std::time::Instant::now() + wait;
    // The command it was given, not the project's as saved: detection may not have saved yet.
    let mut setup = {
        let _guard = LOCK
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        act(project, project_id, id, "start", call, false)?
    }
    .ok_or_else(|| anyhow::anyhow!("Worktree setup is unavailable"))?;
    while setup.status == Status::Preparing && std::time::Instant::now() < deadline {
        std::thread::sleep(std::time::Duration::from_secs(1));
        setup = read(root, id, call)?.ok_or_else(|| anyhow::anyhow!("Worktree setup vanished"))?;
    }
    if setup.status != Status::Ready {
        setup = action(project, project_id, id, "skip", call)?
            .ok_or_else(|| anyhow::anyhow!("Worktree setup vanished"))?;
    }
    Ok(setup)
}
/// Whether an agent may launch in task `id`'s worktree yet. Setup that succeeded, was
/// skipped or failed lets it go; a failure returns a warning for the agent's briefing, so
/// a broken setup never blocks a launch forever.
/// # Errors
/// Fails while setup runs or waits to be run or approved.
pub fn require_ready(
    root: &Path,
    id: &str,
    call: &mut impl FnMut(Request) -> Result<serde_json::Value>,
) -> Result<Option<String>> {
    match read(root, id, call)? {
        Some(setup) if setup.status == Status::Failed => Ok(Some(failure_warning(&setup))),
        Some(setup) if !matches!(setup.status, Status::Ready | Status::Skipped) => bail!(
            "Worktree setup is not ready. Run it, or skip it, in the Stack panel's Worktree setup."
        ),
        _ => Ok(None),
    }
}

/// What an agent launched after a failed setup is told.
#[must_use]
pub fn failure_warning(setup: &Setup) -> String {
    let exit = setup
        .exit_code
        .map_or_else(String::new, |code| format!(" (exit {code})"));
    let reason = setup
        .reason
        .as_deref()
        .map_or_else(String::new, |r| format!(": {r}"));
    format!(
        "Worktree setup `{}` failed{exit}{reason}. This worktree may be missing what it \
         prepares (dependencies, secrets, generated files); if a command fails for that \
         reason, say so rather than working around it.",
        setup.command
    )
}

/// Add `warning` to the briefing an agent launch owns, if it has one.
pub fn warn_in_briefing(spec: &SessionSpec, warning: &str) {
    use std::io::Write;
    if let Some(file) = crate::context::owned_briefing(spec)
        && let Ok(mut out) = std::fs::OpenOptions::new().append(true).open(file)
    {
        let _ = write!(out, "\n## Worktree setup\n\n{warning}\n");
    }
}

/// The service boundary deferred a provider job before spawning its agent.
#[derive(Debug)]
pub struct Pending;
impl std::fmt::Display for Pending {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Worktree setup is waiting")
    }
}
impl std::error::Error for Pending {}
