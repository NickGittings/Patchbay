use crate::events::{EventSink, TerminalEvent};
use crate::status::{STATUS_ENV, SessionStatus, Stamp, Tracker, probe};
use anyhow::{Context, Result, anyhow, bail};
use portable_pty::{ChildKiller, CommandBuilder, MasterPty, PtySize, native_pty_system};
use std::collections::{BTreeMap, HashMap, VecDeque};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, Weak, mpsc};
use std::time::{Duration, Instant, SystemTime};

const BACKLOG_CAPACITY: usize = 2 * 1024 * 1024;

/// How long [`PtyManager::reset`] waits for hung-up processes before force-killing them.
const RESET_GRACE: Duration = Duration::from_secs(1);

const DEFAULT_SIZE: (u16, u16) = (120, 30);

/// How often running sessions' status files, activity and health are checked.
const MONITOR_TICK: Duration = Duration::from_millis(250);
const COMMAND_ENV: &str = "PATCHBAY_LAUNCH_COMMAND";
/// Between the two Escs that interrupt an `OpenCode` turn.
const OPENCODE_ESC_DELAY: Duration = Duration::from_millis(100);
/// The Vite port a debug desktop app was launched with (`apps/desktop/scripts/tauri.mjs`).
pub const DEV_PORT_ENV: &str = "PATCHBAY_DEV_PORT";

/// Retained launch intent; existing sessions keep their ordinary startup behavior.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum LaunchPurpose {
    #[default]
    Ordinary,
    Chat,
}

/// What to launch in a terminal session.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct SessionSpec {
    #[serde(default)]
    pub purpose: LaunchPurpose,
    pub id: String,
    /// Empty for an interactive shell.
    pub command: String,
    /// Launch options without a one-time kickoff prompt, used for conversation recovery.
    #[serde(default)]
    pub resume_command: Option<String>,
    /// Resume reruns the recorded command without conversation history or a briefing.
    #[serde(default)]
    pub rerun_on_resume: bool,
    /// The session service owns the temporary context file's lifetime.
    #[serde(default)]
    pub owns_briefing: bool,
    /// Patchbay injected the briefing's full text into the agent's standing instructions (a
    /// Claude system prompt file or inline Codex developer instructions), not just a file path.
    /// Recorded for component and task-root launches, including Chat leads; false when unknown.
    #[serde(default)]
    pub briefing_inlined: bool,
    /// Reserve this worktree against all other terminals while running.
    #[serde(default)]
    pub exclusive_cwd: bool,
    /// Launched at the person's request: from a view, or a Chat lead started by their message.
    /// Never set by Auto, another agent, or Chat's own resets and replacements. A manual launch
    /// is never refused because an exclusive session (a merge agent) holds its worktree.
    #[serde(default)]
    pub manual: bool,
    /// Merge provenance. Writable, and needed to resume, only when also listed in `dirs` because
    /// the user confirmed that the agent should commit source changes.
    #[serde(default)]
    pub merge_source: Option<PathBuf>,
    pub cwd: PathBuf,
    pub env: BTreeMap<String, String>,
    /// Output text that means a service is ready; empty for none.
    pub ready_when: String,
    /// Runs with the session's folder and environment before every stop; empty for none.
    #[serde(default)]
    pub stop_command: String,
    /// A task terminal: watch its output for a local URL or `ready_when`.
    pub service: bool,
    /// A dim line retained and emitted before the process's output.
    pub notice: Option<String>,
    /// Folders outside `cwd` an agent was given (`--add-dir`), checked again
    /// against the user's grants before a recorded launch is resumed.
    #[serde(default)]
    pub dirs: Vec<PathBuf>,
}

impl SessionSpec {
    /// The provider of a Chat launch that opens with the readiness exchange: Codex, Antigravity
    /// and `OpenCode` report nothing until their first prompt, and a resumed Antigravity
    /// conversation sends no `SessionStart` at all. A resumed `OpenCode` conversation ignores
    /// a launch prompt, and Patchbay's plugin reports its start instead. Muse is omitted (like Claude) because
    /// its echo-mode captures emit `SessionStart` on startup; revisit if signed-in
    /// interactive validation shows lazy `SessionStart`.
    pub(crate) fn chat_bootstrap_provider(&self) -> Option<crate::adapters::Adapter> {
        use crate::adapters::Adapter;
        if self.purpose != LaunchPurpose::Chat {
            return None;
        }
        [
            self.env
                .get(crate::agent_hooks::PROVIDER_ENV)
                .and_then(|p| Adapter::from_name(p)),
            crate::context::command_provider(&self.command),
        ]
        .into_iter()
        .flatten()
        .find(|a| match a {
            Adapter::Codex | Adapter::Antigravity => true,
            Adapter::OpenCode => !crate::opencode::resumes(&self.command),
            Adapter::Claude | Adapter::Muse => false,
        })
    }
    pub(crate) fn chat_bootstrap(&self) -> bool {
        self.chat_bootstrap_provider().is_some()
    }
}

struct Session {
    generation: u64,
    master: Box<dyn MasterPty + Send>,
    writer: Arc<Mutex<Box<dyn Write + Send>>>,
    process: Process,
}

/// Removes a Muse session's `<pid>.json` launch record once its PTY exits, resets, or drops,
/// verifying `launch_id` so late cleanup cannot delete a newer launch that reused the same PID.
struct MuseLaunch {
    dir: PathBuf,
    pid: u32,
    launch_id: String,
}

impl Drop for MuseLaunch {
    fn drop(&mut self) {
        crate::agent_hooks::muse::unregister_launch(&self.dir, self.pid, &self.launch_id);
    }
}

/// Enough of a child process to stop it, kept until its waiter sees it exit.
struct Process {
    pid: Option<u32>,
    killer: Box<dyn ChildKiller + Send + Sync>,
    /// A graph action's service ([`PtyManager::spawn_managed`]).
    #[cfg_attr(not(unix), allow(dead_code))]
    reap_workers: bool,
    #[allow(dead_code)]
    muse_launch: Option<MuseLaunch>,
}

impl Process {
    /// Ask nicely: portable-pty sends SIGHUP on Unix. Windows has no hangup, so
    /// the whole tree is terminated.
    fn hang_up(&mut self) {
        #[cfg(windows)]
        self.kill_tree();
        let _ = self.killer.kill();
    }

    /// The PTY child leads its own session, so on Unix killing its process group
    /// also reaches dev servers and other descendants that ignore SIGHUP. For a
    /// graph action's service, also kill background jobs in their own groups.
    fn force_kill(&mut self) {
        #[cfg(unix)]
        if let Some(pid) = self.pid {
            if self.reap_workers {
                kill_session_workers(pid);
            }
            let _ = crate::process::background_command("kill")
                .args(["-KILL", "--", &format!("-{pid}")])
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .status();
            return;
        }
        #[cfg(windows)]
        self.kill_tree();
        let _ = self.killer.kill();
    }

    /// The PTY child is only `cmd.exe` (or the PowerShell bootstrap that starts it),
    /// so terminating it alone would leave the real program running.
    #[cfg(windows)]
    fn kill_tree(&self) {
        if let Some(pid) = self.pid {
            let _ = crate::process::background_command("taskkill.exe")
                .args(["/T", "/F", "/PID", &pid.to_string()])
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .status();
        }
    }
}

/// portable-pty creates a new Unix session whose id is the child's pid.
/// Background jobs remain in that session even after the shell exits.
#[cfg(unix)]
fn kill_session_workers(pid: u32) -> bool {
    use sysinfo::{Pid, ProcessRefreshKind, ProcessStatus, ProcessesToUpdate, System};
    let mut system = System::new();
    system.refresh_processes_specifics(ProcessesToUpdate::All, true, ProcessRefreshKind::nothing());
    let mut found = false;
    for process in system.processes().values() {
        if process.session_id() == Some(Pid::from_u32(pid))
            && !matches!(
                process.status(),
                ProcessStatus::Zombie | ProcessStatus::Dead
            )
        {
            found = true;
            process.kill();
        }
    }
    found
}

#[cfg(unix)]
fn finish_session_workers(pid: Option<u32>) -> Result<()> {
    let Some(pid) = pid else { return Ok(()) };
    let deadline = Instant::now() + RESET_GRACE;
    while kill_session_workers(pid) {
        if Instant::now() >= deadline {
            bail!("Workers in terminal session {pid} did not exit after force-kill");
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    Ok(())
}

#[derive(Default)]
struct Backlog {
    data: VecDeque<u8>,
    end: u64,
    generation: u64,
    running: bool,
    exit_code: Option<i32>,
    started_ms: u64,
    exited_ms: Option<u64>,
    tracker: Tracker,
    notice: Option<String>,
    launch: Option<SessionSpec>,
    cleanup_error: Option<String>,
    /// Whether this run's stop command has started or finished, so a repeated stop neither
    /// runs it again nor hangs up before it finishes.
    stop_state: StopState,
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
enum StopState {
    #[default]
    Pending,
    Running,
    Done,
}

/// Wall-clock Unix milliseconds, the clock file modification times use, so
/// runs can be compared with edits.
#[must_use]
pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .ok()
        .and_then(|d| u64::try_from(d.as_millis()).ok())
        .unwrap_or(0)
}

/// Output read for the reason a process failed.
const FAILURE_TAIL: usize = 16 * 1024;

/// The model in an agent's launch command, whose rejection its status reports.
fn launched_agent_model(spec: &SessionSpec) -> Option<String> {
    let agent = spec.env.contains_key(crate::agent_hooks::PROVIDER_ENV)
        || crate::context::command_provider(&spec.command).is_some();
    agent
        .then(|| crate::adapters::command_model(&spec.command))
        .flatten()
}

impl Backlog {
    /// Apply drained hooks under the backlog lock. A monitor may finish draining after
    /// the waiter emitted Exited: retain that history, but never emit live activity then.
    fn apply_hooks(
        &mut self,
        hooks: Vec<crate::agent_hooks::HookEvent>,
        now: u64,
        id: &str,
        sink: &dyn EventSink,
    ) {
        for event in hooks {
            self.tracker.on_hook(event, now);
            for (previous, reply) in self.tracker.drain_replies() {
                if self.running {
                    sink.emit(TerminalEvent::Reply {
                        session_id: id.to_owned(),
                        generation: self.generation,
                        previous,
                        reply,
                    });
                }
            }
            for activity in self.tracker.drain_activity() {
                if self.running {
                    sink.emit(TerminalEvent::Activity {
                        session_id: id.to_owned(),
                        generation: self.generation,
                        activity,
                    });
                }
            }
            for progress in self.tracker.drain_progress() {
                if self.running {
                    sink.emit(TerminalEvent::Progress {
                        session_id: id.to_owned(),
                        generation: self.generation,
                        progress,
                    });
                }
            }
        }
    }

    fn tail(&self, limit: usize) -> Vec<u8> {
        self.data
            .iter()
            .skip(self.data.len().saturating_sub(limit))
            .copied()
            .collect()
    }

    fn append(&mut self, data: &[u8]) -> u64 {
        let seq = self.end;
        self.end += data.len() as u64;
        let retained = &data[data.len().saturating_sub(BACKLOG_CAPACITY)..];
        let excess = (self.data.len() + retained.len()).saturating_sub(BACKLOG_CAPACITY);
        self.data.drain(..excess);
        self.data.extend(retained);
        seq
    }
}

pub(crate) const INPUT_STALLED: &str = "Terminal input stalled. Nothing was sent.";
impl Snapshot {
    /// Keep only the newest `limit` bytes of output; `end` still marks the last byte.
    pub(crate) fn keep_tail(&mut self, limit: usize) {
        let excess = self.data.len().saturating_sub(limit);
        if excess > 0 {
            self.data.drain(..excess);
            self.truncated = true;
        }
    }
}

/// Retained output and lifecycle state for one session incarnation.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    #[serde(default)]
    pub chat_startup: Option<crate::status::ChatStartup>,
    /// Original launch directory of this process incarnation. Legacy history may be unknown.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub launch_directory: Option<PathBuf>,
    #[serde(default)]
    pub truncated: bool,
    /// Base64 on the wire: a JSON number array is ~4x larger.
    #[serde(
        serialize_with = "serialize_base64",
        deserialize_with = "deserialize_base64"
    )]
    pub data: Vec<u8>,
    pub end: u64,
    pub generation: u64,
    pub running: bool,
    pub exit_code: Option<i32>,
    /// When the process was started, in Unix milliseconds.
    pub started_ms: u64,
    /// When it exited, in Unix milliseconds.
    pub exited_ms: Option<u64>,
    pub status: SessionStatus,
    #[serde(default)]
    pub activity: Vec<crate::status::Activity>,
    /// Per-turn tool counts, failures and plans, newest 20 turns.
    #[serde(default)]
    pub progress: Vec<crate::status::TurnProgress>,
    #[serde(default)]
    pub replies: Vec<crate::status::Reply>,
    /// Sequence of the latest reply. Session lists leave `replies` out and carry only this,
    /// so clients fetch a snapshot just when a reply they haven't seen exists.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_reply: Option<u64>,
    /// The spec's notice. Full-screen programs hide the dim backlog line, so
    /// windows show this outside the terminal as well.
    pub notice: Option<String>,
}

impl Snapshot {
    pub(crate) fn without_data(&self) -> Self {
        Self {
            data: Vec::new(),
            chat_startup: self.chat_startup,
            launch_directory: self.launch_directory.clone(),
            truncated: self.truncated,
            end: self.end,
            generation: self.generation,
            running: self.running,
            exit_code: self.exit_code,
            started_ms: self.started_ms,
            exited_ms: self.exited_ms,
            status: self.status.clone(),
            activity: self.activity.clone(),
            progress: self.progress.clone(),
            replies: self.replies.clone(),
            last_reply: self.last_reply,
            notice: self.notice.clone(),
        }
    }
}
/// The last non-empty line of terminal output, without escape sequences.
/// Skips the `logout` bash prints when a login shell's command calls `exit`.
pub(crate) fn last_line(data: &[u8]) -> Option<String> {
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
        .rfind(|line| !line.is_empty() && *line != "logout")
        .map(|line| line.chars().take(300).collect())
}

fn serialize_base64<S: serde::Serializer>(data: &[u8], s: S) -> Result<S::Ok, S::Error> {
    use base64::Engine;
    s.serialize_str(&base64::engine::general_purpose::STANDARD.encode(data))
}

fn deserialize_base64<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Vec<u8>, D::Error> {
    use base64::Engine;
    let text = <String as serde::Deserialize>::deserialize(d)?;
    base64::engine::general_purpose::STANDARD
        .decode(text)
        .map_err(serde::de::Error::custom)
}

/// Long-lived PTY sessions keyed by session id. Output and exit are reported
/// through an [`EventSink`]; nothing here blocks the caller.
#[derive(Default)]
pub struct PtyManager {
    sessions: Mutex<HashMap<String, Session>>,
    /// Ids reserved by an in-flight [`PtyManager::spawn`], with their generation,
    /// so process creation happens without holding `sessions`.
    starting: Mutex<HashMap<String, u64>>,
    /// Processes from sessions dropped by [`PtyManager::reset`] that have not
    /// exited yet, by generation.
    orphans: Mutex<HashMap<u64, Process>>,
    backlogs: Mutex<HashMap<String, Arc<Mutex<Backlog>>>>,
    sizes: Mutex<HashMap<String, (u16, u16)>>,
    /// Running sessions whose status the monitor thread keeps up to date, by generation.
    watched: Mutex<HashMap<u64, Watched>>,
    monitor_started: std::sync::OnceLock<()>,
    status_dir: StatusDir,
    /// Optional override for Muse's launch-registry folder (used by isolated tests).
    muse_launches_dir: Option<PathBuf>,
    /// Optional override for `OpenCode`'s plugin and reporter (used by isolated tests).
    opencode_reporting: Option<crate::opencode::Reporting>,
    /// Last generation handed out. Global rather than per id so generations
    /// stay unique across [`PtyManager::reset`].
    generation: Mutex<u64>,
}

/// A running session as the monitor thread sees it.
struct Watched {
    id: String,
    backlog: Arc<Mutex<Backlog>>,
    sink: Arc<dyn EventSink>,
    status_file: Option<PathBuf>,
    /// The agent's hook journal, if it has one.
    journal: Option<PathBuf>,
    context_reader: Arc<Mutex<crate::agent_context::CodexReader>>,
    /// The status file write last read.
    seen: Option<Stamp>,
}

/// A status file's contents with its stamp, unless the write is `seen` or
/// there is none. Reads without taking any lock.
fn read_status_file(file: &Path, seen: Option<Stamp>) -> Option<(Stamp, String)> {
    let meta = std::fs::metadata(file).ok()?;
    let stamp = (meta.modified().ok()?, meta.len());
    if seen == Some(stamp) {
        return None;
    }
    Some((stamp, std::fs::read_to_string(file).ok()?))
}

/// A private folder (owner-only on Unix) for one manager's status files. It is
/// created fresh, never reused, so on a shared temp dir another user can neither
/// plant it in advance nor read the prompts and messages hooks write there.
/// `None` if it couldn't be created; sessions then run without status reports.
struct StatusDir(Option<PathBuf>);

impl Default for StatusDir {
    fn default() -> Self {
        static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        for _ in 0..8 {
            let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            let nanos = SystemTime::now()
                .duration_since(SystemTime::UNIX_EPOCH)
                .map_or(0, |d| d.subsec_nanos());
            let dir = std::env::temp_dir().join(format!(
                "patchbay-status-{}-{n}-{nanos:x}",
                std::process::id()
            ));
            #[cfg_attr(not(unix), allow(unused_mut))]
            let mut builder = std::fs::DirBuilder::new();
            #[cfg(unix)]
            std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
            match builder.create(&dir) {
                Ok(()) => {
                    if crate::workspace::private_dir(&dir).is_ok() {
                        return Self(Some(dir));
                    }
                    let _ = std::fs::remove_dir_all(dir);
                    break;
                }
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
                Err(_) => break,
            }
        }
        Self(None)
    }
}

impl Drop for StatusDir {
    fn drop(&mut self) {
        if let Some(dir) = &self.0 {
            let _ = std::fs::remove_dir_all(dir);
        }
    }
}

fn remove_status_file(path: Option<&Path>) {
    if let Some(path) = path {
        let _ = std::fs::remove_file(path);
    }
}

/// A failed start that left no process running, so the launch may be tried again.
#[derive(Debug)]
pub(crate) struct NoProcess(anyhow::Error);
impl std::fmt::Display for NoProcess {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{:#}", self.0)
    }
}
impl std::error::Error for NoProcess {}

/// The launch environment a session's own command may set. User launch options cannot
/// redirect the private reporter transport.
fn user_env(spec: &SessionSpec) -> impl Iterator<Item = (&String, &String)> {
    spec.env.iter().filter(|(k, _)| {
        !k.eq_ignore_ascii_case(COMMAND_ENV)
            && !k.eq_ignore_ascii_case("PATCHBAY_PROFILE_TOKEN")
            && !REPORTER_ENV.iter().any(|name| k.eq_ignore_ascii_case(name))
    })
}

/// The private reporter transport, which a terminal's commands get only from Patchbay.
const REPORTER_ENV: [&str; 5] = [
    STATUS_ENV,
    crate::agent_hooks::SESSION_ENV,
    crate::agent_hooks::GENERATION_ENV,
    crate::agent_hooks::PROVIDER_ENV,
    crate::agent_hooks::JOURNAL_ENV,
];

/// How long one stop request's stop commands may run in all before stopping continues
/// without them. With the hang-up grace it stays below the service's slow-request timeout.
pub const STOP_COMMAND_GRACE: Duration = Duration::from_secs(60);

/// Run `spec`'s stop command to completion (bounded by `grace`) in the session's folder and
/// environment, through the same shell as its command. Returns what to show in the terminal.
fn run_stop_command(spec: &SessionSpec, grace: Duration) -> Vec<u8> {
    let command = spec.stop_command.trim();
    let mut shown = format!(
        "\r\n\x1b[2m[patchbay] Stopping: {}\x1b[0m\r\n",
        command.replace(['\r', '\n', '\x1b'], " ")
    )
    .into_bytes();
    let failed = |mut shown: Vec<u8>, error: &dyn std::fmt::Display| {
        shown.extend(format!("[patchbay] Stop command could not start: {error}\r\n").bytes());
        shown
    };
    // Its own terminal and session, through the same login shell as the terminal's command:
    // the same PATH, no job-control warnings, and never stopped for taking Patchbay's tty.
    let pair = match native_pty_system().openpty(pty_size(DEFAULT_SIZE)) {
        Ok(pair) => pair,
        Err(error) => return failed(shown, &error),
    };
    let mut cmd = shell_command(command);
    cmd.cwd(crate::model::launch_dir(&spec.cwd));
    cmd.env("TERM", "xterm-256color");
    // Cleared like the terminal's own command, so it can't report as another session.
    for key in crate::agent_bridge::BRIDGE_ENV {
        cmd.env_remove(key);
    }
    cmd.env_remove(crate::agent_hooks::AUTO_APPROVED_ENV);
    cmd.env_remove(DEV_PORT_ENV);
    cmd.env_remove("PATCHBAY_PROFILE_TOKEN");
    for (k, v) in user_env(spec) {
        cmd.env(k, v);
    }
    for key in REPORTER_ENV {
        cmd.env(key, "");
    }
    let mut child = match pair.slave.spawn_command(cmd) {
        Ok(child) => child,
        Err(error) => return failed(shown, &error),
    };
    drop(pair.slave);
    let pid = child.process_id();
    let (tx, rx) = mpsc::channel();
    // Only needed for the startup reply. Kept until the command ends: closing a terminal's
    // input can end its programs, and on Unix dropping the writer types an end-of-file.
    let writer = Arc::new(Mutex::new(
        cfg!(windows)
            .then(|| pair.master.take_writer().ok())
            .flatten(),
    ));
    if let Ok(reader) = pair.master.try_clone_reader() {
        let replier = Arc::downgrade(&writer);
        let mut reader = StartupReader::new(reader, move |reply| {
            if let Some(writer) = replier.upgrade()
                && let Some(writer) = writer.lock().unwrap().as_mut()
            {
                let _ = writer.write_all(reply).and_then(|()| writer.flush());
            }
        });
        // Sent as read, so a descendant holding the terminal open keeps what came before.
        std::thread::spawn(move || {
            let mut buf = [0u8; 8192];
            while let Ok(n) = reader.read(&mut buf) {
                if n == 0 || tx.send(buf[..n].to_vec()).is_err() {
                    break;
                }
            }
        });
    }
    let deadline = Instant::now() + grace;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(50)),
            _ => {
                let mut process = Process {
                    pid,
                    killer: child.clone_killer(),
                    reap_workers: true,
                    muse_launch: None,
                };
                process.force_kill();
                let _ = child.kill();
                let _ = child.wait();
                break None;
            }
        }
    };
    // Descendants that keep the terminal open must not hold up the stop.
    let drain = Instant::now() + Duration::from_secs(1);
    while let Ok(data) = rx.recv_timeout(drain.saturating_duration_since(Instant::now())) {
        shown.extend(data);
    }
    drop(writer);
    drop(pair.master);
    if !shown.ends_with(b"\n") {
        shown.extend(b"\r\n");
    }
    match status {
        Some(status) if status.success() => {}
        Some(status) => shown.extend(
            format!(
                "\x1b[2m[patchbay] Stop command exited with {}\x1b[0m\r\n",
                status.exit_code()
            )
            .bytes(),
        ),
        None => shown.extend(
            format!(
                "\x1b[2m[patchbay] Stop command was still running after {}s; stopping anyway\x1b[0m\r\n",
                grace.as_secs()
            )
            .bytes(),
        ),
    }
    shown
}

/// `ConPTY`'s query for the cursor position, and the answer for a new, empty terminal.
const CURSOR_QUERY: &[u8] = b"\x1b[6n";
const CURSOR_REPLY: &[u8] = b"\x1b[1;1R";
/// How much output may precede the query. Later ones come from the program, not `ConPTY`.
const CURSOR_QUERY_WINDOW: usize = 256;

type Reply = Box<dyn FnMut(&[u8]) + Send>;

/// Reads a terminal's output, answering the cursor query `ConPTY` starts with on Windows.
/// `portable-pty` asks it to inherit the cursor, so it can hold the program back until something
/// answers, and a terminal no window shows has nothing else to. The query is dropped from
/// the output: a second answer, from xterm, would reach the program as a key press.
pub(crate) struct StartupReader<R> {
    reader: R,
    /// Answers the query; `None` once it was answered or isn't expected any more.
    reply: Option<Reply>,
    seen: usize,
    /// Output to hand out, then the start of a possible query cut off by the end of a read.
    ready: VecDeque<u8>,
    held: Vec<u8>,
}

impl<R: Read> StartupReader<R> {
    pub(crate) fn new(reader: R, reply: impl FnMut(&[u8]) + Send + 'static) -> Self {
        Self::expecting(cfg!(windows), reader, reply)
    }

    fn expecting(query: bool, reader: R, reply: impl FnMut(&[u8]) + Send + 'static) -> Self {
        Self {
            reader,
            reply: query.then(|| Box::new(reply) as _),
            seen: 0,
            ready: VecDeque::new(),
            held: Vec::new(),
        }
    }

    fn scan(&mut self, data: &[u8]) {
        let base = self.seen.saturating_sub(self.held.len());
        self.seen = self.seen.saturating_add(data.len());
        self.held.extend_from_slice(data);
        let search_limit = CURSOR_QUERY_WINDOW
            .saturating_sub(base)
            .saturating_add(CURSOR_QUERY.len() - 1)
            .min(self.held.len());
        if let Some(at) = self.held[..search_limit]
            .windows(CURSOR_QUERY.len())
            .position(|bytes| bytes == CURSOR_QUERY)
        {
            self.held.drain(at..at + CURSOR_QUERY.len());
            if let Some(mut reply) = self.reply.take() {
                reply(CURSOR_REPLY);
            }
        }
        let keep = if self.reply.is_some() {
            (1..CURSOR_QUERY.len())
                .rev()
                .find(|&n| {
                    self.seen >= n
                        && self.seen - n < CURSOR_QUERY_WINDOW
                        && self.held.ends_with(&CURSOR_QUERY[..n])
                })
                .unwrap_or(0)
        } else {
            0
        };
        if self.reply.is_some() && self.seen >= CURSOR_QUERY_WINDOW && keep == 0 {
            self.reply = None;
        }
        let out = self.held.len() - keep;
        self.ready.extend(self.held.drain(..out));
    }
}

impl<R: Read> Read for StartupReader<R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        while self.ready.is_empty() && self.reply.is_some() && !buf.is_empty() {
            match self.reader.read(buf) {
                Ok(n) if n > 0 => self.scan(&buf[..n]),
                Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
                ended => {
                    self.reply = None;
                    self.ready.extend(self.held.drain(..));
                    if self.ready.is_empty() {
                        return ended;
                    }
                }
            }
        }
        if self.ready.is_empty() {
            self.reader.read(buf)
        } else {
            self.ready.read(buf)
        }
    }
}

/// Run through the user's login shell so PATH matches their terminal, even when
/// the app is launched from the dock.
pub(crate) fn shell_command(command: &str) -> CommandBuilder {
    if cfg!(windows) {
        windows_shell_command(command)
    } else {
        let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/sh".into());
        let mut cmd = CommandBuilder::new(shell);
        if command.is_empty() {
            cmd.arg("-il");
        } else {
            cmd.args(["-ilc", command]);
        }
        cmd
    }
}

fn windows_shell_command(command: &str) -> CommandBuilder {
    if command.is_empty() {
        return CommandBuilder::new("powershell.exe");
    }
    // Without quotes, portable-pty at most wraps the command in quotes (which /S
    // strips again) and doubles trailing backslashes, so cmd can start it directly.
    if !command.contains('"') && !command.ends_with('\\') {
        let mut cmd = CommandBuilder::new("cmd.exe");
        cmd.args(["/V:OFF", "/S", "/C", command]);
        return cmd;
    }
    use base64::Engine as _;
    // portable-pty MSVC-quotes every argument, but cmd.exe expects raw syntax
    // after /C. A constant encoded PowerShell bootstrap starts cmd with a raw
    // Arguments string. The command travels in the environment, so user quotes
    // are never parsed as PowerShell and cmd still expands the user's %VAR%.
    let bootstrap = format!(
        "$ErrorActionPreference = 'Stop'; \
         $p = New-Object System.Diagnostics.ProcessStartInfo; \
         $p.FileName = 'cmd.exe'; \
         $p.Arguments = '/V:OFF /S /C \"' + $env:{COMMAND_ENV} + '\"'; \
         $p.UseShellExecute = $false; \
         $child = [System.Diagnostics.Process]::Start($p); \
         $child.WaitForExit(); exit $child.ExitCode"
    );
    let bytes: Vec<_> = bootstrap
        .encode_utf16()
        .flat_map(u16::to_le_bytes)
        .collect();
    let encoded = base64::engine::general_purpose::STANDARD.encode(bytes);
    let mut cmd = CommandBuilder::new("powershell.exe");
    cmd.args(["-NoLogo", "-NoProfile", "-EncodedCommand", &encoded]);
    cmd.env(COMMAND_ENV, command);
    cmd
}

fn pty_size((cols, rows): (u16, u16)) -> PtySize {
    PtySize {
        rows,
        cols,
        pixel_width: 0,
        pixel_height: 0,
    }
}

impl PtyManager {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Continue incarnation numbering above persisted output from an earlier service instance.
    #[must_use]
    pub fn with_generation_floor(floor: u64) -> Self {
        Self {
            generation: Mutex::new(floor),
            ..Self::default()
        }
    }

    /// Override the directory where Muse PTY launch records are written.
    #[must_use]
    pub fn with_muse_launches_dir(mut self, dir: PathBuf) -> Self {
        self.muse_launches_dir = Some(dir);
        self
    }

    /// Write `OpenCode`'s status plugin into `dir` and report through `reporter`, instead of
    /// deploying both to the user's state folder.
    ///
    /// # Errors
    /// Fails if the plugin can't be written.
    pub fn with_opencode_reporter(mut self, dir: &Path, reporter: PathBuf) -> Result<Self> {
        self.opencode_reporting = Some(crate::opencode::Reporting {
            plugin: crate::opencode::deploy_plugin(dir)?,
            reporter,
        });
        Ok(self)
    }

    /// Start a session. Returns once the process is spawned.
    ///
    /// # Errors
    /// Fails if a session with the same id is running or the process cannot start.
    ///
    /// # Panics
    /// Panics if an internal lock is poisoned.
    pub fn spawn(self: &Arc<Self>, spec: SessionSpec, sink: Arc<dyn EventSink>) -> Result<()> {
        self.spawn_inner(spec, sink, false, || Ok(()))
    }

    /// [`Self::spawn`] for a graph action's service: when its shell exits,
    /// background workers still in the terminal's session are killed before
    /// the run counts as exited, so a restart finds its ports free. Ordinary
    /// terminals keep `nohup` and `disown`ed jobs alive.
    ///
    /// # Errors
    /// Fails if a session with the same id is running or the process cannot start.
    ///
    /// # Panics
    /// Panics if an internal lock is poisoned.
    pub fn spawn_managed(
        self: &Arc<Self>,
        spec: SessionSpec,
        sink: Arc<dyn EventSink>,
    ) -> Result<()> {
        self.spawn_inner(spec, sink, true, || Ok(()))
    }

    pub(crate) fn spawn_inner(
        self: &Arc<Self>,
        spec: SessionSpec,
        sink: Arc<dyn EventSink>,
        reap_workers: bool,
        before_spawn: impl FnOnce() -> Result<()>,
    ) -> Result<()> {
        let generation = {
            let sessions = self.sessions.lock().unwrap();
            let mut starting = self.starting.lock().unwrap();
            if sessions.contains_key(&spec.id) || starting.contains_key(&spec.id) {
                bail!("{} is already running", spec.id);
            }
            let generation = self.next_generation();
            starting.insert(spec.id.clone(), generation);
            generation
        };
        // Taken before the process starts, so edits it makes count as after the run began.
        let started_ms = now_ms();
        let started = self.start_process(&spec, generation, before_spawn);
        let mut sessions = self.sessions.lock().unwrap();
        // A reset while starting clears the reservation (and may let a newer spawn
        // take the id), so only claim the id if the reservation is still ours.
        let reserved = {
            let mut starting = self.starting.lock().unwrap();
            let ours = starting.get(&spec.id) == Some(&generation);
            if ours {
                starting.remove(&spec.id);
            }
            ours
        };
        let (master, mut child, reader, writer, muse_launch) = started?;
        let writer = Arc::new(Mutex::new(writer));
        let replier = Arc::downgrade(&writer);
        let mut reader = StartupReader::new(reader, move |reply| {
            if let Some(writer) = replier.upgrade() {
                let mut writer = writer.lock().unwrap();
                let _ = writer.write_all(reply).and_then(|()| writer.flush());
            }
        });
        let mut process = Process {
            pid: child.process_id(),
            killer: child.clone_killer(),
            reap_workers,
            muse_launch,
        };
        #[cfg(unix)]
        let session_pid = process.pid.filter(|_| reap_workers);

        let backlog = Arc::new(Mutex::new(Backlog {
            generation,
            running: true,
            started_ms,
            tracker: Tracker::new(&spec.ready_when, spec.service)
                .with_identity(&spec.id, generation)
                .with_model(launched_agent_model(&spec))
                .with_chat_startup(spec.chat_bootstrap())
                .with_input_wait(crate::opencode::resumes(&spec.command)),
            notice: spec.notice.clone(),
            launch: Some(spec.clone()),
            ..Backlog::default()
        }));
        if reserved {
            self.backlogs
                .lock()
                .unwrap()
                .insert(spec.id.clone(), backlog.clone());
            self.watched.lock().unwrap().insert(
                generation,
                Watched {
                    id: spec.id.clone(),
                    backlog: backlog.clone(),
                    sink: sink.clone(),
                    status_file: self.status_file(generation),
                    journal: self.report_dir(generation).filter(|d| d.is_dir()),
                    context_reader: Arc::new(Mutex::new(crate::agent_context::CodexReader::new(
                        &spec,
                    ))),
                    seen: None,
                },
            );
            sessions.insert(
                spec.id.clone(),
                Session {
                    generation,
                    master,
                    writer,
                    process,
                },
            );
        } else {
            // Its project was closed while it started, and the reset is no longer
            // waiting for it: kill it outright and let the waiter reap it. Its
            // events are at or below the reset's generation floor.
            process.force_kill();
            self.orphans.lock().unwrap().insert(generation, process);
            drop(master);
            drop(writer);
        }
        drop(sessions);
        self.start_monitor();
        sink.emit(TerminalEvent::Started {
            chat_startup: backlog.lock().unwrap().tracker.chat_startup(),
            session_id: spec.id.clone(),
            generation,
            started_ms,
            notice: spec.notice.clone(),
        });

        if let Some(notice) = &spec.notice {
            let data = format!(
                "\x1b[2m[patchbay] {}\x1b[0m\r\n",
                notice.replace(['\r', '\n', '\x1b'], " ")
            )
            .into_bytes();
            let seq = backlog.lock().unwrap().append(&data);
            sink.emit(TerminalEvent::Output {
                session_id: spec.id.clone(),
                generation,
                seq,
                data,
            });
        }

        let (done_tx, done_rx) = mpsc::channel();
        {
            let sink = sink.clone();
            let id = spec.id.clone();
            let backlog = backlog.clone();
            std::thread::spawn(move || {
                let mut buf = [0u8; 8192];
                loop {
                    match reader.read(&mut buf) {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            // Emit after unlocking; consumers de-duplicate by seq.
                            let seq = {
                                let mut backlog = backlog.lock().unwrap();
                                backlog.tracker.on_output(&buf[..n], now_ms());
                                backlog.append(&buf[..n])
                            };
                            sink.emit(TerminalEvent::Output {
                                session_id: id.clone(),
                                generation,
                                seq,
                                data: buf[..n].to_vec(),
                            });
                        }
                    }
                }
                let _ = done_tx.send(());
            });
        }

        let manager = Arc::clone(self);
        std::thread::spawn(move || {
            let status = child.wait();
            // A managed shell can exit on hangup while its workers ignore it. Keep
            // this generation running until those workers release their ports and PTY.
            #[cfg(unix)]
            let cleanup_error = finish_session_workers(session_pid)
                .err()
                .map(|e| e.to_string());
            #[cfg(not(unix))]
            let cleanup_error = None;
            manager.orphans.lock().unwrap().remove(&generation);
            // Read a report written just before exiting, e.g. a finished turn.
            let file = manager.status_file(generation);
            let last_report = file.as_deref().and_then(|f| read_status_file(f, None));
            let watched = manager.watched.lock().unwrap().remove(&generation);
            remove_status_file(file.as_deref());
            // Let the reader drain; on Windows it only sees EOF once the master closes.
            let _ = done_rx.recv_timeout(Duration::from_millis(500));
            let mut sessions = manager.sessions.lock().unwrap();
            // After a reset the id may already belong to a newer session.
            if sessions
                .get(&spec.id)
                .is_some_and(|s| s.generation == generation)
            {
                sessions.remove(&spec.id);
            }
            drop(sessions);
            let exit_code = match status {
                Ok(s) if s.success() => 0,
                Ok(s) => i32::try_from(s.exit_code()).unwrap_or(i32::MAX).max(1),
                Err(_) => 1,
            };
            let exited_ms = now_ms();
            // Serialize with any monitor tick that already captured this watcher, so
            // its drained hooks establish identity before the final transcript read.
            let mut context_reader = watched.as_ref().map(|w| w.context_reader.lock().unwrap());
            let mut guard = backlog.lock().unwrap();
            if let Some((stamp, text)) = last_report {
                guard.tracker.on_report(&text, stamp, exited_ms);
            }
            if let Some(dir) = manager.report_dir(generation) {
                guard.apply_hooks(
                    crate::agent_hooks::drain(&dir),
                    exited_ms,
                    &spec.id,
                    sink.as_ref(),
                );
                if let Some(observation) = crate::agent_context::read_claude(&dir) {
                    guard.tracker.on_context(observation);
                }
                let _ = std::fs::remove_dir_all(dir);
            }
            let conversation = guard.tracker.conversation().map(str::to_owned);
            // Transcript discovery and shell resolution must not block output/snapshots.
            drop(guard);
            let contexts = conversation
                .as_deref()
                .zip(context_reader.as_mut())
                .map(|(conversation, reader)| reader.drain(conversation, exited_ms))
                .unwrap_or_default();
            let failed_turn = context_reader
                .as_mut()
                .and_then(|reader| reader.take_failure())
                .filter(|failure| !failure.limit);
            let mut backlog = backlog.lock().unwrap();
            if let Some(conversation) = conversation {
                if let Some(failure) = &failed_turn {
                    backlog
                        .tracker
                        .on_failed_turn(&conversation, failure, exited_ms);
                }
                for context in contexts {
                    backlog
                        .tracker
                        .on_context(crate::agent_context::Observation {
                            session: spec.id.clone(),
                            generation,
                            conversation: conversation.clone(),
                            context,
                        });
                }
            }
            backlog.running = false;
            backlog.cleanup_error = cleanup_error;
            backlog.exit_code = Some(exit_code);
            backlog.exited_ms = Some(exited_ms);
            if exit_code != 0 {
                let tail = backlog.tail(FAILURE_TAIL);
                backlog.tracker.on_failed_exit(&tail);
            }
            backlog.tracker.on_exit(exited_ms);
            // The monitor stopped watching it, so report e.g. a stop it missed.
            // Emitted under the backlog lock, like the monitor's, so no
            // earlier status can follow these.
            if let Some(status) = backlog.tracker.changed(exited_ms) {
                sink.emit(TerminalEvent::Status {
                    chat_startup: backlog.tracker.chat_startup(),
                    session_id: spec.id.clone(),
                    generation,
                    status,
                });
            }
            sink.emit(TerminalEvent::Exited {
                session_id: spec.id,
                generation,
                exit_code,
                exited_ms,
            });
        });
        Ok(())
    }

    /// Where a session incarnation may report its state. Named after the
    /// generation, so an earlier run of the same session can't write to it.
    fn status_file(&self, generation: u64) -> Option<PathBuf> {
        Some(self.status_dir.0.as_ref()?.join(generation.to_string()))
    }

    fn report_dir(&self, generation: u64) -> Option<PathBuf> {
        Some(
            self.status_dir
                .0
                .as_ref()?
                .join(format!("{generation}.reports")),
        )
    }

    fn next_generation(&self) -> u64 {
        let mut last = self.generation.lock().unwrap();
        *last += 1;
        *last
    }

    /// One background thread per manager keeps watched sessions' status up to
    /// date; it ends once the manager is dropped.
    fn start_monitor(self: &Arc<Self>) {
        self.monitor_started.get_or_init(|| {
            let manager = Arc::downgrade(self);
            std::thread::spawn(move || {
                loop {
                    std::thread::sleep(MONITOR_TICK);
                    let Some(manager) = Weak::upgrade(&manager) else {
                        break;
                    };
                    manager.monitor_tick();
                }
            });
        });
    }

    fn monitor_tick(&self) {
        let now = now_ms();
        let watched: Vec<_> = self
            .watched
            .lock()
            .unwrap()
            .iter()
            .map(|(&generation, w)| {
                (
                    generation,
                    w.id.clone(),
                    w.backlog.clone(),
                    w.sink.clone(),
                    w.status_file.clone(),
                    w.journal.clone(),
                    w.seen,
                    w.context_reader.clone(),
                )
            })
            .collect();
        for (generation, id, backlog, sink, file, journal, seen, context_reader) in watched {
            // Exit finalization may await shell setup. Keep observations atomic with
            // it without delaying the shared monitor's work on other sessions.
            let Ok(mut context_reader) = context_reader.try_lock() else {
                continue;
            };
            // Read a changed status file without holding the backlog lock.
            let report = file.as_deref().and_then(|f| read_status_file(f, seen));
            if let Some((stamp, _)) = &report
                && let Some(w) = self.watched.lock().unwrap().get_mut(&generation)
            {
                w.seen = Some(*stamp);
            }
            // Drain the hook journal outside the lock too: it is directory I/O, and the
            // reader thread needs the backlog lock for every chunk of output.
            let claude_context = journal
                .as_deref()
                .and_then(crate::agent_context::read_claude);
            let conversation = backlog
                .lock()
                .unwrap()
                .tracker
                .conversation()
                .map(str::to_owned);
            let codex_contexts = conversation
                .as_deref()
                .map(|c| context_reader.read(c, now))
                .unwrap_or_default();
            let failed_turn = context_reader.take_failure();
            let hooks = journal
                .map(|dir| crate::agent_hooks::drain(&dir))
                .unwrap_or_default();
            let mut guard = backlog.lock().unwrap();
            // A tick may have captured this session, and drained its journal, before the
            // waiter removed it. Apply what it drained as of the exit, then finalize again,
            // so a last Stop isn't lost and a pending approval can't come back.
            let observed_ms = if guard.running {
                now
            } else {
                guard.exited_ms.unwrap_or(now)
            };
            if let Some((stamp, text)) = report {
                guard.tracker.on_report(&text, stamp, observed_ms);
            }
            guard.apply_hooks(hooks, observed_ms, &id, sink.as_ref());
            if let Some(observation) = claude_context {
                guard.tracker.on_context(observation);
            }
            if let Some(conversation) = conversation {
                // After this tick's hooks, so the prompt that started the turn is known.
                if let Some(failure) = &failed_turn {
                    guard
                        .tracker
                        .on_failed_turn(&conversation, failure, observed_ms);
                }
                for context in codex_contexts {
                    guard.tracker.on_context(crate::agent_context::Observation {
                        session: id.clone(),
                        generation,
                        conversation: conversation.clone(),
                        context,
                    });
                }
            }
            if !guard.running {
                guard.tracker.on_exit(observed_ms);
                // Exited runs still take status (stopped, seen); it never revives one.
                if let Some(status) = guard.tracker.changed(observed_ms) {
                    sink.emit(TerminalEvent::Status {
                        chat_startup: guard.tracker.chat_startup(),
                        session_id: id,
                        generation,
                        status,
                    });
                }
                continue;
            }
            let port = guard.tracker.due_probe(now);
            // Emitted under the backlog lock so it can't follow the waiter's
            // final status and exit.
            if let Some(status) = guard.tracker.changed(now) {
                sink.emit(TerminalEvent::Status {
                    chat_startup: guard.tracker.chat_startup(),
                    session_id: id,
                    generation,
                    status,
                });
            }
            drop(guard);
            drop(context_reader);
            if let Some(port) = port {
                let backlog = backlog.clone();
                std::thread::spawn(move || {
                    let ok = probe(port);
                    backlog.lock().unwrap().tracker.on_probe(port, ok, now_ms());
                });
            }
        }
    }

    /// Whether this run's provider is showing its native plan for approval.
    pub(crate) fn plan_dialog_open(&self, generation: u64) -> bool {
        self.report_dir(generation)
            .is_some_and(|dir| dir.join(crate::agent_hooks::PLAN_PRESENTED).exists())
    }

    #[allow(clippy::type_complexity)]
    fn start_process(
        &self,
        spec: &SessionSpec,
        generation: u64,
        before_spawn: impl FnOnce() -> Result<()>,
    ) -> Result<(
        Box<dyn MasterPty + Send>,
        Box<dyn portable_pty::Child + Send + Sync>,
        Box<dyn Read + Send>,
        Box<dyn Write + Send>,
        Option<MuseLaunch>,
    )> {
        let size = self
            .sizes
            .lock()
            .unwrap()
            .get(&spec.id)
            .copied()
            .unwrap_or(DEFAULT_SIZE);
        let pair = native_pty_system().openpty(pty_size(size))?;

        // Reject a damaged profile snapshot before launching.
        crate::profiles::from_command(&spec.command)?;
        let prefixed = crate::context::patchbay_prefixed(&spec.command);
        let mut runtime_command = spec.command.clone();
        if cfg!(windows) && prefixed {
            let (_, range) = crate::context::launch_program(&spec.command)
                .ok_or_else(|| anyhow!("Invalid profile command"))?;
            runtime_command = spec.command[range.start..].to_owned();
        }
        if let Some(provider) = spec.chat_bootstrap_provider() {
            runtime_command.push_str(&crate::context::chat_bootstrap_argument(provider));
        }
        let mut cmd = shell_command(&runtime_command);
        if cfg!(windows) && prefixed {
            for (key, value) in crate::context::prefix_env(&spec.command) {
                cmd.env(key, value);
            }
        }
        cmd.cwd(crate::model::launch_dir(&spec.cwd));
        cmd.env_remove("PATCHBAY_PROFILE_TOKEN");
        if let Some(token) = crate::profiles::launch_token(&spec.command)? {
            cmd.env("ANTHROPIC_AUTH_TOKEN", &token);
            cmd.env("PATCHBAY_PROFILE_TOKEN", token);
        }
        for (key, value) in crate::local_models::launch_env(&spec.command)
            .map_err(crate::profiles::CredentialError)?
        {
            cmd.env(key, value);
        }
        cmd.env("TERM", "xterm-256color");
        cmd.env("COLORTERM", "truecolor");
        // A terminal started from inside an agent session would otherwise inherit its token
        // and act as that agent; only `spec.env` (set by `inject`) may provide these.
        for key in crate::agent_bridge::BRIDGE_ENV {
            cmd.env_remove(key);
        }
        // A nested `tauri dev` would otherwise reuse this app's (occupied) Vite port.
        cmd.env_remove(crate::agent_hooks::AUTO_APPROVED_ENV);
        cmd.env_remove(DEV_PORT_ENV);
        for (k, v) in user_env(spec) {
            cmd.env(k, v);
        }
        if crate::opencode::is_launch(&spec.command) {
            let reporting = self
                .opencode_reporting
                .clone()
                .map_or_else(crate::opencode::Reporting::deploy, Ok)
                .context("Cannot prepare OpenCode's status reporting")?;
            for (key, value) in crate::opencode::launch_env(spec, &reporting)
                .map_err(crate::profiles::CredentialError)?
            {
                cmd.env(key, value);
            }
        }
        // A helper launched from another Patchbay terminal can inherit its transport.
        // Clear it even when allocating this session's private status directory failed.
        for key in REPORTER_ENV {
            cmd.env(key, "");
        }
        if let Some(status) = self.status_file(generation) {
            cmd.env(STATUS_ENV, status);
        }
        let provider = spec
            .env
            .get(crate::agent_hooks::PROVIDER_ENV)
            .cloned()
            .or_else(|| crate::context::command_provider(&spec.command).map(|a| a.name().into()))
            .unwrap_or_default();
        // Only agents report, so only they get a journal. It lives in the private status
        // folder, whose permissions it inherits.
        let mut journal_dir = None;
        if !provider.is_empty()
            && let Some(dir) = self.report_dir(generation)
            && std::fs::create_dir(&dir).is_ok()
        {
            cmd.env(crate::agent_hooks::JOURNAL_ENV, &dir);
            cmd.env(crate::agent_hooks::SESSION_ENV, &spec.id);
            cmd.env(crate::agent_hooks::GENERATION_ENV, generation.to_string());
            cmd.env(crate::agent_hooks::PROVIDER_ENV, &provider);
            journal_dir = Some(dir);
        }

        // Muse scrubs `PATCHBAY_*` env vars before spawning hooks; place a spawning barrier
        // before launching the PTY so early hooks wait until `<pid>.json` is committed.
        let is_muse = provider == crate::adapters::Adapter::Muse.name();
        let secret_guard = spec
            .env
            .get(crate::agent_hooks::SECRET_GUARD_ENV)
            .map(String::as_str)
            == Some("1");
        let read_only_lead = spec
            .env
            .get(crate::agent_hooks::READ_ONLY_LEAD_ENV)
            .map(String::as_str)
            == Some("1");
        let muse_launches = if is_muse {
            match self
                .muse_launches_dir
                .clone()
                .map_or_else(crate::agent_hooks::muse::launches_dir, Ok)
                .and_then(|dir| {
                    let guard = crate::agent_hooks::muse::begin_spawn(&dir)?;
                    Ok((dir, guard))
                }) {
                Ok(ready) => Some(ready),
                Err(err) if secret_guard || read_only_lead => {
                    return Err(err.context("Cannot prepare Muse guard launch registry"));
                }
                Err(_) => None,
            }
        } else {
            None
        };

        before_spawn()?;
        let mut child = pair.slave.spawn_command(cmd).map_err(NoProcess)?;
        let muse_launch = if let Some((launches_dir, spawning_guard)) = muse_launches {
            let registered = (|| -> Result<MuseLaunch> {
                let pid = child
                    .process_id()
                    .ok_or_else(|| anyhow!("Muse PTY process has no PID"))?;
                let start_time = crate::agent_hooks::muse::process_start_time(pid)
                    .ok_or_else(|| anyhow!("Cannot read Muse PTY process start time"))?;
                let launch_id = uuid::Uuid::new_v4().to_string();
                let record = crate::agent_hooks::muse::LaunchRecord {
                    launch_id: launch_id.clone(),
                    pid,
                    start_time,
                    session: spec.id.clone(),
                    generation,
                    provider: provider.clone(),
                    report_dir: journal_dir,
                    secret_guard,
                    read_only_lead,
                    component: spec.env.get(crate::context::COMPONENT_ENV).cloned(),
                    bridge_endpoint: spec
                        .env
                        .get(crate::agent_bridge::ENDPOINT_ENV)
                        .map(PathBuf::from),
                    bridge_token: spec.env.get(crate::agent_bridge::TOKEN_ENV).cloned(),
                };
                crate::agent_hooks::muse::register_launch(&launches_dir, &record)?;
                Ok(MuseLaunch {
                    dir: launches_dir,
                    pid,
                    launch_id,
                })
            })();
            match registered {
                Ok(launch) => {
                    // Release the barrier only after `<pid>.json` is atomically in place.
                    drop(spawning_guard);
                    Some(launch)
                }
                Err(err) if secret_guard || read_only_lead => {
                    // Never allow a guarded Muse session to run without its launch record.
                    let mut process = Process {
                        pid: child.process_id(),
                        killer: child.clone_killer(),
                        reap_workers: true,
                        muse_launch: None,
                    };
                    process.force_kill();
                    let _ = child.kill();
                    let exited = child.wait().is_ok();
                    drop(spawning_guard);
                    let err = err.context("Cannot register Muse secret guard launch record");
                    return Err(if exited { NoProcess(err).into() } else { err });
                }
                Err(_) => {
                    drop(spawning_guard);
                    None
                }
            }
        } else {
            None
        };
        drop(pair.slave);
        let reader = pair.master.try_clone_reader()?;
        let writer = pair.master.take_writer()?;
        Ok((pair.master, child, reader, writer, muse_launch))
    }

    /// Snapshot retained bytes, including output from completed sessions.
    ///
    /// # Panics
    /// Panics if an internal lock is poisoned.
    #[must_use]
    pub fn snapshot(&self, id: &str) -> Option<Snapshot> {
        self.snapshot_with(id, usize::MAX)
    }

    /// Like `snapshot`, but keeping at most the last `limit` bytes of output
    /// (`0` for lifecycle state only), so listings don't copy whole backlogs.
    ///
    /// # Panics
    /// Panics if an internal lock is poisoned.
    #[must_use]
    pub fn snapshot_with(&self, id: &str, limit: usize) -> Option<Snapshot> {
        self.snapshot_parts(id, limit, true)
    }

    /// Lifecycle, activity and latest reply identity, without output or reply text.
    ///
    /// # Panics
    /// Panics if an internal lock is poisoned.
    #[must_use]
    pub fn summary(&self, id: &str) -> Option<Snapshot> {
        self.snapshot_parts(id, 0, false)
    }

    fn snapshot_parts(&self, id: &str, limit: usize, include_replies: bool) -> Option<Snapshot> {
        let backlogs = self.backlogs.lock().unwrap();
        let mut backlog = backlogs.get(id)?.lock().unwrap();
        let status = backlog.tracker.status(now_ms());
        let skip = backlog.data.len().saturating_sub(limit);
        Some(Snapshot {
            chat_startup: backlog.tracker.chat_startup(),
            launch_directory: backlog.launch.as_ref().map(|spec| spec.cwd.clone()),
            truncated: backlog.end > backlog.data.len() as u64,
            data: backlog.data.iter().skip(skip).copied().collect(),
            end: backlog.end,
            generation: backlog.generation,
            running: backlog.running,
            exit_code: backlog.exit_code,
            started_ms: backlog.started_ms,
            exited_ms: backlog.exited_ms,
            status,
            activity: backlog.tracker.activity(),
            progress: backlog.tracker.progress(),
            last_reply: backlog.tracker.last_reply(),
            replies: if include_replies {
                backlog.tracker.replies()
            } else {
                Vec::new()
            },
            notice: backlog.notice.clone(),
        })
    }

    /// # Panics
    /// Panics if an internal lock is poisoned.
    #[must_use]
    pub fn is_running(&self, id: &str) -> bool {
        self.sessions.lock().unwrap().contains_key(id)
    }

    /// Readiness belongs to the launched configuration, so graph actions must
    /// not reuse it after a command, folder or readiness gate has changed.
    #[must_use]
    pub fn launch_matches(&self, spec: &SessionSpec) -> bool {
        let backlogs = self.backlogs.lock().unwrap();
        let Some(backlog) = backlogs.get(&spec.id) else {
            return false;
        };
        let backlog = backlog.lock().unwrap();
        backlog.launch.as_ref().is_some_and(|launch| {
            launch.command == spec.command
                && launch.purpose == spec.purpose
                && launch.cwd == spec.cwd
                && launch.service == spec.service
                && launch
                    .ready_when
                    .trim()
                    .eq_ignore_ascii_case(spec.ready_when.trim())
        })
    }

    /// # Errors
    /// Fails if the session is not running or the write fails.
    ///
    /// # Panics
    /// Panics if an internal lock is poisoned.
    pub fn write(&self, id: &str, data: &[u8]) -> Result<()> {
        self.write_checked(id, None, data)
    }

    /// Write a chat message only to the captured process incarnation.
    ///
    /// # Errors
    /// Fails when that process ended, restarted or could not accept the write.
    /// # Panics
    /// Panics if an internal lock is poisoned.
    pub fn write_generation(&self, id: &str, generation: u64, data: &[u8]) -> Result<()> {
        self.write_checked(id, Some(generation), data)
    }

    /// Interrupt the captured process incarnation's turn with Esc, on the user's behalf.
    /// Returns whether the provider may have put the interrupted prompt back in its input.
    ///
    /// # Errors
    /// Fails when that process ended or restarted, when its agent's hooks don't report its
    /// turns (so the interrupt couldn't be confirmed), or when the write fails.
    /// # Panics
    /// Panics if an internal lock is poisoned.
    pub fn interrupt_generation(&self, id: &str, generation: u64) -> Result<bool> {
        let opencode = self
            .backlogs
            .lock()
            .unwrap()
            .get(id)
            .is_some_and(|backlog| {
                backlog
                    .lock()
                    .unwrap()
                    .launch
                    .as_ref()
                    .is_some_and(|spec| crate::opencode::is_launch(&spec.command))
            });
        let restored = self.write_tracked(id, Some(generation), b"\x1b", true)?;
        if opencode {
            // OpenCode asks for a second Esc, and reads two in one write as another key.
            std::thread::sleep(OPENCODE_ESC_DELAY);
            self.write_tracked(id, Some(generation), b"\x1b", true)?;
        }
        Ok(restored)
    }

    fn write_checked(&self, id: &str, generation: Option<u64>, data: &[u8]) -> Result<()> {
        self.write_tracked(id, generation, data, false).map(|_| ())
    }

    fn write_tracked(
        &self,
        id: &str,
        generation: Option<u64>,
        data: &[u8],
        interrupt: bool,
    ) -> Result<bool> {
        let (run, writer) = {
            let sessions = self.sessions.lock().unwrap();
            let session = sessions
                .get(id)
                .ok_or_else(|| anyhow!("{id} is not running"))?;
            anyhow::ensure!(
                generation.is_none_or(|g| g == session.generation),
                "The session generation changed"
            );
            (session.generation, Arc::clone(&session.writer))
        };
        // Serialize this terminal's writes without blocking typing or lifecycle work in others.
        let start = std::time::Instant::now();
        let mut writer = loop {
            if let Ok(w) = writer.try_lock() {
                break w;
            }
            anyhow::ensure!(
                start.elapsed() < std::time::Duration::from_secs(2),
                INPUT_STALLED
            );
            std::thread::sleep(std::time::Duration::from_millis(10));
        };
        anyhow::ensure!(
            self.sessions
                .lock()
                .unwrap()
                .get(id)
                .is_some_and(|s| s.generation == run),
            "The session generation changed"
        );
        // Before writing, so the echo isn't taken for activity.
        let backlog = self.backlogs.lock().unwrap().get(id).cloned();
        if let Some(backlog) = &backlog {
            let mut backlog = backlog.lock().unwrap();
            anyhow::ensure!(backlog.generation == run, "The session generation changed");
            if interrupt {
                anyhow::ensure!(
                    backlog.tracker.interruptible(),
                    "This agent doesn't report its turns; interrupt it in its terminal"
                );
            } else {
                backlog.tracker.on_input(data, now_ms());
            }
        } else {
            anyhow::ensure!(!interrupt, "{id} is not running");
        }
        writer.write_all(data)?;
        writer.flush()?;
        // Only an Esc that reached the process ends its turn.
        let mut restored = false;
        if interrupt && let Some(backlog) = backlog {
            let mut backlog = backlog.lock().unwrap();
            if backlog.generation == run {
                restored = backlog.tracker.on_interrupt(now_ms());
            }
        }
        Ok(restored)
    }

    /// Remember the size for future sessions and resize the live one, if any.
    ///
    /// # Errors
    /// Fails if the PTY cannot be resized.
    ///
    /// # Panics
    /// Panics if an internal lock is poisoned.
    pub fn resize(&self, id: &str, cols: u16, rows: u16) -> Result<()> {
        self.sizes
            .lock()
            .unwrap()
            .insert(id.to_string(), (cols, rows));
        if let Some(s) = self.sessions.lock().unwrap().get(id) {
            s.master.resize(pty_size((cols, rows)))?;
        }
        Ok(())
    }

    /// Run the stop command of each listed run that has one, at most once per run, before
    /// the caller signals them; `together` runs them all at once, otherwise one after another
    /// in order. All of them share `deadline`. A stop command reaches what
    /// outlives the terminal's process, such as detached containers. The run is marked stopped
    /// first, so its process exiting meanwhile counts as a stop and a start doesn't reuse it.
    /// A run whose stop command another caller is running is waited for.
    fn run_stop_commands(&self, runs: &[(String, u64)], together: bool, deadline: Instant) {
        let mut jobs = Vec::new();
        let mut waits = Vec::new();
        for (id, generation) in runs {
            let Some(backlog) = self.backlogs.lock().unwrap().get(id).cloned() else {
                continue;
            };
            let mut b = backlog.lock().unwrap();
            if b.generation != *generation {
                continue;
            }
            match b.stop_state {
                StopState::Done => {}
                StopState::Running => {
                    drop(b);
                    waits.push((*generation, backlog));
                }
                StopState::Pending => {
                    let Some(spec) = b
                        .launch
                        .as_ref()
                        .filter(|l| !l.stop_command.trim().is_empty())
                        .cloned()
                    else {
                        continue;
                    };
                    b.stop_state = StopState::Running;
                    if b.running {
                        b.tracker.on_stop();
                    }
                    drop(b);
                    jobs.push((id.clone(), *generation, spec, backlog));
                }
            }
        }
        let run =
            |(id, generation, spec, backlog): &(String, u64, SessionSpec, Arc<Mutex<Backlog>>)| {
                let data =
                    run_stop_command(spec, deadline.saturating_duration_since(Instant::now()));
                let seq = {
                    let mut backlog = backlog.lock().unwrap();
                    backlog.stop_state = StopState::Done;
                    if backlog.generation != *generation {
                        return;
                    }
                    backlog.append(&data)
                };
                let sink = self
                    .watched
                    .lock()
                    .unwrap()
                    .get(generation)
                    .map(|w| w.sink.clone());
                if let Some(sink) = sink {
                    sink.emit(TerminalEvent::Output {
                        session_id: id.clone(),
                        generation: *generation,
                        seq,
                        data,
                    });
                }
            };
        if together {
            std::thread::scope(|scope| {
                for job in &jobs {
                    scope.spawn(|| run(job));
                }
            });
        } else {
            jobs.iter().for_each(run);
        }
        // Another caller's stop command must finish before this one hangs up or restarts.
        let wait_deadline = deadline + Duration::from_secs(5);
        for (generation, backlog) in waits {
            while Instant::now() < wait_deadline {
                let b = backlog.lock().unwrap();
                if b.generation != generation || b.stop_state != StopState::Running {
                    break;
                }
                drop(b);
                std::thread::sleep(Duration::from_millis(20));
            }
        }
    }

    /// Run the listed runs' stop commands in order, one at a time, ahead of stopping them,
    /// so a caller can do it without holding locks that launches need. They share one
    /// [`STOP_COMMAND_GRACE`]. A later stop of these runs doesn't run them again.
    ///
    /// # Panics
    /// Panics if an internal lock is poisoned.
    pub fn prepare_stop(&self, runs: &[(String, u64)]) {
        self.prepare_stop_until(runs, Instant::now() + STOP_COMMAND_GRACE);
    }

    /// Like [`Self::prepare_stop`], sharing `deadline` with earlier stop commands of the
    /// same request.
    ///
    /// # Panics
    /// Panics if an internal lock is poisoned.
    pub fn prepare_stop_until(&self, runs: &[(String, u64)], deadline: Instant) {
        self.run_stop_commands(runs, false, deadline);
    }

    /// Like [`Self::prepare_stop`], running all of them at once.
    ///
    /// # Panics
    /// Panics if an internal lock is poisoned.
    pub fn run_stop_commands_together(&self, runs: &[(String, u64)]) {
        self.run_stop_commands(runs, true, Instant::now() + STOP_COMMAND_GRACE);
    }

    /// Adopt `spec`'s stop command for its running session, so an edit made while it runs
    /// applies to the next stop without a restart.
    ///
    /// # Panics
    /// Panics if an internal lock is poisoned.
    pub fn refresh_stop_command(&self, spec: &SessionSpec) {
        let Some(backlog) = self.backlogs.lock().unwrap().get(&spec.id).cloned() else {
            return;
        };
        let mut backlog = backlog.lock().unwrap();
        if backlog.running
            && backlog.stop_state == StopState::Pending
            && let Some(launch) = backlog.launch.as_mut()
        {
            launch.stop_command.clone_from(&spec.stop_command);
        }
    }

    /// The current run of each of `ids`, also when it has exited if `exited`, ready for
    /// [`Self::prepare_stop`]. An exited run's stop command still reaches what it left behind.
    ///
    /// # Panics
    /// Panics if an internal lock is poisoned.
    #[must_use]
    pub fn current_runs(&self, ids: &[String], exited: bool) -> Vec<(String, u64)> {
        let backlogs = self.backlogs.lock().unwrap();
        ids.iter()
            .filter_map(|id| {
                let backlog = backlogs.get(id)?.lock().unwrap();
                (exited || backlog.running).then(|| (id.clone(), backlog.generation))
            })
            .collect()
    }

    /// Whether stopping this run would still have to run or wait for its stop command.
    ///
    /// # Panics
    /// Panics if an internal lock is poisoned.
    #[must_use]
    pub fn stop_command_pending(&self, id: &str, generation: u64) -> bool {
        let Some(backlog) = self.backlogs.lock().unwrap().get(id).cloned() else {
            return false;
        };
        let b = backlog.lock().unwrap();
        b.generation == generation
            && match b.stop_state {
                StopState::Done => false,
                StopState::Running => true,
                StopState::Pending => b
                    .launch
                    .as_ref()
                    .is_some_and(|l| !l.stop_command.trim().is_empty()),
            }
    }

    /// # Panics
    /// Panics if an internal lock is poisoned.
    pub fn kill(&self, id: &str) {
        let generation = {
            let mut sessions = self.sessions.lock().unwrap();
            let Some(s) = sessions.get_mut(id) else {
                return;
            };
            s.process.hang_up();
            s.generation
        };
        let backlog = self.backlogs.lock().unwrap().get(id).cloned();
        if let Some(backlog) = backlog {
            let mut backlog = backlog.lock().unwrap();
            if backlog.generation == generation {
                backlog.tracker.on_stop();
            }
        }
    }

    /// Stop this particular run, escalating after the grace period. A newer
    /// run with the same id is never signalled. Wait for both the process and
    /// its final terminal lifecycle update before allowing an immediate restart.
    ///
    /// A failed worker cleanup is reported once; stopping again succeeds, since
    /// nothing more can be done about workers that survive a force-kill.
    ///
    /// # Errors
    /// Fails if the run has not finished stopping within the bounded grace periods.
    ///
    /// # Panics
    /// Panics if an internal lock is poisoned.
    pub fn stop_generation(&self, id: &str, generation: u64) -> Result<()> {
        self.stop_generation_until(id, generation, Instant::now() + STOP_COMMAND_GRACE)
    }

    /// [`Self::stop_generation`], with its stop command ending by `deadline`, which one
    /// request's stops share.
    ///
    /// # Errors
    /// As [`Self::stop_generation`].
    ///
    /// # Panics
    /// Panics if an internal lock is poisoned.
    pub fn stop_generation_until(
        &self,
        id: &str,
        generation: u64,
        deadline: Instant,
    ) -> Result<()> {
        self.prepare_stop_until(&[(id.to_string(), generation)], deadline);
        {
            let mut sessions = self.sessions.lock().unwrap();
            if let Some(session) = sessions.get_mut(id).filter(|s| s.generation == generation) {
                session.process.hang_up();
                if let Some(backlog) = self.backlogs.lock().unwrap().get(id) {
                    backlog.lock().unwrap().tracker.on_stop();
                }
            }
        }
        let deadline = Instant::now() + RESET_GRACE;
        let final_deadline = deadline + RESET_GRACE;
        let mut forced = false;
        loop {
            let process_running = {
                let mut sessions = self.sessions.lock().unwrap();
                if let Some(session) = sessions.get_mut(id).filter(|s| s.generation == generation) {
                    if !forced && Instant::now() >= deadline {
                        session.process.force_kill();
                        forced = true;
                    }
                    true
                } else {
                    false
                }
            };
            let (terminal_running, cleanup_error) =
                self.backlogs
                    .lock()
                    .unwrap()
                    .get(id)
                    .map_or((false, None), |backlog| {
                        let mut backlog = backlog.lock().unwrap();
                        if backlog.generation == generation {
                            let running = backlog.running;
                            let error = if running {
                                None
                            } else {
                                backlog.cleanup_error.take()
                            };
                            (running, error)
                        } else {
                            (false, None)
                        }
                    });
            if !process_running && !terminal_running {
                if let Some(error) = cleanup_error {
                    bail!("Terminal {id}: {error}");
                }
                return Ok(());
            }
            if Instant::now() >= final_deadline {
                bail!("Terminal {id} did not finish stopping after hangup and force-kill");
            }
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    /// Record that a window showed the session to the user. Returns the status
    /// event to broadcast so every window agrees, or `None` for an unknown id.
    ///
    /// # Panics
    /// Panics if an internal lock is poisoned.
    #[must_use]
    pub fn mark_seen(&self, id: &str) -> Option<TerminalEvent> {
        let backlog = self.backlogs.lock().unwrap().get(id).cloned()?;
        let mut backlog = backlog.lock().unwrap();
        let now = now_ms();
        backlog.tracker.on_seen(now);
        let status = backlog.tracker.changed(now)?;
        Some(TerminalEvent::Status {
            chat_startup: backlog.tracker.chat_startup(),
            session_id: id.to_string(),
            generation: backlog.generation,
            status,
        })
    }

    /// Explicitly stop work, retaining snapshots for reconnect and recovery.
    ///
    /// # Panics
    /// Panics if an internal lock is poisoned.
    pub fn stop(&self, id: &str) {
        let Some(generation) = self.sessions.lock().unwrap().get(id).map(|s| s.generation) else {
            return;
        };
        self.prepare_stop(&[(id.to_string(), generation)]);
        // A run started while the stop command ran is not this stop's to signal.
        {
            let mut sessions = self.sessions.lock().unwrap();
            let Some(session) = sessions.get_mut(id).filter(|s| s.generation == generation) else {
                return;
            };
            session.process.hang_up();
        }
        let backlog = self.backlogs.lock().unwrap().get(id).cloned();
        if let Some(backlog) = backlog {
            let mut backlog = backlog.lock().unwrap();
            if backlog.generation == generation {
                backlog.tracker.on_stop();
            }
        }
        let deadline = Instant::now() + RESET_GRACE;
        while self.is_running(id) && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(10));
        }
        if let Some(session) = self.sessions.lock().unwrap().get_mut(id)
            && session.generation == generation
        {
            session.process.force_kill();
        }
    }
    /// Whether any session is running or starting.
    ///
    /// # Panics
    /// Panics if an internal lock is poisoned.
    #[must_use]
    pub fn has_running(&self) -> bool {
        !self.sessions.lock().unwrap().is_empty() || !self.starting.lock().unwrap().is_empty()
    }

    /// Signal one batch while the service excludes launches. Release the
    /// sessions lock before updating status so terminal input stays responsive.
    pub(crate) fn begin_stop_all(&self) -> Vec<(String, u64)> {
        self.begin_stop(|_| true)
    }

    /// Like [`Self::begin_stop_all`], for the running sessions `matches` selects.
    pub(crate) fn begin_stop(&self, matches: impl Fn(&str) -> bool) -> Vec<(String, u64)> {
        let selected: Vec<_> = {
            let sessions = self.sessions.lock().unwrap();
            sessions
                .iter()
                .filter(|(id, _)| matches(id))
                .map(|(id, session)| (id.clone(), session.generation))
                .collect()
        };
        // Stop commands run without the sessions lock, all at once.
        self.run_stop_commands_together(&selected);
        // A run that exited meanwhile (its stop command can end it) stays in the batch, so
        // its final lifecycle update and cleanup failure are still awaited and reported.
        let hung_up: Vec<_> = {
            let mut sessions = self.sessions.lock().unwrap();
            selected
                .iter()
                .filter(|(id, generation)| {
                    sessions.get_mut(id).is_some_and(|session| {
                        session.generation == *generation && {
                            session.process.hang_up();
                            true
                        }
                    })
                })
                .cloned()
                .collect()
        };
        let runs = selected;
        let backlogs: Vec<_> = {
            let backlogs = self.backlogs.lock().unwrap();
            hung_up
                .iter()
                .filter_map(|(id, generation)| backlogs.get(id).map(|b| (b.clone(), *generation)))
                .collect()
        };
        for (backlog, generation) in backlogs {
            let mut backlog = backlog.lock().unwrap();
            if backlog.generation == generation {
                backlog.tracker.on_stop();
            }
        }
        runs
    }

    pub(crate) fn finish_stop_all(&self, runs: &[(String, u64)]) -> Result<()> {
        let deadline = Instant::now() + RESET_GRACE;
        let final_deadline = deadline + RESET_GRACE;
        let mut forced = false;
        loop {
            // Include the final lifecycle update so an immediate restart sees
            // ended snapshots. Never signal a newer generation of the same id.
            let running = runs.iter().any(|(id, generation)| {
                self.snapshot_with(id, 0)
                    .is_some_and(|s| s.generation == *generation && s.running)
            });
            let process_running = {
                let sessions = self.sessions.lock().unwrap();
                runs.iter().any(|(id, generation)| {
                    sessions
                        .get(id)
                        .is_some_and(|s| s.generation == *generation)
                })
            };
            if !running && !process_running {
                let mut failures = Vec::new();
                let backlogs = self.backlogs.lock().unwrap();
                for (id, generation) in runs {
                    if let Some(backlog) = backlogs.get(id) {
                        let mut backlog = backlog.lock().unwrap();
                        if backlog.generation == *generation
                            && let Some(error) = backlog.cleanup_error.take()
                        {
                            failures.push(format!("Terminal {id}: {error}"));
                        }
                    }
                }
                anyhow::ensure!(failures.is_empty(), "{}", failures.join("; "));
                return Ok(());
            }
            if Instant::now() >= final_deadline {
                bail!("Sessions did not finish stopping after hangup and force-kill");
            }
            if !forced && Instant::now() >= deadline {
                let mut sessions = self.sessions.lock().unwrap();
                for (id, generation) in runs {
                    if let Some(session) = sessions.get_mut(id)
                        && session.generation == *generation
                    {
                        session.process.force_kill();
                    }
                }
                forced = true;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
    }
    /// Drop a stopped session's retained output.
    ///
    /// # Panics
    /// Panics if an internal lock is poisoned.
    pub fn forget(&self, id: &str) {
        if !self.is_running(id) {
            self.backlogs.lock().unwrap().remove(id);
        }
    }

    /// Explicit test/reset operation: kill every session and forget retained output.
    /// Normal project switching and desktop quit never use this. Blocks for up to about twice
    /// [`RESET_GRACE`]: processes still alive after the grace period are
    /// force-killed with their process group, so they can't keep ports or files
    /// the next project needs. Returns the last generation issued: every event
    /// from a session started before the reset has a generation at or below it.
    ///
    /// # Panics
    /// Panics if an internal lock is poisoned.
    pub fn reset(&self) -> u64 {
        let floor = {
            let mut sessions = self.sessions.lock().unwrap();
            self.starting.lock().unwrap().clear();
            let mut orphans = self.orphans.lock().unwrap();
            for (_, mut s) in sessions.drain() {
                s.process.hang_up();
                orphans.insert(s.generation, s.process);
            }
            for generation in self.watched.lock().unwrap().drain().map(|(g, _)| g) {
                remove_status_file(self.status_file(generation).as_deref());
            }
            self.backlogs.lock().unwrap().clear();
            *self.generation.lock().unwrap()
        };
        if !self.wait_for_orphans(RESET_GRACE) {
            for process in self.orphans.lock().unwrap().values_mut() {
                process.force_kill();
            }
            self.wait_for_orphans(RESET_GRACE);
        }
        floor
    }

    /// Whether every orphan exited within `timeout`.
    fn wait_for_orphans(&self, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        loop {
            if self.orphans.lock().unwrap().is_empty() {
                return true;
            }
            if Instant::now() >= deadline {
                return false;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn the_last_line_skips_bashs_logout() {
        assert_eq!(
            last_line(b"lookup failed\r\nlogout\r\n").as_deref(),
            Some("lookup failed")
        );
        assert_eq!(last_line(b"logout\r\n"), None);
    }

    #[derive(Default)]
    struct Collect(Mutex<Vec<TerminalEvent>>);
    impl EventSink for Collect {
        fn emit(&self, e: TerminalEvent) {
            self.0.lock().unwrap().push(e);
        }
    }

    impl Collect {
        fn wait_for_exit(&self) -> i32 {
            for _ in 0..400 {
                if let Some(code) = self.exit_code() {
                    return code;
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            panic!("Timed out waiting for terminal exit");
        }

        fn exit_code(&self) -> Option<i32> {
            self.0.lock().unwrap().iter().find_map(|e| match e {
                TerminalEvent::Exited { exit_code, .. } => Some(*exit_code),
                _ => None,
            })
        }

        fn output(&self) -> String {
            let bytes: Vec<u8> = self
                .0
                .lock()
                .unwrap()
                .iter()
                .filter_map(|e| match e {
                    TerminalEvent::Output { data, .. } => Some(data.clone()),
                    _ => None,
                })
                .flatten()
                .collect();
            String::from_utf8_lossy(&bytes).into_owned()
        }
    }

    #[test]
    fn blocked_write_does_not_block_other_terminals() {
        struct BlockedWriter {
            entered: std::sync::mpsc::Sender<()>,
            release: std::sync::mpsc::Receiver<()>,
        }
        impl Write for BlockedWriter {
            fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
                self.entered.send(()).unwrap();
                self.release.recv_timeout(Duration::from_secs(5)).unwrap();
                Ok(data.len())
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }
        let pty = Arc::new(PtyManager::new());
        for id in ["slow", "fast"] {
            let spec: SessionSpec = serde_json::from_value(serde_json::json!({
                "id": id, "command": "cat", "cwd": std::env::temp_dir(),
                "env": {}, "ready_when": "", "service": false, "notice": null, "dirs": []
            }))
            .unwrap();
            pty.spawn(spec, Arc::new(Collect::default())).unwrap();
        }
        let (entered_tx, entered_rx) = std::sync::mpsc::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let original = {
            let mut sessions = pty.sessions.lock().unwrap();
            std::mem::replace(
                &mut sessions.get_mut("slow").unwrap().writer,
                Arc::new(Mutex::new(Box::new(BlockedWriter {
                    entered: entered_tx,
                    release: release_rx,
                }))),
            )
        };
        let slow = {
            let pty = pty.clone();
            std::thread::spawn(move || pty.write("slow", b"long paste"))
        };
        entered_rx.recv_timeout(Duration::from_secs(2)).unwrap();
        let (done_tx, done_rx) = std::sync::mpsc::channel();
        let fast = {
            let pty = pty.clone();
            std::thread::spawn(move || done_tx.send(pty.write("fast", b"typing\n")).unwrap())
        };
        let result = done_rx.recv_timeout(Duration::from_secs(2));
        assert_eq!(
            pty.write("slow", b"again").unwrap_err().to_string(),
            INPUT_STALLED
        );
        release_tx.send(()).unwrap();
        slow.join().unwrap().unwrap();
        fast.join().unwrap();
        pty.kill("slow");
        pty.kill("fast");
        drop(original);
        result
            .expect("another terminal's input waited for the blocked paste")
            .unwrap();
    }

    #[test]
    fn bulk_stop_reports_unfinished_lifecycle_and_cleanup_failures() {
        let pty = PtyManager::new();
        let backlog = Arc::new(Mutex::new(Backlog {
            generation: 1,
            running: true,
            ..Backlog::default()
        }));
        pty.backlogs
            .lock()
            .unwrap()
            .insert("stuck".into(), backlog.clone());
        let runs = vec![("stuck".into(), 1)];
        let error = pty.finish_stop_all(&runs).unwrap_err();
        assert!(error.to_string().contains("did not finish stopping"));
        {
            let mut backlog = backlog.lock().unwrap();
            backlog.running = false;
            backlog.cleanup_error = Some("worker cleanup failed".into());
        }
        let error = pty.finish_stop_all(&runs).unwrap_err();
        assert!(error.to_string().contains("worker cleanup failed"));
        pty.finish_stop_all(&runs).unwrap();
        // A newer running incarnation is outside this batch.
        {
            let mut backlog = backlog.lock().unwrap();
            backlog.generation = 2;
            backlog.running = true;
        }
        pty.finish_stop_all(&runs).unwrap();
    }

    #[test]
    fn notice_precedes_process_output_in_backlog_and_events() {
        let pty = Arc::new(PtyManager::new());
        let sink = Arc::new(Collect::default());
        pty.spawn(
            SessionSpec {
                stop_command: String::new(),
                purpose: crate::pty::LaunchPurpose::Ordinary,
                resume_command: None,
                rerun_on_resume: false,
                owns_briefing: false,
                briefing_inlined: false,
                exclusive_cwd: false,
                manual: false,
                merge_source: None,
                id: "notice".into(),
                command: "printf process-output".into(),
                cwd: std::env::temp_dir(),
                env: BTreeMap::new(),
                notice: Some("Briefing is in $PATCHBAY_CONTEXT_FILE.".into()),
                dirs: Vec::new(),
                ready_when: String::new(),
                service: false,
            },
            sink.clone(),
        )
        .unwrap();
        assert_eq!(sink.wait_for_exit(), 0);
        let snapshot = pty.snapshot("notice").unwrap();
        let expected = "\x1b[2m[patchbay] Briefing is in $PATCHBAY_CONTEXT_FILE.\x1b[0m\r\n";
        assert!(snapshot.data.starts_with(expected.as_bytes()));
        assert!(String::from_utf8_lossy(&snapshot.data).contains("process-output"));
        assert_eq!(String::from_utf8_lossy(&snapshot.data), sink.output());
        let events = sink.0.lock().unwrap();
        let mut end = 0;
        for event in events.iter() {
            if let TerminalEvent::Output { seq, data, .. } = event {
                assert_eq!(*seq, end);
                if end == 0 {
                    assert_eq!(data, expected.as_bytes());
                }
                end += data.len() as u64;
            }
        }
        assert_eq!(end, snapshot.end);
        assert_eq!(
            snapshot.notice.as_deref(),
            Some("Briefing is in $PATCHBAY_CONTEXT_FILE.")
        );
        assert!(events.iter().any(|event| matches!(
            event,
            TerminalEvent::Started { notice: Some(n), .. } if n == "Briefing is in $PATCHBAY_CONTEXT_FILE."
        )));
    }

    #[test]
    fn runs_command_and_reports_exit() {
        let pty = Arc::new(PtyManager::new());
        let sink = Arc::new(Collect::default());
        pty.spawn(
            SessionSpec {
                stop_command: String::new(),
                purpose: crate::pty::LaunchPurpose::Ordinary,
                resume_command: None,
                rerun_on_resume: false,
                owns_briefing: false,
                briefing_inlined: false,
                exclusive_cwd: false,
                manual: false,
                merge_source: None,
                id: "c/t".into(),
                command: "echo $PB_TEST; exit 3".into(),
                cwd: std::env::temp_dir(),
                env: BTreeMap::from([("PB_TEST".into(), "hello".into())]),
                ready_when: String::new(),
                service: false,
                notice: None,
                dirs: Vec::new(),
            },
            sink.clone(),
        )
        .unwrap();

        assert_eq!(sink.wait_for_exit(), 3);
        assert!(sink.output().contains("hello"), "{}", sink.output());
        assert!(!pty.is_running("c/t"));
        let snapshot = pty.snapshot("c/t").unwrap();
        assert_eq!(String::from_utf8_lossy(&snapshot.data), sink.output());
        assert_eq!(snapshot.end, snapshot.data.len() as u64);
        assert!(!snapshot.running);
        assert_eq!(snapshot.exit_code, Some(3));
        let exited = snapshot.exited_ms.unwrap();
        assert!(snapshot.started_ms > 0 && snapshot.started_ms <= exited);
        let events = sink.0.lock().unwrap();
        let mut end = 0;
        for event in events.iter() {
            if let TerminalEvent::Output { seq, data, .. } = event {
                assert_eq!(*seq, end);
                end += data.len() as u64;
            }
        }
        assert_eq!(snapshot.end, end);
    }

    #[test]
    fn profile_token_is_resolved_at_spawn_without_entering_the_session_spec() {
        let profile: crate::profiles::Profile = serde_json::from_value(serde_json::json!({
            "id": "fixture", "name": "Router", "executable": "/bin/sh", "configDir": "/tmp/isolated-profile",
            "model": "", "openRouter": true, "credentialEnv": "PATH"
        })).unwrap();
        let command = format!(
            "{} -c {}",
            crate::profiles::command(&profile).unwrap(),
            crate::context::quote_argument(
                "test -n \"$ANTHROPIC_AUTH_TOKEN\" && test -z \"$ANTHROPIC_API_KEY\" && test \"$CLAUDE_CONFIG_DIR\" = /tmp/isolated-profile"
            )
        );
        let spec = SessionSpec {
            stop_command: String::new(),
            id: "profile-test".into(),
            command,
            purpose: crate::pty::LaunchPurpose::Ordinary,
            resume_command: None,
            rerun_on_resume: false,
            owns_briefing: false,
            briefing_inlined: false,
            exclusive_cwd: false,
            manual: false,
            merge_source: None,
            cwd: std::env::temp_dir(),
            env: BTreeMap::new(),
            ready_when: String::new(),
            service: false,
            notice: None,
            dirs: Vec::new(),
        };
        assert!(
            !serde_json::to_string(&spec)
                .unwrap()
                .contains(&std::env::var("PATH").unwrap())
        );
        let pty = Arc::new(PtyManager::new());
        let sink = Arc::new(Collect::default());
        pty.spawn(spec, sink.clone()).unwrap();
        assert_eq!(sink.wait_for_exit(), 0);
    }

    fn stop_spec(id: &str, dir: &Path, command: &str, stop_command: &str) -> SessionSpec {
        SessionSpec {
            stop_command: stop_command.into(),
            purpose: crate::pty::LaunchPurpose::Ordinary,
            resume_command: None,
            rerun_on_resume: false,
            owns_briefing: false,
            briefing_inlined: false,
            exclusive_cwd: false,
            manual: false,
            merge_source: None,
            id: id.into(),
            command: command.into(),
            cwd: dir.to_path_buf(),
            env: BTreeMap::from([("PATCHBAY_INSTANCE".to_string(), "3".to_string())]),
            ready_when: String::new(),
            service: true,
            notice: None,
            dirs: vec![],
        }
    }

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "patchbay-stop-{name}-{}-{}",
            std::process::id(),
            now_ms()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn stop_runs_the_stop_command_once_with_the_session_folder_and_env_before_hangup() {
        let dir = scratch("once");
        let pty = Arc::new(PtyManager::new());
        let sink = Arc::new(Collect::default());
        pty.spawn_managed(
            stop_spec(
                "c/dev",
                &dir,
                "echo $$ > pid; exec sleep 30",
                "kill -0 \"$(cat pid)\" && echo \"alive $PATCHBAY_INSTANCE\" >> marker",
            ),
            sink.clone(),
        )
        .unwrap();
        for _ in 0..200 {
            if dir.join("pid").exists() {
                break;
            }
            std::thread::sleep(Duration::from_millis(25));
        }
        let generation = pty.snapshot_with("c/dev", 0).unwrap().generation;
        pty.stop_generation("c/dev", generation).unwrap();
        assert_eq!(
            std::fs::read_to_string(dir.join("marker")).unwrap(),
            "alive 3\n"
        );
        assert!(!pty.is_running("c/dev"));
        assert!(sink.output().contains("[patchbay] Stopping: kill -0"));
        // Stopping the same run again doesn't repeat its stop command.
        pty.stop_generation("c/dev", generation).unwrap();
        assert_eq!(
            std::fs::read_to_string(dir.join("marker")).unwrap(),
            "alive 3\n"
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn stopping_a_batch_runs_each_stop_command() {
        let dir = scratch("batch");
        let pty = Arc::new(PtyManager::new());
        let sink = Arc::new(Collect::default());
        for id in ["c/a", "c/b"] {
            let name = id.replace('/', "-");
            pty.spawn_managed(
                stop_spec(id, &dir, "exec sleep 30", &format!("touch {name}")),
                sink.clone(),
            )
            .unwrap();
        }
        let runs = pty.begin_stop(|id| id.starts_with("c/"));
        pty.finish_stop_all(&runs).unwrap();
        assert_eq!(runs.len(), 2);
        assert!(dir.join("c-a").exists() && dir.join("c-b").exists());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_run_ended_by_its_own_stop_command_counts_as_stopped_and_stays_in_the_batch() {
        let dir = scratch("self-exit");
        let pty = Arc::new(PtyManager::new());
        let sink = Arc::new(Collect::default());
        // Like `docker compose logs -f`, the process ends once its stop command runs.
        pty.spawn_managed(
            stop_spec(
                "c/dev",
                &dir,
                "while [ ! -e stopped ]; do sleep 0.05; done",
                "touch stopped; sleep 0.5",
            ),
            sink.clone(),
        )
        .unwrap();
        let runs = pty.begin_stop(|id| id == "c/dev");
        assert_eq!(runs.len(), 1);
        pty.finish_stop_all(&runs).unwrap();
        let snapshot = pty.snapshot_with("c/dev", 0).unwrap();
        assert!(!snapshot.running && snapshot.status.stopped);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_second_stop_waits_for_the_first_stop_command_before_hanging_up() {
        let dir = scratch("concurrent");
        let pty = Arc::new(PtyManager::new());
        let sink = Arc::new(Collect::default());
        pty.spawn_managed(
            stop_spec("c/dev", &dir, "exec sleep 30", "sleep 0.6; touch done"),
            sink.clone(),
        )
        .unwrap();
        let generation = pty.snapshot_with("c/dev", 0).unwrap().generation;
        let first = {
            let pty = pty.clone();
            std::thread::spawn(move || pty.stop_generation("c/dev", generation))
        };
        while !pty.stop_command_pending("c/dev", generation)
            || pty
                .snapshot_with("c/dev", 0)
                .is_some_and(|s| !s.status.stopped)
        {
            std::thread::sleep(Duration::from_millis(10));
        }
        // Marked stopped while its stop command runs, so a start won't reuse it.
        assert!(pty.is_running("c/dev"));
        pty.stop("c/dev");
        assert!(dir.join("done").exists());
        first.join().unwrap().unwrap();
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn an_exited_run_still_gets_its_stop_command_once() {
        let dir = scratch("exited");
        let pty = Arc::new(PtyManager::new());
        let sink = Arc::new(Collect::default());
        pty.spawn_managed(
            stop_spec("c/dev", &dir, "true", "echo x >> marker"),
            sink.clone(),
        )
        .unwrap();
        sink.wait_for_exit();
        let ids = vec!["c/dev".to_string()];
        assert!(pty.current_runs(&ids, false).is_empty());
        let runs = pty.current_runs(&ids, true);
        pty.prepare_stop(&runs);
        pty.prepare_stop(&runs);
        assert_eq!(std::fs::read_to_string(dir.join("marker")).unwrap(), "x\n");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_stop_command_keeps_output_written_before_a_child_held_its_pipe_open() {
        let dir = scratch("held");
        let shown = run_stop_command(
            &stop_spec("c/dev", &dir, "", "echo kept; sleep 5 &"),
            Duration::from_secs(10),
        );
        let shown = String::from_utf8_lossy(&shown);
        assert!(shown.contains("kept\r\n"), "{shown}");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn an_edited_stop_command_reuses_the_run_and_applies_to_its_next_stop() {
        let dir = scratch("edited");
        let pty = Arc::new(PtyManager::new());
        let sink = Arc::new(Collect::default());
        pty.spawn_managed(stop_spec("c/dev", &dir, "exec sleep 30", ""), sink.clone())
            .unwrap();
        let edited = stop_spec("c/dev", &dir, "exec sleep 30", "touch stopped");
        assert!(pty.launch_matches(&edited));
        pty.refresh_stop_command(&edited);
        pty.stop("c/dev");
        assert!(dir.join("stopped").exists());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_stop_command_runs_in_its_own_terminal() {
        let dir = scratch("tty");
        let shown = run_stop_command(
            &stop_spec("c/dev", &dir, "", "[ -t 0 ] && [ -t 1 ] && echo on-a-tty"),
            Duration::from_secs(10),
        );
        let shown = String::from_utf8_lossy(&shown);
        assert!(shown.contains("on-a-tty"), "{shown}");
        assert!(!shown.contains("exited with"), "{shown}");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_hung_stop_command_is_bounded_and_reported() {
        let dir = scratch("hung");
        let started = Instant::now();
        let shown = run_stop_command(
            &stop_spec("c/dev", &dir, "", "echo before; sleep 20"),
            Duration::from_millis(300),
        );
        assert!(started.elapsed() < Duration::from_secs(5));
        let shown = String::from_utf8_lossy(&shown);
        assert!(shown.contains("still running after"), "{shown}");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn an_agent_that_exits_over_its_model_reports_the_rejection() {
        let pty = Arc::new(PtyManager::new());
        let dir = scratch("rejected");
        let agent = dir.join("agy");
        std::fs::write(
            &agent,
            "#!/bin/sh\necho \"error: invalid model selection: model $2 is not recognized\"\nexit 1\n",
        )
        .unwrap();
        std::fs::set_permissions(&agent, std::os::unix::fs::PermissionsExt::from_mode(0o755))
            .unwrap();
        let mut spec = stop_spec("c/agent", &dir, "", "");
        spec.command = crate::adapters::with_model(
            &crate::context::quote_argument(&agent.display().to_string()),
            crate::adapters::Adapter::Antigravity,
            "made-up",
        )
        .unwrap();
        pty.spawn(spec, Arc::new(Collect::default())).unwrap();
        let mut snapshot = None;
        for _ in 0..400 {
            snapshot = pty.snapshot("c/agent").filter(|s| !s.running);
            if snapshot.is_some() {
                break;
            }
            std::thread::sleep(Duration::from_millis(25));
        }
        assert_eq!(
            snapshot.unwrap().status.model_rejected.as_deref(),
            Some("error: invalid model selection: model made-up is not recognized")
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_failed_stop_command_reports_its_exit_code() {
        let dir = scratch("failed");
        let shown = run_stop_command(
            &stop_spec("c/dev", &dir, "", "echo nope >&2; exit 4"),
            Duration::from_secs(10),
        );
        let shown = String::from_utf8_lossy(&shown);
        assert!(shown.contains("nope\r\n"), "{shown}");
        assert!(shown.contains("exited with 4"), "{shown}");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn reports_status_from_the_status_file_and_output() {
        use crate::status::AgentState;
        let pty = Arc::new(PtyManager::new());
        let sink = Arc::new(Collect::default());
        pty.spawn(
            SessionSpec {
                stop_command: String::new(),
                purpose: crate::pty::LaunchPurpose::Ordinary,
                resume_command: None,
                rerun_on_resume: false,
                owns_briefing: false,
                briefing_inlined: false,
                exclusive_cwd: false,
                manual: false,
                merge_source: None,
                id: "c/agent".into(),
                command:
                    "printf 'needs-input\\n{\"message\":\"Allow?\"}' > \"$PATCHBAY_STATUS_FILE\"; \
                          echo 'Local: http://localhost:1/'; echo all set; read line"
                        .into(),
                cwd: std::env::temp_dir(),
                env: BTreeMap::new(),
                ready_when: "ALL SET".into(),
                service: true,
                notice: None,
                dirs: Vec::new(),
            },
            sink.clone(),
        )
        .unwrap();
        let mut last = None;
        for _ in 0..200 {
            last = sink.0.lock().unwrap().iter().rev().find_map(|e| match e {
                TerminalEvent::Status { status, .. } => Some(status.clone()),
                _ => None,
            });
            if last
                .as_ref()
                .is_some_and(|s| s.agent.is_some() && s.url.is_some())
            {
                break;
            }
            std::thread::sleep(Duration::from_millis(25));
        }
        let status = last.expect("a status event");
        let agent = status.agent.unwrap();
        assert_eq!(agent.state, AgentState::NeedsInput);
        assert_eq!(agent.message.as_deref(), Some("Allow?"));
        assert_eq!(status.url.as_deref(), Some("http://localhost:1/"));
        assert!(status.ready);
        assert!(pty.snapshot("c/agent").unwrap().status.agent.is_some());
        let file = pty
            .status_file(pty.snapshot("c/agent").unwrap().generation)
            .unwrap();
        assert!(file.exists());
        pty.write("c/agent", b"\n").unwrap();
        assert_eq!(sink.wait_for_exit(), 0);
        assert!(!file.exists());
    }

    #[test]
    fn reads_a_report_written_just_before_exit() {
        use crate::status::AgentState;
        let pty = Arc::new(PtyManager::new());
        let sink = Arc::new(Collect::default());
        pty.spawn(
            SessionSpec {
                stop_command: String::new(),
                purpose: crate::pty::LaunchPurpose::Ordinary,
                resume_command: None,
                rerun_on_resume: false,
                owns_briefing: false,
                briefing_inlined: false,
                exclusive_cwd: false,
                manual: false,
                merge_source: None,
                id: "c/agent".into(),
                command: "printf 'review\\n' > \"$PATCHBAY_STATUS_FILE\"".into(),
                cwd: std::env::temp_dir(),
                env: BTreeMap::new(),
                ready_when: String::new(),
                service: false,
                notice: None,
                dirs: Vec::new(),
            },
            sink.clone(),
        )
        .unwrap();
        assert_eq!(sink.wait_for_exit(), 0);
        let events = sink.0.lock().unwrap();
        let exited = events
            .iter()
            .position(|e| matches!(e, TerminalEvent::Exited { .. }))
            .unwrap();
        // The final status comes before the exit, and nothing after it.
        assert!(
            !events[exited..]
                .iter()
                .any(|e| matches!(e, TerminalEvent::Status { .. }))
        );
        let agent = events[..exited]
            .iter()
            .rev()
            .find_map(|e| match e {
                TerminalEvent::Status { status, .. } => status.agent.clone(),
                _ => None,
            })
            .expect("a status with the report");
        assert_eq!(agent.state, AgentState::Review);
    }

    #[test]
    fn reset_forgets_history_and_keeps_generations_unique() {
        let pty = Arc::new(PtyManager::new());
        let spec = |command: &str| SessionSpec {
            stop_command: String::new(),
            purpose: crate::pty::LaunchPurpose::Ordinary,
            resume_command: None,
            rerun_on_resume: false,
            owns_briefing: false,
            briefing_inlined: false,
            exclusive_cwd: false,
            manual: false,
            merge_source: None,
            id: "root/shell".into(),
            command: command.into(),
            cwd: std::env::temp_dir(),
            env: BTreeMap::new(),
            ready_when: String::new(),
            service: false,
            notice: None,
            dirs: Vec::new(),
        };
        let old = Arc::new(Collect::default());
        pty.spawn(spec("sleep 5"), old.clone()).unwrap();
        let floor = pty.reset();
        assert_eq!(floor, 1);
        assert!(pty.snapshot("root/shell").is_none());
        assert!(!pty.is_running("root/shell"));

        // The id is free immediately, and the old waiter must not evict the new session.
        let new = Arc::new(Collect::default());
        pty.spawn(spec("sleep 1"), new.clone()).unwrap();
        old.wait_for_exit();
        assert!(pty.is_running("root/shell"));
        assert_eq!(pty.snapshot("root/shell").unwrap().generation, 2);
        assert_eq!(new.wait_for_exit(), 0);
    }

    #[test]
    fn reset_force_kills_processes_that_ignore_hangup() {
        let pty = Arc::new(PtyManager::new());
        let sink = Arc::new(Collect::default());
        pty.spawn(
            SessionSpec {
                stop_command: String::new(),
                purpose: crate::pty::LaunchPurpose::Ordinary,
                resume_command: None,
                rerun_on_resume: false,
                owns_briefing: false,
                briefing_inlined: false,
                exclusive_cwd: false,
                manual: false,
                merge_source: None,
                id: "stubborn".into(),
                command: "trap '' HUP; echo ready; sleep 30".into(),
                cwd: std::env::temp_dir(),
                env: BTreeMap::new(),
                ready_when: String::new(),
                service: false,
                notice: None,
                dirs: Vec::new(),
            },
            sink.clone(),
        )
        .unwrap();
        for _ in 0..400 {
            if sink.output().contains("ready") {
                break;
            }
            std::thread::sleep(Duration::from_millis(25));
        }
        let started = Instant::now();
        pty.reset();
        assert!(pty.orphans.lock().unwrap().is_empty());
        assert!(started.elapsed() < RESET_GRACE * 2 + Duration::from_millis(500));
        assert_ne!(sink.wait_for_exit(), 0);
    }

    #[test]
    fn respawn_resets_backlog_and_increments_generation() {
        let pty = Arc::new(PtyManager::new());
        assert!(pty.snapshot("restart").is_none());
        for (generation, text) in [(1, "first-output"), (2, "second-output")] {
            let sink = Arc::new(Collect::default());
            pty.spawn(
                SessionSpec {
                    stop_command: String::new(),
                    purpose: crate::pty::LaunchPurpose::Ordinary,
                    resume_command: None,
                    rerun_on_resume: false,
                    owns_briefing: false,
                    briefing_inlined: false,
                    exclusive_cwd: false,
                    manual: false,
                    merge_source: None,
                    id: "restart".into(),
                    command: format!("echo {text}"),
                    cwd: std::env::temp_dir(),
                    env: BTreeMap::new(),
                    ready_when: String::new(),
                    service: false,
                    notice: None,
                    dirs: Vec::new(),
                },
                sink.clone(),
            )
            .unwrap();
            assert_eq!(sink.wait_for_exit(), 0);
            let snapshot = pty.snapshot("restart").unwrap();
            assert_eq!(snapshot.generation, generation);
            assert_eq!(snapshot.end, snapshot.data.len() as u64);
            let output = String::from_utf8_lossy(&snapshot.data);
            assert!(output.contains(text));
            if generation == 2 {
                assert!(!output.contains("first-output"));
            }
        }
    }

    #[test]
    fn concurrent_starts_allow_only_one_running_session() {
        let pty = Arc::new(PtyManager::new());
        let barrier = Arc::new(std::sync::Barrier::new(2));
        let sink = Arc::new(Collect::default());
        let threads: Vec<_> = (0..2)
            .map(|_| {
                let pty = pty.clone();
                let barrier = barrier.clone();
                let sink = sink.clone();
                std::thread::spawn(move || {
                    barrier.wait();
                    pty.spawn(
                        SessionSpec {
                            stop_command: String::new(),
                            purpose: crate::pty::LaunchPurpose::Ordinary,
                            resume_command: None,
                            rerun_on_resume: false,
                            owns_briefing: false,
                            briefing_inlined: false,
                            exclusive_cwd: false,
                            manual: false,
                            merge_source: None,
                            id: "concurrent".into(),
                            command: "read line".into(),
                            cwd: std::env::temp_dir(),
                            env: BTreeMap::new(),
                            ready_when: String::new(),
                            service: false,
                            notice: None,
                            dirs: Vec::new(),
                        },
                        sink,
                    )
                    .is_ok()
                })
            })
            .collect();
        let successes = threads
            .into_iter()
            .map(|t| usize::from(t.join().unwrap()))
            .sum::<usize>();
        assert_eq!(successes, 1);
        assert!(pty.snapshot("concurrent").unwrap().running);
        pty.write("concurrent", b"done\n").unwrap();
        assert_eq!(sink.wait_for_exit(), 0);
        assert!(!pty.snapshot("concurrent").unwrap().running);
    }
    #[test]
    fn final_context_drain_does_not_block_the_shared_monitor() {
        let pty = Arc::new(PtyManager::new());
        let reader = Arc::new(Mutex::new(crate::agent_context::CodexReader::default()));
        pty.watched.lock().unwrap().insert(
            42,
            Watched {
                id: "exiting".into(),
                backlog: Arc::new(Mutex::new(Backlog::default())),
                sink: Arc::new(Collect::default()),
                status_file: None,
                journal: None,
                context_reader: reader.clone(),
                seen: None,
            },
        );
        let draining = reader.lock().unwrap();
        let (done, finished) = mpsc::channel();
        let monitor = std::thread::spawn(move || {
            pty.monitor_tick();
            done.send(()).unwrap();
        });
        let result = finished.recv_timeout(Duration::from_secs(1));
        drop(draining);
        monitor.join().unwrap();
        result.expect("a final context drain blocked the shared monitor");
    }

    #[test]
    fn exit_drains_codex_context_for_an_explicit_adapter_without_a_monitor_tick() {
        let root =
            std::env::temp_dir().join(format!("patchbay-exit-context-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(root.join("sessions")).unwrap();
        let script = root.join("my-agent.sh");
        std::fs::write(&script, r#"#!/bin/sh
printf '{"session":"context-final","generation":%s,"provider":"codex","sequence":1,"atMs":1,"event":"SessionStart","conversation":"12345678-conversation","source":"startup"}' "$PATCHBAY_REPORT_GENERATION" > "$PATCHBAY_REPORT_DIR/00000000000000000001.json"
cat > "$CODEX_HOME/sessions/rollout-12345678-conversation.jsonl" <<'JSON'
{"type":"session_meta","payload":{"id":"12345678-conversation"}}
{"timestamp":"2026-11-10T12:00:00Z","type":"event_msg","payload":{"type":"token_count","info":{"last_token_usage":{"total_tokens":25000},"model_context_window":100000}}}
{"timestamp":"2026-11-10T12:00:01Z","type":"compacted","payload":{"message":"summary"}}
JSON
"#).unwrap();
        let pty = Arc::new(PtyManager::new());
        // Deterministically exercise finalization before any periodic observation.
        pty.monitor_started.set(()).unwrap();
        let sink = Arc::new(Collect::default());
        let spec = serde_json::from_value(serde_json::json!({
            "id": "context-final",
            "command": format!("sh {}", crate::context::quote_argument(script.to_str().unwrap())),
            "cwd": root,
            "env": {
                crate::agent_hooks::PROVIDER_ENV: "codex",
                "CODEX_HOME": root.to_str().unwrap(),
            },
            "ready_when": "", "service": false, "notice": null,
        }))
        .unwrap();
        pty.spawn(spec, sink.clone()).unwrap();
        assert_eq!(sink.wait_for_exit(), 0);
        let snapshot = pty.snapshot("context-final").unwrap();
        assert!(!snapshot.running);
        assert_eq!(snapshot.status.context.used_tokens, Some(25000));
        assert_eq!(snapshot.status.context.used_percent, Some(25.0));
        assert_eq!(
            snapshot.status.context.compaction,
            crate::agent_context::Compaction::Idle
        );
        assert_eq!(
            snapshot.status.context.last_compaction_ms,
            Some(1794312001000)
        );
        let events = sink.0.lock().unwrap();
        let final_status = events
            .iter()
            .rev()
            .find_map(|event| match event {
                TerminalEvent::Status { status, .. } => Some(status),
                _ => None,
            })
            .unwrap();
        assert_eq!(final_status.context, snapshot.status.context);
        std::fs::remove_dir_all(root).unwrap();
    }

    fn serialized_progress(snapshot: &Snapshot) -> serde_json::Value {
        serde_json::to_value(snapshot).unwrap()["progress"][0].clone()
    }

    #[test]
    fn final_journal_drain_emits_activity_and_serializes_it_in_the_snapshot() {
        let pty = Arc::new(PtyManager::new());
        let sink = Arc::new(Collect::default());
        let command = r#"printf '{"session":"activity-final","generation":%s,"provider":"codex","sequence":1,"atMs":1,"event":"UserPromptSubmit","conversation":"conversation","turn":"turn","prompt":null,"message":null}' "$PATCHBAY_REPORT_GENERATION" > "$PATCHBAY_REPORT_DIR/00000000000000000001.json"
printf '{"session":"activity-final","generation":%s,"provider":"codex","sequence":2,"atMs":2,"event":"PreToolUse","conversation":"conversation","turn":"turn","prompt":null,"message":null,"tool":"Read","target":"src/lib.rs","fileTarget":true,"plan":[{"text":"Read the code","status":"inProgress"}]}' "$PATCHBAY_REPORT_GENERATION" > "$PATCHBAY_REPORT_DIR/00000000000000000002.json"
printf '{"session":"activity-final","generation":%s,"provider":"codex","sequence":3,"atMs":3,"event":"Stop","conversation":"conversation","turn":"turn","reply":"Final assistant reply","prompt":null,"message":null}' "$PATCHBAY_REPORT_GENERATION" > "$PATCHBAY_REPORT_DIR/00000000000000000003.json"
"#;
        pty.spawn(
            SessionSpec {
                stop_command: String::new(),
                id: "activity-final".into(),
                command: command.into(),
                cwd: std::env::temp_dir(),
                env: BTreeMap::from([(crate::agent_hooks::PROVIDER_ENV.into(), "codex".into())]),
                purpose: crate::pty::LaunchPurpose::Ordinary,
                resume_command: None,
                rerun_on_resume: false,
                owns_briefing: false,
                briefing_inlined: false,
                exclusive_cwd: false,
                manual: false,
                merge_source: None,
                notice: None,
                dirs: Vec::new(),
                ready_when: String::new(),
                service: false,
            },
            sink.clone(),
        )
        .unwrap();
        assert_eq!(sink.wait_for_exit(), 0);
        let snapshot = pty.snapshot("activity-final").unwrap();
        assert_eq!(snapshot.activity.len(), 1);
        assert_eq!(snapshot.replies[0].text, "Final assistant reply");
        let summary = pty.summary("activity-final").unwrap();
        assert!(summary.data.is_empty());
        assert!(summary.replies.is_empty());
        assert_eq!(summary.last_reply, snapshot.last_reply);
        assert_eq!(summary.activity, snapshot.activity);
        let replies_only = pty.snapshot_with("activity-final", 0).unwrap();
        assert!(replies_only.data.is_empty());
        assert_eq!(replies_only.replies, snapshot.replies);
        let serialized = serde_json::to_value(&snapshot).unwrap();
        assert_eq!(serialized["activity"][0]["sequence"], 2);
        let restored: Snapshot = serde_json::from_value(serialized).unwrap();
        assert_eq!(restored.activity, snapshot.activity);
        assert_eq!(snapshot.progress.len(), 1);
        assert_eq!(snapshot.progress[0].counts.explore, 1);
        assert_eq!(
            snapshot.progress[0].plan.as_ref().unwrap()[0].text,
            "Read the code"
        );
        assert_eq!(serialized_progress(&snapshot)["counts"]["explore"], 1);
        assert_eq!(restored.progress, snapshot.progress);
        assert_eq!(summary.progress, snapshot.progress);
        assert_eq!(restored.replies, snapshot.replies);
        let events = sink.0.lock().unwrap();
        let activity = events
            .iter()
            .position(
                |e| matches!(e, TerminalEvent::Activity { activity, .. } if activity.sequence == 2),
            )
            .unwrap();
        let exit = events
            .iter()
            .position(|e| matches!(e, TerminalEvent::Exited { .. }))
            .unwrap();
        assert!(activity < exit);
        let progress = events
            .iter()
            .find_map(|e| match e {
                TerminalEvent::Progress { progress, .. } => Some(progress),
                _ => None,
            })
            .unwrap();
        assert_eq!(progress, &snapshot.progress[0]);
        let wire = serde_json::to_value(TerminalEvent::Progress {
            session_id: "s".into(),
            generation: 1,
            progress: progress.clone(),
        })
        .unwrap();
        assert_eq!(wire["type"], "progress");
        assert_eq!(wire["sessionId"], "s");
        assert_eq!(wire["progress"]["turn"], "turn");
        assert_eq!(wire["progress"]["plan"][0]["status"], "inProgress");
        let reply = events
            .iter()
            .position(|e| matches!(e, TerminalEvent::Reply { .. }))
            .unwrap();
        assert!(reply < exit);
        assert!(
            pty.write_generation("activity-final", snapshot.generation, b"no")
                .is_err()
        );
    }
    #[test]
    fn hooks_drained_before_exit_but_applied_after_it_only_update_retained_history() {
        let mut backlog = Backlog {
            generation: 42,
            tracker: Tracker::new("", false).with_identity("session", 42),
            ..Backlog::default()
        };
        let hooks = ["UserPromptSubmit", "PreToolUse"]
            .into_iter()
            .enumerate()
            .map(|(index, event)| crate::agent_hooks::HookEvent {
                error: None,
                model_not_found: false,
                session: "session".into(),
                generation: 42,
                provider: crate::adapters::Adapter::Codex,
                sequence: index as u64 + 1,
                at_ms: index as u64 + 1,
                event: event.into(),
                conversation: "conversation".into(),
                turn: Some("turn".into()),
                tool: (event == "PreToolUse").then(|| "Read".into()),
                tool_call_id: None,
                file_target: true,
                usage_limit: false,
                interrupt: false,
                questions: None,
                plan: None,
                target: Some("src/lib.rs".into()),
                prompt: None,
                reply: None,
                message: None,
                source: None,
                background_work: false,
            })
            .collect();
        let sink = Collect::default();
        backlog.tracker.on_exit(10);
        sink.emit(TerminalEvent::Exited {
            session_id: "session".into(),
            generation: 42,
            exit_code: 0,
            exited_ms: 10,
        });
        backlog.apply_hooks(hooks, 10, "session", &sink);
        backlog.tracker.on_exit(10);
        assert_eq!(backlog.tracker.activity().len(), 1);
        assert!(!backlog.running);
        assert!(matches!(
            sink.0.lock().unwrap().as_slice(),
            [TerminalEvent::Exited { .. }]
        ));
    }

    #[test]
    fn acknowledged_prompt_writes_refuse_replacement_generations() {
        let pty = Arc::new(PtyManager::new());
        let sink = Arc::new(Collect::default());
        pty.spawn(
            SessionSpec {
                stop_command: String::new(),
                id: "prompt-generation".into(),
                command: "IFS= read -r line; printf 'received:%s' \"$line\"".into(),
                cwd: std::env::temp_dir(),
                env: BTreeMap::new(),
                purpose: crate::pty::LaunchPurpose::Ordinary,
                resume_command: None,
                rerun_on_resume: false,
                owns_briefing: false,
                briefing_inlined: false,
                exclusive_cwd: false,
                manual: false,
                merge_source: None,
                notice: None,
                dirs: Vec::new(),
                ready_when: String::new(),
                service: false,
            },
            sink.clone(),
        )
        .unwrap();
        let generation = pty.snapshot("prompt-generation").unwrap().generation;
        assert!(
            pty.write_generation("prompt-generation", generation + 1, b"wrong\n")
                .is_err()
        );
        pty.write_generation("prompt-generation", generation, b"correct\n")
            .unwrap();
        assert_eq!(sink.wait_for_exit(), 0);
        assert!(sink.output().contains("received:correct"));
        assert!(!sink.output().contains("wrong"));
    }
}

#[cfg(test)]
mod backlog_tests {
    use super::*;

    /// Reads `chunks` through a [`StartupReader`]: the output, and the replies sent.
    fn startup_output(chunks: &[&[u8]]) -> (Vec<u8>, Vec<u8>) {
        struct Chunks(VecDeque<Vec<u8>>);
        impl Read for Chunks {
            fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
                let Some(chunk) = self.0.pop_front() else {
                    return Ok(0);
                };
                buf[..chunk.len()].copy_from_slice(&chunk);
                Ok(chunk.len())
            }
        }
        let replies = Arc::new(Mutex::new(Vec::new()));
        let sent = replies.clone();
        let chunks = Chunks(chunks.iter().map(|c| c.to_vec()).collect());
        let mut reader = StartupReader::expecting(true, chunks, move |reply| {
            sent.lock().unwrap().extend_from_slice(reply);
        });
        let mut output = Vec::new();
        let mut buf = [0; 512];
        loop {
            match reader.read(&mut buf).unwrap() {
                0 => break,
                n => output.extend_from_slice(&buf[..n]),
            }
        }
        let replies = replies.lock().unwrap().clone();
        (output, replies)
    }

    #[test]
    fn the_startup_cursor_query_is_answered_once_and_hidden() {
        let reply = CURSOR_REPLY.to_vec();
        let edge_prefix = [&[b'x'; CURSOR_QUERY_WINDOW - 1][..], b"\x1b"].concat();
        let edge_expected = [&[b'x'; CURSOR_QUERY_WINDOW - 1][..], b"ok"].concat();
        let cases: [(&[&[u8]], Vec<u8>); 5] = [
            (&[b"\x1b[6nhello"], b"hello".to_vec()),
            (
                &[b"\x1b[?9001h\x1b", b"[6", b"nhello"],
                b"\x1b[?9001hhello".to_vec(),
            ),
            (&[b"\x1b[6n", b"a\x1b[6nb"], b"a\x1b[6nb".to_vec()),
            (&[b"\x1b\x1b[6n"], b"\x1b".to_vec()),
            (&[&edge_prefix, b"[6nok"], edge_expected),
        ];
        for (chunks, expected) in cases {
            assert_eq!(startup_output(chunks), (expected, reply.clone()));
        }
    }

    #[test]
    fn output_without_a_startup_cursor_query_passes_unchanged() {
        let long = [b'x'; CURSOR_QUERY_WINDOW];
        let single_past_window = [&long[..], CURSOR_QUERY].concat();
        let cases: [(&[&[u8]], Vec<u8>); 4] = [
            (&[b"\x1b[1mhi", b"\x1b[6"], b"\x1b[1mhi\x1b[6".to_vec()),
            (&[], Vec::new()),
            (&[&long, CURSOR_QUERY], single_past_window.clone()),
            (&[&single_past_window], single_past_window.clone()),
        ];
        for (chunks, expected) in cases {
            assert_eq!(startup_output(chunks), (expected, Vec::new()));
        }
    }

    #[cfg(windows)]
    #[test]
    fn windows_commands_run_in_their_folder_with_no_terminal_attached() {
        struct Sink(mpsc::Sender<TerminalEvent>);
        impl EventSink for Sink {
            fn emit(&self, event: TerminalEvent) {
                let _ = self.0.send(event);
            }
        }
        struct TempDir(PathBuf);
        impl Drop for TempDir {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }
        let dir = TempDir(std::env::temp_dir().join(format!("pb-{}", uuid::Uuid::new_v4())));
        std::fs::create_dir_all(&dir.0).unwrap();
        let canonical = dir.0.canonicalize().unwrap();
        let expected = crate::model::launch_dir(&canonical);
        let expected_prefix = format!(
            "DIR:{}",
            expected.to_str().unwrap().get(..2).unwrap_or_default()
        );
        // The quoted form goes through the PowerShell bootstrap.
        for command in ["echo DIR:%CD%", "echo \"DIR:%CD%\""] {
            let spec: SessionSpec = serde_json::from_value(serde_json::json!({
                "id": "web/agent", "command": command, "cwd": &canonical,
                "env": {}, "ready_when": "", "service": false, "dirs": []
            }))
            .unwrap();
            let (tx, rx) = mpsc::channel();
            Arc::new(PtyManager::new())
                .spawn(spec, Arc::new(Sink(tx)))
                .unwrap();
            let mut output = Vec::new();
            loop {
                match rx.recv_timeout(Duration::from_secs(30)).unwrap() {
                    TerminalEvent::Output { data, .. } => output.extend(data),
                    TerminalEvent::Exited { exit_code, .. } => {
                        assert_eq!(exit_code, 0);
                        break;
                    }
                    _ => {}
                }
            }
            let raw = String::from_utf8_lossy(&output);
            let output = crate::provider_auth::strip_terminal_escapes(&raw);
            let name = dir.0.file_name().unwrap().to_str().unwrap();
            assert!(output.contains(&expected_prefix), "{raw:?}");
            assert!(output.contains(name), "{raw:?}");
            assert!(!output.contains("UNC"), "{raw:?}");
        }
    }

    #[test]
    fn windows_command_syntax_bypasses_msvc_argument_requoting() {
        use base64::Engine as _;
        let command = r#""C:\Program Files\codex.cmd" -c "developer_instructions=\"some text\"""#;
        let cmd = windows_shell_command(command);
        assert_eq!(
            &cmd.get_argv()[..4],
            &["powershell.exe", "-NoLogo", "-NoProfile", "-EncodedCommand"]
                .map(std::ffi::OsString::from)
        );
        let encoded = cmd.get_argv()[4].to_str().unwrap();
        assert!(!encoded.contains(['"', ' ', '%', '&']));
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(encoded)
            .unwrap();
        let units: Vec<_> = bytes
            .as_chunks::<2>()
            .0
            .iter()
            .map(|pair| u16::from_le_bytes(*pair))
            .collect();
        let bootstrap = String::from_utf16(&units).unwrap();
        assert!(
            bootstrap
                .contains("$p.Arguments = '/V:OFF /S /C \"' + $env:PATCHBAY_LAUNCH_COMMAND + '\"'")
        );
        assert!(!bootstrap.contains(command));
        assert_eq!(
            cmd.get_env(COMMAND_ENV),
            Some(std::ffi::OsStr::new(command))
        );
        assert_eq!(
            windows_shell_command("").get_argv(),
            &[std::ffi::OsString::from("powershell.exe")]
        );
        // Commands portable-pty can pass through intact skip the PowerShell start-up.
        for command in ["npm test", "cargo test & echo done", r"dir C:\temp\x"] {
            let cmd = windows_shell_command(command);
            assert_eq!(
                cmd.get_argv(),
                &["cmd.exe", "/V:OFF", "/S", "/C", command].map(std::ffi::OsString::from)
            );
            assert_eq!(cmd.get_env(COMMAND_ENV), None);
        }
        assert_eq!(
            windows_shell_command(r"dir C:\").get_argv()[0],
            std::ffi::OsString::from("powershell.exe")
        );
    }

    #[test]
    #[ignore = "manual release-mode performance measurement"]
    fn full_backlog_output_measurement() {
        let mut backlog = Backlog::default();
        backlog.append(&vec![0; BACKLOG_CAPACITY]);
        let chunk = vec![b'x'; 8192];
        let start = std::time::Instant::now();
        for _ in 0..16_384 {
            std::hint::black_box(backlog.append(std::hint::black_box(&chunk)));
        }
        eprintln!(
            "128 MiB appended to full {} KiB backlog in {:?}",
            BACKLOG_CAPACITY / 1024,
            start.elapsed()
        );
    }

    #[test]
    fn repeated_wraparound_and_oversized_chunks_match_reference() {
        let mut backlog = Backlog::default();
        let mut reference = Vec::new();
        let mut total = 0;
        for size in [
            8191,
            BACKLOG_CAPACITY,
            31,
            BACKLOG_CAPACITY + 97,
            0,
            4096,
            7001,
        ] {
            let chunk: Vec<_> = (0..size).map(|i| u8::try_from(i % 251).unwrap()).collect();
            assert_eq!(backlog.append(&chunk), total);
            total += size as u64;
            reference.extend_from_slice(&chunk);
            reference.drain(..reference.len().saturating_sub(BACKLOG_CAPACITY));
            assert_eq!(backlog.data.iter().copied().collect::<Vec<_>>(), reference);
            assert_eq!(backlog.end, total);
        }
        let manager = PtyManager::default();
        manager
            .backlogs
            .lock()
            .unwrap()
            .insert("wrap".into(), Arc::new(Mutex::new(backlog)));
        for limit in [0, 1, 4096, BACKLOG_CAPACITY, usize::MAX] {
            let snapshot = manager.snapshot_with("wrap", limit).unwrap();
            assert_eq!(
                snapshot.data,
                reference[reference.len().saturating_sub(limit)..]
            );
            assert_eq!(snapshot.end, total);
            assert!(snapshot.truncated);
            assert_eq!(
                snapshot.end - snapshot.data.len() as u64,
                total - reference.len().min(limit) as u64
            );
        }
    }

    #[test]
    fn retains_only_tail_with_total_byte_offset() {
        let mut backlog = Backlog::default();
        assert_eq!(backlog.append(&vec![1; BACKLOG_CAPACITY]), 0);
        assert_eq!(backlog.append(&[2, 3]), BACKLOG_CAPACITY as u64);
        assert_eq!(backlog.data.len(), BACKLOG_CAPACITY);
        assert_eq!(backlog.end, BACKLOG_CAPACITY as u64 + 2);
        assert_eq!(backlog.data.back(), Some(&3));
    }
}
