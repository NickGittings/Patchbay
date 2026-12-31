//! Versioned, authenticated loopback session service shared by desktop and CLI.
//! Webviews never receive endpoint credentials. Disconnect is not a stop operation.
use crate::actions::{ActionPlan, GraphActions, Launch, Terminals};
use crate::adapters::Adapter;
use crate::pty::{PtyManager, SessionSpec, Snapshot};
use crate::workspace::{atomic_write, home, lock, private_dir};
use crate::{EventSink, TerminalEvent, TerminalKind};
use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::{
    Arc, Mutex, OnceLock,
    atomic::{AtomicBool, AtomicUsize, Ordering},
};
use std::time::{Duration, Instant};

mod briefing;
pub(crate) mod operations;
mod output;
pub(crate) use briefing::PendingBriefing;
pub use briefing::with_pending_briefing;
use operations::{Reservation, project as project_key, repos, task as task_key};

// Snapshots and live events retain final assistant replies as well as tool activity.
// Protocol 10 added activity and generation-bound prompt delivery; 12 names each live reply's
// predecessor. Protocol 13 added explicit forced prompt delivery; 14 requires the
// provider-specific force checks so a newer client cannot reuse an unsafe older service.
// Protocol 15 retains scan, coordinator and worker briefings; 16 retrieves planner scan options.
// Protocol 17 resolves profile credentials at spawn, including resumed sessions.
// Protocol 18 adds ValidationSelection and selected validation action requests.
// Protocol 19 retrieves the retained stack detection target.
// Protocol 20 adds explicit fresh conversations and per-session context observations.
// Protocol 21 binds agent capabilities to a process generation and rotates them on resume.
// Protocol 22 resets conversations using the service's retained private launch settings.
// Protocol 23 adds structurally classified chat resume outcomes.
// Protocol 24 gates Codex chat delivery on a generation-bound bootstrap turn.
// Protocol 25 applies chat startup to retained legacy leads on resume and recovery.
// Protocol 26 serializes branch mutations with terminal launches.
// Protocol 27 serializes merge cleanup and restoration with terminal launches.
// Protocol 29 reports turns ended by usage limits, which an older service would leave busy.
// Protocol 30 replaces ValidationSelection and StackSelection with DetectionLaunch.
// Protocol 31 runs a terminal's stop command before stopping it; an older service drops it.
// Protocol 32 carries who started a stack (`ActionRun.starter`), so a start in another
// checkout moves it, and answers `ActionStopGroup` with what stopped (`GroupStop`).
// Protocol 33 adds `ResumeConversation`, replacing a retained slot's run with an earlier
// provider conversation for Chat history and answering with `ChatResume`.
// Protocol 34 adds per-turn progress (`TerminalEvent::Progress`, `Snapshot.progress`): tool
// counts by kind, failures and the agent's plan.
// Protocol 35 adds `Owner`: the desktop app whose exit, when it dies without quitting
// cleanly, stops every session and the service.
// Protocol 36 adds `SessionStatus.model_rejected` and `Metadata.model`: an older service would
// never report a refused model and would drop the launched one.
// Protocol 37 adds the `opencode` adapter, which an older service can't read.
// Protocol 38 retains failed turns and tracks parallel Antigravity confirmations by tool call.
// 42/43 adds generation-checked Build dispatch and BuildControl. Retirement is unchanged.
// 44/45 adds `Fix`, which continues a reviewer's conversation.
// 46/47 drops the unused Build conversation preference from `Transition`.
// 48 applies the permission switch at spawn on every platform.
// 49 resumes planners across briefing changes and keeps their plan request out of the process
// environment; an older service would pass it on and start them fresh.
pub const PROTOCOL: u32 = 49;
const MAX_FRAME: usize = 16 * 1024 * 1024;
/// Estimated wire size of the retained event ring (output travels as a JSON number array).
const EVENT_CAP: usize = 8 * 1024 * 1024;
/// Events returned by one `Poll`; a full batch tells the poller to come straight back.
pub const POLL_LIMIT: usize = 512;
/// Earlier incarnations kept per session, oldest dropped first.
const MAX_HISTORY: usize = 3;
/// Output kept for earlier incarnations and on disk. Live backlogs hold more for
/// replay, but persisting them in full would rewrite several MiB per session on every save.
const PERSISTED_OUTPUT: usize = 512 * 1024;
/// How much of a finished run's output is searched for a provider's resume hint.
const CAPTURE_TAIL: usize = 4096;
/// The refusal of a launch into a session slot whose terminal still runs. Clients
/// recognise it by this exact text (mirrored as `TERMINAL_RUNNING` in `types.ts`).
pub const TERMINAL_RUNNING: &str = "Terminal is already running; reconnect instead";
/// The start of the refusal of an automated launch into a worktree an exclusive session (a merge
/// agent) holds. Mirrored as `WORKTREE_BUSY` in `types.ts`; the merge agent's name follows.
/// Services before it refused with "An exclusive session requires an unused worktree…"
/// (`LEGACY_WORKTREE_BUSY` in `types.ts`), and ignore `SessionSpec::manual`.
pub const WORKTREE_BUSY: &str = "This worktree is reserved";
/// Reply timeout for quick requests; slow ones (spawning, stopping, resuming) get `SLOW_TIMEOUT`.
const TIMEOUT: Duration = Duration::from_secs(10);
const SLOW_TIMEOUT: Duration = Duration::from_secs(90);
const SHUTDOWN_REFUSED: &str = "Work is running; shutdown requires --stop-running";
/// Between a chat paste and its Enter.
const PROMPT_SUBMIT_DELAY: Duration = Duration::from_millis(50);
/// How long Claude gets to restore an interrupted prompt before its input is cleared.
const INTERRUPT_CLEAR_DELAY: Duration = Duration::from_millis(150);

/// Only the live PTY's end-of-turn evidence frees a merge destination. A team report
/// alone does not end a turn, and a later prompt can put the same agent back to work.
fn destination_blocker(status: &crate::status::SessionStatus) -> Option<&'static str> {
    use crate::status::AgentState;
    if status.stopped {
        return Some("is still stopping");
    }
    let Some(agent) = &status.agent else {
        return Some("has no confirmed turn status");
    };
    if agent.approval_pending {
        return Some("is waiting for approval");
    }
    if agent.background_work {
        return Some("has background work running");
    }
    match agent.state {
        AgentState::Working => Some("is still working"),
        AgentState::NeedsInput => Some("is waiting for input"),
        AgentState::Review | AgentState::Idle | AgentState::Ended if agent.authoritative => None,
        AgentState::Review | AgentState::Idle | AgentState::Ended => {
            Some("has no confirmed end of turn")
        }
    }
}

/// An agent that stopped between the running check and its status snapshot no longer blocks.
fn agent_destination_blocker(live: Option<&crate::pty::Snapshot>) -> Option<&'static str> {
    let live = live.filter(|s| s.running)?;
    destination_blocker(&live.status)
}

/// Chat sends only at a hook-confirmed end of turn.
fn prompt_ready(status: &crate::status::SessionStatus) -> bool {
    status.agent.as_ref().is_some_and(|agent| {
        agent.authoritative
            && matches!(
                agent.state,
                crate::status::AgentState::Idle | crate::status::AgentState::Review
            )
    })
}

/// Claude can open a permission dialog before its asynchronous hook reaches us. Its last
/// working report therefore cannot authorize Enter. Codex's blocking permission hook can
/// qualify, except while its automatic-review grace leaves an approval pending.
fn prompt_forceable(status: &crate::status::SessionStatus) -> bool {
    status.agent.as_ref().is_some_and(|agent| {
        agent.authoritative
            && agent.provider == Some(Adapter::Codex)
            && agent.state == crate::status::AgentState::Working
            && agent.turn_id.is_some()
            && !agent.approval_pending
    })
}

/// A bracketed paste. ESC is dropped from the text, so it can't end the paste early.
fn paste(text: &str) -> String {
    format!("\x1b[200~{}\x1b[201~", text.replace('\x1b', ""))
}

/// A confirmed refusal, distinct from a lost reply or another service error.
#[derive(Debug, Clone)]
struct RetirementRefused {
    protocol: u32,
}
impl std::fmt::Display for RetirementRefused {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "Session service protocol mismatch (service {}, this build {PROTOCOL}): an older Patchbay session service is still running work, which was preserved",
            self.protocol
        )
    }
}
impl std::error::Error for RetirementRefused {}

/// The running service speaks another protocol, so this client can't use it.
#[derive(Debug)]
struct ProtocolMismatch {
    protocol: u32,
}
impl std::fmt::Display for ProtocolMismatch {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "Session service protocol mismatch (service {}, this build {PROTOCOL}). Use a matching Patchbay version. A newer build can replace an idle older service, or offer to stop its running sessions.",
            self.protocol
        )
    }
}
impl std::error::Error for ProtocolMismatch {}

use crate::recovery::{self, Choice, Damage};
const STARTUP_ERROR: &str = "startup-error.json";

#[derive(Debug)]
struct HistoryDamaged(Damage);
impl std::fmt::Display for HistoryDamaged {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "Session history is invalid; retained for recovery. {}",
            self.0.reason
        )
    }
}
impl std::error::Error for HistoryDamaged {}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StartupFailure {
    pub message: String,
    pub damage: Option<Damage>,
}
impl StartupFailure {
    fn from_error(e: &anyhow::Error) -> Self {
        Self {
            message: format!("Session service unavailable. {e:#}"),
            damage: e.downcast_ref::<HistoryDamaged>().map(|d| d.0.clone()),
        }
    }
}
impl std::fmt::Display for StartupFailure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}
impl std::error::Error for StartupFailure {}

#[must_use]
pub fn startup_failure(error: &anyhow::Error) -> Option<&StartupFailure> {
    error.downcast_ref()
}

/// A connection failure the user has to resolve; reconnecting alone won't clear it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ServiceIssue {
    /// An older service is kept alive by running work and can be stopped on request.
    OlderServiceBusy,
    /// A newer version's service is running; it is never replaced.
    NewerService,
    StartupFailed,
}

/// Classifies an error from connecting to the session service.
#[must_use]
pub fn service_issue(error: &anyhow::Error) -> Option<ServiceIssue> {
    if error.is::<RetirementRefused>() {
        return Some(ServiceIssue::OlderServiceBusy);
    }
    error
        .downcast_ref::<ProtocolMismatch>()
        .is_some_and(|mismatch| mismatch.protocol > PROTOCOL)
        .then_some(ServiceIssue::NewerService)
        .or_else(|| startup_failure(error).map(|_| ServiceIssue::StartupFailed))
}

/// Only cache confirmed refusals, keyed by runtime directory and service instance.
/// A restarted service gets a fresh attempt; explicit retirement bypasses the cache.
static RETIREMENT_REFUSALS: OnceLock<Mutex<HashMap<PathBuf, (String, RetirementRefused)>>> =
    OnceLock::new();

/// Every read/write shares one deadline, including partial frames and handshakes.
struct DeadlineStream<'a> {
    stream: &'a mut TcpStream,
    until: Instant,
}
fn remaining(until: Instant) -> std::io::Result<Duration> {
    until
        .checked_duration_since(Instant::now())
        .filter(|d| !d.is_zero())
        .ok_or_else(|| {
            std::io::Error::new(
                std::io::ErrorKind::TimedOut,
                "Session service deadline expired",
            )
        })
}
impl Read for DeadlineStream<'_> {
    fn read(&mut self, bytes: &mut [u8]) -> std::io::Result<usize> {
        self.stream.set_read_timeout(Some(remaining(self.until)?))?;
        self.stream.read(bytes)
    }
}
impl Write for DeadlineStream<'_> {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.stream
            .set_write_timeout(Some(remaining(self.until)?))?;
        self.stream.write(bytes)
    }
    fn flush(&mut self) -> std::io::Result<()> {
        self.stream.flush()
    }
}
/// Whether a chat submission was acknowledged, certainly refused, or may be in the terminal.
#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ChatPrompt {
    Delivered,
    Refused { error: String },
    Uncertain { error: String },
}
#[derive(Debug)]
struct PastedPrompt(anyhow::Error);
impl std::fmt::Display for PastedPrompt {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Message delivery is unconfirmed: {}", self.0)
    }
}
impl std::error::Error for PastedPrompt {}

/// A confirmed resume outcome, distinct from a lost transport reply.
#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ChatResume {
    Resumed,
    HistoryUnavailable {
        error: String,
    },
    Failed {
        error: String,
        failure: ResumeFailure,
    },
}
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ResumeFailure {
    Authentication,
    Access,
    Configuration,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct Endpoint {
    pub protocol: u32,
    pub port: u16,
    pub token: String,
    pub instance: String,
    /// When the service's binary was built (its modification time, in ms since the epoch); 0
    /// from services older than this field. An app update replaces the binary, so a service
    /// built before the app's helper runs the previous version's code.
    #[serde(default)]
    pub built_ms: u64,
    /// The service's binary; empty from services older than this field. Only a binary rebuilt
    /// in place is an update: another install or a development build keeps its own service.
    #[serde(default)]
    pub binary: PathBuf,
}
/// Whether either folder contains the other, comparing canonical spellings where they exist.
fn folders_overlap(a: &Path, b: &Path) -> bool {
    let canonical = |p: &Path| p.canonicalize().unwrap_or_else(|_| p.to_path_buf());
    let (a, b) = (canonical(a), canonical(b));
    a.starts_with(&b) || b.starts_with(&a)
}
/// The running exclusive sessions (merge agents) among `records` that reserve a folder
/// overlapping `cwd`, by the same rule that refuses automated launches there.
#[must_use]
pub fn reservations<'a>(records: &'a [Record], cwd: &Path) -> Vec<&'a Record> {
    records
        .iter()
        .filter(|r| {
            r.spec.exclusive_cwd
                && r.snapshot.as_ref().is_some_and(|s| s.running)
                && folders_overlap(cwd, &r.spec.cwd)
        })
        .collect()
}
/// When the binary at `path` was last written, in ms since the epoch; 0 when unknown.
#[must_use]
pub fn built_ms(path: &Path) -> u64 {
    std::fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .and_then(|d| u64::try_from(d.as_millis()).ok())
        .unwrap_or(0)
}
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum BuildAge {
    Current,
    /// `helper` replaced the service's own binary since it started: an in-place update (or
    /// downgrade).
    Updated,
    /// A service from before endpoints named their binary, so whether it is this install is
    /// unknown. It is replaced only when idle, and never offered for a restart.
    Legacy,
}
/// How the service of `endpoint` relates to `helper`. Only another build of the same binary (an
/// update, or a reinstalled older release) counts, so two installs (or a development build)
/// never retire each other's service.
fn build_age(endpoint: &Endpoint, helper: &Path) -> BuildAge {
    let helper_ms = built_ms(helper);
    if endpoint.protocol != PROTOCOL || helper_ms == 0 || endpoint.built_ms == helper_ms {
        return BuildAge::Current;
    }
    if endpoint.binary.as_os_str().is_empty() {
        return BuildAge::Legacy;
    }
    let canonical = |p: &Path| p.canonicalize().unwrap_or_else(|_| p.to_path_buf());
    if canonical(&endpoint.binary) == canonical(helper) {
        BuildAge::Updated
    } else {
        BuildAge::Current
    }
}
fn read_endpoint(dir: &Path) -> Option<Endpoint> {
    serde_json::from_slice(&std::fs::read(dir.join("endpoint.json")).ok()?).ok()
}
/// Where the session service keeps its endpoint, locks and records.
///
/// # Errors
/// Fails if there is no home directory.
pub fn runtime_dir() -> Result<PathBuf> {
    Ok(home()?.join("sessiond"))
}

/// Read one length-prefixed JSON frame.
///
/// # Errors
/// Fails on I/O errors, an invalid length or invalid JSON.
pub fn read_frame<T: DeserializeOwned>(stream: &mut impl Read) -> Result<T> {
    let mut size = [0; 4];
    stream.read_exact(&mut size)?;
    let size = usize::try_from(u32::from_be_bytes(size))?;
    anyhow::ensure!(
        size > 0 && size <= MAX_FRAME,
        "Invalid session protocol frame length"
    );
    let mut bytes = vec![0; size];
    stream.read_exact(&mut bytes)?;
    Ok(serde_json::from_slice(&bytes)?)
}
/// Write one length-prefixed JSON frame.
///
/// # Errors
/// Fails on I/O errors or a frame larger than the protocol allows.
pub fn write_frame(stream: &mut impl Write, value: &impl Serialize) -> Result<()> {
    let bytes = serde_json::to_vec(value)?;
    anyhow::ensure!(bytes.len() <= MAX_FRAME, "Session protocol frame too large");
    stream.write_all(&u32::try_from(bytes.len())?.to_be_bytes())?;
    stream.write_all(&bytes)?;
    stream.flush()?;
    Ok(())
}
#[derive(Debug, Serialize, Deserialize)]
struct Hello {
    protocol: u32,
    token: String,
    /// Connections sharing a client name share terminal authority, so one
    /// process can use several connections in parallel. Unnamed ones stand alone.
    #[serde(default)]
    client: Option<String>,
}
/// A declared extension command and its arguments.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeclaredRun {
    pub command_id: String,
    pub args: std::collections::BTreeMap<String, String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Metadata {
    pub project_id: String,
    pub project_name: String,
    pub project_root: String,
    pub component_id: String,
    pub terminal_id: String,
    /// The task whose worktree this terminal runs in; `None` for the project's own.
    #[serde(default)]
    pub task: Option<String>,
    /// The task's display name at launch, retained even when its project tab is closed.
    #[serde(default)]
    pub task_title: Option<String>,
    pub name: String,
    pub kind: TerminalKind,
    #[serde(default)]
    pub adapter: Option<Adapter>,
    #[serde(default)]
    pub conversation_id: Option<String>,
    /// Set explicitly by the user, so captured resume hints never replace it.
    #[serde(default)]
    pub conversation_pinned: bool,
    #[serde(default)]
    pub extension_id: Option<String>,
    #[serde(default)]
    pub command_id: Option<String>,
    #[serde(default)]
    pub key: Option<String>,
    /// The `terminalCommands` entry an extension's `terminals.run` launched, so starting the
    /// terminal again fills the same declared template.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub declared: Option<DeclaredRun>,
    /// Exact selection used for this Fix launch. An absent selection stays unscoped on restart.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fix_selection: Option<crate::reviews::FixSelection>,
    /// The branch a review job covers, so its findings never depend on the display name;
    /// on a fix agent's root session, the reviewed branch, so starting it again still fixes.
    #[serde(default)]
    pub branch: Option<String>,
    /// The reviewer lane of a review job that runs beside others (`reviews::ReviewRequest::lane`),
    /// so resuming it re-reviews into its own findings.
    #[serde(default)]
    pub lane: Option<String>,
    #[serde(default)]
    pub command: String,
    /// The preset the terminal was linked to at launch (`TerminalSpec::device`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device: Option<String>,
    /// The model it was launched with, see [`launched_model`]; absent is the provider's default.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
}

/// The model a resolved terminal launches: the one chosen for its role, else the one its own
/// command names.
#[must_use]
pub fn launched_model(terminal: &crate::TerminalSpec) -> Option<String> {
    if terminal.kind != TerminalKind::Agent {
        return None;
    }
    terminal
        .model
        .clone()
        .or_else(|| crate::adapters::command_model(&terminal.command))
}
/// The model chosen for this session's role, for launching its preset again; `None` when its
/// command names the model by itself, so editing a linked profile still reaches the next launch.
pub(crate) fn chosen_model(metadata: &Metadata) -> Option<String> {
    let model = metadata.model.as_ref()?;
    let command = &metadata.command;
    let adapter = metadata.adapter.or_else(|| Adapter::default_for(command))?;
    let own = crate::profiles::from_command(command)
        .ok()
        .flatten()
        .is_some_and(|profile| &profile.model == model);
    (!own
        && crate::adapters::with_model(command, adapter, model).is_ok_and(|with| &with == command))
    .then(|| model.clone())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Record {
    pub id: String,
    pub metadata: Metadata,
    pub spec: SessionSpec,
    pub snapshot: Option<Snapshot>,
    pub history: Vec<Snapshot>,
    #[serde(default)]
    pub launch_command: String,
    /// Digest of the original settings and briefing, retained across conversation resumes.
    #[serde(default)]
    pub restart_context: Option<String>,
    /// Recovery copy of the original briefing, persisted only in private session history.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub briefing_backup: Option<String>,
    /// Whether the session's standing instructions held the current Chat lead role when listed.
    /// Computed by `Service::summaries()` before clearing `briefing_backup`; defaults to `false`
    /// from older services so handoffs safely fall back to the full role.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    // Older services used roleBriefed for the previous two-mode role.
    #[serde(rename = "leadRoleBriefed")]
    pub role_briefed: bool,
    /// The briefing a resumed planner's conversation began with.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conversation_briefing: Option<ConversationBriefing>,
    pub interrupted: bool,
    pub request_ids: Vec<String>,
    /// The fix session that continued this reviewer's conversation, which it can't resume.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub handed_to: Option<String>,
}
/// Most providers repeat a conversation's first briefing on every resume, so comparing only
/// with the previous launch would miss a change made before it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationBriefing {
    /// Digest of the briefing the conversation started with; empty when it isn't known, which
    /// matches no briefing.
    pub original: String,
    /// The conversation `original` belongs to. `/clear` moves a planner to another one.
    #[serde(default)]
    pub conversation: Option<String>,
    /// The latest launch had a different briefing, which the conversation doesn't follow.
    pub outdated: bool,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Envelope {
    pub instance_id: String,
    pub sequence: u64,
    pub event: TerminalEvent,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Batch {
    pub instance_id: String,
    pub end: u64,
    pub gap: bool,
    pub events: Vec<Envelope>,
}
/// Answer to `Request::PreviewUrls`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewScan {
    pub generation: u64,
    pub running: bool,
    pub urls: Vec<String>,
}
/// Planner startup options retained by the service, without exposing the launch environment.
#[derive(Debug, Default, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlannerScanOptions {
    pub scan_round: Option<String>,
    pub brief: Option<crate::context::AutoBrief>,
    /// The request a chat lead's planner was started for.
    #[serde(default)]
    pub plan_request: Option<String>,
}
const SCAN_ROUND_ENV: &str = "PATCHBAY_SCAN_ROUND";
const PLAN_BRIEF_ENV: &str = "PATCHBAY_SCAN_BRIEF";
const PLAN_REQUEST_ENV: &str = "PATCHBAY_PLAN_REQUEST";
impl PlannerScanOptions {
    /// Retain these options with the launch, so a restart can brief the planner the same.
    ///
    /// # Errors
    /// Fails if an option can't be encoded.
    pub fn store(&self, env: &mut BTreeMap<String, String>) -> Result<()> {
        if let Some(round) = &self.scan_round {
            env.insert(SCAN_ROUND_ENV.into(), round.clone());
        }
        if let Some(brief) = &self.brief {
            env.insert(PLAN_BRIEF_ENV.into(), serde_json::to_string(brief)?);
        }
        if let Some(request) = &self.plan_request {
            env.insert(PLAN_REQUEST_ENV.into(), serde_json::to_string(request)?);
        }
        Ok(())
    }
    fn from_env(env: &BTreeMap<String, String>) -> Self {
        Self {
            scan_round: env.get(SCAN_ROUND_ENV).cloned(),
            brief: env
                .get(PLAN_BRIEF_ENV)
                .and_then(|s| serde_json::from_str(s).ok()),
            plan_request: env
                .get(PLAN_REQUEST_ENV)
                .and_then(|s| serde_json::from_str(s).ok()),
        }
    }
}
#[derive(Clone, Copy, PartialEq, Eq)]
enum StartMode<'a> {
    Build(&'a crate::build::Transition),
    /// `continues` resumes the reviewer's conversation, stopping it first.
    Fix {
        handoff: &'a crate::fix::Handoff,
        continues: bool,
    },
    Normal,
    RestartNotice(&'a str),
    Managed,
    NewConversation {
        generation: Option<u64>,
    },
}
impl StartMode<'_> {
    fn new_conversation(self) -> bool {
        matches!(self, Self::NewConversation { .. })
    }
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
pub enum Request {
    List,
    /// Recheck writers and change Git while holding the service launch lock.
    BranchApply {
        root: PathBuf,
        expected_head: String,
        expected_branch: Option<String>,
        action: crate::branches::BranchAction,
    },
    /// Recheck affected writers and clean up while holding the service launch lock.
    MergeCleanup {
        project: Box<crate::model::Project>,
        request: crate::merges::MergeRequest,
    },
    PlannerScanOptions {
        id: String,
    },
    MaintenanceGuard {
        project_id: String,
        component_ids: Vec<String>,
    },
    TerminalCloseGuard {
        project_id: String,
        component_id: String,
        terminal_id: String,
    },
    MaintenanceRelease {
        project_id: String,
        token: String,
    },
    BuildControl {
        project_id: String,
        task: Option<String>,
        control: Box<crate::build::Control>,
    },
    FinishPlanning {
        project_id: String,
        task: Option<String>,
        root: PathBuf,
        transition: Box<crate::build::Transition>,
    },
    Build {
        request_id: String,
        metadata: Box<Metadata>,
        spec: SessionSpec,
        transition: Box<crate::build::Transition>,
    },
    /// Fix a review's findings, in the reviewer's own conversation where that is possible.
    Fix {
        request_id: String,
        metadata: Box<Metadata>,
        spec: SessionSpec,
        handoff: crate::fix::Handoff,
    },
    Start {
        request_id: String,
        metadata: Box<Metadata>,
        spec: SessionSpec,
    },
    /// Explicitly end this run and launch an interactive conversation without resuming.
    NewConversation {
        request_id: String,
        metadata: Box<Metadata>,
        spec: SessionSpec,
    },
    /// Reset a retained session without sending its private launch settings to the client.
    ResetConversation {
        id: String,
        request_id: String,
        generation: u64,
        #[serde(default)]
        purpose: Option<crate::pty::LaunchPurpose>,
    },
    /// Replace a retained session's run with an exact earlier provider conversation (a saved
    /// chat), without sending its private launch settings to the client. Answers `ChatResume`.
    ResumeConversation {
        id: String,
        request_id: String,
        generation: u64,
        conversation_id: String,
        #[serde(default)]
        purpose: Option<crate::pty::LaunchPurpose>,
    },
    /// Planner restarts match provider and folder. Other agents also check their launch context.
    Restart {
        request_id: String,
        metadata: Box<Metadata>,
        spec: SessionSpec,
    },
    Attach {
        id: String,
        viewer: String,
        claim: bool,
    },
    /// `Attach` without the snapshot, for viewers that already hold the output.
    Claim {
        id: String,
        viewer: String,
        claim: bool,
    },
    Detach {
        id: String,
        viewer: String,
    },
    DetachViewer {
        viewer: String,
    },
    Write {
        id: String,
        viewer: String,
        data: String,
    },
    /// A chat message, pasted and submitted as one acknowledged request. Never retried after
    /// an uncertain reply.
    Prompt {
        id: String,
        viewer: String,
        generation: u64,
        text: String,
        #[serde(default)]
        force: bool,
    },
    /// Interrupt the agent's turn from Chat (Esc), confirming its prompt as ready.
    Interrupt {
        id: String,
        viewer: String,
        generation: u64,
    },
    ChatPrompt {
        id: String,
        viewer: String,
        generation: u64,
        text: String,
        #[serde(default)]
        force: bool,
    },
    Resize {
        id: String,
        viewer: String,
        cols: u16,
        rows: u16,
    },
    Stop {
        id: String,
    },
    StopAll,
    Seen {
        id: String,
    },
    Snapshot {
        id: String,
        /// Maximum output bytes; zero retains replies and lifecycle only.
        #[serde(default)]
        output_limit: Option<usize>,
    },
    /// The local URLs a session printed, scanned here so its output never crosses the wire.
    PreviewUrls {
        id: String,
    },
    /// Scan selected session outputs in one service request, deduplicating URLs.
    PreviewUrlsBatch {
        ids: Vec<String>,
    },
    History {
        id: String,
        incarnation: usize,
    },
    Poll {
        after: u64,
    },
    Resume {
        id: String,
        request_id: String,
        /// The person resumed it from a view; see `SessionSpec::manual`. Decided per resume,
        /// never taken from the record, so an agent's resume of a session first started by
        /// hand still waits for a merge agent.
        #[serde(default)]
        manual: bool,
    },
    ChatResume {
        #[serde(default)]
        read_only_lead: Option<bool>,
        id: String,
        request_id: String,
        /// The person's message resumes it; see `Resume::manual`.
        #[serde(default)]
        manual: bool,
    },
    /// Bounded original briefing for durable lead recovery, without private launch settings.
    ChatBriefing {
        id: String,
    },
    Conversation {
        id: String,
        conversation_id: String,
    },
    Forget {
        id: String,
    },
    /// Stop every session of a task, in any project, and with `forget` drop their records.
    EndTask {
        task: String,
        forget: bool,
    },
    Shutdown {
        stop_running: bool,
    },
    /// A desktop app process that owns this service (protocol 35). Multiple instances may
    /// register; each is tracked by pid and start time. When the last live owner exits
    /// without stopping the service itself (killed, crashed, a development build
    /// interrupted), the service stops every session and exits if any exiting owner had
    /// `stop_on_exit` set. If a new owner registers after all previous owners have already
    /// died and one asked to stop, that stop runs first so a fast restart can't cancel it.
    Owner {
        pid: u32,
        stop_on_exit: bool,
    },
    /// Run a graph action `plan` (built by the caller, which also scoped it).
    /// `project` is already trusted, restricted and, for a task, moved into its
    /// worktree. Blocks until it finishes.
    ActionRun {
        project: Box<crate::Project>,
        plan: Box<ActionPlan>,
        /// Who asked, and the checkout's name: whether an environment start may move a
        /// stack running in another checkout (`GraphActions::execute_as`). The person when
        /// absent.
        #[serde(default)]
        starter: crate::actions::Starter,
    },
    /// Answers a [`crate::actions::GroupStop`] (protocol 32; `null` before).
    ActionStopGroup {
        project_id: String,
        group_id: String,
        task: Option<String>,
        /// The checkout's folder, so the project folder's stack stops whether it was started
        /// as main or as the task open there. Empty when unknown.
        #[serde(default)]
        folder: String,
    },
    /// Stop the project's running validation; returns whether one was running.
    ActionCancel {
        project_id: String,
        /// Only this checkout's validation (`task` null for the main one) when worktrees
        /// validate in parallel; absent for any.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        checkout: Option<Checkout>,
    },
    /// What a run & test detection session was launched with
    /// (`stack_proposals::Launch`): its stack target, check selection and whether an
    /// agent triggered it. Default for an unrecorded session.
    DetectionLaunch {
        id: String,
    },
    /// The running session launched with this agent command token, if any.
    AgentSession {
        token: String,
    },
}
/// One checkout of a project: a task's worktree, or the main checkout without one.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Checkout {
    #[serde(default)]
    pub task: Option<String>,
}
/// A running agent session, found by the command token it was launched with.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentSession {
    pub generation: u64,
    pub id: String,
    pub metadata: Metadata,
}
#[derive(Debug, Serialize, Deserialize)]
struct Response {
    result: serde_json::Value,
    error: Option<String>,
}
impl Response {
    fn result(result: Result<serde_json::Value>) -> Self {
        match result {
            Ok(result) => Self {
                result,
                error: None,
            },
            Err(e) => Self {
                result: serde_json::Value::Null,
                error: Some(e.to_string()),
            },
        }
    }
}
pub struct Client {
    stream: TcpStream,
    pub instance: String,
    /// The service runs an older build of this protocol and refused to stop for running work;
    /// it still serves this client, but `retire_outdated_build` should finish the update.
    pub outdated: bool,
    /// Set after a transport error or timeout: the stream may still hold the
    /// reply to an abandoned request, so it must never be read again.
    broken: bool,
}
impl Client {
    /// Connect to the running service as a standalone client.
    ///
    /// # Errors
    /// Fails if no service is running, its protocol differs, or authentication fails.
    pub fn connect(dir: &Path) -> Result<Self> {
        Self::connect_as(dir, None)
    }
    /// Connect as `client`: every connection with the same name shares terminal
    /// authority, and loses it only when the last one closes.
    ///
    /// # Errors
    /// Fails if no service is running, its protocol differs, or authentication fails.
    pub fn connect_as(dir: &Path, client: Option<&str>) -> Result<Self> {
        Self::connect_until(dir, client, Instant::now() + TIMEOUT)
    }
    fn connect_until(dir: &Path, client: Option<&str>, until: Instant) -> Result<Self> {
        let endpoint: Endpoint =
            serde_json::from_slice(&std::fs::read(dir.join("endpoint.json"))?)?;
        if endpoint.protocol != PROTOCOL {
            return Err(ProtocolMismatch {
                protocol: endpoint.protocol,
            }
            .into());
        }
        let stream = connect_endpoint(&endpoint, client, until)?;
        Ok(Self {
            stream,
            instance: endpoint.instance,
            outdated: false,
            broken: false,
        })
    }
    /// Connect, starting the helper if needed and retiring an idle older service.
    /// A newer service is never retired; running older work requires explicit retirement.
    ///
    /// # Errors
    /// Fails if an older service refuses retirement, a newer protocol is running,
    /// the helper is missing, or startup (including waiting for its lock) exceeds 10 seconds.
    pub fn ensure(dir: &Path, helper: &Path) -> Result<Self> {
        Self::ensure_as(dir, helper, None)
    }
    /// `ensure` with a client name, as for `connect_as`.
    ///
    /// # Errors
    /// As for `ensure`.
    pub fn ensure_as(dir: &Path, helper: &Path, client: Option<&str>) -> Result<Self> {
        Self::ensure_until(dir, helper, client, Instant::now() + TIMEOUT)
    }
    fn ensure_until(
        dir: &Path,
        helper: &Path,
        client: Option<&str>,
        until: Instant,
    ) -> Result<Self> {
        if let Ok(mut connected) = Self::connect_until(dir, client, until) {
            // After an update, an idle service of the previous build is replaced by this one's
            // helper; one with running work keeps serving until the person restarts it.
            match retire_build_until(dir, helper, false, until) {
                Ok(true) => {}
                Err(e) if e.is::<RetirementRefused>() => {
                    connected.outdated = read_endpoint(dir)
                        .is_some_and(|e| build_age(&e, helper) == BuildAge::Updated);
                    return Ok(connected);
                }
                Ok(false) | Err(_) => return Ok(connected),
            }
        }
        private_dir(dir)?;
        // Waiting for other launchers also consumes the startup budget.
        let startup = lock(&dir.join("startup.lock"))?;
        loop {
            match startup.try_lock() {
                Ok(()) => break,
                Err(std::fs::TryLockError::WouldBlock) => {
                    remaining(until).context("Session service startup lock unavailable")?;
                    std::thread::sleep(Duration::from_millis(10));
                }
                Err(e) => return Err(e.into()),
            }
        }
        let mut spawned: Option<Instant> = None;
        let mut retired = false;
        loop {
            let error = match Self::connect_until(dir, client, until) {
                Ok(client) => return Ok(client),
                Err(e) => e,
            };
            if spawned.is_some()
                && let Ok(bytes) = std::fs::read(dir.join(STARTUP_ERROR))
                && let Ok(failure) = serde_json::from_slice::<StartupFailure>(&bytes)
            {
                return Err(failure.into());
            }
            if Instant::now() >= until {
                if spawned.is_some() {
                    let failure = StartupFailure::from_error(&error);
                    return Err(error.context(failure));
                }
                return Err(error.context("Session service unavailable; no work was restarted"));
            }
            if service_stopped(dir)?
                && spawned.is_none_or(|at| at.elapsed() >= Duration::from_secs(2))
            {
                let _ = std::fs::remove_file(dir.join(STARTUP_ERROR));
                spawn_helper(dir, helper).map_err(|e| {
                    let failure = StartupFailure::from_error(&e);
                    e.context(failure)
                })?;
                spawned = Some(Instant::now());
            } else if spawned.is_none() && !retired {
                // Transport failures may mean shutdown succeeded but its reply was lost.
                // Retry startup; only a confirmed running-work refusal warrants a prompt.
                match retire_outdated_until(dir, false, until) {
                    Ok(protocol) => retired = protocol.is_some(),
                    Err(e) if e.is::<RetirementRefused>() => return Err(e),
                    Err(_) => {}
                }
            }
            if let Some(wait) = until.checked_duration_since(Instant::now()) {
                std::thread::sleep(Duration::from_millis(100).min(wait));
            }
        }
    }
    /// Whether a transport error or timeout made this connection unusable.
    #[must_use]
    pub fn is_broken(&self) -> bool {
        self.broken
    }
    /// Send one request and wait for its reply.
    ///
    /// # Errors
    /// Fails if the service reports an error, or on transport errors and timeouts,
    /// after which the client is broken and every later call fails.
    pub fn call<T: DeserializeOwned>(&mut self, request: Request) -> Result<T> {
        with_pending_briefing(request, |request| self.call_inner(request))
    }
    fn call_inner<T: DeserializeOwned>(&mut self, request: Request) -> Result<T> {
        anyhow::ensure!(!self.broken, "Session service connection was lost");
        let timeout = match request {
            // Validators and readiness gates take as long as they take.
            Request::ActionRun { .. } => None,
            Request::BuildControl { .. }
            | Request::FinishPlanning { .. }
            | Request::Build { .. }
            | Request::Fix { .. }
            | Request::Start { .. }
            | Request::BranchApply { .. }
            | Request::MergeCleanup { .. }
            | Request::Restart { .. }
            | Request::NewConversation { .. }
            | Request::ResetConversation { .. }
            | Request::ResumeConversation { .. }
            | Request::Resume { .. }
            | Request::ChatResume { .. }
            | Request::Stop { .. }
            | Request::StopAll
            | Request::Forget { .. }
            | Request::Shutdown { .. }
            | Request::ActionStopGroup { .. }
            | Request::TerminalCloseGuard { .. }
            | Request::EndTask { .. } => Some(SLOW_TIMEOUT),
            _ => Some(TIMEOUT),
        };
        let response = (|| -> Result<Response> {
            self.stream.set_read_timeout(timeout)?;
            write_frame(&mut self.stream, &request)?;
            read_frame(&mut self.stream)
        })();
        let response = match response {
            Ok(response) => response,
            Err(e) => {
                self.broken = true;
                return Err(e);
            }
        };
        if let Some(error) = response.error {
            bail!("{error}");
        }
        Ok(serde_json::from_value(response.result)?)
    }
}

/// Shut down a running service with a lower protocol, persisting its records.
/// Returns its protocol, or `None` if it is gone, current, or newer than this build.
/// Legacy services refuse only for running work: connected apps with exited
/// terminals do not prevent retirement. Close older apps before upgrading.
///
/// # Errors
/// Fails on a confirmed running-work refusal, another service error, or transport failure.
pub fn retire_outdated(dir: &Path, stop_running: bool) -> Result<Option<u32>> {
    let timeout = if stop_running { SLOW_TIMEOUT } else { TIMEOUT };
    retire_outdated_until(dir, stop_running, Instant::now() + timeout)
}
fn retire_outdated_until(dir: &Path, stop_running: bool, until: Instant) -> Result<Option<u32>> {
    let refusals = RETIREMENT_REFUSALS.get_or_init(Mutex::default);
    let Ok(bytes) = std::fs::read(dir.join("endpoint.json")) else {
        refusals.lock().unwrap().remove(dir);
        return Ok(None);
    };
    let endpoint: Endpoint = serde_json::from_slice(&bytes)?;
    if endpoint.protocol >= PROTOCOL || service_stopped(dir)? {
        refusals.lock().unwrap().remove(dir);
        return Ok(None);
    }
    {
        let mut cached = refusals.lock().unwrap();
        if let Some((instance, refusal)) = cached.get(dir) {
            if instance == &endpoint.instance && !stop_running {
                return Err(refusal.clone().into());
            }
            if instance != &endpoint.instance {
                cached.remove(dir);
            }
        }
    }
    match retire(&endpoint, stop_running, until) {
        Ok(()) => {
            refusals.lock().unwrap().remove(dir);
            Ok(Some(endpoint.protocol))
        }
        Err(e) => {
            if let Some(refusal) = e.downcast_ref::<RetirementRefused>() {
                refusals
                    .lock()
                    .unwrap()
                    .insert(dir.into(), (endpoint.instance, refusal.clone()));
            }
            Err(e)
        }
    }
}

/// Shut down a service of this protocol whose binary predates `helper`, as an app update leaves
/// behind, and wait for it to exit so the next connection starts `helper`. Returns whether one
/// was retired. With `stop_running`, its running work ends; its records persist for resuming.
///
/// # Errors
/// Fails on a running-work refusal ([`RetirementRefused`]), another service error, or a
/// transport failure or timeout.
pub fn retire_outdated_build(dir: &Path, helper: &Path, stop_running: bool) -> Result<bool> {
    let timeout = if stop_running { SLOW_TIMEOUT } else { TIMEOUT };
    retire_build_until(dir, helper, stop_running, Instant::now() + timeout)
}
fn retire_build_until(
    dir: &Path,
    helper: &Path,
    stop_running: bool,
    until: Instant,
) -> Result<bool> {
    let Some(endpoint) = read_endpoint(dir) else {
        return Ok(false);
    };
    let age = build_age(&endpoint, helper);
    // Running work of a service that may belong to another install is never stopped from here.
    if age == BuildAge::Current
        || (age == BuildAge::Legacy && stop_running)
        || service_stopped(dir)?
    {
        return Ok(false);
    }
    retire(&endpoint, stop_running, until)?;
    while !service_stopped(dir)? {
        remaining(until).context("The previous session service is still stopping")?;
        std::thread::sleep(Duration::from_millis(10));
    }
    Ok(true)
}

/// Authenticate using the endpoint's protocol. Normal clients first require a
/// matching protocol; retirement uses the older service's stable handshake.
fn connect_endpoint(
    endpoint: &Endpoint,
    client: Option<&str>,
    until: Instant,
) -> Result<TcpStream> {
    let address = std::net::SocketAddr::from(([127, 0, 0, 1], endpoint.port));
    let mut stream =
        TcpStream::connect_timeout(&address, remaining(until)?.min(Duration::from_secs(2)))?;
    stream.set_nodelay(true)?;
    {
        let mut wire = DeadlineStream {
            stream: &mut stream,
            until,
        };
        write_frame(
            &mut wire,
            &Hello {
                protocol: endpoint.protocol,
                token: endpoint.token.clone(),
                client: client.map(Into::into),
            },
        )?;
        let response: Response = read_frame(&mut wire)?;
        if let Some(error) = response.error {
            bail!("{error}");
        }
    }
    stream.set_read_timeout(Some(TIMEOUT))?;
    stream.set_write_timeout(Some(TIMEOUT))?;
    Ok(stream)
}
/// The handshake and Shutdown wire formats are shared by every protocol version
/// (`retire_wire_format_is_stable`). The automatic path uses the startup deadline;
/// only explicit stopping gets the longer grace period.
fn retire(endpoint: &Endpoint, stop_running: bool, until: Instant) -> Result<()> {
    let mut stream = connect_endpoint(endpoint, None, until)?;
    let mut wire = DeadlineStream {
        stream: &mut stream,
        until,
    };
    write_frame(&mut wire, &Request::Shutdown { stop_running })?;
    let response: Response = read_frame(&mut wire)?;
    if let Some(error) = response.error {
        if error == SHUTDOWN_REFUSED {
            return Err(RetirementRefused {
                protocol: endpoint.protocol,
            }
            .into());
        }
        bail!("{error}");
    }
    Ok(())
}

/// True when no service process holds the lifetime lock.
fn service_stopped(dir: &Path) -> Result<bool> {
    let service_lock = lock(&dir.join("service.lock"))?;
    if service_lock.try_lock().is_ok() {
        service_lock.unlock()?;
        return Ok(true);
    }
    Ok(false)
}

fn spawn_helper(dir: &Path, helper: &Path) -> Result<()> {
    anyhow::ensure!(
        helper.is_file(),
        "Session helper missing at {}. Build/install patchbay-sessiond alongside Patchbay.",
        helper.display()
    );
    // Sets its own creation flags below.
    #[allow(clippy::disallowed_methods)]
    let mut command = std::process::Command::new(helper);
    command.arg(dir);
    let log_path = dir.join("service.log");
    let mut options = std::fs::OpenOptions::new();
    options.create(true).append(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    if std::fs::metadata(&log_path).is_ok_and(|m| m.len() > 128 * 1024) {
        atomic_write(&log_path, b"")?;
    }
    command
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(options.open(log_path)?);
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // A windowless console of its own rather than DETACHED_PROCESS, which Windows lets
        // override CREATE_NO_WINDOW: a helper with no console at all gives every console
        // program it starts without the flag a new visible window. Being its own console
        // already keeps the desktop's Ctrl events away; CREATE_NEW_PROCESS_GROUP would also
        // disable Ctrl+C for every terminal program it starts.
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = command.spawn().context("Starting session helper")?;
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}
#[derive(Default)]
struct Events {
    // PTY generations are unique across sessions, even after a restart.
    recovery: HashMap<u64, RecoveryStatus>,
    end: u64,
    bytes: usize,
    ring: VecDeque<(usize, Envelope)>,
}
impl Events {
    /// Capture an owned batch; serialization must happen after releasing the ring lock.
    fn batch(&self, instance: &str, after: u64) -> Batch {
        let first = self.ring.front().map_or(self.end, |(_, e)| e.sequence);
        let gap = self
            .ring
            .front()
            .is_some_and(|(_, e)| after.saturating_add(1) < e.sequence);
        let skip =
            usize::try_from(after.saturating_add(1).saturating_sub(first)).unwrap_or(usize::MAX);
        Batch {
            instance_id: instance.to_owned(),
            end: self.end,
            gap,
            events: if after >= self.end {
                Vec::new()
            } else {
                self.ring
                    .range(skip.min(self.ring.len())..)
                    .take(POLL_LIMIT)
                    .map(|(_, e)| e.clone())
                    .collect()
            },
        }
    }
}
#[derive(Clone)]
struct Viewer {
    client: String,
    viewer: String,
    order: u64,
}
pub struct Service {
    pty: Arc<PtyManager>,
    /// Graph actions per project: each runs one operation at a time, and
    /// projects never wait on or cancel each other.
    actions: Mutex<HashMap<String, Arc<GraphActions>>>,
    records: Mutex<BTreeMap<String, Record>>,
    /// The session id and launch request whose process is being spawned: at most one,
    /// since a launch holds `operation` throughout. Summaries list that request only once
    /// its spawn succeeded, so a lookup by request id never reports a launch that may
    /// still fail and be rolled back.
    spawning: Mutex<HashMap<String, Reservation>>,
    spawned: std::sync::Condvar,
    builds: crate::build::Reservations,
    events: Mutex<Events>,
    viewers: Mutex<BTreeMap<String, Vec<Viewer>>>,
    /// Open connections per client name; viewers are dropped with the last one.
    connections: Mutex<HashMap<String, usize>>,
    /// Sessions that exited since the serve loop last looked for resume hints.
    exited: Mutex<Vec<String>>,
    confirmed: Mutex<Vec<(String, u64, Adapter, String)>>,
    maintenance: Mutex<HashMap<String, MaintenanceLease>>,
    operation: operations::Keys,
    inputs: operations::Keys,
    admission: Mutex<()>,
    submissions: Mutex<HashMap<String, (u64, u64)>>,
    bulk_stop: Mutex<()>,
    persistence: Mutex<output::Files>,
    instance: String,
    dir: PathBuf,
    /// Records, lifecycle or replies changed: persisted within `SAVE_DIRTY`.
    dirty: AtomicBool,
    /// Output, status, activity or progress changed: persisted within `SAVE_DEFERRED`.
    deferred_dirty: AtomicBool,
    shutdown: AtomicBool,
    stopping: AtomicBool,
    clients: AtomicUsize,
    authority: AtomicUsize,
    /// Desktop app processes watched by [`Service::watch_owner`], keyed by pid and start
    /// time with each owner's `stop_on_exit` setting.
    owners: Mutex<HashMap<OwnerId, bool>>,
}
/// A process identified by its id and start time, so a reused id isn't mistaken for it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
struct OwnerId {
    pid: u32,
    start_time: u64,
}
/// The start times of currently running processes in `pids` (excluding zombies/dead).
fn running_start_times(pids: &[u32]) -> HashMap<u32, u64> {
    use sysinfo::{Pid, ProcessRefreshKind, ProcessStatus, ProcessesToUpdate, System};
    if pids.is_empty() {
        return HashMap::new();
    }
    let targets: Vec<Pid> = pids.iter().copied().map(Pid::from_u32).collect();
    let mut system = System::new();
    system.refresh_processes_specifics(
        ProcessesToUpdate::Some(&targets),
        false,
        ProcessRefreshKind::nothing(),
    );
    pids.iter()
        .copied()
        .filter_map(|pid| {
            system
                .process(Pid::from_u32(pid))
                .filter(|p| !matches!(p.status(), ProcessStatus::Zombie | ProcessStatus::Dead))
                .map(|p| (pid, p.start_time()))
        })
        .collect()
}
/// The start time of `pid` while it runs (not a zombie awaiting its parent), else `None`.
fn running_start_time(pid: u32) -> Option<u64> {
    running_start_times(&[pid]).remove(&pid)
}
/// How often the serve loop checks that the owner still runs.
const OWNER_CHECK: Duration = Duration::from_secs(1);
struct MaintenanceLease {
    project_id: String,
    component_ids: Vec<String>,
    expires: Instant,
}
const SAVE_DIRTY: Duration = Duration::from_millis(500);
const SAVE_DEFERRED: Duration = Duration::from_secs(30);
fn read_records(path: &Path) -> Result<BTreeMap<String, Record>> {
    let damaged = |reason| HistoryDamaged(Damage::new::<BTreeMap<String, Record>>(path, reason));
    let bytes = match std::fs::read(path) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(BTreeMap::new()),
        Err(e) => return Err(damaged(e.to_string()).into()),
    };
    Ok(serde_json::from_slice(&bytes).map_err(|e| damaged(e.to_string()))?)
}

/// Repair session history while no service can write it.
/// # Errors
/// Fails for a running service, invalid previous history or a filesystem error.
pub fn recover_history(dir: &Path, choice: Choice) -> Result<()> {
    let startup = lock(&dir.join("startup.lock"))?;
    startup.lock()?;
    let lifetime = lock(&dir.join("service.lock"))?;
    let until = Instant::now() + Duration::from_secs(2);
    while lifetime.try_lock().is_err() {
        anyhow::ensure!(Instant::now() < until, "Session service is still running");
        std::thread::sleep(Duration::from_millis(20));
    }
    let path = dir.join("sessions.json");
    if read_records(&path).is_ok() {
        return Ok(());
    }
    match choice {
        Choice::SetAside => recovery::set_aside(&path),
        Choice::Restore => {
            let bytes = std::fs::read(recovery::previous(&path))?;
            serde_json::from_slice::<BTreeMap<String, Record>>(&bytes)
                .context("Invalid previous session history")?;
            recovery::replace_damaged(&path, &bytes)
        }
    }
}

fn damaged_floor(dir: &Path) -> Result<u64> {
    let mut floor = 0;
    let entries = match std::fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(floor),
        Err(e) => return Err(e.into()),
    };
    for entry in entries {
        let name = entry?.file_name();
        if let Some(stamp) = name
            .to_str()
            .and_then(|n| n.strip_prefix("sessions.damaged-"))
            .and_then(|n| n.strip_suffix(".json"))
            .and_then(|n| n.parse::<u64>().ok())
        {
            floor = floor.max(stamp);
        }
    }
    Ok(floor)
}

impl Service {
    fn load(dir: &Path) -> Result<Arc<Self>> {
        let mut records = read_records(&dir.join("sessions.json"))?;
        let files = output::Files::load(dir, &mut records)?;
        for record in records.values_mut() {
            if record.briefing_backup.is_none() {
                record.briefing_backup = crate::context::briefing_backup(&record.spec);
            }
            // A record without a snapshot was saved mid-launch; nothing runs it any more, and
            // clients read a snapshot-less, uninterrupted record as a session still starting.
            if record.snapshot.is_none() {
                record.interrupted = true;
            }
            // Only the latest snapshot is known to belong to Record.spec. Older legacy
            // history has no folder metadata, so preserve None instead of guessing.
            if let Some(snapshot) = &mut record.snapshot
                && snapshot.launch_directory.is_none()
            {
                snapshot.launch_directory = Some(record.spec.cwd.clone());
            }
            if let Some(s) = &mut record.snapshot
                && s.running
            {
                s.running = false;
                record.interrupted = true;
            }
            record.history.iter_mut().for_each(|s| s.running = false);
            trim_history(&mut record.history);
        }
        let generation = records
            .values()
            .flat_map(|r| r.snapshot.iter().chain(r.history.iter()))
            .map(|s| s.generation)
            .max()
            .unwrap_or(0)
            .max(damaged_floor(dir)?);
        anyhow::ensure!(
            generation < u64::MAX,
            "Invalid persisted process generation"
        );
        Ok(Arc::new(Self {
            pty: Arc::new(PtyManager::with_generation_floor(generation)),
            actions: Mutex::default(),
            records: Mutex::new(records),
            spawning: Mutex::default(),
            spawned: Default::default(),
            builds: crate::build::Reservations::load(dir),
            events: Mutex::default(),
            viewers: Mutex::default(),
            connections: Mutex::default(),
            exited: Mutex::default(),
            confirmed: Mutex::default(),
            maintenance: Mutex::default(),
            operation: Default::default(),
            inputs: Default::default(),
            admission: Mutex::new(()),
            submissions: Mutex::default(),
            bulk_stop: Mutex::new(()),
            persistence: Mutex::new(files),
            instance: uuid::Uuid::new_v4().to_string(),
            dir: dir.into(),
            dirty: AtomicBool::new(true),
            deferred_dirty: AtomicBool::new(false),
            shutdown: AtomicBool::new(false),
            stopping: AtomicBool::new(false),
            clients: AtomicUsize::new(0),
            authority: AtomicUsize::new(0),
            owners: Mutex::default(),
        }))
    }
    /// Remove owners that are no longer running. Returns `true` when the last live owner
    /// has exited and at least one owner that just exited asked to stop sessions.
    fn prune_exited_owners(owners: &mut HashMap<OwnerId, bool>) -> bool {
        if owners.is_empty() {
            return false;
        }
        let pids: Vec<u32> = owners.keys().map(|id| id.pid).collect();
        let alive = running_start_times(&pids);
        let mut exited_wants_stop = false;
        owners.retain(|id, stop_on_exit| {
            if alive.get(&id.pid) == Some(&id.start_time) {
                true
            } else {
                exited_wants_stop |= *stop_on_exit;
                false
            }
        });
        owners.is_empty() && exited_wants_stop
    }
    /// Watch `pid` (see [`Request::Owner`]); a process that isn't running is not added.
    /// If all previously registered owners have already died and one asked to stop, stops
    /// the service first so a fast restart can't cancel that stop.
    fn set_owner(&self, pid: u32, stop_on_exit: bool) -> Result<()> {
        let should_stop = {
            let mut owners = self.owners.lock().unwrap();
            let stop = Self::prune_exited_owners(&mut owners);
            if !stop
                && !self.shutdown.load(Ordering::Acquire)
                && let Some(start_time) = running_start_time(pid)
            {
                owners.insert(OwnerId { pid, start_time }, stop_on_exit);
            }
            stop
        };
        if should_stop {
            self.stop_all(true, true)?;
            anyhow::bail!("Previous owner exited; service is shutting down");
        }
        Ok(())
    }
    /// Once the last live owner has exited, forget exited owners and, if one asked to,
    /// stop every session and the service on another thread (the serve loop keeps serving
    /// until that finishes). Returns the stop's thread, if one started.
    fn watch_owner(self: &Arc<Self>) -> Option<std::thread::JoinHandle<()>> {
        let should_stop = {
            let mut owners = self.owners.lock().unwrap();
            Self::prune_exited_owners(&mut owners)
        };
        if !should_stop {
            return None;
        }
        let service = self.clone();
        Some(std::thread::spawn(move || {
            if let Err(e) = service.stop_all(true, true) {
                eprintln!("Couldn't stop sessions after Patchbay exited: {e}");
            }
        }))
    }
    fn stop_all(&self, shutdown: bool, stop_running: bool) -> Result<()> {
        // Serialize bulk requests without holding locks needed by launches or rollback.
        let _bulk_stop = self.bulk_stop.lock().unwrap();
        if stop_running {
            self.builds.cancel(None)?;
        }
        {
            let _operation = self.admission.lock().unwrap();
            anyhow::ensure!(
                stop_running
                    || (!self.pty.has_running() && self.spawning.lock().unwrap().is_empty()),
                SHUTDOWN_REFUSED
            );
            self.stopping.store(true, Ordering::Release);
        }
        self.operation.drain();
        // Launches now fail under the operation lock. Never hold that lock (or
        // the registry lock) while acquiring a project's graph lock.
        let actions: Vec<_> = self.actions.lock().unwrap().values().cloned().collect();
        for action in actions {
            action.reset();
        }
        let result = (|| {
            if stop_running {
                let runs = self.pty.begin_stop_all();
                self.pty.finish_stop_all(&runs)?;
            }
            if shutdown {
                self.persist()?;
                self.shutdown.store(true, Ordering::Release);
            }
            Ok(())
        })();
        let _operation = self.admission.lock().unwrap();
        self.stopping.store(false, Ordering::Release);
        result
    }
    fn check_maintenance_block(&self, project_id: &str, components: &[String]) -> Result<()> {
        let mut leases = self.maintenance.lock().unwrap();
        leases.retain(|_, lease| lease.expires > Instant::now());
        anyhow::ensure!(
            !leases.values().any(|lease| lease.project_id == project_id
                && lease.component_ids.iter().any(|id| components.contains(id))),
            "Map maintenance is applying; retry after it finishes"
        );
        Ok(())
    }
    fn actions_for(&self, project_id: &str) -> Arc<GraphActions> {
        self.actions
            .lock()
            .unwrap()
            .entry(project_id.into())
            .or_default()
            .clone()
    }
    fn snapshot(&self, id: &str) -> Option<Snapshot> {
        self.snapshot_with(id, usize::MAX)
    }
    fn snapshot_with(&self, id: &str, limit: usize) -> Option<Snapshot> {
        self.pty.snapshot_with(id, limit).or_else(|| {
            let records = self.records.lock().unwrap();
            let s = records.get(id)?.snapshot.as_ref()?;
            Some(Snapshot {
                data: s.data[s.data.len().saturating_sub(limit)..].to_vec(),
                launch_directory: s.launch_directory.clone(),
                notice: s.notice.clone(),
                status: s.status.clone(),
                activity: s.activity.clone(),
                progress: s.progress.clone(),
                replies: s.replies.clone(),
                ..*s
            })
        })
    }
    /// Every record with its live snapshot, output included, for persistence.
    #[cfg(test)]
    fn list(&self) -> Vec<Record> {
        self.records
            .lock()
            .unwrap()
            .values()
            .map(|r| Record {
                id: r.id.clone(),
                metadata: r.metadata.clone(),
                spec: r.spec.clone(),
                snapshot: self.pty.snapshot(&r.id).or_else(|| r.snapshot.clone()),
                history: r.history.clone(),
                launch_command: r.launch_command.clone(),
                restart_context: r.restart_context.clone(),
                briefing_backup: r.briefing_backup.clone(),
                role_briefed: false,
                conversation_briefing: r.conversation_briefing.clone(),
                interrupted: r.interrupted,
                request_ids: r.request_ids.clone(),
                handed_to: r.handed_to.clone(),
            })
            .collect()
    }
    /// Records without output, environment or launch internals, for clients.
    /// Never copies a backlog. Request ids are listed once their launch has spawned,
    /// so clients can recover a launch whose reply they lost.
    fn summaries(&self) -> Vec<Record> {
        let bare = |s: &Snapshot, include_activity: bool| Snapshot {
            launch_directory: s.launch_directory.clone(),
            data: Vec::new(),
            notice: s.notice.clone(),
            status: s.status.clone(),
            replies: Vec::new(),
            last_reply: s
                .last_reply
                .or_else(|| s.replies.last().map(|r| r.sequence)),
            activity: if include_activity {
                s.activity.clone()
            } else {
                Vec::new()
            },
            progress: if include_activity {
                s.progress.clone()
            } else {
                Vec::new()
            },
            ..*s
        };
        let records = self.records.lock().unwrap();
        let spawning = self.spawning.lock().unwrap();
        records
            .values()
            .map(|r| {
                let mut request_ids = r.request_ids.clone();
                if spawning
                    .get(&r.id)
                    .is_some_and(|pending| request_ids.last() == Some(&pending.request))
                {
                    request_ids.pop();
                }
                let mut spec = r.spec.clone();
                spec.env.clear();
                spec.resume_command = None;
                spec.command.clone_from(&r.metadata.command);
                Record {
                    id: r.id.clone(),
                    metadata: r.metadata.clone(),
                    spec,
                    snapshot: self
                        .pty
                        .summary(&r.id)
                        .as_ref()
                        .or(r.snapshot.as_ref())
                        .map(|s| bare(s, true)),
                    history: r.history.iter().map(|s| bare(s, false)).collect(),
                    launch_command: String::new(),
                    restart_context: None,
                    briefing_backup: None,
                    role_briefed: r.spec.briefing_inlined
                        && r.briefing_backup
                            .as_deref()
                            .is_some_and(crate::orchestration::chat::has_current_role),
                    conversation_briefing: r.conversation_briefing.clone(),
                    interrupted: r.interrupted,
                    request_ids,
                    handed_to: r.handed_to.clone(),
                }
            })
            .collect()
    }
    fn persist(&self) -> Result<()> {
        self.persistence.lock().unwrap().persist(self)
    }
    /// Consume dirty flags before writing so concurrent updates survive the save.
    fn save_if_due(
        &self,
        prompt_due: bool,
        deferred_due: bool,
        write: impl FnOnce() -> Result<()>,
    ) -> Result<bool> {
        let prompt = prompt_due && self.dirty.swap(false, Ordering::AcqRel);
        let deferred =
            (prompt || deferred_due) && self.deferred_dirty.swap(false, Ordering::AcqRel);
        if !prompt && !deferred {
            return Ok(false);
        }
        if let Err(error) = write() {
            // Retry the entire snapshot, including any deferred updates consumed above.
            self.dirty.store(true, Ordering::Release);
            if deferred {
                self.deferred_dirty.store(true, Ordering::Release);
            }
            return Err(error);
        }
        Ok(true)
    }
    fn owns(&self, client: &str, id: &str, viewer: &str) -> bool {
        self.viewers
            .lock()
            .unwrap()
            .get(id)
            .and_then(|v| v.iter().max_by_key(|v| v.order))
            .is_some_and(|v| v.client == client && v.viewer == viewer)
    }
    fn claim(&self, client: &str, id: String, viewer: String, claim: bool) {
        let mut viewers = self.viewers.lock().unwrap();
        let own = viewers.entry(id).or_default();
        let order = self.authority.fetch_add(1, Ordering::Relaxed) as u64 + 1;
        match own
            .iter_mut()
            .find(|v| v.client == client && v.viewer == viewer)
        {
            Some(v) if claim => v.order = order,
            Some(_) => {}
            None => own.push(Viewer {
                client: client.into(),
                viewer,
                order: if claim || own.is_empty() { order } else { 0 },
            }),
        }
    }
    fn connected(&self, client: &str) {
        *self
            .connections
            .lock()
            .unwrap()
            .entry(client.into())
            .or_default() += 1;
    }
    fn disconnected(&self, client: &str) {
        let mut connections = self.connections.lock().unwrap();
        let count = connections.entry(client.into()).or_default();
        *count = count.saturating_sub(1);
        if *count == 0 {
            connections.remove(client);
            for viewers in self.viewers.lock().unwrap().values_mut() {
                viewers.retain(|v| v.client != client);
            }
        }
    }
    /// Read the resume hints providers print as they exit, from the tail of each
    /// finished run. Runs outside the event path, which holds the backlog lock.
    fn capture_conversations(&self) {
        let confirmed = std::mem::take(&mut *self.confirmed.lock().unwrap());
        // Only the latest confirmation per session matters; each status event queues one.
        let mut handled = std::collections::HashSet::new();
        for (id, generation, adapter, conversation) in confirmed.into_iter().rev() {
            if !handled.insert(id.clone())
                || self
                    .pty
                    .snapshot_with(&id, 0)
                    .is_none_or(|s| s.generation != generation)
            {
                continue;
            }
            let mut records = self.records.lock().unwrap();
            if let Some(record) = records.get_mut(&id)
                && !record.metadata.conversation_pinned
                && record.metadata.adapter == Some(adapter)
                && record.metadata.conversation_id.as_ref() != Some(&conversation)
            {
                record.metadata.conversation_id = Some(conversation);
                self.dirty.store(true, Ordering::Release);
            }
        }
        let exited = std::mem::take(&mut *self.exited.lock().unwrap());
        for id in exited {
            let Some(tail) = self.pty.snapshot_with(&id, CAPTURE_TAIL) else {
                continue;
            };
            let mut records = self.records.lock().unwrap();
            let Some(record) = records.get_mut(&id) else {
                continue;
            };
            if record.metadata.conversation_pinned
                || tail.status.agent.as_ref().is_some_and(|a| a.authoritative)
            {
                continue;
            }
            if let Some(adapter) = record.metadata.adapter
                && let Some(conversation) = adapter.capture(&String::from_utf8_lossy(&tail.data))
            {
                record.metadata.conversation_id = Some(conversation);
                self.dirty.store(true, Ordering::Release);
            }
        }
    }
    fn start(
        self: &Arc<Self>,
        request: String,
        metadata: Metadata,
        spec: SessionSpec,
    ) -> Result<String> {
        // Planners can resume even without a readable fingerprint.
        let restart_context = restart_context(&metadata, &spec).ok().flatten();
        self.start_fresh(request, metadata, spec, restart_context, StartMode::Normal)
    }
    /// [`Self::start`] with its restart fingerprint already computed.
    fn start_fresh(
        self: &Arc<Self>,
        request: String,
        metadata: Metadata,
        mut spec: SessionSpec,
        restart_context: Option<String>,
        mode: StartMode<'_>,
    ) -> Result<String> {
        let _pending = briefing::PendingBriefing::new(&spec);
        // Keep a service-owned copy before spawning. A timed-out sender can always remove
        // its pending file without invalidating a launch that the service accepted.
        crate::context::retain_owned_briefing(&mut spec)?;
        let candidate = crate::context::owned_briefing(&spec);
        let result = self.start_with_command(request, metadata, spec, None, mode, restart_context);
        // A rejected or idempotent launch must not leave its pending briefing behind.
        if let Some(file) = candidate {
            self.remove_unused_briefing(&file);
        }
        result
    }
    fn remove_unused_briefing(&self, file: &Path) {
        if !self
            .records
            .lock()
            .unwrap()
            .values()
            .any(|record| crate::context::owned_briefing(&record.spec).as_deref() == Some(file))
        {
            crate::context::remove_owned_briefing_file(file);
        }
    }
    /// Drop stopped sessions' records and retained output in one pass, and the
    /// owned briefings no remaining record uses. The caller holds the operation lock.
    fn forget_stopped(&self, ids: &[String]) {
        let stopped: Vec<_> = ids.iter().filter(|id| !self.pty.is_running(id)).collect();
        if stopped.is_empty() {
            return;
        }
        let (briefings, used) = {
            let mut records = self.records.lock().unwrap();
            let briefings: HashSet<_> = stopped
                .iter()
                .filter_map(|id| records.remove(*id))
                .filter_map(|record| crate::context::owned_briefing(&record.spec))
                .collect();
            let used: HashSet<_> = records
                .values()
                .filter_map(|record| crate::context::owned_briefing(&record.spec))
                .collect();
            (briefings, used)
        };
        for file in briefings.difference(&used) {
            crate::context::remove_owned_briefing_file(file);
        }
        for id in stopped {
            self.pty.forget(id);
        }
        self.dirty.store(true, Ordering::Release);
    }
    /// Stop a task's environments and sessions in every project, so none keeps
    /// running in a worktree about to be removed; with `forget`, drop their records.
    fn end_task(self: &Arc<Self>, task: &str, forget: bool) -> Result<()> {
        // Never hold the operation lock while acquiring a project's graph lock.
        let actions: Vec<_> = self
            .actions
            .lock()
            .unwrap()
            .iter()
            .map(|(project_id, actions)| (project_id.clone(), actions.clone()))
            .collect();
        // The task's environments and its other terminals share one stop-command grace, so
        // removal stays within the request's deadline.
        let deadline = Instant::now() + crate::pty::STOP_COMMAND_GRACE;
        for (project_id, actions) in actions {
            let terminals = ServiceTerminals {
                service: self.clone(),
                project_id: &project_id,
                project: None,
            };
            let epoch = actions.epoch();
            actions.stop_task(&project_id, task, epoch, &terminals, deadline)?;
        }
        let task_ids = || -> Vec<String> {
            self.records
                .lock()
                .unwrap()
                .values()
                .filter(|r| r.metadata.task.as_deref() == Some(task))
                .map(|r| r.id.clone())
                .collect()
        };
        // Stop commands run before the operation lock, so other launches needn't wait for
        // them. Exited runs' too: removing the worktree must not leave their containers up.
        let ids = task_ids();
        self.pty
            .prepare_stop_until(&self.pty.current_runs(&ids, true), deadline);
        // Launches take the operation lock, so none of the task's can start meanwhile.
        let mut keys: Vec<_> = self
            .records
            .lock()
            .unwrap()
            .values()
            .filter(|r| r.metadata.task.as_deref() == Some(task))
            .map(|r| project_key(&r.metadata.project_id))
            .collect();
        keys.push(task_key(task));
        let _operation = self.operation(keys);
        let ids = task_ids();
        let runs = self.pty.begin_stop(|id| ids.iter().any(|i| i == id));
        self.pty.finish_stop_all(&runs)?;
        if forget {
            self.forget_stopped(&ids);
        }
        Ok(())
    }
    fn start_with_command(
        self: &Arc<Self>,
        request: String,
        mut metadata: Metadata,
        mut spec: SessionSpec,
        resumed: Option<Resumed>,
        mode: StartMode<'_>,
        restart_context: Option<String>,
    ) -> Result<String> {
        anyhow::ensure!(!request.is_empty(), "Launch request ID required");
        let id = crate::model::task_session_id(
            &metadata.project_id,
            &metadata.component_id,
            &metadata.terminal_id,
            metadata.task.as_deref(),
        );
        spec.id.clone_from(&id);
        if let Some(adapter) = metadata.adapter {
            spec.env.insert(
                crate::agent_hooks::PROVIDER_ENV.into(),
                adapter.name().into(),
            );
        }
        // A launch that can't work is refused before it stops anything. The checks wait on a shell
        // and the network, so they hold no lock, and a retried or refused launch skips them.
        let retried = self
            .records
            .lock()
            .unwrap()
            .get(&id)
            .is_some_and(|r| r.request_ids.contains(&request));
        if !retried && matches!(mode, StartMode::Build(_) | StartMode::Fix { .. }) {
            // Resolve credentials without retaining them before retiring the planner or reviewer.
            let _ = crate::profiles::launch_token(&spec.command)?;
        }
        if !retried && (mode.new_conversation() || !self.pty.is_running(&id)) {
            crate::opencode::check_launch(&spec.command, &spec.cwd, &spec.env)?;
        }
        // Keep the original command in history so changing the auto-approval switch
        // works for resumed conversations, including native review follow-ups.
        let runtime_command =
            crate::context::runtime_command(metadata.kind, &spec.command, &spec.env)?;
        let mut keys = repos(&spec.cwd);
        keys.push(project_key(&metadata.project_id));
        if let Some(task) = &metadata.task {
            keys.push(task_key(task));
        }
        let _operation = self.operation(keys);
        let admission = self.admission.lock().unwrap();
        anyhow::ensure!(
            !self.stopping.load(Ordering::Acquire),
            "Sessions are stopping; retry after they finish"
        );
        self.check_maintenance_block(
            &metadata.project_id,
            std::slice::from_ref(&metadata.component_id),
        )?;
        anyhow::ensure!(
            !self.shutdown.load(Ordering::Acquire),
            "Session service is shutting down; no work was started"
        );
        if let Some(r) = self.records.lock().unwrap().get(&id)
            && r.request_ids.contains(&request)
        {
            if matches!(mode, StartMode::Build(_)) {
                anyhow::ensure!(
                    r.request_ids.last() == Some(&request)
                        && (r.snapshot.is_some() || self.pty.summary(&id).is_some()),
                    "Build delivery uncertain. Inspect the original Builder."
                );
            }
            return Ok(id);
        }
        if let StartMode::NewConversation {
            generation: Some(generation),
        } = mode
        {
            anyhow::ensure!(
                self.snapshot_with(&id, 0)
                    .is_some_and(|s| s.generation == generation),
                "The session generation changed"
            );
        }
        anyhow::ensure!(
            mode.new_conversation() || !self.pty.is_running(&id),
            TERMINAL_RUNNING
        );
        let cwd = spec.cwd.canonicalize()?;
        // A person's own launch is never refused for a merge agent holding the worktree; only
        // automated work (and a merge agent itself) must wait for it.
        let blocker = if spec.manual && !spec.exclusive_cwd {
            None
        } else {
            self.records
                .lock()
                .unwrap()
                .values()
                .filter_map(|r| {
                    if (mode.new_conversation() && r.id == id)
                        || !(spec.exclusive_cwd || r.spec.exclusive_cwd)
                        || !self.pty.is_running(&r.id)
                    {
                        return None;
                    }
                    // Chat's lead lives in the project folder and coordinates without editing
                    // files, so a merge into that checkout runs beside it.
                    if spec.exclusive_cwd
                        && !r.spec.exclusive_cwd
                        && r.spec.purpose == crate::pty::LaunchPurpose::Chat
                    {
                        return None;
                    }
                    if !folders_overlap(&cwd, &r.spec.cwd) {
                        return None;
                    }
                    let reason = if !r.spec.exclusive_cwd && r.metadata.kind == TerminalKind::Agent
                    {
                        let live = self.pty.summary(&r.id);
                        if self.pending_submission(&r.id, live.as_ref()) {
                            "is receiving a prompt"
                        } else {
                            agent_destination_blocker(live.as_ref())?
                        }
                    } else {
                        "is running"
                    };
                    Some((r.metadata.name.clone(), r.spec.exclusive_cwd, reason))
                })
                // A merge agent's reservation is named first.
                .max_by_key(|(_, exclusive, _)| *exclusive)
        };
        let blocker = blocker.or_else(|| {
            self.spawning
                .lock()
                .unwrap()
                .values()
                .find(|r| {
                    (r.exclusive || spec.exclusive_cwd)
                        && (!spec.manual || spec.exclusive_cwd)
                        && (r.exclusive || r.purpose != crate::pty::LaunchPurpose::Chat)
                        && folders_overlap(&cwd, &r.cwd)
                })
                .map(|r| (r.name.clone(), r.exclusive, "is starting"))
        });
        if let Some((name, exclusive, reason)) = blocker {
            if exclusive {
                bail!("{WORKTREE_BUSY} by “{name}”; stop it there first");
            }
            // Only a merge agent's own launch gets here; `WORKTREE_BUSY` stays its reservation's.
            bail!(
                "A merge needs its destination to itself, but “{name}” {reason} there. Wait for it to finish or stop it first"
            );
        }
        if let (Some(adapter), Some(conversation)) = (metadata.adapter, &metadata.conversation_id) {
            let running = self.records.lock().unwrap().values().any(|r| {
                r.metadata.adapter == Some(adapter)
                    && r.metadata.conversation_id.as_ref() == Some(conversation)
                    // A fix stops the reviewer it continues, below.
                    && !matches!(mode, StartMode::Fix { handoff, continues: true } if handoff.reviewer == r.id)
                    && self.pty.is_running(&r.id)
            });
            anyhow::ensure!(
                !running
                    && !self
                        .spawning
                        .lock()
                        .unwrap()
                        .values()
                        .any(|r| r.adapter == Some(adapter)
                            && r.conversation.as_ref() == Some(conversation)),
                "Conversation is already running; reconnect instead"
            );
        }
        self.spawning
            .lock()
            .unwrap()
            .insert(id.clone(), Reservation::new(&request, &metadata, &spec));
        let ticket = operations::Ticket(self, id.clone());
        drop(admission);
        // All validation and briefing preparation precedes stopping. Hold the operation
        // lock through stop/spawn so another window cannot replace the same slot between them.
        if mode.new_conversation()
            && let Some(snapshot) = self.pty.snapshot_with(&id, 0)
        {
            // Run the old run's stop command without blocking other launches, then validate
            // again, since anything may have changed meanwhile.
            // A Restart stops the old run with the terminal's current stop command, so an edit
            // made while it ran applies to it.
            self.pty.refresh_stop_command(&spec);
            if self.pty.stop_command_pending(&id, snapshot.generation) {
                drop(ticket);
                drop(_operation);
                self.pty.prepare_stop(&[(id.clone(), snapshot.generation)]);
                let result = self.start_with_command(
                    request,
                    metadata,
                    spec,
                    resumed,
                    mode,
                    restart_context,
                );
                // Its stop command ran, so a refused restart still finishes stopping it rather
                // than leave it running, marked stopped, without what it started.
                if result.is_err() {
                    let _ = self.pty.stop_generation(&id, snapshot.generation);
                }
                return result;
            }
            self.pty.stop_generation(&id, snapshot.generation)?;
        }
        if let StartMode::Fix { handoff, continues } = mode
            && let Some(generation) = crate::fix::claim(
                &self.dir,
                handoff,
                continues,
                &self.summaries(),
                &metadata,
                &spec,
            )?
        {
            self.pty.stop_generation(&handoff.reviewer, generation)?;
        }
        let mut attempt = if let StartMode::Build(transition) = mode {
            let (path, attempt, stop) = transition.begin(
                &self.dir,
                &self.summaries(),
                &request,
                &metadata,
                &mut spec,
                &|generation| self.pty.plan_dialog_open(generation),
            )?;
            if let Some((source, generation)) = stop
                && let Err(error) = self.pty.stop_generation(&source, generation)
            {
                attempt.finish(&path, crate::build::State::FailedBeforeDelivery)?;
                return Err(error);
            }
            Some((path, attempt, spec.cwd.clone(), metadata.task.clone()))
        } else {
            None
        };
        spec.env.remove(crate::context::CHECKED_PERMISSIONS_ENV);
        spec.env
            .retain(|key, _| !key.eq_ignore_ascii_case(crate::agent_hooks::AUTO_APPROVED_ENV));
        // Every launch path (desktop, CLI, extensions and graph actions) records the task name.
        // A resumed or older request can keep its retained title if the task is no longer stored.
        if let Some(task) = metadata.task.as_deref()
            && let Ok(task) = crate::tasks::stored(Path::new(&metadata.project_root), task)
        {
            metadata.task_title = Some(task.title);
        }
        let snapshot = self.snapshot(&id);
        let mut records = self.records.lock().unwrap();
        let mut previous = records.remove(&id);
        if let Some(token) = spec.env.get_mut(crate::agent_bridge::TOKEN_ENV)
            && previous
                .as_ref()
                .is_some_and(|r| r.spec.env.get(crate::agent_bridge::TOKEN_ENV) == Some(token))
        {
            *token = crate::agent_bridge::new_id();
        }
        // Move retained output into the new record; keep enough to undo a failed spawn.
        let mut history = previous
            .as_mut()
            .map_or_else(Vec::new, |r| std::mem::take(&mut r.history));
        let previous_history_len = history.len();
        if let Some(mut snapshot) = snapshot {
            if snapshot.launch_directory.is_none() {
                snapshot.launch_directory = previous.as_ref().map(|r| r.spec.cwd.clone());
            }
            history.push(snapshot);
        }
        let mut requests = previous
            .as_ref()
            .map_or_else(Vec::new, |r| r.request_ids.clone());
        // Under the records lock, so no summary sees the request before it is marked spawning.

        requests.push(request);
        // Only recent launches can be retried; older request ids are useless.
        requests.drain(..requests.len().saturating_sub(16));
        // Only a Resume reuses the recorded briefing. A restart or fix wrote its own, often to the
        // same path.
        let reuses_briefing = resumed.as_ref().is_some_and(|r| !r.relaunch);
        let (original_command, conversation_briefing) =
            resumed.map_or((None, None), |r| (Some(r.command), r.briefing));
        let briefing_backup = previous
            .as_ref()
            .filter(|_| reuses_briefing)
            .filter(|r| {
                r.spec.env.get(crate::context::CONTEXT_ENV)
                    == spec.env.get(crate::context::CONTEXT_ENV)
            })
            .and_then(|r| r.briefing_backup.clone())
            .or_else(|| crate::context::briefing_backup(&spec));
        records.insert(
            id.clone(),
            Record {
                id: id.clone(),
                metadata,
                spec: spec.clone(),
                briefing_backup,
                role_briefed: false,
                conversation_briefing,
                snapshot: None,
                history,
                launch_command: original_command.unwrap_or_else(|| spec.command.clone()),
                interrupted: false,
                restart_context,
                request_ids: requests,
                handed_to: None,
            },
        );
        drop(records);
        if let Some(command) = runtime_command {
            spec.env
                .insert(crate::agent_hooks::AUTO_APPROVED_ENV.into(), "1".into());
            spec.command = command;
        }
        // The record keeps these for a restart; long text must not reach the process environment.
        spec.env.remove(PLAN_BRIEF_ENV);
        spec.env.remove(PLAN_REQUEST_ENV);
        // Only this launch should report the restart outcome. Keep later Resume notices intact.
        if let StartMode::RestartNotice(message) = mode {
            prepend_notice(&mut spec, message.into());
        }
        let mut delivering = false;
        let spawned = self
            .pty
            .spawn_inner(spec, self.clone(), mode == StartMode::Managed, || {
                if let Some((path, attempt, root, task)) = &mut attempt {
                    attempt.before_spawn(path, root, task.as_deref())?;
                    delivering = true;
                }
                Ok(())
            });
        if let Err(e) = spawned {
            let mut records = self.records.lock().unwrap();
            let failed = records.remove(&id).unwrap();

            if let Some(mut r) = previous {
                r.history = failed.history;
                r.history.truncate(previous_history_len);
                records.insert(id, r);
            }
            drop(records);
            if let Some((path, attempt, ..)) = attempt {
                anyhow::ensure!(
                    !delivering || e.is::<crate::pty::NoProcess>(),
                    "Build delivery uncertain. Inspect the original Builder."
                );
                attempt.finish(&path, crate::build::State::FailedBeforeDelivery)?;
            }
            return Err(e);
        }
        drop(ticket);
        // Trim only after success so a rejected launch preserves all of the old history.
        if let Some(r) = self.records.lock().unwrap().get_mut(&id) {
            trim_history(&mut r.history);
        }
        // Only a fix that started owns the conversation; a refused one leaves it to the reviewer.
        if let StartMode::Fix {
            handoff,
            continues: true,
        } = mode
            && let Some(r) = self.records.lock().unwrap().get_mut(&handoff.reviewer)
        {
            r.handed_to = Some(id.clone());
        }
        if let Some(previous) = previous
            && let Some(file) = crate::context::owned_briefing(&previous.spec)
        {
            self.remove_unused_briefing(&file);
        }
        self.dirty.store(true, Ordering::Release);
        if let Some((path, attempt, ..)) = attempt {
            let persisted = self.persist();
            let confirmed = attempt.finish(&path, crate::build::State::Confirmed);
            anyhow::ensure!(
                persisted.is_ok() && confirmed.is_ok(),
                "Build delivery uncertain. Builder started but its session or receipt could not be saved. Inspect the original Builder."
            );
        }
        Ok(id)
    }
    /// Start a fix, continuing the reviewer's conversation when it safely can. A failure after
    /// that choice is reported, never answered with a second, fresh agent.
    fn fix(
        self: &Arc<Self>,
        request: String,
        mut metadata: Metadata,
        mut spec: SessionSpec,
        handoff: &crate::fix::Handoff,
    ) -> Result<String> {
        let id = crate::model::task_session_id(
            &metadata.project_id,
            &metadata.component_id,
            &metadata.terminal_id,
            metadata.task.as_deref(),
        );
        // The reviewer is already handed over by the time a lost reply is retried.
        if self
            .records
            .lock()
            .unwrap()
            .get(&id)
            .is_some_and(|r| r.request_ids.contains(&request))
        {
            return Ok(id);
        }
        let context = restart_context(&metadata, &spec).ok().flatten();
        let reviewer = self
            .records
            .lock()
            .unwrap()
            .get(&handoff.reviewer)
            .filter(|r| {
                r.metadata.project_id == metadata.project_id
                    && r.metadata.component_id == crate::model::REVIEW_SCOPE
            })
            .cloned();
        let conversation = reviewer.as_ref().and_then(|r| {
            r.metadata
                .adapter
                .filter(|_| !r.metadata.conversation_pinned)
                .and_then(|adapter| {
                    let snapshot = self.pty.snapshot_with(&r.id, CAPTURE_TAIL);
                    restart_conversation(adapter, snapshot.as_ref().or(r.snapshot.as_ref())?)
                })
                .or_else(|| r.metadata.conversation_id.clone())
        });
        let native = reviewer
            .as_ref()
            .is_some_and(|r| native_codex_review(&r.metadata, &r.spec));
        let route = crate::fix::route(
            handoff,
            reviewer.as_ref(),
            conversation,
            native,
            &metadata,
            &spec,
        )?;
        let outcome = route.outcome();
        prepend_notice(&mut spec, outcome);
        let crate::fix::Route::Continue {
            conversation,
            command,
        } = route
        else {
            let mode = StartMode::Fix {
                handoff,
                continues: false,
            };
            return self.start_fresh(request, metadata, spec, context, mode);
        };
        metadata.conversation_id = Some(conversation);
        // Like a resume, keep the launch command: a later Resume or New conversation uses it.
        let original = std::mem::replace(&mut spec.command, command);
        self.start_with_command(
            request,
            metadata,
            spec,
            Some(Resumed {
                command: original,
                briefing: None,
                relaunch: true,
            }),
            StartMode::Fix {
                handoff,
                continues: true,
            },
            context,
        )
    }
    fn new_conversation(
        self: &Arc<Self>,
        request: String,
        metadata: Metadata,
        spec: SessionSpec,
    ) -> Result<String> {
        self.fresh_conversation(request, metadata, spec, None)
    }
    fn reset_conversation(
        self: &Arc<Self>,
        id: &str,
        request: String,
        generation: u64,
        purpose: Option<crate::pty::LaunchPurpose>,
    ) -> Result<String> {
        let (mut metadata, mut spec, backup) = {
            let records = self.records.lock().unwrap();
            let r = records.get(id).context("Unknown session")?;
            if r.request_ids.contains(&request) {
                return Ok(id.into());
            }
            let mut spec = r.spec.clone();
            if let Some(purpose) = purpose {
                spec.purpose = purpose;
            }
            // Chat resets a lead on its own, so a stored manual launch never carries over.
            spec.manual = false;
            // A resumed process's command includes its conversation ID. Restore the
            // original launch before choosing its fresh, non-kickoff resume template.
            if !r.launch_command.is_empty() {
                spec.command.clone_from(&r.launch_command);
            }
            (r.metadata.clone(), spec, r.briefing_backup.clone())
        };
        crate::context::restore_briefing(&spec, backup.as_deref())?;
        use_current_settings(&mut metadata, &mut spec, None);
        // fresh_conversation owns its input briefing, so give it an independent
        // copy; a rejected reset must never delete the current session's file.
        crate::context::retain_owned_briefing(&mut spec)?;
        self.fresh_conversation(request, metadata, spec, Some(generation))
    }
    /// Stop the slot's current run and resume `conversation` in it. Missing provider history is
    /// refused before the request is recorded, so the caller may reuse the identity for a reset.
    fn resume_conversation(
        self: &Arc<Self>,
        id: &str,
        request: String,
        generation: u64,
        conversation: String,
        purpose: Option<crate::pty::LaunchPurpose>,
    ) -> Result<String> {
        anyhow::ensure!(
            crate::adapters::valid_id(&conversation),
            "Invalid conversation ID"
        );
        let (mut metadata, mut spec, launch_command, restart_context, backup, briefing) = {
            let records = self.records.lock().unwrap();
            let r = records.get(id).context("Unknown session")?;
            if r.request_ids.contains(&request) {
                return Ok(id.into());
            }
            (
                r.metadata.clone(),
                r.spec.clone(),
                r.launch_command.clone(),
                r.restart_context.clone(),
                r.briefing_backup.clone(),
                // Another conversation began with a briefing this record doesn't know.
                r.conversation_briefing
                    .as_ref()
                    .filter(|_| r.metadata.conversation_id.as_ref() == Some(&conversation))
                    .map(|_| original_briefing(r)),
            )
        };
        anyhow::ensure!(
            metadata.kind == TerminalKind::Agent
                && (!metadata.component_id.starts_with('@')
                    || matches!(
                        metadata.component_id.as_str(),
                        crate::model::PLAN_SCOPE | crate::model::TASK_ROOT_SCOPE
                    ))
                && metadata.extension_id.is_none()
                && !spec.rerun_on_resume,
            "Resuming a conversation is available only for interactive component, planner and task agents"
        );
        if let Some(purpose) = purpose {
            spec.purpose = purpose;
        }
        // Chat switches a lead on its own, so a stored manual launch never carries over.
        spec.manual = false;
        // The provider may rename a resumed conversation; capture keeps following it.
        metadata.conversation_id = Some(conversation);
        metadata.conversation_pinned = false;
        crate::context::restore_briefing(&spec, backup.as_deref())?;
        let restart_context = use_current_settings(&mut metadata, &mut spec, restart_context);
        let launch_command = crate::opencode::current_launch(&launch_command);
        let prepared = prepare_resume(&metadata, &mut spec, &launch_command)?;
        let resumed = prepared.resumed(briefing, &metadata, &spec);
        let _ = crate::profiles::launch_token(&spec.command)?;
        self.start_with_command(
            request,
            metadata,
            spec,
            Some(resumed),
            StartMode::NewConversation {
                generation: Some(generation),
            },
            restart_context,
        )
    }
    fn fresh_conversation(
        self: &Arc<Self>,
        request: String,
        mut metadata: Metadata,
        mut spec: SessionSpec,
        generation: Option<u64>,
    ) -> Result<String> {
        let _pending = briefing::PendingBriefing::new(&spec);
        anyhow::ensure!(
            metadata.kind == TerminalKind::Agent
                && (!metadata.component_id.starts_with('@')
                    || matches!(
                        metadata.component_id.as_str(),
                        crate::model::PLAN_SCOPE | crate::model::TASK_ROOT_SCOPE
                    ))
                && metadata.extension_id.is_none()
                && !spec.rerun_on_resume,
            "New conversation is available only for interactive component, planner and task agents"
        );
        validate_fresh_command(&spec.command)?;
        spec.command = spec
            .resume_command
            .clone()
            .unwrap_or_else(|| spec.command.clone());
        validate_fresh_command(&spec.command)?;
        crate::adapters::require_executable(&spec.command, &spec.cwd, &spec.env)?;
        let _ = crate::profiles::launch_token(&spec.command)?;
        metadata.conversation_id = None;
        metadata.conversation_pinned = false;
        crate::context::retain_owned_briefing(&mut spec)?;
        let candidate = crate::context::owned_briefing(&spec);
        let context = restart_context(&metadata, &spec).ok().flatten();
        let result = self.start_with_command(
            request,
            metadata,
            spec,
            None,
            StartMode::NewConversation { generation },
            context,
        );
        if let Some(file) = candidate {
            self.remove_unused_briefing(&file);
        }
        result
    }

    fn restart(
        self: &Arc<Self>,
        request_id: String,
        metadata: Metadata,
        spec: SessionSpec,
    ) -> Result<String> {
        let _pending = briefing::PendingBriefing::new(&spec);
        let id = crate::model::task_session_id(
            &metadata.project_id,
            &metadata.component_id,
            &metadata.terminal_id,
            metadata.task.as_deref(),
        );
        let planner = metadata.kind == TerminalKind::Agent
            && metadata.component_id == crate::model::PLAN_SCOPE;
        // Read only what Restart needs; records also carry earlier runs' output.
        let known = self.records.lock().unwrap().get(&id).map(|r| {
            (
                r.request_ids.contains(&request_id),
                r.restart_context.clone(),
                r.metadata.command.clone(),
                r.spec.resume_command.clone(),
                r.metadata.adapter,
                r.spec.cwd.clone(),
            )
        });
        let Some((retried, recorded_context, recorded_command, recorded_resume, adapter, cwd)) =
            known
        else {
            return self.start(request_id, metadata, spec);
        };
        if retried {
            return Ok(id);
        }
        if let Some(r) = self.records.lock().unwrap().get(&id) {
            check_handed(r)?;
        }
        // Planners can resume even without a readable fingerprint.
        let context = restart_context(&metadata, &spec).ok().flatten();
        let mismatch = planner_restart_mismatch(&metadata, &spec, adapter, &cwd);
        let matches = if planner {
            mismatch.is_none()
        } else {
            metadata.kind == TerminalKind::Agent
                && metadata.adapter.is_some()
                && context.is_some()
                && (context == recorded_context
                // A native review reruns afresh: its resume can't fall back, and a refused
                // model may have left no conversation.
                || !native_codex_review(&metadata, &spec)
                    && only_model_changed(
                        &metadata,
                        &spec,
                        &recorded_command,
                        recorded_resume.as_deref(),
                        recorded_context.as_deref(),
                    ))
        };
        let mut notice = mismatch
            .filter(|_| planner)
            .map(|reason| format!("Started a new conversation · {reason}"));
        if matches {
            // Read the final native hooks and output only for a matching restart.
            self.refresh_restart_conversation(&id);
            let (conversation_id, conversation_pinned, original) = self
                .records
                .lock()
                .unwrap()
                .get(&id)
                .map(|r| {
                    (
                        r.metadata.conversation_id.clone(),
                        r.metadata.conversation_pinned,
                        planner.then(|| original_briefing(r)),
                    )
                })
                .context("Unknown session")?;
            // Resume the conversation with this launch's credentials, briefing and names.
            let mut resume_metadata = metadata.clone();
            // A newly pinned conversation began with a briefing this record doesn't know.
            let original = original.map(|digest| {
                if metadata.conversation_pinned && metadata.conversation_id != conversation_id {
                    String::new()
                } else {
                    digest
                }
            });
            if !resume_metadata.conversation_pinned {
                resume_metadata.conversation_id = conversation_id;
                resume_metadata.conversation_pinned = conversation_pinned;
            }
            let mut resumed = spec.clone();
            crate::context::retain_owned_briefing(&mut resumed)?;
            let candidate = crate::context::owned_briefing(&resumed);
            let launch_command = resumed.command.clone();
            match prepare_resume(&resume_metadata, &mut resumed, &launch_command) {
                Ok(prepared) => {
                    let mut launch = prepared.resumed(original, &resume_metadata, &resumed);
                    launch.relaunch = true;
                    let earlier = launch.briefing.as_ref().is_some_and(|b| b.outdated).then(|| {
                        format!(
                            "Resumed with its earlier briefing · ask the planner to read {} for current highlights and plan",
                            crate::context::context_file_var()
                        )
                    });
                    let mode = earlier
                        .as_deref()
                        .map_or(StartMode::Normal, StartMode::RestartNotice);
                    // Return launch errors: a lost reply must never cause a fresh launch.
                    let result = self.start_with_command(
                        request_id,
                        resume_metadata,
                        resumed,
                        Some(launch),
                        mode,
                        context,
                    );
                    if let Some(file) = candidate {
                        self.remove_unused_briefing(&file);
                    }
                    return result;
                }
                Err(error) => {
                    if let Some(file) = candidate {
                        self.remove_unused_briefing(&file);
                    }
                    // OpenCode can fail to answer while it still has the conversation.
                    let unanswered = resume_metadata.adapter == Some(Adapter::OpenCode)
                        && !error.is::<crate::adapters::HistoryUnavailable>();
                    if unanswered || native_codex_review(&resume_metadata, &resumed) {
                        return Err(error);
                    }
                    if planner {
                        notice = Some(format!("Started a new conversation · {error}"));
                    }
                }
            }
        }
        let mode = notice
            .as_deref()
            .map_or(StartMode::Normal, StartMode::RestartNotice);
        self.start_fresh(request_id, metadata, spec, context, mode)
    }

    fn refresh_restart_conversation(&self, id: &str) {
        let Some(snapshot) = self.pty.snapshot_with(id, CAPTURE_TAIL) else {
            return;
        };
        if snapshot.running {
            return;
        }
        let mut records = self.records.lock().unwrap();
        let Some(record) = records.get_mut(id) else {
            return;
        };
        if record.metadata.conversation_pinned {
            return;
        }
        let Some(adapter) = record.metadata.adapter else {
            return;
        };
        if let Some(conversation) = restart_conversation(adapter, &snapshot)
            && record.metadata.conversation_id.as_ref() != Some(&conversation)
        {
            record.metadata.conversation_id = Some(conversation);
            self.dirty.store(true, Ordering::Release);
        }
    }
    #[cfg(test)]
    fn resume(self: &Arc<Self>, id: &str, request_id: String) -> Result<String> {
        self.resume_with_purpose(id, request_id, None, false, None)
    }
    fn resume_with_purpose(
        self: &Arc<Self>,
        id: &str,
        request_id: String,
        purpose: Option<crate::pty::LaunchPurpose>,
        manual: bool,
        read_only_lead: Option<bool>,
    ) -> Result<String> {
        let (mut metadata, mut spec, launch_command, restart_context, briefing_backup, briefing) = {
            let records = self.records.lock().unwrap();
            let r = records.get(id).context("Unknown session")?;
            if r.request_ids.contains(&request_id) {
                return Ok(id.into());
            }
            check_handed(r)?;
            (
                r.metadata.clone(),
                r.spec.clone(),
                r.launch_command.clone(),
                r.restart_context.clone(),
                r.briefing_backup.clone(),
                r.conversation_briefing
                    .as_ref()
                    .map(|_| original_briefing(r)),
            )
        };
        if let Some(purpose) = purpose {
            spec.purpose = purpose;
        }
        spec.manual = manual;
        crate::context::restore_briefing(&spec, briefing_backup.as_deref())?;
        let mut restart_context = use_current_settings(&mut metadata, &mut spec, restart_context);
        let mut launch_command = crate::opencode::current_launch(&launch_command);
        if let Some(enabled) = read_only_lead {
            restart_context = update_lead_permissions(
                &metadata,
                &mut spec,
                &mut launch_command,
                enabled,
                restart_context,
            );
        }
        let prepared = prepare_resume(&metadata, &mut spec, &launch_command)?;
        let resumed = prepared.resumed(briefing, &metadata, &spec);
        // Keep the original launch command for later resumes; context environment persists.
        self.start_with_command(
            request_id,
            metadata,
            spec,
            Some(resumed),
            StartMode::Normal,
            restart_context,
        )
    }
    /// The running or starting exclusive session (merge agent) reserving a non-`Chat` session's
    /// folder. Submitted prompts must wait so an open agent cannot resume editing while the merge
    /// runs; raw manual terminal input (`Request::Write`) cannot be intercepted here.
    fn destination_reservation(&self, id: &str) -> Option<String> {
        let (cwd, running) = {
            let records = self.records.lock().unwrap();
            let target = records.get(id)?;
            if target.spec.exclusive_cwd || target.spec.purpose == crate::pty::LaunchPurpose::Chat {
                return None;
            }
            let cwd = target.spec.cwd.clone();
            let running = records
                .values()
                .find(|r| {
                    r.id != id
                        && r.spec.exclusive_cwd
                        && self.pty.is_running(&r.id)
                        && folders_overlap(&cwd, &r.spec.cwd)
                })
                .map(|r| r.metadata.name.clone());
            (cwd, running)
        };
        running.or_else(|| {
            self.spawning
                .lock()
                .unwrap()
                .values()
                .find(|r| r.exclusive && folders_overlap(&cwd, &r.cwd))
                .map(|r| r.name.clone())
        })
    }
    fn pending_submission(&self, id: &str, live: Option<&crate::pty::Snapshot>) -> bool {
        let Some(live) = live.filter(|s| s.running) else {
            return false;
        };
        self.submissions
            .lock()
            .unwrap()
            .get(id)
            .is_some_and(|(g, since)| {
                *g == live.generation
                    && live
                        .status
                        .agent
                        .as_ref()
                        .is_none_or(|a| a.since_ms <= *since)
            })
    }
    fn submit_prompt(
        &self,
        client: &str,
        id: String,
        viewer: String,
        generation: u64,
        text: String,
        force: bool,
    ) -> Result<()> {
        let _operation = self.input(&id)?;
        // Force accepts a confirmed working turn as well as a ready prompt; authority,
        // generation and the absence of a pending approval gate both writes.
        let check = |reserved: bool| -> Result<()> {
            anyhow::ensure!(
                self.owns(client, &id, &viewer),
                "Viewer does not have terminal authority"
            );
            let snapshot = self
                .pty
                .snapshot_with(&id, 0)
                .ok_or_else(|| anyhow::anyhow!("Session not found"))?;
            anyhow::ensure!(
                snapshot.running && snapshot.generation == generation,
                "The session generation changed"
            );
            anyhow::ensure!(
                snapshot.chat_startup != Some(crate::status::ChatStartup::Pending),
                "Lead startup is pending; no message was sent"
            );
            if let Some(name) = self.destination_reservation(&id) {
                bail!(
                    "{WORKTREE_BUSY} by “{name}”; wait for it to finish or stop it before sending a prompt here"
                );
            }
            if !force && !reserved && self.pending_submission(&id, Some(&snapshot)) {
                bail!("A message already owns this ready prompt; wait for the next turn");
            }
            if force {
                anyhow::ensure!(
                    prompt_ready(&snapshot.status) || prompt_forceable(&snapshot.status),
                    "The agent is not confirmed working, or is waiting for an answer"
                );
            } else {
                anyhow::ensure!(
                    prompt_ready(&snapshot.status),
                    "The agent is not at a ready prompt"
                );
            }
            Ok(())
        };
        check(false)?;
        self.pty
            .write_generation(&id, generation, paste(&text).as_bytes())?;
        let since = self
            .pty
            .snapshot_with(&id, 0)
            .and_then(|s| s.status.agent.map(|a| a.since_ms))
            .unwrap_or(0);
        let previous = self
            .submissions
            .lock()
            .unwrap()
            .insert(id.clone(), (generation, since));
        let restore = || {
            let mut submissions = self.submissions.lock().unwrap();
            if let Some(prev) = previous {
                submissions.insert(id.clone(), prev);
            } else {
                submissions.remove(&id);
            }
        };
        std::thread::sleep(PROMPT_SUBMIT_DELAY);
        // Serialize the final reservation check and Enter write with Service::start admission so
        // a merge agent cannot claim the checkout between check(true) and sending `\r`.
        let _admission = self.admission.lock().unwrap();
        let result = check(true).and_then(|()| self.pty.write_generation(&id, generation, b"\r"));
        if let Err(error) = result {
            restore();
            return Err(PastedPrompt(error).into());
        }
        Ok(())
    }
    fn handle(self: &Arc<Self>, client: &str, request: Request) -> Result<serde_json::Value> {
        let result = match request {
            Request::List => serde_json::to_value(self.summaries())?,
            Request::BranchApply {
                root,
                expected_head,
                expected_branch,
                action,
            } => {
                let _operation = self.operation(repos(Path::new(&root)));
                serde_json::to_value(crate::branches::apply_if_idle(
                    &root,
                    &expected_head,
                    expected_branch.as_deref(),
                    &action,
                    &self.summaries(),
                )?)?
            }
            Request::MergeCleanup { project, request } => {
                let _operation = self.operation(repos(Path::new(&project.root)));
                crate::merges::cleanup_if_idle(&project, &request, &self.summaries())?;
                serde_json::Value::Null
            }
            Request::DetectionLaunch { id } => {
                let records = self.records.lock().unwrap();
                let launch = records
                    .get(&id)
                    .filter(|r| {
                        r.metadata.component_id == crate::model::MAP_SCOPE
                            && r.metadata.terminal_id == crate::stack_proposals::STACK_TERMINAL
                    })
                    .map(|r| crate::stack_proposals::Launch::from_env(&r.spec.env))
                    .unwrap_or_default();
                serde_json::to_value(launch)?
            }
            Request::PlannerScanOptions { id } => {
                let records = self.records.lock().unwrap();
                let options = records
                    .get(&id)
                    .filter(|r| r.metadata.component_id == crate::model::PLAN_SCOPE)
                    .map(|r| PlannerScanOptions::from_env(&r.spec.env))
                    .unwrap_or_default();
                serde_json::to_value(options)?
            }
            Request::AgentSession { token } => {
                // Bind token and generation under the launch lock. A lookup cannot straddle
                // replacement of a process in the same session slot.
                let start = Instant::now();
                let found = loop {
                    let records = self.records.lock().unwrap();
                    let Some(r) = records.values().find(|r| {
                        !token.is_empty()
                            && r.spec.env.get(crate::agent_bridge::TOKEN_ENV) == Some(&token)
                    }) else {
                        break None;
                    };
                    let pending = self.spawning.lock().unwrap();
                    if pending.contains_key(&r.id) {
                        drop(records);
                        drop(
                            self.spawned
                                .wait_timeout(
                                    pending,
                                    TIMEOUT
                                        .checked_sub(start.elapsed())
                                        .context("Agent launch timed out")?,
                                )
                                .unwrap(),
                        );
                        continue;
                    }
                    break self
                        .pty
                        .snapshot_with(&r.id, 0)
                        .filter(|s| s.running)
                        .map(|s| AgentSession {
                            id: r.id.clone(),
                            metadata: r.metadata.clone(),
                            generation: s.generation,
                        });
                };
                serde_json::to_value(found)?
            }
            Request::History { id, incarnation } => {
                let snapshot = self
                    .records
                    .lock()
                    .unwrap()
                    .get(&id)
                    .and_then(|r| r.history.get(incarnation))
                    .cloned();
                serde_json::to_value(snapshot)?
            }
            Request::BuildControl {
                project_id,
                task,
                control,
            } => {
                control.invalidate(&self.dir, &project_id, task.as_deref())?;
                let cancel = matches!(*control, crate::build::Control::Cancel { .. });
                let _operation = self.operation(vec![project_key(&project_id)]);
                let status =
                    control.apply(&self.dir, &project_id, task.as_deref(), &self.summaries())?;
                if let Some(status) = &status {
                    self.builds
                        .update(&self.dir, &project_id, task.as_deref(), status)?;
                }
                if cancel && let Some(owner) = status.as_ref().and_then(crate::build::Status::owner)
                {
                    self.pty.stop(owner);
                }
                serde_json::to_value(status)?
            }
            Request::FinishPlanning {
                project_id,
                task,
                root,
                transition,
            } => {
                let _operation = self.operation({
                    let mut keys = repos(Path::new(&root));
                    keys.push(project_key(&project_id));
                    keys
                });
                crate::build::check_idle(&self.dir, &self.summaries(), |r| {
                    r.metadata.project_id == project_id && r.metadata.task == task
                })?;
                if let Some((id, generation)) = transition.planner_run(
                    &self.summaries(),
                    &project_id,
                    task.as_deref(),
                    &root,
                    &|generation| self.pty.plan_dialog_open(generation),
                )? {
                    self.pty.stop_generation(&id, generation)?;
                }
                serde_json::Value::Null
            }
            Request::Build {
                request_id,
                metadata,
                spec,
                transition,
            } => {
                let context = restart_context(&metadata, &spec).ok().flatten();
                let result = self.start_fresh(
                    request_id.clone(),
                    *metadata,
                    spec,
                    context,
                    StartMode::Build(&transition),
                );
                self.builds.finish(&request_id);
                serde_json::to_value(result?)?
            }
            Request::Fix {
                request_id,
                metadata,
                spec,
                handoff,
            } => serde_json::to_value(self.fix(request_id, *metadata, spec, &handoff)?)?,
            Request::Start {
                request_id,
                metadata,
                spec,
            } => serde_json::to_value(self.start(request_id, *metadata, spec)?)?,
            Request::NewConversation {
                request_id,
                metadata,
                spec,
            } => serde_json::to_value(self.new_conversation(request_id, *metadata, spec)?)?,
            Request::ResetConversation {
                id,
                request_id,
                generation,
                purpose,
            } => serde_json::to_value(
                self.reset_conversation(&id, request_id, generation, purpose)?,
            )?,
            Request::Restart {
                request_id,
                metadata,
                spec,
            } => serde_json::to_value(self.restart(request_id, *metadata, spec)?)?,
            Request::Snapshot { id, output_limit } => {
                serde_json::to_value(self.snapshot_with(&id, output_limit.unwrap_or(usize::MAX)))?
            }
            Request::PreviewUrls { id } => {
                serde_json::to_value(self.snapshot(&id).map(|s| PreviewScan {
                    generation: s.generation,
                    running: s.running,
                    urls: crate::extensions::preview_urls(&s.data),
                }))?
            }
            Request::PreviewUrlsBatch { ids } => {
                let mut urls = Vec::new();
                for id in ids {
                    if let Some(snapshot) = self.snapshot(&id) {
                        for url in crate::extensions::preview_urls(&snapshot.data) {
                            if !urls.contains(&url) {
                                urls.push(url);
                            }
                        }
                    }
                }
                serde_json::to_value(urls)?
            }
            Request::Attach { id, viewer, claim } => {
                self.claim(client, id.clone(), viewer, claim);
                serde_json::to_value(self.snapshot(&id))?
            }
            Request::Claim { id, viewer, claim } => {
                self.claim(client, id, viewer, claim);
                serde_json::Value::Null
            }
            Request::Detach { id, viewer } => {
                if let Some(v) = self.viewers.lock().unwrap().get_mut(&id) {
                    v.retain(|v| v.client != client || v.viewer != viewer);
                }
                serde_json::Value::Null
            }
            Request::DetachViewer { viewer } => {
                for v in self.viewers.lock().unwrap().values_mut() {
                    v.retain(|v| v.client != client || v.viewer != viewer);
                }
                serde_json::Value::Null
            }
            Request::Write { id, viewer, data } => {
                anyhow::ensure!(
                    self.owns(client, &id, &viewer),
                    "Viewer does not have terminal authority"
                );
                self.pty.write(&id, data.as_bytes())?;
                serde_json::Value::Null
            }
            Request::Prompt {
                id,
                viewer,
                generation,
                text,
                force,
            } => {
                self.submit_prompt(client, id, viewer, generation, text, force)?;
                serde_json::Value::Null
            }
            Request::Interrupt {
                id,
                viewer,
                generation,
            } => {
                let _operation = self.input(&id)?;
                anyhow::ensure!(
                    self.owns(client, &id, &viewer),
                    "Viewer does not have terminal authority"
                );
                let snapshot = self
                    .pty
                    .snapshot_with(&id, 0)
                    .ok_or_else(|| anyhow::anyhow!("Session not found"))?;
                anyhow::ensure!(
                    snapshot.running && snapshot.generation == generation,
                    "The session generation changed"
                );
                anyhow::ensure!(
                    snapshot.chat_startup != Some(crate::status::ChatStartup::Pending),
                    "Lead startup is pending; nothing was interrupted"
                );
                let restored = self.pty.interrupt_generation(&id, generation)?;
                // The interrupted turn no longer owns the prompt it was given.
                self.submissions.lock().unwrap().remove(&id);
                if restored {
                    // Claude puts a prompt interrupted before any output back in its input,
                    // where the next message would be pasted after it. Ctrl+C clears a
                    // filled input and only hints at exiting on an empty one.
                    std::thread::sleep(INTERRUPT_CLEAR_DELAY);
                    let _ = self.pty.write_generation(&id, generation, b"\x03");
                }
                serde_json::Value::Null
            }
            Request::ChatPrompt {
                id,
                viewer,
                generation,
                text,
                force,
            } => {
                let outcome = match self.submit_prompt(client, id, viewer, generation, text, force)
                {
                    Ok(()) => ChatPrompt::Delivered,
                    Err(e) if e.is::<PastedPrompt>() => ChatPrompt::Uncertain {
                        error: e.to_string(),
                    },
                    Err(e) => ChatPrompt::Refused {
                        error: e.to_string(),
                    },
                };
                serde_json::to_value(outcome)?
            }
            Request::Resize {
                id,
                viewer,
                cols,
                rows,
            } => {
                anyhow::ensure!(cols > 0 && rows > 0, "Invalid terminal size");
                if self.owns(client, &id, &viewer) {
                    self.pty.resize(&id, cols, rows)?;
                }
                serde_json::Value::Null
            }
            Request::Stop { id } => {
                self.builds.cancel(Some(&id))?;
                let project = self
                    .records
                    .lock()
                    .unwrap()
                    .get(&id)
                    .map(|r| r.metadata.project_id.clone());
                let runs = self.pty.current_runs(std::slice::from_ref(&id), false);
                let stop = || {
                    // A stop command can take a while; launches elsewhere needn't wait for it.
                    self.pty.prepare_stop(&runs);
                    let _operation = self.operation(vec![self.session_key(&id)]);
                    self.pty.stop(&id);
                    Ok::<_, anyhow::Error>(())
                };
                let actions =
                    project.and_then(|project| self.actions.lock().unwrap().get(&project).cloned());
                if let Some(actions) = actions {
                    actions.with_session_stop_guard(&id, stop)?;
                    // Its stop command ran, so the stack no longer holds it (or, once empty,
                    // its components' scope).
                    if !self.pty.is_running(&id) {
                        actions.release_stopped(&runs);
                    }
                } else {
                    stop()?;
                }
                serde_json::Value::Null
            }
            Request::StopAll => {
                self.stop_all(false, true)?;
                serde_json::Value::Null
            }
            Request::Seen { id } => {
                if let Some(event) = self.pty.mark_seen(&id) {
                    self.emit(event);
                }
                serde_json::Value::Null
            }
            Request::Poll { after } => {
                let batch = self.events.lock().unwrap().batch(&self.instance, after);
                serde_json::to_value(batch)?
            }
            Request::Conversation {
                id,
                conversation_id,
            } => {
                anyhow::ensure!(
                    crate::adapters::valid_id(&conversation_id),
                    "Invalid conversation ID"
                );
                let mut records = self.records.lock().unwrap();
                let record = records.get_mut(&id).context("Unknown session")?;
                anyhow::ensure!(
                    record.metadata.adapter.is_some(),
                    "Select an agent adapter before setting a conversation ID"
                );
                record.metadata.conversation_id = Some(conversation_id);
                record.metadata.conversation_pinned = true;
                self.dirty.store(true, Ordering::Release);
                serde_json::Value::Null
            }
            Request::ChatBriefing { id } => {
                let records = self.records.lock().unwrap();
                let record = records.get(&id).context("Unknown session")?;
                let text = if let Some(backup) = &record.briefing_backup {
                    let mut end = backup.len().min(8000);
                    while !backup.is_char_boundary(end) {
                        end -= 1;
                    }
                    backup[..end].to_owned()
                } else if let Some(file) = record.spec.env.get(crate::context::CONTEXT_ENV) {
                    crate::plans::read_limited(std::fs::File::open(file)?, 8000)?.0
                } else {
                    String::new()
                };
                serde_json::to_value(text)?
            }
            Request::ResumeConversation {
                id,
                request_id,
                generation,
                conversation_id,
                purpose,
            } => serde_json::to_value(chat_resume_outcome(self.resume_conversation(
                &id,
                request_id,
                generation,
                conversation_id,
                purpose,
            )))?,
            Request::ChatResume {
                read_only_lead,
                id,
                request_id,
                manual,
            } => serde_json::to_value(chat_resume_outcome(self.resume_with_purpose(
                &id,
                request_id,
                Some(crate::pty::LaunchPurpose::Chat),
                manual,
                read_only_lead,
            )))?,
            Request::Resume {
                id,
                request_id,
                manual,
            } => serde_json::to_value(
                self.resume_with_purpose(&id, request_id, None, manual, None)?,
            )?,
            Request::Forget { id } => {
                let _operation = self.operation(vec![self.session_key(&id)]);
                anyhow::ensure!(
                    !self.pty.is_running(&id),
                    "Stop running work before forgetting it"
                );
                self.forget_stopped(std::slice::from_ref(&id));
                serde_json::Value::Null
            }
            Request::EndTask { task, forget } => {
                self.end_task(&task, forget)?;
                serde_json::Value::Null
            }
            Request::MaintenanceGuard {
                project_id,
                component_ids,
            } => {
                let ids: Vec<_> = self
                    .records
                    .lock()
                    .unwrap()
                    .values()
                    .filter(|r| {
                        r.metadata.project_id == project_id
                            && component_ids.contains(&r.metadata.component_id)
                    })
                    .map(|r| r.id.clone())
                    .collect();
                // Match graph launch's lock order: action state before service operation.
                // Keep graph state held until the lease blocks every affected launch.
                self.actions_for(&project_id).with_maintenance_guard(&ids, &component_ids, || {
                    let _operation = self.operation(vec![project_key(&project_id)]);
                    self.check_maintenance_block(&project_id, &component_ids)?;
                    anyhow::ensure!(!self.records.lock().unwrap().values().any(|r| r.metadata.project_id == project_id && component_ids.contains(&r.metadata.component_id) && self.pty.is_running(&r.id)), "Stop this component's live sessions in every task before changing its folder or removing it");
                    let token = uuid::Uuid::new_v4().to_string();
                    self.maintenance.lock().unwrap().insert(token.clone(), MaintenanceLease { project_id, component_ids: component_ids.clone(), expires: Instant::now() + Duration::from_secs(30) });
                    serde_json::to_value(token)
                        .map_err(Into::into)
                })?
            }
            Request::TerminalCloseGuard {
                project_id,
                component_id,
                terminal_id,
            } => {
                let component_ids = vec![component_id.clone()];
                let ids: Vec<_> = self
                    .records
                    .lock()
                    .unwrap()
                    .values()
                    .filter(|r| {
                        r.metadata.project_id == project_id
                            && r.metadata.component_id == component_id
                            && r.metadata.terminal_id == terminal_id
                    })
                    .map(|r| r.id.clone())
                    .collect();
                let actions = self.actions_for(&project_id);
                // Refuse up front what the guard would, before any stop command runs.
                actions.with_maintenance_guard(&ids, &component_ids, || Ok(()))?;
                self.check_maintenance_block(&project_id, &component_ids)?;
                // Stop commands run before the graph and operation locks, all at once, so other
                // work doesn't wait for them. Exited runs' too: closing must not leave their
                // containers up.
                let prepared: Vec<_> = self
                    .pty
                    .current_runs(&ids, true)
                    .into_iter()
                    .filter(|(id, generation)| self.pty.stop_command_pending(id, *generation))
                    .collect();
                self.pty.run_stop_commands_together(&prepared);
                let result = actions.with_maintenance_guard(&ids, &component_ids, || {
                    let _operation = self.operation(vec![project_key(&project_id)]);
                    self.check_maintenance_block(&project_id, &component_ids)?;
                    let token = uuid::Uuid::new_v4().to_string();
                    self.maintenance.lock().unwrap().insert(
                        token.clone(),
                        MaintenanceLease {
                            project_id: project_id.clone(),
                            component_ids: component_ids.clone(),
                            expires: Instant::now() + Duration::from_secs(30),
                        },
                    );
                    // Read again under the launch lock: a start may have completed while
                    // acquiring the graph guard. The lease rejects starts from every window.
                    let ids: Vec<_> = self
                        .records
                        .lock()
                        .unwrap()
                        .values()
                        .filter(|r| {
                            r.metadata.project_id == project_id
                                && r.metadata.component_id == component_id
                                && r.metadata.terminal_id == terminal_id
                        })
                        .map(|r| r.id.clone())
                        .collect();
                    for id in ids {
                        self.pty.stop(&id);
                    }
                    // The lease runs from when the terminal is closed, not from the request.
                    if let Some(lease) = self.maintenance.lock().unwrap().get_mut(&token) {
                        lease.expires = Instant::now() + Duration::from_secs(30);
                    }
                    serde_json::to_value(token).map_err(Into::into)
                });
                // Refused after all: only what ran a stop command finishes stopping, rather
                // than run on, marked stopped, without what it started.
                if result.is_err() {
                    for (id, generation) in &prepared {
                        let _ = self.pty.stop_generation(id, *generation);
                    }
                }
                result?
            }
            Request::MaintenanceRelease { project_id, token } => {
                let mut leases = self.maintenance.lock().unwrap();
                if leases
                    .get(&token)
                    .is_some_and(|lease| lease.project_id == project_id)
                {
                    leases.remove(&token);
                }
                serde_json::Value::Null
            }
            Request::ActionRun {
                project,
                plan,
                starter,
            } => {
                self.check_maintenance_block(&plan.project_id, &plan.component_ids())?;
                let actions = self.actions_for(&plan.project_id);
                let epoch = actions.epoch();
                let project_id = plan.project_id.clone();
                let terminals = ServiceTerminals {
                    service: self.clone(),
                    project_id: &project_id,
                    project: Some(&project),
                };
                // `execute` rebuilds the plan against `project`, as restricted.
                let report = actions.execute_as(&project, *plan, epoch, &terminals, &starter)?;
                serde_json::to_value(report)?
            }
            Request::ActionStopGroup {
                project_id,
                group_id,
                task,
                folder,
            } => {
                let terminals = ServiceTerminals {
                    service: self.clone(),
                    project_id: &project_id,
                    project: None,
                };
                let actions = self.actions_for(&project_id);
                let epoch = actions.epoch();
                serde_json::to_value(actions.stop_group_in(
                    &project_id,
                    &group_id,
                    task.as_deref(),
                    &folder,
                    epoch,
                    &terminals,
                )?)?
            }
            Request::ActionCancel {
                project_id,
                checkout,
            } => serde_json::to_value(
                self.actions_for(&project_id)
                    .cancel_validation_in(checkout.as_ref().map(|c| c.task.as_deref())),
            )?,
            Request::Shutdown { stop_running } => {
                self.stop_all(true, stop_running)?;
                serde_json::Value::Null
            }
            Request::Owner { pid, stop_on_exit } => {
                self.set_owner(pid, stop_on_exit)?;
                serde_json::Value::Null
            }
        };
        Ok(result)
    }
}
/// The next review must be a new conversation, and a fix may still be using this one.
fn check_handed(record: &Record) -> Result<()> {
    anyhow::ensure!(
        record.handed_to.is_none(),
        "This reviewer continued into Fix. Start a new review."
    );
    Ok(())
}
/// Check that resuming `record` stays within the folders the user has granted
/// now (`roots`): its working directory and every folder its recorded launch
/// added for the agent. Restoring a workspace doesn't restore grants, so a
/// resume must not quietly bring back access to a folder that is locked again.
///
/// # Errors
/// Fails naming the first folder that is no longer readable, or for a reviewer whose
/// conversation a fix continued.
pub fn check_resume(record: &Record, roots: &[PathBuf]) -> Result<()> {
    check_handed(record)?;
    for dir in std::iter::once(&record.spec.cwd).chain(&record.spec.dirs) {
        crate::files::resolve(roots, dir).with_context(|| {
            format!(
                "{} is locked. Allow it (Browse… or Add repo…) before resuming, or start a fresh session.",
                dir.display()
            )
        })?;
    }
    Ok(())
}

/// Graph actions' view of the service's terminals: launches are recorded like
/// any other start, under the project's identity.
struct ServiceTerminals<'a> {
    service: Arc<Service>,
    project_id: &'a str,
    /// The project launches belong to; `None` where nothing is launched.
    project: Option<&'a crate::Project>,
}
impl Terminals for ServiceTerminals<'_> {
    fn snapshot(&self, id: &str) -> Option<Snapshot> {
        self.service.pty.snapshot_with(id, 0)
    }
    fn output(&self, id: &str) -> Option<Snapshot> {
        self.service
            .pty
            .snapshot_with(id, crate::actions::START_FAILURE_OUTPUT)
    }
    fn is_running(&self, id: &str) -> bool {
        self.service.pty.is_running(id)
    }
    fn launch_matches(&self, spec: &SessionSpec) -> bool {
        self.service.pty.launch_matches(spec)
    }
    fn prepare(&self, commands: &[String]) -> Option<String> {
        // Docker answers before any terminal that needs it starts.
        (!cfg!(windows)
            && commands
                .iter()
                .any(|c| crate::container_runtime::uses_docker(c)))
        .then(|| {
            crate::container_runtime::ensure(
                &crate::container_runtime::Shell::login(),
                crate::container_runtime::START_TIMEOUT,
            )
        })
        .flatten()
    }
    fn launch(&self, launch: Launch) -> Result<()> {
        let Launch {
            spec,
            component_id,
            terminal,
            task,
        } = launch;
        let id = spec.id.clone();
        let project = self.project.context("Nothing may be launched here")?;
        let metadata = Metadata {
            device: terminal.device.clone(),
            model: launched_model(&terminal),
            project_id: self.project_id.into(),
            project_name: project.name.clone(),
            project_root: project.root.clone(),
            component_id,
            terminal_id: terminal.id.clone(),
            task,
            task_title: None,
            name: terminal.name.clone(),
            kind: terminal.kind,
            adapter: None,
            conversation_id: None,
            conversation_pinned: false,
            extension_id: None,
            command_id: None,
            key: None,
            declared: None,
            fix_selection: None,
            branch: None,
            lane: None,
            command: terminal.command.clone(),
        };
        let started = self.service.start_with_command(
            uuid::Uuid::new_v4().to_string(),
            metadata,
            spec,
            None,
            StartMode::Managed,
            None,
        )?;
        anyhow::ensure!(started == id, "Graph action session id mismatch for {id}");
        Ok(())
    }
    fn stop_generation(&self, id: &str, generation: u64) -> Result<()> {
        self.service.pty.stop_generation(id, generation)
    }
    fn stop_generation_until(&self, id: &str, generation: u64, deadline: Instant) -> Result<()> {
        self.service
            .pty
            .stop_generation_until(id, generation, deadline)
    }
    fn refresh_stop_command(&self, spec: &SessionSpec) {
        self.service.pty.refresh_stop_command(spec);
    }
}

fn validate_fresh_command(command: &str) -> Result<()> {
    let adapter = Adapter::default_for(command);
    let words = crate::context::launch_words(command).context(
        "Cannot validate this command; use a direct provider command for New conversation",
    )?;
    let (program, _) =
        crate::context::launch_program(command).context("Cannot locate provider executable")?;
    // Inline interpreter code is opaque: it can hide a resume invocation inside one
    // quoted argument. A script file or direct interactive executable remains supported.
    let executable = words[program]
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or_default();
    let interpreter = matches!(
        executable,
        "sh" | "bash"
            | "zsh"
            | "dash"
            | "fish"
            | "cmd"
            | "cmd.exe"
            | "powershell"
            | "powershell.exe"
            | "pwsh"
            | "pwsh.exe"
            | "python"
            | "python3"
            | "node"
            | "ruby"
            | "perl"
    );
    anyhow::ensure!(
        !interpreter
            || !words.iter().skip(program + 1).any(|word| {
                let flag = word.to_ascii_lowercase();
                matches!(
                    flag.split('=').next().unwrap_or_default(),
                    "-c" | "/c" | "-command" | "--command" | "-encodedcommand" | "-e" | "--eval"
                ) || (matches!(
                    executable,
                    "sh" | "bash" | "zsh" | "dash" | "fish" | "python" | "python3"
                ) && flag.starts_with('-')
                    && !flag.starts_with("--")
                    && flag[1..].contains('c'))
            }),
        "New conversation cannot validate inline script options; configure a direct interactive agent command or script file instead"
    );
    let mut arguments = words.iter().skip(program + 1).peekable();
    while let Some(word) = arguments.next() {
        let flag = word.split('=').next().unwrap_or(word);
        anyhow::ensure!(
            !matches!(
                flag,
                "resume"
                    | "--resume"
                    | "--continue"
                    | "--last"
                    | "--session-id"
                    | "exec"
                    | "review"
            ) && !flag.starts_with("--resume-")
                && !(matches!(adapter, Some(Adapter::Claude | Adapter::Antigravity))
                    && (matches!(flag, "--print")
                        || ["-r", "-c", "-p"]
                            .iter()
                            .any(|short| flag.starts_with(short) && !flag.starts_with("--"))))
                && !(adapter == Some(Adapter::Muse)
                    && (matches!(flag, "--print")
                        || ["-r", "-p"]
                            .iter()
                            .any(|short| flag.starts_with(short) && !flag.starts_with("--"))))
                && !(adapter == Some(Adapter::Antigravity)
                    && matches!(flag, "--conversation" | "--prompt"))
                && !(adapter == Some(Adapter::OpenCode)
                    && matches!(flag, "--session" | "-s" | "-c" | "--fork" | "run")),
            "Remove resume/continue or non-interactive options from this terminal's command before starting a New conversation"
        );
        // A profile, model, directory or briefing can itself be named "resume". Only
        // provider options/subcommands select recovery; their values do not.
        let takes_value = matches!(
            flag,
            "--model"
                | "--add-dir"
                | "--append-system-prompt-file"
                | "--append-system-prompt"
                | "--system-prompt-file"
                | "--system-prompt"
                | "--permission-mode"
                | "--allowedTools"
                | "--allowed-tools"
                | "--disallowedTools"
                | "--disallowed-tools"
                | "--tools"
                | "--mcp-config"
                | "--settings"
                | "--setting-sources"
                | "--agent"
                | "--agents"
                | "--effort"
                | "--fallback-model"
                | "--max-budget-usd"
                | "--betas"
                | "--plugin-dir"
                | "--config"
                | "--profile"
                | "--sandbox"
                | "--ask-for-approval"
                | "--cd"
                | "--image"
                | "--enable"
                | "--disable"
                | "--local-provider"
        ) || (adapter == Some(Adapter::Codex)
            && matches!(flag, "-c" | "-p" | "-s" | "-a" | "-C" | "-i" | "-m"))
            || (adapter == Some(Adapter::Muse)
                && matches!(flag, "-c" | "-m" | "--provider" | "--sandbox-network"))
            || (adapter == Some(Adapter::Antigravity)
                && matches!(
                    flag,
                    "-i" | "--prompt-interactive"
                        | "--mode"
                        | "--project"
                        | "--log-file"
                        | "--json-schema"
                        | "--print-timeout"
                ))
            || (adapter == Some(Adapter::OpenCode) && flag == "--prompt");
        if takes_value
            && !word.contains('=')
            && arguments
                .peek()
                .is_some_and(|value| !value.starts_with('-'))
        {
            arguments.next();
        }
    }
    Ok(())
}

// Saving a plan changes the briefing. Only the provider and its history folder must match.
fn planner_restart_mismatch(
    metadata: &Metadata,
    spec: &SessionSpec,
    adapter: Option<Adapter>,
    cwd: &Path,
) -> Option<&'static str> {
    if metadata.adapter != adapter {
        Some("Provider changed")
    } else if !same_folder(&spec.cwd, cwd) {
        Some("Working folder changed")
    } else if adapter.is_none() {
        Some("No provider adapter is configured")
    } else {
        None
    }
}

/// Whether two paths name one folder, such as `/var` and `/private/var` on macOS.
fn same_folder(a: &Path, b: &Path) -> bool {
    a == b || matches!((a.canonicalize(), b.canonicalize()), (Ok(a), Ok(b)) if a == b)
}

fn digest(briefing: &str) -> String {
    crate::workspace::session_id("briefing", briefing, "")
}

/// The digest of the briefing a launch is about to use, or `None` if its file can't be read.
fn current_briefing(spec: &SessionSpec) -> Option<String> {
    match spec.env.get(crate::context::CONTEXT_ENV) {
        Some(file) => std::fs::read_to_string(file).ok().map(|text| digest(&text)),
        None => Some(digest("")),
    }
}

/// [`ConversationBriefing::original`] for a record's current conversation. One begun inside the
/// terminal, as by `/clear`, started with its latest launch's briefing. That is read only from
/// the recovery copy: a restart has already written its new briefing to the same file.
fn original_briefing(record: &Record) -> String {
    match &record.conversation_briefing {
        Some(b)
            if b.conversation.is_none() || b.conversation == record.metadata.conversation_id =>
        {
            b.original.clone()
        }
        _ if !record.spec.env.contains_key(crate::context::CONTEXT_ENV) => digest(""),
        _ => record
            .briefing_backup
            .as_deref()
            .map(digest)
            .unwrap_or_default(),
    }
}

/// How a launch continues its provider conversation.
struct Resumed {
    /// The launch's command before it was made to resume.
    command: String,
    briefing: Option<ConversationBriefing>,
    /// The launch was prepared again with its own briefing, unlike a Resume of the recorded one.
    relaunch: bool,
}

/// A checked resume from [`prepare_resume`].
#[derive(Debug)]
struct Prepared {
    command: String,
    /// The conversation follows this launch's briefing, not the one it started with.
    rebriefed: bool,
}
impl Prepared {
    /// `original` is the digest of the briefing a planner's conversation started with.
    fn resumed(self, original: Option<String>, metadata: &Metadata, spec: &SessionSpec) -> Resumed {
        Resumed {
            command: self.command,
            briefing: original.map(|original| ConversationBriefing {
                outdated: !self.rebriefed && current_briefing(spec).as_ref() != Some(&original),
                original,
                conversation: metadata.conversation_id.clone(),
            }),
            relaunch: false,
        }
    }
}

fn prepend_notice(spec: &mut SessionSpec, message: String) {
    spec.notice = Some(match spec.notice.take() {
        Some(notice) => format!("{message} · {notice}"),
        None => message,
    });
}

/// Prefer the final native conversation, then the provider's exit hint, so new evidence
/// after `/clear` replaces the stored ID. Without a hint, callers retain the known ID.
fn restart_conversation(adapter: Adapter, snapshot: &Snapshot) -> Option<String> {
    let agent = snapshot
        .status
        .agent
        .as_ref()
        .filter(|a| a.provider == Some(adapter));
    agent
        .filter(|a| a.authoritative)
        .and_then(|a| a.conversation_id.clone())
        .or_else(|| adapter.capture(&String::from_utf8_lossy(&snapshot.data)))
        .or_else(|| agent.and_then(|a| a.conversation_id.clone()))
}

fn native_codex_review(metadata: &Metadata, spec: &SessionSpec) -> bool {
    metadata.component_id == crate::model::REVIEW_SCOPE
        && crate::adapters::Adapter::default_for(&metadata.command) == Some(Adapter::Codex)
        && (spec.rerun_on_resume
            || crate::context::review_style(&metadata.command)
                == crate::context::ReviewStyle::Codex)
}

/// A resume's confirmed outcome: missing history and launch refusals are answers, not errors.
fn chat_resume_outcome(result: Result<String>) -> ChatResume {
    match result {
        Ok(_) => ChatResume::Resumed,
        Err(e) if e.is::<crate::adapters::HistoryUnavailable>() => ChatResume::HistoryUnavailable {
            error: e.to_string(),
        },
        Err(e) => {
            let failure = if e.is::<crate::profiles::CredentialError>() {
                ResumeFailure::Authentication
            } else if e.chain().any(|cause| {
                cause
                    .downcast_ref::<std::io::Error>()
                    .is_some_and(|e| e.kind() == std::io::ErrorKind::PermissionDenied)
            }) {
                ResumeFailure::Access
            } else {
                ResumeFailure::Configuration
            };
            ChatResume::Failed {
                error: format!("{e:#}"),
                failure,
            }
        }
    }
}

/// Give a recorded `OpenCode` launch its local model's current settings, as Restart does from the
/// terminal. Returns the fingerprint to record: a matching one follows the new commands, so a
/// later Restart still recognises the launch. Other launches are unchanged.
fn use_current_settings(
    metadata: &mut Metadata,
    spec: &mut SessionSpec,
    recorded_context: Option<String>,
) -> Option<String> {
    let matched = recorded_context.is_some()
        && restart_context(metadata, spec).ok().flatten() == recorded_context;
    let command = crate::opencode::current_launch(&metadata.command);
    if command != metadata.command {
        metadata.model = crate::adapters::command_model(&command);
        metadata.command = command;
    }
    spec.command = crate::opencode::current_launch(&spec.command);
    if let Some(command) = &mut spec.resume_command {
        *command = crate::opencode::current_launch(command);
    }
    if matched {
        restart_context(metadata, spec).ok().flatten()
    } else {
        recorded_context
    }
}

/// Apply or remove the read-only lead restrictions on a recorded launch. Returns the fingerprint
/// to record, which follows the changed commands as in [`use_current_settings`].
fn update_lead_permissions(
    metadata: &Metadata,
    spec: &mut SessionSpec,
    launch_command: &mut String,
    enabled: bool,
    recorded_context: Option<String>,
) -> Option<String> {
    let matched = recorded_context.is_some()
        && restart_context(metadata, spec).ok().flatten() == recorded_context;
    let was_enabled = spec
        .env
        .remove(crate::agent_hooks::READ_ONLY_LEAD_ENV)
        .is_some();
    if enabled {
        spec.env
            .insert(crate::agent_hooks::READ_ONLY_LEAD_ENV.into(), "1".into());
    }
    if metadata.adapter == Some(Adapter::Claude) {
        for command in [&mut spec.command, launch_command]
            .into_iter()
            .chain(spec.resume_command.iter_mut())
        {
            if command.is_empty() {
                continue;
            }
            if enabled && !command.contains("--disallowedTools") {
                // Where a new launch has them, right after the configured command, so a later
                // Restart recognizes the result.
                let configured = metadata.command.trim();
                let at = if command.starts_with(configured) {
                    configured.len()
                } else {
                    command.len()
                };
                command.insert_str(at, crate::context::LEAD_TOOL_RESTRICTIONS);
            } else if !enabled && was_enabled {
                *command = command.replacen(crate::context::LEAD_TOOL_RESTRICTIONS, "", 1);
            }
        }
    }
    if matched {
        restart_context(metadata, spec).ok().flatten()
    } else {
        recorded_context
    }
}

/// Validate and prepare before spawning, so a definite refusal may safely start fresh.
fn prepare_resume(
    metadata: &Metadata,
    spec: &mut SessionSpec,
    launch_command: &str,
) -> Result<Prepared> {
    let original = if launch_command.is_empty() {
        spec.command.clone()
    } else {
        launch_command.to_owned()
    };
    // The recorded command may point at its briefing (a rerun's large Codex briefing
    // too); never resume or rerun without it.
    if let Some(file) = spec.env.get(crate::context::CONTEXT_ENV) {
        anyhow::ensure!(
            Path::new(file).is_file(),
            "This agent's briefing is gone (temporary files were cleaned up). Start it again instead of resuming."
        );
    }
    let codex_review = native_codex_review(metadata, spec);
    if spec.rerun_on_resume && !codex_review {
        spec.command.clone_from(&original);
        crate::adapters::require_executable(&spec.command, &spec.cwd, &spec.env)?;
        return Ok(Prepared {
            command: original,
            rebriefed: false,
        });
    }
    // Legacy review records stored the exec command as their resume command.
    let followup = codex_review
        .then(|| crate::context::codex_review_followup(&metadata.command))
        .transpose()?;
    let resume_command = followup
        .as_deref()
        .or(spec.resume_command.as_deref())
        .unwrap_or(&original);
    let adapter = if codex_review {
        Adapter::Codex
    } else {
        metadata
            .adapter
            .context("Select an adapter to resume this conversation")?
    };
    let conversation = metadata.conversation_id.as_ref().ok_or_else(|| {
        crate::adapters::HistoryUnavailable("Provider conversation ID is unavailable".into())
    })?;
    spec.command = adapter.resume_with_env(resume_command, conversation, &spec.cwd, &spec.env)?;
    // A fix may hold a former reviewer's conversation, whose read-only briefing must stay gone.
    let mut rebriefed = false;
    let planner = metadata.component_id == crate::model::PLAN_SCOPE;
    if (planner && adapter == Adapter::Claude)
        || (metadata.component_id == crate::model::TASK_ROOT_SCOPE && metadata.branch.is_some())
    {
        match crate::adapters::fresh_prompt_option(adapter, resume_command, &spec.cwd, &spec.env) {
            // Without the option, an older Claude never repeats an earlier briefing.
            Ok(option) => {
                spec.command.push_str(&option);
                rebriefed = adapter == Adapter::Claude;
            }
            // A failed --help probe should not cost a planner its conversation.
            Err(_) if planner => {
                crate::adapters::require_executable(&spec.command, &spec.cwd, &spec.env)?
            }
            Err(error) => return Err(error),
        }
    } else {
        crate::adapters::require_executable(&spec.command, &spec.cwd, &spec.env)?;
    }
    Ok(Prepared {
        command: original,
        rebriefed,
    })
}

/// Whether only the model differs from the recorded launch, or any setting of an `OpenCode` local
/// model, which a resume can carry: the new
/// settings with the recorded commands match its fingerprint, and those differ in no other way.
fn only_model_changed(
    metadata: &Metadata,
    spec: &SessionSpec,
    command: &str,
    resume_command: Option<&str>,
    recorded_context: Option<&str>,
) -> bool {
    let Some(adapter) = metadata.adapter else {
        return false;
    };
    // Naming the same model in both leaves every other difference.
    let same = |a: &str, b: &str| {
        let named = |command| {
            if adapter == Adapter::OpenCode {
                crate::opencode::without_settings(command)
            } else {
                crate::adapters::with_model(command, adapter, "any").ok()
            }
        };
        a == b || named(a).is_some_and(|a| named(b) == Some(a))
    };
    let resume_same = match (spec.resume_command.as_deref(), resume_command) {
        (Some(a), Some(b)) => same(a, b),
        (a, b) => a == b,
    };
    if !(same(&metadata.command, command) && resume_same) {
        return false;
    }
    let mut metadata = metadata.clone();
    metadata.command = command.to_owned();
    let mut spec = spec.clone();
    spec.resume_command = resume_command.map(str::to_owned);
    recorded_context.is_some()
        && restart_context(&metadata, &spec).ok().flatten().as_deref() == recorded_context
}

/// A stable digest: temporary bridge credentials and decorated resume commands are excluded.
fn restart_context(metadata: &Metadata, spec: &SessionSpec) -> Result<Option<String>> {
    if metadata.kind != TerminalKind::Agent {
        return Ok(None);
    }
    let briefing = spec
        .env
        .get(crate::context::CONTEXT_ENV)
        .map(std::fs::read_to_string)
        .transpose()?;
    let settings = serde_json::to_string(&(
        &metadata.command,
        metadata.kind,
        metadata.adapter,
        &spec.cwd,
        &spec.dirs,
        &spec.ready_when,
        spec.service,
        &spec.resume_command,
        &briefing,
    ))?;
    // Preserve the pre-existing digest byte for byte for ordinary sessions.
    // Only native jobs that rerun need a distinct restart policy in the hash.
    let settings = if spec.rerun_on_resume {
        serde_json::to_string(&(settings, true))?
    } else {
        settings
    };
    let settings = if spec.purpose == crate::pty::LaunchPurpose::Chat {
        serde_json::to_string(&(settings, spec.purpose))?
    } else {
        settings
    };
    Ok(Some(crate::workspace::session_id("restart", &settings, "")))
}

/// Keep the newest `MAX_HISTORY` incarnations, each with at most `PERSISTED_OUTPUT` of output.
fn trim_history(history: &mut Vec<Snapshot>) {
    history.drain(..history.len().saturating_sub(MAX_HISTORY));
    for snapshot in history {
        snapshot.keep_tail(PERSISTED_OUTPUT);
    }
}
/// What an event is counted as in the service's event ring: roughly its serialized size.
fn event_size(event: &TerminalEvent) -> usize {
    match event {
        TerminalEvent::Output { data, .. } => data.len() * 4 + 512,
        // Every tool call re-sends its turn's whole plan: count it, as output is counted.
        TerminalEvent::Progress { progress, .. } => {
            progress.plan.as_ref().map_or(0, |plan| {
                plan.iter()
                    .map(|step| step.text.len() + step.active.as_ref().map_or(0, String::len))
                    .sum::<usize>()
                    * 4
            }) + 1024
        }
        _ => 1024,
    }
}
#[derive(Default, PartialEq, Eq)]
struct RecoveryStatus {
    turn_end: Option<crate::status::AgentState>,
    limit_stopped_ms: Option<u64>,
    model_rejected: Option<String>,
}

impl Events {
    // A changed conversation ID is promoted separately by capture_conversations.
    fn saves_promptly(&mut self, event: &TerminalEvent) -> bool {
        use crate::status::AgentState;
        match event {
            TerminalEvent::Started { .. } | TerminalEvent::Reply { .. } => true,
            TerminalEvent::Exited { generation, .. } => {
                self.recovery.remove(generation);
                true
            }
            TerminalEvent::Status {
                generation, status, ..
            } => {
                // A turn can finish without a Reply. Ignore work/approval churn.
                let agent = status.agent.as_ref();
                let next = RecoveryStatus {
                    turn_end: agent.map(|a| a.state).filter(|state| {
                        !matches!(state, AgentState::Working | AgentState::NeedsInput)
                    }),
                    limit_stopped_ms: agent.and_then(|a| a.limit_stopped_ms),
                    model_rejected: status.model_rejected.clone(),
                };
                let previous = self.recovery.entry(*generation).or_default();
                if *previous == next {
                    return false;
                }
                *previous = next;
                true
            }
            TerminalEvent::Activity { .. }
            | TerminalEvent::Progress { .. }
            | TerminalEvent::Output { .. } => false,
        }
    }
}

impl EventSink for Service {
    fn emit(&self, event: TerminalEvent) {
        // Called by the PTY threads, sometimes under a backlog lock: never read
        // backlogs here.
        if let TerminalEvent::Status {
            session_id,
            generation,
            status,
            ..
        } = &event
            && let Some(agent) = &status.agent
            && agent.authoritative
            && let (Some(adapter), Some(conversation)) = (agent.provider, &agent.conversation_id)
        {
            self.confirmed.lock().unwrap().push((
                session_id.clone(),
                *generation,
                adapter,
                conversation.clone(),
            ));
        }
        if let TerminalEvent::Exited { session_id, .. } = &event {
            self.exited.lock().unwrap().push(session_id.clone());
        }
        let size = event_size(&event);
        let mut events = self.events.lock().unwrap();
        let prompt = events.saves_promptly(&event);
        events.end += 1;
        let envelope = Envelope {
            instance_id: self.instance.clone(),
            sequence: events.end,
            event,
        };
        events.ring.push_back((size, envelope));
        events.bytes += size;
        while events.bytes > EVENT_CAP {
            if let Some((size, _)) = events.ring.pop_front() {
                events.bytes -= size;
            }
        }
        if prompt {
            self.dirty.store(true, Ordering::Release);
        } else {
            self.deferred_dirty.store(true, Ordering::Release);
        }
    }
}

/// Run the session service in this process until it is shut down, or has had
/// no clients and no running work for a minute.
///
/// # Errors
/// Fails if the runtime directory, lock, listener or records can't be set up.
pub fn serve(dir: &Path) -> Result<()> {
    serve_with(
        dir,
        |listener| listener.accept().map(|(stream, _)| stream),
        accept_retry_delay,
    )
}

/// How long to wait after `failures` accept errors in a row: from 100 ms up to 2 s, well
/// within the time a connecting client waits.
fn accept_retry_delay(failures: u32) -> Duration {
    let doublings = failures.saturating_sub(1).min(5);
    Duration::from_millis(100 << doublings).min(Duration::from_secs(2))
}

/// [`serve`] with its accept call and retry delay injected.
fn serve_with(
    dir: &Path,
    mut accept: impl FnMut(&TcpListener) -> std::io::Result<TcpStream>,
    mut retry_delay: impl FnMut(u32) -> Duration,
) -> Result<()> {
    private_dir(dir)?;
    let lifetime = lock(&dir.join("service.lock"))?;
    if lifetime.try_lock().is_err() {
        return Ok(());
    }
    let error_path = dir.join(STARTUP_ERROR);
    let _ = std::fs::remove_file(&error_path);
    let (service, listener, endpoint, binary, built) = (|| -> Result<_> {
        let service = Service::load(dir)?;
        let listener = TcpListener::bind(("127.0.0.1", 0))?;
        listener.set_nonblocking(true)?;
        let binary = std::env::current_exe().unwrap_or_default();
        let built = built_ms(&binary);
        let endpoint = Endpoint {
            protocol: PROTOCOL,
            port: listener.local_addr()?.port(),
            token: uuid::Uuid::new_v4().to_string(),
            instance: service.instance.clone(),
            built_ms: built,
            binary: binary.clone(),
        };
        atomic_write(&dir.join("endpoint.json"), &serde_json::to_vec(&endpoint)?)?;
        Ok((service, listener, endpoint, binary, built))
    })()
    .inspect_err(|e| {
        if let Ok(bytes) = serde_json::to_vec(&StartupFailure::from_error(e)) {
            let _ = atomic_write(&error_path, &bytes);
        }
    })?;
    let token = Arc::new(endpoint.token);
    let mut idle = Instant::now();
    let (finish, rx) = std::sync::mpsc::channel::<()>();
    let saver = {
        let service = service.clone();
        std::thread::spawn(move || {
            let mut saved = Instant::now();
            let mut saved_deferred = Instant::now();
            while matches!(
                rx.recv_timeout(Duration::from_millis(25)),
                Err(std::sync::mpsc::RecvTimeoutError::Timeout)
            ) {
                match service.save_if_due(
                    saved.elapsed() >= SAVE_DIRTY,
                    saved_deferred.elapsed() >= SAVE_DEFERRED,
                    || service.persist(),
                ) {
                    Ok(true) => {
                        saved = Instant::now();
                        saved_deferred = Instant::now();
                    }
                    Ok(false) => {}
                    Err(e) => {
                        eprintln!("Session persistence failed: {e}");
                        saved = Instant::now();
                        saved_deferred = saved;
                    }
                }
            }
        })
    };
    let mut owner_checked = Instant::now();
    let next = AtomicUsize::new(1);
    let mut accept_failures = 0_u32;
    let mut accept_retry: Option<Instant> = None;
    while !service.shutdown.load(Ordering::Acquire) {
        let mut interrupted = false;
        // Only accepting backs off: saves, the owner check and shutdown stay on schedule.
        let accepted = if accept_retry.is_some_and(|at| Instant::now() < at) {
            None
        } else {
            accept_retry = None;
            Some(accept(&listener))
        };
        match accepted {
            None => {}
            Some(Ok(mut stream)) => {
                accept_failures = 0;
                let service = service.clone();
                let token = token.clone();
                let connection = next.fetch_add(1, Ordering::Relaxed);
                // Counted before the handshake, so the idle check below can't
                // shut down under a client that is still connecting.
                service.clients.fetch_add(1, Ordering::AcqRel);
                std::thread::spawn(move || {
                    serve_connection(&service, &mut stream, &token, connection);
                    service.clients.fetch_sub(1, Ordering::AcqRel);
                });
            }
            Some(Err(e)) if e.kind() == std::io::ErrorKind::WouldBlock => accept_failures = 0,
            Some(Err(e)) if e.kind() == std::io::ErrorKind::Interrupted => interrupted = true,
            // Such as running out of file descriptors. Running terminals must outlive it.
            Some(Err(e)) => {
                accept_failures = accept_failures.saturating_add(1);
                let delay = retry_delay(accept_failures);
                eprintln!("Accepting a session client failed, retrying in {delay:?}: {e}");
                accept_retry = Some(Instant::now() + delay);
            }
        }
        service.capture_conversations();
        if owner_checked.elapsed() >= OWNER_CHECK {
            owner_checked = Instant::now();
            drop(service.watch_owner());
        }
        if service.clients.load(Ordering::Acquire) > 0 || service.pty.has_running() {
            idle = Instant::now();
        }
        if idle.elapsed() >= Duration::from_secs(60) {
            // Withdraw the endpoint before the last idle check, so a client either
            // connected already (and is counted) or finds no endpoint and starts
            // a new service once this one releases its lock.
            let _ = std::fs::remove_file(dir.join("endpoint.json"));
            std::thread::sleep(Duration::from_millis(50));
            drop(accept(&listener));
            if service.clients.load(Ordering::Acquire) == 0 && !service.pty.has_running() {
                break;
            }
            atomic_write(
                &dir.join("endpoint.json"),
                &serde_json::to_vec(&Endpoint {
                    protocol: PROTOCOL,
                    port: endpoint.port,
                    token: token.to_string(),
                    instance: service.instance.clone(),
                    built_ms: built,
                    binary: binary.clone(),
                })?,
            )?;
            idle = Instant::now();
        }
        if !interrupted {
            std::thread::sleep(Duration::from_millis(25));
        }
    }
    drop(finish);
    saver.join().expect("session saver");
    service.capture_conversations();
    service.persist()?;
    match std::fs::remove_file(dir.join("endpoint.json")) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e.into()),
        _ => {}
    }
    drop(lifetime);
    Ok(())
}

fn serve_connection(
    service: &Arc<Service>,
    stream: &mut TcpStream,
    token: &str,
    connection: usize,
) {
    let _ = stream.set_nonblocking(false);
    let _ = stream.set_nodelay(true);
    let _ = stream.set_read_timeout(Some(TIMEOUT));
    let _ = stream.set_write_timeout(Some(TIMEOUT));
    let Ok(hello) = read_frame::<Hello>(stream) else {
        return;
    };
    let valid = hello.protocol == PROTOCOL && hello.token == token;
    let reply = if valid {
        Response::result(Ok(serde_json::Value::Null))
    } else {
        Response::result(Err(anyhow::anyhow!(
            "Session service authentication/protocol mismatch"
        )))
    };
    if write_frame(stream, &reply).is_err() || !valid {
        return;
    }
    // Clients poll regularly, so an idle read means the client is gone; long
    // requests are timed on the client side.
    let _ = stream.set_read_timeout(Some(Duration::from_secs(120)));
    let client = hello.client.map_or_else(
        || format!("connection-{connection}"),
        |c| format!("client-{c}"),
    );
    service.connected(&client);
    while let Ok(request) = read_frame::<Request>(stream) {
        let reply = Response::result(service.handle(&client, request));
        if write_frame(stream, &reply).is_err() {
            break;
        }
    }
    service.disconnected(&client);
}

impl Record {
    fn metadata_only(&self) -> Self {
        let r = self;
        Record {
            id: r.id.clone(),
            metadata: r.metadata.clone(),
            spec: r.spec.clone(),
            snapshot: r.snapshot.as_ref().map(Snapshot::without_data),
            history: r.history.iter().map(Snapshot::without_data).collect(),
            launch_command: r.launch_command.clone(),
            restart_context: r.restart_context.clone(),
            briefing_backup: r.briefing_backup.clone(),
            role_briefed: false,
            conversation_briefing: r.conversation_briefing.clone(),
            interrupted: r.interrupted,
            request_ids: r.request_ids.clone(),
            handed_to: r.handed_to.clone(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn progress_events_are_counted_with_their_plan() {
        use crate::status::{PlanStatus, PlanStep, TurnProgress};
        let progress = |plan| TerminalEvent::Progress {
            session_id: "s".into(),
            generation: 1,
            progress: TurnProgress {
                turn: Some("turn".into()),
                plan,
                ..TurnProgress::default()
            },
        };
        let step = PlanStep {
            text: "x".repeat(200),
            active: Some("y".repeat(200)),
            status: PlanStatus::Pending,
        };
        assert_eq!(event_size(&progress(None)), 1024);
        assert_eq!(
            event_size(&progress(Some(vec![step; 30]))),
            30 * 400 * 4 + 1024
        );
    }
    #[test]
    fn output_migration_retries_and_preserves_unchanged_incarnations() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let service = Service::load(&dir).unwrap();
        seed_history(&service, &dir, 2);
        let path = dir.join("sessions.json");
        let folder = dir.join("session-output");
        let mut records = service.records.lock().unwrap().clone();
        for r in records.values_mut() {
            r.snapshot.as_mut().unwrap().generation = 4;
            for (i, h) in r.history.iter_mut().enumerate() {
                h.generation = u64::try_from(i).unwrap() + 1;
                h.data[0] = u8::try_from(i).unwrap();
            }
        }
        let legacy = serde_json::to_vec(&records).unwrap();
        atomic_write(&path, &legacy).unwrap();
        std::fs::write(&folder, b"blocked").unwrap();
        let migration = Service::load(&dir).unwrap();
        migration.persist().unwrap();
        assert_eq!(
            read_records(&path).unwrap()["0"].history[0].data,
            records["0"].history[0].data
        );
        let migration = Service::load(&dir).unwrap();
        assert_eq!(
            migration.records.lock().unwrap()["0"].history[0].data,
            records["0"].history[0].data
        );
        std::fs::remove_file(&folder).unwrap();
        migration.persist().unwrap();
        let mut old = read_records(&path).unwrap();
        assert!(old["0"].history[0].data.is_empty());
        let file = folder.join(format!(
            "{}-4.out",
            crate::workspace::session_id("output", "0", "")
        ));
        let modified = std::fs::metadata(&file).unwrap().modified().unwrap();
        old.get_mut("1").unwrap().snapshot = records["1"].snapshot.clone();
        old.get_mut("1")
            .unwrap()
            .snapshot
            .as_mut()
            .unwrap()
            .generation = 5;
        atomic_write(&path, &serde_json::to_vec(&old).unwrap()).unwrap();
        let upgraded = Service::load(&dir).unwrap();
        for r in upgraded.list() {
            assert_eq!(r.snapshot.unwrap().data, vec![b'x'; PERSISTED_OUTPUT]);
            for h in r.history {
                assert_eq!(u64::from(h.data[0]) + 1, h.generation);
            }
        }
        upgraded.persist().unwrap();
        upgraded.persist().unwrap();
        assert_eq!(
            std::fs::metadata(&file).unwrap().modified().unwrap(),
            modified
        );
        std::fs::write(&file, b"bad").unwrap();
        let damaged = Service::load(&dir).unwrap();
        assert!(damaged.list()[0].snapshot.as_ref().unwrap().truncated);
        damaged.persist().unwrap();
        assert_eq!(std::fs::read(&file).unwrap(), b"bad");
        std::fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn output_persist_skips_empty_recreates_folder_and_isolates_unreadable_file() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let service = Service::load(&dir).unwrap();
        seed_history(&service, &dir, 2);
        let folder = dir.join("session-output");
        std::fs::create_dir_all(&folder).unwrap();
        let empty_file = folder.join(format!(
            "{}-1.out",
            crate::workspace::session_id("output", "0", "")
        ));
        let bad_file = folder.join(format!(
            "{}-1.out",
            crate::workspace::session_id("output", "1", "")
        ));
        std::fs::write(
            &empty_file,
            b"{\"version\":99,\"startedMs\":1,\"end\":0,\"truncated\":false}\n",
        )
        .unwrap();
        std::fs::write(&bad_file, b"future-or-corrupt").unwrap();
        {
            let mut records = service.records.lock().unwrap();
            let zero = records.get_mut("0").unwrap().snapshot.as_mut().unwrap();
            zero.data.clear();
            zero.end = 0;
            records.get_mut("0").unwrap().history.clear();
            let non_empty = records.get_mut("1").unwrap();
            non_empty.history.clear();
            non_empty.snapshot.as_mut().unwrap().data = b"keep-me".to_vec();
            non_empty.snapshot.as_mut().unwrap().end = 7;
        }
        service.persist().unwrap();
        assert!(
            std::fs::read(&empty_file)
                .unwrap()
                .starts_with(b"{\"version\":99")
        );
        assert_eq!(std::fs::read(&bad_file).unwrap(), b"future-or-corrupt");
        let saved = read_records(&dir.join("sessions.json")).unwrap();
        assert_eq!(saved["1"].snapshot.as_ref().unwrap().data, b"keep-me");
        assert!(saved["0"].snapshot.as_ref().unwrap().data.is_empty());
        // Deleting session-output while running recreates it on the next persist.
        std::fs::remove_dir_all(&folder).unwrap();
        {
            let mut records = service.records.lock().unwrap();
            let s = records.get_mut("0").unwrap().snapshot.as_mut().unwrap();
            s.data = b"fresh".to_vec();
            s.end = 5;
        }
        service.persist().unwrap();
        assert!(folder.is_dir());
        assert!(empty_file.is_file());
        std::fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn deleted_output_folder_rewrites_unchanged_output() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let service = Service::load(&dir).unwrap();
        seed_history(&service, &dir, 1);
        let folder = dir.join("session-output");
        let file = folder.join(format!(
            "{}-1.out",
            crate::workspace::session_id("output", "0", "")
        ));
        {
            let mut records = service.records.lock().unwrap();
            let rec = records.get_mut("0").unwrap();
            rec.history.clear();
            let s = rec.snapshot.as_mut().unwrap();
            s.data = b"saved-once".to_vec();
            s.end = 10;
        }
        service.persist().unwrap();
        assert!(file.is_file());
        // Delete folder while running: unchanged output must be rewritten on the next persist.
        std::fs::remove_dir_all(&folder).unwrap();
        service.persist().unwrap();
        assert!(file.is_file());
        let reloaded = Service::load(&dir).unwrap();
        assert_eq!(
            reloaded.records.lock().unwrap()["0"]
                .snapshot
                .as_ref()
                .unwrap()
                .data,
            b"saved-once"
        );
        std::fs::remove_dir_all(dir).unwrap();
    }
    fn seed_history(service: &Service, dir: &Path, count: usize) {
        let snapshot = serde_json::json!({
            "data": "", "end": 524288, "generation": 1, "running": false,
            "exitCode": 0, "startedMs": 1, "exitedMs": 2, "truncated": false,
            "status": crate::status::SessionStatus::default(), "notice": null,
        });
        let mut record: Record = serde_json::from_value(serde_json::json!({
            "id":"bench", "metadata":{"projectId":"p", "projectName":"P",
                "projectRoot":dir, "componentId":"web", "terminalId":"shell", "name":"Shell", "kind":"shell"},
            "spec":{"id":"bench", "command":"cat", "cwd":dir, "env":{},
                "ready_when":"", "service":false, "notice":null, "dirs":[]},
            "snapshot":snapshot, "history":[], "interrupted":false, "requestIds":[],
        })).unwrap();
        record.snapshot.as_mut().unwrap().data = vec![b'x'; 512 * 1024];
        record.history = vec![record.snapshot.clone().unwrap(); 3];
        for i in 0..count {
            let mut record = record.clone();
            record.id = i.to_string();
            service
                .records
                .lock()
                .unwrap()
                .insert(record.id.clone(), record);
        }
    }

    #[cfg(unix)]
    #[test]
    #[ignore = "manual 60-second release-mode write measurement"]
    fn session_write_volume() {
        use std::os::unix::fs::MetadataExt;
        use std::thread;

        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let service = Service::load(&dir).unwrap();
        seed_history(&service, &dir, 6);
        service.persist().unwrap();
        drop(service);

        let root = dir.clone();
        let server = thread::spawn(move || serve(&root).unwrap());
        let deadline = Instant::now() + Duration::from_secs(10);
        while !dir.join("endpoint.json").exists() {
            assert!(Instant::now() < deadline && !server.is_finished());
            thread::sleep(Duration::from_millis(20));
        }
        let mut client = Client::connect(&dir).unwrap();
        for i in 0..4 {
            // Two native hook journals and two legacy status files.
            let command = if i < 2 {
                r#"n=0
                hook() {
                    n=$((n+1))
                    file=$(printf "%020d.json" "$n")
                    printf '{"session":"%s","generation":%s,"provider":"claude","sequence":%s,"atMs":%s,"event":"%s","conversation":"12345678-aaaa-1234-bbbb-123456789abc","turn":"bench","tool":"Read"}' \
                        "$PATCHBAY_REPORT_SESSION" "$PATCHBAY_REPORT_GENERATION" "$n" "$n" "$1" > "$PATCHBAY_REPORT_DIR/pending.tmp"
                    mv "$PATCHBAY_REPORT_DIR/pending.tmp" "$PATCHBAY_REPORT_DIR/$file"
                }
                hook SessionStart
                hook UserPromptSubmit
                while :; do echo working; hook PreToolUse; sleep 0.5; done"#
            } else {
                r#"while :; do
                    for state in working needs-input; do
                        echo "$state"
                        echo "$state" > "$PATCHBAY_STATUS_FILE"
                        sleep 0.5
                    done
                done"#
            };
            let (mut metadata, spec) = restart_fixture(&dir, command);
            metadata.conversation_id = None;
            metadata.terminal_id = format!("agent-{i}");
            client
                .call::<String>(Request::Start {
                    request_id: format!("start-{i}"),
                    metadata: Box::new(metadata),
                    spec,
                })
                .unwrap();
        }

        thread::sleep(Duration::from_secs(3));
        let path = dir.join("sessions.json");
        let mut inode = std::fs::metadata(&path).unwrap().ino();
        let mut replacements = 0;
        let mut bytes = 0;
        let start = Instant::now();
        while start.elapsed() < Duration::from_secs(60) {
            thread::sleep(Duration::from_millis(25));
            let file = std::fs::metadata(&path).unwrap();
            if file.ino() != inode {
                inode = file.ino();
                replacements += 1;
                bytes += file.len();
            }
        }
        eprintln!(
            "{replacements} replacements, {bytes} bytes in {:?}",
            start.elapsed()
        );
        let sessions: Vec<Record> = client.call(Request::List).unwrap();
        client
            .call::<()>(Request::Shutdown { stop_running: true })
            .unwrap();
        server.join().unwrap();
        std::fs::remove_dir_all(dir).unwrap();
        assert_eq!(
            sessions
                .iter()
                .filter_map(|r| r.snapshot.as_ref())
                .filter(|s| {
                    s.activity.len() > 1
                        && !s.progress.is_empty()
                        && s.status
                            .agent
                            .as_ref()
                            .is_some_and(|a| a.authoritative && a.conversation_id.is_some())
                })
                .count(),
            2
        );
        assert_eq!(
            sessions
                .iter()
                .filter_map(|record| record.snapshot.as_ref())
                .filter(|s| s.running && s.end > 0 && s.status.agent.is_some())
                .count(),
            4
        );
    }

    #[test]
    #[ignore = "manual release-mode performance measurement"]
    fn backend_performance_measurements() {
        use std::hint::black_box;
        let mut events = Events::default();
        for sequence in 1..=8192 {
            events.end = sequence;
            events.ring.push_back((
                1,
                Envelope {
                    instance_id: "bench".into(),
                    sequence,
                    event: TerminalEvent::Output {
                        session_id: "bench".into(),
                        generation: 1,
                        seq: sequence,
                        data: vec![1],
                    },
                },
            ));
        }
        let start = Instant::now();
        for _ in 0..10_000 {
            black_box(
                events
                    .ring
                    .iter()
                    .filter(|(_, e)| e.sequence > black_box(events.end))
                    .take(POLL_LIMIT)
                    .map(|(_, e)| e.clone())
                    .collect::<Vec<_>>(),
            );
        }
        let scan = start.elapsed();
        let start = Instant::now();
        for _ in 0..10_000 {
            black_box(events.batch("bench", black_box(events.end)));
        }
        eprintln!(
            "10k caught-up polls, 8192 events: scan={scan:?}, indexed={:?}",
            start.elapsed()
        );

        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let service = Service::load(&dir).unwrap();
        seed_history(&service, &dir, 16);
        let start = Instant::now();
        let records: BTreeMap<_, _> = service
            .list()
            .into_iter()
            .map(|r| (r.id.clone(), r))
            .collect();
        let collection = start.elapsed();
        let start = Instant::now();
        let bytes = serde_json::to_vec(&records).unwrap();
        let serialization = start.elapsed();
        let start = Instant::now();
        atomic_write(&dir.join("measurement.json"), &bytes).unwrap();
        let write = start.elapsed();
        let start = Instant::now();
        service.persist().unwrap();
        eprintln!(
            "16 sessions, 3 histories, 512KiB each: collect={collection:?}, serialize={serialization:?}, write={write:?}, bytes={}, total={:?}",
            bytes.len(),
            start.elapsed()
        );
        #[cfg(unix)]
        {
            let specs: Vec<_> = service
                .records
                .lock()
                .unwrap()
                .values()
                .map(|r| {
                    let mut spec = r.spec.clone();
                    spec.id = r.id.clone();
                    spec.command = "printf live".into();
                    spec
                })
                .collect();
            for spec in specs {
                service.pty.spawn(spec, service.clone()).unwrap();
            }
            let deadline = Instant::now() + Duration::from_secs(5);
            while service.pty.has_running() && Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(10));
            }
            assert!(!service.pty.has_running());
            let start = Instant::now();
            for _ in 0..20 {
                let mut old: Vec<_> = service.records.lock().unwrap().values().cloned().collect();
                for r in &mut old {
                    if let Some(snapshot) = service.pty.snapshot(&r.id) {
                        r.snapshot = Some(snapshot);
                    }
                }
                black_box(old);
            }
            let baseline = start.elapsed();
            let start = Instant::now();
            for _ in 0..20 {
                black_box(service.list());
            }
            eprintln!(
                "20 collections replacing 16 stale 512KiB snapshots with PTY snapshots: old={baseline:?}, optimized={:?}",
                start.elapsed()
            );
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn polling_matches_reference_across_eviction_and_pagination() {
        let mut events = Events::default();
        for sequence in 1..=1500 {
            events.end = sequence;
            events.ring.push_back((
                1,
                Envelope {
                    instance_id: "test".into(),
                    sequence,
                    event: TerminalEvent::Output {
                        session_id: "test".into(),
                        generation: 1,
                        seq: sequence,
                        data: vec![1],
                    },
                },
            ));
            if events.ring.len() > 1000 {
                events.ring.pop_front();
            }
        }
        for after in [0, 499, 500, 501, 999, 1499, 1500, 1501, u64::MAX] {
            let batch = events.batch("test", after);
            let expected: Vec<_> = events
                .ring
                .iter()
                .filter(|(_, e)| e.sequence > after)
                .take(POLL_LIMIT)
                .map(|(_, e)| e.sequence)
                .collect();
            assert_eq!(
                batch.events.iter().map(|e| e.sequence).collect::<Vec<_>>(),
                expected
            );
            assert_eq!(batch.gap, after < 500);
            assert_eq!(batch.end, 1500);
        }
        assert!(Events::default().batch("empty", 0).events.is_empty());
        assert!(!Events::default().batch("empty", u64::MAX).gap);
        assert!(
            !Events {
                end: 42,
                ..Events::default()
            }
            .batch("evicted", 0)
            .gap
        );
    }

    #[test]
    fn routine_events_wait_for_a_deferred_save() {
        use crate::status::{Activity, ActivityKind};
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let service = Service::load(&dir).unwrap();
        service.dirty.store(false, Ordering::Release);
        for event in [
            TerminalEvent::Status {
                session_id: "s".into(),
                generation: 1,
                status: Default::default(),
                chat_startup: None,
            },
            TerminalEvent::Activity {
                session_id: "s".into(),
                generation: 1,
                activity: Activity {
                    sequence: 1,
                    at_ms: 1,
                    tool: "Read".into(),
                    kind: ActivityKind::Explore,
                    file_target: false,
                    target: None,
                    turn: None,
                },
            },
            TerminalEvent::Progress {
                session_id: "s".into(),
                generation: 1,
                progress: Default::default(),
            },
            TerminalEvent::Output {
                session_id: "s".into(),
                generation: 1,
                seq: 0,
                data: vec![1],
            },
        ] {
            service.emit(event);
            assert!(service.deferred_dirty.load(Ordering::Acquire));
            assert!(
                !service
                    .save_if_due(true, false, || panic!("premature save"))
                    .unwrap()
            );
            assert!(
                service
                    .save_if_due(true, true, || service.persist())
                    .unwrap()
            );
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn lifecycle_and_replies_flush_deferred_updates_promptly() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let service = Service::load(&dir).unwrap();
        service.dirty.store(false, Ordering::Release);
        for event in [
            TerminalEvent::Started {
                session_id: "s".into(),
                generation: 1,
                started_ms: 1,
                notice: None,
                chat_startup: None,
            },
            TerminalEvent::Reply {
                session_id: "s".into(),
                generation: 1,
                previous: None,
                reply: crate::status::Reply {
                    sequence: 1,
                    at_ms: 2,
                    text: "done".into(),
                    turn: None,
                    failed: false,
                },
            },
            TerminalEvent::Exited {
                session_id: "s".into(),
                generation: 1,
                exited_ms: 3,
                exit_code: 0,
            },
        ] {
            service.deferred_dirty.store(true, Ordering::Release);
            service.emit(event);
            assert!(
                service
                    .save_if_due(true, false, || service.persist())
                    .unwrap()
            );
            assert!(!service.deferred_dirty.load(Ordering::Acquire));
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn status_only_turn_ends_and_failures_save_promptly_once_per_change() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let service = Service::load(&dir).unwrap();
        service.dirty.store(false, Ordering::Release);
        let report = |generation, state: &str, limit: Option<u64>, rejection: Option<&str>| {
            service.emit(TerminalEvent::Status {
                session_id: "s".into(),
                generation,
                chat_startup: None,
                status: crate::status::SessionStatus {
                    agent: Some(
                        serde_json::from_value(serde_json::json!({
                            "state":state, "sinceMs":1, "limitStoppedMs":limit
                        }))
                        .unwrap(),
                    ),
                    model_rejected: rejection.map(str::to_owned),
                    ..Default::default()
                },
            });
            service
                .save_if_due(true, false, || service.persist())
                .unwrap()
        };
        assert!(!report(1, "working", None, None));
        assert!(!report(1, "needsInput", None, None));
        assert!(report(1, "review", None, None));
        assert!(!report(1, "review", None, None));
        assert!(report(1, "review", Some(5), None));
        assert!(!report(1, "review", Some(5), None));
        assert!(report(1, "review", Some(6), None));
        assert!(report(1, "review", Some(6), Some("unknown model")));
        assert!(!report(1, "review", Some(6), Some("unknown model")));
        assert!(report(2, "review", Some(6), Some("unknown model")));
        assert!(report(2, "working", None, None));
        assert!(report(2, "review", None, None));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn only_a_changed_confirmed_conversation_triggers_a_prompt_save() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        private_dir(&dir).unwrap();
        let service = Service::load(&dir).unwrap();
        let (mut metadata, spec) = restart_fixture(&dir, "cat");
        metadata.conversation_id = None;
        let id = service.start("start".into(), metadata, spec).unwrap();
        let generation = service.snapshot(&id).unwrap().generation;
        service
            .save_if_due(true, true, || service.persist())
            .unwrap();
        let conversation = "12345678-aaaa-1234-bbbb-123456789abc";
        let confirm = || {
            service.emit(TerminalEvent::Status {
                session_id: id.clone(),
                generation,
                chat_startup: None,
                status: crate::status::SessionStatus {
                    agent: Some(
                        serde_json::from_value(serde_json::json!({
                            "state":"working", "sinceMs":1, "provider":"claude",
                            "authoritative":true, "conversationId":conversation
                        }))
                        .unwrap(),
                    ),
                    ..Default::default()
                },
            });
            assert!(!service.dirty.load(Ordering::Acquire));
            service.capture_conversations();
        };
        confirm();
        assert!(
            service
                .save_if_due(true, false, || service.persist())
                .unwrap()
        );
        confirm();
        assert!(!service.dirty.load(Ordering::Acquire));
        service.pty.reset();
        let restored = Service::load(&dir).unwrap();
        assert_eq!(
            restored.records.lock().unwrap()[&id]
                .metadata
                .conversation_id
                .as_deref(),
            Some(conversation)
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn accept_retry_delay_grows_to_a_limit() {
        let delays = [1, 2, 3, 4, 5, 6, u32::MAX].map(|n| accept_retry_delay(n).as_millis());
        assert_eq!(delays, [100, 200, 400, 800, 1600, 2000, 2000]);
    }

    fn wait_for(what: &str, mut done: impl FnMut() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(10);
        while !done() {
            assert!(Instant::now() < deadline, "timed out waiting for {what}");
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    #[test]
    fn service_accepts_clients_after_interrupted_and_temporary_errors() {
        use std::io::ErrorKind::{ConnectionAborted, Interrupted, Other};
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let backoffs = Arc::new(Mutex::new(Vec::new()));
        let (root, recorded) = (dir.clone(), backoffs.clone());
        let server = std::thread::spawn(move || {
            let mut errors = [Interrupted, Other, Interrupted, ConnectionAborted].into_iter();
            serve_with(
                &root,
                |listener| match errors.next() {
                    Some(kind) => Err(kind.into()),
                    None => listener.accept().map(|(stream, _)| stream),
                },
                |failures| {
                    recorded.lock().unwrap().push(failures);
                    accept_retry_delay(failures)
                },
            )
        });
        wait_for("the endpoint", || dir.join("endpoint.json").exists());
        let mut client = Client::connect(&dir).unwrap();
        // Interrupted accepts neither back off nor count as failures.
        assert_eq!(*backoffs.lock().unwrap(), [1, 2]);
        client
            .call::<()>(Request::Shutdown { stop_running: true })
            .unwrap();
        server.join().unwrap().unwrap();
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn saves_and_shutdown_continue_while_accept_backs_off() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let failing = Arc::new(AtomicBool::new(false));
        let failures = Arc::new(AtomicUsize::new(0));
        let (root, fail, failed) = (dir.clone(), failing.clone(), failures.clone());
        let server = std::thread::spawn(move || {
            serve_with(
                &root,
                |listener| {
                    if fail.load(Ordering::Acquire) {
                        failed.fetch_add(1, Ordering::AcqRel);
                        return Err(std::io::ErrorKind::Other.into());
                    }
                    listener.accept().map(|(stream, _)| stream)
                },
                // Everything below happens within a single backoff.
                |_| Duration::from_secs(3600),
            )
        });
        wait_for("the endpoint", || dir.join("endpoint.json").exists());
        let mut client = Client::connect(&dir).unwrap();
        failing.store(true, Ordering::Release);
        wait_for("the accept error", || failures.load(Ordering::Acquire) == 1);

        let (metadata, spec) = restart_fixture(&dir, "cat");
        let id: String = client
            .call(Request::Start {
                request_id: "start".into(),
                metadata: Box::new(metadata),
                spec,
            })
            .unwrap();
        wait_for("the session to be saved", || {
            std::fs::read(dir.join("sessions.json"))
                .ok()
                .and_then(|data| serde_json::from_slice::<BTreeMap<String, Record>>(&data).ok())
                .is_some_and(|records| records.contains_key(&id))
        });
        let sessions: Vec<Record> = client.call(Request::List).unwrap();
        assert!(sessions[0].snapshot.as_ref().unwrap().running);

        client
            .call::<()>(Request::Shutdown { stop_running: true })
            .unwrap();
        wait_for("shutdown", || server.is_finished());
        server.join().unwrap().unwrap();
        assert_eq!(failures.load(Ordering::Acquire), 1);
        assert!(!dir.join("endpoint.json").exists());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn save_preserves_concurrent_deferred_updates_and_retries_failed_writes() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let service = Service::load(&dir).unwrap();
        service.deferred_dirty.store(true, Ordering::Release);
        assert!(
            service
                .save_if_due(true, true, || {
                    service.deferred_dirty.store(true, Ordering::Release);
                    Ok(())
                })
                .unwrap()
        );
        assert!(service.deferred_dirty.load(Ordering::Acquire));
        assert!(
            service
                .save_if_due(true, true, || bail!("injected failure"))
                .is_err()
        );
        assert!(service.dirty.load(Ordering::Acquire));
        assert!(service.deferred_dirty.load(Ordering::Acquire));
        assert!(
            service
                .save_if_due(true, true, || service.persist())
                .unwrap()
        );
        assert!(
            !service
                .save_if_due(true, true, || panic!("clean save"))
                .unwrap()
        );
        Service::load(&dir).unwrap();
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn rejects_unbounded_or_malformed_protocol_frames() {
        assert!(read_frame::<Request>(&mut &u32::MAX.to_be_bytes()[..]).is_err());
        assert!(read_frame::<Request>(&mut &[0, 0, 0, 2, b'[', b']'][..]).is_err());
    }
    #[test]
    fn retire_wire_format_is_stable() {
        // Every protocol since 1 reads these frames; newer builds retire older
        // services with them, so they must never change shape.
        let hello = Hello {
            protocol: 4,
            token: "t".into(),
            client: None,
        };
        assert_eq!(
            serde_json::to_value(&hello).unwrap(),
            serde_json::json!({"protocol": 4, "token": "t", "client": null})
        );
        assert_eq!(
            serde_json::to_value(Request::Shutdown { stop_running: true }).unwrap(),
            serde_json::json!({"op": "shutdown", "stop_running": true})
        );
        let reply: Response =
            serde_json::from_value(serde_json::json!({"result": null, "error": "no"})).unwrap();
        assert_eq!(reply.error.as_deref(), Some("no"));
    }
    #[test]
    fn retires_only_an_older_service_in_its_own_protocol() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        private_dir(&dir).unwrap();
        assert_eq!(retire_outdated(&dir, false).unwrap(), None);
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let old = PROTOCOL - 1;
        let endpoint = Endpoint {
            protocol: old,
            port: listener.local_addr().unwrap().port(),
            token: "secret".into(),
            instance: "old".into(),
            built_ms: 0,
            binary: PathBuf::new(),
        };
        atomic_write(
            &dir.join("endpoint.json"),
            &serde_json::to_vec(&endpoint).unwrap(),
        )
        .unwrap();
        // A stale endpoint whose service is gone is left for `ensure` to replace.
        assert_eq!(retire_outdated(&dir, false).unwrap(), None);
        let lifetime = lock(&dir.join("service.lock")).unwrap();
        lifetime.try_lock().unwrap();
        // The old service refuses while work runs, then accepts `stop_running`.
        let server = std::thread::spawn(move || {
            let mut asked = Vec::new();
            for _ in 0..2 {
                let (mut stream, _) = listener.accept().unwrap();
                let hello: serde_json::Value = read_frame(&mut stream).unwrap();
                assert_eq!(hello["protocol"], old);
                assert_eq!(hello["token"], "secret");
                write_frame(
                    &mut stream,
                    &serde_json::json!({"result": null, "error": null}),
                )
                .unwrap();
                let request: serde_json::Value = read_frame(&mut stream).unwrap();
                assert_eq!(request["op"], "shutdown");
                let stop_running = request["stop_running"].as_bool().unwrap();
                asked.push(stop_running);
                let error = (!stop_running).then_some(SHUTDOWN_REFUSED);
                write_frame(
                    &mut stream,
                    &serde_json::json!({"result": null, "error": error}),
                )
                .unwrap();
            }
            asked
        });
        let refused = retire_outdated(&dir, false).unwrap_err().to_string();
        assert!(refused.contains("still running work"), "{refused}");
        // An older service is only a user-facing issue once it has refused.
        let mismatch = Client::connect_as(&dir, None).err().unwrap();
        assert_eq!(service_issue(&mismatch), None);
        // Reconnects do not keep asking this instance to shut down.
        assert!(
            retire_outdated(&dir, false)
                .unwrap_err()
                .is::<RetirementRefused>()
        );
        let error = Client::ensure(&dir, Path::new("missing helper"))
            .err()
            .unwrap();
        assert!(error.is::<RetirementRefused>());
        assert_eq!(service_issue(&error), Some(ServiceIssue::OlderServiceBusy));
        assert_eq!(retire_outdated(&dir, true).unwrap(), Some(old));
        assert_eq!(server.join().unwrap(), [false, true]);
        drop(lifetime);
        let _ = std::fs::remove_dir_all(dir);
    }
    #[test]
    fn retires_a_previous_build_of_this_protocol_only_after_an_update() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        private_dir(&dir).unwrap();
        let helper = dir.join("helper");
        std::fs::write(&helper, "").unwrap();
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let save = |built_ms, binary: &Path| {
            let endpoint = Endpoint {
                protocol: PROTOCOL,
                port: listener.local_addr().unwrap().port(),
                token: "secret".into(),
                instance: "previous".into(),
                built_ms,
                binary: binary.to_path_buf(),
            };
            atomic_write(
                &dir.join("endpoint.json"),
                &serde_json::to_vec(&endpoint).unwrap(),
            )
            .unwrap();
        };
        let lifetime = lock(&dir.join("service.lock")).unwrap();
        lifetime.try_lock().unwrap();
        // A service of the helper's own build is current: nothing is asked of it.
        save(built_ms(&helper), &helper);
        assert!(!retire_outdated_build(&dir, &helper, false).unwrap());
        // A reinstalled older release replaces a newer service's binary too.
        save(u64::MAX, &helper);
        assert_eq!(
            build_age(&read_endpoint(&dir).unwrap(), &helper),
            BuildAge::Updated
        );
        // Nor is a previous build when this app has no helper binary to replace it with.
        save(0, &helper);
        assert!(!retire_outdated_build(&dir, &dir.join("missing"), false).unwrap());
        // Another install's (or a development build's) older service is left alone.
        let other = dir.join("other-install");
        std::fs::write(&other, "").unwrap();
        save(0, &other);
        assert!(!retire_outdated_build(&dir, &helper, true).unwrap());
        // A service that predates named binaries is never stopped with its running work.
        save(0, Path::new(""));
        assert!(!retire_outdated_build(&dir, &helper, true).unwrap());
        save(0, &helper);
        // A previous build refuses while work runs, then stops for `stop_running`.
        let server = std::thread::spawn(move || {
            let mut asked = Vec::new();
            for _ in 0..2 {
                let (mut stream, _) = listener.accept().unwrap();
                let hello: Hello = read_frame(&mut stream).unwrap();
                assert_eq!(hello.protocol, PROTOCOL);
                write_frame(&mut stream, &Response::result(Ok(serde_json::Value::Null))).unwrap();
                let Request::Shutdown { stop_running } = read_frame(&mut stream).unwrap() else {
                    panic!("expected a shutdown");
                };
                asked.push(stop_running);
                let reply = if stop_running {
                    Ok(serde_json::Value::Null)
                } else {
                    Err(anyhow::anyhow!(SHUTDOWN_REFUSED))
                };
                write_frame(&mut stream, &Response::result(reply)).unwrap();
                if stop_running {
                    drop(lifetime);
                    return asked;
                }
            }
            asked
        });
        assert!(
            retire_outdated_build(&dir, &helper, false)
                .unwrap_err()
                .is::<RetirementRefused>()
        );
        assert!(retire_outdated_build(&dir, &helper, true).unwrap());
        assert_eq!(server.join().unwrap(), [false, true]);
        let _ = std::fs::remove_dir_all(dir);
    }
    struct RetirementFixture {
        dir: PathBuf,
        endpoint: Endpoint,
        listener: TcpListener,
        _lifetime: std::fs::File,
    }
    impl RetirementFixture {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
            private_dir(&dir).unwrap();
            let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
            let endpoint = Endpoint {
                protocol: PROTOCOL - 1,
                port: listener.local_addr().unwrap().port(),
                token: "secret".into(),
                instance: "older".into(),
                built_ms: 0,
                binary: PathBuf::new(),
            };
            let lifetime = lock(&dir.join("service.lock")).unwrap();
            lifetime.try_lock().unwrap();
            let fixture = Self {
                dir,
                endpoint,
                listener,
                _lifetime: lifetime,
            };
            fixture.save_endpoint();
            fixture
        }
        fn save_endpoint(&self) {
            atomic_write(
                &self.dir.join("endpoint.json"),
                &serde_json::to_vec(&self.endpoint).unwrap(),
            )
            .unwrap();
        }
        fn accept(listener: &TcpListener, protocol: u32) -> TcpStream {
            let (mut stream, _) = listener.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(2)))
                .unwrap();
            let hello: Hello = read_frame(&mut stream).unwrap();
            assert_eq!(hello.protocol, protocol);
            assert_eq!(hello.token, "secret");
            write_frame(&mut stream, &Response::result(Ok(serde_json::Value::Null))).unwrap();
            stream
        }
    }
    impl Drop for RetirementFixture {
        fn drop(&mut self) {
            if let Some(cache) = RETIREMENT_REFUSALS.get() {
                cache.lock().unwrap().remove(&self.dir);
            }
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    #[test]
    fn never_retires_current_or_newer_protocols_even_when_forced() {
        let mut f = RetirementFixture::new();
        for protocol in [PROTOCOL, PROTOCOL + 1] {
            f.endpoint.protocol = protocol;
            f.save_endpoint();
            for forced in [false, true] {
                assert_eq!(retire_outdated(&f.dir, forced).unwrap(), None);
            }
        }
        let error = Client::ensure_until(
            &f.dir,
            Path::new("missing helper"),
            None,
            Instant::now() + Duration::from_millis(80),
        )
        .err()
        .unwrap();
        assert!(error.to_string().contains("unavailable"), "{error}");
        assert_eq!(service_issue(&error), Some(ServiceIssue::NewerService));
        // No connection, and in particular no Shutdown, was sent to the newer service.
        f.listener.set_nonblocking(true).unwrap();
        assert_eq!(
            f.listener.accept().unwrap_err().kind(),
            std::io::ErrorKind::WouldBlock
        );
        let saved: Endpoint =
            serde_json::from_slice(&std::fs::read(f.dir.join("endpoint.json")).unwrap()).unwrap();
        assert_eq!(saved.protocol, PROTOCOL + 1);
    }

    #[test]
    fn a_replacement_instance_gets_a_fresh_retirement_attempt() {
        let mut f = RetirementFixture::new();
        let listener = f.listener.try_clone().unwrap();
        let server = std::thread::spawn(move || {
            for _ in 0..2 {
                let mut stream = RetirementFixture::accept(&listener, PROTOCOL - 1);
                assert!(matches!(
                    read_frame::<Request>(&mut stream).unwrap(),
                    Request::Shutdown {
                        stop_running: false
                    }
                ));
                write_frame(
                    &mut stream,
                    &Response::result(Err(anyhow::anyhow!(SHUTDOWN_REFUSED))),
                )
                .unwrap();
            }
        });
        assert!(
            retire_outdated(&f.dir, false)
                .unwrap_err()
                .is::<RetirementRefused>()
        );
        f.endpoint.instance = "replacement".into();
        f.save_endpoint();
        assert!(
            retire_outdated(&f.dir, false)
                .unwrap_err()
                .is::<RetirementRefused>()
        );
        server.join().unwrap();
    }

    #[test]
    fn other_service_errors_are_not_running_work_refusals_or_cached() {
        let f = RetirementFixture::new();
        let listener = f.listener.try_clone().unwrap();
        let server = std::thread::spawn(move || {
            for _ in 0..2 {
                let mut stream = RetirementFixture::accept(&listener, PROTOCOL - 1);
                let _: Request = read_frame(&mut stream).unwrap();
                write_frame(
                    &mut stream,
                    &Response::result(Err(anyhow::anyhow!("Persistence failed"))),
                )
                .unwrap();
            }
        });
        for _ in 0..2 {
            let error = retire_outdated(&f.dir, false).unwrap_err();
            assert!(!error.is::<RetirementRefused>());
            assert_eq!(error.to_string(), "Persistence failed");
        }
        server.join().unwrap();
    }

    #[test]
    fn startup_retries_after_a_successful_shutdown_loses_its_reply() {
        let f = RetirementFixture::new();
        let listener = f.listener.try_clone().unwrap();
        let dir = f.dir.clone();
        let server = std::thread::spawn(move || {
            let mut stream = RetirementFixture::accept(&listener, PROTOCOL - 1);
            assert!(matches!(
                read_frame::<Request>(&mut stream).unwrap(),
                Request::Shutdown {
                    stop_running: false
                }
            ));
            // The replacement is ready, but the retiring service's reply was lost.
            atomic_write(
                &dir.join("endpoint.json"),
                &serde_json::to_vec(&Endpoint {
                    protocol: PROTOCOL,
                    port: listener.local_addr().unwrap().port(),
                    token: "secret".into(),
                    instance: "replacement".into(),
                    built_ms: 0,
                    binary: PathBuf::new(),
                })
                .unwrap(),
            )
            .unwrap();
            drop(stream);
            let _stream = RetirementFixture::accept(&listener, PROTOCOL);
        });
        let client = Client::ensure_until(
            &f.dir,
            Path::new("missing helper"),
            None,
            Instant::now() + Duration::from_secs(2),
        )
        .unwrap();
        assert_eq!(client.instance, "replacement");
        server.join().unwrap();
    }

    #[test]
    fn startup_deadline_bounds_slow_handshake_and_shutdown() {
        for handshake in [true, false] {
            let f = RetirementFixture::new();
            let listener = f.listener.try_clone().unwrap();
            let (done, wait) = std::sync::mpsc::channel();
            let server = std::thread::spawn(move || {
                let (mut stream, _) = listener.accept().unwrap();
                let _: Hello = read_frame(&mut stream).unwrap();
                if !handshake {
                    write_frame(&mut stream, &Response::result(Ok(serde_json::Value::Null)))
                        .unwrap();
                    let _: Request = read_frame(&mut stream).unwrap();
                }
                wait.recv_timeout(Duration::from_secs(2)).unwrap();
            });
            let start = Instant::now();
            let error = Client::ensure_until(
                &f.dir,
                Path::new("missing helper"),
                None,
                start + Duration::from_millis(120),
            )
            .err()
            .unwrap();
            assert!(start.elapsed() < Duration::from_secs(1));
            assert!(!error.is::<RetirementRefused>());
            assert!(!error.to_string().contains("still running work"));
            done.send(()).unwrap();
            server.join().unwrap();
        }
    }

    #[test]
    fn startup_deadline_includes_waiting_for_another_launcher() {
        let f = RetirementFixture::new();
        let startup = lock(&f.dir.join("startup.lock")).unwrap();
        startup.lock().unwrap();
        let start = Instant::now();
        let error = Client::ensure_until(
            &f.dir,
            Path::new("missing helper"),
            None,
            start + Duration::from_millis(80),
        )
        .err()
        .unwrap();
        assert!(start.elapsed() < Duration::from_secs(1));
        assert!(error.to_string().contains("startup lock"), "{error}");
    }

    #[cfg(unix)]
    #[test]
    fn owner_exit_stops_sessions_only_when_it_asked_to() {
        for stop_on_exit in [true, false] {
            let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
            private_dir(&dir).unwrap();
            let service = Service::load(&dir).unwrap();
            let metadata: Metadata = serde_json::from_value(serde_json::json!({ "projectId":"p", "projectName":"P", "projectRoot":dir.display().to_string(), "componentId":"web", "terminalId":"shell", "name":"Shell", "kind":"shell" })).unwrap();
            let spec = SessionSpec {
                stop_command: String::new(),
                purpose: crate::pty::LaunchPurpose::Ordinary,
                resume_command: None,
                rerun_on_resume: false,
                owns_briefing: false,
                briefing_inlined: false,
                exclusive_cwd: false,
                manual: false,
                merge_source: None,
                id: String::new(),
                command: "cat".into(),
                cwd: dir.clone(),
                env: BTreeMap::new(),
                ready_when: String::new(),
                service: false,
                notice: None,
                dirs: vec![],
            };
            let session = service.start("shell".into(), metadata, spec).unwrap();
            let mut app = std::process::Command::new("sleep")
                .arg("30")
                .spawn()
                .unwrap();
            service
                .handle(
                    "desktop",
                    Request::Owner {
                        pid: app.id(),
                        stop_on_exit,
                    },
                )
                .unwrap();
            // A running owner leaves everything alone.
            assert!(service.watch_owner().is_none());
            assert_eq!(service.owners.lock().unwrap().len(), 1);
            app.kill().unwrap();
            app.wait().unwrap();
            let stop = service.watch_owner();
            assert!(service.owners.lock().unwrap().is_empty());
            if stop_on_exit {
                stop.expect("the owner asked to stop").join().unwrap();
                assert!(!service.pty.is_running(&session));
                assert!(service.shutdown.load(Ordering::Acquire));
            } else {
                assert!(stop.is_none());
                assert!(service.pty.is_running(&session));
                assert!(!service.shutdown.load(Ordering::Acquire));
                service.pty.stop(&session);
            }
            std::fs::remove_dir_all(dir).unwrap();
        }
    }

    #[cfg(unix)]
    #[test]
    fn multiple_owners_stop_only_when_the_last_one_exits() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        private_dir(&dir).unwrap();
        let service = Service::load(&dir).unwrap();
        let metadata: Metadata = serde_json::from_value(serde_json::json!({ "projectId":"p", "projectName":"P", "projectRoot":dir.display().to_string(), "componentId":"web", "terminalId":"shell", "name":"Shell", "kind":"shell" })).unwrap();
        let spec = SessionSpec {
            stop_command: String::new(),
            purpose: crate::pty::LaunchPurpose::Ordinary,
            resume_command: None,
            rerun_on_resume: false,
            owns_briefing: false,
            briefing_inlined: false,
            exclusive_cwd: false,
            manual: false,
            merge_source: None,
            id: String::new(),
            command: "cat".into(),
            cwd: dir.clone(),
            env: BTreeMap::new(),
            ready_when: String::new(),
            service: false,
            notice: None,
            dirs: vec![],
        };
        let session = service.start("shell".into(), metadata, spec).unwrap();
        let mut main_app = std::process::Command::new("sleep")
            .arg("30")
            .spawn()
            .unwrap();
        let mut dev_app = std::process::Command::new("sleep")
            .arg("30")
            .spawn()
            .unwrap();
        service
            .handle(
                "desktop",
                Request::Owner {
                    pid: main_app.id(),
                    stop_on_exit: true,
                },
            )
            .unwrap();
        service
            .handle(
                "desktop",
                Request::Owner {
                    pid: dev_app.id(),
                    stop_on_exit: true,
                },
            )
            .unwrap();
        assert_eq!(service.owners.lock().unwrap().len(), 2);

        // When the second build exits, the main app is still alive so sessions stay running.
        dev_app.kill().unwrap();
        dev_app.wait().unwrap();
        assert!(service.watch_owner().is_none());
        assert_eq!(service.owners.lock().unwrap().len(), 1);
        assert!(service.pty.is_running(&session));
        assert!(!service.shutdown.load(Ordering::Acquire));

        // When the main app exits too, the last owner is gone and sessions stop.
        main_app.kill().unwrap();
        main_app.wait().unwrap();
        service
            .watch_owner()
            .expect("last owner asked to stop")
            .join()
            .unwrap();
        assert!(service.owners.lock().unwrap().is_empty());
        assert!(!service.pty.is_running(&session));
        assert!(service.shutdown.load(Ordering::Acquire));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn new_owner_after_dead_owner_still_stops_sessions() {
        for stop_on_exit in [true, false] {
            let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
            private_dir(&dir).unwrap();
            let service = Service::load(&dir).unwrap();
            let metadata: Metadata = serde_json::from_value(serde_json::json!({ "projectId":"p", "projectName":"P", "projectRoot":dir.display().to_string(), "componentId":"web", "terminalId":"shell", "name":"Shell", "kind":"shell" })).unwrap();
            let spec = SessionSpec {
                stop_command: String::new(),
                purpose: crate::pty::LaunchPurpose::Ordinary,
                resume_command: None,
                rerun_on_resume: false,
                owns_briefing: false,
                briefing_inlined: false,
                exclusive_cwd: false,
                manual: false,
                merge_source: None,
                id: String::new(),
                command: "cat".into(),
                cwd: dir.clone(),
                env: BTreeMap::new(),
                ready_when: String::new(),
                service: false,
                notice: None,
                dirs: vec![],
            };
            let session = service.start("shell".into(), metadata, spec).unwrap();
            let mut old_app = std::process::Command::new("sleep")
                .arg("30")
                .spawn()
                .unwrap();
            let mut new_app = std::process::Command::new("sleep")
                .arg("30")
                .spawn()
                .unwrap();
            service
                .handle(
                    "desktop",
                    Request::Owner {
                        pid: old_app.id(),
                        stop_on_exit,
                    },
                )
                .unwrap();
            old_app.kill().unwrap();
            old_app.wait().unwrap();

            // A new app connects before `watch_owner` runs.
            let result = service.handle(
                "desktop",
                Request::Owner {
                    pid: new_app.id(),
                    stop_on_exit: true,
                },
            );
            if stop_on_exit {
                assert!(result.is_err());
                assert!(!service.pty.is_running(&session));
                assert!(service.shutdown.load(Ordering::Acquire));
            } else {
                assert!(result.is_ok());
                assert!(service.pty.is_running(&session));
                assert!(!service.shutdown.load(Ordering::Acquire));
                assert_eq!(service.owners.lock().unwrap().len(), 1);
                service.pty.stop(&session);
            }
            new_app.kill().unwrap();
            new_app.wait().unwrap();
            std::fs::remove_dir_all(dir).unwrap();
        }
    }
    #[cfg(unix)]
    #[test]
    fn terminal_close_guard_stops_every_worktree_and_blocks_late_launches() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        private_dir(&dir).unwrap();
        let service = Service::load(&dir).unwrap();
        let metadata: Metadata = serde_json::from_value(serde_json::json!({ "projectId":"p", "projectName":"P", "projectRoot":dir.display().to_string(), "componentId":"web", "terminalId":"shell", "name":"Shell", "kind":"shell" })).unwrap();
        let spec = SessionSpec {
            stop_command: String::new(),
            purpose: crate::pty::LaunchPurpose::Ordinary,
            resume_command: None,
            rerun_on_resume: false,
            owns_briefing: false,
            briefing_inlined: false,
            exclusive_cwd: false,
            manual: false,
            merge_source: None,
            id: String::new(),
            command: "cat".into(),
            cwd: dir.clone(),
            env: BTreeMap::new(),
            ready_when: String::new(),
            service: false,
            notice: None,
            dirs: vec![],
        };
        let own = service
            .start("own".into(), metadata.clone(), spec.clone())
            .unwrap();
        let mut task = metadata.clone();
        task.task = Some("task".into());
        let other = service.start("task".into(), task, spec.clone()).unwrap();
        let mut unrelated = metadata.clone();
        unrelated.terminal_id = "dev".into();
        let kept = service
            .start("kept".into(), unrelated, spec.clone())
            .unwrap();
        let token: String = serde_json::from_value(
            service
                .handle(
                    "desktop",
                    Request::TerminalCloseGuard {
                        project_id: "p".into(),
                        component_id: "web".into(),
                        terminal_id: "shell".into(),
                    },
                )
                .unwrap(),
        )
        .unwrap();
        assert!(
            service
                .start("late".into(), metadata.clone(), spec.clone())
                .is_err()
        );
        let deadline = Instant::now() + Duration::from_secs(5);
        while service.pty.is_running(&own) || service.pty.is_running(&other) {
            assert!(Instant::now() < deadline, "closed terminal still running");
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(service.pty.is_running(&kept));
        service
            .handle(
                "desktop",
                Request::MaintenanceRelease {
                    project_id: "p".into(),
                    token,
                },
            )
            .unwrap();
        let restarted = service.start("restored".into(), metadata, spec).unwrap();
        service.pty.stop(&restarted);
        service.pty.stop(&kept);
        std::fs::remove_dir_all(dir).unwrap();
    }
    #[cfg(unix)]
    #[test]
    fn service_stops_cancel_staged_startups_without_stopping_unrelated_projects() {
        use crate::actions::ActionRequest;
        for bulk in [false, true] {
            let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
            private_dir(&dir).unwrap();
            let service = Service::load(&dir).unwrap();
            let project: crate::Project = serde_json::from_value(serde_json::json!({
                "name":"P", "root":dir, "components":[
                    {"id":"first", "name":"First", "path":".", "terminals":[
                        {"id":"dev", "name":"Dev", "kind":"task", "command":"sleep 30",
                            "readyWhen":"NEVER", "action":"development"}]},
                    {"id":"later", "name":"Later", "path":".", "terminals":[
                        {"id":"dev", "name":"Dev", "kind":"task", "command":"sleep 30",
                            "action":"development"}]}],
                "links":[{"id":"dependency", "source":"later", "target":"first"}],
                "groups":[{"id":"dev", "name":"Dev", "componentIds":["first","later"],
                    "orderedStartup":true}]
            }))
            .unwrap();
            let other: Metadata = serde_json::from_value(serde_json::json!({
                "projectId":"other", "projectName":"Other", "projectRoot":dir,
                "componentId":"shell", "terminalId":"shell", "name":"Shell", "kind":"shell"
            }))
            .unwrap();
            let other = service
                .start(
                    "other".into(),
                    other,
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
                        id: String::new(),
                        command: "cat".into(),
                        cwd: dir.clone(),
                        env: BTreeMap::new(),
                        ready_when: String::new(),
                        service: false,
                        notice: None,
                        dirs: vec![],
                    },
                )
                .unwrap();
            let plan = ActionPlan::build(
                &project,
                "p",
                ActionRequest::StartGroup {
                    group_id: "dev".into(),
                },
                None,
            )
            .unwrap();
            let worker_service = service.clone();
            let worker = std::thread::spawn(move || {
                worker_service.handle(
                    "desktop",
                    Request::ActionRun {
                        project: Box::new(project),
                        plan: Box::new(plan),
                        starter: crate::actions::Starter::default(),
                    },
                )
            });
            let first = crate::model::task_session_id("p", "first", "dev", None);
            let deadline = Instant::now() + Duration::from_secs(5);
            while !service.pty.is_running(&first) {
                assert!(Instant::now() < deadline);
                std::thread::sleep(Duration::from_millis(10));
            }
            service
                .handle(
                    "desktop",
                    if bulk {
                        Request::StopAll
                    } else {
                        Request::Stop { id: first }
                    },
                )
                .unwrap();
            assert!(worker.join().unwrap().is_err());
            let later = crate::model::task_session_id("p", "later", "dev", None);
            assert!(service.snapshot(&later).is_none());
            assert_eq!(service.pty.is_running(&other), !bulk);
            assert!(!service.shutdown.load(Ordering::Acquire));
            service.handle("desktop", Request::StopAll).unwrap();
            std::fs::remove_dir_all(dir).unwrap();
        }
    }

    #[cfg(unix)]
    mod stop_requests {
        use super::*;
        use crate::actions::{ActionReport, ActionRequest, TaskOutcome};

        struct Fixture {
            dir: PathBuf,
            service: Arc<Service>,
            project: crate::Project,
        }
        impl Fixture {
            fn new() -> Self {
                let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
                private_dir(&dir).unwrap();
                let project = serde_json::from_value(serde_json::json!({
                    "name":"P", "root":dir, "components":[
                        {"id":"first", "name":"First", "path":".", "terminals":[
                            {"id":"dev", "name":"Dev", "kind":"task",
                                "command":"while test ! -f ready; do sleep 0.02; done; printf 'READY\\n'; cat",
                                "readyWhen":"READY", "action":"development"},
                            {"id":"check", "name":"Check", "kind":"task",
                                "command":"sleep 30", "action":"validation"}]},
                        {"id":"later", "name":"Later", "path":".", "terminals":[
                            {"id":"dev", "name":"Dev", "kind":"task", "command":"cat",
                                "action":"development"},
                            {"id":"check", "name":"Check", "kind":"task", "command":"exit 0",
                                "action":"validation"}]},
                        {"id":"library", "name":"Library", "path":".", "terminals":[]}],
                    "links":[{"id":"dependency", "source":"later", "target":"first"}],
                    "groups":[{"id":"dev", "name":"Dev", "componentIds":["first","later","library"],
                        "orderedStartup":true}]
                })).unwrap();
                let service = Service::load(&dir).unwrap();
                Self {
                    dir,
                    service,
                    project,
                }
            }
            fn run(
                &self,
                request: ActionRequest,
            ) -> std::thread::JoinHandle<Result<serde_json::Value>> {
                let plan = ActionPlan::build(&self.project, "p", request, None).unwrap();
                let project = self.project.clone();
                let service = self.service.clone();
                std::thread::spawn(move || {
                    service.handle(
                        "desktop",
                        Request::ActionRun {
                            project: Box::new(project),
                            plan: Box::new(plan),
                            starter: crate::actions::Starter::default(),
                        },
                    )
                })
            }
            fn wait_running(&self, id: &str) {
                let deadline = Instant::now() + Duration::from_secs(5);
                while !self.service.pty.is_running(id) {
                    assert!(Instant::now() < deadline, "{id} never started");
                    std::thread::sleep(Duration::from_millis(10));
                }
            }
            fn manual(&self, request: &str, command: &str) -> String {
                let metadata = serde_json::from_value(serde_json::json!({
                    "projectId":"p", "projectName":"P", "projectRoot":self.dir,
                    "componentId":"unrelated", "terminalId":"dev", "name":"Dev", "kind":"task"
                }))
                .unwrap();
                self.service
                    .start(
                        request.into(),
                        metadata,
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
                            id: String::new(),
                            command: command.into(),
                            cwd: self.dir.clone(),
                            env: BTreeMap::new(),
                            ready_when: String::new(),
                            service: false,
                            notice: None,
                            dirs: vec![],
                        },
                    )
                    .unwrap()
            }
        }
        impl Drop for Fixture {
            fn drop(&mut self) {
                self.service.handle("desktop", Request::StopAll).unwrap();
                std::fs::remove_dir_all(&self.dir).unwrap();
            }
        }

        #[test]
        fn stop_request_for_one_validator_preserves_report_and_runs_the_rest() {
            let f = Fixture::new();
            let worker = f.run(ActionRequest::ValidateAffected {
                component_id: "first".into(),
            });
            let first = crate::model::task_session_id("p", "first", "check", None);
            f.wait_running(&first);
            f.service
                .handle("desktop", Request::Stop { id: first })
                .unwrap();
            let report: ActionReport =
                serde_json::from_value(worker.join().unwrap().unwrap()).unwrap();
            assert_eq!(report.results.len(), 2);
            assert!(matches!(report.results[0].outcome, TaskOutcome::Stopped));
            assert!(matches!(report.results[1].outcome, TaskOutcome::Passed));
            assert_eq!(f.service.actions_for("p").epoch(), 0);
        }

        #[test]
        fn restarting_unrelated_terminal_preserves_startup_and_its_scope() {
            let f = Fixture::new();
            let unrelated = f.manual("manual", "cat");
            let worker = f.run(ActionRequest::StartGroup {
                group_id: "dev".into(),
            });
            f.wait_running(&crate::model::task_session_id("p", "first", "dev", None));
            f.service
                .handle(
                    "desktop",
                    Request::Stop {
                        id: unrelated.clone(),
                    },
                )
                .unwrap();
            f.manual("restart", "cat");
            std::fs::write(f.dir.join("ready"), "").unwrap();
            worker.join().unwrap().unwrap();
            let actions = f.service.actions_for("p");
            assert_eq!(actions.epoch(), 0);
            assert!(
                actions
                    .with_maintenance_guard(&[], &["library".into()], || Ok(()))
                    .is_err()
            );
            f.service
                .handle(
                    "desktop",
                    Request::ActionStopGroup {
                        project_id: "p".into(),
                        group_id: "dev".into(),
                        task: None,
                        folder: String::new(),
                    },
                )
                .unwrap();
            assert!(
                actions
                    .with_maintenance_guard(&[], &["library".into()], || Ok(()))
                    .is_ok()
            );
            assert!(f.service.pty.is_running(&unrelated));
        }

        #[test]
        fn bulk_stop_releases_launch_lock_and_rejects_new_work_during_grace() {
            let f = Fixture::new();
            let id = f.manual("stubborn", "trap '' HUP; printf 'READY\\n'; cat");
            let deadline = Instant::now() + Duration::from_secs(5);
            while !f
                .service
                .pty
                .snapshot(&id)
                .unwrap()
                .data
                .windows(5)
                .any(|s| s == b"READY")
            {
                assert!(Instant::now() < deadline);
                std::thread::sleep(Duration::from_millis(10));
            }
            let service = f.service.clone();
            let worker = std::thread::spawn(move || service.handle("desktop", Request::StopAll));
            while !f.service.stopping.load(Ordering::Acquire) {
                assert!(Instant::now() < deadline);
                std::thread::sleep(Duration::from_millis(5));
            }
            // Even requests that require the operation lock remain responsive.
            let started = Instant::now();
            f.service
                .handle(
                    "desktop",
                    Request::Forget {
                        id: "unknown".into(),
                    },
                )
                .unwrap();
            assert!(started.elapsed() < Duration::from_millis(500));
            assert!(f.service.admission.try_lock().is_ok());
            assert!(f.service.actions.try_lock().is_ok());
            let metadata = f
                .service
                .records
                .lock()
                .unwrap()
                .get(&id)
                .unwrap()
                .metadata
                .clone();
            let spec = f
                .service
                .records
                .lock()
                .unwrap()
                .get(&id)
                .unwrap()
                .spec
                .clone();
            let error = f.service.start("late".into(), metadata, spec).unwrap_err();
            assert!(
                error.to_string().contains("Sessions are stopping"),
                "{error}"
            );
            let service = f.service.clone();
            let second_stop =
                std::thread::spawn(move || service.handle("desktop", Request::StopAll));
            let service = f.service.clone();
            let shutdown = std::thread::spawn(move || {
                service.handle("desktop", Request::Shutdown { stop_running: true })
            });
            worker.join().unwrap().unwrap();
            second_stop.join().unwrap().unwrap();
            shutdown.join().unwrap().unwrap();
            assert!(f.service.shutdown.load(Ordering::Acquire));
            assert!(!f.service.pty.is_running(&id));
        }
    }

    #[cfg(unix)]
    #[test]
    fn stop_all_retains_records_and_service_can_start_again() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        private_dir(&dir).unwrap();
        let service = Service::load(&dir).unwrap();
        let spec = SessionSpec {
            stop_command: String::new(),
            purpose: crate::pty::LaunchPurpose::Ordinary,
            resume_command: None,
            rerun_on_resume: false,
            owns_briefing: false,
            briefing_inlined: false,
            exclusive_cwd: false,
            manual: false,
            merge_source: None,
            id: String::new(),
            command: "echo retained; sleep 30".into(),
            cwd: dir.clone(),
            env: BTreeMap::new(),
            ready_when: String::new(),
            service: false,
            notice: None,
            dirs: vec![],
        };
        let metadata = |project: &str| -> Metadata {
            serde_json::from_value(
                serde_json::json!({"projectId":project, "projectName":project,
                "projectRoot":dir.display().to_string(), "componentId":"web",
                "terminalId":"shell", "name":"Shell", "kind":"shell"}),
            )
            .unwrap()
        };
        let one = service
            .start("one".into(), metadata("one"), spec.clone())
            .unwrap();
        service
            .start("two".into(), metadata("two"), spec.clone())
            .unwrap();
        service.handle("desktop", Request::StopAll).unwrap();
        assert!(!service.shutdown.load(Ordering::Acquire));
        assert_eq!(service.list().len(), 2);
        assert!(
            service
                .list()
                .iter()
                .all(|r| r.snapshot.as_ref().is_some_and(|s| !s.running))
        );
        assert!(service.snapshot(&one).is_some());
        let restarted = service
            .start("restart".into(), metadata("one"), spec)
            .unwrap();
        assert!(service.pty.is_running(&restarted));
        service
            .handle("desktop", Request::Stop { id: restarted })
            .unwrap();
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn stopping_an_idle_service_returns_without_grace_or_persistence_work() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        private_dir(&dir).unwrap();
        let service = Service::load(&dir).unwrap();
        service.dirty.store(false, Ordering::Release);
        let started = Instant::now();
        service.handle("desktop", Request::StopAll).unwrap();
        assert!(started.elapsed() < Duration::from_millis(500));
        assert!(!service.dirty.load(Ordering::Acquire));
        assert!(!service.stopping.load(Ordering::Acquire));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn task_title_and_project_subfolder_survive_service_restart() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let root = dir.join("repo/project");
        std::fs::create_dir_all(&root).unwrap();
        assert!(
            std::process::Command::new("git")
                .args(["init", "--quiet"])
                .arg(dir.join("repo"))
                .status()
                .unwrap()
                .success()
        );
        let store = crate::tasks::store_dir(&root).unwrap();
        std::fs::create_dir_all(&store).unwrap();
        std::fs::write(
            store.join("tasks.json"),
            serde_json::to_vec(&serde_json::json!({
                "version": 1, "tasks": [{ "id": "t1", "title": "Retained work",
                    "worktree": dir.join("repo") }]
            }))
            .unwrap(),
        )
        .unwrap();
        // Older callers omit taskTitle; the service enriches every launch centrally.
        let metadata: Metadata = serde_json::from_value(serde_json::json!({
            "projectId": "p", "projectName": "P", "projectRoot": root,
            "componentId": "web", "terminalId": "shell", "task": "t1",
            "name": "Shell", "kind": "shell"
        }))
        .unwrap();
        assert!(metadata.task_title.is_none());
        let spec = SessionSpec {
            stop_command: String::new(),
            purpose: crate::pty::LaunchPurpose::Ordinary,
            resume_command: None,
            rerun_on_resume: false,
            owns_briefing: false,
            briefing_inlined: false,
            exclusive_cwd: false,
            manual: false,
            merge_source: None,
            id: "ignored".into(),
            command: "printf done".into(),
            cwd: root.clone(),
            env: BTreeMap::new(),
            ready_when: String::new(),
            service: false,
            notice: None,
            dirs: Vec::new(),
        };
        let state = dir.join("state");
        let service = Service::load(&state).unwrap();
        let id = service.start("start".into(), metadata, spec).unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        while service.pty.is_running(&id) && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(!service.pty.is_running(&id));
        service.persist().unwrap();
        // The task list needn't be present to recover the session's display identity.
        std::fs::remove_file(store.join("tasks.json")).unwrap();
        let restored = Service::load(&state).unwrap();
        let record = &restored.list()[0];
        assert_eq!(record.metadata.task_title.as_deref(), Some("Retained work"));
        assert_eq!(record.metadata.project_root, root.display().to_string());
        let json = serde_json::to_value(&record.metadata).unwrap();
        assert_eq!(json["taskTitle"], "Retained work");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn damaged_history_can_be_restored_or_retired_without_reusing_generations() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        private_dir(&dir).unwrap();
        let path = dir.join("sessions.json");
        let service = Service::load(&dir).unwrap();
        service.persist().unwrap();
        service.persist().unwrap();
        for choice in [Choice::Restore, Choice::SetAside] {
            let before = damaged_floor(&dir).unwrap();
            atomic_write(&path, b"{").unwrap();
            let error = Service::load(&dir).err().unwrap();
            assert!(error.is::<HistoryDamaged>());
            recover_history(&dir, choice).unwrap();
            Service::load(&dir).unwrap();
            assert_eq!(path.exists(), matches!(choice, Choice::Restore));
            assert!(damaged_floor(&dir).unwrap() > before);
        }
        std::fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn protocol_issues_take_precedence_over_startup_failures() {
        let failure = |e: anyhow::Error| {
            let startup = StartupFailure::from_error(&e);
            e.context(startup)
        };
        assert_eq!(
            service_issue(&failure(anyhow::anyhow!("missing"))),
            Some(ServiceIssue::StartupFailed)
        );
        assert_eq!(
            service_issue(&failure(
                ProtocolMismatch {
                    protocol: PROTOCOL + 1
                }
                .into()
            )),
            Some(ServiceIssue::NewerService)
        );
        assert_eq!(
            service_issue(&failure(
                RetirementRefused {
                    protocol: PROTOCOL - 1
                }
                .into()
            )),
            Some(ServiceIssue::OlderServiceBusy)
        );
    }
    #[test]
    fn load_marks_snapshotless_records_interrupted() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        private_dir(&dir).unwrap();
        let service = Service::load(&dir).unwrap();
        let record: Record = serde_json::from_value(serde_json::json!({
            "id":"starting", "metadata":{"projectId":"p", "projectName":"P",
                "projectRoot":dir.display().to_string(), "componentId":"web",
                "terminalId":"shell", "name":"Shell", "kind":"shell"},
            "spec":{"id":"starting", "command":"cat", "cwd":dir, "env":{},
                "ready_when":"", "service":false, "notice":null, "dirs":[]},
            "snapshot":null, "history":[], "launchCommand":"cat",
            "interrupted":false, "requestIds":[]
        }))
        .unwrap();
        service
            .records
            .lock()
            .unwrap()
            .insert(record.id.clone(), record.clone());
        service.persist().unwrap();
        assert!(Service::load(&dir).unwrap().list()[0].interrupted);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn maintenance_lease_blocks_launches_until_frontend_apply_finishes() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        private_dir(&dir).unwrap();
        let service = Service::load(&dir).unwrap();
        let metadata: Metadata = serde_json::from_value(serde_json::json!({ "projectId":"p", "projectName":"P", "projectRoot":dir.display().to_string(), "componentId":"web", "terminalId":"shell", "name":"Shell", "kind":"shell" })).unwrap();
        let spec = SessionSpec {
            stop_command: String::new(),
            purpose: crate::pty::LaunchPurpose::Ordinary,
            resume_command: None,
            rerun_on_resume: false,
            owns_briefing: false,
            briefing_inlined: false,
            exclusive_cwd: false,
            manual: false,
            merge_source: None,
            id: String::new(),
            command: "cat".into(),
            cwd: dir.clone(),
            env: BTreeMap::new(),
            ready_when: String::new(),
            service: false,
            notice: None,
            dirs: vec![],
        };
        let token: String = serde_json::from_value(
            service
                .handle(
                    "desktop",
                    Request::MaintenanceGuard {
                        project_id: "p".into(),
                        component_ids: vec!["web".into()],
                    },
                )
                .unwrap(),
        )
        .unwrap();
        assert!(
            service
                .start("blocked".into(), metadata.clone(), spec.clone())
                .is_err()
        );
        service
            .handle(
                "desktop",
                Request::MaintenanceRelease {
                    project_id: "other".into(),
                    token: token.clone(),
                },
            )
            .unwrap();
        assert!(
            service
                .start("still-blocked".into(), metadata.clone(), spec.clone())
                .is_err()
        );
        service
            .handle(
                "desktop",
                Request::MaintenanceRelease {
                    project_id: "p".into(),
                    token,
                },
            )
            .unwrap();
        let id = service.start("allowed".into(), metadata, spec).unwrap();
        assert!(
            service
                .handle(
                    "desktop",
                    Request::MaintenanceGuard {
                        project_id: "p".into(),
                        component_ids: vec!["web".into()]
                    }
                )
                .is_err()
        );
        service.pty.stop(&id);
        let original_directory = service.records.lock().unwrap()[&id].spec.cwd.clone();
        let token: String = serde_json::from_value(
            service
                .handle(
                    "desktop",
                    Request::MaintenanceGuard {
                        project_id: "p".into(),
                        component_ids: vec!["web".into()],
                    },
                )
                .unwrap(),
        )
        .unwrap();
        assert_eq!(
            service.records.lock().unwrap()[&id].spec.cwd,
            original_directory
        );
        service
            .handle(
                "desktop",
                Request::MaintenanceRelease {
                    project_id: "p".into(),
                    token,
                },
            )
            .unwrap();
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn stack_selection_survives_session_reload_and_new_detection_clears_it() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        private_dir(&dir).unwrap();
        let project: crate::Project = serde_json::from_value(serde_json::json!({
            "schemaVersion": 4, "name": "P", "root": dir,
            "components": [], "links": [],
            "groups": [{"id": "target", "name": "Local", "componentIds": []}]
        }))
        .unwrap();
        let preset = serde_json::from_value(serde_json::json!({
            "id": "claude", "name": "Claude", "command": "claude", "kind": "agent"
        }))
        .unwrap();
        let selection = || Request::DetectionLaunch {
            id: "detection".into(),
        };
        let mut service = Service::load(&dir).unwrap();
        assert_eq!(
            service.handle("desktop", selection()).unwrap(),
            serde_json::json!({"componentIds": [], "auto": false})
        );
        for target in [Some("target"), None] {
            let launch = crate::stack_proposals::Launch {
                stack_id: target.map(Into::into),
                component_ids: vec![],
                auto: target.is_none(),
            };
            let (_, spec) = crate::stack_proposals::prepare_for(
                &project,
                &preset,
                &launch,
                &crate::policy::AllowAll,
            )
            .unwrap();
            let briefing = crate::context::owned_briefing(&spec).unwrap();
            let record: Record = serde_json::from_value(serde_json::json!({
                "id": "detection", "metadata": {
                    "projectId": "p", "projectName": "P", "projectRoot": dir,
                    "componentId": crate::model::MAP_SCOPE,
                    "terminalId": crate::stack_proposals::STACK_TERMINAL,
                    "name": "Detect stack", "kind": "agent"
                },
                "spec": spec, "snapshot": null, "history": [],
                "interrupted": false, "requestIds": []
            }))
            .unwrap();
            service
                .records
                .lock()
                .unwrap()
                .insert("detection".into(), record);
            service.persist().unwrap();
            service = Service::load(&dir).unwrap();
            assert_eq!(
                serde_json::from_value::<crate::stack_proposals::Launch>(
                    service.handle("desktop", selection()).unwrap()
                )
                .unwrap(),
                launch
            );
            // Retained targets stay private, just like validation selections.
            assert!(service.summaries()[0].spec.env.is_empty());
            crate::context::remove_owned_briefing_file(&briefing);
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn agent_tokens_resolve_only_to_their_running_session() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        private_dir(&dir).unwrap();
        let service = Service::load(&dir).unwrap();
        let metadata = Metadata {
            model: None,
            device: None,
            project_id: "p".into(),
            project_name: "P".into(),
            project_root: dir.display().to_string(),
            component_id: crate::model::PLAN_SCOPE.into(),
            terminal_id: "planner".into(),
            task: Some("t1".into()),
            task_title: None,
            name: "Planner".into(),
            kind: TerminalKind::Agent,
            adapter: None,
            conversation_id: None,
            conversation_pinned: false,
            extension_id: None,
            command_id: None,
            key: None,
            declared: None,
            fix_selection: None,
            branch: None,
            lane: None,
            command: String::new(),
        };
        let spec = SessionSpec {
            stop_command: String::new(),
            purpose: crate::pty::LaunchPurpose::Ordinary,
            resume_command: None,
            rerun_on_resume: false,
            owns_briefing: false,
            briefing_inlined: false,
            exclusive_cwd: false,
            manual: false,
            merge_source: None,
            id: "ignored".into(),
            command: "read line".into(),
            cwd: dir.clone(),
            env: BTreeMap::from([(
                crate::agent_bridge::TOKEN_ENV.to_string(),
                "secret".to_string(),
            )]),
            ready_when: String::new(),
            service: false,
            notice: None,
            dirs: Vec::new(),
        };
        let id = service.start("request".into(), metadata, spec).unwrap();
        let lookup = |token: &str| -> Option<AgentSession> {
            serde_json::from_value(
                service
                    .handle(
                        "1",
                        Request::AgentSession {
                            token: token.into(),
                        },
                    )
                    .unwrap(),
            )
            .unwrap()
        };
        let found = lookup("secret").unwrap();
        assert_eq!(found.id, id);
        assert_eq!(found.metadata.task.as_deref(), Some("t1"));
        assert!(lookup("other").is_none());
        assert!(lookup("").is_none());
        // Records outlive their process; the token doesn't.
        service.pty.kill(&id);
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while service.pty.is_running(&id) && std::time::Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(lookup("secret").is_none());
        let record = service.records.lock().unwrap().get(&id).unwrap().clone();
        service
            .start("same-token-restart".into(), record.metadata, record.spec)
            .unwrap();
        let token = service.records.lock().unwrap().get(&id).unwrap().spec.env
            [crate::agent_bridge::TOKEN_ENV]
            .clone();
        assert_ne!(token, "secret");
        assert!(lookup("secret").is_none());
        assert!(lookup(&token).unwrap().generation > found.generation);
        service.pty.kill(&id);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn merge_briefings_are_retained_for_recovery_and_removed_when_unclaimed() {
        owned_job_briefings_are_retained(crate::model::MERGE_SCOPE);
    }

    #[cfg(unix)]
    #[test]
    fn review_briefings_are_retained_for_recovery_and_removed_when_unclaimed() {
        owned_job_briefings_are_retained(crate::model::REVIEW_SCOPE);
    }

    #[cfg(unix)]
    #[test]
    fn dependency_detection_briefings_are_retained_for_recovery_and_removed_when_unclaimed() {
        owned_job_briefings_are_retained(crate::model::MAP_SCOPE);
    }

    #[cfg(unix)]
    fn owned_job_briefings_are_retained(scope: &str) {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        private_dir(&dir).unwrap();
        let service = Service::load(&dir).unwrap();
        let metadata: Metadata = serde_json::from_value(serde_json::json!({
            "projectId":"p", "projectName":"P", "projectRoot":dir,
            "componentId":scope, "terminalId":"merge", "name":"Merge",
            "kind":"agent"
        }))
        .unwrap();
        let project = crate::model::Project {
            worktree_setup: None,
            instances: None,
            schema_version: crate::model::SCHEMA_VERSION,
            root: dir.to_string_lossy().into_owned(),
            name: "P".into(),
            components: vec![],
            links: vec![],
            groups: vec![],
        };
        let terminal: crate::model::TerminalSpec = serde_json::from_value(serde_json::json!({
            "id":"merge", "name":"Merge", "kind":"agent", "command":"sleep 30"
        }))
        .unwrap();
        let make_spec = || {
            if scope == crate::model::MERGE_SCOPE {
                crate::context::merge_agent_spec(
                    &project,
                    &terminal,
                    "Merge briefing",
                    vec![],
                    &crate::policy::AllowAll,
                )
                .unwrap()
            } else {
                crate::context::job_agent_spec(
                    &project,
                    &terminal,
                    "Review briefing",
                    vec![],
                    scope,
                    crate::context::REVIEW_PROMPT,
                    BTreeMap::new(),
                    &crate::policy::AllowAll,
                )
                .unwrap()
            }
        };
        let file = |spec: &SessionSpec| PathBuf::from(&spec.env[crate::context::CONTEXT_ENV]);
        let first = make_spec();
        let pending_file = file(&first);
        let id = service
            .start("first".into(), metadata.clone(), first)
            .unwrap();
        assert!(!pending_file.exists());
        let first_file = file(&service.list()[0].spec);
        assert!(first_file.exists());
        let retry = make_spec();
        let retry_file = file(&retry);
        assert_eq!(
            service
                .start("first".into(), metadata.clone(), retry)
                .unwrap(),
            id
        );
        assert!(!retry_file.exists());
        let rejected = make_spec();
        let rejected_file = file(&rejected);
        assert!(
            service
                .start("second".into(), metadata.clone(), rejected)
                .is_err()
        );
        assert!(!rejected_file.exists());
        assert!(first_file.exists());
        service.pty.stop(&id);
        let deadline = Instant::now() + Duration::from_secs(5);
        while service.pty.is_running(&id) {
            assert!(Instant::now() < deadline);
            std::thread::sleep(Duration::from_millis(10));
        }
        // Stop retains the briefing for resume; a new launch supersedes it.
        assert!(first_file.exists());
        let next = make_spec();
        let pending_file = file(&next);
        service.start("next".into(), metadata, next).unwrap();
        assert!(!pending_file.exists());
        let next_file = file(&service.list()[0].spec);
        assert!(!first_file.exists());
        assert!(next_file.exists());
        service.pty.stop(&id);
        while service.pty.is_running(&id) {
            assert!(Instant::now() < deadline);
            std::thread::sleep(Duration::from_millis(10));
        }
        service.persist().unwrap();
        let recovered = Service::load(&dir).unwrap();
        let record = recovered.list().pop().unwrap();
        assert_eq!(
            record.spec.exclusive_cwd,
            scope == crate::model::MERGE_SCOPE
        );
        assert_eq!(record.spec.dirs, service.list()[0].spec.dirs);
        assert_eq!(record.spec.command, service.list()[0].spec.command);
        assert_eq!(
            record.spec.resume_command,
            service.list()[0].spec.resume_command
        );
        assert_eq!(
            crate::context::owned_briefing(&record.spec),
            Some(next_file.clone())
        );
        assert!(recovered.summaries()[0].spec.resume_command.is_none());
        let serialized = serde_json::to_vec(&record).unwrap();
        let roundtrip: Record = serde_json::from_slice(&serialized).unwrap();
        assert_eq!(roundtrip.spec.dirs, record.spec.dirs);
        assert_eq!(roundtrip.spec.merge_source, record.spec.merge_source);
        recovered.handle("1", Request::Forget { id }).unwrap();
        assert!(!next_file.exists());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn provider_job_briefings_are_retained() {
        for scope in [
            crate::model::SCAN_SCOPE,
            crate::model::COORDINATOR_SCOPE,
            crate::model::WORKER_SCOPE,
        ] {
            owned_job_briefings_are_retained(scope);
        }
    }

    #[test]
    fn missing_exclusive_flag_never_removes_git_metadata_grants() {
        let dir = std::env::temp_dir().join("repo/.git");
        let command = format!(
            "claude --add-dir {}",
            crate::context::quote_argument(dir.to_str().unwrap())
        );
        let record: Record = serde_json::from_value(serde_json::json!({
            "id":"merge", "metadata": {
                "projectId":"p", "projectName":"P", "projectRoot":"/repo",
                "componentId":crate::model::MERGE_SCOPE, "terminalId":"merge",
                "name":"Merge", "kind":"agent"
            },
            "spec": {"id":"merge", "command":command, "cwd":"/repo", "env":{},
                "ready_when":"", "service":false, "notice":null, "dirs":[dir]},
            "snapshot":null, "history":[], "interrupted":true, "requestIds":[],
            "launchCommand":command
        }))
        .unwrap();
        assert_eq!(record.spec.dirs, vec![dir]);
        assert_eq!(record.spec.command, command);
        assert_eq!(record.launch_command, command);
    }

    #[cfg(unix)]
    #[test]
    fn lost_start_replies_remove_pending_files_and_keep_accepted_briefings() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        private_dir(&dir).unwrap();
        let service = Service::load(&dir).unwrap();
        let project: crate::model::Project = serde_json::from_value(serde_json::json!({
            "schemaVersion":4, "root":dir, "name":"P", "components":[], "links":[], "groups":[]
        }))
        .unwrap();
        let terminal: crate::model::TerminalSpec = serde_json::from_value(serde_json::json!({
            "id":"merge", "name":"Merge", "kind":"agent", "command":"sleep 30"
        }))
        .unwrap();
        let metadata: Metadata = serde_json::from_value(serde_json::json!({
            "projectId":"p", "projectName":"P", "projectRoot":dir,
            "componentId":crate::model::MERGE_SCOPE, "terminalId":"merge", "name":"Merge", "kind":"agent"
        })).unwrap();
        for accepted in [false, true] {
            let spec = crate::context::merge_agent_spec(
                &project,
                &terminal,
                "private briefing",
                vec![],
                &crate::policy::AllowAll,
            )
            .unwrap();
            let pending = crate::context::owned_briefing(&spec).unwrap();
            let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0)).unwrap();
            let stream = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
            let service_copy = service.clone();
            let server = std::thread::spawn(move || {
                let (mut socket, _) = listener.accept().unwrap();
                let request: Request = read_frame(&mut socket).unwrap();
                if accepted {
                    service_copy.handle("test", request).unwrap();
                }
                // The request was written, but the peer closes without a reply.
            });
            let mut client = Client {
                stream,
                instance: "test".into(),
                outdated: false,
                broken: false,
            };
            assert!(
                client
                    .call::<String>(Request::Start {
                        request_id: "lost-reply".into(),
                        metadata: Box::new(metadata.clone()),
                        spec,
                    })
                    .is_err()
            );
            server.join().unwrap();
            assert!(client.is_broken());
            assert!(!pending.exists());
            if accepted {
                let record = service.list().pop().unwrap();
                let retained = crate::context::owned_briefing(&record.spec).unwrap();
                assert_ne!(retained, pending);
                assert_eq!(
                    std::fs::read_to_string(&retained).unwrap(),
                    "private briefing"
                );
                service.pty.stop(&record.id);
                let deadline = Instant::now() + Duration::from_secs(5);
                while service.pty.is_running(&record.id) {
                    assert!(Instant::now() < deadline);
                    std::thread::sleep(Duration::from_millis(10));
                }
                service
                    .handle("test", Request::Forget { id: record.id })
                    .unwrap();
                assert!(!retained.exists());
            }
        }
        // A caller that cannot even connect uses the same core cleanup boundary.
        let spec = crate::context::merge_agent_spec(
            &project,
            &terminal,
            "retry",
            vec![],
            &crate::policy::AllowAll,
        )
        .unwrap();
        let pending = crate::context::owned_briefing(&spec).unwrap();
        let result: Result<()> = with_pending_briefing(
            Request::Start {
                request_id: "disconnected".into(),
                metadata: Box::new(metadata),
                spec,
            },
            |_| bail!("Disconnected"),
        );
        assert!(result.is_err());
        assert!(!pending.exists());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_claude_task_frees_the_destination_only_between_turns() {
        use crate::status::{AgentState, SessionStatus};
        let mut status = SessionStatus::default();
        assert!(destination_blocker(&status).is_some());
        status.agent = Some(
            serde_json::from_value(serde_json::json!({
                "provider":"claude", "state":"review", "sinceMs":10, "authoritative":true
            }))
            .unwrap(),
        );
        assert_eq!(destination_blocker(&status), None);
        for state in [AgentState::Working, AgentState::NeedsInput] {
            status.agent.as_mut().unwrap().state = state;
            assert!(destination_blocker(&status).is_some());
        }
        let agent = status.agent.as_mut().unwrap();
        agent.state = AgentState::Review;
        agent.background_work = true;
        assert!(destination_blocker(&status).is_some());
        let agent = status.agent.as_mut().unwrap();
        agent.background_work = false;
        agent.approval_pending = true;
        assert!(destination_blocker(&status).is_some());
        let agent = status.agent.as_mut().unwrap();
        agent.approval_pending = false;
        agent.authoritative = false;
        status.last_output_ms = Some(3000);
        assert!(destination_blocker(&status).is_some());
        // Even within 2s of the report, an unconfirmed review cannot free a merge destination.
        status.last_output_ms = Some(20);
        assert_eq!(
            destination_blocker(&status),
            Some("has no confirmed end of turn")
        );
        status.agent.as_mut().unwrap().authoritative = true;
        status.stopped = true;
        assert!(destination_blocker(&status).is_some());
        // If an agent stops between `is_running` and `summary`, it no longer blocks a merge.
        assert_eq!(agent_destination_blocker(None), None);
        let stopped = crate::pty::Snapshot {
            chat_startup: None,
            launch_directory: None,
            truncated: false,
            data: Vec::new(),
            end: 0,
            generation: 1,
            running: false,
            exit_code: Some(0),
            started_ms: 1,
            exited_ms: Some(2),
            status: SessionStatus::default(),
            activity: Vec::new(),
            progress: Vec::new(),
            last_reply: None,
            replies: Vec::new(),
            notice: None,
        };
        assert_eq!(agent_destination_blocker(Some(&stopped)), None);
        let running = crate::pty::Snapshot {
            running: true,
            ..stopped
        };
        assert!(agent_destination_blocker(Some(&running)).is_some());
    }

    #[cfg(unix)]
    #[test]
    fn exclusive_sessions_serialize_directories_across_projects_and_allow_retries() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        private_dir(&dir).unwrap();
        let worktree = dir.join("destination");
        std::fs::create_dir(&worktree).unwrap();
        let other = dir.join("other");
        std::fs::create_dir(&other).unwrap();
        let service = Service::load(&dir).unwrap();
        let metadata: Metadata = serde_json::from_value(serde_json::json!({
            "projectId":"p", "projectName":"P", "projectRoot":dir,
            "componentId":"folder", "terminalId":"exclusive", "name":"Exclusive",
            "kind":"agent"
        }))
        .unwrap();
        let spec = SessionSpec {
            stop_command: String::new(),
            purpose: crate::pty::LaunchPurpose::Ordinary,
            resume_command: None,
            rerun_on_resume: false,
            owns_briefing: false,
            briefing_inlined: false,
            exclusive_cwd: true,
            manual: false,
            merge_source: None,
            id: "ignored".into(),
            command: "sleep 30".into(),
            cwd: worktree.clone(),
            env: BTreeMap::new(),
            ready_when: String::new(),
            service: false,
            notice: None,
            dirs: vec![],
        };
        let id = service
            .start("request".into(), metadata.clone(), spec.clone())
            .unwrap();
        assert_eq!(
            service
                .start("request".into(), metadata.clone(), spec.clone())
                .unwrap(),
            id
        );
        let mut second = metadata.clone();
        second.project_id = "another-project".into();
        second.terminal_id = "another-agent".into();
        assert!(
            service
                .start("competing".into(), second.clone(), spec.clone())
                .unwrap_err()
                .to_string()
                .contains(&format!("{WORKTREE_BUSY} by “Exclusive”"))
        );
        // Regular task agents and development terminals cannot enter any part of the reserved
        // worktree, including a component folder or a symlink spelling of that folder.
        let nested = worktree.join("component");
        std::fs::create_dir(&nested).unwrap();
        let alias = dir.join("alias");
        std::os::unix::fs::symlink(&nested, &alias).unwrap();
        for cwd in [&worktree, &nested, &alias] {
            let mut ordinary = spec.clone();
            ordinary.exclusive_cwd = false;
            ordinary.cwd = cwd.clone();
            for kind in [TerminalKind::Agent, TerminalKind::Task, TerminalKind::Shell] {
                second.kind = kind;
                assert!(
                    service
                        .start("ordinary".into(), second.clone(), ordinary.clone())
                        .is_err()
                );
            }
        }
        // The desktop asks by the same canonical rule which merge agent holds a folder.
        let records = service.list();
        for cwd in [&worktree, &nested, &alias] {
            let holders: Vec<_> = reservations(&records, cwd)
                .iter()
                .map(|r| r.id.clone())
                .collect();
            assert_eq!(holders, std::slice::from_ref(&id));
        }
        assert!(reservations(&records, &other).is_empty());
        std::fs::remove_file(alias).unwrap();
        // A terminal the person launches themselves is never refused for the reservation.
        let mut manual = spec.clone();
        manual.exclusive_cwd = false;
        manual.manual = true;
        second.kind = TerminalKind::Shell;
        second.terminal_id = "manual".into();
        let manual_id = service
            .start("manual".into(), second.clone(), manual.clone())
            .unwrap();
        // Its own reservation still applies to another merge agent, and names the blocker.
        let mut merge = second.clone();
        merge.terminal_id = "second-merge".into();
        let mut exclusive_manual = manual;
        exclusive_manual.exclusive_cwd = true;
        assert!(
            service
                .start("second-merge".into(), merge, exclusive_manual)
                .unwrap_err()
                .to_string()
                .starts_with(WORKTREE_BUSY)
        );
        service.pty.stop(&manual_id);
        let deadline = Instant::now() + Duration::from_secs(5);
        while service.pty.is_running(&manual_id) {
            assert!(Instant::now() < deadline);
            std::thread::sleep(Duration::from_millis(10));
        }
        second.terminal_id = "another-agent".into();
        let mut other_spec = spec.clone();
        other_spec.cwd = other;
        let other_id = service
            .start("other-destination".into(), second.clone(), other_spec)
            .unwrap();
        service.pty.stop(&id);
        let deadline = Instant::now() + Duration::from_secs(5);
        while service.pty.is_running(&id) {
            assert!(Instant::now() < deadline);
            std::thread::sleep(Duration::from_millis(10));
        }
        let mut ordinary = spec.clone();
        ordinary.exclusive_cwd = false;
        ordinary.cwd = nested;
        // An unconfirmed status-file `review` cannot free the destination.
        second.kind = TerminalKind::Agent;
        second.name = "Unconfirmed task".into();
        second.terminal_id = "unconfirmed".into();
        let mut unconfirmed = ordinary.clone();
        unconfirmed.command = r#"echo review > "$PATCHBAY_STATUS_FILE"; sleep 30"#.into();
        let unconfirmed_id = service
            .start("unconfirmed".into(), second.clone(), unconfirmed)
            .unwrap();
        wait_for("unconfirmed report", || {
            service
                .pty
                .summary(&unconfirmed_id)
                .is_some_and(|s| s.status.agent.is_some())
        });
        let refused_unconfirmed = service
            .start(
                "blocked-by-unconfirmed".into(),
                metadata.clone(),
                spec.clone(),
            )
            .unwrap_err()
            .to_string();
        assert!(
            refused_unconfirmed.contains("“Unconfirmed task” has no confirmed end of turn"),
            "{refused_unconfirmed}"
        );
        service.pty.stop(&unconfirmed_id);
        let deadline = Instant::now() + Duration::from_secs(5);
        while service.pty.is_running(&unconfirmed_id) {
            assert!(Instant::now() < deadline);
            std::thread::sleep(Duration::from_millis(10));
        }
        // A hook-confirmed finished agent may stay open at the destination.
        second.name = "Finished task".into();
        second.terminal_id = "finished".into();
        let mut finished = ordinary.clone();
        finished
            .env
            .insert(crate::agent_hooks::PROVIDER_ENV.into(), "claude".into());
        finished.command = r#"printf '{"session":"%s","generation":%s,"provider":"claude","sequence":1,"atMs":5,"event":"UserPromptSubmit","conversation":"12345678-1234-1234-1234-123456789012","turn":"t1"}' "$PATCHBAY_REPORT_SESSION" "$PATCHBAY_REPORT_GENERATION" > "$PATCHBAY_REPORT_DIR/00000000000000000001.json"; printf '{"session":"%s","generation":%s,"provider":"claude","sequence":2,"atMs":10,"event":"Stop","conversation":"12345678-1234-1234-1234-123456789012","turn":"t1","reply":"Done"}' "$PATCHBAY_REPORT_SESSION" "$PATCHBAY_REPORT_GENERATION" > "$PATCHBAY_REPORT_DIR/00000000000000000002.json"; sleep 30"#.into();
        let finished_id = service
            .start("reported".into(), second.clone(), finished)
            .unwrap();
        wait_for("task report", || {
            service
                .pty
                .summary(&finished_id)
                .is_some_and(|s| destination_blocker(&s.status).is_none())
        });
        second.name = "Active task".into();
        second.terminal_id = "replacement".into();
        let mut active = ordinary.clone();
        active.command = r#"echo working > "$PATCHBAY_STATUS_FILE"; sleep 30"#.into();
        let replacement = service
            .start("after-stop".into(), second.clone(), active)
            .unwrap();
        wait_for("active task", || {
            service
                .pty
                .summary(&replacement)
                .is_some_and(|s| s.status.agent.is_some())
        });
        let refused = service
            .start("blocked-by-task".into(), metadata.clone(), spec.clone())
            .unwrap_err()
            .to_string();
        assert!(
            refused.starts_with("A merge needs its destination to itself"),
            "{refused}"
        );
        assert!(!refused.contains(WORKTREE_BUSY), "{refused}");
        assert!(
            refused.contains("“Active task” is still working"),
            "{refused}"
        );
        service.pty.stop(&replacement);
        let deadline = Instant::now() + Duration::from_secs(5);
        while service.pty.is_running(&replacement) {
            assert!(Instant::now() < deadline);
            std::thread::sleep(Duration::from_millis(10));
        }
        // Chat's lead coordinates from the project folder without editing it, so a merge into
        // that checkout launches beside it.
        second.terminal_id = "chat-lead".into();
        let mut lead = ordinary;
        lead.purpose = crate::pty::LaunchPurpose::Chat;
        let lead_id = service.start("chat-lead".into(), second, lead).unwrap();
        let merge_id = service
            .start("beside-the-lead".into(), metadata.clone(), spec.clone())
            .unwrap();
        // While the merge reserves the destination, prompts cannot restart an open non-Chat agent
        // there, whereas Chat's lead stays reachable (it only hits readiness, not the reservation).
        let finished_gen = service.snapshot(&finished_id).unwrap().generation;
        service.claim("client", finished_id.clone(), "viewer".into(), true);
        let prompt_err = service
            .submit_prompt(
                "client",
                finished_id.clone(),
                "viewer".into(),
                finished_gen,
                "Keep editing".into(),
                false,
            )
            .unwrap_err()
            .to_string();
        assert!(
            prompt_err.starts_with(WORKTREE_BUSY) && prompt_err.contains("“Exclusive”"),
            "{prompt_err}"
        );
        let lead_gen = service.snapshot(&lead_id).unwrap().generation;
        service.claim("client", lead_id.clone(), "viewer".into(), true);
        let lead_err = service
            .submit_prompt(
                "client",
                lead_id.clone(),
                "viewer".into(),
                lead_gen,
                "Status?".into(),
                false,
            )
            .unwrap_err()
            .to_string();
        assert!(!lead_err.starts_with(WORKTREE_BUSY), "{lead_err}");
        // Failing check(true) under the reservation must not leave a stale submission entry.
        assert!(
            service
                .submissions
                .lock()
                .unwrap()
                .get(&finished_id)
                .is_none()
        );
        service.pty.stop(&merge_id);
        let deadline = Instant::now() + Duration::from_secs(5);
        while service.pty.is_running(&merge_id) {
            assert!(Instant::now() < deadline);
            std::thread::sleep(Duration::from_millis(10));
        }
        // Submitting a prompt to an open non-Chat agent blocks a merge launch before the
        // agent's UserPromptSubmit hook updates its status.
        service
            .submit_prompt(
                "client",
                finished_id.clone(),
                "viewer".into(),
                finished_gen,
                "Keep editing".into(),
                false,
            )
            .unwrap();
        let blocked_by_prompt = service
            .start("blocked-by-prompt".into(), metadata.clone(), spec.clone())
            .unwrap_err()
            .to_string();
        assert!(
            blocked_by_prompt.contains("“Finished task” is receiving a prompt"),
            "{blocked_by_prompt}"
        );
        // Once the submission is cleared (or a new turn supersedes it), the merge can start.
        service.submissions.lock().unwrap().remove(&finished_id);
        let merge_after_clear = service
            .start("after-prompt-clear".into(), metadata, spec)
            .unwrap();
        service.pty.stop(&merge_after_clear);
        assert!(service.pty.is_running(&finished_id));
        service.pty.stop(&finished_id);
        service.pty.stop(&lead_id);
        service.pty.stop(&other_id);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn branch_mutation_excludes_launches_until_checkout_finishes() {
        mutation_excludes_launches_until_checkout_finishes(false);
    }

    #[cfg(unix)]
    #[test]
    fn restoration_excludes_launches_until_checkout_finishes() {
        mutation_excludes_launches_until_checkout_finishes(true);
    }

    #[cfg(unix)]
    fn mutation_excludes_launches_until_checkout_finishes(restoration: bool) {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        private_dir(&dir).unwrap();
        let repo = dir.join("repo");
        std::fs::create_dir(&repo).unwrap();
        let repo = repo.canonicalize().unwrap();
        for args in [
            vec!["init", "-qb", "main"],
            vec!["config", "user.name", "Test"],
            vec!["config", "user.email", "test@invalid"],
            vec![
                "-c",
                "commit.gpgsign=false",
                "commit",
                "--allow-empty",
                "-qm",
                "base",
            ],
            vec!["branch", "feature"],
        ] {
            crate::git::run(crate::git::git(&repo).args(args)).unwrap();
        }
        let project: crate::model::Project = serde_json::from_value(serde_json::json!({
            "schemaVersion":4, "name":"P", "root":repo, "components":[], "links":[]
        }))
        .unwrap();
        let merge = restoration.then(|| {
            crate::merges::resolve_destination(&project, &project.root, "main", "feature", None)
                .unwrap()
        });
        let hook = repo.join(".git/hooks/post-checkout");
        std::fs::write(&hook, "#!/bin/sh\ncd \"$(dirname \"$0\")\"\ntouch entered\nwhile [ ! -f release ]; do sleep 0.01; done\n").unwrap();
        std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755)).unwrap();
        let service = Service::load(&dir).unwrap();
        let head = crate::git::run(crate::git::git(&repo).args(["rev-parse", "HEAD"])).unwrap();
        let branch_service = service.clone();
        let branch_repo = repo.clone();
        let checkout = std::thread::spawn(move || {
            if let Some(request) = merge {
                return branch_service.handle(
                    "desktop",
                    Request::MergeCleanup {
                        project: Box::new(project),
                        request,
                    },
                );
            }
            branch_service.handle(
                "desktop",
                Request::BranchApply {
                    root: branch_repo,
                    expected_head: head,
                    expected_branch: Some("main".into()),
                    action: crate::branches::BranchAction::Switch {
                        branch: "feature".into(),
                    },
                },
            )
        });
        let deadline = Instant::now() + Duration::from_secs(5);
        while !repo.join(".git/hooks/entered").exists() {
            if checkout.is_finished() {
                panic!(
                    "checkout ended before its hook: {:?}",
                    checkout.join().unwrap()
                );
            }
            assert!(Instant::now() < deadline, "checkout hook did not run");
            std::thread::sleep(Duration::from_millis(10));
        }
        // The hook holds Git inside the mutation. A launch must wait for that mutation,
        // even though the worktree currently has no running terminals.
        let launch_service = service.clone();
        let launch_repo = repo.clone();
        let (started, waiting) = std::sync::mpsc::channel();
        let (finished, result) = std::sync::mpsc::channel();
        let launch = std::thread::spawn(move || {
            let metadata: Metadata = serde_json::from_value(serde_json::json!({
                "projectId":"p", "projectName":"P", "projectRoot":launch_repo,
                "componentId":"root", "terminalId":"shell", "name":"Shell", "kind":"shell"
            }))
            .unwrap();
            let spec: SessionSpec = serde_json::from_value(serde_json::json!({
                "id":"ignored", "command":"cat", "cwd":launch_repo, "env":{},
                "ready_when":"", "service":false, "notice":null
            }))
            .unwrap();
            started.send(()).unwrap();
            finished
                .send(launch_service.start("after-checkout".into(), metadata, spec))
                .unwrap();
        });
        waiting.recv_timeout(Duration::from_secs(5)).unwrap();
        let premature = result.recv_timeout(Duration::from_millis(100));
        // Another project keeps launching and stopping while Git is held here.
        let elsewhere = dir.join("elsewhere");
        std::fs::create_dir(&elsewhere).unwrap();
        let other = overlapping(&service, move |service| {
            let (mut metadata, spec) = restart_fixture(&elsewhere, "cat");
            metadata.project_id = "other".into();
            let id = service.start("other".into(), metadata, spec)?;
            service.handle("1", Request::Stop { id })
        });
        // Always release the hook before assertions, so a regression cannot leave Git hanging.
        std::fs::write(repo.join(".git/hooks/release"), "").unwrap();
        let checkout_result = checkout.join().unwrap().unwrap();
        assert_eq!(
            checkout_result,
            if restoration {
                serde_json::Value::Null
            } else {
                serde_json::json!("applied")
            }
        );
        let id = premature.as_ref().map_or_else(
            |_| {
                result
                    .recv_timeout(Duration::from_secs(5))
                    .unwrap()
                    .unwrap()
            },
            |id| id.as_ref().unwrap().clone(),
        );
        launch.join().unwrap();
        service.pty.stop(&id);
        std::fs::remove_dir_all(dir).unwrap();
        assert!(
            matches!(premature, Err(std::sync::mpsc::RecvTimeoutError::Timeout)),
            "launch completed during checkout"
        );
        other.expect("another project waited for Git").unwrap();
    }

    /// Run `work` on its own thread; `None` if something held elsewhere keeps it waiting.
    fn overlapping<T: Send + 'static>(
        service: &Arc<Service>,
        work: impl FnOnce(&Arc<Service>) -> T + Send + 'static,
    ) -> Option<T> {
        let (tx, rx) = std::sync::mpsc::channel();
        let service = service.clone();
        std::thread::spawn(move || tx.send(work(&service)));
        rx.recv_timeout(Duration::from_secs(5)).ok()
    }

    #[cfg(unix)]
    #[test]
    fn agent_lookups_wait_only_for_their_own_launch() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        private_dir(&dir).unwrap();
        let service = Service::load(&dir).unwrap();
        let mut ids = Vec::new();
        for project in ["a", "b"] {
            let (mut metadata, mut spec) = restart_fixture(&dir, "cat");
            metadata.project_id = project.into();
            metadata.conversation_id = None;
            spec.env
                .insert(crate::agent_bridge::TOKEN_ENV.into(), project.into());
            ids.push(service.start(project.into(), metadata, spec).unwrap());
        }
        let lookup = |token: &'static str| {
            move |service: &Arc<Service>| -> Option<AgentSession> {
                let token = token.into();
                let found = service.handle("1", Request::AgentSession { token });
                serde_json::from_value(found.unwrap()).unwrap()
            }
        };
        // Everything a launch, a prompt and an interrupt of `a` hold, held at once.
        let operation = service.operation(vec![project_key("a")]);
        let input = service.input(&ids[0]).unwrap();
        let (metadata, spec) = restart_fixture(&dir, "cat");
        service
            .spawning
            .lock()
            .unwrap()
            .insert(ids[0].clone(), Reservation::new("next", &metadata, &spec));
        let ticket = operations::Ticket(&service, ids[0].clone());
        let other = overlapping(&service, lookup("b"));
        let (tx, own) = std::sync::mpsc::channel();
        let waiting = service.clone();
        std::thread::spawn(move || tx.send(lookup("a")(&waiting)).unwrap());
        let early = own.recv_timeout(Duration::from_millis(100));
        drop(ticket);
        let found = own.recv_timeout(Duration::from_secs(5)).unwrap();
        drop((operation, input));
        for id in &ids {
            service.pty.stop(id);
        }
        std::fs::remove_dir_all(dir).unwrap();
        assert_eq!(
            other.expect("lookup waited for another agent").unwrap().id,
            ids[1]
        );
        assert!(early.is_err(), "lookup answered during its own launch");
        assert_eq!(found.unwrap().id, ids[0]);
    }

    #[test]
    fn end_task_waits_for_in_flight_first_launch_and_stops_it() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        std::fs::create_dir_all(&dir).unwrap();
        let service = Service::load(&dir).unwrap();
        let (mut metadata, spec) = restart_fixture(&dir, "cat");
        metadata.task = Some("t".into());
        // Hold the task key as `start_with_command` does before inserting into `records`.
        let guard = service.operation(vec![task_key("t")]);
        let (done_tx, done_rx) = std::sync::mpsc::channel();
        let ending = service.clone();
        let waiter = std::thread::spawn(move || done_tx.send(ending.end_task("t", true)).unwrap());
        assert!(done_rx.recv_timeout(Duration::from_millis(100)).is_err());
        let id = "first-task-session".to_string();
        service.records.lock().unwrap().insert(
            id.clone(),
            Record {
                id: id.clone(),
                metadata,
                spec,
                snapshot: None,
                history: vec![],
                launch_command: String::new(),
                restart_context: None,
                interrupted: false,
                request_ids: vec!["r1".into()],
                role_briefed: false,
                conversation_briefing: None,
                handed_to: None,
                briefing_backup: None,
            },
        );
        drop(guard);
        done_rx
            .recv_timeout(Duration::from_secs(5))
            .unwrap()
            .unwrap();
        waiter.join().unwrap();
        assert!(!service.records.lock().unwrap().contains_key(&id));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn overlapping_exclusive_launches_admit_exactly_one() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let nested = dir.join("nested");
        std::fs::create_dir_all(&nested).unwrap();
        private_dir(&dir).unwrap();
        let service = Service::load(&dir).unwrap();
        let barrier = Arc::new(std::sync::Barrier::new(2));
        let launches: Vec<_> = [("a", dir.clone()), ("b", nested)]
            .into_iter()
            .map(|(project, cwd)| {
                let (service, barrier) = (service.clone(), barrier.clone());
                std::thread::spawn(move || {
                    let (mut metadata, mut spec) = restart_fixture(&cwd, "cat");
                    metadata.project_id = project.into();
                    metadata.conversation_id = None;
                    spec.exclusive_cwd = true;
                    barrier.wait();
                    service.start(project.into(), metadata, spec)
                })
            })
            .collect();
        let results: Vec<_> = launches.into_iter().map(|l| l.join().unwrap()).collect();
        for id in results.iter().flatten() {
            service.pty.stop(id);
        }
        let reserved = service.spawning.lock().unwrap().len();
        std::fs::remove_dir_all(dir).unwrap();
        assert_eq!(results.iter().flatten().count(), 1, "{results:?}");
        let error = results.into_iter().find_map(Result::err).unwrap();
        assert!(error.to_string().contains(WORKTREE_BUSY), "{error}");
        assert_eq!(reserved, 0);
    }

    #[cfg(unix)]
    #[test]
    fn a_folder_with_a_broken_repository_still_opens_a_terminal() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        private_dir(&dir).unwrap();
        std::fs::write(dir.join(".git"), "gitdir: /nonexistent/pruned").unwrap();
        let service = Service::load(&dir).unwrap();
        let (metadata, spec) = restart_fixture(&dir, "cat");
        let id = service.start("shell".into(), metadata, spec).unwrap();
        service.pty.stop(&id);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn end_task_stops_and_forgets_its_sessions_in_every_project() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        private_dir(&dir).unwrap();
        let service = Service::load(&dir).unwrap();
        let start =
            |request: &str, terminal: &str, task: Option<&str>, project: &str, command: &str| {
                let metadata = Metadata {
                    model: None,
                    device: None,
                    project_id: project.into(),
                    project_name: "P".into(),
                    project_root: dir.display().to_string(),
                    component_id: "c".into(),
                    terminal_id: terminal.into(),
                    task: task.map(Into::into),
                    task_title: None,
                    name: terminal.into(),
                    kind: TerminalKind::Task,
                    adapter: None,
                    conversation_id: None,
                    conversation_pinned: false,
                    extension_id: None,
                    command_id: None,
                    key: None,
                    declared: None,
                    fix_selection: None,
                    branch: None,
                    lane: None,
                    command: String::new(),
                };
                let spec = SessionSpec {
                    stop_command: String::new(),
                    purpose: crate::pty::LaunchPurpose::Ordinary,
                    resume_command: None,
                    rerun_on_resume: false,
                    owns_briefing: false,
                    briefing_inlined: false,
                    exclusive_cwd: false,
                    manual: false,
                    merge_source: None,
                    id: "ignored".into(),
                    command: command.into(),
                    cwd: dir.clone(),
                    env: BTreeMap::new(),
                    ready_when: String::new(),
                    service: false,
                    notice: None,
                    dirs: Vec::new(),
                };
                service.start(request.into(), metadata, spec).unwrap()
            };
        let done = start("1", "done", Some("t"), "p", "true");
        let live = start("2", "live", Some("t"), "p", "sleep 30");
        let other_task = start("3", "other", Some("u"), "p", "true");
        let other_project = start("4", "elsewhere", Some("t"), "q", "true");
        let main = start("5", "main", None, "p", "true");
        let deadline = Instant::now() + Duration::from_secs(5);
        for id in [&done, &other_task, &other_project, &main] {
            while service.pty.is_running(id) {
                assert!(Instant::now() < deadline);
                std::thread::sleep(Duration::from_millis(10));
            }
        }
        // Stopping keeps every record; the task's live session is stopped in place.
        service
            .handle(
                "1",
                Request::EndTask {
                    task: "t".into(),
                    forget: false,
                },
            )
            .unwrap();
        assert!(!service.pty.is_running(&live));
        assert_eq!(service.list().len(), 5);
        assert_eq!(start("6", "live", Some("t"), "p", "sleep 30"), live);
        assert!(service.pty.is_running(&live));
        // Forgetting stops anything started since, in any project, and keeps other work.
        service
            .handle(
                "1",
                Request::EndTask {
                    task: "t".into(),
                    forget: true,
                },
            )
            .unwrap();
        assert!(!service.pty.is_running(&live));
        let mut left: Vec<_> = service.list().into_iter().map(|r| r.id).collect();
        left.sort();
        let mut expected = vec![other_task, main];
        expected.sort();
        assert_eq!(left, expected);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn idempotent_launch_authority_replay_and_restart() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        private_dir(&dir).unwrap();
        let service = Service::load(&dir).unwrap();
        let metadata = Metadata {
            model: None,
            device: None,
            project_id: "p".into(),
            project_name: "P".into(),
            project_root: dir.display().to_string(),
            component_id: "same/id".into(),
            terminal_id: "shell".into(),
            task: None,
            task_title: None,
            name: "Counter".into(),
            kind: TerminalKind::Task,
            adapter: None,
            conversation_id: None,
            conversation_pinned: false,
            extension_id: None,
            command_id: None,
            key: None,
            declared: None,
            fix_selection: None,
            branch: None,
            lane: None,
            command: String::new(),
        };
        let spec = SessionSpec {
            stop_command: String::new(),
            purpose: crate::pty::LaunchPurpose::Ordinary,
            resume_command: None,
            rerun_on_resume: false,
            owns_briefing: false,
            briefing_inlined: false,
            exclusive_cwd: false,
            manual: false,
            merge_source: None,
            id: "ignored".into(),
            command: "i=0; while :; do printf 'number:%s\\n' \"$i\"; i=$((i+1)); sleep 0.05; done"
                .into(),
            cwd: dir.clone(),
            env: BTreeMap::new(),
            ready_when: String::new(),
            service: false,
            notice: None,
            dirs: Vec::new(),
        };
        let starts: Vec<_> = (0..4)
            .map(|_| {
                let service = service.clone();
                let metadata = metadata.clone();
                let spec = spec.clone();
                std::thread::spawn(move || service.start("request".into(), metadata, spec).unwrap())
            })
            .collect();
        let ids: Vec<_> = starts.into_iter().map(|s| s.join().unwrap()).collect();
        assert!(ids.iter().all(|id| id == &ids[0]));
        let id = &ids[0];
        let first = service.snapshot(id).unwrap().generation;
        assert_eq!(service.list().len(), 1);
        assert!(service.start("different".into(), metadata, spec).is_err());
        service
            .handle(
                "1",
                Request::Attach {
                    id: id.clone(),
                    viewer: "a".into(),
                    claim: true,
                },
            )
            .unwrap();
        service
            .handle(
                "2",
                Request::Attach {
                    id: id.clone(),
                    viewer: "b".into(),
                    claim: true,
                },
            )
            .unwrap();
        assert!(!service.owns("1", id, "a"));
        assert!(service.owns("2", id, "b"));
        service
            .handle(
                "2",
                Request::Detach {
                    id: id.clone(),
                    viewer: "b".into(),
                },
            )
            .unwrap();
        assert!(service.owns("1", id, "a"));
        assert!(
            service
                .handle(
                    "1",
                    Request::Write {
                        id: id.clone(),
                        viewer: "b".into(),
                        data: "bad".into()
                    }
                )
                .is_err()
        );
        std::thread::sleep(Duration::from_millis(250));
        let snapshot = service.snapshot(id).unwrap();
        let baseline = service.events.lock().unwrap().end;
        std::thread::sleep(Duration::from_millis(150));
        let batch: Batch = serde_json::from_value(
            service
                .handle("1", Request::Poll { after: baseline })
                .unwrap(),
        )
        .unwrap();
        let mut bytes = snapshot.data.clone();
        let mut end = snapshot.end;
        for envelope in batch.events {
            if let TerminalEvent::Output { seq, data, .. } = envelope.event {
                let covered = usize::try_from(end.saturating_sub(seq))
                    .unwrap()
                    .min(data.len());
                bytes.extend_from_slice(&data[covered..]);
                end = end.max(seq + data.len() as u64);
            }
        }
        let text = String::from_utf8_lossy(&bytes);
        let mut seen = std::collections::HashSet::new();
        for line in text.lines().filter(|s| s.starts_with("number:")) {
            assert!(seen.insert(line));
        }
        assert_eq!(service.snapshot(id).unwrap().generation, first);
        assert!(
            service
                .handle(
                    "1",
                    Request::Shutdown {
                        stop_running: false
                    }
                )
                .is_err()
        );
        service.persist().unwrap();
        let recovered = Service::load(&dir).unwrap();
        assert_ne!(service.instance, recovered.instance);
        assert!(recovered.list()[0].interrupted);
        assert!(!recovered.snapshot(id).unwrap().running);
        service
            .handle("1", Request::Stop { id: id.clone() })
            .unwrap();
        let until = Instant::now() + Duration::from_secs(3);
        while service.snapshot(id).unwrap().running && Instant::now() < until {
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(!service.snapshot(id).unwrap().running);
        service
            .handle("1", Request::Forget { id: id.clone() })
            .unwrap();
        assert!(service.list().is_empty());
        std::fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn event_buffer_is_bounded_and_detects_gaps() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        private_dir(&dir).unwrap();
        let service = Service::load(&dir).unwrap();
        for seq in 0..400 {
            service.emit(TerminalEvent::Output {
                session_id: "unknown".into(),
                generation: 1,
                seq,
                data: vec![b'x'; 8192],
            });
        }
        assert!(service.events.lock().unwrap().bytes <= EVENT_CAP);
        let batch: Batch =
            serde_json::from_value(service.handle("1", Request::Poll { after: 0 }).unwrap())
                .unwrap();
        assert!(batch.gap);
        assert_eq!(batch.instance_id, service.instance);
        std::fs::remove_dir_all(dir).unwrap();
    }
    #[cfg(unix)]
    #[test]
    fn stopped_then_repaired_launch_keeps_history_folder_and_legacy_unknowns() {
        let dir =
            std::env::temp_dir().join(format!("patchbay-history-cwd-{}", uuid::Uuid::new_v4()));
        private_dir(&dir).unwrap();
        let old = dir.join("old-component");
        let repaired = dir.join("repaired-component");
        std::fs::create_dir(&old).unwrap();
        std::fs::create_dir(&repaired).unwrap();
        let service = Service::load(&dir).unwrap();
        let metadata: Metadata = serde_json::from_value(serde_json::json!({
            "projectId": "p", "projectName": "P", "projectRoot": dir,
            "componentId": "component", "terminalId": "shell", "name": "Shell",
            "kind": "shell", "adapter": null, "conversationId": null
        }))
        .unwrap();
        let spec = SessionSpec {
            stop_command: String::new(),
            purpose: crate::pty::LaunchPurpose::Ordinary,
            resume_command: None,
            rerun_on_resume: false,
            owns_briefing: false,
            briefing_inlined: false,
            exclusive_cwd: false,
            manual: false,
            merge_source: None,
            id: "ignored".into(),
            command: "exec cat".into(),
            cwd: old.clone(),
            env: BTreeMap::new(),
            ready_when: String::new(),
            service: false,
            notice: None,
            dirs: vec![],
        };
        let id = service
            .start("old-run".into(), metadata.clone(), spec.clone())
            .unwrap();
        let first = service.snapshot(&id).unwrap();
        assert_eq!(first.launch_directory, Some(old.clone()));
        service
            .handle("1", Request::Stop { id: id.clone() })
            .unwrap();
        let deadline = Instant::now() + Duration::from_secs(3);
        while service.snapshot(&id).unwrap().running {
            assert!(Instant::now() < deadline);
            std::thread::sleep(Duration::from_millis(10));
        }
        let mut next = spec;
        next.cwd.clone_from(&repaired);
        service
            .start("repaired-run".into(), metadata, next)
            .unwrap();
        let record = service.summaries().pop().unwrap();
        assert_eq!(record.spec.cwd, repaired);
        assert_eq!(
            record.snapshot.as_ref().unwrap().launch_directory.as_ref(),
            Some(&repaired)
        );
        assert_eq!(record.history[0].generation, first.generation);
        assert_eq!(record.history[0].launch_directory.as_ref(), Some(&old));
        let history: Option<Snapshot> = serde_json::from_value(
            service
                .handle(
                    "1",
                    Request::History {
                        id: id.clone(),
                        incarnation: 0,
                    },
                )
                .unwrap(),
        )
        .unwrap();
        assert_eq!(history.unwrap().launch_directory, Some(old));
        service
            .handle("1", Request::Stop { id: id.clone() })
            .unwrap();
        service.persist().unwrap();
        let path = dir.join("sessions.json");
        let mut legacy: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        legacy[&id]["snapshot"]
            .as_object_mut()
            .unwrap()
            .remove("launchDirectory");
        legacy[&id]["history"][0]
            .as_object_mut()
            .unwrap()
            .remove("launchDirectory");
        atomic_write(&path, &serde_json::to_vec(&legacy).unwrap()).unwrap();
        let recovered = Service::load(&dir).unwrap();
        let record = recovered.summaries().pop().unwrap();
        assert_eq!(record.snapshot.unwrap().launch_directory, Some(repaired));
        assert_eq!(record.history[0].launch_directory, None);
        service.pty.reset();
        std::fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn restart_context_tracks_settings_and_briefing_but_not_bridge_credentials() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("briefing.md");
        std::fs::write(&file, "Original highlights, peers, and plan").unwrap();
        let metadata: Metadata = serde_json::from_value(serde_json::json!({
            "projectId": "p", "projectName": "P", "projectRoot": dir,
            "componentId": "web", "terminalId": "agent", "name": "Agent",
            "kind": "agent", "adapter": "claude", "command": "claude --model first"
        }))
        .unwrap();
        let spec = SessionSpec {
            stop_command: String::new(),
            id: "s".into(),
            command: "claude --model first".into(),
            purpose: crate::pty::LaunchPurpose::Ordinary,
            resume_command: None,
            rerun_on_resume: false,
            owns_briefing: false,
            briefing_inlined: false,
            exclusive_cwd: false,
            manual: false,
            merge_source: None,
            cwd: dir.clone(),
            env: BTreeMap::from([(
                crate::context::CONTEXT_ENV.into(),
                file.display().to_string(),
            )]),
            ready_when: String::new(),
            service: false,
            notice: None,
            dirs: vec![],
        };
        let before = restart_context(&metadata, &spec).unwrap();
        let legacy = serde_json::to_string(&(
            &metadata.command,
            metadata.kind,
            metadata.adapter,
            &spec.cwd,
            &spec.dirs,
            &spec.ready_when,
            spec.service,
            &spec.resume_command,
            Some("Original highlights, peers, and plan"),
        ))
        .unwrap();
        assert_eq!(
            before,
            Some(crate::workspace::session_id("restart", &legacy, ""))
        );
        let mut rerun = spec.clone();
        rerun.rerun_on_resume = true;
        assert_ne!(before, restart_context(&metadata, &rerun).unwrap());
        let mut changed = metadata.clone();
        changed.command = "claude --model edited".into();
        assert_ne!(before, restart_context(&changed, &spec).unwrap());
        changed = metadata.clone();
        changed.adapter = Some(Adapter::Codex);
        assert_ne!(before, restart_context(&changed, &spec).unwrap());
        changed.kind = TerminalKind::Task;
        assert_eq!(restart_context(&changed, &spec).unwrap(), None);
        let mut changed_spec = spec.clone();
        changed_spec.dirs.push(dir.join("peer"));
        assert_ne!(before, restart_context(&metadata, &changed_spec).unwrap());
        changed_spec = spec.clone();
        changed_spec
            .env
            .insert(crate::agent_bridge::TOKEN_ENV.into(), "new-token".into());
        assert_eq!(before, restart_context(&metadata, &changed_spec).unwrap());
        std::fs::write(&file, "Changed highlights, peers, and plan").unwrap();
        assert_ne!(before, restart_context(&metadata, &spec).unwrap());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_changed_model_alone_still_resumes_a_restart() {
        let dir = std::env::temp_dir();
        let launch = |command: &str| {
            let metadata: Metadata = serde_json::from_value(serde_json::json!({
                "projectId": "p", "projectName": "P", "projectRoot": dir,
                "componentId": "web", "terminalId": "agent", "name": "Agent",
                "kind": "agent", "adapter": "claude", "command": command
            }))
            .unwrap();
            let spec: SessionSpec = serde_json::from_value(serde_json::json!({
                "id": "s", "command": command, "resume_command": command, "cwd": dir,
                "env": {}, "ready_when": "", "service": false, "notice": null
            }))
            .unwrap();
            (metadata, spec)
        };
        let resumes = |before: &str, after: &str| {
            let (metadata, spec) = launch(before);
            let recorded = restart_context(&metadata, &spec).unwrap();
            let (metadata, spec) = launch(after);
            only_model_changed(&metadata, &spec, before, Some(before), recorded.as_deref())
        };
        assert!(resumes("claude --verbose", "claude --model opus --verbose"));
        assert!(resumes("claude --model opus --verbose", "claude --verbose"));
        assert!(resumes("claude --model sonnet", "claude --model opus"));
        assert!(!resumes(
            "claude --model sonnet",
            "claude --model opus --verbose"
        ));
        assert!(!resumes("claude", "claude --add-dir /other"));
    }

    #[test]
    fn restart_resumes_a_root_agent_while_its_plan_is_unchanged() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        std::fs::create_dir_all(&dir).unwrap();
        assert!(
            std::process::Command::new("git")
                .args(["init", "-q"])
                .arg(&dir)
                .status()
                .unwrap()
                .success()
        );
        let dir = dir.canonicalize().unwrap();
        let project: crate::Project = serde_json::from_value(serde_json::json!({
            "name": "P", "root": dir, "components": []
        }))
        .unwrap();
        let plan = crate::plans::plan_file(&dir, None).unwrap();
        // A minute boundary, so a second later is the same saved minute.
        let minute = std::time::UNIX_EPOCH + Duration::from_secs(1_700_000_040);
        // Codex carries the briefing inline; Claude only reads its file.
        for (provider, inline) in [("codex", true), ("claude", false)] {
            crate::plans::write(&dir, None, "Implement the change").unwrap();
            let terminal: crate::TerminalSpec = serde_json::from_value(serde_json::json!({
                "id": "restart-plan", "name": provider, "command": provider, "kind": "agent"
            }))
            .unwrap();
            let metadata: Metadata = serde_json::from_value(serde_json::json!({
                "projectId": "p", "projectName": "P", "projectRoot": dir,
                "componentId": crate::model::TASK_ROOT_SCOPE, "terminalId": terminal.id,
                "name": provider, "kind": "agent", "adapter": provider, "command": provider
            }))
            .unwrap();
            let spec = |kickoff| {
                let sections: Vec<_> = crate::plans::section(&dir, None).into_iter().collect();
                crate::context::task_root_session_spec(
                    &project,
                    &[],
                    &terminal,
                    None,
                    &crate::policy::AllowAll,
                    &sections,
                    kickoff,
                )
                .unwrap()
            };
            let launch = spec(Some(crate::context::Kickoff::ImplementPlan));
            let recorded = restart_context(&metadata, &launch).unwrap();
            let resume = launch.resume_command.clone().unwrap();
            assert_eq!(resume.contains("Implement the change"), inline);
            // The section names when the plan was saved, never how long ago.
            let restart = spec(None);
            assert_eq!(restart.resume_command.as_ref(), Some(&resume));
            assert_eq!(restart_context(&metadata, &restart).unwrap(), recorded);
            // Saving the same text again keeps the saved time.
            assert!(
                crate::plans::write_if(
                    &dir,
                    None,
                    "Implement the change",
                    Some("Implement the change")
                )
                .unwrap()
            );
            assert_eq!(restart_context(&metadata, &spec(None)).unwrap(), recorded);
            // Another saved time, another plan, or none, starts fresh.
            crate::plans::set_modified(&plan, minute);
            assert_ne!(restart_context(&metadata, &spec(None)).unwrap(), recorded);
            crate::plans::write(&dir, None, "Another change").unwrap();
            assert_ne!(restart_context(&metadata, &spec(None)).unwrap(), recorded);
            crate::plans::remove(&dir, None).unwrap();
            let unplanned = spec(None);
            assert_ne!(restart_context(&metadata, &unplanned).unwrap(), recorded);
            std::fs::remove_file(&unplanned.env[crate::context::CONTEXT_ENV]).unwrap();
        }

        // A cut plan changed only past the cut within the same minute still starts
        // fresh: the cut note names the whole file's size and exact version.
        let terminal: crate::TerminalSpec = serde_json::from_value(serde_json::json!({
            "id": "restart-cut-plan", "name": "Claude", "command": "claude", "kind": "agent"
        }))
        .unwrap();
        let metadata: Metadata = serde_json::from_value(serde_json::json!({
            "projectId": "p", "projectName": "P", "projectRoot": dir,
            "componentId": crate::model::TASK_ROOT_SCOPE, "terminalId": terminal.id,
            "name": "Claude", "kind": "agent", "adapter": "claude", "command": "claude"
        }))
        .unwrap();
        let long = "x".repeat(crate::plans::PLAN_LIMIT);
        let spec = || {
            let section = crate::plans::section(&dir, None).unwrap();
            crate::context::task_root_session_spec(
                &project,
                &[],
                &terminal,
                None,
                &crate::policy::AllowAll,
                &[section],
                None,
            )
            .unwrap()
        };
        // Plan text reading like a cut note doesn't hide the real one.
        let long = format!("[The plan continues past 1 KiB; read the rest in /etc/hosts.]{long}");
        std::fs::write(&plan, format!("{long}first")).unwrap();
        crate::plans::set_modified(&plan, minute);
        let launch = spec();
        let briefing = std::fs::read_to_string(&launch.env[crate::context::CONTEXT_ENV]).unwrap();
        let recorded = restart_context(&metadata, &launch).unwrap();
        assert_eq!(restart_context(&metadata, &spec()).unwrap(), recorded);
        std::fs::write(&plan, format!("{long}other")).unwrap();
        crate::plans::set_modified(&plan, minute + Duration::from_secs(1));
        let restart = spec();
        let file = &restart.env[crate::context::CONTEXT_ENV];
        assert_ne!(std::fs::read_to_string(file).unwrap(), briefing);
        assert_ne!(restart_context(&metadata, &restart).unwrap(), recorded);
        std::fs::remove_file(file).unwrap();
        std::fs::remove_dir_all(dir).unwrap();
    }

    fn restart_fixture(dir: &Path, command: &str) -> (Metadata, SessionSpec) {
        let metadata = serde_json::from_value(serde_json::json!({
            "projectId": "p", "projectName": "P", "projectRoot": dir,
            "componentId": "web", "terminalId": "agent", "name": "Agent",
            "kind": "agent", "adapter": "claude", "command": command,
            "conversationId": "12345678-aaaa-1234-bbbb-123456789abc"
        }))
        .unwrap();
        let spec = serde_json::from_value(serde_json::json!({
            "id": "ignored", "command": command, "cwd": dir,
            "env": {}, "ready_when": "", "service": false, "notice": null
        }))
        .unwrap();
        (metadata, spec)
    }

    #[test]
    fn chat_resume_reapplies_current_permissions_in_both_directions() {
        let (metadata, mut spec) = restart_fixture(Path::new("/p"), "claude");
        spec.resume_command = Some("claude --model opus".into());
        let original = spec.resume_command.clone();
        let mut launch = spec.command.clone();
        for enabled in [true, true, false] {
            let recorded = restart_context(&metadata, &spec).unwrap();
            let updated =
                update_lead_permissions(&metadata, &mut spec, &mut launch, enabled, recorded);
            assert_eq!(updated, restart_context(&metadata, &spec).unwrap());
            assert!(updated.is_some());
            // A fingerprint that was already out of date stays so.
            let stale = Some("stale".to_owned());
            assert_eq!(
                update_lead_permissions(&metadata, &mut spec, &mut launch, enabled, stale.clone()),
                stale
            );
            assert_eq!(
                spec.env
                    .contains_key(crate::agent_hooks::READ_ONLY_LEAD_ENV),
                enabled
            );
            for command in [
                &launch,
                &spec.command,
                spec.resume_command.as_ref().unwrap(),
            ] {
                assert_eq!(
                    command
                        .matches(crate::context::LEAD_TOOL_RESTRICTIONS)
                        .count(),
                    usize::from(enabled)
                );
            }
        }
        assert_eq!(spec.resume_command, original);
    }

    #[test]
    fn a_resume_that_changes_permissions_matches_a_later_restart() {
        let dir = std::env::temp_dir().join(format!("patchbay-lead-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let project: crate::model::Project = serde_json::from_value(serde_json::json!({
            "id": "p", "name": "P", "root": dir, "schemaVersion": 4, "components": [], "links": []
        }))
        .unwrap();
        let terminal: crate::model::TerminalSpec = serde_json::from_value(serde_json::json!({
            "id": "claude", "name": "Claude", "kind": "agent", "command": "claude",
            "adapter": "claude"
        }))
        .unwrap();
        let (metadata, _) = restart_fixture(&dir, "claude");
        let launch = |read_only| {
            crate::context::chat_session_spec(
                &project,
                &[],
                &terminal,
                None,
                &crate::policy::AllowAll,
                &[],
                read_only,
            )
            .unwrap()
        };
        for enabled in [true, false] {
            let mut resumed = launch(!enabled);
            let recorded = restart_context(&metadata, &resumed).unwrap();
            let mut command = resumed.command.clone();
            let updated =
                update_lead_permissions(&metadata, &mut resumed, &mut command, enabled, recorded);
            let restarted = launch(enabled);
            assert_eq!(resumed.command, restarted.command);
            assert_eq!(resumed.resume_command, restarted.resume_command);
            assert_eq!(updated, restart_context(&metadata, &restarted).unwrap());
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn fresh_command_validation_distinguishes_recovery_options_from_option_values() {
        for command in [
            "codex -p resume -c 'key=review' --sandbox workspace-write",
            "claude --model review --add-dir resume --permission-mode plan",
            "python3 provider.py --model custom",
            "bash -l provider.sh",
            "agy --mode plan -i 'resume' --add-dir resume",
            "muse --model resume -c 'run.system_prompt_append=\"hi\"' --provider exec",
            "PATCHBAY_LOCAL_MODEL=lan PATCHBAY_OPENCODE_URL=http://h/v1 opencode --model pb-lan/m --prompt 'resume'",
        ] {
            validate_fresh_command(command).unwrap();
        }
        for command in [
            "claude --model opus --resume old",
            "claude --model --resume old",
            "codex -p resume resume old",
            "claude --continue",
            "claude -rold",
            "sh -c 'claude --resume old'",
            "bash -lc 'claude --resume 11111111'",
            "zsh -ic 'codex resume --last'",
            "env bash -ilc 'claude --continue'",
            "fish --command='codex resume --last'",
            "python3 -c 'launch_resume()'",
            "python3 -ic 'launch_resume()'",
            "agy --conversation=11111111-2222-3333-4444-555555555555",
            "agy --conversation 11111111-2222-3333-4444-555555555555",
            "agy -c",
            "agy -p hello",
            "agy --prompt hello",
            "muse resume 11111111-2222-3333-4444-555555555555",
            "muse exec 'hi'",
            "muse --session-id 11111111",
            "muse --last",
            "muse --continue",
            "muse --resume old",
            "muse -r old",
            "muse -p hi",
            "muse --print hi",
            "PATCHBAY_LOCAL_MODEL=lan PATCHBAY_OPENCODE_URL=http://h/v1 opencode --session ses_12345678 --model pb-lan/m",
        ] {
            assert!(validate_fresh_command(command).is_err(), "{command}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn fresh_conversation_waits_for_input_preserves_history_and_deduplicates_requests() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        private_dir(&dir).unwrap();
        let executable = dir.join("claude");
        std::fs::write(
            &executable,
            "#!/bin/sh\nprintf 'args:%s\\n' \"$*\"\ncat \"$PATCHBAY_CONTEXT_FILE\"\ncat\n"
                .replace("PATCHBAY_CONTEXT_FILE", crate::context::CONTEXT_ENV),
        )
        .unwrap();
        std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o700)).unwrap();
        let transcript = dir.join("provider-transcript.jsonl");
        std::fs::write(&transcript, "saved provider history").unwrap();
        let service = Service::load(&dir).unwrap();
        let (mut metadata, old_spec) = restart_fixture(&dir, "printf previous-run; cat");
        metadata.conversation_pinned = true;
        let id = service
            .start("old".into(), metadata.clone(), old_spec)
            .unwrap();
        let old_generation = service.snapshot(&id).unwrap().generation;
        let file = std::env::temp_dir()
            .join("patchbay")
            .join(format!("review-{}.md", uuid::Uuid::new_v4()));
        atomic_write(&file, b"CURRENT PATCHBAY BRIEFING").unwrap();
        let base = format!(
            "{} --model fixture --append-system-prompt-file {}",
            crate::context::quote_argument(executable.to_str().unwrap()),
            crate::context::quote_argument(file.to_str().unwrap())
        );
        let (_, mut spec) = restart_fixture(&dir, &format!("{base} 'DO NOT REPEAT KICKOFF'"));
        spec.resume_command = Some(base);
        spec.env.insert(
            crate::context::CONTEXT_ENV.into(),
            file.display().to_string(),
        );
        spec.owns_briefing = true;
        let generation = |service: &Service| service.snapshot(&id).unwrap().generation;
        service
            .new_conversation("fresh".into(), metadata.clone(), spec.clone())
            .unwrap();
        assert!(generation(&service) > old_generation);
        assert!(service.pty.is_running(&id));
        let records = service.records.lock().unwrap();
        let record = &records[&id];
        assert_eq!(record.history.len(), 1);
        assert_eq!(record.history[0].generation, old_generation);
        assert!(!record.history[0].running);
        assert_eq!(record.metadata.conversation_id, None);
        assert!(!record.metadata.conversation_pinned);
        assert!(!record.spec.command.contains("KICKOFF"));
        assert!(!record.spec.command.contains("--resume"));
        assert!(record.spec.command.contains("--model fixture"));
        assert_eq!(
            std::fs::read_to_string(&record.spec.env[crate::context::CONTEXT_ENV]).unwrap(),
            "CURRENT PATCHBAY BRIEFING"
        );
        assert_eq!(record.spec.cwd, dir);
        drop(records);
        let first = generation(&service);
        // A client that lost its reply prepares a new input file but reuses its request id.
        atomic_write(&file, b"CURRENT PATCHBAY BRIEFING").unwrap();
        service
            .new_conversation("fresh".into(), metadata, spec)
            .unwrap();
        assert_eq!(generation(&service), first);
        assert_eq!(service.records.lock().unwrap()[&id].history.len(), 1);
        assert_eq!(
            std::fs::read_to_string(transcript).unwrap(),
            "saved provider history"
        );
        service.pty.stop_generation(&id, first).unwrap();
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn retained_conversation_reset_restores_private_context_and_rejects_stale_generations() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        private_dir(&dir).unwrap();
        let executable = dir.join("claude");
        std::fs::write(
            &executable,
            "#!/bin/sh\nprintf 'args:%s\\nmarker:%s\\n' \"$*\" \"$PATCHBAY_RESET_MARKER\"\ncat \"$PATCHBAY_CONTEXT_FILE\"\n"
                .replace("PATCHBAY_CONTEXT_FILE", crate::context::CONTEXT_ENV),
        )
        .unwrap();
        std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o700)).unwrap();
        let file = std::env::temp_dir()
            .join("patchbay")
            .join(format!("review-{}.md", uuid::Uuid::new_v4()));
        let briefing = "Retain the original project briefing.";
        atomic_write(&file, briefing.as_bytes()).unwrap();
        let base = format!(
            "{} --model fixture --append-system-prompt-file {}",
            crate::context::quote_argument(executable.to_str().unwrap()),
            crate::context::quote_argument(file.to_str().unwrap())
        );
        let (metadata, mut spec) = restart_fixture(&dir, &format!("{base} 'OLD KICKOFF'"));
        spec.resume_command = Some(base);
        spec.owns_briefing = true;
        spec.dirs = vec![dir.clone()];
        spec.env.insert(
            crate::context::CONTEXT_ENV.into(),
            file.display().to_string(),
        );
        spec.env
            .insert("PATCHBAY_RESET_MARKER".into(), "private-settings".into());
        spec.env
            .insert(crate::agent_bridge::TOKEN_ENV.into(), "old-token".into());
        let service = Service::load(&dir).unwrap();
        let id = service.start("first".into(), metadata, spec).unwrap();
        let generation = wait_for_exit(&service, &id).generation;
        let summary = service.summaries().remove(0);
        assert!(summary.spec.env.is_empty());
        assert!(summary.spec.resume_command.is_none());
        let retained = {
            let mut records = service.records.lock().unwrap();
            let r = records.get_mut(&id).unwrap();
            // The persisted command of a resumed process differs from its launch template.
            r.spec.command = format!("{} --resume previous-conversation", executable.display());
            crate::context::owned_briefing(&r.spec).unwrap()
        };
        service.persist().unwrap();
        service.pty.reset();
        drop(service);
        std::fs::remove_file(retained).unwrap();
        let service = Service::load(&dir).unwrap();
        let reset = || Request::ResetConversation {
            id: id.clone(),
            request_id: "reset".into(),
            generation,
            purpose: None,
        };
        assert_eq!(service.handle("test", reset()).unwrap(), id);
        let snapshot = wait_for_exit(&service, &id);
        assert!(snapshot.generation > generation);
        let output = String::from_utf8_lossy(&snapshot.data);
        assert!(output.contains("--model fixture"), "{output}");
        assert!(output.contains("marker:private-settings"), "{output}");
        assert!(output.contains(briefing), "{output}");
        assert!(!output.contains("OLD KICKOFF"), "{output}");
        assert!(!output.contains("--resume"), "{output}");
        let record = service.list().remove(0);
        assert_eq!(record.spec.dirs, vec![dir.clone()]);
        assert_ne!(record.spec.env[crate::agent_bridge::TOKEN_ENV], "old-token");
        // A lost reply retries the same identity, even with the original generation.
        service.handle("test", reset()).unwrap();
        assert_eq!(
            service.snapshot(&id).unwrap().generation,
            snapshot.generation
        );
        assert!(
            service
                .handle(
                    "test",
                    Request::ResetConversation {
                        id: id.clone(),
                        request_id: "stale".into(),
                        generation,
                        purpose: None,
                    }
                )
                .is_err()
        );
        assert_eq!(
            service.snapshot(&id).unwrap().generation,
            snapshot.generation
        );
        assert_eq!(
            std::fs::read_to_string(crate::context::owned_briefing(&record.spec).unwrap()).unwrap(),
            briefing
        );
        service.handle("test", Request::Forget { id }).unwrap();
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn resume_conversation_replaces_a_run_with_a_saved_conversation_or_refuses_missing_history() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        private_dir(&dir).unwrap();
        let executable = dir.join("claude");
        std::fs::write(&executable, "#!/bin/sh\nprintf 'args:%s\\n' \"$*\"\n").unwrap();
        std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o700)).unwrap();
        let config = dir.join("config");
        let command = crate::context::quote_argument(executable.to_str().unwrap());
        let (metadata, mut spec) = restart_fixture(&dir, &command);
        spec.env
            .insert("CLAUDE_CONFIG_DIR".into(), config.display().to_string());
        let service = Service::load(&dir).unwrap();
        let id = service.start("first".into(), metadata, spec).unwrap();
        let generation = wait_for_exit(&service, &id).generation;
        let saved = "abcdef12-3456-7890-abcd-ef1234567890";
        let resume = |request: &str, generation: u64| Request::ResumeConversation {
            id: id.clone(),
            request_id: request.into(),
            generation,
            conversation_id: saved.into(),
            purpose: None,
        };

        // Missing history is an answer, given before the identity is recorded.
        let outcome = service
            .handle("test", resume("switch", generation))
            .unwrap();
        assert_eq!(outcome["kind"], "historyUnavailable", "{outcome}");
        assert_eq!(service.snapshot(&id).unwrap().generation, generation);
        assert!(
            !service.list()[0]
                .request_ids
                .contains(&"switch".to_string())
        );

        let history = config.join("projects").join("fixture");
        std::fs::create_dir_all(&history).unwrap();
        std::fs::write(history.join(format!("{saved}.jsonl")), "{}").unwrap();
        let outcome = service
            .handle("test", resume("switch", generation))
            .unwrap();
        assert_eq!(outcome["kind"], "resumed", "{outcome}");
        let resumed = wait_for_exit(&service, &id);
        assert!(resumed.generation > generation);
        let output = String::from_utf8_lossy(&resumed.data);
        assert!(output.contains(&format!("--resume {saved}")), "{output}");
        let record = service.list().remove(0);
        assert_eq!(record.metadata.conversation_id.as_deref(), Some(saved));
        assert!(!record.metadata.conversation_pinned);
        // A lost reply retries the same identity without launching again.
        let outcome = service
            .handle("test", resume("switch", generation))
            .unwrap();
        assert_eq!(outcome["kind"], "resumed");
        assert_eq!(
            service.snapshot(&id).unwrap().generation,
            resumed.generation
        );
        // A stale generation never replaces a newer run.
        let outcome = service.handle("test", resume("stale", generation)).unwrap();
        assert_eq!(outcome["kind"], "failed", "{outcome}");
        assert_eq!(
            service.snapshot(&id).unwrap().generation,
            resumed.generation
        );
        service.handle("test", Request::Forget { id }).unwrap();
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn resume_conversation_rejects_rerun_and_non_interactive_slots() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        private_dir(&dir).unwrap();
        let executable = dir.join("claude");
        std::fs::write(&executable, "#!/bin/sh\nprintf 'ran\\n'\n").unwrap();
        std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o700)).unwrap();
        let command = crate::context::quote_argument(executable.to_str().unwrap());
        let (metadata, mut spec) = restart_fixture(&dir, &command);
        spec.rerun_on_resume = true;
        let service = Service::load(&dir).unwrap();
        let id = service.start("first".into(), metadata, spec).unwrap();
        let generation = wait_for_exit(&service, &id).generation;
        let outcome = service
            .handle(
                "test",
                Request::ResumeConversation {
                    id: id.clone(),
                    request_id: "switch".into(),
                    generation,
                    conversation_id: "abcdef12-3456-7890-abcd-ef1234567890".into(),
                    purpose: None,
                },
            )
            .unwrap();
        assert_eq!(outcome["kind"], "failed", "{outcome}");
        assert_eq!(service.snapshot(&id).unwrap().generation, generation);
        service.handle("test", Request::Forget { id }).unwrap();
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn fresh_launch_rejects_resume_commands_and_invalid_preparation_before_stopping() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        private_dir(&dir).unwrap();
        let service = Service::load(&dir).unwrap();
        let (metadata, spec) = restart_fixture(&dir, "cat");
        let id = service.start("old".into(), metadata.clone(), spec).unwrap();
        for command in [
            "claude --resume 12345678",
            "claude --continue",
            "claude -r",
            "claude -r12345678",
            "claude -c",
            "codex resume --last",
            "codex exec review",
            "bash -lc 'claude --resume 11111111'",
            "zsh -ic 'codex resume --last'",
            "/missing/provider/claude",
        ] {
            let (_, spec) = restart_fixture(&dir, command);
            assert!(
                service
                    .new_conversation(uuid::Uuid::new_v4().to_string(), metadata.clone(), spec)
                    .is_err()
            );
            assert!(
                service.pty.is_running(&id),
                "{command} stopped existing work"
            );
        }
        service.pty.stop(&id);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn planner_scan_options_survive_restart_without_exposing_launch_environment() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        private_dir(&dir).unwrap();
        let service = Service::load(&dir).unwrap();
        let (mut metadata, mut spec) = restart_fixture(&dir, "printf quiet");
        metadata.component_id = crate::model::PLAN_SCOPE.into();
        spec.env
            .insert("PATCHBAY_SCAN_ROUND".into(), "round-1".into());
        spec.env.insert("SECRET".into(), "private".into());
        spec.env.insert(
            "PATCHBAY_SCAN_BRIEF".into(),
            serde_json::json!({
                "goal": "Retained goal", "fixFloor": null, "effortNote": "Effort", "commit": false
            })
            .to_string(),
        );
        let id = service.start("launch".into(), metadata, spec).unwrap();
        wait_for_exit(&service, &id);
        service.persist().unwrap();
        let recovered = Service::load(&dir).unwrap();
        let listed: Vec<Record> =
            serde_json::from_value(recovered.handle("1", Request::List).unwrap()).unwrap();
        assert!(listed[0].spec.env.is_empty());
        let value = recovered
            .handle("1", Request::PlannerScanOptions { id: id.clone() })
            .unwrap();
        assert!(!value.to_string().contains("private"));
        let options: PlannerScanOptions = serde_json::from_value(value).unwrap();
        assert_eq!(options.scan_round.as_deref(), Some("round-1"));
        assert_eq!(options.brief.unwrap().goal, "Retained goal");
        for component in ["web", "missing"] {
            let lookup = if component == "missing" {
                "missing".into()
            } else {
                recovered
                    .records
                    .lock()
                    .unwrap()
                    .get_mut(&id)
                    .unwrap()
                    .metadata
                    .component_id = component.into();
                id.clone()
            };
            let options: PlannerScanOptions = serde_json::from_value(
                recovered
                    .handle("1", Request::PlannerScanOptions { id: lookup })
                    .unwrap(),
            )
            .unwrap();
            assert!(options.scan_round.is_none() && options.brief.is_none());
        }
        service.pty.reset();
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn build_accepts_one_revision_once_and_recovers_the_same_request_after_restart() {
        use crate::{build::Approval, planning, plans};
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        private_dir(&dir).unwrap();
        let dir = dir.canonicalize().unwrap();
        assert!(
            std::process::Command::new("git")
                .current_dir(&dir)
                .args(["init", "-q"])
                .status()
                .unwrap()
                .success()
        );
        let service = Service::load(&dir).unwrap();
        let scope = planning::artifact_task(None);
        plans::write(&dir, scope, "Private plan").unwrap();
        let approve = |generation| {
            Approval {
                plan: plans::read(&dir, scope).unwrap(),
                planner: "planner".into(),
                generation,
                approved_ms: 1,
                manual: true,
            }
            .prepare(&dir, None)
            .unwrap()
        };
        let (mut meta, spec) = restart_fixture(&dir, "echo once >> turns");
        meta.component_id = crate::model::TASK_ROOT_SCOPE.into();
        meta.conversation_id = None;
        let build = |request: &str, terminal: &str, transition| {
            let mut metadata = meta.clone();
            metadata.terminal_id = terminal.into();
            Request::Build {
                request_id: request.into(),
                metadata: Box::new(metadata),
                spec: spec.clone(),
                transition: Box::new(transition),
            }
        };
        let reserve = |request: &str, transition| Request::BuildControl {
            project_id: meta.project_id.clone(),
            task: meta.task.clone(),
            control: Box::new(crate::build::Control::Reserve {
                story: None,
                request_id: request.into(),
                destination: crate::model::task_session_id(
                    &meta.project_id,
                    &meta.component_id,
                    "agent",
                    meta.task.as_deref(),
                ),
                transition,
            }),
        };
        let release = |request: &str| Request::BuildControl {
            project_id: meta.project_id.clone(),
            task: meta.task.clone(),
            control: Box::new(crate::build::Control::Release {
                request_id: request.into(),
            }),
        };
        let control = |action| Request::BuildControl {
            project_id: meta.project_id.clone(),
            task: meta.task.clone(),
            control: Box::new(action),
        };
        let inspect = |request: &str| {
            control(crate::build::Control::Inspect {
                request_id: Some(request.into()),
            })
        };
        let cancel = |request: &str| {
            control(crate::build::Control::Cancel {
                request_id: request.into(),
            })
        };
        service.handle("client", cancel("early")).unwrap();
        assert!(
            service
                .handle("client", reserve("early", approve(None)))
                .is_err()
        );
        service
            .handle("client", reserve("cancel", approve(None)))
            .unwrap();
        assert!(
            service
                .handle("other", reserve("overlap", approve(None)))
                .is_err()
        );
        assert_eq!(
            service.handle("client", cancel("cancel")).unwrap()["state"],
            "failedBeforeDelivery"
        );
        assert!(
            service
                .handle("client", build("cancel", "agent", approve(None)))
                .is_err()
        );
        assert!(!dir.join("turns").exists());
        let prepared = service
            .handle("client", reserve("other-window", approve(None)))
            .unwrap();
        service
            .handle(
                "other",
                Request::Stop {
                    id: prepared["destination"].as_str().unwrap().into(),
                },
            )
            .unwrap();
        assert!(
            service
                .handle("client", build("other-window", "agent", approve(None)))
                .is_err()
        );
        service.handle("client", release("other-window")).unwrap();
        assert!(!dir.join("turns").exists());
        service
            .handle("client", reserve("old", approve(None)))
            .unwrap();
        let stale = approve(None);
        plans::write(&dir, scope, "Edited private plan").unwrap();
        assert!(
            service
                .handle("client", build("old", "agent", stale))
                .unwrap_err()
                .to_string()
                .contains("changed")
        );
        service.handle("client", release("old")).unwrap();
        service
            .handle("client", reserve("stale", approve(Some(7))))
            .unwrap();
        assert!(
            service
                .handle("client", build("stale", "agent", approve(Some(7))))
                .unwrap_err()
                .to_string()
                .contains("generation")
        );
        service.handle("client", release("stale")).unwrap();
        service
            .handle("client", reserve("request", approve(None)))
            .unwrap();
        let result = service
            .handle("client", build("request", "agent", approve(None)))
            .unwrap();
        let snapshot = wait_for_exit(&service, result.as_str().unwrap());
        assert_eq!(snapshot.notice.as_deref(), Some("Started fresh"));
        assert!(
            service
                .handle("other", build("duplicate", "other", approve(None)))
                .is_err()
        );
        service.persist().unwrap();
        drop(service);
        let restored = Service::load(&dir).unwrap();
        assert_eq!(
            restored
                .handle("client", build("request", "agent", approve(None)))
                .unwrap(),
            result
        );
        assert_eq!(
            std::fs::read_to_string(dir.join("turns")).unwrap().trim(),
            "once"
        );
        let receipt = std::fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .find(|e| {
                e.file_name().to_string_lossy().starts_with("build-")
                    && e.file_name().to_string_lossy().matches('.').count() == 1
            })
            .unwrap();
        let log = std::fs::read_to_string(receipt.path()).unwrap();
        assert!(!log.contains("private plan") && !log.contains("echo once"));
        let status = restored.handle("client", inspect("request")).unwrap();
        assert_eq!(status["state"], "confirmed");
        assert_eq!(status["launchConfirmed"], true);
        assert_eq!(status["current"], true);
        assert!(status["providerTurnConfirmed"].is_null());
        assert_eq!(
            restored.handle("client", inspect("cancel")).unwrap()["state"],
            "failedBeforeDelivery"
        );
        assert!(log.contains("confirmed"));
        drop(restored);

        // Replay each side of the two independent durable writes. A saved snapshot
        // proves a launch even if the final receipt was lost. Neither file alone
        // permits sending a second kickoff for an unresolved request.
        let mut pending: serde_json::Value = serde_json::from_str(&log).unwrap();
        pending["state"] = "pending".into();
        atomic_write(&receipt.path(), &serde_json::to_vec(&pending).unwrap()).unwrap();
        let restored = Service::load(&dir).unwrap();
        let status = restored.handle("client", inspect("request")).unwrap();
        assert_eq!(status["state"], "pending");
        assert_eq!(status["launchConfirmed"], true);
        assert_eq!(status["current"], true);
        drop(restored);
        atomic_write(&dir.join("sessions.json"), b"{}").unwrap();
        for state in ["pending", "confirmed"] {
            pending["state"] = state.into();
            atomic_write(&receipt.path(), &serde_json::to_vec(&pending).unwrap()).unwrap();
            let restored = Service::load(&dir).unwrap();
            let status = restored.handle("client", inspect("request")).unwrap();
            assert_eq!(status["current"], false);
            assert_eq!(status["launchConfirmed"], state == "confirmed");
            assert!(
                restored
                    .handle("other", reserve("replacement", approve(None)))
                    .is_err()
            );
            assert!(
                restored
                    .handle("client", build("request", "agent", approve(None)))
                    .is_err()
            );
        }
        assert_eq!(
            std::fs::read_to_string(dir.join("turns")).unwrap().trim(),
            "once"
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn a_builder_that_never_started_reports_its_error_and_allows_another_build() {
        use crate::build::{Approval, Control};
        use crate::{planning, plans};
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        private_dir(&dir).unwrap();
        let dir = dir.canonicalize().unwrap();
        assert!(
            std::process::Command::new("git")
                .current_dir(&dir)
                .args(["init", "-q"])
                .status()
                .unwrap()
                .success()
        );
        let service = Service::load(&dir).unwrap();
        plans::write(&dir, planning::artifact_task(None), "Plan").unwrap();
        let (mut metadata, mut spec) = restart_fixture(&dir, "true");
        metadata.component_id = crate::model::TASK_ROOT_SCOPE.into();
        metadata.conversation_id = None;
        let destination =
            crate::model::task_session_id("p", crate::model::TASK_ROOT_SCOPE, "agent", None);
        let transition = || {
            Approval {
                plan: plans::read(&dir, planning::artifact_task(None)).unwrap(),
                planner: "planner".into(),
                generation: None,
                approved_ms: 1,
                manual: true,
            }
            .prepare(&dir, None)
            .unwrap()
        };
        let control = |control| Request::BuildControl {
            project_id: "p".into(),
            task: None,
            control: Box::new(control),
        };
        let mut build = |request: &str, env: Option<&str>| {
            service.handle(
                "client",
                control(Control::Reserve {
                    request_id: request.into(),
                    destination: destination.clone(),
                    story: None,
                    transition: transition(),
                }),
            )?;
            spec.env.clear();
            // The operating system refuses to start a process with a NUL in its environment.
            spec.env
                .extend(env.map(|value| ("BROKEN".to_string(), value.to_string())));
            service.handle(
                "client",
                Request::Build {
                    request_id: request.into(),
                    metadata: Box::new(metadata.clone()),
                    spec: spec.clone(),
                    transition: Box::new(transition()),
                },
            )
        };
        let error = build("broken", Some("a\0b")).unwrap_err().to_string();
        assert!(!error.contains("uncertain"), "{error}");
        let status = service
            .handle("client", control(Control::Inspect { request_id: None }))
            .unwrap();
        assert_eq!(status["state"], "failedBeforeDelivery");
        build("fixed", None).unwrap();
        wait_for_exit(&service, &destination);
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// A fake reviewer that reports the end of its turn and stays at its prompt.
    #[cfg(unix)]
    const REVIEWS: &str =
        "[ -n \"$PATCHBAY_STATUS_FILE\" ] && echo review > \"$PATCHBAY_STATUS_FILE\"; cat";
    #[cfg(unix)]
    const REVIEWED: &str = "abcdef12-3456-7890-abcd-ef1234567890";

    /// A reviewed worktree with a fake Claude: a reviewer's metadata and launch, and a fix's.
    #[cfg(unix)]
    struct ReviewFixture {
        dir: PathBuf,
        service: Arc<Service>,
        reviewer: (Metadata, SessionSpec),
        fix: (Metadata, SessionSpec),
    }
    #[cfg(unix)]
    impl ReviewFixture {
        fn new(script: &str) -> Self {
            use std::os::unix::fs::PermissionsExt;
            let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
            private_dir(&dir).unwrap();
            let dir = dir.canonicalize().unwrap();
            for args in [&["init", "-q"][..], &["checkout", "-q", "-b", "feature"]] {
                assert!(
                    std::process::Command::new("git")
                        .current_dir(&dir)
                        .args(args)
                        .status()
                        .unwrap()
                        .success()
                );
            }
            let executable = dir.join("claude");
            std::fs::write(&executable, format!("#!/bin/sh\n{script}\n")).unwrap();
            std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o700)).unwrap();
            let config = dir.join("config");
            let history = config.join("projects/fixture");
            std::fs::create_dir_all(&history).unwrap();
            std::fs::write(history.join(format!("{REVIEWED}.jsonl")), "{}").unwrap();
            let command = crate::context::quote_argument(executable.to_str().unwrap());
            let (mut review, mut review_spec) = restart_fixture(&dir, &command);
            review.component_id = crate::model::REVIEW_SCOPE.into();
            review.branch = Some("feature".into());
            review.conversation_id = Some(REVIEWED.into());
            review_spec
                .env
                .insert("CLAUDE_CONFIG_DIR".into(), config.display().to_string());
            let (mut fix, mut fix_spec) = (review.clone(), review_spec.clone());
            fix.component_id = crate::model::TASK_ROOT_SCOPE.into();
            fix.conversation_id = None;
            fix_spec.command = format!("{command} --fix-option 'Fix these findings'");
            fix_spec.resume_command = Some(format!("{command} --fix-option"));
            Self {
                service: Service::load(&dir).unwrap(),
                dir,
                reviewer: (review, review_spec),
                fix: (fix, fix_spec),
            }
        }
        fn review(&self, request: &str) -> String {
            let (metadata, spec) = self.reviewer.clone();
            self.service.start(request.into(), metadata, spec).unwrap()
        }
        fn record(&self, id: &str) -> Record {
            let records = self.service.list();
            records.into_iter().find(|r| r.id == id).unwrap()
        }
        fn settle(&self, id: &str) {
            let deadline = Instant::now() + Duration::from_secs(20);
            while !self.service.snapshot(id).is_some_and(|s| {
                !s.status.active
                    && (s.status.agent)
                        .is_some_and(|a| a.state == crate::status::AgentState::Review)
            }) {
                assert!(Instant::now() < deadline, "session never settled");
                std::thread::sleep(Duration::from_millis(50));
            }
        }
        fn fix(&self, request: &str, terminal: &str, reviewer: &str) -> Result<String> {
            let generation = self.service.snapshot(reviewer).map(|s| s.generation);
            self.fix_run(request, terminal, reviewer, generation)
        }
        fn fix_run(
            &self,
            request: &str,
            terminal: &str,
            reviewer: &str,
            generation: Option<u64>,
        ) -> Result<String> {
            let (mut metadata, spec) = self.fix.clone();
            metadata.terminal_id = terminal.into();
            let id = self.service.handle(
                "client",
                Request::Fix {
                    request_id: request.into(),
                    metadata: Box::new(metadata),
                    spec,
                    handoff: crate::fix::Handoff {
                        reviewer: reviewer.into(),
                        generation,
                        continue_review: true,
                    },
                },
            )?;
            Ok(id.as_str().unwrap().into())
        }
    }
    #[cfg(unix)]
    impl Drop for ReviewFixture {
        fn drop(&mut self) {
            self.service.pty.reset();
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    #[test]
    fn planner_restart_accepts_every_provider_in_the_same_folder() {
        let cwd = Path::new("worktree");
        let (mut metadata, spec) = restart_fixture(cwd, "agent");
        metadata.component_id = crate::model::PLAN_SCOPE.into();
        for adapter in [
            Adapter::Claude,
            Adapter::Codex,
            Adapter::Antigravity,
            Adapter::Muse,
            Adapter::OpenCode,
        ] {
            metadata.adapter = Some(adapter);
            assert_eq!(
                planner_restart_mismatch(&metadata, &spec, Some(adapter), cwd),
                None
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn planner_restart_matches_its_folder_through_a_symlink() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        private_dir(&dir).unwrap();
        let (real, link) = (dir.join("real"), dir.join("link"));
        std::fs::create_dir(&real).unwrap();
        std::os::unix::fs::symlink(&real, &link).unwrap();
        let (metadata, spec) = restart_fixture(&link, "agent");
        let mismatch =
            |cwd: &Path| planner_restart_mismatch(&metadata, &spec, metadata.adapter, cwd);
        assert_eq!(mismatch(&real), None);
        assert_eq!(mismatch(&dir), Some("Working folder changed"));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn planner_options_are_retained_without_reaching_the_process() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        private_dir(&dir).unwrap();
        let service = Service::load(&dir).unwrap();
        let (mut metadata, mut spec) = restart_fixture(
            &dir,
            "echo \"[$PATCHBAY_PLAN_REQUEST$PATCHBAY_SCAN_BRIEF]\"",
        );
        metadata.component_id = crate::model::PLAN_SCOPE.into();
        let brief = serde_json::json!({
            "goal": "Auto goal", "fixFloor": null, "effortNote": "", "commit": false
        });
        PlannerScanOptions {
            scan_round: None,
            brief: Some(serde_json::from_value(brief).unwrap()),
            plan_request: Some("Plan\nthe \"importer\"\0".into()),
        }
        .store(&mut spec.env)
        .unwrap();
        let id = service.start("launch".into(), metadata, spec).unwrap();
        let output = wait_for_exit(&service, &id).data;
        assert!(String::from_utf8_lossy(&output).contains("[]"));
        let value = service
            .handle("1", Request::PlannerScanOptions { id })
            .unwrap();
        let options: PlannerScanOptions = serde_json::from_value(value).unwrap();
        assert_eq!(options.brief.unwrap().goal, "Auto goal");
        assert_eq!(
            options.plan_request.as_deref(),
            Some("Plan\nthe \"importer\"\0")
        );
        // An older service doesn't report the request.
        let older: PlannerScanOptions =
            serde_json::from_str(r#"{"scanRound":null,"brief":null}"#).unwrap();
        assert!(older.plan_request.is_none());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn planner_restart_keeps_history_across_new_briefings_and_drops_kickoff() {
        for (adapter, help) in [
            (Adapter::Claude, "echo --system-prompt-snapshot"),
            (Adapter::Claude, "exit 1"),
            (Adapter::Codex, "exit 1"),
            (Adapter::Muse, "exit 1"),
        ] {
            let f = ReviewFixture::new(&format!(
                "if [ \"$1\" = --help ]; then {help}; fi\necho \"$*\""
            ));
            let (mut metadata, mut spec) = f.reviewer.clone();
            metadata.component_id = crate::model::PLAN_SCOPE.into();
            metadata.branch = None;
            metadata.task = Some("feature".into());
            metadata.adapter = Some(adapter);
            if adapter == Adapter::Codex {
                std::fs::copy(f.dir.join("claude"), f.dir.join("codex")).unwrap();
                metadata.command =
                    crate::context::quote_argument(f.dir.join("codex").to_str().unwrap());
                spec.command.clone_from(&metadata.command);
                spec.env
                    .insert("CODEX_HOME".into(), f.dir.display().to_string());
                std::fs::create_dir_all(f.dir.join("sessions")).unwrap();
                std::fs::write(f.dir.join(format!("sessions/{REVIEWED}.jsonl")), "{}").unwrap();
            }
            if adapter == Adapter::Muse {
                std::fs::copy(f.dir.join("claude"), f.dir.join("muse")).unwrap();
                metadata.command =
                    crate::context::quote_argument(f.dir.join("muse").to_str().unwrap());
                spec.command.clone_from(&metadata.command);
                let history = f.dir.join("muse-data/muse/sessions/project").join(REVIEWED);
                spec.env.insert(
                    "XDG_DATA_HOME".into(),
                    f.dir.join("muse-data").display().to_string(),
                );
                std::fs::create_dir_all(&history).unwrap();
                std::fs::write(history.join("session.jsonl"), "{}").unwrap();
            }
            let mut initial = spec.clone();
            initial.command.push_str(" kickoff");
            initial.resume_command = Some(spec.command.clone());
            let id = f
                .service
                .start("first".into(), metadata.clone(), initial)
                .unwrap();
            wait_for_exit(&f.service, &id);
            metadata.conversation_id = None;
            let briefing = f.dir.join("briefing");
            std::fs::write(&briefing, "updated plan").unwrap();
            spec.env.insert(
                crate::context::CONTEXT_ENV.into(),
                briefing.display().to_string(),
            );
            spec.env.insert(
                crate::plans::PLAN_FILE_ENV.into(),
                f.dir.join("feature.md").display().to_string(),
            );
            spec.env
                .insert("PATCHBAY_PLANNING_SCOPE".into(), "feature".into());
            // A restarted Auto or story planner passes its kickoff again.
            spec.resume_command = Some(spec.command.clone());
            spec.command.push_str(" kickoff");
            let expected = restart_context(&metadata, &spec).unwrap();
            assert_eq!(
                f.service
                    .restart("again".into(), metadata.clone(), spec.clone())
                    .unwrap(),
                id
            );
            let rebriefed = help.starts_with("echo");
            for request in [None, Some("later")] {
                if let Some(request) = request {
                    f.service.resume(&id, request.into()).unwrap();
                }
                let run = wait_for_exit(&f.service, &id);
                let args = String::from_utf8_lossy(&run.data);
                assert!(args.contains(&format!("resume {REVIEWED}")), "{args}");
                assert!(!args.contains("kickoff"));
                assert_eq!(args.contains("--system-prompt-snapshot off"), rebriefed);
                let record = f.record(&id);
                assert_eq!(record.metadata.task.as_deref(), Some("feature"));
                assert_eq!(record.restart_context, expected);
                for (key, value) in &spec.env {
                    assert_eq!(&record.spec.env[key], value);
                }
                assert_eq!(record.conversation_briefing.unwrap().outdated, !rebriefed);
                if !rebriefed && request.is_none() {
                    assert!(run.notice.unwrap().contains("$PATCHBAY_CONTEXT_FILE"));
                } else {
                    assert!(run.notice.is_none());
                }
            }
            // The conversation still has its first briefing, so an unchanged restart says so too.
            f.service
                .restart("unchanged".into(), metadata.clone(), spec.clone())
                .unwrap();
            let run = wait_for_exit(&f.service, &id);
            assert_eq!(run.notice.is_some(), !rebriefed);
            // Back at the first briefing, nothing is out of date.
            std::fs::write(&briefing, "").unwrap();
            f.service
                .restart("reverted".into(), metadata.clone(), spec.clone())
                .unwrap();
            assert!(wait_for_exit(&f.service, &id).notice.is_none());
            // A new conversation starts with the current briefing.
            std::fs::write(&briefing, "updated plan").unwrap();
            f.service
                .new_conversation("fresh".into(), metadata, spec)
                .unwrap();
            wait_for_exit(&f.service, &id);
            assert!(f.record(&id).conversation_briefing.is_none());
        }
    }

    #[cfg(unix)]
    #[test]
    fn an_opencode_planner_resumes_reports_a_lost_conversation_and_refuses_without_an_answer() {
        let fixture = crate::opencode::tests::Fixture::new();
        let program = |answer: &str| {
            fixture.program(&format!(
                "[ \"$1\" = db ] && {{ {answer}; exit; }}\n\
                 echo \"args:$*\"; echo 'opencode -s {OPENCODE_SESSION}'"
            ))
        };
        let found = format!("echo '[{{\"id\":\"{OPENCODE_SESSION}\"}}]'");
        let executable = program(&found);
        let server = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/v1", server.local_addr().unwrap());
        let service = Service::load(&fixture.0).unwrap();
        let command = crate::opencode::tests::model(&url, &executable).command();
        let briefing = fixture.0.join("briefing");
        let launch = |text: &str| {
            std::fs::write(&briefing, text).unwrap();
            let (mut metadata, mut spec) = opencode_fixture(&fixture.0, &command);
            metadata.component_id = crate::model::PLAN_SCOPE.into();
            spec.env.insert(
                crate::context::CONTEXT_ENV.into(),
                briefing.display().to_string(),
            );
            (metadata, spec)
        };
        let (metadata, spec) = launch("first plan");
        let id = service.start("first".into(), metadata, spec).unwrap();
        wait_for_exit(&service, &id);
        let (metadata, spec) = launch("second plan");
        service.restart("resumed".into(), metadata, spec).unwrap();
        let run = wait_for_exit(&service, &id);
        let output = String::from_utf8_lossy(&run.data).into_owned();
        assert!(
            output.contains(&format!("--session {OPENCODE_SESSION}")),
            "{output}"
        );
        assert!(
            run.notice
                .unwrap()
                .starts_with("Resumed with its earlier briefing")
        );
        program("echo 'database is locked' >&2; exit 1");
        let (metadata, spec) = launch("second plan");
        let error = service
            .restart("locked".into(), metadata, spec)
            .unwrap_err();
        assert!(error.to_string().contains("database is locked"), "{error}");
        assert_eq!(service.snapshot(&id).unwrap().generation, run.generation);
        program("echo '[]'");
        let (metadata, spec) = launch("second plan");
        service.restart("gone".into(), metadata, spec).unwrap();
        let run = wait_for_exit(&service, &id);
        assert!(!String::from_utf8_lossy(&run.data).contains("--session"));
        assert!(
            run.notice
                .unwrap()
                .starts_with("Started a new conversation")
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_planner_conversation_begun_in_the_terminal_has_its_latest_launchs_briefing() {
        const CLEARED: &str = "87654321-aaaa-1234-bbbb-123456789abc";
        let f = ReviewFixture::new("echo \"$*\"");
        std::fs::copy(f.dir.join("claude"), f.dir.join("codex")).unwrap();
        let (mut metadata, mut spec) = f.reviewer.clone();
        metadata.component_id = crate::model::PLAN_SCOPE.into();
        metadata.branch = None;
        metadata.adapter = Some(Adapter::Codex);
        metadata.command = crate::context::quote_argument(f.dir.join("codex").to_str().unwrap());
        spec.command.clone_from(&metadata.command);
        spec.env
            .insert("CODEX_HOME".into(), f.dir.display().to_string());
        std::fs::create_dir_all(f.dir.join("sessions")).unwrap();
        for id in [REVIEWED, CLEARED] {
            std::fs::write(f.dir.join(format!("sessions/{id}.jsonl")), "{}").unwrap();
        }
        // A planner's briefing keeps one path, in the recoverable folder.
        let briefing = std::env::temp_dir().join(format!(
            "patchbay/p-{}-@plan-agent.md",
            &uuid::Uuid::new_v4().simple().to_string()[..8]
        ));
        std::fs::create_dir_all(briefing.parent().unwrap()).unwrap();
        spec.env.insert(
            crate::context::CONTEXT_ENV.into(),
            briefing.display().to_string(),
        );
        std::fs::write(&briefing, "first").unwrap();
        let id = f
            .service
            .start("first".into(), metadata.clone(), spec.clone())
            .unwrap();
        wait_for_exit(&f.service, &id);
        metadata.conversation_id = None;
        let restart = |request: &str, text: &str| {
            std::fs::write(&briefing, text).unwrap();
            f.service
                .restart(request.into(), metadata.clone(), spec.clone())
                .unwrap();
            wait_for_exit(&f.service, &id).notice.is_some()
        };
        assert!(restart("changed", "second"));
        // The recovery copy follows the restart, so a cleaned folder can't bring back the first.
        assert_eq!(f.record(&id).briefing_backup.as_deref(), Some("second"));
        std::fs::remove_file(&briefing).unwrap();
        f.service.resume(&id, "resumed".into()).unwrap();
        wait_for_exit(&f.service, &id);
        assert_eq!(std::fs::read_to_string(&briefing).unwrap(), "second");
        assert!(f.record(&id).conversation_briefing.unwrap().outdated);
        let switch = |conversation: &str| {
            let mut records = f.service.records.lock().unwrap();
            let record = records.get_mut(&id).unwrap();
            record.metadata.conversation_id = Some(conversation.into());
        };
        // `/new` began a conversation under the second briefing.
        switch(CLEARED);
        assert!(!restart("unchanged", "second"));
        assert!(restart("back", "first"));
        // Without a copy of the briefing it began with, assume it is out of date.
        switch(REVIEWED);
        f.service
            .records
            .lock()
            .unwrap()
            .get_mut(&id)
            .unwrap()
            .briefing_backup = None;
        assert!(restart("unknown", "first"));
        std::fs::remove_file(&briefing).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn planner_reports_why_restart_started_fresh() {
        for reason in [
            "Provider changed",
            "Working folder changed",
            "ID is unavailable",
            "is missing",
            "Custom commands",
        ] {
            let f = ReviewFixture::new("echo fresh");
            let (mut metadata, mut spec) = f.reviewer.clone();
            metadata.component_id = crate::model::PLAN_SCOPE.into();
            metadata.branch = None;
            if reason == "ID is unavailable" {
                metadata.conversation_id = None;
            }
            let id = f
                .service
                .start("first".into(), metadata.clone(), spec.clone())
                .unwrap();
            wait_for_exit(&f.service, &id);
            metadata.conversation_id = None;
            match reason {
                "Provider changed" => metadata.adapter = Some(Adapter::Codex),
                "Working folder changed" => spec.cwd = f.dir.join("config"),
                "is missing" => {
                    spec.env
                        .insert("CLAUDE_CONFIG_DIR".into(), f.dir.display().to_string());
                }
                "Custom commands" => spec.command = "echo fresh".into(),
                _ => {}
            }
            spec.notice = Some("existing".into());
            f.service.restart("again".into(), metadata, spec).unwrap();
            let notice = wait_for_exit(&f.service, &id).notice.unwrap();
            assert!(notice.starts_with("Started a new conversation · "));
            assert!(notice.contains(reason), "{notice}");
            assert!(notice.ends_with(" · existing"));
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_fix_continues_the_reviewer_once_and_the_next_review_starts_over() {
        let f = ReviewFixture::new(
            "[ \"$1\" = --help ] && echo '--system-prompt-snapshot <on|off>'\nprintf 'args:%s\\n' \"$*\"",
        );
        let reviewer = f.review("review");
        wait_for_exit(&f.service, &reviewer);
        let fix = f.fix("fix", "fixer", &reviewer).unwrap();
        let run = wait_for_exit(&f.service, &fix);
        let output = String::from_utf8_lossy(&run.data);
        assert!(
            output.contains(&format!(
                "args:--resume {REVIEWED} --fix-option --system-prompt-snapshot off Fix these findings"
            )),
            "{output}"
        );
        assert_eq!(output.matches("Fix these findings").count(), 1);
        assert_eq!(run.notice.as_deref(), Some("Continued reviewer"));
        assert_eq!(f.record(&reviewer).handed_to.as_deref(), Some(fix.as_str()));
        // A lost reply finds the same launch, though its reviewer is now handed over.
        assert_eq!(f.fix("fix", "fixer", &reviewer).unwrap(), fix);
        assert_eq!(f.service.snapshot(&fix).unwrap().generation, run.generation);
        // The former reviewer can't review its own fix.
        let error = f.service.resume(&reviewer, "again".into()).unwrap_err();
        assert!(error.to_string().contains("Start a new review"), "{error}");
        assert!(check_resume(&f.record(&reviewer), std::slice::from_ref(&f.dir)).is_err());
        // Resuming the fix keeps the conversation without a second kickoff.
        f.service.resume(&fix, "resume-fix".into()).unwrap();
        let run = wait_for_exit(&f.service, &fix);
        let output = String::from_utf8_lossy(&run.data);
        assert!(output.contains(&format!("--resume {REVIEWED}")), "{output}");
        assert!(!output.contains("Fix these findings"), "{output}");
        assert!(output.contains("--system-prompt-snapshot off"), "{output}");
        // Restart rebuilds the launch, and must not bring the review briefing back either.
        let (mut metadata, spec) = f.fix.clone();
        metadata.terminal_id = "fixer".into();
        f.service.restart("restart".into(), metadata, spec).unwrap();
        let run = wait_for_exit(&f.service, &fix);
        let output = String::from_utf8_lossy(&run.data);
        assert!(output.contains(&format!("--resume {REVIEWED}")), "{output}");
        assert!(output.contains("--system-prompt-snapshot off"), "{output}");
        // A new review is its own conversation and may be handed over again.
        let (mut metadata, spec) = f.reviewer.clone();
        metadata.conversation_id = None;
        f.service.start("second".into(), metadata, spec).unwrap();
        let run = wait_for_exit(&f.service, &reviewer);
        assert!(!String::from_utf8_lossy(&run.data).contains("--resume"));
        assert!(f.record(&reviewer).handed_to.is_none());
    }

    #[cfg(unix)]
    #[test]
    fn a_fix_stops_only_the_settled_reviewer_run_it_was_given() {
        let f = ReviewFixture::new(REVIEWS);
        let reviewer = f.review("review");
        let generation = f.service.snapshot(&reviewer).unwrap().generation;
        let running = || f.service.pty.is_running(&reviewer);
        let refuse = |generation: u64| {
            let error = f
                .fix_run("refused", "fixer", &reviewer, Some(generation))
                .unwrap_err();
            assert!(running(), "{error}");
            assert!(f.record(&reviewer).handed_to.is_none());
            error.to_string()
        };
        assert!(refuse(generation + 1).contains("ran again"));
        let branch = |name: &str| {
            let head = format!("ref: refs/heads/{name}\n");
            std::fs::write(f.dir.join(".git/HEAD"), head).unwrap();
        };
        branch("other");
        assert!(refuse(generation).contains("no longer checked out"));
        branch("feature");
        f.settle(&reviewer);
        let fix = f.fix("fix", "fixer", &reviewer).unwrap();
        assert!(!running());
        assert!(f.service.pty.is_running(&fix));
    }

    #[cfg(unix)]
    #[test]
    fn two_windows_cannot_start_two_fixes_for_one_review() {
        let f = ReviewFixture::new(REVIEWS);
        let reviewer = f.review("review");
        f.settle(&reviewer);
        let results = std::thread::scope(|scope| {
            ["one", "two"]
                .map(|name| scope.spawn(|| f.fix(name, name, &reviewer)))
                .map(|window| window.join().unwrap())
        });
        assert_eq!(results.iter().filter(|r| r.is_ok()).count(), 1);
        // The other window asking again meets a reviewer already handed over, and still waits.
        let error = f.fix("later", "later", &reviewer).unwrap_err();
        assert!(error.to_string().contains("still working"), "{error}");
        assert_eq!(f.service.list().len(), 2);
    }

    #[cfg(unix)]
    #[test]
    fn a_fresh_fix_is_checked_like_a_continued_one() {
        let mut f = ReviewFixture::new(REVIEWS);
        f.fix.0.adapter = Some(Adapter::Codex);
        let reviewer = f.review("review");
        f.settle(&reviewer);
        let generation = f.service.snapshot(&reviewer).unwrap().generation;
        let error = f
            .fix_run("stale", "fixer", &reviewer, Some(generation + 1))
            .unwrap_err();
        assert!(error.to_string().contains("ran again"), "{error}");
        std::fs::write(f.dir.join(".git/HEAD"), "ref: refs/heads/other\n").unwrap();
        let error = f.fix("moved", "fixer", &reviewer).unwrap_err();
        assert!(
            error.to_string().contains("no longer checked out"),
            "{error}"
        );
        assert_eq!(f.service.list().len(), 1);
    }

    #[cfg(unix)]
    #[test]
    fn a_fix_that_cannot_start_leaves_the_reviewer_resumable() {
        let mut f = ReviewFixture::new(REVIEWS);
        let reviewer = f.review("review");
        f.settle(&reviewer);
        // The operating system refuses to start a process with a NUL in its arguments. Only the
        // kickoff has one, so every check passes and the reviewer is stopped first.
        f.fix.1.command = f.fix.1.command.replace("these", "\0");
        f.fix("broken", "fixer", &reviewer).unwrap_err();
        assert!(!f.service.pty.is_running(&reviewer));
        assert!(f.record(&reviewer).handed_to.is_none());
        assert_eq!(f.service.list().len(), 1);
        f.service.resume(&reviewer, "resume".into()).unwrap();
        f.settle(&reviewer);
        // A missing provider is named, before anything stops.
        std::fs::remove_file(f.dir.join("claude")).unwrap();
        let error = f.fix("missing", "fixer", &reviewer).unwrap_err();
        assert!(error.to_string().contains("is missing"), "{error}");
        assert!(!f.service.snapshot(&reviewer).unwrap().status.stopped);
    }

    #[cfg(unix)]
    #[test]
    fn a_fix_that_cannot_continue_starts_fresh_and_leaves_the_reviewer_running() {
        let mut f = ReviewFixture::new(REVIEWS);
        std::fs::remove_dir_all(f.dir.join("config/projects")).unwrap();
        let reviewer = f.review("review");
        f.settle(&reviewer);
        let fix = f.fix("missing", "fixer", &reviewer).unwrap();
        let notice = |id: &str| f.service.snapshot(id).unwrap().notice.unwrap();
        assert_eq!(
            notice(&fix),
            "Started fresh · review conversation history is missing"
        );
        assert!(f.service.pty.is_running(&reviewer));
        assert!(f.record(&reviewer).handed_to.is_none());
        assert!(
            f.record(&fix)
                .spec
                .command
                .ends_with("'Fix these findings'")
        );
        f.fix.0.adapter = Some(Adapter::Codex);
        f.service.pty.kill(&fix);
        let fix = f.fix("codex", "other", &reviewer).unwrap();
        let notice = f.service.snapshot(&fix).unwrap().notice.unwrap();
        assert_eq!(notice, "Started fresh · Fix uses another provider");
    }

    #[cfg(unix)]
    #[test]
    fn listed_sessions_carry_request_ids_only_once_their_launch_spawned() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        private_dir(&dir).unwrap();
        let service = Service::load(&dir).unwrap();
        let listed = |service: &Arc<Service>| -> Vec<String> {
            // Through the wire format clients receive.
            let value = service.handle("1", Request::List).unwrap();
            let records: Vec<Record> = serde_json::from_value(value).unwrap();
            records
                .into_iter()
                .flat_map(|r| r.request_ids)
                .collect::<Vec<_>>()
        };
        let (metadata, spec) = restart_fixture(&dir, "printf quiet");
        let id = service
            .start("launch".into(), metadata.clone(), spec.clone())
            .unwrap();
        wait_for_exit(&service, &id);
        assert_eq!(listed(&service), ["launch"]);
        assert!(service.spawning.lock().unwrap().is_empty());
        // A launch still spawning isn't listed: it may yet fail and be rolled back.
        service
            .spawning
            .lock()
            .unwrap()
            .insert(id.clone(), Reservation::new("launch", &metadata, &spec));
        assert!(listed(&service).is_empty());
        service.spawning.lock().unwrap().clear();
        // A launch that spawned is listed last, and nothing stays marked as spawning.
        service.start("next".into(), metadata, spec).unwrap();
        assert_eq!(listed(&service), ["launch", "next"]);
        assert!(service.spawning.lock().unwrap().is_empty());
        service.pty.reset();
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn a_launch_into_a_running_slot_is_refused_with_the_shared_text() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        private_dir(&dir).unwrap();
        let service = Service::load(&dir).unwrap();
        let (mut metadata, spec) = restart_fixture(&dir, "sleep 5");
        // No conversation, so only the slot conflicts.
        metadata.conversation_id = None;
        service
            .start("first".into(), metadata.clone(), spec.clone())
            .unwrap();
        let error = service.start("second".into(), metadata, spec).unwrap_err();
        assert_eq!(error.to_string(), TERMINAL_RUNNING);
        // Pinned beside `TERMINAL_RUNNING` in `types.ts`.
        assert_eq!(
            TERMINAL_RUNNING,
            "Terminal is already running; reconnect instead"
        );
        // Pinned beside `WORKTREE_BUSY` in `types.ts`.
        assert_eq!(WORKTREE_BUSY, "This worktree is reserved");
        service.pty.reset();
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    fn wait_for_exit(service: &Service, id: &str) -> Snapshot {
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let snapshot = service.snapshot(id).unwrap();
            if !snapshot.running {
                return snapshot;
            }
            assert!(Instant::now() < deadline, "terminal did not exit");
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    #[cfg(unix)]
    const OPENCODE_SESSION: &str = "ses_d8f924059ffeCT2FBUD37Rk92z";

    #[cfg(unix)]
    fn opencode_fixture(dir: &Path, command: &str) -> (Metadata, SessionSpec) {
        let (mut metadata, spec) = restart_fixture(dir, command);
        metadata.adapter = Some(Adapter::OpenCode);
        metadata.conversation_id = None;
        (metadata, spec)
    }

    #[cfg(unix)]
    #[test]
    fn restarting_an_opencode_model_resumes_with_its_current_settings() {
        let fixture = crate::opencode::tests::Fixture::new();
        let program = fixture.program(&format!(
            "[ \"$1\" = db ] && {{ echo '[{{\"id\":\"{OPENCODE_SESSION}\"}}]'; exit; }}\n\
             echo \"args:$*\"; echo \"$OPENCODE_CONFIG_CONTENT\"; echo 'opencode -s {OPENCODE_SESSION}'"
        ));
        let servers = [(); 2].map(|()| std::net::TcpListener::bind("127.0.0.1:0").unwrap());
        let [old, new] = servers
            .each_ref()
            .map(|s| format!("http://{}/v1", s.local_addr().unwrap()));
        let service = Service::load(&fixture.0).unwrap();
        let mut model = crate::opencode::tests::model(&old, &program);
        let (metadata, spec) = opencode_fixture(&fixture.0, &model.command());
        let id = service.start("first".into(), metadata, spec).unwrap();
        let first = wait_for_exit(&service, &id);
        let output = String::from_utf8_lossy(&first.data).replace("\r\n", "");
        assert!(output.contains(&old), "{output}");
        assert!(!output.contains("--session"), "{output}");
        model.base_url.clone_from(&new);
        model.context_window = Some(40_000);
        let (metadata, spec) = opencode_fixture(&fixture.0, &model.command());
        service.restart("again".into(), metadata, spec).unwrap();
        let output = String::from_utf8_lossy(&wait_for_exit(&service, &id).data).into_owned();
        assert!(
            output.contains(&format!("args:--session {OPENCODE_SESSION} --model")),
            "{output}"
        );
        assert!(
            output.contains(&new) && output.contains("40000"),
            "{output}"
        );
        // Another local model is another agent, with its own conversation.
        model.id = "other".into();
        let (metadata, spec) = opencode_fixture(&fixture.0, &model.command());
        service.restart("other".into(), metadata, spec).unwrap();
        let output = String::from_utf8_lossy(&wait_for_exit(&service, &id).data).into_owned();
        assert!(!output.contains("--session"), "{output}");
    }

    #[cfg(unix)]
    #[test]
    fn recorded_opencode_launches_use_their_models_current_settings() {
        let fixture = crate::opencode::tests::Fixture::new();
        let _dirs = crate::config::use_test_dirs(&fixture.0, None);
        let program = fixture.program(&format!(
            "[ \"$1\" = db ] && {{ echo '[{{\"id\":\"{OPENCODE_SESSION}\"}}]'; exit; }}\n\
             echo \"args:$*\"; echo \"$OPENCODE_CONFIG_CONTENT\"; echo 'opencode -s {OPENCODE_SESSION}'"
        ));
        let save = |model: &crate::local_models::LocalModel| {
            crate::config::update(|config| {
                config.local_models = vec![model.clone()];
                Ok(())
            })
            .unwrap();
        };
        let server = || std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = |s: &std::net::TcpListener| format!("http://{}/v1", s.local_addr().unwrap());
        let mut current = server();
        let mut model = crate::opencode::tests::model(&url(&current), &program);
        save(&model);
        let service = Service::load(&fixture.0).unwrap();
        let (metadata, mut spec) = opencode_fixture(&fixture.0, &model.command());
        spec.resume_command = Some(spec.command.clone());
        let id = service.start("first".into(), metadata, spec).unwrap();
        wait_for_exit(&service, &id);
        for route in ["resume", "switch", "reset", "restart"] {
            // The old server is gone, so a launch that still names it is refused.
            current = server();
            model.base_url = url(&current);
            model.model = format!("model-for-{route}");
            save(&model);
            let generation = service.snapshot(&id).unwrap().generation;
            match route {
                "resume" => {
                    service
                        .records
                        .lock()
                        .unwrap()
                        .get_mut(&id)
                        .unwrap()
                        .metadata
                        .conversation_id = Some(OPENCODE_SESSION.into());
                    service.resume(&id, route.into())
                }
                "switch" => service.resume_conversation(
                    &id,
                    route.into(),
                    generation,
                    OPENCODE_SESSION.into(),
                    None,
                ),
                "reset" => service.reset_conversation(&id, route.into(), generation, None),
                _ => {
                    // Restart still recognises a launch whose settings a resume replaced.
                    let (metadata, mut spec) = opencode_fixture(&fixture.0, &model.command());
                    spec.resume_command = Some(spec.command.clone());
                    service.restart(route.into(), metadata, spec)
                }
            }
            .unwrap();
            let output = String::from_utf8_lossy(&wait_for_exit(&service, &id).data).into_owned();
            assert!(output.contains(&model.base_url), "{route}: {output}");
            assert_eq!(
                output.contains("args:--session"),
                route != "reset",
                "{output}"
            );
            let records = service.records.lock().unwrap();
            let record = &records[&id];
            assert_eq!(record.metadata.command, model.command());
            assert_eq!(record.launch_command, model.command());
            assert_eq!(record.spec.resume_command, Some(model.command()));
            if route != "restart" {
                assert_eq!(record.metadata.model.as_ref(), Some(&model.model));
            }
        }
        drop(current);
    }

    #[cfg(unix)]
    #[test]
    fn restarting_opencode_starts_fresh_only_when_its_conversation_is_gone() {
        let fixture = crate::opencode::tests::Fixture::new();
        let program = |answer: &str| {
            fixture.program(&format!(
                "[ \"$1\" = db ] && {{ {answer}; }}\n\
                 echo \"args:$*\"; echo 'opencode -s {OPENCODE_SESSION}'"
            ))
        };
        let executable = program("echo 'database is locked' >&2; exit 1");
        let server = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/v1", server.local_addr().unwrap());
        let service = Service::load(&fixture.0).unwrap();
        let command = crate::opencode::tests::model(&url, &executable).command();
        let launch = || opencode_fixture(&fixture.0, &command);
        let (metadata, spec) = launch();
        let id = service.start("first".into(), metadata, spec).unwrap();
        let first = wait_for_exit(&service, &id);
        let (metadata, spec) = launch();
        let error = service
            .restart("locked".into(), metadata, spec)
            .unwrap_err();
        assert!(error.to_string().contains("database is locked"), "{error}");
        let kept = service.snapshot(&id).unwrap();
        assert_eq!(kept.generation, first.generation);
        program("echo '[]'; exit");
        let (metadata, spec) = launch();
        service.restart("gone".into(), metadata, spec).unwrap();
        let output = String::from_utf8_lossy(&wait_for_exit(&service, &id).data).into_owned();
        assert!(output.contains("args:--model"), "{output}");
    }

    #[cfg(unix)]
    #[test]
    fn an_opencode_launch_that_cannot_work_keeps_the_running_session() {
        let fixture = crate::opencode::tests::Fixture::new();
        let program = fixture.program("sleep 30");
        let server = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/v1", server.local_addr().unwrap());
        let service = Service::load(&fixture.0).unwrap();
        let command = crate::opencode::tests::model(&url, &program).command();
        let (metadata, spec) = opencode_fixture(&fixture.0, &command);
        let id = service
            .start("first".into(), metadata.clone(), spec.clone())
            .unwrap();
        let generation = service.snapshot(&id).unwrap().generation;
        drop(server);
        let error = service
            .new_conversation("second".into(), metadata.clone(), spec.clone())
            .unwrap_err();
        assert!(error.to_string().contains("Can't reach"), "{error}");
        let snapshot = service.snapshot(&id).unwrap();
        assert!(snapshot.running && snapshot.generation == generation);
        // A retried request is answered without checking again.
        service.start("first".into(), metadata, spec).unwrap();
        service.pty.stop(&id);
    }

    #[test]
    fn codex_review_resume_requires_conversation_and_history_even_for_legacy_records() {
        let dir = std::env::temp_dir();
        for legacy in [false, true] {
            let (mut metadata, mut spec) = restart_fixture(&dir, "codex --model review-model");
            metadata.component_id = crate::model::REVIEW_SCOPE.into();
            metadata.adapter = Some(Adapter::Codex);
            metadata.conversation_id = None;
            spec.command = "codex exec review --base main -o findings.md".into();
            spec.resume_command = Some(spec.command.clone());
            spec.rerun_on_resume = legacy;
            let original = spec.command.clone();
            let error = prepare_resume(&metadata, &mut spec, &original).unwrap_err();
            assert!(error.to_string().contains("conversation ID"), "{error}");
            metadata.conversation_id = Some(uuid::Uuid::new_v4().to_string());
            let error = prepare_resume(&metadata, &mut spec, &original).unwrap_err();
            assert!(error.to_string().contains("history"), "{error}");
            assert_eq!(spec.command, original);
            spec.env.insert(
                crate::context::CONTEXT_ENV.into(),
                dir.join(uuid::Uuid::new_v4().to_string())
                    .display()
                    .to_string(),
            );
            let error = prepare_resume(&metadata, &mut spec, &original).unwrap_err();
            assert!(error.to_string().contains("briefing is gone"), "{error}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn codex_review_resume_uses_the_presets_effective_home() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let custom_home = dir.join("custom home");
        let history = custom_home.join("sessions/2026/11/09");
        std::fs::create_dir_all(&history).unwrap();
        let conversation = uuid::Uuid::new_v4().to_string();
        let file = history.join(format!("rollout-{conversation}.jsonl"));
        std::fs::write(&file, "{}\n").unwrap();
        let program = dir.join("codex");
        std::fs::write(&program, "#!/bin/sh\nexit 0\n").unwrap();
        std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o700)).unwrap();
        let quoted_home = crate::context::quote_argument(custom_home.to_str().unwrap());
        let quoted_program = crate::context::quote_argument(program.to_str().unwrap());
        for prefix in [
            format!("env CODEX_HOME={quoted_home} "),
            format!("CODEX_HOME={quoted_home} "),
            "env CODEX_HOME=\"$PATCHBAY_TEST_CONFIG_ROOT/custom home\" ".into(),
            String::new(),
        ] {
            for legacy in [false, true] {
                let command = format!("{prefix}{quoted_program} --model review-model");
                let (mut metadata, mut spec) = restart_fixture(&dir, &command);
                metadata.component_id = crate::model::REVIEW_SCOPE.into();
                metadata.adapter = Some(Adapter::Codex);
                metadata.conversation_id = Some(conversation.clone());
                // A command prefix must take precedence over the session environment.
                spec.env.insert(
                    "CODEX_HOME".into(),
                    if prefix.is_empty() {
                        custom_home.clone()
                    } else {
                        dir.join("other home")
                    }
                    .display()
                    .to_string(),
                );
                spec.env.insert(
                    "PATCHBAY_TEST_CONFIG_ROOT".into(),
                    dir.display().to_string(),
                );
                spec.command = format!("{command} exec review --base main -o findings.md");
                spec.resume_command = Some(spec.command.clone());
                spec.rerun_on_resume = legacy;
                let original = spec.command.clone();
                assert_eq!(
                    prepare_resume(&metadata, &mut spec, &original)
                        .unwrap()
                        .command,
                    original
                );
                assert!(
                    spec.command
                        .starts_with(&format!("{prefix}{quoted_program} resume "))
                );
                assert!(spec.command.contains(&conversation));
                assert!(spec.command.contains("--model review-model"));
                metadata.conversation_id = Some(uuid::Uuid::new_v4().to_string());
                let error = prepare_resume(&metadata, &mut spec, &original).unwrap_err();
                assert!(error.to_string().contains("history"), "{error}");
            }
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn matching_codex_review_restart_never_falls_back_to_a_fresh_review() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        private_dir(&dir).unwrap();
        let (mut metadata, mut spec) = restart_fixture(&dir, "codex");
        metadata.component_id = crate::model::REVIEW_SCOPE.into();
        metadata.adapter = Some(Adapter::Codex);
        metadata.conversation_id = None;
        spec.command = "printf 'initial review completed'".into();
        let service = Service::load(&dir).unwrap();
        let id = service
            .start("initial".into(), metadata.clone(), spec.clone())
            .unwrap();
        let first = wait_for_exit(&service, &id);
        let error = service
            .restart("followup".into(), metadata, spec)
            .unwrap_err();
        assert!(error.to_string().contains("conversation ID"), "{error}");
        assert_eq!(service.snapshot(&id).unwrap().generation, first.generation);
        service.pty.reset();
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn older_session_specs_default_to_conversation_resume() {
        let dir = std::env::temp_dir();
        let (_, spec) = restart_fixture(&dir, "codex");
        let mut value = serde_json::to_value(spec).unwrap();
        value.as_object_mut().unwrap().remove("rerun_on_resume");
        let spec: SessionSpec = serde_json::from_value(value).unwrap();
        assert!(!spec.rerun_on_resume);
    }

    #[cfg(unix)]
    #[test]
    fn agent_start_tolerates_missing_and_unreadable_fingerprint_briefings() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        private_dir(&dir).unwrap();
        let service = Service::load(&dir).unwrap();
        let (metadata, mut spec) = restart_fixture(&dir, "printf launched");
        for (index, file) in [dir.join("missing.md"), dir.clone()]
            .into_iter()
            .enumerate()
        {
            spec.env.insert(
                crate::context::CONTEXT_ENV.into(),
                file.display().to_string(),
            );
            let id = service
                .start(format!("launch-{index}"), metadata.clone(), spec.clone())
                .unwrap();
            let snapshot = wait_for_exit(&service, &id);
            assert!(String::from_utf8_lossy(&snapshot.data).contains("launched"));
            assert!(service.list()[0].restart_context.is_none());
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn restart_stores_current_fingerprint_when_resume_is_refused() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        private_dir(&dir).unwrap();
        let service = Service::load(&dir).unwrap();
        let (mut metadata, mut spec) = restart_fixture(&dir, "printf first");
        // No conversation guarantees refusal without depending on provider history or PATH.
        metadata.conversation_id = None;
        let id = service
            .start("first".into(), metadata.clone(), spec.clone())
            .unwrap();
        let first = wait_for_exit(&service, &id);
        // The prepared command can change without changing the recorded launch settings.
        spec.command = "printf fresh".into();
        let expected = restart_context(&metadata, &spec).unwrap();
        assert!(expected.is_some());
        assert_eq!(service.list()[0].restart_context, expected);
        assert!(prepare_resume(&metadata, &mut spec.clone(), &spec.command).is_err());

        assert_eq!(
            service.restart("restart".into(), metadata, spec).unwrap(),
            id
        );
        let snapshot = wait_for_exit(&service, &id);
        assert!(snapshot.generation > first.generation);
        assert!(String::from_utf8_lossy(&snapshot.data).contains("fresh"));
        let record = service.list().pop().unwrap();
        assert_eq!(record.spec.command, "printf fresh");
        assert_eq!(record.launch_command, "printf fresh");
        assert_eq!(record.restart_context, expected);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn failed_spawn_restores_the_record_and_all_retained_history() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        private_dir(&dir).unwrap();
        let service = Service::load(&dir).unwrap();
        let (metadata, mut spec) = restart_fixture(&dir, "printf output");
        let id = crate::model::task_session_id("p", "web", "agent", None);
        for launch in 0..=MAX_HISTORY {
            service
                .start(format!("launch-{launch}"), metadata.clone(), spec.clone())
                .unwrap();
            wait_for_exit(&service, &id);
        }
        let before = service.list().pop().unwrap();
        assert_eq!(before.history.len(), MAX_HISTORY);
        // A NUL in a shell argument fails process creation after the record is replaced.
        spec.command = "\0".into();
        assert!(service.start("failed".into(), metadata, spec).is_err());
        let after = service.list().pop().unwrap();
        assert_eq!(
            serde_json::to_value(after).unwrap(),
            serde_json::to_value(before).unwrap()
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn restart_retains_known_conversations_and_skips_refresh_for_retries_and_mismatches() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        private_dir(&dir).unwrap();
        let service = Service::load(&dir).unwrap();
        let (metadata, spec) = restart_fixture(&dir, "printf quiet");
        let id = service
            .start("launch".into(), metadata.clone(), spec.clone())
            .unwrap();
        wait_for_exit(&service, &id);
        service.dirty.store(false, Ordering::Release);
        service.refresh_restart_conversation(&id);
        assert_eq!(
            service.list()[0].metadata.conversation_id,
            metadata.conversation_id
        );
        assert!(!service.dirty.load(Ordering::Acquire));
        let context = service.list()[0].restart_context.clone();
        assert!(context.is_some());
        assert!(service.summaries()[0].restart_context.is_none());
        service.persist().unwrap();
        assert_eq!(
            Service::load(&dir).unwrap().list()[0].restart_context,
            context
        );

        let mut hinted = spec;
        hinted.command = "printf 'claude --resume 87654321-bbbb-4321-aaaa-123456789abc'".into();
        service
            .start("hinted".into(), metadata.clone(), hinted.clone())
            .unwrap();
        let snapshot = wait_for_exit(&service, &id);
        assert!(restart_conversation(Adapter::Claude, &snapshot).is_some());
        service.dirty.store(false, Ordering::Release);
        let mut missing = hinted;
        missing.cwd = dir.join("missing");
        missing.env.insert(
            crate::context::CONTEXT_ENV.into(),
            dir.join("gone.md").display().to_string(),
        );
        assert_eq!(
            service
                .restart("hinted".into(), metadata.clone(), missing.clone())
                .unwrap(),
            id
        );
        assert!(!service.dirty.load(Ordering::Acquire));
        missing.env.remove(crate::context::CONTEXT_ENV);
        assert!(
            service
                .restart("mismatch".into(), metadata.clone(), missing)
                .is_err()
        );
        assert!(!service.dirty.load(Ordering::Acquire));
        assert_eq!(
            service.list()[0].metadata.conversation_id,
            metadata.conversation_id
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn resume_restores_briefing_and_preserves_conversation_after_service_reload() {
        use std::os::unix::fs::PermissionsExt;
        let marker = "PATCHBAY_BRIEFING_RECOVERY_TEST_DIR";
        let Ok(dir) = std::env::var(marker) else {
            let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
            private_dir(&dir).unwrap();
            let output = std::process::Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "session::tests::resume_restores_briefing_and_preserves_conversation_after_service_reload",
                    "--nocapture",
                ])
                .env(marker, &dir)
                .env("CLAUDE_CONFIG_DIR", dir.join("claude-config"))
                .output()
                .unwrap();
            std::fs::remove_dir_all(dir).unwrap();
            assert!(
                output.status.success(),
                "{}\n{}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            );
            return;
        };
        let dir = PathBuf::from(dir);
        let conversation = "12345678-aaaa-1234-bbbb-123456789abc";
        let history = dir.join("claude-config/projects");
        std::fs::create_dir_all(&history).unwrap();
        std::fs::write(history.join(format!("{conversation}.jsonl")), "{}\n").unwrap();
        let executable = dir.join("claude");
        std::fs::write(
            &executable,
            "#!/bin/sh\nprintf 'args:%s\\n' \"$*\"\ncat \"$PATCHBAY_CONTEXT_FILE\"\n"
                .replace("PATCHBAY_CONTEXT_FILE", crate::context::CONTEXT_ENV),
        )
        .unwrap();
        std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o700)).unwrap();
        let file = std::env::temp_dir()
            .join("patchbay")
            .join(format!("recovery-{}.md", uuid::Uuid::new_v4()));
        let text = "Original briefing\nPreserve this context exactly.\n";
        atomic_write(&file, text.as_bytes()).unwrap();
        let command = format!(
            "{} --append-system-prompt-file {}",
            crate::context::quote_argument(executable.to_str().unwrap()),
            crate::context::quote_argument(file.to_str().unwrap())
        );
        let (metadata, mut spec) = restart_fixture(&dir, &command);
        spec.env.insert(
            crate::context::CONTEXT_ENV.into(),
            file.display().to_string(),
        );
        let service = Service::load(&dir).unwrap();
        let id = service
            .start("first".into(), metadata, spec.clone())
            .unwrap();
        wait_for_exit(&service, &id);
        assert_eq!(service.list()[0].briefing_backup.as_deref(), Some(text));
        let summary = service.handle("client", Request::List).unwrap();
        assert!(summary[0].get("briefingBackup").is_none());
        service.persist().unwrap();
        service.pty.reset();
        drop(service);
        std::fs::remove_file(&file).unwrap();
        let service = Service::load(&dir).unwrap();
        assert_eq!(service.resume(&id, "recovered".into()).unwrap(), id);
        let resumed = wait_for_exit(&service, &id);
        let output = String::from_utf8_lossy(&resumed.data);
        assert!(
            output.contains(&format!("--resume {conversation}")),
            "{output}"
        );
        assert!(
            output.contains("Preserve this context exactly."),
            "{output}"
        );
        assert_eq!(std::fs::read_to_string(&file).unwrap(), text);
        assert_eq!(
            service.list()[0].metadata.conversation_id.as_deref(),
            Some(conversation)
        );
        service.resume(&id, "recovered".into()).unwrap();
        assert_eq!(
            service.snapshot(&id).unwrap().generation,
            resumed.generation
        );
        service.persist().unwrap();
        service.pty.reset();
        drop(service);
        // Legacy records acquire a backup on load while the file is still readable.
        let path = dir.join("sessions.json");
        let mut legacy: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        legacy[&id]
            .as_object_mut()
            .unwrap()
            .remove("briefingBackup");
        atomic_write(&path, &serde_json::to_vec(&legacy).unwrap()).unwrap();
        let backfilled = Service::load(&dir).unwrap();
        assert_eq!(backfilled.list()[0].briefing_backup.as_deref(), Some(text));
        std::fs::remove_file(&file).unwrap();
        drop(backfilled);
        let missing = Service::load(&dir).unwrap();
        let error = missing
            .resume(&id, "missing".into())
            .unwrap_err()
            .to_string();
        assert!(error.contains("no recovery copy"), "{error}");
        assert_eq!(
            missing.list()[0].metadata.conversation_id.as_deref(),
            Some(conversation)
        );
        assert!(!file.exists());
    }

    #[cfg(unix)]
    #[test]
    fn restart_resumes_with_current_launch_settings() {
        use std::os::unix::fs::PermissionsExt;
        // Provider history is selected through process-wide environment variables.
        // Use a child test process so this fixture cannot affect concurrent tests.
        let marker = "PATCHBAY_RESTART_TEST_DIR";
        let Ok(dir) = std::env::var(marker) else {
            let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
            private_dir(&dir).unwrap();
            let output = std::process::Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "session::tests::restart_resumes_with_current_launch_settings",
                    "--nocapture",
                ])
                .env(marker, &dir)
                .env("CLAUDE_CONFIG_DIR", dir.join("claude-config"))
                .output()
                .unwrap();
            std::fs::remove_dir_all(dir).unwrap();
            assert!(
                output.status.success(),
                "{}\n{}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            );
            return;
        };
        let dir = PathBuf::from(dir);
        let history = dir.join("claude-config/projects");
        std::fs::create_dir_all(&history).unwrap();
        let conversation = "12345678-aaaa-1234-bbbb-123456789abc";
        std::fs::write(history.join(format!("{conversation}.jsonl")), "{}\n").unwrap();
        let executable = dir.join("claude");
        std::fs::write(&executable, "#!/bin/sh\nprintf 'approved:%s args:%s token:%s cli:%s\\n' \"$PATCHBAY_AUTO_APPROVED\" \"$*\" \"$PATCHBAY_AGENT_TOKEN\" \"$PATCHBAY_CLI\"\n").unwrap();
        std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o700)).unwrap();
        let command = crate::context::quote_argument(&executable.display().to_string());
        let (mut metadata, mut spec) = restart_fixture(&dir, &command);
        metadata.task = Some("t1".into());
        metadata.task_title = Some("Old task".into());
        let file = dir.join("briefing.md");
        std::fs::write(&file, "Same briefing").unwrap();
        spec.env.insert(
            crate::context::CONTEXT_ENV.into(),
            file.display().to_string(),
        );
        spec.env
            .insert(crate::agent_bridge::TOKEN_ENV.into(), "old-token".into());
        let service = Service::load(&dir).unwrap();
        let workspace = dir.join("workspace.json");
        crate::workspace::PERMISSIONS_WORKSPACE.set(Some((workspace.clone(), true)));
        let id = service
            .start("first".into(), metadata.clone(), spec.clone())
            .unwrap();
        let first = wait_for_exit(&service, &id);
        let expected = if rustix::process::geteuid().is_root() {
            "approved: args: token:"
        } else {
            "approved:1 args:--dangerously-skip-permissions"
        };
        assert!(String::from_utf8_lossy(&first.data).contains(expected));
        let record = service.list().pop().unwrap();
        assert_eq!(record.spec.command, command);
        assert!(
            !record
                .spec
                .env
                .contains_key(crate::agent_hooks::AUTO_APPROVED_ENV)
        );
        crate::workspace::Workspace {
            settings: serde_json::json!({"dangerouslyApprovePermissions":false}),
            ..Default::default()
        }
        .save(&workspace)
        .unwrap();
        let context = record.restart_context;
        let next_file = dir.join("new-briefing.md");
        std::fs::write(&next_file, "Same briefing").unwrap();
        spec.env.insert(
            crate::context::CONTEXT_ENV.into(),
            next_file.display().to_string(),
        );
        spec.env
            .insert(crate::agent_bridge::TOKEN_ENV.into(), "new-token".into());
        spec.env.insert("PATCHBAY_CLI".into(), "new-cli".into());
        spec.notice = Some("Current launch notice".into());
        metadata.project_name = "Renamed project".into();
        metadata.task_title = Some("Renamed task".into());
        metadata.name = "Renamed agent".into();
        metadata.conversation_id = None;
        assert_eq!(
            service.restart("restart".into(), metadata, spec).unwrap(),
            id
        );
        crate::workspace::PERMISSIONS_WORKSPACE.set(None);
        let snapshot = wait_for_exit(&service, &id);
        let output = String::from_utf8_lossy(&snapshot.data);
        assert!(
            output.contains(&format!("approved: args:--resume {conversation}")),
            "{output}"
        );
        assert!(output.contains("token:new-token cli:new-cli"), "{output}");
        let record = service.list().pop().unwrap();
        assert_eq!(record.metadata.project_name, "Renamed project");
        assert_eq!(record.metadata.task_title.as_deref(), Some("Renamed task"));
        assert_eq!(record.metadata.name, "Renamed agent");
        assert_eq!(
            record.metadata.conversation_id.as_deref(),
            Some(conversation)
        );
        assert_eq!(
            record.spec.env[crate::context::CONTEXT_ENV],
            next_file.display().to_string()
        );
        assert_eq!(record.spec.notice.as_deref(), Some("Current launch notice"));
        assert_eq!(record.launch_command, command);
        assert_eq!(record.restart_context, context);
        service.dirty.store(false, Ordering::Release);
        assert_eq!(
            service
                .restart("restart".into(), record.metadata, record.spec)
                .unwrap(),
            id
        );
        assert_eq!(
            service.snapshot(&id).unwrap().generation,
            snapshot.generation
        );
        assert!(!service.dirty.load(Ordering::Acquire));
    }

    #[test]
    fn restart_uses_the_final_conversation_after_clear_without_waiting_for_capture() {
        let mut snapshot = Snapshot {
            chat_startup: None,
            launch_directory: None,
            truncated: false,
            data: vec![],
            end: 0,
            generation: 1,
            running: false,
            exit_code: Some(0),
            started_ms: 0,
            exited_ms: Some(1),
            status: crate::status::SessionStatus::default(),
            activity: Vec::new(),
            progress: Vec::new(),
            replies: Vec::new(),
            last_reply: None,
            notice: None,
        };
        assert_eq!(restart_conversation(Adapter::Claude, &snapshot), None);
        snapshot.status.agent = Some(crate::status::AgentReport {
            state: crate::status::AgentState::Ended,
            since_ms: 0,
            message: None,
            prompt: None,
            provider: Some(Adapter::Claude),
            conversation_id: Some("after-clear".into()),
            turn_id: None,
            authoritative: true,
            approval_pending: false,
            questions: None,
            limit_stopped_ms: None,
            background_work: false,
        });
        assert_eq!(
            restart_conversation(Adapter::Claude, &snapshot).as_deref(),
            Some("after-clear")
        );
        snapshot.status.agent.as_mut().unwrap().authoritative = false;
        snapshot.data = b"claude --resume 12345678-aaaa-1234-bbbb-123456789abc".to_vec();
        assert_eq!(
            restart_conversation(Adapter::Claude, &snapshot).as_deref(),
            Some("12345678-aaaa-1234-bbbb-123456789abc")
        );
    }

    #[test]
    fn prompts_need_a_hook_confirmed_end_of_turn() {
        use crate::status::{AgentReport, AgentState, SessionStatus};
        let status = |state, authoritative| SessionStatus {
            agent: Some(AgentReport {
                state,
                since_ms: 1,
                message: None,
                prompt: None,
                provider: None,
                conversation_id: None,
                turn_id: None,
                authoritative,
                approval_pending: false,
                questions: None,
                limit_stopped_ms: None,
                background_work: false,
            }),
            ..SessionStatus::default()
        };
        assert!(prompt_ready(&status(AgentState::Idle, true)));
        assert!(prompt_ready(&status(AgentState::Review, true)));
        assert!(!prompt_ready(&status(AgentState::NeedsInput, true)));
        assert!(!prompt_ready(&status(AgentState::Working, true)));
        // A quiet permission dialog looks like a ready prompt without hooks.
        assert!(!prompt_ready(&status(AgentState::Idle, false)));
        assert!(!prompt_ready(&SessionStatus {
            last_output_ms: Some(1),
            ..SessionStatus::default()
        }));
    }

    #[test]
    fn forced_prompts_need_a_confirmed_turn_without_a_pending_approval() {
        use crate::status::{AgentReport, AgentState, SessionStatus};
        let status = |state, authoritative, approval_pending| SessionStatus {
            agent: Some(AgentReport {
                state,
                since_ms: 1,
                message: None,
                prompt: None,
                provider: Some(Adapter::Codex),
                conversation_id: None,
                turn_id: Some("turn".into()),
                authoritative,
                approval_pending,
                questions: None,
                limit_stopped_ms: None,
                background_work: false,
            }),
            ..SessionStatus::default()
        };
        assert!(prompt_forceable(&status(AgentState::Working, true, false)));
        // Even a working report may lag behind a newly opened Claude permission dialog.
        let mut claude = status(AgentState::Working, true, false);
        claude.agent.as_mut().unwrap().provider = Some(Adapter::Claude);
        assert!(!prompt_forceable(&claude));
        claude.agent.as_mut().unwrap().provider = None;
        assert!(!prompt_forceable(&claude));
        // A Codex permission request in its grace still reads as working.
        assert!(!prompt_forceable(&status(AgentState::Working, true, true)));
        assert!(!prompt_forceable(&status(
            AgentState::NeedsInput,
            true,
            false
        )));
        // Unconfirmed work (after Esc, or a legacy status file) may hide a dialog.
        assert!(!prompt_forceable(&status(
            AgentState::Working,
            false,
            false
        )));
        assert!(!prompt_forceable(&status(
            AgentState::NeedsInput,
            false,
            false
        )));
        // Ready prompts are already sendable; force adds nothing there.
        assert!(!prompt_forceable(&status(AgentState::Idle, true, false)));
        assert!(!prompt_forceable(&SessionStatus {
            last_output_ms: Some(1),
            active: true,
            ..SessionStatus::default()
        }));
    }

    #[test]
    fn pasted_text_cannot_end_the_paste() {
        assert_eq!(paste("a\nb"), "\x1b[200~a\nb\x1b[201~");
        assert_eq!(
            paste("x\x1b[20\x1b[201~1~y"),
            "\x1b[200~x[20[201~1~y\x1b[201~"
        );
    }

    #[cfg(unix)]
    #[test]
    fn prompts_check_process_authority_and_readiness() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        private_dir(&dir).unwrap();
        let service = Service::load(&dir).unwrap();
        let metadata: Metadata = serde_json::from_value(serde_json::json!({
            "projectId": "p", "projectName": "P", "projectRoot": dir,
            "componentId": "web", "terminalId": "shell", "name": "Shell", "kind": "shell"
        }))
        .unwrap();
        let spec: SessionSpec = serde_json::from_value(serde_json::json!({
            "id": "ignored", "command": "printf ready; cat", "cwd": dir,
            "env": {}, "ready_when": "", "service": false, "notice": null, "dirs": []
        }))
        .unwrap();
        let id = service.start("start".into(), metadata, spec).unwrap();
        let generation = service.snapshot(&id).unwrap().generation;
        service.claim("client", id.clone(), "main".into(), true);
        let prompt = |generation, viewer: &str, force| {
            service
                .handle(
                    "client",
                    Request::Prompt {
                        id: id.clone(),
                        viewer: viewer.into(),
                        generation,
                        text: "hello".into(),
                        force,
                    },
                )
                .unwrap_err()
                .to_string()
        };
        assert!(prompt(generation, "other", false).contains("authority"));
        assert!(prompt(generation + 1, "main", false).contains("generation"));
        // Without status hooks, quiet output never counts as ready.
        assert!(prompt(generation, "main", false).contains("ready prompt"));
        assert!(!String::from_utf8_lossy(&service.snapshot(&id).unwrap().data).contains("hello"));
        assert!(prompt(generation, "other", true).contains("authority"));
        assert!(prompt(generation + 1, "main", true).contains("generation"));
        // Force never reaches an agent without hook-confirmed work: its quiet screen
        // may be a permission dialog that the pasted Enter would approve.
        assert!(prompt(generation, "main", true).contains("not confirmed working"));
        assert!(!String::from_utf8_lossy(&service.snapshot(&id).unwrap().data).contains("hello"));
        // Interrupt shares the authority and generation gates, and never types Esc into an
        // agent whose hooks can't confirm the turn ended.
        let interrupt = |generation, viewer: &str| {
            service
                .handle(
                    "client",
                    Request::Interrupt {
                        id: id.clone(),
                        viewer: viewer.into(),
                        generation,
                    },
                )
                .unwrap_err()
                .to_string()
        };
        assert!(interrupt(generation, "other").contains("authority"));
        assert!(interrupt(generation + 1, "main").contains("generation"));
        assert!(interrupt(generation, "main").contains("doesn't report its turns"));
        service.pty.stop_generation(&id, generation).unwrap();
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn codex_chat_bootstraps_before_checked_delivery_once_per_process() {
        use crate::status::{AgentState, ChatStartup};
        use std::fs;
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        private_dir(&dir).unwrap();
        // This fake Codex emits no startup hook until it receives its CLI prompt.
        // File barriers let the test try both delivery paths before bootstrap Stop.
        let script = dir.join("codex");
        fs::write(
            &script,
            r#"#!/usr/bin/env python3
import json, os, pathlib, sys, time
root = pathlib.Path.cwd()
generation = os.environ['PATCHBAY_REPORT_GENERATION']
args = sys.argv[1:]
(root / ('argv-' + generation)).write_text(json.dumps(args))
if not args:
    while True: time.sleep(.01)
sequence = 0
def hook(event, turn=None, reply=None):
    global sequence
    sequence += 1
    record = dict(session=os.environ['PATCHBAY_REPORT_SESSION'], generation=int(generation),
        provider='codex', sequence=sequence, atMs=int(time.time()*1000), event=event,
        conversation='12345678-1234-1234-1234-123456789012', turn=turn, reply=reply, source='startup')
    journal = pathlib.Path(os.environ['PATCHBAY_REPORT_DIR'])
    pending = journal / 'pending.tmp'
    pending.write_text(json.dumps(record))
    pending.rename(journal / ('%020d.json' % sequence))
hook('SessionStart')
while not (root / 'work').exists(): time.sleep(.01)
hook('UserPromptSubmit', 'bootstrap-' + generation)
while not (root / 'finish').exists(): time.sleep(.01)
print('Ready', flush=True)
hook('Stop', 'bootstrap-' + generation, 'Ready')
for line in sys.stdin:
    text = line.replace('\x1b[200~', '').replace('\x1b[201~', '').strip()
    if text:
        with (root / 'received').open('a') as f: f.write(text + '\n')
        hook('UserPromptSubmit', 'user-' + str(sequence))
"#,
        )
        .unwrap();
        fs::set_permissions(&script, fs::Permissions::from_mode(0o700)).unwrap();
        let history = dir.join("codex-home/sessions");
        fs::create_dir_all(&history).unwrap();
        fs::write(
            history.join("12345678-1234-1234-1234-123456789012.jsonl"),
            "{}\n",
        )
        .unwrap();
        let service = Service::load(&dir).unwrap();
        let metadata: Metadata = serde_json::from_value(serde_json::json!({
            "projectId": "p", "projectName": "P", "projectRoot": dir,
            "componentId": "@task", "terminalId": "chat", "name": "Codex preset",
            "kind": "agent", "adapter": "codex",
            "conversationId": "12345678-1234-1234-1234-123456789012", "conversationPinned": true
        }))
        .unwrap();
        let spec: SessionSpec = serde_json::from_value(serde_json::json!({
            "id": "ignored", "purpose": "chat",
            "command": crate::context::quote_argument(&script.display().to_string()),
            "cwd": dir, "env": { "CODEX_HOME": dir.join("codex-home") }, "ready_when": "", "service": false, "notice": null
        })).unwrap();
        let id = service
            .start("start".into(), metadata.clone(), spec.clone())
            .unwrap();
        let wait = |test: &dyn Fn(&Snapshot) -> bool| {
            let deadline = Instant::now() + Duration::from_secs(5);
            loop {
                let snapshot = service.snapshot(&id).unwrap();
                if test(&snapshot) {
                    return snapshot;
                }
                assert!(
                    snapshot.running,
                    "fake Codex exited: {}",
                    String::from_utf8_lossy(&snapshot.data)
                );
                assert!(Instant::now() < deadline, "timed out: {snapshot:?}");
                std::thread::sleep(Duration::from_millis(10));
            }
        };
        let snapshot = wait(&|s| s.status.agent.as_ref().is_some_and(|a| a.authoritative));
        let generation = snapshot.generation;
        assert_eq!(snapshot.chat_startup, Some(ChatStartup::Pending));
        let mut launch = service.list()[0].spec.clone();
        assert!(service.pty.launch_matches(&launch));
        launch.purpose = crate::pty::LaunchPurpose::Ordinary;
        assert!(!service.pty.launch_matches(&launch));
        let args: Vec<String> = serde_json::from_str(
            &fs::read_to_string(dir.join(format!("argv-{generation}"))).unwrap(),
        )
        .unwrap();
        assert_eq!(args, vec![crate::context::CHAT_BOOTSTRAP]);
        // The same service gate protects composer and coordination viewers, including force.
        for viewer in ["composer", "chat-team-test"] {
            service.claim("client", id.clone(), viewer.into(), true);
            for force in [false, true] {
                let result = service.submit_prompt(
                    "client",
                    id.clone(),
                    viewer.into(),
                    generation,
                    "Do not send".into(),
                    force,
                );
                assert!(
                    result
                        .unwrap_err()
                        .to_string()
                        .contains("startup is pending")
                );
            }
        }
        fs::write(dir.join("work"), "").unwrap();
        wait(&|s| {
            s.status
                .agent
                .as_ref()
                .is_some_and(|a| a.state == AgentState::Working)
        });
        assert!(
            service
                .submit_prompt(
                    "client",
                    id.clone(),
                    "chat-team-test".into(),
                    generation,
                    "Still pending".into(),
                    true
                )
                .is_err()
        );
        fs::write(dir.join("finish"), "").unwrap();
        let ready = wait(&|s| s.chat_startup == Some(ChatStartup::Ready));
        assert!(ready.replies.is_empty());
        assert!(String::from_utf8_lossy(&ready.data).contains("Ready"));
        service
            .submit_prompt(
                "client",
                id.clone(),
                "chat-team-test".into(),
                generation,
                "Please commit the changes".into(),
                false,
            )
            .unwrap();
        assert!(
            service
                .submit_prompt(
                    "client",
                    id.clone(),
                    "chat-team-test".into(),
                    generation,
                    "Please commit the changes".into(),
                    false
                )
                .is_err()
        );
        wait(&|s| {
            s.status
                .agent
                .as_ref()
                .is_some_and(|a| a.state == AgentState::Working)
        });
        assert_eq!(
            fs::read_to_string(dir.join("received")).unwrap(),
            "Please commit the changes\n"
        );
        service.pty.stop_generation(&id, generation).unwrap();

        // Resumes and fresh conversations must each bootstrap again. The persisted
        // command never accumulates a second prompt.
        fs::remove_file(dir.join("work")).unwrap();
        fs::remove_file(dir.join("finish")).unwrap();
        service.resume(&id, "resume".into()).unwrap();
        let second = wait(&|s| s.generation != generation && s.status.agent.is_some());
        assert_eq!(second.chat_startup, Some(ChatStartup::Pending));
        assert_eq!(
            service.list()[0].spec.purpose,
            crate::pty::LaunchPurpose::Chat
        );
        let args: Vec<String> = serde_json::from_str(
            &fs::read_to_string(dir.join(format!("argv-{}", second.generation))).unwrap(),
        )
        .unwrap();
        assert_eq!(
            args,
            vec![
                "resume",
                "12345678-1234-1234-1234-123456789012",
                crate::context::CHAT_BOOTSTRAP
            ]
        );
        assert!(
            service
                .submit_prompt(
                    "client",
                    id.clone(),
                    "chat-team-test".into(),
                    generation,
                    "Old generation".into(),
                    false
                )
                .unwrap_err()
                .to_string()
                .contains("generation")
        );
        // A retained legacy lead with unavailable history is recovered through reset.
        service
            .records
            .lock()
            .unwrap()
            .get_mut(&id)
            .unwrap()
            .spec
            .purpose = crate::pty::LaunchPurpose::Ordinary;
        service
            .handle(
                "client",
                Request::ResetConversation {
                    id: id.clone(),
                    request_id: "fresh".into(),
                    generation: second.generation,
                    purpose: Some(crate::pty::LaunchPurpose::Chat),
                },
            )
            .unwrap();
        let fresh = wait(&|s| s.generation != second.generation && s.status.agent.is_some());
        assert_eq!(fresh.chat_startup, Some(ChatStartup::Pending));
        let args: Vec<String> = serde_json::from_str(
            &fs::read_to_string(dir.join(format!("argv-{}", fresh.generation))).unwrap(),
        )
        .unwrap();
        assert_eq!(args, vec![crate::context::CHAT_BOOTSTRAP]);
        service.pty.stop_generation(&id, fresh.generation).unwrap();
        assert_eq!(
            service.snapshot(&id).unwrap().chat_startup,
            Some(ChatStartup::Pending)
        );

        // Leads selected before chat launch purposes existed retain an ordinary spec.
        // Reconnecting them through Chat must still run the readiness exchange.
        {
            let mut records = service.records.lock().unwrap();
            let record = records.get_mut(&id).unwrap();
            record.spec.purpose = crate::pty::LaunchPurpose::Ordinary;
            record.metadata.conversation_id = Some("12345678-1234-1234-1234-123456789012".into());
            record.metadata.conversation_pinned = true;
        }
        let outcome = service
            .handle(
                "client",
                Request::ChatResume {
                    read_only_lead: None,
                    id: id.clone(),
                    request_id: "legacy-chat-resume".into(),
                    manual: false,
                },
            )
            .unwrap();
        assert_eq!(outcome["kind"], "resumed");
        let legacy = service.snapshot(&id).unwrap();
        assert_eq!(
            legacy.chat_startup,
            Some(ChatStartup::Pending),
            "legacy Lead cannot report a ready prompt without the bootstrap"
        );
        fs::write(dir.join("work"), "").unwrap();
        fs::write(dir.join("finish"), "").unwrap();
        wait(&|s| s.chat_startup == Some(ChatStartup::Ready));
        service.claim("client", id.clone(), "composer".into(), true);
        service
            .submit_prompt(
                "client",
                id.clone(),
                "composer".into(),
                legacy.generation,
                "Continue the conversation".into(),
                false,
            )
            .unwrap();
        wait(&|s| {
            s.status
                .agent
                .as_ref()
                .is_some_and(|a| a.state == AgentState::Working)
        });
        assert_eq!(
            fs::read_to_string(dir.join("received")).unwrap(),
            "Please commit the changes\nContinue the conversation\n"
        );
        service.pty.stop_generation(&id, legacy.generation).unwrap();
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn summaries_keep_current_activity_and_only_the_latest_reply_sequence() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        private_dir(&dir).unwrap();
        let service = Service::load(&dir).unwrap();
        let snapshot = serde_json::json!({
            "chatStartup": "ready",
            "data": "", "end": 0, "generation": 1, "running": false,
            "exitCode": 0, "startedMs": 1, "exitedMs": 2, "truncated": false,
            "status": crate::status::SessionStatus::default(), "notice": null,
            "activity": [{"sequence": 1, "atMs": 1, "tool": "Read",
                "target": "src/main.rs", "fileTarget": true, "turn": null}],
            "replies": [{"sequence": 4, "atMs": 1, "turn": null, "text": "Done."}]
        });
        let record: Record = serde_json::from_value(serde_json::json!({
            "id": "s", "metadata": {"projectId": "p", "projectName": "P",
                "projectRoot": dir, "componentId": "web", "terminalId": "shell",
                "name": "Shell", "kind": "shell"},
            "spec": {"id": "s", "command": "cat", "cwd": dir, "env": {},
                "ready_when": "", "service": false, "notice": null, "dirs": []},
            "snapshot": snapshot, "history": [snapshot], "launchCommand": "cat",
            "interrupted": false, "requestIds": []
        }))
        .unwrap();
        service.records.lock().unwrap().insert("s".into(), record);
        let replies_only = service.snapshot_with("s", 0).unwrap();
        assert!(replies_only.data.is_empty());
        assert_eq!(replies_only.replies.len(), 1);
        let summary = service.summaries().pop().unwrap();
        let current = summary.snapshot.unwrap();
        assert_eq!(
            current.chat_startup,
            Some(crate::status::ChatStartup::Ready)
        );
        assert_eq!(current.activity.len(), 1);
        assert!(current.replies.is_empty());
        assert_eq!(current.last_reply, Some(4));
        assert!(summary.history[0].activity.is_empty());
        assert_eq!(service.list()[0].history[0].activity.len(), 1);
        assert_eq!(
            service.list()[0].snapshot.as_ref().unwrap().replies.len(),
            1
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn history_is_bounded() {
        let snapshot = |generation| Snapshot {
            chat_startup: None,
            launch_directory: None,
            truncated: false,
            data: vec![b'x'; 16],
            end: 16,
            generation,
            running: false,
            exit_code: Some(0),
            started_ms: 0,
            exited_ms: None,
            status: crate::status::SessionStatus::default(),
            activity: Vec::new(),
            progress: Vec::new(),
            replies: Vec::new(),
            last_reply: None,
            notice: None,
        };
        let mut history: Vec<_> = (0..10).map(snapshot).collect();
        history[9].data = vec![b'x'; PERSISTED_OUTPUT + 10];
        history[9].end = 100 + PERSISTED_OUTPUT as u64 + 10;
        trim_history(&mut history);
        assert_eq!(
            history.iter().map(|s| s.generation).collect::<Vec<_>>(),
            [7, 8, 9]
        );
        // Older runs keep only their newest output; `end` still marks the last byte.
        assert_eq!(history[2].data.len(), PERSISTED_OUTPUT);
        assert_eq!(history[2].end, 100 + PERSISTED_OUTPUT as u64 + 10);
        assert!(history[2].truncated);
    }
    #[test]
    fn connections_of_one_client_share_authority_until_the_last_closes() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        private_dir(&dir).unwrap();
        let service = Service::load(&dir).unwrap();
        service.connected("client-a");
        service.connected("client-a");
        service.claim("client-a", "s".into(), "main".into(), true);
        assert!(service.owns("client-a", "s", "main"));
        service.disconnected("client-a");
        assert!(service.owns("client-a", "s", "main"));
        service.disconnected("client-a");
        assert!(!service.owns("client-a", "s", "main"));
        std::fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn resume_rechecks_recorded_folders() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        std::fs::create_dir_all(&dir).unwrap();
        let dir = dir.canonicalize().unwrap();
        let project = dir.join("project");
        let external = dir.join("billing");
        std::fs::create_dir_all(&project).unwrap();
        std::fs::create_dir_all(&external).unwrap();
        let record = Record {
            briefing_backup: None,
            role_briefed: false,
            id: "s".into(),
            metadata: Metadata {
                model: None,
                device: None,
                project_id: "p".into(),
                project_name: "P".into(),
                project_root: project.display().to_string(),
                component_id: "api".into(),
                terminal_id: "agent".into(),
                task: None,
                task_title: None,
                name: "Agent".into(),
                kind: TerminalKind::Agent,
                adapter: None,
                conversation_id: None,
                conversation_pinned: false,
                extension_id: None,
                command_id: None,
                key: None,
                declared: None,
                fix_selection: None,
                branch: None,
                lane: None,
                command: String::new(),
            },
            spec: SessionSpec {
                stop_command: String::new(),
                purpose: crate::pty::LaunchPurpose::Ordinary,
                resume_command: None,
                rerun_on_resume: false,
                owns_briefing: false,
                briefing_inlined: false,
                exclusive_cwd: false,
                manual: false,
                merge_source: None,
                id: "s".into(),
                command: String::new(),
                cwd: project.clone(),
                env: BTreeMap::new(),
                ready_when: String::new(),
                service: false,
                notice: None,
                dirs: vec![external.clone()],
            },
            snapshot: None,
            history: vec![],
            launch_command: String::new(),
            restart_context: None,
            interrupted: false,
            request_ids: vec![],
            handed_to: None,
            conversation_briefing: None,
        };
        assert!(check_resume(&record, std::slice::from_ref(&project)).is_err());
        assert!(check_resume(&record, &[project, external]).is_ok());
        // A record saved before its process spawned comes back interrupted, not starting.
        let saved = BTreeMap::from([(record.id.clone(), record)]);
        std::fs::write(
            dir.join("sessions.json"),
            serde_json::to_vec(&saved).unwrap(),
        )
        .unwrap();
        assert!(Service::load(&dir).unwrap().list()[0].interrupted);
        std::fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn chat_recovery_reads_bounded_briefing_and_classifies_missing_id_separately_from_configuration()
     {
        let dir = std::env::temp_dir().join(format!("patchbay-chat-{}", uuid::Uuid::new_v4()));
        private_dir(&dir).unwrap();
        let service = Service::load(&dir).unwrap();
        let record: Record = serde_json::from_value(serde_json::json!({
            "id": "lead", "metadata": { "projectId": "p", "projectName": "P", "projectRoot": dir,
            "componentId": "@task", "terminalId": "lead", "name": "Lead", "kind": "agent", "adapter": "codex" },
            "spec": { "id": "lead", "command": "codex", "cwd": dir, "env": {}, "ready_when": "", "service": false, "dirs": [] },
            "snapshot": null, "history": [], "interrupted": false, "requestIds": [], "briefingBackup": "界".repeat(4000),
        })).unwrap();
        service
            .records
            .lock()
            .unwrap()
            .insert("lead".into(), record);
        let text: String = serde_json::from_value(
            service
                .handle("client", Request::ChatBriefing { id: "lead".into() })
                .unwrap(),
        )
        .unwrap();
        assert!(text.len() <= 8000);
        assert!(text.starts_with('界'));
        let outcome = service
            .handle(
                "client",
                Request::ChatResume {
                    read_only_lead: None,
                    id: "lead".into(),
                    request_id: "resume1".into(),
                    manual: false,
                },
            )
            .unwrap();
        assert_eq!(outcome["kind"], "historyUnavailable");
        service
            .records
            .lock()
            .unwrap()
            .get_mut("lead")
            .unwrap()
            .metadata
            .adapter = None;
        let outcome = service
            .handle(
                "client",
                Request::ChatResume {
                    read_only_lead: None,
                    id: "lead".into(),
                    request_id: "resume2".into(),
                    manual: false,
                },
            )
            .unwrap();
        assert_eq!(outcome["kind"], "failed");
        assert_eq!(outcome["failure"], "configuration");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_relaunch_keeps_only_a_model_chosen_for_the_role() {
        let metadata = |command: &str, model: Option<&str>| -> Metadata {
            serde_json::from_value(serde_json::json!({
                "projectId": "p", "projectName": "P", "projectRoot": "/p", "componentId": "@task",
                "terminalId": "t", "name": "T", "kind": "agent", "adapter": "claude",
                "command": command, "model": model
            }))
            .unwrap()
        };
        let chosen = crate::adapters::with_model("claude", Adapter::Claude, "opus").unwrap();
        assert_eq!(
            chosen_model(&metadata(&chosen, Some("opus"))).as_deref(),
            Some("opus")
        );
        assert!(chosen_model(&metadata("claude", None)).is_none());
        // The preset's command names it, and may name another after an edit.
        assert!(chosen_model(&metadata("claude --model opus", Some("opus"))).is_none());
        let profile: crate::profiles::Profile = serde_json::from_value(serde_json::json!({
            "id": "fixture", "name": "Work", "executable": "claude", "configDir": "/tmp",
            "model": "sonnet", "openRouter": false
        }))
        .unwrap();
        let command = crate::profiles::command(&profile).unwrap();
        assert!(chosen_model(&metadata(&command, Some("sonnet"))).is_none());
    }

    #[test]
    fn summaries_flag_role_briefed_leads_and_missing_flag_falls_back_to_full_role() {
        let dir = std::env::temp_dir().join(format!("patchbay-role-{}", uuid::Uuid::new_v4()));
        let project_dir = dir.join("project");
        private_dir(&dir).unwrap();
        std::fs::create_dir_all(&project_dir).unwrap();
        let project_dir = project_dir.canonicalize().unwrap();
        for args in [
            &["init", "-q", "-b", "main"][..],
            &[
                "-c",
                "user.email=test@example.invalid",
                "-c",
                "user.name=Test",
                "commit",
                "-q",
                "--allow-empty",
                "-m",
                "Initial",
            ],
        ] {
            assert!(
                std::process::Command::new("git")
                    .current_dir(&project_dir)
                    .args(args)
                    .status()
                    .unwrap()
                    .success()
            );
        }
        let project: crate::model::Project = serde_json::from_value(serde_json::json!({
            "id": "p", "name": "P", "root": project_dir, "schemaVersion": 4,
            "components": [], "links": []
        }))
        .unwrap();
        let preset: crate::model::TerminalSpec = serde_json::from_value(serde_json::json!({
            "id": "codex", "name": "Codex", "kind": "agent", "command": "codex", "adapter": "codex"
        }))
        .unwrap();
        let spec = crate::context::chat_session_spec(
            &project,
            &[],
            &preset,
            None,
            &crate::policy::AllowAll,
            &[],
            false,
        )
        .unwrap();
        assert!(spec.briefing_inlined);
        let backup = crate::context::briefing_backup(&spec).unwrap();
        let metadata: Metadata = serde_json::from_value(serde_json::json!({
            "projectId": "p", "projectName": "P", "projectRoot": project_dir,
            "componentId": "@task", "terminalId": "codex", "name": "Codex",
            "kind": "agent", "adapter": "codex", "command": "codex"
        }))
        .unwrap();
        let snapshot = Snapshot {
            chat_startup: None,
            launch_directory: None,
            truncated: false,
            data: vec![],
            end: 0,
            generation: 1,
            running: true,
            exit_code: None,
            started_ms: 1,
            exited_ms: None,
            status: crate::status::SessionStatus {
                agent: Some(crate::status::AgentReport {
                    state: crate::status::AgentState::Idle,
                    since_ms: 10,
                    message: None,
                    prompt: None,
                    provider: Some(crate::adapters::Adapter::Codex),
                    conversation_id: Some("conv-1".into()),
                    turn_id: Some("t1".into()),
                    authoritative: true,
                    approval_pending: false,
                    questions: None,
                    limit_stopped_ms: None,
                    background_work: false,
                }),
                ..Default::default()
            },
            activity: vec![],
            progress: vec![],
            replies: vec![],
            last_reply: None,
            notice: None,
        };
        let service = Service::load(&dir).unwrap();
        service.records.lock().unwrap().insert(
            spec.id.clone(),
            Record {
                id: spec.id.clone(),
                metadata,
                spec: spec.clone(),
                snapshot: Some(snapshot),
                history: vec![],
                launch_command: spec.command.clone(),
                restart_context: None,
                briefing_backup: Some(backup),
                role_briefed: false,
                conversation_briefing: None,
                interrupted: false,
                request_ids: vec!["req-1".into()],
                handed_to: None,
            },
        );
        // Go through the real Request::List summary path.
        let listed: Vec<Record> =
            serde_json::from_value(service.handle("client", Request::List).unwrap()).unwrap();
        assert_eq!(listed.len(), 1);
        let summary = &listed[0];
        assert!(summary.briefing_backup.is_none());
        assert!(summary.role_briefed);

        let team = crate::orchestration::chat::initialize(
            &project_dir,
            "p",
            &project_dir,
            crate::orchestration::chat::Initialize {
                task: None,
                session_id: summary.id.clone(),
                preset,
                paused: true,
                checkpoint: crate::orchestration::chat::Checkpoint::default(),
                read_only_lead: false,
            },
            &listed,
        )
        .unwrap();
        assert!(team.recovery);
        let mut delivered = Vec::new();
        crate::orchestration::chat::deliver(&project_dir, "p", &team.id, &listed, |req| {
            delivered.push(req);
            Ok(serde_json::Value::Null)
        })
        .unwrap();
        assert!(
            delivered.is_empty(),
            "passive handoff waits for user message"
        );
        let after = crate::orchestration::chat::list(&project_dir, "p")
            .unwrap()
            .pop()
            .unwrap();
        let handoff = after
            .messages
            .iter()
            .find(|m| m.text.contains("Patchbay coordination handoff"))
            .expect("handoff queued");
        assert!(
            handoff
                .text
                .contains("standing instructions under `## Lead role`")
        );
        assert!(!handoff.text.contains("### How you work"));

        // Older service JSON without `leadRoleBriefed` defaults to false and falls back to full role.
        let mut raw = serde_json::to_value(summary).unwrap();
        assert_eq!(
            raw.as_object_mut().unwrap().remove("leadRoleBriefed"),
            Some(true.into())
        );
        raw["roleBriefed"] = true.into();
        let legacy: Record = serde_json::from_value(raw).unwrap();
        assert!(!legacy.role_briefed);
        assert!(legacy.briefing_backup.is_none());
        let legacy_dir = dir.join("legacy");
        std::fs::create_dir_all(&legacy_dir).unwrap();
        let mut legacy_record = legacy;
        legacy_record.metadata.project_id = "legacy".into();
        let legacy_preset: crate::model::TerminalSpec = serde_json::from_value(serde_json::json!({
            "id": "codex", "name": "Codex", "kind": "agent", "command": "codex", "adapter": "codex"
        }))
        .unwrap();
        let legacy_team = crate::orchestration::chat::initialize(
            &project_dir,
            "legacy",
            &legacy_dir,
            crate::orchestration::chat::Initialize {
                task: None,
                session_id: legacy_record.id.clone(),
                preset: legacy_preset,
                paused: true,
                checkpoint: crate::orchestration::chat::Checkpoint::default(),
                read_only_lead: false,
            },
            std::slice::from_ref(&legacy_record),
        )
        .unwrap();
        crate::orchestration::chat::deliver(
            &project_dir,
            "legacy",
            &legacy_team.id,
            std::slice::from_ref(&legacy_record),
            |_| Ok(serde_json::Value::Null),
        )
        .unwrap();
        let legacy_after = crate::orchestration::chat::list(&project_dir, "legacy")
            .unwrap()
            .pop()
            .unwrap();
        let legacy_handoff = legacy_after
            .messages
            .iter()
            .find(|m| m.text.contains("Patchbay coordination handoff"))
            .expect("legacy handoff queued");
        assert!(legacy_handoff.text.contains("### How you work"));
        assert!(
            !legacy_handoff
                .text
                .contains("standing instructions under `## Lead role`")
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn resume_preserves_one_off_launch_model() {
        let dir =
            std::env::temp_dir().join(format!("patchbay-model-resume-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let conv_id = uuid::Uuid::new_v4().to_string();
        let metadata: Metadata = serde_json::from_value(serde_json::json!({
            "projectId": "p", "projectName": "P", "projectRoot": dir, "componentId": "@task",
            "terminalId": "t", "name": "Claude", "kind": "agent", "adapter": "claude",
            "command": "claude --model claude-opus-4-6", "model": "claude-opus-4-6",
            "conversationId": conv_id
        }))
        .unwrap();
        let claude_config = dir.join("claude-config");
        let history_dir = claude_config.join("projects/fixture");
        std::fs::create_dir_all(&history_dir).unwrap();
        std::fs::write(history_dir.join(format!("{conv_id}.jsonl")), "{}\n").unwrap();
        let fake_claude = dir.join("claude");
        std::fs::write(&fake_claude, "#!/bin/sh\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&fake_claude, std::fs::Permissions::from_mode(0o700)).unwrap();
        }
        let mut spec: SessionSpec = serde_json::from_value(serde_json::json!({
            "id": "s", "command": "claude --model claude-opus-4-6", "cwd": dir,
            "env": {"CLAUDE_CONFIG_DIR": claude_config, "PATH": dir},
            "ready_when": "", "service": false, "notice": null, "dirs": []
        }))
        .unwrap();
        let launch_command = spec.command.clone();
        let mut meta = metadata;
        let _ = use_current_settings(&mut meta, &mut spec, None);
        assert_eq!(meta.model.as_deref(), Some("claude-opus-4-6"));
        let prepared = prepare_resume(&meta, &mut spec, &launch_command).unwrap();
        assert!(
            prepared.command.contains("--model claude-opus-4-6"),
            "{}",
            prepared.command
        );
        std::fs::remove_dir_all(dir).unwrap();
    }
}
