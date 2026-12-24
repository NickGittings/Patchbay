//! What a running session is doing, beyond "the process is alive": whether an
//! agent is working, waiting for input or done, and whether a service is
//! listening. [`crate::pty::PtyManager`] owns one [`Tracker`] per session.
//!
//! Agents report through a status file named by `PATCHBAY_STATUS_FILE`: the
//! first line is a state word (`working`, `needs-input`, `notify`, `review`,
//! `idle`), optionally followed by JSON (a Claude Code hook's stdin). Any tool
//! can write it. Services are recognised from their output: the first local URL
//! they print, or the terminal's `readyWhen` text.

use crate::agent_hooks::hook_event;
use serde::{Deserialize, Serialize};
use std::net::{SocketAddr, TcpStream};
use std::time::{Duration, SystemTime};

/// Env var naming the file a session may write its agent state to.
pub const STATUS_ENV: &str = "PATCHBAY_STATUS_FILE";

/// Output within this window counts as activity.
const ACTIVE_MS: u64 = 1500;
/// Output this soon after input is taken as its echo, not activity.
const ECHO_MS: u64 = 300;
/// Give automatic reviewers time to answer before showing a permission prompt.
const APPROVAL_QUIET_MS: u64 = 3_000;
/// An Antigravity command or write that hasn't finished, with its terminal this quiet,
/// is taken to wait on a confirmation Antigravity sends no hook for. Its commands go to
/// the background after at most 10 seconds and finish their tool call then.
const TERMINAL_CONFIRM_QUIET_MS: u64 = 15_000;
/// Maximum number of concurrent Antigravity tool calls tracked for terminal confirmation.
const TERMINAL_WAIT_LIMIT: usize = 64;
/// The input wait shown for such a confirmation.
const TERMINAL_CONFIRM_MESSAGE: &str = "Antigravity may be waiting for approval in its terminal";
/// A reported `working` with no output for this long is treated as idle: an
/// interrupted agent may never report that it stopped, while a working one
/// keeps animating.
const STALE_WORKING_MS: u64 = 15_000;
/// How long a turn's background work is waited on. A dev server or watcher never finishes and
/// nothing in the report tells it from work that will, so afterwards the turn reads as ended.
const BACKGROUND_WAIT_MS: u64 = 30 * 60 * 1000;
/// After Chat's interrupt, a tool the turn starts later than this shows the turn went on.
const INTERRUPT_START_GRACE_MS: u64 = 500;
/// How long a tool that was running when Chat interrupted may take to report its end.
const INTERRUPT_SETTLE_MS: u64 = 3_000;
/// Between health probes of a service's port.
pub const PROBE_INTERVAL_MS: u64 = 5_000;
/// Consecutive failed probes before a service is shown as unreachable.
const PROBE_FAILURES: u32 = 2;
/// Longest line kept while scanning output.
const LINE_LIMIT: usize = 2048;
/// Longest prompt or message kept from a report.
const DETAIL_LIMIT: usize = 200;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AgentState {
    /// Busy with a prompt.
    Working,
    /// Blocked on the user, e.g. a permission prompt.
    NeedsInput,
    /// Finished its turn; its work is ready to look at.
    Review,
    /// Waiting for a prompt.
    Idle,
    /// Provider conversation ended; the PTY may still be alive.
    Ended,
}

/// An accepted final assistant message (or failed turn error) for one process generation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Reply {
    pub sequence: u64,
    pub at_ms: u64,
    pub turn: Option<String>,
    pub text: String,
    /// Whether the turn ended in a provider error rather than an assistant reply.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub failed: bool,
}

/// What a tool does, for grouping a turn's steps. Mirrored in desktop `types.ts`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ActivityKind {
    Explore,
    Edit,
    Command,
    Task,
    Other,
}

impl ActivityKind {
    /// Classify a canonical tool name (providers' names are canonicalized by the hooks).
    #[must_use]
    pub fn of(tool: &str) -> Self {
        match tool {
            "Read" | "Grep" | "Glob" | "LS" | "WebFetch" | "WebSearch" => Self::Explore,
            "Edit" | "Write" | "MultiEdit" | "NotebookEdit" => Self::Edit,
            "Bash" => Self::Command,
            "Task" | "Agent" => Self::Task,
            _ => Self::Other,
        }
    }
}

/// Accepted tool activity for one process generation. Mirrored in desktop `types.ts`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Activity {
    pub sequence: u64,
    pub at_ms: u64,
    pub tool: String,
    pub kind: ActivityKind,
    pub file_target: bool,
    pub target: Option<String>,
    pub turn: Option<String>,
}

impl<'de> Deserialize<'de> for Activity {
    /// Older journals and snapshots carry no `kind`: classify their tool.
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Wire {
            sequence: u64,
            at_ms: u64,
            tool: String,
            #[serde(default)]
            kind: Option<ActivityKind>,
            #[serde(default)]
            file_target: bool,
            target: Option<String>,
            turn: Option<String>,
        }
        let wire = Wire::deserialize(d)?;
        Ok(Self {
            kind: wire.kind.unwrap_or_else(|| ActivityKind::of(&wire.tool)),
            sequence: wire.sequence,
            at_ms: wire.at_ms,
            tool: wire.tool,
            file_target: wire.file_target,
            target: wire.target,
            turn: wire.turn,
        })
    }
}

/// Where a step of the agent's own plan stands.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PlanStatus {
    Pending,
    InProgress,
    Completed,
}

/// One step of the agent's plan (Claude `TodoWrite`, Codex `update_plan`). Mirrored in `types.ts`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanStep {
    pub text: String,
    /// What the step reads as while in progress (Claude's `activeForm`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active: Option<String>,
    pub status: PlanStatus,
}

/// Tool counts of one turn, by kind. Never capped, unlike the retained activity.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct ActivityCounts {
    pub explore: u32,
    pub edit: u32,
    pub command: u32,
    pub task: u32,
    pub other: u32,
}

impl ActivityCounts {
    fn add(&mut self, kind: ActivityKind) {
        let count = match kind {
            ActivityKind::Explore => &mut self.explore,
            ActivityKind::Edit => &mut self.edit,
            ActivityKind::Command => &mut self.command,
            ActivityKind::Task => &mut self.task,
            ActivityKind::Other => &mut self.other,
        };
        *count = count.saturating_add(1);
    }
}

/// A turn's progress: every accepted tool by kind, failures and the agent's latest plan.
/// Mirrored in desktop `types.ts`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnProgress {
    pub turn: Option<String>,
    #[serde(default)]
    pub counts: ActivityCounts,
    #[serde(default)]
    pub failed: u32,
    #[serde(default)]
    pub plan: Option<Vec<PlanStep>>,
}

/// Turns whose progress a generation retains, matching its reply window.
pub const PROGRESS_TURNS: usize = 20;
/// Tool events whose activity a generation retains.
pub const ACTIVITY_LIMIT: usize = 50;

/// The agent's latest self-reported state.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentReport {
    pub state: AgentState,
    /// When it entered `state`, in Unix milliseconds.
    pub since_ms: u64,
    /// Why it needs input, or why a turn failed.
    pub message: Option<String>,
    /// The prompt it is working on, or last worked on.
    pub prompt: Option<String>,
    /// Confirmed by a native provider hook; absent for legacy reports.
    pub provider: Option<crate::adapters::Adapter>,
    pub conversation_id: Option<String>,
    pub turn_id: Option<String>,
    #[serde(default)]
    pub authoritative: bool,
    /// A Codex permission request still within its automatic-review grace: the
    /// state reads `working`, but an approval dialog may be on screen.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub approval_pending: bool,
    /// Every question of the provider's question tool while it waits for the answer.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub questions: Option<Vec<crate::agent_hooks::UserQuestion>>,
    /// When a usage or rate limit ended the current turn; cleared by the next turn.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit_stopped_ms: Option<u64>,
    /// The turn ended with background work still running, which wakes the agent when it
    /// finishes: a missing result isn't a failure yet. The prompt is ready meanwhile.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub background_work: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionStatus {
    #[serde(default)]
    pub context: crate::agent_context::AgentContext,
    /// Last output that wasn't an echo of input, in Unix milliseconds.
    pub last_output_ms: Option<u64>,
    /// Whether it produced output in the last moment.
    pub active: bool,
    /// Set once the session reports through its status file.
    pub agent: Option<AgentReport>,
    /// The first local URL it printed.
    pub url: Option<String>,
    /// It printed a local URL or its `readyWhen` text.
    pub ready: bool,
    /// Whether the URL's port accepts connections; unknown until probed.
    pub healthy: Option<bool>,
    /// The user asked it to stop, so a non-zero exit isn't a failure.
    pub stopped: bool,
    /// When a window last showed it to the user, in Unix milliseconds.
    pub seen_ms: Option<u64>,
    /// The provider refused the model it was launched with, in the provider's words; cleared
    /// by the next turn.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_rejected: Option<String>,
}

impl SessionStatus {
    /// Equal apart from `last_output_ms`, which changes with every chunk.
    fn same_as(&self, other: &Self) -> bool {
        Self {
            last_output_ms: other.last_output_ms,
            ..self.clone()
        } == *other
    }
}

/// One parsed status file.
#[derive(Debug, PartialEq, Eq)]
struct Report {
    state: AgentState,
    message: Option<String>,
    prompt: Option<String>,
}

fn truncate(text: &str) -> Option<String> {
    let text = text.trim();
    if text.is_empty() {
        return None;
    }
    let first = text.lines().next().unwrap_or_default();
    let mut out: String = first.chars().take(DETAIL_LIMIT).collect();
    if out.len() < text.len() {
        out.push('…');
    }
    Some(out)
}

/// `None` for an unknown word or a notification that doesn't need the user.
fn parse_report(text: &str) -> Option<Report> {
    let (word, rest) = text.split_once('\n').unwrap_or((text, ""));
    let json: serde_json::Value = serde_json::from_str(rest).unwrap_or_default();
    let field = |name: &str| json.get(name).and_then(|v| v.as_str()).and_then(truncate);
    let state = match word.trim() {
        "working" => AgentState::Working,
        "needs-input" => AgentState::NeedsInput,
        // Claude Code also notifies after a minute of idling at its prompt,
        // which isn't something it needs from the user.
        "notify" => match field("notification_type").as_deref() {
            Some("idle_prompt" | "auth_success") => return None,
            _ => AgentState::NeedsInput,
        },
        "review" => AgentState::Review,
        "idle" => AgentState::Idle,
        _ => return None,
    };
    Some(Report {
        state,
        message: field("message"),
        prompt: field("prompt"),
    })
}

/// Strips terminal escapes from output and yields complete lines, across chunks.
#[derive(Default)]
struct LineScanner {
    escape: Escape,
    line: Vec<u8>,
}

#[derive(Default, Clone, Copy)]
enum Escape {
    #[default]
    None,
    Esc,
    EscIntermediate,
    Csi,
    Osc,
    String,
    StringEsc,
}

impl Escape {
    /// Yield bytes outside terminal controls, retaining partial escapes across chunks.
    fn feed(&mut self, b: u8) -> Option<u8> {
        if matches!(self, Self::StringEsc) {
            if b == b'\\' {
                *self = Self::None;
                return None;
            }
            // ESC cancels an unterminated control string and starts a new escape.
            *self = Self::Esc;
            return self.feed(b);
        }
        // Non-ASCII bytes cannot belong to a short escape. Recover before
        // consuming the first UTF-8 byte, including when ESC arrived separately.
        if matches!(self, Self::Esc | Self::EscIntermediate) && b >= 0x80 {
            *self = Self::None;
        }
        let plain = matches!(self, Self::None) && b != 0x1b;
        *self = match (*self, b) {
            (_, 0x18 | 0x1a) => Self::None, // CAN / SUB cancel a control sequence.
            (Self::Osc | Self::String, 0x1b) => Self::StringEsc,
            (_, 0x1b) => Self::Esc,
            (Self::None, _) => Self::None,
            (Self::Esc, b'[') => Self::Csi,
            (Self::Esc, b']') => Self::Osc,
            (Self::Esc, b'P' | b'X' | b'^' | b'_') => Self::String,
            (Self::Esc | Self::EscIntermediate, 0x20..=0x2f) => Self::EscIntermediate,
            (Self::Esc | Self::EscIntermediate, 0x30..=0x7e) | (Self::Csi, 0x40..=0x7e) => {
                Self::None
            }
            (Self::Osc, 0x07) => Self::None,
            _ => *self,
        };
        plain.then_some(b)
    }
}

impl LineScanner {
    /// Parse once for both text activity and optional service line detection.
    fn feed(&mut self, data: &[u8], scan_lines: bool, mut on_line: impl FnMut(&str)) -> bool {
        let mut text = false;
        for &b in data {
            let Some(b) = self.escape.feed(b) else {
                continue;
            };
            text |= b >= 0x20 && b != 0x7f;
            if !scan_lines {
                continue;
            }
            match b {
                b'\n' | b'\r' => {
                    if !self.line.is_empty() {
                        on_line(&String::from_utf8_lossy(&self.line));
                        self.line.clear();
                    }
                }
                b if (b >= 0x20 && b != 0x7f || b == b'\t') && self.line.len() < LINE_LIMIT => {
                    self.line.push(b);
                }
                _ => {}
            }
        }
        text
    }
}

const LOCAL_HOSTS: [&str; 5] = ["localhost", "127.0.0.1", "0.0.0.0", "[::1]", "[::]"];

/// The first local URL in a line, with wildcard hosts shown as `localhost`,
/// and its port.
fn find_local_url(line: &str) -> Option<(String, u16)> {
    let lower = line.to_ascii_lowercase();
    for (start, _) in lower.match_indices(['l', '1', '0', '[']) {
        let Some(host) = LOCAL_HOSTS.iter().find(|h| lower[start..].starts_with(*h)) else {
            continue;
        };
        let before = &lower[..start];
        // Only web URLs, or a bare `host:port` that isn't part of a longer
        // name, path or other scheme (`postgres://localhost:5432`).
        let scheme = if before.ends_with("https://") {
            "https"
        } else if before.ends_with("http://")
            || before
                .chars()
                .next_back()
                .is_none_or(|c| !c.is_ascii_alphanumeric() && !matches!(c, '.' | '/' | ':' | '@'))
        {
            "http"
        } else {
            continue;
        };
        let after = &line[start + host.len()..];
        let Some(rest) = after.strip_prefix(':') else {
            continue;
        };
        let digits: String = rest.chars().take_while(char::is_ascii_digit).collect();
        let Ok(port) = digits.parse::<u16>() else {
            continue;
        };
        if port == 0 {
            continue;
        }
        let path: String = rest[digits.len()..]
            .chars()
            .take_while(|c| c.is_ascii_graphic() && !matches!(c, '"' | '\'' | ')' | '>' | ','))
            .collect();
        // Sentence punctuation after the URL isn't part of it.
        let path = path.trim_end_matches(['.', ',', ';', ':', '!', '?', ']', '}']);
        if path.chars().next().is_some_and(|c| c != '/') {
            continue;
        }
        let shown = match *host {
            "0.0.0.0" | "[::]" => "localhost",
            h => h,
        };
        return Some((format!("{scheme}://{shown}:{port}{path}"), port));
    }
    None
}

/// Whether anything is listening on a local port.
#[must_use]
pub fn probe(port: u16) -> bool {
    let timeout = Duration::from_millis(500);
    [
        SocketAddr::from(([127, 0, 0, 1], port)),
        SocketAddr::from((std::net::Ipv6Addr::LOCALHOST, port)),
    ]
    .iter()
    .any(|addr| TcpStream::connect_timeout(addr, timeout).is_ok())
}

/// Whether a line is a container's log as `docker compose up` or `logs` prints
/// it: `web-1  | …` (or Compose v1's `web_1  | …`).
fn is_container_log(line: &str) -> bool {
    let Some((name, _)) = line.split_once('|') else {
        return false;
    };
    let name = name.trim_end();
    let Some((service, replica)) = name.rsplit_once(['-', '_']) else {
        return false;
    };
    // A service name has a letter, so a bare date (`2024-12-09 | …`) isn't one.
    service.chars().any(|c| c.is_ascii_alphabetic())
        && !replica.is_empty()
        && replica.chars().all(|c| c.is_ascii_digit())
        && service
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
}

/// Whether a line announces someone else's address rather than the service's
/// own: a proxy target, a database it connects to, or a connection error.
fn mentions_other_address(line: &str) -> bool {
    let lower = line.to_lowercase();
    [
        "proxy",
        "->",
        "=>",
        "error",
        "refused",
        "failed",
        "connecting to",
        "connected to",
        "database",
    ]
    .iter()
    .any(|word| lower.contains(word))
}

/// What input means for an agent's state: Esc or Ctrl+C interrupts it
/// (`Idle`); a key press or Enter answers a prompt (`Working`); an escape
/// sequence such as a focus report or an arrow key means nothing.
fn input_effect(data: &[u8]) -> Option<AgentState> {
    if data == [0x1b] || data.contains(&0x03) {
        Some(AgentState::Idle)
    } else if data.first() != Some(&0x1b)
        && data.iter().any(|&b| b == b'\r' || (b >= 0x20 && b != 0x7f))
    {
        Some(AgentState::Working)
    } else {
        None
    }
}

/// A status file's modification time and length, which tell one write from
/// another.
pub type Stamp = (SystemTime, u64);

#[derive(Debug, PartialEq, Eq)]
struct PendingApproval {
    requested_ms: u64,
    message: Option<String>,
}

/// Mouse and focus reports the terminal sends on its own. They are never echoed.
fn is_terminal_report(data: &[u8]) -> bool {
    [b"\x1b[<".as_slice(), b"\x1b[M", b"\x1b[I", b"\x1b[O"]
        .iter()
        .any(|prefix| data.starts_with(prefix))
}

/// Moves a state on after input that resolves it: answering a prompt resumes
/// the agent, and an interrupt stops it. Returns whether it changed.
fn resolve(state: &mut AgentState, message: &mut Option<String>, effect: AgentState) -> bool {
    let resolves = match effect {
        AgentState::Working => *state == AgentState::NeedsInput,
        AgentState::Idle => matches!(*state, AgentState::NeedsInput | AgentState::Working),
        _ => false,
    };
    if resolves {
        *state = effect;
        *message = None;
    }
    resolves
}

pub(crate) fn unix_ms(time: SystemTime) -> u64 {
    time.duration_since(SystemTime::UNIX_EPOCH)
        .ok()
        .and_then(|d| u64::try_from(d.as_millis()).ok())
        .unwrap_or(0)
}

/// Readiness of this process's internal chat bootstrap turn.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ChatStartup {
    Pending,
    Ready,
}

/// How long a resumed `OpenCode` conversation's start waits for its prompt to appear.
const INPUT_WAIT_MS: u64 = 10_000;

/// A resumed `OpenCode` conversation reports its start while its screen is still loading, and
/// drops anything typed until then. Its first visible cursor is its prompt taking focus, so the
/// start is held until that, or else [`INPUT_WAIT_MS`].
#[derive(Default)]
struct InputWait {
    /// Output since the last chunk that may hold the start of a sequence.
    tail: Vec<u8>,
    /// `OpenCode` took over the screen; a shell's own cursor changes come before.
    full_screen: bool,
    held: Option<(crate::agent_hooks::HookEvent, u64)>,
}

impl InputWait {
    /// Whether the prompt is ready once `data` was drawn.
    fn feed(&mut self, data: &[u8]) -> bool {
        const FULL_SCREEN: &[u8] = b"\x1b[?1049h";
        const CURSOR: &[u8] = b"\x1b[?25h";
        let mut text = std::mem::take(&mut self.tail);
        text.extend(data);
        let mut from = 0;
        if !self.full_screen {
            let Some(at) = find(&text, FULL_SCREEN) else {
                self.tail = text.split_off(text.len().saturating_sub(FULL_SCREEN.len() - 1));
                return false;
            };
            self.full_screen = true;
            from = at;
        }
        if find(&text[from..], CURSOR).is_some() {
            return true;
        }
        self.tail = text.split_off(text.len().saturating_sub(CURSOR.len() - 1).max(from));
        false
    }
}

fn find(text: &[u8], sequence: &[u8]) -> Option<usize> {
    text.windows(sequence.len()).position(|w| w == sequence)
}

/// Status of one session incarnation.
#[derive(Default)]
pub struct Tracker {
    /// Set until a resumed `OpenCode` conversation's prompt is ready.
    input_wait: Option<InputWait>,
    chat_startup: Option<ChatStartup>,
    /// Look for a local URL or `ready_when` (task terminals only).
    service: bool,
    ready_when: String,
    /// The model named in the launch command, which a rejection must name too.
    model: Option<String>,
    lines: LineScanner,
    last_input_ms: Option<u64>,
    /// The last input that answered or interrupted the agent, and its effect.
    resolved: Option<(u64, AgentState)>,
    port: Option<u16>,
    /// `status.url` came from a container's log line (`is_container_log`), so an
    /// address the command prints itself replaces it.
    container_url: bool,
    probing: bool,
    next_probe_ms: u64,
    failures: u32,
    report: Option<AgentReport>,
    /// PermissionRequest may be answered by an automatic reviewer, not the user.
    approval_pending: Option<PendingApproval>,
    /// Outstanding Antigravity commands or writes that may stop on a confirmation
    /// in the terminal, tracked by `tool_call_id` until each call ends or the user types.
    terminal_waits: Vec<(Option<String>, u64)>,
    /// Text activity excludes cursor redraws and Codex's blinking OSC window title,
    /// which continue even while a real approval dialog waits for input.
    last_text_output_ms: Option<u64>,
    session_identity: Option<(String, u64)>,
    hook_sequence: u64,
    activity: std::collections::VecDeque<Activity>,
    pending_activity: Vec<Activity>,
    progress: std::collections::VecDeque<TurnProgress>,
    /// Progress entries changed since the last event delivery.
    pending_progress: Vec<TurnProgress>,
    replies: std::collections::VecDeque<Reply>,
    /// Accepted replies not yet delivered, each with the sequence of the reply before it.
    pending_replies: Vec<(Option<u64>, Reply)>,
    hook_conversation: Option<String>,
    hook_turn: Option<String>,
    /// When the current turn's prompt was accepted; older transcript events can't end it.
    turn_started_ms: Option<u64>,
    conversation_boundary_ms: u64,
    retired_turns: std::collections::HashSet<String>,
    retired_conversations: std::collections::HashSet<String>,
    turn_closed: bool,
    /// When Chat's interrupt closed the current turn, until a hook shows whether it held.
    interrupted_ms: Option<u64>,
    /// Whether the current turn reported anything after its prompt.
    turn_progressed: bool,
    /// The status file write `report` came from.
    report_stamp: Option<Stamp>,
    /// When the agent last reported or was resumed, in Unix milliseconds.
    heard_ms: u64,
    status: SessionStatus,
    emitted: SessionStatus,
}

impl Tracker {
    #[must_use]
    pub fn with_chat_startup(mut self, bootstrap: bool) -> Self {
        self.chat_startup = bootstrap.then_some(ChatStartup::Pending);
        self
    }

    /// Hold the start this run reports until its prompt accepts input.
    #[must_use]
    pub fn with_input_wait(mut self, wait: bool) -> Self {
        self.input_wait = wait.then(InputWait::default);
        self
    }

    #[must_use]
    pub fn chat_startup(&self) -> Option<ChatStartup> {
        self.chat_startup
    }
    /// With `service`, output is scanned for a local URL and for `ready_when`,
    /// matched case-insensitively against lines (empty matches nothing).
    #[must_use]
    pub fn new(ready_when: &str, service: bool) -> Self {
        Self {
            service,
            ready_when: ready_when.trim().to_lowercase(),
            ..Self::default()
        }
    }

    /// Bind authoritative hooks to this process incarnation.
    #[must_use]
    pub fn with_identity(mut self, session: &str, generation: u64) -> Self {
        self.session_identity = Some((session.into(), generation));
        self
    }

    /// Watch for the provider refusing the model this process was launched with.
    #[must_use]
    pub fn with_model(mut self, model: Option<String>) -> Self {
        self.model = model;
        self
    }

    /// Record `text` when it says the provider refused the launched model.
    fn reject_model(&mut self, text: &str, confirmed: bool) -> bool {
        let rejected = self
            .model
            .as_deref()
            .and_then(|model| crate::adapters::model_rejection(text, model, confirmed));
        let found = rejected.is_some();
        if found {
            self.status.model_rejected = rejected;
        }
        found
    }

    /// Accept telemetry only for this generation's established conversation.
    pub fn on_context(&mut self, observation: crate::agent_context::Observation) {
        if self.session_identity.as_ref() != Some(&(observation.session, observation.generation))
            || self
                .hook_conversation
                .as_ref()
                .is_some_and(|c| c != &observation.conversation)
            || observation
                .context
                .observed_ms
                .is_none_or(|at| at < self.conversation_boundary_ms)
            || observation.context.observed_ms < self.status.context.observed_ms
        {
            return;
        }
        self.hook_conversation
            .get_or_insert(observation.conversation);
        let context = &mut self.status.context;
        if observation.context.compaction == crate::agent_context::Compaction::Unknown {
            context.used_tokens = observation.context.used_tokens;
            context.window_tokens = observation.context.window_tokens;
            context.used_percent = observation.context.used_percent;
            context.observed_ms = observation.context.observed_ms;
        }
        if observation.context.compaction != crate::agent_context::Compaction::Unknown {
            context.compaction = observation.context.compaction;
        }
        if observation.context.last_compaction_ms.is_some() {
            context.last_compaction_ms = observation.context.last_compaction_ms;
        }
    }

    /// End the current turn on a usage limit or rejected model read from the provider's
    /// transcript; other errors leave it to the provider's hooks. Replayed history predates the
    /// turn's prompt, and a provider's late `Stop` is rejected once it closes.
    pub fn on_failed_turn(
        &mut self,
        conversation: &str,
        stop: &crate::agent_context::FailedTurn,
        now: u64,
    ) {
        if self.hook_conversation.as_deref() != Some(conversation)
            || self.turn_started_ms.is_none_or(|at| stop.at_ms < at)
            || stop
                .turn
                .as_ref()
                .is_some_and(|turn| self.retired_turns.contains(turn))
        {
            return;
        }
        if self
            .report
            .as_ref()
            .is_none_or(|r| r.conversation_id.as_deref() != Some(conversation))
            || !(stop.limit || self.reject_model(&stop.message, stop.model_not_found))
        {
            return;
        }
        let Some(report) = self.report.as_mut() else {
            return;
        };
        report.state = AgentState::Idle;
        report.since_ms = now;
        report.message = None;
        report.questions = None;
        report.authoritative = true;
        report.approval_pending = false;
        report.background_work = false;
        report.limit_stopped_ms = stop.limit.then_some(stop.at_ms);
        self.approval_pending = None;
        self.terminal_waits.clear();
        self.interrupted_ms = None;
        self.resolved = None;
        self.turn_closed = true;
        self.heard_ms = now;
    }

    #[must_use]
    pub fn conversation(&self) -> Option<&str> {
        self.hook_conversation.as_deref()
    }

    /// Retained accepted activity, oldest first.
    #[must_use]
    pub fn activity(&self) -> Vec<Activity> {
        self.activity.iter().cloned().collect()
    }

    /// Activity accepted since the last event delivery.
    pub fn drain_activity(&mut self) -> Vec<Activity> {
        std::mem::take(&mut self.pending_activity)
    }

    /// Retained per-turn progress, oldest first.
    #[must_use]
    pub fn progress(&self) -> Vec<TurnProgress> {
        self.progress.iter().cloned().collect()
    }

    /// Progress entries changed since the last event delivery, each in its latest form once.
    pub fn drain_progress(&mut self) -> Vec<TurnProgress> {
        std::mem::take(&mut self.pending_progress)
    }

    /// Update the progress entry of `turn`, starting one (and dropping the oldest past
    /// [`PROGRESS_TURNS`]) when it has none, and queue it for delivery.
    fn update_progress(&mut self, turn: Option<&String>, change: impl FnOnce(&mut TurnProgress)) {
        let index = if let Some(index) = self.progress.iter().rposition(|p| p.turn.as_ref() == turn)
        {
            index
        } else {
            self.progress.push_back(TurnProgress {
                turn: turn.cloned(),
                ..TurnProgress::default()
            });
            if self.progress.len() > PROGRESS_TURNS {
                self.progress.pop_front();
            }
            self.progress.len() - 1
        };
        let entry = &mut self.progress[index];
        change(entry);
        let entry = entry.clone();
        self.pending_progress.retain(|p| p.turn != entry.turn);
        self.pending_progress.push(entry);
    }

    /// Retained replies, oldest first.
    #[must_use]
    pub fn replies(&self) -> Vec<Reply> {
        self.replies.iter().cloned().collect()
    }

    /// Latest retained reply identity without copying reply text.
    #[must_use]
    pub fn last_reply(&self) -> Option<u64> {
        self.replies.back().map(|reply| reply.sequence)
    }

    /// Replies accepted since the last event delivery, each with the sequence of the reply this
    /// run accepted before it (`None` for its first), so a consumer can tell it missed none.
    pub fn drain_replies(&mut self) -> Vec<(Option<u64>, Reply)> {
        std::mem::take(&mut self.pending_replies)
    }

    /// Consume a native provider event. Unknown sessions, retired conversations/turns,
    /// late sequence numbers, and progress after completion cannot change status.
    pub fn on_hook(&mut self, event: crate::agent_hooks::HookEvent, now: u64) {
        if let Some(wait) = &mut self.input_wait {
            if wait.held.is_none() && event.event == hook_event::SESSION_START {
                wait.held = Some((event, now));
                return;
            }
            // A turn means the prompt works.
            self.input_ready(now);
        }
        self.accept_hook(event, now);
    }

    /// The prompt accepts input: let go of the start held for it.
    fn input_ready(&mut self, now: u64) {
        if let Some((start, _)) = self.input_wait.take().and_then(|wait| wait.held) {
            self.accept_hook(start, now);
        }
    }

    fn accept_hook(&mut self, event: crate::agent_hooks::HookEvent, now: u64) {
        if self
            .session_identity
            .as_ref()
            .is_none_or(|(session, generation)| {
                session != &event.session || *generation != event.generation
            })
            || event.sequence <= self.hook_sequence
            // Resuming an earlier conversation starts it again.
            || (event.event != hook_event::SESSION_START
                && self.retired_conversations.contains(&event.conversation))
        {
            return;
        }
        self.hook_sequence = event.sequence;
        if self.hook_conversation.as_ref() != Some(&event.conversation) {
            // A fresh start in another conversation is a nested run (`claude -p`, `codex exec`
            // started from this terminal), which inherits the reporting environment.
            if self.hook_conversation.is_some()
                && (event.event != hook_event::SESSION_START
                    || matches!(event.source.as_deref(), Some("startup" | "compact")))
            {
                return;
            }
            self.retired_conversations.remove(&event.conversation);
            if let Some(previous) = self.hook_conversation.replace(event.conversation.clone()) {
                self.retired_conversations.insert(previous);
                // The last conversation's report and prompt don't carry into this one, even
                // when its start names no source (Antigravity's `/clear`).
                self.report = None;
                self.resolved = None;
            }
            if let Some(turn) = self.hook_turn.take() {
                self.retired_turns.insert(turn);
            }
            self.turn_started_ms = None;
            self.status.context = Default::default();
            self.conversation_boundary_ms = event.at_ms;
            self.approval_pending = None;
            self.terminal_waits.clear();
            // Retain retired turn identities even when a provider reuses a conversation.

            self.turn_closed = false;
            self.interrupted_ms = None;
            self.turn_progressed = false;
        }
        if event.event == hook_event::SESSION_START
            && event.source.as_deref() == Some("startup")
            && self.report.is_some()
        {
            return;
        }
        if matches!(
            event.event.as_str(),
            hook_event::PRE_COMPACT | hook_event::POST_COMPACT
        ) {
            if event.at_ms < self.conversation_boundary_ms
                || event
                    .turn
                    .as_ref()
                    .is_some_and(|t| self.retired_turns.contains(t))
            {
                return;
            }
            self.status.context.compaction = if event.event == hook_event::PRE_COMPACT {
                crate::agent_context::Compaction::Compacting
            } else {
                self.status.context.last_compaction_ms = Some(event.at_ms);
                crate::agent_context::Compaction::Idle
            };
            return;
        }
        // A provider that reports prompts without turn identity cannot establish
        // reliable progress. Retain Active/Quiet instead of its startup Idle state.
        if event.event == hook_event::USER_PROMPT_SUBMIT && event.turn.is_none() {
            self.status.model_rejected = None;
            self.report = None;
            self.approval_pending = None;
            self.terminal_waits.clear();
            self.turn_started_ms = None;
            if let Some(turn) = self.hook_turn.take() {
                self.retired_turns.insert(turn);
            }
            return;
        }
        if let Some(turn) = &event.turn
            && !matches!(
                event.event.as_str(),
                hook_event::SESSION_START | hook_event::SESSION_END
            )
        {
            if self.retired_turns.contains(turn) {
                return;
            }
            if event.event == hook_event::USER_PROMPT_SUBMIT {
                if self.hook_turn.as_ref() == Some(turn) {
                    return;
                }
                if let Some(previous) = self.hook_turn.replace(turn.clone())
                    && previous != *turn
                {
                    self.retired_turns.insert(previous);
                }
                self.status.model_rejected = None;
                self.turn_started_ms = Some(event.at_ms);
                self.turn_closed = false;
                self.interrupted_ms = None;
                self.turn_progressed = false;
            } else if self.hook_turn.as_ref() != Some(turn) {
                return;
            } else if self.turn_closed {
                if !self.outlived_interrupt(&event) {
                    return;
                }
                // Esc only closed provider UI: the turn it was meant to end is still going.
                self.turn_closed = false;
                self.interrupted_ms = None;
                self.resolved = None;
            }
            if event.event != hook_event::USER_PROMPT_SUBMIT {
                self.turn_progressed = true;
            }
        }
        if event.event == hook_event::SESSION_START {
            match event.source.as_deref() {
                Some("compact") => {
                    if event.at_ms < self.conversation_boundary_ms {
                        return;
                    }
                    self.status.context.compaction = crate::agent_context::Compaction::Idle;
                    self.status.context.last_compaction_ms = Some(event.at_ms);
                    return;
                }
                Some("clear" | "resume") => {
                    if let Some(turn) = self.hook_turn.take() {
                        self.retired_turns.insert(turn);
                    }
                    self.turn_started_ms = None;
                    self.turn_closed = false;
                    self.approval_pending = None;
                    self.terminal_waits.clear();
                    self.report = None;
                    self.resolved = None;
                    self.status.context = Default::default();
                    self.conversation_boundary_ms = event.at_ms;
                }
                // Preserve the conservative fallback for older reporters.
                _ if self
                    .report
                    .as_ref()
                    .is_some_and(|r| r.state == AgentState::Working)
                    && self.hook_turn.is_some() =>
                {
                    return;
                }
                _ => {}
            }
        }
        let state = match event.event.as_str() {
            hook_event::SESSION_START | hook_event::INTERRUPT | hook_event::STOP_FAILURE => {
                AgentState::Idle
            }
            hook_event::SESSION_END => AgentState::Ended,
            hook_event::PRE_TOOL_USE if event.tool.as_deref() == Some("AskUserQuestion") => {
                AgentState::NeedsInput
            }
            hook_event::USER_PROMPT_SUBMIT
            | hook_event::PRE_TOOL_USE
            | hook_event::POST_TOOL_USE
            | hook_event::POST_TOOL_USE_FAILURE => AgentState::Working,
            // Chat answered the approval: the turn goes on, whichever way it was decided.
            hook_event::PERMISSION_DECIDED => AgentState::Working,
            hook_event::PERMISSION_REQUEST | hook_event::NOTIFICATION => AgentState::NeedsInput,
            hook_event::STOP => AgentState::Review,
            _ => return,
        };
        if matches!(
            state,
            AgentState::Review | AgentState::Ended | AgentState::Idle
        ) && event.event != hook_event::SESSION_START
        {
            self.turn_closed = true;
        }
        // Input that interrupted after a hook started takes precedence over its delayed report.
        let state = if self
            .resolved
            .is_some_and(|(at, effect)| at >= event.at_ms && effect == AgentState::Idle)
            && matches!(
                state,
                AgentState::Working | AgentState::NeedsInput | AgentState::Review
            ) {
            self.turn_closed = true;
            AgentState::Idle
        } else {
            state
        };
        if event.event == hook_event::PRE_TOOL_USE
            && state == AgentState::Working
            && let Some(tool) = &event.tool
        {
            let kind = ActivityKind::of(tool);
            let activity = Activity {
                sequence: event.sequence,
                at_ms: event.at_ms,
                tool: tool.clone(),
                kind,
                file_target: event.file_target,
                target: event.target.clone(),
                turn: event.turn.clone(),
            };
            self.activity.push_back(activity.clone());
            if self.activity.len() > ACTIVITY_LIMIT {
                self.activity.pop_front();
            }
            self.pending_activity.push(activity);
            // Turnless providers' tools would all pile into one entry spanning every turn.
            if event.turn.is_some() {
                let plan = event.plan.clone();
                self.update_progress(event.turn.as_ref(), |progress| {
                    progress.counts.add(kind);
                    if plan.is_some() {
                        progress.plan = plan;
                    }
                });
            }
        }
        // A tool the user interrupted did not fail.
        if event.event == hook_event::POST_TOOL_USE_FAILURE
            && !event.interrupt
            && state == AgentState::Working
            && event.turn.is_some()
        {
            self.update_progress(event.turn.as_ref(), |progress| {
                progress.failed = progress.failed.saturating_add(1);
            });
        }
        // Only the accepted, successful end of a bootstrapped agent's turn releases startup. Earlier
        // guards reject stale generations, nested conversations and retired turns.
        // Keep this internal exchange in the terminal, out of chat reply history.
        let bootstrap = self.chat_startup == Some(ChatStartup::Pending);
        if bootstrap
            && event.event == hook_event::STOP
            && state == AgentState::Review
            && matches!(
                event.provider,
                crate::adapters::Adapter::Codex
                    | crate::adapters::Adapter::Antigravity
                    | crate::adapters::Adapter::OpenCode
            )
            && event.turn.is_some()
        {
            self.chat_startup = Some(ChatStartup::Ready);
        }
        let failure_text = (event.event == hook_event::STOP_FAILURE)
            .then(|| {
                event
                    .error
                    .as_deref()
                    .or(event.message.as_deref())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
            })
            .flatten();
        if !bootstrap
            && event.event == hook_event::STOP
            && state == AgentState::Review
            && let Some(text) = &event.reply
        {
            self.push_reply(Reply {
                sequence: event.sequence,
                at_ms: event.at_ms,
                turn: event.turn.clone(),
                text: text.clone(),
                failed: false,
            });
        } else if !bootstrap
            && event.event == hook_event::STOP_FAILURE
            && let Some(text) = &failure_text
        {
            self.push_reply(Reply {
                sequence: event.sequence,
                at_ms: event.at_ms,
                turn: event.turn.clone(),
                text: text.clone(),
                failed: true,
            });
        }
        let previous = self.report.take();
        let turn = if event.event == hook_event::SESSION_START
            && matches!(event.source.as_deref(), Some("clear" | "resume"))
        {
            None
        } else {
            event.turn.or_else(|| self.hook_turn.clone())
        };
        let same_turn = previous.as_ref().filter(|r| {
            r.conversation_id.as_ref() == Some(&event.conversation) && r.turn_id == turn
        });
        // Keep waiting across parallel tools until each command or write finishes.
        let confirmable_tool = event.tool.as_deref().is_some_and(|tool| {
            matches!(
                ActivityKind::of(tool),
                ActivityKind::Command | ActivityKind::Edit
            )
        });
        match event.event.as_str() {
            hook_event::PRE_TOOL_USE if state == AgentState::Working => {
                if event.provider == crate::adapters::Adapter::Antigravity && confirmable_tool {
                    self.track_terminal_wait(event.tool_call_id.clone(), event.at_ms);
                }
            }
            hook_event::PRE_TOOL_USE if state == AgentState::NeedsInput => {}
            hook_event::POST_TOOL_USE | hook_event::POST_TOOL_USE_FAILURE
                if state == AgentState::Working =>
            {
                if confirmable_tool {
                    self.clear_terminal_wait(event.tool_call_id.as_deref());
                }
            }
            hook_event::PERMISSION_REQUEST | hook_event::PERMISSION_DECIDED => {
                if let Some(id) = event.tool_call_id.as_deref() {
                    self.clear_terminal_wait(Some(id));
                } else {
                    self.terminal_waits.clear();
                }
            }
            _ => {
                self.terminal_waits.clear();
            }
        }
        // Codex may hand a request to its automatic reviewer; Claude sends the hook
        // only for a dialog it shows.
        let state = if event.event == hook_event::PERMISSION_REQUEST
            && state == AgentState::NeedsInput
            && event.provider == crate::adapters::Adapter::Codex
        {
            // Every accepted request is a new approval, even without a progress
            // hook between tools. Sequence checks above reject duplicate delivery.
            self.approval_pending = Some(PendingApproval {
                requested_ms: event.at_ms,
                message: event.message.clone(),
            });
            AgentState::Working
        } else {
            self.approval_pending = None;
            state
        };
        let same_report = same_turn.filter(|r| r.state == state);
        let since_ms = same_report.map_or(now, |r| r.since_ms);
        let (message, questions) = if state == AgentState::NeedsInput {
            // The menu's own notification in the same wait keeps the questions it shows.
            let questions = event
                .questions
                .or_else(|| same_report.and_then(|r| r.questions.clone()));
            (event.message, questions)
        } else if event.event == hook_event::STOP_FAILURE {
            (failure_text.as_deref().and_then(truncate), None)
        } else {
            (None, None)
        };
        if event.event == hook_event::STOP_FAILURE
            && let Some(error) = &event.error
        {
            self.reject_model(error, event.model_not_found);
        }
        let limit_stopped_ms = if event.event == hook_event::SESSION_END {
            // Stopping the agent must not hide that its turn ended at a limit.
            previous
                .as_ref()
                .filter(|r| r.conversation_id.as_ref() == Some(&event.conversation))
                .and_then(|r| r.limit_stopped_ms)
        } else {
            (event.event == hook_event::STOP_FAILURE && event.usage_limit).then_some(event.at_ms)
        };
        self.report = Some(AgentReport {
            state,
            since_ms,
            message,
            prompt: event.prompt.or_else(|| previous.and_then(|r| r.prompt)),
            provider: Some(event.provider),
            conversation_id: Some(event.conversation),
            turn_id: turn,
            authoritative: true,
            approval_pending: false,
            questions,
            limit_stopped_ms,
            background_work: event.event == hook_event::STOP
                && state == AgentState::Review
                && event.background_work,
        });
        self.heard_ms = now;
    }

    /// Answering a prompt that needs input resumes the agent (it reports again
    /// only once the approved step finishes); Esc or Ctrl+C stops it, which it
    /// never reports.
    pub fn on_input(&mut self, data: &[u8], now: u64) {
        // Mouse and focus reports must not hide spinner output arriving right after them.
        if !is_terminal_report(data) {
            self.last_input_ms = Some(now);
            // The user may be answering the confirmation; a hook tells what happened next.
            self.terminal_waits.clear();
        }
        let Some(effect) = input_effect(data) else {
            return;
        };
        let pending = self.approval_pending.take();
        if let Some(report) = self.report.as_mut().filter(|r| r.authoritative) {
            if !data.contains(&0x03) {
                // Answering a permission prompt resumes the agent, but the provider only
                // confirms that with its next hook (and a denial may never send one). Until
                // then the state is a guess, so it decays to idle like any unconfirmed one.
                if effect == AgentState::Working
                    && resolve(&mut report.state, &mut report.message, effect)
                {
                    report.questions = None;
                    report.since_ms = now;
                    report.authoritative = false;
                    self.heard_ms = now;
                    self.resolved = Some((now, effect));
                }
                // Typing during a pending request may answer its dialog, follow up, or
                // deny it without a hook, so the work it keeps is a guess that decays.
                if effect == AgentState::Working && pending.is_some() {
                    report.authoritative = false;
                    self.heard_ms = now;
                    self.resolved = Some((now, effect));
                }
                // Esc interrupts a turn or denies a prompt, and providers send no hook for
                // either. It may also just close provider UI, so it only makes the state a
                // guess: a denied prompt turns idle, and work decays to idle once quiet.
                if effect == AgentState::Idle
                    && matches!(report.state, AgentState::Working | AgentState::NeedsInput)
                {
                    if report.state == AgentState::NeedsInput || pending.is_some() {
                        report.state = AgentState::Idle;
                        report.message = None;
                        report.questions = None;
                        report.since_ms = now;
                    }
                    report.authoritative = false;
                    self.heard_ms = now;
                }
                return;
            }
            self.turn_closed = true;
        }
        self.resolved = Some((now, effect));
        if let Some(report) = &mut self.report
            && resolve(&mut report.state, &mut report.message, effect)
        {
            report.questions = None;
            report.since_ms = now;
            self.heard_ms = now;
        }
    }

    /// Whether an interrupted turn's hook shows the turn went on: an approval it asked for
    /// or a tool it started after the interrupt, or any report once a tool that was already
    /// running had time to finish. An approval gets no grace: reading ready over its dialog
    /// would let the next message's Enter answer it.
    fn outlived_interrupt(&self, event: &crate::agent_hooks::HookEvent) -> bool {
        self.interrupted_ms.is_some_and(|at| {
            let grace = match event.event.as_str() {
                hook_event::PERMISSION_REQUEST => 0,
                hook_event::PRE_TOOL_USE => INTERRUPT_START_GRACE_MS,
                _ => INTERRUPT_SETTLE_MS,
            };
            event.at_ms > at.saturating_add(grace)
        })
    }

    /// Whether Chat's interrupt can be confirmed: only agents whose hooks report in this run.
    #[must_use]
    pub fn interruptible(&self) -> bool {
        self.hook_conversation.is_some() && self.report.is_some()
    }

    /// Chat interrupted the turn for the user, and the Esc reached the process. A typed Esc
    /// may only close provider UI, so it leaves a guess; this is a deliberate end of the turn,
    /// after which the prompt is ready. The turn's hooks still in flight are ignored, and a
    /// later one reopens it (`outlived_interrupt`). Does nothing unless [`Self::interruptible`].
    /// Returns whether the provider may have put the interrupted prompt back in its input:
    /// Claude does when the turn had reported nothing yet.
    pub fn on_interrupt(&mut self, now: u64) -> bool {
        let reporting = self.hook_conversation.is_some();
        let Some(report) = self.report.as_mut().filter(|_| reporting) else {
            return false;
        };
        let restored = report.provider == Some(crate::adapters::Adapter::Claude)
            && report.state == AgentState::Working
            && !self.turn_closed
            && !self.turn_progressed;
        report.state = AgentState::Idle;
        report.message = None;
        report.questions = None;
        report.since_ms = now;
        report.authoritative = true;
        report.background_work = false;
        self.approval_pending = None;
        self.terminal_waits.clear();
        self.last_input_ms = Some(now);
        self.heard_ms = now;
        self.turn_closed = true;
        self.interrupted_ms = Some(now);
        self.resolved = Some((now, AgentState::Idle));
        restored
    }

    /// The user asked the process to stop.
    pub fn on_stop(&mut self) {
        self.status.stopped = true;
    }

    /// The process failed with `output` as the end of its plain text. A provider that refuses
    /// the model as it starts (Antigravity, a native Codex review) says so only there.
    pub fn on_failed_exit(&mut self, output: &[u8]) {
        let finished = self.replies.iter().any(|r| !r.failed)
            || self
                .report
                .as_ref()
                .is_some_and(|r| r.state == AgentState::Review);
        if self.model.is_none() || self.status.stopped || finished {
            return;
        }
        let mut lines = Vec::new();
        let mut scanner = LineScanner::default();
        // A trailing newline ends the last line.
        for part in [output, b"\n".as_slice()] {
            scanner.feed(part, true, |line| lines.push(line.to_owned()));
        }
        for line in lines {
            if self.reject_model(&line, false) {
                return;
            }
        }
    }

    /// Finalize unresolved work before publishing the PTY's exit. Later snapshots
    /// and seen updates must not promote a pending approval to NeedsInput.
    pub fn on_exit(&mut self, now: u64) {
        self.approval_pending = None;
        self.terminal_waits.clear();
        // Background work ends with the process.
        if let Some(report) = self.report.as_mut() {
            report.background_work = false;
        }
        if let Some(report) = self.report.as_mut().filter(|r| r.authoritative)
            && matches!(report.state, AgentState::Working | AgentState::NeedsInput)
        {
            report.state = AgentState::Ended;
            report.since_ms = now;
            report.message = None;
            report.questions = None;
        }
    }

    /// A window showed the session to the user.
    pub fn on_seen(&mut self, now: u64) {
        self.status.seen_ms = Some(now);
    }

    pub fn on_output(&mut self, data: &[u8], now: u64) {
        if self.input_wait.as_mut().is_some_and(|wait| wait.feed(data)) {
            self.input_ready(now);
        }
        let mut lines = Vec::new();
        // Ordinary terminals need no parsing. Agent activity and service lines
        // share one parser, consuming whole chunks to retain split escapes.
        // All PTYs have identities; only hook-reporting agents need text activity.
        let agent = self.hook_conversation.is_some();
        let text = (agent || self.service)
            && self
                .lines
                .feed(data, self.service, |line| lines.push(line.to_owned()));
        if self
            .last_input_ms
            .is_none_or(|t| now.saturating_sub(t) > ECHO_MS)
        {
            self.status.last_output_ms = Some(now);
            if text {
                self.last_text_output_ms = Some(now);
            }
        }
        for line in lines {
            self.scan_line(&line);
        }
    }

    fn scan_line(&mut self, line: &str) {
        // A container's own log line names its port inside the container, which the
        // host may not reach: such an address is only a fallback, which any address
        // the command prints itself replaces, and never replaces one.
        let container = is_container_log(line);
        if let Some((url, port)) = find_local_url(line)
            && !mentions_other_address(line)
            && (self.status.url.is_none()
                || (!container && self.container_url)
                // Until its port answers, a later address may be the real one
                // (e.g. after a test server's).
                || (container == self.container_url
                    && self.status.healthy != Some(true)
                    && self.port != Some(port)))
        {
            self.status.url = Some(url);
            self.container_url = container;
            if self.ready_when.is_empty() {
                self.status.ready = true;
            }
            self.status.healthy = None;
            self.port = Some(port);
            self.failures = 0;
            self.next_probe_ms = 0;
        }
        if !self.ready_when.is_empty() && line.to_lowercase().contains(self.ready_when.as_str()) {
            self.status.ready = true;
        }
    }

    /// Whether the report from this write was already applied.
    #[must_use]
    pub fn has_report(&self, stamp: Stamp) -> bool {
        self.report_stamp == Some(stamp)
    }

    /// Apply the contents of the status file, written at `stamp`. A write
    /// already applied is skipped.
    pub fn on_report(&mut self, text: &str, stamp: Stamp, now: u64) {
        if self.has_report(stamp) {
            return;
        }
        self.report_stamp = Some(stamp);
        if self.report.as_ref().is_some_and(|r| r.authoritative) {
            return;
        }
        let Some(mut report) = parse_report(text) else {
            return;
        };
        // Input after the write already answered or interrupted it.
        if let Some((at, effect)) = self.resolved
            && at >= unix_ms(stamp.0)
        {
            resolve(&mut report.state, &mut report.message, effect);
        }
        // Tool after tool is one stretch of work; any other report starts anew.
        let continues = report.state == AgentState::Working
            && self.report.as_ref().is_some_and(|p| {
                p.state == AgentState::Working && self.quiet_ms(now) <= STALE_WORKING_MS
            });
        let previous = self.report.take();
        let since_ms = match &previous {
            Some(p) if continues => p.since_ms,
            _ => now,
        };
        // A prompt carries over until the next one; a message only while it's asked.
        let prompt = report.prompt.or_else(|| previous.and_then(|p| p.prompt));
        let message = (report.state == AgentState::NeedsInput)
            .then_some(report.message)
            .flatten();
        self.heard_ms = now;
        self.report = Some(AgentReport {
            state: report.state,
            since_ms,
            message,
            prompt,
            provider: None,
            conversation_id: None,
            turn_id: None,
            authoritative: false,
            approval_pending: false,
            questions: None,
            limit_stopped_ms: None,
            background_work: false,
        });
    }

    /// The port to probe now, if one is due; the caller reports back with
    /// [`Tracker::on_probe`].
    pub fn due_probe(&mut self, now: u64) -> Option<u16> {
        let port = self.port?;
        if self.probing || now < self.next_probe_ms {
            return None;
        }
        self.probing = true;
        Some(port)
    }

    /// The result of probing `port`, ignored if the service's port changed since.
    pub fn on_probe(&mut self, port: u16, ok: bool, now: u64) {
        self.probing = false;
        if self.port != Some(port) {
            return;
        }
        self.next_probe_ms = now + PROBE_INTERVAL_MS;
        self.failures = if ok { 0 } else { self.failures + 1 };
        if ok {
            self.status.healthy = Some(true);
        } else if self.failures >= PROBE_FAILURES {
            self.status.healthy = Some(false);
        }
    }

    /// When the agent last showed a sign of life: output, a report, or resuming.
    fn last_heard(&self) -> u64 {
        self.status.last_output_ms.unwrap_or(0).max(self.heard_ms)
    }

    fn quiet_ms(&self, now: u64) -> u64 {
        now.saturating_sub(self.last_heard())
    }

    fn push_reply(&mut self, reply: Reply) {
        let previous = self.last_reply();
        self.replies.push_back(reply.clone());
        if self.replies.len() > 20 {
            self.replies.pop_front();
        }
        self.pending_replies.push((previous, reply));
    }

    fn track_terminal_wait(&mut self, id: Option<String>, at_ms: u64) {
        if let Some(ref key) = id
            && let Some(entry) = self
                .terminal_waits
                .iter_mut()
                .find(|(existing, _)| existing.as_deref() == Some(key.as_str()))
        {
            entry.1 = at_ms;
            return;
        }
        self.terminal_waits.push((id, at_ms));
        if self.terminal_waits.len() > TERMINAL_WAIT_LIMIT {
            self.terminal_waits.remove(0);
        }
    }

    fn clear_terminal_wait(&mut self, id: Option<&str>) {
        if let Some(pos) = self
            .terminal_waits
            .iter()
            .position(|(existing, _)| existing.as_deref() == id)
        {
            self.terminal_waits.remove(pos);
        }
    }

    /// Show a suspected Antigravity confirmation as an input wait once the terminal has
    /// stayed quiet long enough. It is a guess, so it isn't authoritative.
    fn confirm_terminal_wait(&mut self, now: u64) {
        let Some(started) = self.terminal_waits.iter().map(|(_, at)| *at).min() else {
            return;
        };
        if now.saturating_sub(started.max(self.last_text_output_ms.unwrap_or(0)))
            < TERMINAL_CONFIRM_QUIET_MS
        {
            return;
        }
        // A guessed wait resolves no tool. Parallel hooks may return us to Working.
        if let Some(report) = &mut self.report
            && report.state == AgentState::Working
        {
            report.state = AgentState::NeedsInput;
            report.since_ms = now;
            report.message = Some(TERMINAL_CONFIRM_MESSAGE.into());
            report.authoritative = false;
            self.heard_ms = now;
        }
    }

    fn confirm_approval(&mut self, now: u64) {
        if self.approval_pending.as_ref().is_some_and(|pending| {
            now.saturating_sub(
                pending
                    .requested_ms
                    .max(self.last_text_output_ms.unwrap_or(0)),
            ) >= APPROVAL_QUIET_MS
        }) {
            let pending = self.approval_pending.take().unwrap();
            if let Some(report) = &mut self.report {
                report.state = AgentState::NeedsInput;
                // Asked from now: a window may have been seen during the grace.
                report.since_ms = now;
                report.message = pending.message;
            }
        }
    }

    /// Recompute time-dependent fields.
    fn refresh(&mut self, now: u64) {
        if self
            .input_wait
            .as_ref()
            .and_then(|wait| wait.held.as_ref())
            .is_some_and(|(_, at)| now.saturating_sub(*at) > INPUT_WAIT_MS)
        {
            self.input_ready(now);
        }
        self.status.active = self
            .status
            .last_output_ms
            .is_some_and(|t| now.saturating_sub(t) <= ACTIVE_MS);
        let stale = self.quiet_ms(now) > STALE_WORKING_MS;
        let last_heard = self.last_heard();
        self.confirm_approval(now);
        self.confirm_terminal_wait(now);
        let approval_pending = self.approval_pending.is_some();
        self.status.agent = self.report.clone().map(|mut r| {
            r.approval_pending = approval_pending;
            r.background_work &= now.saturating_sub(r.since_ms) <= BACKGROUND_WAIT_MS;
            if r.state == AgentState::Working && stale && !r.authoritative {
                r.state = AgentState::Idle;
                r.since_ms = last_heard;
            }
            r
        });
    }

    /// The current status.
    #[must_use]
    pub fn status(&mut self, now: u64) -> SessionStatus {
        self.refresh(now);
        self.status.clone()
    }

    /// The status if it changed meaningfully since last returned here.
    pub fn changed(&mut self, now: u64) -> Option<SessionStatus> {
        self.refresh(now);
        if self.status.same_as(&self.emitted) {
            return None;
        }
        self.emitted = self.status.clone();
        Some(self.status.clone())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn control_strings_hide_payloads_and_recover_at_the_next_escape() {
        for prefix in *b"]PX^_" {
            for terminator in [b"\x1b\\".as_slice(), b"\x1b[0m", b"\x18", b"\x1a"] {
                let mut control = vec![0x1b, prefix];
                control.extend_from_slice(b"http://localhost:9999 ready\n");
                // BEL terminates OSC only, not DCS, SOS, PM or APC.
                if prefix != b']' {
                    control.extend_from_slice(b"\x07hidden");
                }
                control.extend_from_slice(terminator);
                for split in 0..=control.len() {
                    let mut tracker = Tracker::new("ready", true).with_identity("session", 42);
                    tracker.on_output(&control[..split], 100);
                    tracker.on_output(&control[split..], 200);
                    assert_eq!(tracker.last_text_output_ms, None, "{prefix}: {split}");
                    assert!(!tracker.status(200).ready);
                    assert!(tracker.status(200).url.is_none());
                    tracker.on_output(b"http://localhost:3000 ready\n", 300);
                    let status = tracker.status(300);
                    assert_eq!(status.url.as_deref(), Some("http://localhost:3000"));
                    assert!(status.ready);
                    assert_eq!(tracker.last_text_output_ms, Some(300));
                }
            }
        }
    }

    #[test]
    fn short_escapes_preserve_timer_text_and_service_lines() {
        for escape in [b"\x1b7".as_slice(), b"\x1b8", b"\x1b=", b"\x1b>", b"\x1b(B"] {
            let mut tracker = Tracker::new("ready", true).with_identity("session", 42);
            tracker.on_hook(hook("UserPromptSubmit", Some("turn"), 1), 100);
            tracker.on_hook(hook("PermissionRequest", Some("turn"), 2), 200);
            // Consume every escape byte separately, as well as a split UTF-8 glyph.
            for b in escape {
                tracker.on_output(&[*b], 3_000);
            }
            tracker.on_output(b"13s \xe2", 3_000);
            tracker.on_output(b"\x9c\x93 http://localhost:3000 ready\n", 3_000);
            let status = tracker.status(3_200);
            assert_eq!(status.agent.unwrap().state, AgentState::Working);
            assert_eq!(status.url.as_deref(), Some("http://localhost:3000"));
            assert!(status.ready);
            assert_eq!(tracker.last_text_output_ms, Some(3_000));
            assert_eq!(
                tracker.status(6_000).agent.unwrap().state,
                AgentState::NeedsInput
            );
        }
    }

    #[test]
    fn ordinary_terminals_skip_output_parsing() {
        let mut tracker = Tracker::new("", false).with_identity("session", 42);
        tracker.on_output(b"ordinary output\x1b]unfinished title", 100);
        assert!(matches!(tracker.lines.escape, Escape::None));
        assert!(tracker.lines.line.is_empty());
        assert_eq!(tracker.last_text_output_ms, None);
        assert_eq!(tracker.status(100).last_output_ms, Some(100));
    }

    #[test]
    fn utf8_after_a_stray_escape_preserves_text_across_chunks() {
        for prefix in [b"\x1b".as_slice(), b"\x1b("] {
            let data = [prefix, "✓ http://localhost:3000 ready\n".as_bytes()].concat();
            for split in 0..=data.len() {
                let mut scanner = LineScanner::default();
                let mut lines = Vec::new();
                scanner.feed(&data[..split], true, |line| lines.push(line.to_owned()));
                scanner.feed(&data[split..], true, |line| lines.push(line.to_owned()));
                assert_eq!(lines, ["✓ http://localhost:3000 ready"], "{split}");
            }
        }
    }

    /// Apply a report as if the status file was written at `now`.
    fn report(tracker: &mut Tracker, text: &str, now: u64) {
        let stamp = (
            SystemTime::UNIX_EPOCH + Duration::from_millis(now),
            text.len() as u64,
        );
        tracker.on_report(text, stamp, now);
    }

    #[test]
    fn parses_reports_and_ignores_idle_notifications() {
        let report = parse_report("working\n{\"prompt\":\"fix the build\\nplease\"}").unwrap();
        assert_eq!(report.state, AgentState::Working);
        assert_eq!(report.prompt.as_deref(), Some("fix the build…"));
        let report = parse_report(
            "notify\n{\"notification_type\":\"permission_prompt\",\"message\":\"Claude needs your permission to use Bash\"}",
        )
        .unwrap();
        assert_eq!(report.state, AgentState::NeedsInput);
        assert_eq!(
            report.message.as_deref(),
            Some("Claude needs your permission to use Bash")
        );
        assert!(parse_report("notify\n{\"notification_type\":\"idle_prompt\"}").is_none());
        assert_eq!(parse_report("review").unwrap().state, AgentState::Review);
        assert_eq!(
            parse_report("needs-input\n").unwrap().state,
            AgentState::NeedsInput
        );
        assert!(parse_report("bogus\n{}").is_none());
    }

    #[test]
    fn finds_local_urls() {
        let cases = [
            (
                "  ➜  Local:   http://localhost:5173/",
                "http://localhost:5173/",
            ),
            (
                "Listening on http://127.0.0.1:3000",
                "http://127.0.0.1:3000",
            ),
            ("listening on 0.0.0.0:8080", "http://localhost:8080"),
            ("(127.0.0.1:9000)", "http://127.0.0.1:9000"),
            (
                "server at https://[::1]:8443/app.",
                "https://[::1]:8443/app",
            ),
            (
                "Server listening on http://localhost:3000.",
                "http://localhost:3000",
            ),
            ("bound to localhost:3000;", "http://localhost:3000"),
            (
                "ready - started server on [::]:3000, url: x",
                "http://localhost:3000",
            ),
        ];
        for (line, url) in cases {
            assert_eq!(
                find_local_url(line).map(|(u, _)| u).as_deref(),
                Some(url),
                "{line}"
            );
        }
        for line in [
            "see http://example.com:80",
            "version 10.0.0.1:2",
            "localhost:abc",
            "mylocalhost:3000",
            "localhost:0",
            "postgres://localhost:5432/db",
            "redis://user@localhost:6379",
        ] {
            assert!(find_local_url(line).is_none(), "{line}");
        }
    }

    #[test]
    fn scans_lines_across_chunks_without_escapes() {
        let mut tracker = Tracker::new("Compiled Successfully", true);
        tracker.on_output(b"\x1b[32m  Local: \x1b[1mhttp://local", 10_000);
        assert!(tracker.status(10_000).url.is_none());
        tracker.on_output(b"host:\x1b[0m5173\x1b]0;title\x07/\r\n", 10_100);
        let status = tracker.status(10_100);
        assert_eq!(status.url.as_deref(), Some("http://localhost:5173/"));
        assert!(
            !status.ready,
            "a URL cannot bypass the configured readiness text"
        );
        assert_eq!(tracker.due_probe(10_100), Some(5173));
        assert_eq!(tracker.due_probe(10_100), None);
        tracker.on_output(b"\x1b[32mCompiled Succ", 10_200);
        tracker.on_output(b"essfully\x1b[0m\n", 10_300);
        assert!(tracker.status(10_300).ready);

        let mut tracker = Tracker::new("Compiled Successfully", true);
        tracker.on_output(b"webpack compiled successfully\n", 0);
        assert!(tracker.status(0).ready);
        assert!(!Tracker::new("", true).status(0).ready);
    }

    #[test]
    fn activity_ignores_echo_and_expires() {
        let mut tracker = Tracker::new("", true);
        tracker.on_input(b"x", 1_000);
        tracker.on_output(b"x", 1_100);
        assert!(!tracker.status(1_100).active);
        tracker.on_output(b"y", 2_000);
        assert!(tracker.status(2_500).active);
        assert!(!tracker.status(2_000 + ACTIVE_MS + 1).active);
    }

    #[test]
    fn reports_keep_prompt_and_go_stale_when_quiet() {
        let mut tracker = Tracker::new("", true);
        report(&mut tracker, "working\n{\"prompt\":\"add tests\"}", 100);
        tracker.on_output(b"spinner", 200);
        let agent = tracker.status(300).agent.unwrap();
        assert_eq!((agent.state, agent.since_ms), (AgentState::Working, 100));
        report(&mut tracker, "notify\n{\"message\":\"Allow Bash?\"}", 400);
        let agent = tracker.status(400).agent.unwrap();
        assert_eq!(agent.state, AgentState::NeedsInput);
        assert_eq!(agent.message.as_deref(), Some("Allow Bash?"));
        assert_eq!(agent.prompt.as_deref(), Some("add tests"));
        report(&mut tracker, "working\n{}", 500);
        report(&mut tracker, "review\n{}", 600);
        let agent = tracker.status(600).agent.unwrap();
        assert_eq!((agent.state, agent.message), (AgentState::Review, None));
        assert_eq!(agent.prompt.as_deref(), Some("add tests"));

        report(&mut tracker, "working\n{}", 700);
        tracker.on_output(b"spinner", 700);
        assert_eq!(
            tracker
                .status(700 + STALE_WORKING_MS + 1)
                .agent
                .unwrap()
                .state,
            AgentState::Idle
        );
    }

    #[test]
    fn answering_clears_needs_input_and_shells_never_become_services() {
        let mut tracker = Tracker::new("", true);
        tracker.on_output(b"spinner", 50);
        report(&mut tracker, "notify\n{\"message\":\"Allow?\"}", 100);
        tracker.on_input(b"\x1b[I", 200);
        assert_eq!(
            tracker.status(200).agent.unwrap().state,
            AgentState::NeedsInput
        );
        tracker.on_input(b"\r", 300);
        let agent = tracker.status(300).agent.unwrap();
        assert_eq!((agent.state, agent.since_ms), (AgentState::Working, 300));
        assert_eq!(agent.message, None);

        let mut shell = Tracker::new("ready", false);
        shell.on_output(b"$ curl http://localhost:9999 ready\n", 0);
        let status = shell.status(0);
        assert!(status.url.is_none() && !status.ready);
        assert_eq!(shell.due_probe(0), None);
    }

    #[test]
    fn skips_other_addresses_until_the_service_answers() {
        let mut tracker = Tracker::new("", true);
        tracker.on_output(
            b"[HPM] Proxy created: /api -> http://localhost:8080\n\
              connect ECONNREFUSED 127.0.0.1:5432\n",
            0,
        );
        assert!(tracker.status(0).url.is_none());
        tracker.on_output(b"test server on http://localhost:4000\n", 0);
        assert_eq!(tracker.due_probe(0), Some(4000));
        tracker.on_probe(4000, false, 0);
        // An address printed later replaces one that hasn't answered.
        tracker.on_output(b"running at http://localhost:3000/\n", 0);
        assert_eq!(
            tracker.status(0).url.as_deref(),
            Some("http://localhost:3000/")
        );
        assert_eq!(tracker.due_probe(0), Some(3000));
        tracker.on_probe(3000, true, 0);
        tracker.on_output(b"also http://localhost:9999\n", 0);
        let status = tracker.status(0);
        assert_eq!(status.url.as_deref(), Some("http://localhost:3000/"));
        assert_eq!(status.healthy, Some(true));
    }

    #[test]
    fn interrupting_stops_the_agent() {
        let mut tracker = Tracker::new("", false);
        report(&mut tracker, "notify\n{}", 100);
        tracker.on_input(b"\x1b", 200);
        let agent = tracker.status(200).agent.unwrap();
        assert_eq!((agent.state, agent.since_ms), (AgentState::Idle, 200));
        report(&mut tracker, "working\n{}", 300);
        tracker.on_input(b"\x03", 400);
        assert_eq!(tracker.status(400).agent.unwrap().state, AgentState::Idle);
        // Typing a prompt while it works changes nothing.
        report(&mut tracker, "working\n{}", 500);
        tracker.on_input(b"q\r", 600);
        assert_eq!(
            tracker.status(600).agent.unwrap().state,
            AgentState::Working
        );
    }

    #[test]
    fn an_answer_before_the_report_is_read_still_counts() {
        let mut tracker = Tracker::new("", false);
        tracker.on_input(b"1", 150);
        report_written(&mut tracker, "notify\n{}", 100, 250);
        assert_eq!(
            tracker.status(250).agent.unwrap().state,
            AgentState::Working
        );
        // A prompt written after the answer still needs input.
        report_written(&mut tracker, "notify\n{}", 300, 400);
        assert_eq!(
            tracker.status(400).agent.unwrap().state,
            AgentState::NeedsInput
        );
    }

    fn report_written(tracker: &mut Tracker, text: &str, written: u64, now: u64) {
        let stamp = (
            SystemTime::UNIX_EPOCH + Duration::from_millis(written),
            text.len() as u64,
        );
        tracker.on_report(text, stamp, now);
        assert!(tracker.has_report(stamp));
    }

    #[test]
    fn each_new_stretch_of_work_and_result_starts_its_own_time() {
        let mut tracker = Tracker::new("", false);
        // Reported without printing anything: fresh, not stale.
        report(&mut tracker, "working\n{}", 100_000);
        assert_eq!(
            tracker.status(100_500).agent.unwrap().state,
            AgentState::Working
        );
        report(&mut tracker, "working\n{}", 101_000);
        assert_eq!(tracker.status(101_000).agent.unwrap().since_ms, 100_000);
        // After going stale, the next prompt is new work.
        let later = 101_000 + STALE_WORKING_MS + 1;
        assert_eq!(tracker.status(later).agent.unwrap().state, AgentState::Idle);
        report(&mut tracker, "working\n{}", later + 1);
        assert_eq!(tracker.status(later + 1).agent.unwrap().since_ms, later + 1);
        // A second result is new even if the work between went unread.
        report(&mut tracker, "review\n{}", 200_000);
        report(&mut tracker, "review\n{ }", 300_000);
        assert_eq!(tracker.status(300_000).agent.unwrap().since_ms, 300_000);
    }

    #[test]
    fn changed_skips_output_time_only_updates() {
        let mut tracker = Tracker::new("", true);
        assert!(tracker.changed(0).is_none());
        tracker.on_output(b"a", 10_000);
        assert!(tracker.changed(10_000).unwrap().active);
        tracker.on_output(b"b", 10_500);
        assert!(tracker.changed(10_500).is_none());
        assert!(!tracker.changed(20_000).unwrap().active);
    }

    #[test]
    fn container_log_addresses_are_ignored_but_still_signal_readiness() {
        for line in [
            "web-1  | [INFO] Listening at: http://0.0.0.0:8000 (1)",
            r#"caddy-1  | {"msg":"admin endpoint started","address":"localhost:2019"}"#,
            "web_1 | Listening at: http://0.0.0.0:8000",
        ] {
            assert!(is_container_log(line), "{line}");
        }
        for line in [
            "web ready at http://127.0.0.1:8050",
            "Listening at http://localhost:3000 | ok",
            "a b-1 | x",
            "web-x | x",
            "2024-12-09 | Server listening on http://localhost:3000",
        ] {
            assert!(!is_container_log(line), "{line}");
        }

        let mut tracker = Tracker::new("Listening at", true);
        tracker.on_output(
            b"web-1  | [INFO] Listening at: http://0.0.0.0:8000 (1)\n",
            0,
        );
        let status = tracker.status(0);
        assert!(status.ready, "container lines still match readiness text");
        // Without a printed address, the container's is a fallback.
        assert_eq!(status.url.as_deref(), Some("http://localhost:8000"));

        // The address the command prints itself replaces it, even once it answered.
        tracker.on_probe(8000, true, 0);
        tracker.on_output(b"web ready at http://127.0.0.1:8050\n", 0);
        assert_eq!(
            tracker.status(0).url.as_deref(),
            Some("http://127.0.0.1:8050")
        );
        assert_eq!(tracker.due_probe(0), Some(8050));
        // And a container's address never replaces it.
        tracker.on_output(b"caddy-1  | {\"address\":\"localhost:2019\"}\n", 0);
        assert_eq!(
            tracker.status(0).url.as_deref(),
            Some("http://127.0.0.1:8050")
        );
    }

    #[test]
    fn a_container_address_alone_makes_a_terminal_without_readiness_text_ready() {
        let mut tracker = Tracker::new("", true);
        tracker.on_output(b"web-1  | Listening at: http://0.0.0.0:8000\n", 0);
        let status = tracker.status(0);
        assert!(status.ready);
        assert_eq!(status.url.as_deref(), Some("http://localhost:8000"));
        assert_eq!(tracker.due_probe(0), Some(8000));
    }

    #[test]
    fn unreachable_after_repeated_failures() {
        let mut tracker = Tracker::new("", true);
        tracker.on_output(b"http://localhost:4000\n", 0);
        assert_eq!(tracker.due_probe(0), Some(4000));
        tracker.on_probe(4000, false, 0);
        assert_eq!(tracker.status(0).healthy, None);
        assert_eq!(tracker.due_probe(1), None);
        assert_eq!(tracker.due_probe(PROBE_INTERVAL_MS), Some(4000));
        tracker.on_probe(4000, false, PROBE_INTERVAL_MS);
        assert_eq!(tracker.status(0).healthy, Some(false));
        tracker.on_probe(4000, true, PROBE_INTERVAL_MS * 2);
        assert_eq!(tracker.status(0).healthy, Some(true));
    }

    fn hook(event: &str, turn: Option<&str>, sequence: u64) -> crate::agent_hooks::HookEvent {
        crate::agent_hooks::HookEvent {
            error: None,
            model_not_found: false,
            session: "session".into(),
            generation: 42,
            provider: crate::adapters::Adapter::Codex,
            sequence,
            tool: None,
            tool_call_id: None,
            file_target: false,
            usage_limit: false,
            interrupt: false,
            questions: None,
            plan: None,
            target: None,
            at_ms: sequence * 100,
            event: event.into(),
            conversation: "12345678-conversation".into(),
            turn: turn.map(str::to_string),
            prompt: (event == "UserPromptSubmit").then(|| "build it".into()),
            message: (event == "PermissionRequest").then(|| "Allow Bash?".into()),
            reply: None,
            source: None,
            background_work: false,
        }
    }

    #[test]
    fn a_stop_with_background_work_is_flagged_until_the_next_report() {
        let mut tracker = Tracker::new("", false).with_identity("session", 42);
        tracker.on_hook(hook("UserPromptSubmit", Some("turn-1"), 1), 100);
        let mut stop = hook("Stop", Some("turn-1"), 2);
        stop.background_work = true;
        stop.reply = Some("waiting".into());
        tracker.on_hook(stop, 200);
        let agent = tracker.status(200).agent.unwrap();
        assert_eq!(agent.state, AgentState::Review);
        assert!(agent.background_work);
        assert_eq!(tracker.replies().len(), 1);
        // The finished work wakes Claude in a turn of its own.
        tracker.on_hook(hook("UserPromptSubmit", Some("turn-2"), 3), 300);
        let agent = tracker.status(300).agent.unwrap();
        assert_eq!(agent.state, AgentState::Working);
        assert!(!agent.background_work);
        tracker.on_hook(hook("Stop", Some("turn-2"), 4), 400);
        let agent = tracker.status(400).agent.unwrap();
        assert_eq!(agent.state, AgentState::Review);
        assert!(!agent.background_work);
    }

    #[test]
    fn background_work_is_waited_on_only_so_long() {
        let mut tracker = Tracker::new("", false).with_identity("session", 42);
        tracker.on_hook(hook("UserPromptSubmit", Some("turn-1"), 1), 100);
        let mut stop = hook("Stop", Some("turn-1"), 2);
        stop.background_work = true;
        tracker.on_hook(stop, 200);
        let limit = 200 + BACKGROUND_WAIT_MS;
        assert!(
            tracker
                .changed(limit)
                .unwrap()
                .agent
                .unwrap()
                .background_work
        );
        let agent = tracker.changed(limit + 1).unwrap().agent.unwrap();
        assert_eq!(agent.state, AgentState::Review);
        assert!(!agent.background_work);
    }

    #[test]
    fn exiting_ends_background_work() {
        let mut tracker = Tracker::new("", false).with_identity("session", 42);
        tracker.on_hook(hook("UserPromptSubmit", Some("turn-1"), 1), 100);
        let mut stop = hook("Stop", Some("turn-1"), 2);
        stop.background_work = true;
        tracker.on_hook(stop, 200);
        tracker.on_exit(300);
        assert!(!tracker.status(300).agent.unwrap().background_work);
    }

    #[test]
    fn a_quiet_antigravity_command_or_write_reads_as_a_terminal_confirmation() {
        let antigravity = |event: &str, tool: Option<&str>, sequence: u64| {
            let mut event = hook(event, Some("turn-1"), sequence);
            event.provider = crate::adapters::Adapter::Antigravity;
            event.tool = tool.map(Into::into);
            event
        };
        let started = |tool: &str| {
            let mut tracker = Tracker::new("", false).with_identity("session", 42);
            tracker.on_hook(antigravity("UserPromptSubmit", None, 1), 100);
            tracker.on_hook(antigravity("PreToolUse", Some(tool), 2), 200);
            tracker
        };
        let state = |tracker: &mut Tracker, now| tracker.status(now).agent.unwrap();

        let mut tracker = started("Bash");
        assert_eq!(state(&mut tracker, 200 + 14_999).state, AgentState::Working);
        let waiting = state(&mut tracker, 200 + TERMINAL_CONFIRM_QUIET_MS);
        assert_eq!(waiting.state, AgentState::NeedsInput);
        assert_eq!(waiting.message.as_deref(), Some(TERMINAL_CONFIRM_MESSAGE));
        assert!(!waiting.authoritative && !waiting.approval_pending);
        // Answering in the terminal resumes it.
        tracker.on_input(b"\r", 20_000);
        assert_eq!(state(&mut tracker, 20_001).state, AgentState::Working);

        // Text output, the tool finishing, or typing keeps it working.
        let mut tracker = started("Write");
        tracker.on_output(b"Running step\r\n", 10_000);
        assert_eq!(state(&mut tracker, 24_999).state, AgentState::Working);
        let mut tracker = started("Edit");
        tracker.on_hook(antigravity("PostToolUse", Some("Edit"), 3), 300);
        assert_eq!(state(&mut tracker, 60_000).state, AgentState::Working);
        // Parallel reads don't cancel a pending command or write wait.
        let mut tracker = started("Bash");
        tracker.on_hook(antigravity("PreToolUse", Some("Read"), 3), 250);
        tracker.on_hook(antigravity("PostToolUse", Some("Read"), 4), 260);
        let parallel_wait = state(&mut tracker, 200 + TERMINAL_CONFIRM_QUIET_MS);
        assert_eq!(parallel_wait.state, AgentState::NeedsInput);
        assert_eq!(
            parallel_wait.message.as_deref(),
            Some(TERMINAL_CONFIRM_MESSAGE)
        );
        let mut tracker = started("Bash");
        tracker.on_input(b"x", 1_000);
        assert_ne!(state(&mut tracker, 60_000).state, AgentState::NeedsInput);
        // Reads, and other providers' tools, never do.
        let mut tracker = started("Read");
        assert_eq!(state(&mut tracker, 60_000).state, AgentState::Working);
        let mut tracker = Tracker::new("", false).with_identity("session", 42);
        tracker.on_hook(hook("UserPromptSubmit", Some("turn-1"), 1), 100);
        let mut codex = hook("PreToolUse", Some("turn-1"), 2);
        codex.tool = Some("Bash".into());
        tracker.on_hook(codex, 200);
        assert_ne!(state(&mut tracker, 60_000).state, AgentState::NeedsInput);
        // A confirmation the reporter predicted reads as its own input wait.
        let mut tracker = started("Bash");
        let mut request = antigravity("PermissionRequest", Some("Bash"), 3);
        request.message = Some("Run outside the sandbox: git push".into());
        tracker.on_hook(request, 300);
        let asked = state(&mut tracker, 400);
        assert_eq!(asked.state, AgentState::NeedsInput);
        assert_eq!(
            asked.message.as_deref(),
            Some("Run outside the sandbox: git push")
        );
        assert!(!asked.approval_pending);
    }

    #[test]
    fn a_transcript_limit_ends_only_the_current_turn_until_the_next_prompt() {
        let conversation = "12345678-conversation";
        let stop = |at_ms| crate::agent_context::FailedTurn {
            at_ms,
            limit: true,
            ..Default::default()
        };
        let mut tracker = Tracker::new("", false).with_identity("session", 42);
        tracker.on_hook(hook("UserPromptSubmit", Some("turn-1"), 2), 200);
        tracker.on_failed_turn(conversation, &stop(150), 210);
        assert_eq!(
            tracker.changed(210).unwrap().agent.unwrap().state,
            AgentState::Working,
            "history from before the prompt cannot end the turn"
        );
        tracker.on_failed_turn("other-conversation", &stop(250), 220);
        tracker.on_failed_turn(conversation, &stop(250), 260);
        let agent = tracker.changed(260).unwrap().agent.unwrap();
        assert_eq!(agent.state, AgentState::Idle);
        assert_eq!(agent.limit_stopped_ms, Some(250));
        tracker.on_hook(hook("Stop", Some("turn-1"), 3), 300);
        let agent = tracker.report.clone().unwrap();
        assert_eq!(
            agent.state,
            AgentState::Idle,
            "the closed turn stays closed"
        );
        assert_eq!(agent.limit_stopped_ms, Some(250));
        tracker.on_hook(hook("UserPromptSubmit", Some("turn-2"), 4), 400);
        let agent = tracker.report.clone().unwrap();
        assert_eq!(agent.state, AgentState::Working);
        assert_eq!(agent.limit_stopped_ms, None);
    }

    #[test]
    fn a_claude_limit_failure_marks_the_turn_and_other_failures_do_not() {
        for (usage_limit, expected) in [(true, Some(300)), (false, None)] {
            let mut tracker = Tracker::new("", false).with_identity("session", 42);
            tracker.on_hook(hook("UserPromptSubmit", Some("turn"), 2), 200);
            let mut failure = hook("StopFailure", Some("turn"), 3);
            failure.usage_limit = usage_limit;
            tracker.on_hook(failure, 300);
            let agent = tracker.report.clone().unwrap();
            assert_eq!(agent.state, AgentState::Idle);
            assert_eq!(agent.limit_stopped_ms, expected);
            // Closing the agent for a replacement still says why it stopped.
            tracker.on_hook(hook("SessionEnd", None, 4), 400);
            let agent = tracker.report.clone().unwrap();
            assert_eq!(agent.state, AgentState::Ended);
            assert_eq!(agent.limit_stopped_ms, expected);
        }
    }

    #[test]
    fn a_chat_interrupt_confirms_a_ready_prompt_and_ignores_the_turns_late_hooks() {
        let mut tracker = Tracker::new("ready", true).with_identity("session", 42);
        // Without hooks in this run there is nothing to confirm.
        assert!(!tracker.interruptible());
        tracker.on_interrupt(50);
        assert!(tracker.status(50).agent.is_none());
        tracker.on_hook(hook("UserPromptSubmit", Some("turn"), 1), 100);
        tracker.on_hook(hook("PermissionRequest", Some("turn"), 2), 200);
        assert!(tracker.interruptible());
        // The turn reported after its prompt, so Claude doesn't put the prompt back.
        assert!(!tracker.on_interrupt(300));
        let agent = tracker.status(300 + APPROVAL_QUIET_MS).agent.unwrap();
        assert_eq!((agent.state, agent.since_ms), (AgentState::Idle, 300));
        assert!(agent.authoritative && !agent.approval_pending);
        // The interrupted turn's tool finishing doesn't bring it back; the next prompt does.
        tracker.on_hook(hook("PostToolUse", Some("turn"), 4), 400);
        assert_eq!(tracker.status(400).agent.unwrap().state, AgentState::Idle);
        tracker.on_hook(hook("UserPromptSubmit", Some("next"), 5), 500);
        assert_eq!(
            tracker.status(500).agent.unwrap().state,
            AgentState::Working
        );
        // A typed Esc left only a guess; the interrupt confirms it.
        tracker.on_input(&[0x1b], 600);
        assert!(!tracker.status(600).agent.unwrap().authoritative);
        tracker.on_interrupt(700);
        let agent = tracker.status(700).agent.unwrap();
        assert!(agent.authoritative && agent.state == AgentState::Idle);
    }

    #[test]
    fn an_interrupt_that_did_not_end_the_turn_is_undone_by_its_later_hooks() {
        let at = |name: &str, sequence, at_ms| {
            let mut event = hook(name, Some("turn"), sequence);
            event.at_ms = at_ms;
            event
        };
        let mut tracker = Tracker::new("ready", true).with_identity("session", 42);
        tracker.on_hook(at("UserPromptSubmit", 1, 100), 100);
        tracker.on_hook(at("PreToolUse", 2, 200), 200);
        tracker.on_interrupt(1000);
        // A tool that was already running may still report.
        tracker.on_hook(at("PostToolUse", 3, 1100), 1100);
        assert_eq!(tracker.status(1100).agent.unwrap().state, AgentState::Idle);
        // A tool started after the interrupt means Esc only closed provider UI.
        let started = 1000 + INTERRUPT_START_GRACE_MS + 1;
        tracker.on_hook(at("PreToolUse", 4, started), started);
        let agent = tracker.status(started).agent.unwrap();
        assert!(agent.authoritative && agent.state == AgentState::Working);
        tracker.on_hook(at("Stop", 5, started + 10), started + 10);
        assert_eq!(
            tracker.status(started + 10).agent.unwrap().state,
            AgentState::Review
        );

        // An approval asked for after the interrupt reopens the turn at once.
        let mut tracker = Tracker::new("ready", true).with_identity("session", 42);
        let claude = |name: &str, sequence, at_ms| {
            let mut event = at(name, sequence, at_ms);
            event.provider = crate::adapters::Adapter::Claude;
            event
        };
        tracker.on_hook(claude("UserPromptSubmit", 1, 100), 100);
        tracker.on_interrupt(1000);
        tracker.on_hook(claude("PermissionRequest", 2, 1001), 1001);
        let agent = tracker.status(1001).agent.unwrap();
        assert!(agent.authoritative && agent.state == AgentState::NeedsInput);

        // So does any report long after a running tool would have finished.
        let mut tracker = Tracker::new("ready", true).with_identity("session", 42);
        tracker.on_hook(at("UserPromptSubmit", 1, 100), 100);
        tracker.on_interrupt(1000);
        let late = 1000 + INTERRUPT_SETTLE_MS + 1;
        tracker.on_hook(at("PostToolUse", 2, late), late);
        assert_eq!(
            tracker.status(late).agent.unwrap().state,
            AgentState::Working
        );
    }

    #[test]
    fn only_a_claude_turn_interrupted_before_any_report_may_restore_its_prompt() {
        for (provider, progressed, restored) in [
            (crate::adapters::Adapter::Claude, false, true),
            (crate::adapters::Adapter::Claude, true, false),
            (crate::adapters::Adapter::Codex, false, false),
        ] {
            let event = |name: &str, sequence| {
                let mut event = hook(name, Some("turn"), sequence);
                event.provider = provider;
                event
            };
            let mut tracker = Tracker::new("ready", true).with_identity("session", 42);
            tracker.on_hook(event("UserPromptSubmit", 1), 100);
            if progressed {
                tracker.on_hook(event("PreToolUse", 2), 200);
            }
            assert_eq!(tracker.on_interrupt(300), restored);
            // Nothing is left to restore once the turn is over.
            assert!(!tracker.on_interrupt(400));
        }
    }

    #[test]
    fn an_approval_answered_in_chat_ends_the_input_wait_for_both_providers() {
        for provider in [
            crate::adapters::Adapter::Claude,
            crate::adapters::Adapter::Codex,
        ] {
            let event = |name: &str, sequence| {
                let mut event = hook(name, Some("turn"), sequence);
                event.provider = provider;
                event
            };
            let mut tracker = Tracker::new("ready", true).with_identity("session", 42);
            tracker.on_hook(event("UserPromptSubmit", 1), 100);
            tracker.on_hook(event("PermissionRequest", 2), 200);
            tracker.on_hook(event("PermissionDecided", 3), 300);
            // Past Codex's automatic-review grace, nothing is left to ask.
            let agent = tracker.status(300 + APPROVAL_QUIET_MS).agent.unwrap();
            assert_eq!(agent.state, AgentState::Working);
            assert!(!agent.approval_pending);
            assert!(agent.message.is_none());
        }
    }

    #[test]
    fn chat_startup_requires_an_accepted_successful_stop_and_hides_its_reply() {
        let mut tracker = Tracker::new("", false)
            .with_identity("session", 42)
            .with_chat_startup(true);
        tracker.on_hook(hook("SessionStart", None, 1), 100);
        assert_eq!(tracker.chat_startup(), Some(ChatStartup::Pending));
        tracker.on_hook(hook("UserPromptSubmit", Some("bootstrap"), 2), 200);
        tracker.on_hook(hook("PreToolUse", Some("bootstrap"), 3), 300);
        tracker.on_hook(hook("PermissionRequest", Some("bootstrap"), 4), 400);
        assert_eq!(tracker.chat_startup(), Some(ChatStartup::Pending));

        // A Stop from another process, nested conversation or turn is not authority.
        let mut stop = hook("Stop", Some("bootstrap"), 5);
        stop.generation = 41;
        tracker.on_hook(stop, 500);
        let mut stop = hook("Stop", Some("bootstrap"), 5);
        stop.conversation = "nested".into();
        tracker.on_hook(stop, 500);
        tracker.on_hook(hook("Stop", Some("other"), 6), 600);
        assert_eq!(tracker.chat_startup(), Some(ChatStartup::Pending));

        tracker.on_hook(hook("StopFailure", Some("bootstrap"), 7), 700);
        tracker.on_hook(hook("Stop", Some("bootstrap"), 8), 800);
        assert_eq!(tracker.chat_startup(), Some(ChatStartup::Pending));
        tracker.on_hook(hook("UserPromptSubmit", Some("retry"), 9), 900);
        let mut stop = hook("Stop", Some("retry"), 10);
        stop.reply = Some("Ready".into());
        tracker.on_hook(stop, 1000);
        assert_eq!(tracker.chat_startup(), Some(ChatStartup::Ready));
        assert!(tracker.replies().is_empty());
        assert!(tracker.drain_replies().is_empty());
        assert!(tracker.status(1000).agent.unwrap().authoritative);
        tracker.on_hook(hook("UserPromptSubmit", Some("user"), 11), 1100);
        let mut stop = hook("Stop", Some("user"), 12);
        stop.reply = Some("User's answer".into());
        tracker.on_hook(stop, 1200);
        assert_eq!(tracker.replies()[0].text, "User's answer");
    }

    #[test]
    fn a_new_conversation_without_a_source_keeps_nothing_of_the_last_one() {
        let mut tracker = Tracker::new("", false).with_identity("session", 42);
        tracker.on_hook(hook("UserPromptSubmit", Some("old"), 1), 100);
        tracker.on_hook(hook("Stop", Some("old"), 2), 200);
        // Antigravity's `/clear` starts a new conversation with no source.
        let mut start = hook("SessionStart", None, 3);
        start.conversation = "87654321-conversation".into();
        tracker.on_hook(start, 300);
        let agent = tracker.status(300).agent.unwrap();
        assert_eq!(agent.state, AgentState::Idle);
        assert_eq!(agent.turn_id, None);
        assert_eq!(agent.prompt, None);
        assert_eq!(
            agent.conversation_id.as_deref(),
            Some("87654321-conversation")
        );
    }

    #[test]
    fn a_resumed_opencode_start_waits_until_its_prompt_accepts_input() {
        let resumed = |now| {
            let mut tracker = Tracker::new("", false)
                .with_identity("session", 42)
                .with_input_wait(true);
            let mut start = hook("SessionStart", None, 1);
            start.provider = crate::adapters::Adapter::OpenCode;
            start.source = Some("resume".into());
            tracker.on_hook(start, now);
            tracker
        };
        let idle = |tracker: &mut Tracker, now| {
            tracker
                .status(now)
                .agent
                .is_some_and(|a| a.state == AgentState::Idle && a.authoritative)
        };
        // A cursor the shell showed doesn't count, and sequences can arrive split.
        let mut tracker = resumed(100);
        for part in ["\x1b[?25h\x1b[?10", "49h loading", "\x1b[?2"] {
            tracker.on_output(part.as_bytes(), 200);
            assert!(!idle(&mut tracker, 200), "{part:?}");
        }
        tracker.on_output(b"5h", 300);
        assert!(idle(&mut tracker, 300));
        // The prompt can also be ready before the report is read.
        let mut tracker = Tracker::new("", false)
            .with_identity("session", 42)
            .with_input_wait(true);
        tracker.on_output(b"\x1b[?1049h\x1b[?25h", 50);
        tracker.on_hook(hook("SessionStart", None, 1), 100);
        assert!(idle(&mut tracker, 100));
        // A version that never shows its cursor is ready after a while.
        let mut tracker = resumed(100);
        assert!(!idle(&mut tracker, 100 + INPUT_WAIT_MS));
        assert!(idle(&mut tracker, 101 + INPUT_WAIT_MS));
        // A turn shows that the prompt works.
        let mut tracker = resumed(100);
        tracker.on_hook(hook("UserPromptSubmit", Some("turn"), 2), 200);
        assert_eq!(
            tracker.status(200).agent.unwrap().state,
            AgentState::Working
        );
    }

    #[test]
    fn antigravity_chat_startup_ends_with_its_bootstrap_turn_but_claude_never_bootstraps() {
        for (provider, ready) in [
            (crate::adapters::Adapter::Antigravity, true),
            (crate::adapters::Adapter::OpenCode, true),
            (crate::adapters::Adapter::Claude, false),
        ] {
            let mut tracker = Tracker::new("", false)
                .with_identity("session", 42)
                .with_chat_startup(true);
            // A resumed Antigravity conversation sends no SessionStart.
            for (sequence, event) in [(1, "UserPromptSubmit"), (2, "Stop")] {
                let mut event = hook(event, Some("bootstrap"), sequence);
                event.provider = provider;
                event.reply = Some("Ready".into());
                tracker.on_hook(event, sequence * 100);
            }
            assert_eq!(
                tracker.chat_startup() == Some(ChatStartup::Ready),
                ready,
                "{provider:?}"
            );
        }
        // A failed Antigravity bootstrap turn ends idle without marking startup ready.
        let mut tracker = Tracker::new("", false)
            .with_identity("session", 42)
            .with_chat_startup(true);
        let mut prompt = hook("UserPromptSubmit", Some("bootstrap"), 1);
        prompt.provider = crate::adapters::Adapter::Antigravity;
        tracker.on_hook(prompt, 100);
        let mut failed = hook("StopFailure", Some("bootstrap"), 2);
        failed.provider = crate::adapters::Adapter::Antigravity;
        failed.message = Some("upstream timeout".into());
        tracker.on_hook(failed, 200);
        assert_eq!(tracker.chat_startup(), Some(ChatStartup::Pending));
        assert_eq!(tracker.status(200).agent.unwrap().state, AgentState::Idle);
    }

    #[test]
    fn chat_startup_never_uses_status_files_interrupts_or_exit_as_readiness() {
        let mut tracker = Tracker::new("", false)
            .with_identity("session", 42)
            .with_chat_startup(true);
        tracker.on_hook(hook("UserPromptSubmit", Some("bootstrap"), 1), 100);
        tracker.on_hook(hook("Interrupt", Some("bootstrap"), 2), 200);
        tracker.on_hook(hook("Stop", Some("bootstrap"), 3), 300);
        assert_eq!(tracker.chat_startup(), Some(ChatStartup::Pending));
        tracker.on_exit(400);
        assert_eq!(tracker.chat_startup(), Some(ChatStartup::Pending));
        assert_eq!(Tracker::new("", false).chat_startup(), None);
        let fresh = Tracker::new("", false)
            .with_identity("session", 43)
            .with_chat_startup(true);
        assert_eq!(fresh.chat_startup(), Some(ChatStartup::Pending));
    }
    #[test]
    fn compaction_preserves_work_approval_and_completion_eligibility() {
        for provider in [
            crate::adapters::Adapter::Claude,
            crate::adapters::Adapter::Codex,
        ] {
            for approval in [false, true] {
                let mut tracker = Tracker::new("", false).with_identity("session", 42);
                let mut prompt = hook("UserPromptSubmit", Some("parent-turn"), 1);
                prompt.provider = provider;
                tracker.on_hook(prompt, 100);
                if approval {
                    let mut request = hook("PermissionRequest", Some("parent-turn"), 2);
                    request.provider = provider;
                    tracker.on_hook(request, 200);
                }
                let before = tracker.status(4000).agent.unwrap();
                tracker.on_hook(hook("PreCompact", None, 3), 4100);
                assert_eq!(
                    tracker.status(4100).context.compaction,
                    crate::agent_context::Compaction::Compacting
                );
                let mut compact = hook("SessionStart", None, 4);
                compact.source = Some("compact".into());
                tracker.on_hook(compact, 4200);
                assert_eq!(tracker.status(4200).agent.unwrap(), before);
                assert_eq!(tracker.status(4200).context.last_compaction_ms, Some(400));
                tracker.on_hook(hook("Stop", Some("parent-turn"), 5), 4300);
                assert_eq!(
                    tracker.status(4300).agent.unwrap().state,
                    AgentState::Review
                );
            }
        }
    }

    #[test]
    fn clear_and_resume_reset_turns_even_when_conversation_id_is_reused() {
        for source in ["clear", "resume"] {
            for changed_id in [false, true] {
                let mut tracker = Tracker::new("", false).with_identity("session", 42);
                tracker.on_hook(hook("UserPromptSubmit", Some("old-turn"), 1), 100);
                tracker.on_hook(hook("PermissionRequest", Some("old-turn"), 2), 200);
                let mut start = hook("SessionStart", None, 3);
                start.source = Some(source.into());
                if changed_id {
                    start.conversation = "next-conversation".into();
                }
                tracker.on_hook(start.clone(), 300);
                let status = tracker.status(5000);
                let agent = status.agent.unwrap();
                assert_eq!(agent.state, AgentState::Idle);
                assert_eq!(agent.turn_id, None);
                assert!(!agent.approval_pending);
                assert_eq!(status.context, Default::default());
                let mut delayed = hook("Stop", Some("old-turn"), 4);
                delayed.conversation.clone_from(&start.conversation);
                tracker.on_hook(delayed, 5100);
                assert_eq!(tracker.status(5100).agent.unwrap().state, AgentState::Idle);
                let mut prompt = hook("UserPromptSubmit", Some("new-turn"), 5);
                prompt.conversation.clone_from(&start.conversation);
                tracker.on_hook(prompt, 5200);
                assert_eq!(
                    tracker.status(5200).agent.unwrap().state,
                    AgentState::Working
                );
            }
        }
    }

    #[test]
    fn context_is_bound_to_generation_conversation_and_clear_boundary() {
        use crate::agent_context::{AgentContext, Observation};
        let mut tracker = Tracker::new("", false).with_identity("session", 42);
        tracker.on_hook(hook("SessionStart", None, 1), 100);
        let context = Observation {
            session: "session".into(),
            generation: 42,
            conversation: "12345678-conversation".into(),
            context: AgentContext {
                used_tokens: Some(100),
                used_percent: Some(10.0),
                observed_ms: Some(200),
                ..Default::default()
            },
        };
        let mut wrong = context.clone();
        wrong.generation = 41;
        tracker.on_context(wrong);
        let mut wrong = context.clone();
        wrong.conversation = "another-conversation".into();
        tracker.on_context(wrong);
        assert_eq!(tracker.status(200).context.used_tokens, None);
        tracker.on_context(context.clone());
        assert_eq!(tracker.status(200).context.used_tokens, Some(100));
        let mut clear = hook("SessionStart", None, 3);
        clear.source = Some("clear".into());
        tracker.on_hook(clear, 300);
        tracker.on_context(context.clone());
        assert_eq!(tracker.status(300).context.used_tokens, None);
        let mut new = context.clone();
        new.context.observed_ms = Some(400);
        tracker.on_context(new);
        assert_eq!(tracker.status(400).context.used_tokens, Some(100));
        tracker.on_context(context);
        assert_eq!(tracker.status(400).context.observed_ms, Some(400));
        assert_eq!(tracker.status(400).agent.unwrap().state, AgentState::Idle);
    }

    #[test]
    fn native_hooks_preserve_quiet_work_and_correlate_turns_and_generations() {
        let mut tracker = Tracker::new("", false).with_identity("session", 42);
        tracker.on_hook(hook("SessionStart", None, 1), 100);
        tracker.on_hook(hook("UserPromptSubmit", Some("turn-one"), 2), 200);
        assert_eq!(
            tracker.status(1_000_000).agent.unwrap().state,
            AgentState::Working
        );
        tracker.on_hook(hook("PermissionRequest", Some("turn-one"), 3), 300);
        tracker.on_input(b"\x1b[B", 320);
        assert_eq!(
            tracker.status(320).agent.unwrap().state,
            AgentState::Working
        );
        assert_eq!(tracker.approval_pending.as_ref().unwrap().requested_ms, 300);
        // Typing during pending approval keeps the turn's work, but only as a guess.
        tracker.on_input(b"y", 350);
        let answered = tracker.status(350).agent.unwrap();
        assert_eq!(answered.state, AgentState::Working);
        assert!(!answered.authoritative);
        assert_eq!(answered.since_ms, 200);
        assert_eq!(tracker.approval_pending, None);
        let mut duplicate = hook("UserPromptSubmit", Some("turn-one"), 4);
        duplicate.prompt = Some("duplicate prompt".into());
        tracker.on_hook(duplicate, 350);
        assert_eq!(
            tracker.status(400).agent.unwrap().state,
            AgentState::Working
        );
        assert_eq!(
            tracker.status(400).agent.unwrap().prompt.as_deref(),
            Some("build it")
        );
        tracker.on_hook(hook("PostToolUse", Some("turn-one"), 5), 400);
        tracker.on_hook(hook("Stop", Some("turn-one"), 6), 500);
        assert_eq!(tracker.status(500).agent.unwrap().state, AgentState::Review);
        tracker.on_hook(hook("PostToolUse", Some("turn-one"), 7), 600);
        assert_eq!(tracker.status(600).agent.unwrap().state, AgentState::Review);
        // Duplicate hook definitions or a late prompt cannot reopen the finished turn.
        tracker.on_hook(hook("UserPromptSubmit", Some("turn-one"), 8), 650);
        assert_eq!(tracker.status(650).agent.unwrap().state, AgentState::Review);
        tracker.on_hook(hook("UserPromptSubmit", Some("turn-two"), 9), 700);
        tracker.on_hook(hook("Stop", Some("turn-one"), 10), 800);
        let mut old_generation = hook("Stop", Some("turn-two"), 11);
        old_generation.generation = 41;
        tracker.on_hook(old_generation, 900);
        assert_eq!(
            tracker.status(900).agent.unwrap().state,
            AgentState::Working
        );
        tracker.on_hook(hook("Interrupt", Some("turn-two"), 12), 1000);
        assert_eq!(tracker.status(1000).agent.unwrap().state, AgentState::Idle);
        tracker.on_hook(hook("SessionEnd", Some("turn-two"), 13), 1100);
        assert_eq!(tracker.status(1100).agent.unwrap().state, AgentState::Ended);
    }
    #[test]
    fn compaction_and_subagent_events_do_not_complete_the_parent_turn() {
        let mut tracker = Tracker::new("", false).with_identity("session", 42);
        tracker.on_hook(hook("UserPromptSubmit", Some("parent-turn"), 1), 100);
        tracker.on_hook(hook("SessionStart", None, 2), 200);
        tracker.on_hook(hook("SubagentStop", Some("parent-turn"), 3), 300);
        tracker.on_hook(hook("Stop", Some("child-turn"), 4), 400);
        assert_eq!(
            tracker.status(100_000).agent.unwrap().state,
            AgentState::Working
        );
        tracker.on_input(b"\x03", 500);
        tracker.on_hook(hook("PostToolUse", Some("parent-turn"), 6), 600);
        assert_eq!(tracker.status(600).agent.unwrap().state, AgentState::Idle);
    }
    #[test]
    fn retired_conversations_and_legacy_reports_cannot_override_native_status() {
        let mut tracker = Tracker::new("", false).with_identity("session", 42);
        tracker.on_hook(hook("UserPromptSubmit", Some("first-turn"), 1), 100);
        let mut start = hook("SessionStart", None, 2);
        start.conversation = "second-conversation".into();
        tracker.on_hook(start, 200);
        tracker.on_hook(hook("Stop", Some("first-turn"), 3), 300);
        report(&mut tracker, "review", 400);
        let agent = tracker.status(400).agent.unwrap();
        assert_eq!(
            agent.conversation_id.as_deref(),
            Some("second-conversation")
        );
        assert_eq!(agent.state, AgentState::Idle);
        // Resuming the first conversation makes it current again.
        tracker.on_hook(hook("SessionStart", None, 4), 500);
        tracker.on_hook(hook("UserPromptSubmit", Some("resumed-turn"), 5), 600);
        let agent = tracker.status(600).agent.unwrap();
        assert_eq!(
            agent.conversation_id.as_deref(),
            Some("12345678-conversation")
        );
        assert_eq!(agent.state, AgentState::Working);
        let mut late = hook("Stop", Some("second-turn"), 6);
        late.conversation = "second-conversation".into();
        tracker.on_hook(late, 700);
        assert_eq!(
            tracker.status(700).agent.unwrap().state,
            AgentState::Working
        );
    }
    #[test]
    fn nested_runs_cannot_take_over_the_terminals_conversation() {
        let mut tracker = Tracker::new("", false).with_identity("session", 42);
        tracker.on_hook(hook("SessionStart", None, 1), 100);
        tracker.on_hook(hook("UserPromptSubmit", Some("turn"), 2), 200);
        let mut nested = hook("SessionStart", None, 3);
        nested.conversation = "nested-conversation".into();
        nested.source = Some("startup".into());
        tracker.on_hook(nested, 300);
        let mut nested_stop = hook("Stop", Some("nested-turn"), 4);
        nested_stop.conversation = "nested-conversation".into();
        tracker.on_hook(nested_stop, 400);
        tracker.on_hook(hook("PermissionRequest", Some("turn"), 5), 500);
        let agent = tracker.status(500 + APPROVAL_QUIET_MS).agent.unwrap();
        assert_eq!(agent.state, AgentState::NeedsInput);
        assert_eq!(
            agent.conversation_id.as_deref(),
            Some("12345678-conversation")
        );
        // `/clear` starts the terminal's next conversation.
        let mut cleared = hook("SessionStart", None, 6);
        cleared.conversation = "cleared-conversation".into();
        cleared.source = Some("clear".into());
        tracker.on_hook(cleared, 600);
        let agent = tracker.status(600).agent.unwrap();
        assert_eq!(
            agent.conversation_id.as_deref(),
            Some("cleared-conversation")
        );
    }
    #[test]
    fn esc_makes_native_work_and_prompts_unconfirmed() {
        let mut tracker = Tracker::new("", false).with_identity("session", 42);
        tracker.on_hook(hook("UserPromptSubmit", Some("turn"), 1), 100);
        tracker.on_input(b"\x1b", 200);
        let agent = tracker.status(200).agent.unwrap();
        assert_eq!(agent.state, AgentState::Working);
        assert!(!agent.authoritative);
        assert_eq!(
            tracker
                .status(200 + STALE_WORKING_MS + 1)
                .agent
                .unwrap()
                .state,
            AgentState::Idle
        );
        // The provider's next hook confirms the turn went on.
        tracker.on_hook(hook("PermissionRequest", Some("turn"), 3), 300);
        assert!(tracker.status(300).agent.unwrap().authoritative);
        assert_eq!(tracker.approval_pending.as_ref().unwrap().requested_ms, 300);
        tracker.on_input(b"\x1b", 400);
        let agent = tracker.status(400).agent.unwrap();
        assert_eq!((agent.state, agent.since_ms), (AgentState::Idle, 400));
        assert_eq!(agent.message, None);
        assert!(!agent.authoritative);
        assert_eq!(tracker.approval_pending, None);
    }

    #[test]
    fn automatic_approval_stays_working_through_a_long_running_command() {
        let mut tracker = Tracker::new("", false).with_identity("session", 42);
        tracker.on_hook(hook("UserPromptSubmit", Some("turn"), 1), 100);
        tracker.on_hook(hook("PermissionRequest", Some("turn"), 2), 200);
        for now in (1_000..=30_000).step_by(1_000) {
            tracker.on_output(b"\x1b[19;12H\x1b[2m20s \xe2\xa0\x8b\x1b[0m", now);
            let agent = tracker
                .changed(now)
                .and_then(|s| s.agent)
                .unwrap_or_else(|| tracker.status(now).agent.unwrap());
            assert_eq!((agent.state, agent.since_ms), (AgentState::Working, 100));
            assert!(agent.authoritative);
            assert_eq!(agent.message, None);
        }
        tracker.on_hook(hook("PostToolUse", Some("turn"), 3), 30_100);
        assert_eq!(tracker.approval_pending, None);
        assert_eq!(
            tracker.status(100_000).agent.unwrap().state,
            AgentState::Working
        );
        tracker.on_hook(hook("Stop", Some("turn"), 4), 100_100);
        assert_eq!(
            tracker.status(100_100).agent.unwrap().state,
            AgentState::Review
        );
    }

    #[test]
    fn automatic_approvals_preserve_the_start_of_work() {
        let mut tracker = Tracker::new("", false).with_identity("session", 42);
        tracker.on_hook(hook("UserPromptSubmit", Some("turn"), 1), 100);
        for sequence in [2, 4] {
            let now = sequence * 100;
            tracker.on_hook(hook("PermissionRequest", Some("turn"), sequence), now);
            let agent = tracker.status(now).agent.unwrap();
            assert_eq!((agent.state, agent.since_ms), (AgentState::Working, 100));
            tracker.on_hook(hook("PostToolUse", Some("turn"), sequence + 1), now + 100);
            let agent = tracker.status(now + 100).agent.unwrap();
            assert_eq!((agent.state, agent.since_ms), (AgentState::Working, 100));
            assert_eq!(tracker.approval_pending, None);
        }
        assert_eq!(
            tracker.status(100_000).agent.unwrap().state,
            AgentState::Working
        );
    }

    #[test]
    fn a_new_turn_during_pending_approval_starts_its_own_work_time() {
        let mut tracker = Tracker::new("", false).with_identity("session", 42);
        tracker.on_hook(hook("UserPromptSubmit", Some("first"), 1), 100);
        tracker.on_hook(hook("PermissionRequest", Some("first"), 2), 200);
        tracker.on_hook(hook("UserPromptSubmit", Some("second"), 3), 300);
        let agent = tracker.status(300).agent.unwrap();
        assert_eq!((agent.state, agent.since_ms), (AgentState::Working, 300));
        assert_eq!(tracker.approval_pending, None);
    }

    #[test]
    fn compaction_during_pending_approval_keeps_work_and_the_pending_request() {
        let mut tracker = Tracker::new("", false).with_identity("session", 42);
        tracker.on_hook(hook("UserPromptSubmit", Some("turn"), 1), 100);
        tracker.on_hook(hook("PermissionRequest", Some("turn"), 2), 200);
        tracker.on_hook(hook("SessionStart", None, 3), 300);
        let agent = tracker.status(300).agent.unwrap();
        assert_eq!((agent.state, agent.since_ms), (AgentState::Working, 100));
        assert!(agent.authoritative);
        assert_eq!(tracker.approval_pending.as_ref().unwrap().requested_ms, 200);
        assert_eq!(
            tracker.status(3_200).agent.unwrap().state,
            AgentState::NeedsInput
        );
    }

    #[test]
    fn mouse_and_focus_reports_do_not_suppress_approval_activity() {
        let mut tracker = Tracker::new("", false).with_identity("session", 42);
        tracker.on_hook(hook("UserPromptSubmit", Some("turn"), 1), 100);
        tracker.on_hook(hook("PermissionRequest", Some("turn"), 2), 200);
        for now in (1_000..=20_000).step_by(1_000) {
            for input in [
                b"\x1b[<35;10;5M".as_slice(),
                b"\x1b[M !!",
                b"\x1b[I",
                b"\x1b[O",
            ] {
                tracker.on_input(input, now);
                tracker.on_output(b"spinner", now + 1);
                assert_eq!(tracker.last_input_ms, None);
                assert_eq!(tracker.last_text_output_ms, Some(now + 1));
                let agent = tracker.status(now + 1).agent.unwrap();
                assert_eq!((agent.state, agent.since_ms), (AgentState::Working, 100));
                assert!(agent.authoritative);
            }
        }
    }

    #[test]
    fn exiting_cancels_pending_approval_before_later_status_reads() {
        let mut tracker = Tracker::new("", false).with_identity("session", 42);
        tracker.on_hook(hook("UserPromptSubmit", Some("turn"), 1), 100);
        tracker.on_hook(hook("PermissionRequest", Some("turn"), 2), 200);
        tracker.on_exit(300);
        let final_status = tracker.changed(300).unwrap();
        assert_eq!(
            final_status.agent.as_ref().unwrap().state,
            AgentState::Ended
        );
        assert_eq!(tracker.approval_pending, None);
        assert_eq!(tracker.status(100_000), final_status);
        tracker.on_seen(100_100);
        assert_eq!(tracker.changed(100_100).unwrap().agent, final_status.agent);
    }

    #[test]
    fn quiet_approval_keeps_its_message_and_asks_from_confirmation() {
        let mut tracker = Tracker::new("", false).with_identity("session", 42);
        tracker.on_hook(hook("UserPromptSubmit", Some("turn"), 1), 100);
        tracker.on_hook(hook("PermissionRequest", Some("turn"), 2), 200);
        tracker.on_output(b"Allow Bash?", 500);
        let grace = tracker.status(500 + APPROVAL_QUIET_MS - 1).agent.unwrap();
        // Working during the grace, but flagged so a forced prompt can't answer it.
        assert_eq!(
            (grace.state, grace.approval_pending),
            (AgentState::Working, true)
        );
        let agent = tracker.status(500 + APPROVAL_QUIET_MS).agent.unwrap();
        assert!(!agent.approval_pending);
        // A window seen during the grace never saw the prompt, so it asks from now.
        assert_eq!(
            (agent.state, agent.since_ms),
            (AgentState::NeedsInput, 500 + APPROVAL_QUIET_MS)
        );
        assert_eq!(agent.message.as_deref(), Some("Allow Bash?"));
        assert!(agent.authoritative);
        assert_eq!(tracker.approval_pending, None);
        // Once confirmed, incidental output cannot retract the request.
        tracker.on_output(b"redraw", 4_000);
        assert_eq!(tracker.status(4_000).agent.unwrap(), agent);
    }

    #[test]
    fn approval_waits_from_hook_time_and_ignores_input_echo() {
        let mut tracker = Tracker::new("", false).with_identity("session", 42);
        tracker.on_hook(hook("UserPromptSubmit", Some("turn"), 1), 100);
        tracker.on_input(b"\r", 150);
        // Quiet starts at the hook timestamp, even if delivery is delayed.
        tracker.on_hook(hook("PermissionRequest", Some("turn"), 2), 250);
        tracker.on_output(b"echo", 400);
        assert_eq!(
            tracker
                .status(200 + APPROVAL_QUIET_MS - 1)
                .agent
                .unwrap()
                .state,
            AgentState::Working
        );
        let agent = tracker.status(200 + APPROVAL_QUIET_MS).agent.unwrap();
        assert_eq!(
            (agent.state, agent.since_ms),
            (AgentState::NeedsInput, 200 + APPROVAL_QUIET_MS)
        );
    }

    #[test]
    fn approval_ignores_cursor_redraws_and_blinking_titles_across_chunks() {
        let mut tracker = Tracker::new("", false).with_identity("session", 42);
        tracker.on_hook(hook("UserPromptSubmit", Some("turn"), 1), 100);
        tracker.on_hook(hook("PermissionRequest", Some("turn"), 2), 200);
        tracker.on_output(b"Allow Bash?", 300);
        // Captured from a real Codex 0.162.1 approval dialog. Its OSC title keeps
        // blinking while the screen text is static; either terminator is valid.
        for (data, now) in [
            (
                b"\x1b[?2026h\x1b[0m\x1b[22;3H\x1b[?25h\x1b[?2026l".as_slice(),
                1_000,
            ),
            (b"\x1b]0;[ ! ] Action Req", 1_500),
            (
                b"uired | probe\x07\x1b]0;[ . ] Action Required | probe\x1b",
                2_000,
            ),
            (b"\\\x1b[?2026", 2_500),
            (b"h\x1b[0m\x1b[?2026l", 3_000),
        ] {
            tracker.on_output(data, now);
            assert_eq!(
                tracker.status(now).agent.unwrap().state,
                AgentState::Working
            );
        }
        let status = tracker.status(300 + APPROVAL_QUIET_MS);
        assert_eq!(status.last_output_ms, Some(3_000));
        assert_eq!(status.agent.unwrap().state, AgentState::NeedsInput);
    }

    #[test]
    fn permission_notification_confirms_approval_even_with_output() {
        let mut tracker = Tracker::new("", false).with_identity("session", 42);
        tracker.on_hook(hook("UserPromptSubmit", Some("turn"), 1), 100);
        tracker.on_hook(hook("PermissionRequest", Some("turn"), 2), 200);
        tracker.on_output(b"animation", 290);
        let mut notification = hook("Notification", Some("turn"), 3);
        notification.message = Some("Please approve".into());
        tracker.on_hook(notification, 300);
        let agent = tracker.status(300).agent.unwrap();
        assert_eq!(agent.state, AgentState::NeedsInput);
        assert_eq!(agent.message.as_deref(), Some("Please approve"));
        assert!(agent.authoritative);
        assert_eq!(tracker.approval_pending, None);
    }

    #[test]
    fn a_new_permission_request_gets_grace_even_after_a_confirmed_prompt() {
        for notification in [false, true] {
            let mut tracker = Tracker::new("", false).with_identity("session", 42);
            tracker.on_hook(hook("UserPromptSubmit", Some("turn"), 1), 100);
            tracker.on_hook(hook("PermissionRequest", Some("turn"), 2), 200);
            if notification {
                tracker.on_hook(hook("Notification", Some("turn"), 3), 300);
            }
            assert_eq!(
                tracker.status(3_200).agent.unwrap().state,
                AgentState::NeedsInput
            );
            let mut next = hook("PermissionRequest", Some("turn"), 4);
            next.at_ms = 4_000;
            next.message = Some("Allow the next tool?".into());
            tracker.on_hook(next, 4_000);
            let working = tracker.status(4_000).agent.unwrap();
            assert_eq!(working.state, AgentState::Working);
            assert!(working.authoritative);
            assert_eq!(working.message, None);
            assert_eq!(
                tracker.status(6_999).agent.unwrap().state,
                AgentState::Working
            );
            let waiting = tracker.status(7_000).agent.unwrap();
            assert_eq!(
                (waiting.state, waiting.since_ms),
                (AgentState::NeedsInput, 7_000)
            );
            assert_eq!(waiting.message.as_deref(), Some("Allow the next tool?"));
        }
    }

    #[test]
    fn consecutive_automatic_approvals_get_fresh_grace_and_keep_work_time() {
        let mut tracker = Tracker::new("", false).with_identity("session", 42);
        tracker.on_hook(hook("UserPromptSubmit", Some("turn"), 1), 100);
        tracker.on_hook(hook("PermissionRequest", Some("turn"), 2), 200);
        tracker.on_output(b"running", 2_000);
        let mut next = hook("PermissionRequest", Some("turn"), 3);
        next.at_ms = 4_000;
        tracker.on_hook(next.clone(), 4_000);
        assert_eq!(
            tracker.approval_pending.as_ref().unwrap().requested_ms,
            4_000
        );
        assert_eq!(tracker.status(5_000).agent.unwrap().since_ms, 100);
        // The same journal entry is rejected rather than restarting grace.
        tracker.on_hook(next, 6_000);
        assert_eq!(
            tracker.approval_pending.as_ref().unwrap().requested_ms,
            4_000
        );
        assert_eq!(
            tracker.status(6_999).agent.unwrap().state,
            AgentState::Working
        );
        assert_eq!(
            tracker.status(7_000).agent.unwrap().state,
            AgentState::NeedsInput
        );
    }

    #[test]
    fn claude_permission_requests_need_input_at_once() {
        let mut tracker = Tracker::new("", false).with_identity("session", 42);
        let mut prompt = hook("UserPromptSubmit", Some("turn"), 1);
        prompt.provider = crate::adapters::Adapter::Claude;
        tracker.on_hook(prompt, 100);
        let mut request = hook("PermissionRequest", Some("turn"), 2);
        request.provider = crate::adapters::Adapter::Claude;
        tracker.on_hook(request, 200);
        assert_eq!(tracker.approval_pending, None);
        let agent = tracker.status(200).agent.unwrap();
        assert_eq!((agent.state, agent.since_ms), (AgentState::NeedsInput, 200));
    }

    #[test]
    fn echoed_navigation_keys_do_not_extend_the_approval_grace() {
        let mut tracker = Tracker::new("", false).with_identity("session", 42);
        tracker.on_hook(hook("UserPromptSubmit", Some("turn"), 1), 100);
        tracker.on_hook(hook("PermissionRequest", Some("turn"), 2), 200);
        // Arrow keys redraw the highlighted option; that echo isn't activity.
        for now in (1_000..3_000).step_by(500) {
            tracker.on_input(b"\x1b[B", now);
            tracker.on_output(b"> Yes", now + 50);
        }
        assert_eq!(
            tracker.status(200 + APPROVAL_QUIET_MS).agent.unwrap().state,
            AgentState::NeedsInput
        );
    }

    #[test]
    fn exiting_leaves_self_reported_states_alone() {
        let mut tracker = Tracker::new("", false);
        tracker.on_report("working", (SystemTime::UNIX_EPOCH, 7), 100);
        tracker.on_exit(200);
        assert_eq!(
            tracker.status(200).agent.unwrap().state,
            AgentState::Working
        );
    }

    #[test]
    fn answering_or_interrupting_pending_approval_clears_it() {
        for (input, expected) in [
            (b"y".as_slice(), AgentState::Working),
            ("是".as_bytes(), AgentState::Working),
            (b"\r", AgentState::Working),
            (b"\x1b", AgentState::Idle),
            (b"\x03", AgentState::Idle),
        ] {
            let mut tracker = Tracker::new("", false).with_identity("session", 42);
            tracker.on_hook(hook("UserPromptSubmit", Some("turn"), 1), 100);
            tracker.on_hook(hook("PermissionRequest", Some("turn"), 2), 200);
            tracker.on_input(input, 300);
            assert_eq!(tracker.approval_pending, None);
            let agent = tracker.status(300 + APPROVAL_QUIET_MS).agent.unwrap();
            assert_eq!(agent.state, expected);
            assert_eq!(agent.message, None);
            if expected == AgentState::Working {
                // A denial sends no hook, so the kept work decays once quiet.
                assert!(!agent.authoritative);
                assert_eq!(agent.since_ms, 100);
                assert_eq!(
                    tracker.status(100_000).agent.unwrap().state,
                    AgentState::Idle
                );
            } else if input == b"\x1b" {
                assert!(!agent.authoritative);
            }
        }
    }

    #[test]
    fn accepted_hooks_clear_pending_approval_and_rejected_hooks_preserve_it() {
        for event in [
            "PreToolUse",
            "PostToolUse",
            "Stop",
            "Interrupt",
            "SessionEnd",
        ] {
            let mut tracker = Tracker::new("", false).with_identity("session", 42);
            tracker.on_hook(hook("UserPromptSubmit", Some("turn"), 1), 100);
            tracker.on_hook(hook("PermissionRequest", Some("turn"), 2), 200);
            tracker.on_hook(hook("PostToolUse", Some("other-turn"), 3), 300);
            assert_eq!(tracker.approval_pending.as_ref().unwrap().requested_ms, 200);
            tracker.on_hook(hook(event, Some("turn"), 4), 400);
            assert_eq!(tracker.approval_pending, None, "{event}");
        }
        let mut tracker = Tracker::new("", false).with_identity("session", 42);
        tracker.on_hook(hook("UserPromptSubmit", Some("turn"), 1), 100);
        tracker.on_hook(hook("PermissionRequest", Some("turn"), 2), 200);
        tracker.on_hook(hook("UserPromptSubmit", None, 3), 300);
        assert_eq!(tracker.approval_pending, None);
        assert!(tracker.status(300 + APPROVAL_QUIET_MS).agent.is_none());
    }
    #[test]
    fn legacy_status_history_deserializes_without_hook_metadata() {
        let report: AgentReport = serde_json::from_str(
            r#"{"state":"working","sinceMs":100,"message":null,"prompt":null}"#,
        )
        .unwrap();
        assert!(!report.authoritative);
    }
    #[test]
    fn a_prompt_without_turn_identity_returns_to_output_fallback() {
        let mut tracker = Tracker::new("", false).with_identity("session", 42);
        tracker.on_hook(hook("SessionStart", None, 1), 100);
        tracker.on_hook(hook("UserPromptSubmit", None, 2), 200);
        assert!(tracker.status(200).agent.is_none());
        tracker.on_output(b"working animation", 210);
        assert!(tracker.status(210).active);
        assert!(!tracker.status(10_000).active);
    }
    /// Pinned to desktop `activity.ts` `KINDS`: change both together.
    #[test]
    fn tools_classify_into_the_kinds_the_desktop_mirrors() {
        use ActivityKind::{Command, Edit, Explore, Other, Task};
        for (tool, kind) in [
            ("Read", Explore),
            ("Grep", Explore),
            ("Glob", Explore),
            ("LS", Explore),
            ("WebFetch", Explore),
            ("WebSearch", Explore),
            ("Edit", Edit),
            ("Write", Edit),
            ("MultiEdit", Edit),
            ("NotebookEdit", Edit),
            ("Bash", Command),
            ("Task", Task),
            ("Agent", Task),
            ("read_file", Other),
            ("TodoWrite", Other),
        ] {
            assert_eq!(ActivityKind::of(tool), kind, "{tool}");
        }
    }
    #[test]
    fn an_interrupted_tool_is_not_counted_as_a_failure() {
        let mut tracker = Tracker::new("", false).with_identity("session", 42);
        tracker.on_hook(hook("SessionStart", None, 1), 100);
        tracker.on_hook(hook("UserPromptSubmit", Some("turn"), 2), 200);
        let mut tool = hook("PreToolUse", Some("turn"), 3);
        tool.tool = Some("Bash".into());
        tracker.on_hook(tool, 300);
        let mut interrupted = hook("PostToolUseFailure", Some("turn"), 4);
        interrupted.interrupt = true;
        tracker.on_hook(interrupted, 400);
        assert_eq!(tracker.progress()[0].failed, 0);
        tracker.on_hook(hook("PostToolUseFailure", Some("turn"), 5), 500);
        assert_eq!(tracker.progress()[0].failed, 1);
    }
    #[test]
    fn turn_progress_counts_past_the_activity_window_and_keeps_failures_and_plans() {
        let mut tracker = Tracker::new("", false).with_identity("session", 42);
        tracker.on_hook(hook("SessionStart", None, 1), 100);
        tracker.on_hook(hook("UserPromptSubmit", Some("turn"), 2), 200);
        let tool = |sequence, name: &str| {
            let mut e = hook("PreToolUse", Some("turn"), sequence);
            e.tool = Some(name.into());
            e
        };
        for seq in 3..63 {
            let name =
                ["Read", "Edit", "Bash", "Task", "TodoWrite"][usize::try_from(seq).unwrap() % 5];
            let mut e = tool(seq, name);
            if name == "TodoWrite" {
                e.plan = Some(vec![PlanStep {
                    text: format!("step {seq}"),
                    active: None,
                    status: PlanStatus::InProgress,
                }]);
            }
            tracker.on_hook(e, seq * 100);
        }
        tracker.on_hook(hook("PostToolUseFailure", Some("turn"), 63), 6300);
        let mut other_turn = hook("PostToolUseFailure", Some("other"), 64);
        other_turn.tool = Some("Bash".into());
        tracker.on_hook(other_turn, 6400);
        assert_eq!(tracker.activity().len(), ACTIVITY_LIMIT);
        assert_eq!(tracker.activity()[0].kind, ActivityKind::Task);
        let progress = tracker.progress();
        assert_eq!(progress.len(), 1);
        assert_eq!(progress[0].turn.as_deref(), Some("turn"));
        assert_eq!(
            progress[0].counts,
            ActivityCounts {
                explore: 12,
                edit: 12,
                command: 12,
                task: 12,
                other: 12
            }
        );
        assert_eq!(progress[0].failed, 1);
        assert_eq!(progress[0].plan.as_ref().unwrap()[0].text, "step 59");
        // Each change is delivered, but one turn only once per drain in its latest form.
        assert_eq!(tracker.drain_progress(), progress);
        assert!(tracker.drain_progress().is_empty());
        // A tool without a plan keeps the turn's last plan.
        tracker.on_hook(tool(65, "Read"), 6500);
        assert_eq!(
            tracker.drain_progress()[0].plan.as_ref().unwrap()[0].text,
            "step 59"
        );
        // Older journals' activity has no kind and classifies its tool.
        let legacy: Activity = serde_json::from_str(
            r#"{"sequence":1,"atMs":1,"tool":"Grep","target":null,"turn":null}"#,
        )
        .unwrap();
        assert_eq!(legacy.kind, ActivityKind::Explore);
    }
    #[test]
    fn turnless_tools_keep_activity_but_no_progress() {
        let mut tracker = Tracker::new("", false).with_identity("session", 42);
        tracker.on_hook(hook("SessionStart", None, 1), 100);
        tracker.on_hook(hook("UserPromptSubmit", None, 2), 200);
        let mut e = hook("PreToolUse", None, 3);
        e.tool = Some("Read".into());
        tracker.on_hook(e, 300);
        assert_eq!(tracker.activity().len(), 1);
        assert!(tracker.progress().is_empty());
        assert!(tracker.drain_progress().is_empty());
    }
    #[test]
    fn turn_progress_keeps_the_newest_twenty_turns() {
        let mut tracker = Tracker::new("", false).with_identity("session", 42);
        tracker.on_hook(hook("SessionStart", None, 1), 100);
        let mut seq = 2;
        for turn in 0..25 {
            let id = format!("turn-{turn}");
            tracker.on_hook(hook("UserPromptSubmit", Some(&id), seq), seq * 100);
            let mut e = hook("PreToolUse", Some(&id), seq + 1);
            e.tool = Some("Bash".into());
            tracker.on_hook(e, (seq + 1) * 100);
            seq += 2;
        }
        let progress = tracker.progress();
        assert_eq!(progress.len(), PROGRESS_TURNS);
        assert_eq!(progress[0].turn.as_deref(), Some("turn-5"));
        assert_eq!(progress.last().unwrap().turn.as_deref(), Some("turn-24"));
        assert!(progress.iter().all(|p| p.counts.command == 1));
    }
    #[test]
    fn accepted_activity_uses_journal_identity_rejects_stale_events_and_retains_fifty() {
        let mut tracker = Tracker::new("", false).with_identity("session", 42);
        tracker.on_hook(hook("SessionStart", None, 1), 100);
        tracker.on_hook(hook("UserPromptSubmit", Some("turn"), 2), 200);
        let tool = |sequence| {
            let mut e = hook("PreToolUse", Some("turn"), sequence);
            e.tool = Some("Read".into());
            e.target = Some("src/lib.rs".into());
            e.file_target = true;
            e
        };
        let mut stale = tool(3);
        stale.generation = 41;
        tracker.on_hook(stale, 300);
        let mut nested = tool(3);
        nested.conversation = "nested".into();
        tracker.on_hook(nested, 300);
        let mut wrong_turn = tool(4);
        wrong_turn.turn = Some("other".into());
        tracker.on_hook(wrong_turn, 400);
        assert!(tracker.activity().is_empty());
        for seq in 5..=64 {
            tracker.on_hook(tool(seq), seq * 100);
        }
        tracker.on_hook(tool(64), 6500);
        let activity = tracker.activity();
        assert_eq!(activity.len(), 50);
        assert_eq!(activity.first().unwrap().sequence, 15);
        assert_eq!(activity.last().unwrap().sequence, 64);
        assert_eq!(tracker.drain_activity().len(), 60);
        assert!(tracker.drain_activity().is_empty());
        tracker.on_hook(hook("Stop", Some("turn"), 65), 6500);
        tracker.on_hook(tool(66), 6600);
        assert_eq!(tracker.activity(), activity);
        let restored: Vec<Activity> =
            serde_json::from_str(&serde_json::to_string(&activity).unwrap()).unwrap();
        assert_eq!(restored, activity);
        assert!(
            Tracker::new("", false)
                .with_identity("session", 43)
                .activity()
                .is_empty()
        );
    }
    #[test]
    fn replies_obey_generation_conversation_and_turn_identity_and_retain_twenty() {
        let mut tracker = Tracker::new("", false).with_identity("session", 1);
        // Use the same identity as the existing hook fixtures.
        let identity = hook("SessionStart", None, 1);
        tracker = tracker.with_identity(&identity.session, identity.generation);
        tracker.on_hook(identity, 100);
        tracker.on_hook(hook("UserPromptSubmit", Some("turn"), 2), 200);
        let stop = |sequence| {
            let mut e = hook("Stop", Some("turn"), sequence);
            e.reply = Some("Final reply".into());
            e
        };
        let mut wrong = stop(3);
        wrong.generation += 1;
        tracker.on_hook(wrong, 300);
        let mut nested = stop(4);
        nested.conversation = "nested".into();
        tracker.on_hook(nested, 400);
        let mut turn = stop(5);
        turn.turn = Some("other".into());
        tracker.on_hook(turn, 500);
        assert!(tracker.replies().is_empty());
        tracker.on_hook(stop(6), 600);
        tracker.on_hook(stop(7), 700);
        assert_eq!(tracker.replies().len(), 1);
        for i in 0..25 {
            let name = format!("turn-{i}");
            tracker.on_hook(
                hook("UserPromptSubmit", Some(&name), 8 + i * 2),
                800 + i * 200,
            );
            let mut e = hook("Stop", Some(&name), 9 + i * 2);
            e.reply = Some(name);
            tracker.on_hook(e, 900 + i * 200);
        }
        assert_eq!(tracker.replies().len(), 20);
        let drained = tracker.drain_replies();
        assert_eq!(drained.len(), 26);
        assert_eq!(drained[0].0, None);
        assert!(
            drained
                .windows(2)
                .all(|pair| pair[1].0 == Some(pair[0].1.sequence))
        );
        assert!(tracker.drain_replies().is_empty());
        let restored: Vec<Reply> =
            serde_json::from_value(serde_json::to_value(tracker.replies()).unwrap()).unwrap();
        assert_eq!(restored, tracker.replies());
    }
    #[test]
    fn user_question_waits_for_input_until_the_tool_returns() {
        let start = hook("UserPromptSubmit", Some("turn"), 1);
        let mut tracker = Tracker::new("", false).with_identity(&start.session, start.generation);
        tracker.on_hook(start, 100);
        let mut question = hook("PreToolUse", Some("turn"), 2);
        question.tool = Some("AskUserQuestion".into());
        question.message = Some("Which behavior?".into());
        question.questions = Some(vec![crate::agent_hooks::UserQuestion {
            question: "Which behavior?".into(),
            header: String::new(),
            multi_select: false,
            options: vec![],
        }]);
        tracker.on_hook(question, 200);
        let report = tracker.report.as_ref().unwrap();
        assert_eq!(report.state, AgentState::NeedsInput);
        assert_eq!(
            report.questions.as_ref().unwrap()[0].question,
            "Which behavior?"
        );
        // Claude's menu notification, once Chat hands the question back, keeps it.
        tracker.on_hook(hook("Notification", Some("turn"), 3), 250);
        let report = tracker.report.as_ref().unwrap();
        assert_eq!(report.state, AgentState::NeedsInput);
        assert!(report.questions.is_some());
        tracker.on_hook(hook("PostToolUse", Some("turn"), 4), 300);
        let report = tracker.report.as_ref().unwrap();
        assert_eq!(report.state, AgentState::Working);
        assert!(report.questions.is_none());
    }

    #[test]
    fn a_rejected_model_is_kept_until_the_next_turn() {
        let refusal = "The 'x' model is not supported when using Codex with a ChatGPT account.";
        let conversation = "12345678-conversation";
        // Claude, Antigravity and Muse report it through their failed-turn hook.
        let mut tracker = Tracker::new("", false)
            .with_identity("session", 42)
            .with_model(Some("x".into()));
        tracker.on_hook(hook("UserPromptSubmit", Some("turn-1"), 2), 200);
        let mut failure = hook("StopFailure", Some("turn-1"), 3);
        failure.error = Some("Model x is overloaded".into());
        tracker.on_hook(failure.clone(), 300);
        assert_eq!(tracker.status(300).model_rejected, None);
        tracker.on_hook(hook("UserPromptSubmit", Some("turn-2"), 4), 400);
        failure.error = Some(refusal.into());
        failure.turn = Some("turn-2".into());
        failure.sequence = 5;
        tracker.on_hook(failure, 500);
        let status = tracker.status(500);
        assert_eq!(status.model_rejected.as_deref(), Some(refusal));
        assert_eq!(status.agent.unwrap().state, AgentState::Idle);
        tracker.on_hook(hook("UserPromptSubmit", Some("turn-3"), 6), 600);
        assert_eq!(tracker.status(600).model_rejected, None);

        // Codex reports it only in its transcript.
        let at_ms = tracker.turn_started_ms.unwrap();
        let mut failed = crate::agent_context::FailedTurn {
            at_ms,
            message: "Server overloaded".into(),
            ..Default::default()
        };
        tracker.on_failed_turn(conversation, &failed, 700);
        assert_eq!(
            tracker.status(700).agent.unwrap().state,
            AgentState::Working,
            "another error is left to the provider's hooks"
        );
        failed.message = refusal.into();
        tracker.on_failed_turn(conversation, &failed, 800);
        let status = tracker.status(800);
        assert_eq!(status.model_rejected.as_deref(), Some(refusal));
        let agent = status.agent.unwrap();
        assert_eq!(agent.state, AgentState::Idle);
        assert_eq!(agent.limit_stopped_ms, None);
    }

    #[test]
    fn a_failed_startup_names_the_rejected_model_unless_a_turn_finished() {
        let output = b"\x1b[31merror: invalid model selection (--model \"x\")\x1b[0m\r\nAvailable models:\r\n  y\r\n";
        let tracker = |model: Option<&str>| {
            Tracker::new("", false)
                .with_identity("session", 42)
                .with_model(model.map(Into::into))
        };
        let mut rejected = tracker(Some("x"));
        rejected.on_failed_exit(output);
        assert_eq!(
            rejected.status(0).model_rejected.as_deref(),
            Some("error: invalid model selection (--model \"x\")")
        );
        let mut default = tracker(None);
        default.on_failed_exit(output);
        assert_eq!(default.status(0).model_rejected, None);
        let mut stopped = tracker(Some("x"));
        stopped.on_stop();
        stopped.on_failed_exit(output);
        assert_eq!(stopped.status(0).model_rejected, None);
        let mut finished = tracker(Some("x"));
        finished.on_hook(hook("UserPromptSubmit", Some("turn"), 2), 200);
        finished.on_hook(hook("Stop", Some("turn"), 3), 300);
        finished.on_failed_exit(output);
        assert_eq!(finished.status(300).model_rejected, None);
    }

    #[test]
    fn terminal_waits_only_clear_matching_calls() {
        let mut tracker = Tracker::new("", false);
        tracker.track_terminal_wait(Some("active".into()), 1);
        tracker.track_terminal_wait(None, 2);
        tracker.clear_terminal_wait(Some("already-decided"));
        assert_eq!(tracker.terminal_waits.len(), 2);
        tracker.clear_terminal_wait(None);
        assert_eq!(tracker.terminal_waits, vec![(Some("active".into()), 1)]);
    }

    #[test]
    fn parallel_antigravity_confirmable_tools_track_waits_by_tool_call_id() {
        let mut tracker = Tracker::new("", false).with_identity("session", 42);
        let agy = |event: &str, tool: Option<&str>, id: Option<&str>, seq: u64, at_ms: u64| {
            let mut h = hook(event, Some("turn"), seq);
            h.provider = crate::adapters::Adapter::Antigravity;
            h.tool = tool.map(Into::into);
            h.tool_call_id = id.map(Into::into);
            h.at_ms = at_ms;
            h
        };
        tracker.on_hook(agy("UserPromptSubmit", None, None, 1, 1_000), 1_000);
        tracker.on_hook(agy("PreToolUse", Some("Bash"), Some("c1"), 2, 1_100), 1_100);
        tracker.on_hook(agy("PreToolUse", Some("Edit"), Some("c2"), 3, 1_200), 1_200);
        let after_wait = 1_200 + TERMINAL_CONFIRM_QUIET_MS;
        assert_eq!(
            tracker.status(after_wait).agent.unwrap().state,
            AgentState::NeedsInput
        );
        // Finishing c1 must not clear the pending confirmation wait for c2.
        tracker.on_hook(
            agy("PostToolUse", Some("Bash"), Some("c1"), 4, after_wait + 1),
            after_wait + 1,
        );
        tracker.on_output(b"c1 done\n", after_wait + 1);
        let quiet_at = after_wait + 1 + TERMINAL_CONFIRM_QUIET_MS;
        let agent = tracker.status(quiet_at).agent.unwrap();
        assert_eq!(agent.state, AgentState::NeedsInput);
        assert_eq!(agent.message.as_deref(), Some(TERMINAL_CONFIRM_MESSAGE));
        assert!(!agent.authoritative);

        // Once every outstanding confirmable tool finishes (including via failure), no wait fires.
        let mut done = Tracker::new("", false).with_identity("session", 42);
        done.on_hook(agy("UserPromptSubmit", None, None, 1, 1_000), 1_000);
        done.on_hook(agy("PreToolUse", Some("Bash"), Some("c1"), 2, 1_100), 1_100);
        done.on_hook(agy("PreToolUse", Some("Edit"), Some("c2"), 3, 1_200), 1_200);
        done.on_hook(
            agy("PostToolUseFailure", Some("Bash"), Some("c1"), 4, 2_000),
            2_000,
        );
        done.on_hook(
            agy("PostToolUse", Some("Edit"), Some("c2"), 5, 2_100),
            2_100,
        );
        assert_eq!(
            done.status(2_100 + TERMINAL_CONFIRM_QUIET_MS)
                .agent
                .unwrap()
                .state,
            AgentState::Working
        );
    }

    #[test]
    fn stop_failure_preserves_message_and_records_failed_reply_outside_bootstrap() {
        let mut tracker = Tracker::new("", false)
            .with_identity("session", 42)
            .with_model(Some("x".into()));
        tracker.on_hook(hook("UserPromptSubmit", Some("turn-1"), 1), 100);
        let mut failure = hook("StopFailure", Some("turn-1"), 2);
        failure.provider = crate::adapters::Adapter::Antigravity;
        failure.error = Some("HTTP 429: Resource exhausted".into());
        failure.message = Some("HTTP 429: Resource exhausted".into());
        failure.usage_limit = true;
        tracker.on_hook(failure, 200);
        let agent = tracker.status(200).agent.unwrap();
        assert_eq!(agent.state, AgentState::Idle);
        assert_eq!(
            agent.message.as_deref(),
            Some("HTTP 429: Resource exhausted")
        );
        assert_eq!(agent.limit_stopped_ms, Some(200));
        assert_eq!(tracker.replies().len(), 1);
        assert!(tracker.replies()[0].failed);
        assert_eq!(tracker.replies()[0].text, "HTTP 429: Resource exhausted");
        // A failed reply must not suppress startup model-rejection scanning on exit.
        tracker.on_failed_exit(b"error: invalid model selection (--model \"x\")\r\n");
        assert!(tracker.status(300).model_rejected.is_some());

        // A failed bootstrap turn preserves its message without emitting a chat reply.
        let mut boot = Tracker::new("", false)
            .with_identity("session", 42)
            .with_chat_startup(true);
        boot.on_hook(hook("UserPromptSubmit", Some("boot"), 1), 100);
        let mut boot_fail = hook("StopFailure", Some("boot"), 2);
        boot_fail.provider = crate::adapters::Adapter::Antigravity;
        boot_fail.message = Some("upstream timeout".into());
        boot.on_hook(boot_fail, 200);
        assert_eq!(boot.chat_startup(), Some(ChatStartup::Pending));
        assert_eq!(
            boot.status(200).agent.unwrap().message.as_deref(),
            Some("upstream timeout")
        );
        assert!(boot.replies().is_empty());
    }
}
