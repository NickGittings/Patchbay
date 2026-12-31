//! Durable chat ownership and inbox. Visible history is deliberately not a source of truth.
use super::*;
use crate::session::Request;
use anyhow::{Context, bail};

/// Transport confirmed that a team prompt was refused before any text was pasted.
#[derive(Debug)]
pub struct DeliveryRefused(pub String);
impl std::fmt::Display for DeliveryRefused {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}
impl std::error::Error for DeliveryRefused {}

/// The reserved recipient for messages addressed to the team lead.
pub const LEAD_RECIPIENT: &str = "lead";

const MESSAGE_LIMIT: usize = 64 * 1024;
const WORKER_ROLE: &str = "worker";
const TASK_ROLE: &str = "task";
// Mirrors the desktop's early startAgent failure in chatTeams.ts.
const SUB_BUILDERS_OFF: &str = "Sub-builders are off (Settings → Agent roles → Sub-builders). Use a stage such as startPlan, startBuild or startAuto, or ask the user to turn sub-builders on.";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Lead {
    pub session_id: String,
    pub generation: u64,
    pub conversation: Option<String>,
    pub preset: TerminalSpec,
}
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Checkpoint {
    pub goal: String,
    pub constraints: String,
    pub decisions: String,
    pub remaining: String,
    pub validation: String,
}
impl Checkpoint {
    fn is_empty(&self) -> bool {
        self.goal.trim().is_empty()
            && self.constraints.trim().is_empty()
            && self.decisions.trim().is_empty()
            && self.remaining.trim().is_empty()
            && self.validation.trim().is_empty()
    }
}
/// Fingerprint of a handoff delivered to the lead, so relaunch or Continue work
/// skips repeats into the same uncompacted conversation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HandoffRecord {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conversation: Option<String>,
    #[serde(default)]
    pub generation: u64,
    pub hash: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub compaction_ms: Option<u64>,
}
/// Fingerprint of an undelivered handoff message, promoted to `last_handoff` on delivery.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingHandoff {
    pub message_id: String,
    #[serde(flatten)]
    pub record: HandoffRecord,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DeliveryState {
    Pending,
    Sending,
    Delivered,
    Uncertain,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Message {
    pub id: String,
    pub sequence: u64,
    pub sender: String,
    pub recipient: String,
    pub assignment: Option<String>,
    pub text: String,
    pub state: DeliveryState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub settled_ms: Option<u64>,
    pub generation: Option<u64>,
    /// Waits for the recipient's next turn instead of starting one.
    #[serde(default)]
    pub passive: bool,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Delivery {
    pub recipient: String,
    pub generation: u64,
    pub ready_since: u64,
    pub ids: Vec<String>,
    pub text: String,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LeadLaunch {
    pub metadata: crate::session::Metadata,
    pub spec: SessionSpec,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Reset {
    #[serde(default)]
    pub launch: Option<LeadLaunch>,
    pub id: String,
    pub next_session: String,
    pub phase: ResetPhase,
    pub clear_history: bool,
    /// The user chose a new lead: replace it now, even mid-turn or while work is paused.
    #[serde(default)]
    pub interrupt_current: bool,
    /// The worktree's task finished: the new lead starts without its checkpoint or results.
    #[serde(default)]
    pub complete_task: bool,
    pub error: Option<String>,
    /// Resume this earlier provider conversation instead of starting a fresh one.
    #[serde(default)]
    pub conversation: Option<String>,
    /// The saved chat this replacement opens. Opaque to core; the frontend owns chats.
    #[serde(default)]
    pub chat: Option<String>,
    /// `ResumeConversation` confirmed it resumed the chat's provider conversation.
    #[serde(default)]
    pub resumed: bool,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ResetPhase {
    Queued,
    Launching,
    Failed,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Handoff {
    #[serde(default)]
    pub started_ms: u64,
    pub id: String,
    pub session_id: String,
    pub generation: u64,
    pub text: String,
    pub clear_history: bool,
    #[serde(default)]
    pub complete_task: bool,
    /// The lead this replacement ended, recorded before the team moved on, so its chat can
    /// be saved with a conversation to resume.
    #[serde(default)]
    pub previous: Option<PreviousLead>,
    /// The saved chat the replacement opened, if any.
    #[serde(default)]
    pub chat: Option<String>,
    /// The replacement resumed the chat's own provider conversation.
    #[serde(default)]
    pub resumed: bool,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviousLead {
    pub session_id: String,
    pub conversation: Option<String>,
    pub preset_name: String,
    pub adapter: Option<crate::adapters::Adapter>,
}
/// Work settled before a task completed. It stays stored but leaves later lead handoffs.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FinishedWork {
    #[serde(default)]
    pub rounds: std::collections::BTreeSet<String>,
    #[serde(default)]
    pub information: std::collections::BTreeSet<String>,
    #[serde(default)]
    pub workflows: std::collections::BTreeSet<String>,
    /// Completions already decided, so a retry after any outcome changes nothing.
    #[serde(default)]
    pub tasks: std::collections::BTreeSet<String>,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScopeReservation {
    pub generation: u64,
    pub components: Vec<String>,
    #[serde(default)]
    pub paths: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum WorkflowAction {
    StartAgent,
    StartTask,
    StartPlan,
    StartBuild,
    StartReview,
    StartFix,
    StartMerge,
    StartCouncilReview,
    StartAuto,
    PauseAuto,
    ResumeAuto,
    SetAutoStage,
    SkipAutoStage,
    RetryAuto,
    ScheduleAutoResume,
    CancelAutoResume,
    SetAutoUsageResume,
    CreateWorktree,
    StopAuto,
    /// Stops one agent's process, keeping its worktree and session.
    CloseAgent,
    /// Sets the user's "Automatically clean up worktrees after Auto and Chat lead merges" setting.
    SetWorktreeCleanup,
    /// Saved by another Patchbay build; kept so the shared store still loads.
    #[serde(other)]
    Unknown,
}

impl WorkflowAction {
    /// Stages run by one agent, whose session the request's saved result names. Mirrors the
    /// desktop's `LEAD_STAGE_ACTIONS`.
    #[must_use]
    pub fn is_agent_stage(self) -> bool {
        matches!(
            self,
            Self::StartPlan | Self::StartBuild | Self::StartFix | Self::StartMerge
        )
    }
    /// Controls that start no work: they halt an Auto run or one agent, or change the cleanup
    /// setting. They run while work is paused or stopped and are never held.
    #[must_use]
    pub fn halts(self) -> bool {
        matches!(
            self,
            Self::CancelAutoResume
                | Self::PauseAuto
                | Self::StopAuto
                | Self::CloseAgent
                | Self::SetWorktreeCleanup
        )
    }
    fn controls_auto(self) -> bool {
        matches!(
            self,
            Self::PauseAuto
                | Self::ResumeAuto
                | Self::StopAuto
                | Self::SetAutoStage
                | Self::SkipAutoStage
                | Self::RetryAuto
                | Self::ScheduleAutoResume
                | Self::CancelAutoResume
                | Self::SetAutoUsageResume
        )
    }
    /// Worktree stages stay active until their agents finish, so they never overlap.
    fn is_stage(self) -> bool {
        matches!(
            self,
            Self::StartPlan
                | Self::StartBuild
                | Self::StartReview
                | Self::StartFix
                | Self::StartMerge
                | Self::StartCouncilReview
        )
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum WorkflowState {
    Queued,
    Waiting,
    Starting,
    /// Left over when work paused or stopped: it waits for the user to resume or discard it.
    Held,
    Running,
    Completed,
    Uncertain,
    Failed,
    /// An Auto run paused or waits for the user, rather than failing.
    NeedsUser,
    /// Saved by another Patchbay build; kept so the shared store still loads.
    #[serde(other)]
    Unknown,
}

impl WorkflowState {
    pub(super) fn settled_label(self) -> Option<&'static str> {
        match self {
            Self::Completed => Some("completed"),
            Self::Failed => Some("failed"),
            Self::NeedsUser => Some("needs user"),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowRequest {
    pub id: String,
    pub action: WorkflowAction,
    pub settings: serde_json::Value,
    pub state: WorkflowState,
    pub result: Option<String>,
    #[serde(default)]
    pub council: Option<(CouncilSettings, Vec<TerminalSpec>)>,
    #[serde(default)]
    pub council_run: Option<serde_json::Value>,
    /// What a settled `startAuto` still follows: its run, which goes on after the result.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub follow: Option<serde_json::Value>,
    /// The open chat that owns a `startTask` request.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chat_id: Option<String>,
    /// Display title of the owning chat, for cross-chat summaries.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chat_title: Option<String>,
    /// When the request was created, in Unix milliseconds.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created_ms: Option<u64>,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InformationRequest {
    pub id: String,
    pub recipient: String,
    pub generation: u64,
    pub question: String,
    pub response: Option<String>,
    #[serde(default)]
    pub error: Option<String>,
    /// The worktree the recipient ran in when asked, kept even after sessions are forgotten.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task: Option<String>,
    /// When the request was created, in Unix milliseconds.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created_ms: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CouncilSettings {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub members: Vec<String>,
    #[serde(default = "council_limit")]
    pub concurrency: usize,
}
fn council_limit() -> usize {
    2
}
impl Default for CouncilSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            members: vec![],
            concurrency: 2,
        }
    }
}
impl CouncilSettings {
    pub(super) fn validate(&self, presets: &[TerminalSpec]) -> Result<()> {
        ensure!(
            (1..=8).contains(&self.concurrency),
            "Council concurrency must be 1–8"
        );
        if self.enabled {
            let unique: std::collections::BTreeSet<_> = self.members.iter().collect();
            ensure!(
                unique.len() >= 2 && unique.len() == self.members.len(),
                "Choose at least two distinct council presets"
            );
            ensure!(
                self.members
                    .iter()
                    .all(|id| presets.iter().any(|p| &p.id == id)),
                "Council preset is unavailable"
            );
        }
        Ok(())
    }
}

/// Where the lead says this chat's work stands, shown as Chat's status.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LeadStatus {
    pub step: String,
    #[serde(default)]
    pub note: Option<String>,
    pub at_ms: u64,
}
/// Mirrors `simpleFlow.ts` `SimpleStep` (`SIMPLE_STEPS`); paired tests pin both lists.
const LEAD_STEPS: [&str; 11] = [
    "idle",
    "planning",
    "planReady",
    "building",
    "built",
    "reviewing",
    "reviewed",
    "fixing",
    "fixed",
    "merging",
    "merged",
];
/// In characters, not bytes, so every script gets the same room.
const STATUS_NOTE_LIMIT: usize = 200;

/// Role → preset id → model id, as the desktop's `agentModels` setting.
pub type AgentModels = BTreeMap<String, BTreeMap<String, String>>;

/// Put the model chosen for `kind`'s role on `worker`, replacing any it carries. A backup agent
/// without a chosen model keeps the one matched to it.
fn set_role_model(models: &AgentModels, worker: &mut TerminalSpec, kind: ResultKind) {
    let role = if kind == ResultKind::Task {
        TASK_ROLE
    } else {
        WORKER_ROLE
    };
    worker.model = models.get(role).and_then(|chosen| {
        // A lead lent to a quick task keeps its terminal id; its link names the preset.
        chosen
            .get(&worker.id)
            .or_else(|| chosen.get(worker.device.as_ref()?))
            .cloned()
    });
    if worker.model.is_none() {
        worker.model.clone_from(&worker.backup_model);
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Team {
    #[serde(skip)]
    pub(super) archived: BTreeMap<String, String>,
    pub id: String,
    pub project_id: String,
    pub task: Option<String>,
    pub target: String,
    pub lead: Lead,
    pub state: State,
    pub workers: Vec<TerminalSpec>,
    #[serde(default)]
    pub presets: Vec<TerminalSpec>,
    #[serde(default)]
    pub agent_roles: BTreeMap<String, Vec<String>>,
    /// The model chosen per role and preset id; a missing entry keeps the preset's own.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub agent_models: AgentModels,
    #[serde(default)]
    pub council: CouncilSettings,
    /// Saved by older builds. Clear once the lead has the current role.
    #[serde(
        default,
        rename = "workflow",
        skip_serializing_if = "std::ops::Not::not"
    )]
    pub retired_workflow: bool,
    /// Restrict the lead's file-editing tools where supported.
    #[serde(default, rename = "readOnlyLead")]
    pub read_only_lead: bool,
    /// The user lets Auto decide whether to delete a merged worktree.
    #[serde(default, rename = "autoWorktreeCleanup")]
    pub auto_worktree_cleanup: bool,
    #[serde(default)]
    pub auto_catalog: serde_json::Value,
    pub limit: usize,
    pub rounds: Vec<String>,
    #[serde(default)]
    pub requests: Vec<WorkflowRequest>,
    #[serde(default)]
    pub scopes: BTreeMap<String, ScopeReservation>,
    #[serde(default)]
    pub information_requests: Vec<InformationRequest>,
    #[serde(default)]
    pub continuation_request: Option<String>,
    #[serde(default)]
    pub saved_context: String,
    #[serde(default)]
    pub current_plan: String,
    #[serde(default)]
    pub original_briefing: String,
    #[serde(default)]
    pub observed_agents: BTreeMap<String, u64>,
    /// Sessions the user started independently. Their finish does not wake the lead.
    #[serde(default)]
    pub auto_agents: std::collections::BTreeSet<String>,
    #[serde(default)]
    pub noted_agents: std::collections::BTreeSet<String>,
    /// When each noted session's work was noted, in Unix milliseconds.
    #[serde(default)]
    pub noted_since: BTreeMap<String, u64>,
    pub checkpoint: Checkpoint,
    /// Set by the lead; `None` until it first reports one.
    #[serde(default)]
    pub status: Option<LeadStatus>,
    pub messages: Vec<Message>,
    pub deliveries: Vec<Delivery>,
    pub reset: Option<Reset>,
    pub handoff: Option<Handoff>,
    pub last_compaction_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_handoff: Option<HandoffRecord>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_handoff: Option<PendingHandoff>,
    pub recovery: bool,
    #[serde(default)]
    pub checkpoint_required: bool,
    #[serde(default)]
    pub last_reset_id: Option<String>,
    #[serde(default)]
    pub finished: FinishedWork,
    /// The currently open Chat history id, so quick task reports know whether they belong to another chat.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_chat: Option<String>,
    pub error: Option<String>,
}

/// Sub-builders are on when the worker role names at least one installed preset,
/// matching the desktop's `roleDevices(…, 'worker')` for the regular flow.
fn sub_builders_enabled(t: &Team) -> bool {
    t.agent_roles
        .get(WORKER_ROLE)
        .is_some_and(|ids| ids.iter().any(|id| t.presets.iter().any(|p| &p.id == id)))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum OwnerKind {
    Chat,
    Auto,
    /// Saved by another Patchbay build; kept so the shared store still loads.
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Owner {
    pub project_id: String,
    pub target: String,
    pub kind: OwnerKind,
    pub id: String,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum InspectSection {
    Messages,
    Requests,
    Rounds,
    Sessions,
    Worktrees,
    Presets,
    Checkpoint,
    Auto,
    Roles,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", content = "id", rename_all = "camelCase")]
pub enum InspectItem {
    Request(String),
    Round(String),
    Session(String),
    Worktree(String),
    Section(InspectSection),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum Command {
    Inspect {
        #[serde(default)]
        full: bool,
        #[serde(default)]
        item: Option<InspectItem>,
    },
    Ask {
        id: String,
        to: String,
        text: String,
    },
    Reply {
        id: String,
        text: String,
    },
    Request {
        id: String,
        action: String,
        settings: serde_json::Value,
    },
    Coordinate {
        session: String,
        components: Vec<String>,
        #[serde(default)]
        paths: Vec<String>,
    },
    DelegateShared {
        id: String,
        assignments: Vec<AssignmentDraft>,
        #[serde(default)]
        worktree: Option<String>,
    },
    Checkpoint {
        checkpoint: Checkpoint,
    },
    Status {
        step: String,
        #[serde(default)]
        note: Option<String>,
    },
    Delegate {
        id: String,
        assignments: Vec<AssignmentDraft>,
    },
    Send {
        id: String,
        to: String,
        text: String,
    },
    Report {
        summary: String,
        #[serde(default)]
        outputs: Vec<String>,
    },
    Result {
        summary: String,
        commit: String,
    },
    Integrate {
        assignment: String,
    },
    Finish {
        validation: String,
    },
}
#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum Control {
    Catalog {
        presets: Vec<TerminalSpec>,
        #[serde(default)]
        roles: BTreeMap<String, Vec<String>>,
        #[serde(default)]
        models: AgentModels,
        #[serde(default)]
        council: CouncilSettings,
        #[serde(default, rename = "readOnlyLead")]
        read_only_lead: Option<bool>,
        #[serde(default, rename = "autoWorktreeCleanup")]
        auto_worktree_cleanup: bool,
        #[serde(default, rename = "autoCatalog")]
        auto_catalog: serde_json::Value,
    },
    RetryCouncil {
        id: String,
    },
    RequestState {
        id: String,
        state: WorkflowState,
        result: Option<String>,
        /// Tell the lead with its next delivery rather than starting a turn.
        #[serde(default)]
        passive: bool,
        /// A settled `startAuto`'s run to keep following; opaque to core.
        #[serde(default)]
        follow: Option<serde_json::Value>,
        /// Owning chat for a `startTask` request.
        #[serde(default, rename = "chatId")]
        chat_id: Option<String>,
        /// Owning chat's title for cross-chat task relays.
        #[serde(default, rename = "chatTitle")]
        chat_title: Option<String>,
    },
    Pause,
    Block {
        reason: String,
    },
    Resume,
    Stop,
    Retry {
        assignment: String,
        /// Run the assignment on this agent instead of the one that failed.
        #[serde(default)]
        terminal: Option<TerminalSpec>,
    },
    /// The user gave up on a failed assignment, so it no longer holds work back. Its round stops
    /// once every failed assignment in it is settled. Its sessions, worktrees and commits stay.
    Discard {
        assignment: String,
    },
    /// The user stopped an active assignment from the Agents canvas. Its session is ended by the
    /// desktop adapter, the job is marked given up and stopped, its round stops waiting, and the
    /// lead hears "Stopped by you".
    Cancel {
        assignment: String,
    },
    Settings {
        workers: Vec<TerminalSpec>,
        limit: usize,
    },
    Reset {
        id: String,
        session: String,
        #[serde(rename = "clearHistory")]
        clear_history: bool,
    },
    /// Save the conversation and open another chat: resume `conversation` in `session`, or
    /// start fresh there (with `saved_context` as recovery reference) when it has none.
    OpenChat {
        id: String,
        session: String,
        chat: String,
        #[serde(default)]
        conversation: Option<String>,
        #[serde(default, rename = "savedContext")]
        saved_context: Option<String>,
    },
    /// The worktree's task finished at `since_ms`: for the team's own task, start the next one
    /// with a fresh lead; for another worktree (`worktree`), mark that worktree's settled work
    /// finished without resetting the lead's conversation.
    CompleteTask {
        id: String,
        #[serde(default, rename = "sinceMs")]
        since_ms: Option<u64>,
        #[serde(default)]
        worktree: Option<String>,
    },
    ResolveDelivery {
        id: String,
        delivered: bool,
    },
    HandoffApplied {
        id: String,
    },
    /// Work the user started independently, recorded in the lead's inbox.
    Note {
        id: String,
        text: String,
        #[serde(default)]
        sessions: Vec<String>,
    },
    /// Passive lead messages the user's own prompt carried to the lead.
    NotesDelivered {
        ids: Vec<String>,
    },
    /// The user chose to run held requests: they queue again while work runs.
    ReleaseHeld {
        ids: Vec<String>,
    },
    /// The user chose not to run held requests: they fail, and the lead hears so passively.
    DiscardHeld {
        ids: Vec<String>,
    },
}
fn team<'a>(store: &'a mut Store, project: &str, id: &str) -> Result<&'a mut Team> {
    store
        .teams
        .iter_mut()
        .find(|t| t.project_id == project && t.id == id)
        .ok_or_else(|| anyhow!("Unknown chat team"))
}
fn member<'a>(store: &'a Store, t: &Team, id: &str) -> Option<&'a Job> {
    store
        .runs
        .iter()
        .filter(|r| r.chat_team.as_deref() == Some(&t.id))
        .flat_map(|r| &r.jobs)
        .find(|j| j.id == id)
}
/// The project's lead reaches agents in every worktree it works in; a legacy worktree team only
/// its own.
fn reaches(t: &Team, r: &Record) -> bool {
    t.task.is_none() || r.metadata.task == t.task
}
fn record<'a>(records: &'a [Record], project: &str, sid: &str) -> Result<&'a Record> {
    records
        .iter()
        .find(|r| r.id == sid && r.metadata.project_id == project)
        .ok_or_else(|| anyhow!("Session is unavailable; open its terminal to recover"))
}
fn generation(r: &Record) -> Result<u64> {
    r.snapshot
        .as_ref()
        .map(|s| s.generation)
        .ok_or_else(|| anyhow!("Session has no generation"))
}
fn ready(r: &Record) -> bool {
    !r.interrupted
        && r.snapshot.as_ref().is_some_and(|s| {
            s.running
                && s.chat_startup != Some(crate::status::ChatStartup::Pending)
                && s.status.context.compaction != crate::agent_context::Compaction::Compacting
                && !s.status.stopped
                && s.status.agent.as_ref().is_some_and(|a| {
                    a.authoritative
                        && !a.approval_pending
                        && matches!(
                            a.state,
                            crate::status::AgentState::Idle | crate::status::AgentState::Review
                        )
                })
        })
}
/// Running with a turn that ended while its background work goes on: ready for a prompt, but
/// its work isn't finished.
fn awaits_background(r: &Record) -> bool {
    r.snapshot
        .as_ref()
        .is_some_and(|s| s.running && s.status.agent.as_ref().is_some_and(|a| a.background_work))
}
/// Its last turn ended on a usage limit, so a prompt would only fail again.
fn limit_stopped(r: &Record) -> bool {
    r.snapshot
        .as_ref()
        .and_then(|s| s.status.agent.as_ref())
        .is_some_and(|a| a.limit_stopped_ms.is_some())
}
/// How long a limit stop holds deliveries when no spent usage window explains it, so a brief rate
/// limit clears by itself. A delivery that hits the limit again starts a new hold.
const LIMIT_RETRY_MS: u64 = 15 * 60 * 1000;
/// The subscription provider whose usage determines whether a limit-stopped session may retry
/// once [`LIMIT_RETRY_MS`] has passed. OpenRouter profiles and local models spend no subscription.
fn limit_usage_provider(r: &Record, now_ms: u64) -> Option<crate::adapters::Adapter> {
    let agent = r.snapshot.as_ref()?.status.agent.as_ref()?;
    let stopped_ms = agent.limit_stopped_ms?;
    if now_ms.saturating_sub(stopped_ms) < LIMIT_RETRY_MS {
        return None;
    }
    let own_billing = crate::local_models::marker(&r.spec.command).is_some()
        || crate::profiles::from_command(&r.spec.command)
            .ok()
            .flatten()
            .is_some_and(|profile| profile.open_router);
    (!own_billing).then_some(agent.provider?)
}
/// Held while a delivery would only fail again: just after the stop, or until a spent window of
/// the subscription resets. OpenRouter profiles and local models spend no subscription window.
fn limit_held(
    r: &Record,
    now_ms: u64,
    exhausted: &mut impl FnMut(crate::adapters::Adapter) -> bool,
) -> bool {
    let Some(agent) = r.snapshot.as_ref().and_then(|s| s.status.agent.as_ref()) else {
        return false;
    };
    let Some(stopped_ms) = agent.limit_stopped_ms else {
        return false;
    };
    now_ms.saturating_sub(stopped_ms) < LIMIT_RETRY_MS
        || limit_usage_provider(r, now_ms).is_some_and(exhausted)
}
/// Its internal chat bootstrap turn ended in an error, usage limit, or model rejection.
fn bootstrap_failed(r: &Record) -> bool {
    r.snapshot.as_ref().is_some_and(|s| {
        s.running
            && s.chat_startup == Some(crate::status::ChatStartup::Pending)
            && (s.status.model_rejected.is_some()
                || s.status.agent.as_ref().is_some_and(|a| {
                    a.authoritative
                        && a.state == crate::status::AgentState::Idle
                        && (a.message.is_some() || a.limit_stopped_ms.is_some())
                }))
    })
}
/// No turn is left to protect: the process ended, its turn finished, a limit ended it, or its
/// startup bootstrap failed.
fn replaceable(r: &Record) -> bool {
    !r.snapshot.as_ref().is_some_and(|s| s.running)
        || ready(r)
        || limit_stopped(r)
        || bootstrap_failed(r)
}
pub(super) fn supported(t: &TerminalSpec) -> bool {
    t.kind == crate::TerminalKind::Agent
        && !t.command.trim().is_empty()
        && (t.adapter.is_some() || crate::adapters::Adapter::default_for(&t.command).is_some())
}
/// Same lock as launch reservations and run creation: UI races cannot split ownership.
pub(super) fn ensure_available(
    store: &Store,
    project: &str,
    target: &Path,
    auto: bool,
) -> Result<()> {
    ensure_available_to(store, project, target, auto, None)
}
/// As [`ensure_available`], also admitting a stage launched for the team that owns the worktree.
fn ensure_available_to(
    store: &Store,
    project: &str,
    target: &Path,
    auto: bool,
    chat_team: Option<&str>,
) -> Result<()> {
    ensure!(
        !store.owners.iter().any(|o| Path::new(&o.target) == target
            && !(o.project_id == project
                && ((auto && (o.kind == OwnerKind::Chat || o.kind == OwnerKind::Auto))
                    || (o.kind == OwnerKind::Chat && chat_team == Some(o.id.as_str()))))),
        "This worktree is controlled by coordinated chat or Auto; stop its owner first"
    );
    Ok(())
}
/// Guard manual/Auto implementation entry points using the same durable worktree lease.
pub fn implementation_available(
    root: &Path,
    project: &str,
    target: &Path,
    auto: bool,
    chat_team: Option<&str>,
) -> Result<()> {
    if crate::git::repo_root(target).is_none() {
        return Ok(());
    }
    modify(root, |s| {
        ensure_available_to(s, project, target, auto, chat_team)
    })
}
pub fn auto_ownership(
    root: &Path,
    project: &str,
    target: &Path,
    id: &str,
    acquire: bool,
) -> Result<()> {
    modify(root, |s| {
        if acquire {
            if s.owners.iter().any(|o| {
                o.project_id == project
                    && o.target == target.to_string_lossy()
                    && o.kind == OwnerKind::Auto
                    && o.id == id
            }) {
                return Ok(());
            }
            ensure_available(s, project, target, true)?;
            ensure!(
                !s.runs.iter().any(|r| Path::new(&r.target) == target
                    && !(r.project_id == project && r.auto.is_some())
                    && matches!(r.state, State::Running | State::Paused)
                    && !(r.chat_team.is_some() && r.jobs.iter().all(job_done))),
                "An unfinished provider run controls this worktree"
            );
            s.owners.push(Owner {
                project_id: project.into(),
                target: target.display().to_string(),
                kind: OwnerKind::Auto,
                id: id.into(),
            });
        } else {
            s.owners
                .retain(|o| !(o.project_id == project && o.kind == OwnerKind::Auto && o.id == id));
        }
        Ok(())
    })
}
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Initialize {
    pub task: Option<String>,
    pub session_id: String,
    pub preset: TerminalSpec,
    pub paused: bool,
    pub checkpoint: Checkpoint,
    #[serde(default, rename = "readOnlyLead")]
    pub read_only_lead: bool,
}
/// Adopts the saved selected session without launching workers or discarding history.
pub fn initialize(
    root: &Path,
    project: &str,
    target: &Path,
    seed: Initialize,
    records: &[Record],
) -> Result<Team> {
    let Initialize {
        task,
        session_id,
        preset,
        paused,
        checkpoint,
        read_only_lead,
    } = seed;
    let sid = session_id.as_str();
    let r = record(records, project, sid)?;
    ensure!(
        r.metadata.task == task && r.metadata.kind == crate::TerminalKind::Agent,
        "Choose an agent from this worktree"
    );
    ensure!(
        !matches!(
            r.metadata.component_id.as_str(),
            SCAN_SCOPE
                | WORKER_SCOPE
                | COORDINATOR_SCOPE
                | crate::model::MAP_SCOPE
                | crate::model::REVIEW_SCOPE
        ),
        "Choose an interactive lead"
    );
    ensure!(
        supported(&preset),
        "Chat teams support Claude, Codex, Antigravity and Muse presets with status integration, and OpenCode local models"
    );
    // One lead per project: it runs in the project folder and works in every worktree.
    ensure!(
        task.is_none(),
        "Chat's lead works from the project folder; open the project folder's Chat"
    );
    modify(root, |s| {
        if let Some(t) = s
            .teams
            .iter()
            .find(|t| t.project_id == project && t.task == task)
        {
            return Ok(t.clone());
        }
        ensure_available(s, project, target, true)?;
        let briefing = r.briefing_backup.as_deref().unwrap_or_default();
        let t = Team {
            archived: Default::default(),
            id: new_id(),
            project_id: project.into(),
            task,
            target: target.display().to_string(),
            lead: Lead {
                session_id: sid.into(),
                generation: generation(r)?,
                conversation: r
                    .snapshot
                    .as_ref()
                    .and_then(|s| s.status.agent.as_ref())
                    .and_then(|a| a.conversation_id.clone())
                    .or_else(|| r.metadata.conversation_id.clone()),
                preset: preset.clone(),
            },
            state: if paused {
                State::Paused
            } else {
                State::Running
            },
            workers: vec![preset],
            presets: vec![],
            agent_roles: BTreeMap::new(),
            agent_models: AgentModels::new(),
            council: CouncilSettings::default(),
            retired_workflow: false,
            read_only_lead,
            auto_worktree_cleanup: false,
            auto_catalog: serde_json::Value::Null,
            limit: 2,
            rounds: vec![],
            requests: vec![],
            scopes: BTreeMap::new(),
            information_requests: vec![],
            continuation_request: None,
            saved_context: String::new(),
            current_plan: String::new(),
            original_briefing: retained_briefing(briefing),
            observed_agents: BTreeMap::new(),
            auto_agents: Default::default(),
            noted_agents: Default::default(),
            noted_since: BTreeMap::new(),
            status: None,
            messages: vec![],
            deliveries: vec![],
            reset: None,
            handoff: None,
            last_compaction_ms: None,
            last_handoff: None,
            pending_handoff: None,
            // A new lead briefed with its role starts on the user's first message; an adopted
            // conversation, an earlier goal or an older/uninjected role still needs the handoff.
            recovery: paused || !checkpoint.goal.trim().is_empty() || !role_briefed(r),
            checkpoint,
            checkpoint_required: false,
            last_reset_id: None,
            finished: FinishedWork::default(),
            active_chat: None,
            error: None,
        };
        s.owners.push(Owner {
            project_id: project.into(),
            target: t.target.clone(),
            kind: OwnerKind::Chat,
            id: t.id.clone(),
        });
        s.teams.push(t.clone());
        Ok(t)
    })
}
/// End the team of a task whose worktree or branch was deleted: its context and worktree lease go
/// with it. Returns the team's agent sessions, wherever they run, for the caller to close.
/// Isolated worker worktrees stay, since they can hold unintegrated commits.
///
/// Waits for a launch, lead replacement or merge under way, so the sessions it returns exist.
///
/// # Errors
/// Fails when the orchestration store can't be read or saved.
pub fn retire_task(root: &Path, project: &str, task: Option<&str>) -> Result<Vec<String>> {
    let _work = work_lock(root, project)?;
    modify(root, |s| {
        let Some(index) = s
            .teams
            .iter()
            .position(|t| t.project_id == project && t.task.as_deref() == task)
        else {
            return Ok(vec![]);
        };
        let t = s.teams.remove(index);
        let mut sessions = std::collections::BTreeSet::from([t.lead.session_id.clone()]);
        sessions.extend(t.reset.iter().map(|r| r.next_session.clone()));
        for r in s
            .runs
            .iter_mut()
            .filter(|r| r.chat_team.as_deref() == Some(&t.id))
        {
            sessions.extend(
                r.jobs
                    .iter()
                    .chain(&r.coordinator)
                    .filter_map(|j| j.session_id.clone()),
            );
            if r.state != State::Complete {
                r.state = State::Stopped;
                clear_restart_notice(&mut r.error);
            }
        }
        s.owners
            .retain(|o| !(o.kind == OwnerKind::Chat && o.id == t.id));
        Ok(sessions.into_iter().collect())
    })
}
/// The repo's worktrees as `agent team` reports them to the project's lead.
#[derive(Debug, Default)]
pub struct LeadWorktrees {
    /// Those added to Patchbay, as the lead names them in `worktree` settings, with the story
    /// linked to each.
    pub open: Vec<serde_json::Value>,
    /// `path` and `branch` of those nobody added, such as ones made with `git worktree add`.
    /// They have no id until [`add_lead_worktree`].
    pub not_added: Vec<serde_json::Value>,
    /// Why the lists are empty although the repo may have worktrees.
    pub error: Option<String>,
}

/// The project's worktrees for its lead. A project without Git has none; a failed listing is
/// reported, so the lead doesn't tell the user their worktrees don't exist.
#[must_use]
pub fn lead_worktrees(root: &Path) -> LeadWorktrees {
    if crate::git::repo_root(root).is_none() {
        return LeadWorktrees::default();
    }
    read_lead_worktrees(root).unwrap_or_else(|error| LeadWorktrees {
        error: Some(format!("Couldn't list the worktrees: {error:#}")),
        ..LeadWorktrees::default()
    })
}

fn read_lead_worktrees(root: &Path) -> Result<LeadWorktrees> {
    let tasks = crate::tasks::list(root)?;
    let not_added = crate::git::try_worktrees(root)?
        .into_iter()
        // The lead already works in the open checkout, as the project folder.
        .filter(|w| !w.main && !w.current && !tasks.iter().any(|t| t.worktree == w.path))
        .map(
            |w| serde_json::json!({"path": crate::tasks::launch_root(&w.path), "branch": w.branch}),
        )
        .collect();
    let stories = crate::stories::load(root).unwrap_or_default();
    let open = tasks
        .into_iter()
        .filter(|t| !t.missing)
        .map(|t| {
            let linked: Vec<_> = stories
                .iter()
                .filter(|s| s.task.as_deref() == Some(t.id.as_str()))
                .map(|s| serde_json::json!({"id": s.id, "title": s.title}))
                .collect();
            serde_json::json!({
                "id": t.id,
                "title": t.title,
                "branch": t.branch,
                "worktree": t.worktree,
                "story": linked.first(),
                "stories": linked,
            })
        })
        .collect();
    Ok(LeadWorktrees {
        open,
        not_added,
        error: None,
    })
}

/// Add an existing worktree of the repo for the project's lead, giving it an id. One that was
/// already added keeps its id and title.
///
/// # Errors
/// Fails for a worktree's own lead, a relative path, the project folder, or a path that isn't
/// one of the repo's worktrees.
pub(crate) fn add_lead_worktree(
    root: &Path,
    launch: &LaunchContext,
    records: &[Record],
    path: &str,
    title: Option<String>,
) -> Result<crate::tasks::Task> {
    ensure!(
        launch.task.is_none(),
        "Only the project's lead adds worktrees"
    );
    with_lead(
        root,
        launch,
        records,
        "Only the project's lead adds worktrees",
        || {
            // The desktop runs this, so a relative path would resolve against its own folder.
            ensure!(
                Path::new(path).is_absolute(),
                "Use the worktree's full path from `agent team` (worktreesNotAdded)"
            );
            let folder = Path::new(path)
                .canonicalize()
                .with_context(|| format!("Can't open {path}"))?;
            ensure!(
                crate::git::repo_root(root).as_ref() != Some(&folder),
                "That is the project folder; leave `worktree` out to work there"
            );
            crate::tasks::attach(root, path, title, vec![])
        },
    )
}
pub fn list(root: &Path, project: &str) -> Result<Vec<Team>> {
    let path = file(root)?;
    if matches!(path.try_exists(), Ok(false)) {
        return Ok(vec![]);
    }
    let _guard = store_lock(root)?;
    Ok(load(root)?
        .teams
        .into_iter()
        .filter(|t| t.project_id == project)
        .collect())
}
// Generated inbox keys include a prefix in addition to the caller's full ID.
const MESSAGE_ID_LIMIT: usize = ID_LIMIT + 32;
const ASK_PREFIX: &str = "ask-";

fn has_message(t: &Team, id: &str) -> bool {
    t.archived.contains_key(id) || t.messages.iter().any(|m| m.id == id)
}
fn append(
    t: &mut Team,
    id: String,
    sender: &str,
    recipient: &str,
    assignment: Option<String>,
    text: String,
) -> Result<()> {
    validate_id_length_and_chars(&id, MESSAGE_ID_LIMIT)?;
    ensure!(
        !text.trim().is_empty() && text.len() <= MESSAGE_LIMIT,
        "Message must contain 1–65536 bytes"
    );
    if let Some(m) = t.messages.iter().find(|m| m.id == id) {
        ensure!(
            m.sender == sender
                && m.recipient == recipient
                && m.assignment == assignment
                && m.text == text,
            "Message identity has different contents"
        );
        return Ok(());
    }
    if let Some(saved) = t.archived.get(&id) {
        ensure!(
            *saved == archive::digest(sender, recipient, &assignment, &text),
            "Message identity has different contents"
        );
        return Ok(());
    }
    let sequence = t.messages.last().map_or(1, |m| m.sequence + 1);
    t.messages.push(Message {
        settled_ms: None,
        id,
        sequence,
        sender: sender.into(),
        recipient: recipient.into(),
        assignment,
        text,
        state: DeliveryState::Pending,
        generation: None,
        passive: false,
    });
    Ok(())
}
/// Queue a lead message that rides with its next delivery rather than starting a turn.
fn append_passive(t: &mut Team, id: String, text: String) -> Result<()> {
    append(t, id.clone(), "patchbay", LEAD_RECIPIENT, None, text)?;
    if let Some(m) = t.messages.iter_mut().find(|m| m.id == id) {
        m.passive = true;
    }
    Ok(())
}
/// Retire undelivered notes saved by older builds.
const MODE_NOTE: &str = "mode-";
/// Prefix of the one-time passive note that brings an already-running lead up to date.
const ROLE_UPDATE_NOTE: &str = "role-update-";
pub(super) const LEAD_CONTRACT_MARKER: &str =
    "This role replaces any earlier role instructions or mode notes in this conversation.";
/// Whether a briefing carries the current lead role.
pub(crate) fn has_current_role(briefing: &str) -> bool {
    briefing.contains(LEAD_ROLE_HEADING) && briefing.contains(LEAD_CONTRACT_MARKER)
}
fn settle_pending_mode_notes(t: &mut Team) {
    for m in &mut t.messages {
        if m.passive && m.state == DeliveryState::Pending && m.id.starts_with(MODE_NOTE) {
            m.state = DeliveryState::Delivered;
        }
    }
}
fn lead_knows_role(t: &Team, r: Option<&Record>) -> bool {
    r.is_some_and(role_briefed)
        || t.messages.iter().any(|m| {
            m.recipient == LEAD_RECIPIENT
                && m.state == DeliveryState::Delivered
                && m.text.contains(LEAD_CONTRACT_MARKER)
        })
}
fn has_pending_role_update(t: &Team) -> bool {
    t.messages.iter().any(|m| {
        m.recipient == LEAD_RECIPIENT
            && m.state != DeliveryState::Delivered
            && m.id.starts_with(ROLE_UPDATE_NOTE)
            && m.text.contains(LEAD_CONTRACT_MARKER)
    })
}
fn has_pending_role_handoff(t: &Team) -> bool {
    t.messages.iter().any(|m| {
        is_handoff(m)
            && m.state != DeliveryState::Delivered
            && m.text.contains(LEAD_CONTRACT_MARKER)
    })
}
fn note_updated_role(t: &mut Team) -> Result<()> {
    let id = format!(
        "{ROLE_UPDATE_NOTE}{}",
        t.messages.last().map_or(1, |m| m.sequence + 1)
    );
    let text = format!(
        "Your lead role instructions have been updated.\n\n{}",
        lead_instructions(),
    );
    append_passive(t, id, text)
}
fn assigned_worker<'a>(s: &'a Store, t: &Team, record: &Record) -> Option<&'a Job> {
    s.runs
        .iter()
        .filter(|run| run.chat_team.as_deref() == Some(&t.id))
        .flat_map(|run| &run.jobs)
        .find(|job| {
            job.session_id.as_deref() == Some(&record.id)
                && job.task == record.metadata.task
                && record.request_ids.last() == Some(&job.request_id)
        })
}

fn recipient_id(s: &Store, t: &Team, records: &[Record], to: String) -> String {
    if to == LEAD_RECIPIENT || member(s, t, &to).is_some() {
        return to;
    }
    record(records, &t.project_id, &to)
        .ok()
        .and_then(|r| assigned_worker(s, t, r))
        .map_or(to, |job| job.id.clone())
}

// Use the same ownership order when addressing a question and authenticating its reply.
// An assignment takes priority over an incidental scope from coordination or an older ask.
fn membership<'a>(s: &'a Store, r: &'a Record, generation: u64) -> Option<(usize, &'a str)> {
    let teams = || {
        s.teams
            .iter()
            .enumerate()
            .filter(|(_, t)| t.project_id == r.metadata.project_id)
    };
    if let Some((i, _)) = teams().find(|(_, t)| t.lead.session_id == r.id) {
        return Some((i, LEAD_RECIPIENT));
    }
    for (i, t) in teams() {
        if let Some(job) = assigned_worker(s, t, r) {
            return Some((i, &job.id));
        }
    }
    teams()
        .find(|(_, t)| {
            reaches(t, r)
                && t.scopes
                    .get(&r.id)
                    .is_some_and(|scope| scope.generation == generation)
        })
        .map(|(i, _)| (i, r.id.as_str()))
}

fn can_reply_to(s: &Store, team: &Team, r: &Record, generation: u64) -> bool {
    // An unclaimed session acquires a scope when the lead asks its first question.
    membership(s, r, generation)
        .is_none_or(|(i, who)| s.teams[i].id == team.id && who != LEAD_RECIPIENT)
}

fn actor(s: &Store, launch: &LaunchContext, records: &[Record]) -> Result<(usize, String)> {
    let r = record(records, &launch.project_id, &launch.agent_session)?;
    ensure!(
        launch.generation == Some(generation(r)?)
            && r.metadata.task == launch.task
            && r.snapshot.as_ref().is_some_and(|s| s.running),
        "Session launch ownership changed"
    );
    let (i, who) = membership(s, r, generation(r)?)
        .ok_or_else(|| anyhow!("Session is not a current member of a chat team"))?;
    if who == LEAD_RECIPIENT {
        let t = &s.teams[i];
        ensure!(
            t.lead.generation == generation(r)?
                && t.reset
                    .as_ref()
                    .is_none_or(|r| r.phase == ResetPhase::Queued),
            "This lead was superseded or is being replaced"
        );
    }
    Ok((i, who.to_owned()))
}

/// Authorize an edit with the same live lead ownership as workflow requests, failing with
/// `refusal` for anyone but the lead.
pub(crate) fn with_lead<T>(
    root: &Path,
    launch: &LaunchContext,
    records: &[Record],
    refusal: &'static str,
    edit: impl FnOnce() -> Result<T>,
) -> Result<T> {
    let _guard = store_lock(root)?;
    let (_, who) = actor(&load(root)?, launch, records)?;
    ensure!(who == LEAD_RECIPIENT, refusal);
    edit()
}

fn integrate_command(
    root: &Path,
    launch: &LaunchContext,
    records: &[Record],
    assignment: &str,
) -> Result<Team> {
    let _work = work_lock(root, &launch.project_id)?;
    let _merge = merge_lock(root, &launch.project_id)?;
    let inspected = {
        let tree = {
            let _guard = store_lock(root)?;
            let store = load(root)?;
            actor(&store, launch, records).ok().and_then(|(index, _)| {
                let team_id = &store.teams[index].id;
                store
                    .runs
                    .iter()
                    .find(|r| {
                        r.chat_team.as_deref() == Some(team_id)
                            && r.jobs.iter().any(|j| j.id == assignment)
                    })
                    .map(|r| PathBuf::from(&r.target))
            })
        };
        tree.map(|tree| {
            let res = clean(&tree);
            (tree, res)
        })
    };
    enum Step {
        Done(Box<Team>),
        Merge {
            team_id: String,
            run_id: String,
            tree: PathBuf,
            commit: String,
            intent: Box<Job>,
        },
    }
    let step = modify(root, |s| {
        let (index, who) = actor(s, launch, records)?;
        let mut t = s.teams[index].clone();
        let lead = who == LEAD_RECIPIENT;
        ensure!(
            lead || member(s, &t, &who).is_some(),
            "Existing agents may inspect and coordinate messages only"
        );
        ensure!(
            lead && t.state == State::Running && t.reset.is_none(),
            "Integration is paused"
        );
        let r = s
            .runs
            .iter_mut()
            .find(|r| {
                r.chat_team.as_deref() == Some(&t.id) && r.jobs.iter().any(|j| j.id == assignment)
            })
            .ok_or_else(|| anyhow!("Unknown assignment"))?;
        if r.jobs
            .iter()
            .any(|j| j.id == assignment && j.state == JobState::Integrated)
        {
            return Ok(Step::Done(Box::new(t)));
        }
        ensure!(r.state != State::Stopped, "Round was stopped");
        // Resolution of a journalled merge is allowed after explicit Resume.
        r.state = State::Running;
        match prepare_integrate(
            r,
            assignment,
            inspected.as_ref().map(|(tree, res)| (tree.as_path(), res)),
        ) {
            Ok(IntegratePlan::AlreadyDone) => Ok(Step::Done(Box::new(t))),
            Ok(IntegratePlan::Adopted) => {
                settle_round(r);
                t.checkpoint_required = true;
                s.teams[index] = t.clone();
                Ok(Step::Done(Box::new(t)))
            }
            Ok(IntegratePlan::Merge {
                run_id,
                tree,
                commit,
                intent,
            }) => {
                let team_id = t.id.clone();
                s.teams[index] = t;
                Ok(Step::Merge {
                    team_id,
                    run_id,
                    tree,
                    commit,
                    intent,
                })
            }
            Err(e) => {
                t.state = State::Paused;
                hold_requests(&mut t);
                t.error = r.error.clone().or_else(|| Some(e.to_string()));
                s.teams[index] = t;
                Err(e)
            }
        }
    })?;
    let Step::Merge {
        team_id,
        run_id,
        tree,
        commit,
        intent,
    } = step
    else {
        let Step::Done(t) = step else { unreachable!() };
        return Ok(*t);
    };
    let merge_result = write_journal_and_merge(&tree, &run_id, assignment, &commit, &intent);
    modify(root, |s| {
        let r = get(s, &run_id)?;
        let job_index = r
            .jobs
            .iter()
            .position(|j| j.id == assignment)
            .ok_or_else(|| anyhow!("Unknown assignment"))?;
        match merge_result {
            Ok(Ok(())) => {
                finish_integrate(r, job_index, &tree)?;
                settle_round(r);
                let t = team(s, &launch.project_id, &team_id)?;
                t.checkpoint_required = true;
                Ok(t.clone())
            }
            Ok(Err(error)) => {
                fail_integrate(r, job_index, assignment, &error);
                let r_error = r.error.clone();
                let t = team(s, &launch.project_id, &team_id)?;
                t.state = State::Paused;
                hold_requests(t);
                t.error = r_error.or_else(|| Some(error.to_string()));
                Err(error)
            }
            Err(error) => {
                let t = team(s, &launch.project_id, &team_id)?;
                t.state = State::Paused;
                hold_requests(t);
                t.error = Some(error.to_string());
                Err(error)
            }
        }
    })
}

/// Authenticated members derive their own team and task; caller-supplied team IDs are forbidden.
pub fn command(
    root: &Path,
    project: &Project,
    launch: &LaunchContext,
    records: &[Record],
    command: Command,
) -> Result<Team> {
    let (team, _, _) = command_inner(root, project, launch, records, command)?;
    Ok(team)
}

/// Authenticated `agent team*` response: compact default inspect summaries, targeted item/section
/// queries, worker-isolated views, and short receipts for mutating commands.
pub(crate) fn command_response(
    root: &Path,
    project: &Project,
    launch: &LaunchContext,
    records: &[Record],
    command: Command,
) -> Result<serde_json::Value> {
    if let Command::Inspect { full, item } = command {
        let (team, who, lead) = command_inner(
            root,
            project,
            launch,
            records,
            Command::Inspect {
                full,
                item: item.clone(),
            },
        )?;
        return super::chat_view::inspect_payload(
            root,
            project,
            &team,
            &who,
            &launch.agent_session,
            lead,
            records,
            full,
            item,
        );
    }
    let receipt_cmd = command.clone();
    let (team, who, lead) = command_inner(root, project, launch, records, command)?;
    Ok(super::chat_view::mutation_receipt(
        &receipt_cmd,
        &team,
        &who,
        lead,
    ))
}

fn command_inner(
    root: &Path,
    project: &Project,
    launch: &LaunchContext,
    records: &[Record],
    command: Command,
) -> Result<(Team, String, bool)> {
    if let Command::Integrate { assignment } = command {
        let team = integrate_command(root, launch, records, &assignment)?;
        return Ok((team, LEAD_RECIPIENT.into(), true));
    }
    let delegate_clean = match &command {
        Command::Delegate { id, assignments }
            if assignments
                .iter()
                .any(|a| a.result_kind == ResultKind::Code) =>
        {
            let snap = {
                let _guard = store_lock(root)?;
                let store = load(root)?;
                // Cheap refusals first: `modify` reports them without reading the worktree.
                actor(&store, launch, records)
                    .ok()
                    .filter(|(index, who)| {
                        let t = &store.teams[*index];
                        who == LEAD_RECIPIENT
                            && t.state == State::Running
                            && t.reset.is_none()
                            && !t.checkpoint.goal.trim().is_empty()
                            && sub_builders_enabled(t)
                            && !store.runs.iter().any(|r| {
                                r.id == *id
                                    || (r.chat_team.as_deref() == Some(&t.id)
                                        && !matches!(r.state, State::Complete | State::Stopped))
                            })
                    })
                    .map(|(index, _)| {
                        let t = &store.teams[index];
                        (t.id.clone(), t.target.clone())
                    })
            };
            snap.map(|(team_id, target)| {
                let res = clean(Path::new(&target));
                (team_id, target, res)
            })
        }
        _ => None,
    };
    let result_check = if matches!(command, Command::Result { .. }) {
        let snap = {
            let _guard = store_lock(root)?;
            let store = load(root)?;
            actor(&store, launch, records)
                .ok()
                .and_then(|(index, who)| {
                    let t = &store.teams[index];
                    member(&store, t, &who)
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
    modify(root, |s| {
        let (index, who) = actor(s, launch, records)?;
        let mut t = s.teams[index].clone();
        let lead = who == LEAD_RECIPIENT;
        ensure!(
            lead || member(s, &t, &who).is_some()
                || matches!(
                    &command,
                    Command::Inspect { .. } | Command::Send { .. } | Command::Reply { .. }
                ),
            "Existing agents may inspect and coordinate messages only"
        );
        match command {
            Command::Inspect { .. } => {}
            Command::Ask { id, to, text } => {
                ensure!(lead, "Only the lead requests information");
                valid_id(&id)?;
                ensure!(
                    !text.trim().is_empty() && text.len() <= 32000,
                    "Invalid question"
                );
                let to = recipient_id(s, &t, records, to);
                if let Some(previous) = t.information_requests.iter().find(|r| r.id == id) {
                    ensure!(
                        recipient_id(s, &t, records, previous.recipient.clone()) == to
                            && previous.question == text,
                        "Information request ID already used"
                    );
                } else {
                    let sid = member(s, &t, &to)
                        .and_then(|j| j.session_id.as_deref())
                        .unwrap_or(&to);
                    let recipient = record(records, &t.project_id, sid)?;
                    ensure!(
                        to != LEAD_RECIPIENT
                            && recipient.id != t.lead.session_id
                            && recipient.metadata.kind == crate::TerminalKind::Agent,
                        "Choose an existing agent"
                    );
                    ensure!(
                        member(s, &t, &to).is_some() || reaches(&t, recipient),
                        "Agent is outside this worktree"
                    );
                    let generation = generation(recipient)?;
                    ensure!(
                        can_reply_to(s, &t, recipient, generation),
                        "Agent belongs to another team"
                    );
                    if let Some(job) = member(s, &t, &to) {
                        ensure!(
                            !job.discarded,
                            "Assignment {to} was discarded or closed, so it can't receive questions"
                        );
                        ensure!(
                            recipient.request_ids.last() == Some(&job.request_id),
                            "Assignment launch ownership changed"
                        );
                    }
                    if member(s, &t, &to).is_none() {
                        t.scopes.entry(to.clone()).or_insert(ScopeReservation {
                            generation,
                            components: vec![],
                            paths: vec![],
                        });
                        ensure!(
                            t.scopes[&to].generation == generation,
                            "Agent generation changed; coordinate its scope first"
                        );
                    }
                    t.information_requests.push(InformationRequest {
                        id: id.clone(),
                        recipient: to.clone(),
                        generation,
                        question: text.clone(),
                        response: None,
                        error: None,
                        task: recipient.metadata.task.clone(),
                        created_ms: Some(crate::pty::now_ms()),
                    });
                    append(
                        &mut t,
                        format!("{ASK_PREFIX}{id}"),
                        LEAD_RECIPIENT,
                        &to,
                        Some(to.clone()),
                        format!(
                            "Information request {id}: {text}\nReply through {}. Keep working within your agreed scope.",
                            crate::context::agent_command(&format!(
                                "team-reply --id {id} --text <findings-progress-blockers-and-validation>"
                            ))
                        ),
                    )?;
                }
            }
            Command::Reply { id, text } => {
                ensure!(
                    !lead && !text.trim().is_empty() && text.len() <= 32000,
                    "Invalid information response"
                );
                let request = t
                    .information_requests
                    .iter_mut()
                    .find(|r| r.id == id)
                    .ok_or_else(|| anyhow!("Unknown information request"))?;
                ensure!(
                    recipient_id(s, &s.teams[index], records, request.recipient.clone()) == who
                        && Some(request.generation) == launch.generation,
                    "Information request belongs to another agent generation"
                );
                ensure!(
                    request.error.is_none(),
                    "Information request is no longer active"
                );
                if let Some(previous) = &request.response {
                    ensure!(previous == &text, "Information response already recorded");
                } else {
                    request.response = Some(text.clone());
                    append(
                        &mut t,
                        format!("reply-{id}"),
                        &who,
                        LEAD_RECIPIENT,
                        Some(who.clone()),
                        format!(
                            "Response to information request {id} from {who} (reported; verify before claiming completion):\n{text}"
                        ),
                    )?;
                }
            }

            Command::Coordinate {
                session,
                components,
                paths,
            } => {
                ensure!(lead, "Only the lead coordinates scope");
                let r = record(records, &t.project_id, &session)?;
                ensure!(
                    reaches(&t, r) && session != t.lead.session_id,
                    "Agent is outside this worktree"
                );
                ensure!(
                    !s.teams.iter().any(|o| {
                        o.project_id == t.project_id
                            && o.id != t.id
                            && o.state != State::Stopped
                            && (o.lead.session_id == session || o.scopes.contains_key(&session))
                    }),
                    "Agent belongs to another chat team"
                );
                ensure!(
                    components
                        .iter()
                        .all(|id| project.components.iter().any(|c| &c.id == id)),
                    "Unknown component"
                );
                validate_paths(&paths)?;
                t.scopes.insert(
                    session,
                    ScopeReservation {
                        generation: generation(r)?,
                        components,
                        paths,
                    },
                );
            }
            Command::Request {
                id,
                action,
                settings,
            } => {
                ensure!(lead, "Only the lead can control workflows");
                valid_id(&id)?;
                let action_name = action;
                let action =
                    WorkflowAction::deserialize(serde_json::Value::String(action_name.clone()))
                        .ok()
                        .filter(|a| *a != WorkflowAction::Unknown)
                        .ok_or_else(|| anyhow!("Unknown workflow action"))?;
                ensure!(
                    serde_json::to_vec(&settings)?.len() <= MESSAGE_LIMIT,
                    "Settings too large"
                );
                if let Some(previous) = t.requests.iter().find(|r| r.id == id) {
                    ensure!(
                        previous.action == action && previous.settings == settings,
                        "Request ID already used"
                    );
                    ensure!(previous.state != WorkflowState::Held, REQUEST_HELD);
                } else {
                    // Paused or stopped work starts nothing new until the user continues it; a
                    // control that only halts work is still allowed.
                    ensure!(t.state == State::Running || action.halts(), WORK_HELD);
                    super::chat_settings::validate_settings(action, &action_name, &settings)?;
                    if matches!(
                        action,
                        WorkflowAction::SetAutoStage
                            | WorkflowAction::SkipAutoStage
                            | WorkflowAction::RetryAuto
                            | WorkflowAction::ScheduleAutoResume
                            | WorkflowAction::CancelAutoResume
                            | WorkflowAction::SetAutoUsageResume
                    ) || (action == WorkflowAction::ResumeAuto
                        && settings.get("device").is_some_and(|v| !v.is_null()))
                    {
                        ensure!(
                            settings["runId"].as_str().is_some_and(|s| !s.is_empty()),
                            "Read the current runId from agent team"
                        );
                    }
                    if action == WorkflowAction::SetAutoStage && settings["autonomous"] == true {
                        ensure!(
                            t.auto_catalog["allowAutonomous"] == true,
                            "Autonomous stage changes are disabled"
                        );
                    }
                    if action == WorkflowAction::CloseAgent {
                        let session = settings
                            .get("session")
                            .and_then(serde_json::Value::as_str)
                            .filter(|value| !value.trim().is_empty())
                            .context("closeAgent needs the agent's session id from `agent team`")?;
                        ensure!(
                            settings
                                .get("reason")
                                .and_then(serde_json::Value::as_str)
                                .is_some_and(|value| !value.trim().is_empty()),
                            "closeAgent needs a reason, which the user sees"
                        );
                        ensure!(session != t.lead.session_id, "The lead can't close itself");
                    }
                    // The project's lead names the worktree each stage or Auto run works in. Checked
                    // first, so a malformed one isn't mistaken for none by the checks below.
                    if let Some(worktree) = settings.get("worktree").filter(|v| !v.is_null()) {
                        ensure!(
                            action.is_stage()
                                || matches!(
                                    action,
                                    WorkflowAction::StartTask | WorkflowAction::StartAuto
                                )
                                || action.controls_auto(),
                            "startAgent works in the project folder and takes no worktree"
                        );
                        ensure!(
                            t.task.is_none(),
                            "Only the project's lead works in other worktrees"
                        );
                        ensure!(
                            !new_worktree(&settings)
                                && settings
                                    .get("request")
                                    .is_none_or(serde_json::Value::is_null),
                            "Use worktree, newWorktree or request, not more than one"
                        );
                        let worktree = worktree.as_str().ok_or_else(|| {
                            anyhow!("worktree is a worktree id from `agent team` (worktrees)")
                        })?;
                        crate::tasks::find(root, worktree).map_err(|error| {
                            anyhow!("{error}. Run `agent team` for the open worktrees' ids.")
                        })?;
                    }
                    // A story id is checked once, when the request is made, so a replay of
                    // the same request survives the story's later deletion.
                    let ids = settings
                        .get("stories")
                        .and_then(serde_json::Value::as_array);
                    let selected = settings
                        .get("story")
                        .filter(|v| !v.is_null())
                        .into_iter()
                        .chain(ids.into_iter().flatten());
                    if selected.clone().next().is_some() {
                        let stories = crate::stories::load(root)?;
                        for story in selected {
                            ensure!(
                                matches!(
                                    action,
                                    WorkflowAction::StartPlan | WorkflowAction::StartAuto
                                ),
                                "Only startPlan and startAuto take a story"
                            );
                            // Auto links its story to the run's worktree; the project checkout has
                            // none unless the request creates one.
                            ensure!(
                                action != WorkflowAction::StartAuto
                                    || request_worktree(&t, &settings).is_some()
                                    || new_worktree(&settings),
                                "Auto can take a story only in a worktree. Use newWorktree: true or ask the user to start one."
                            );
                            let story = story.as_str().unwrap_or_default();
                            let found = stories.iter().find(|s| s.id == story);
                            ensure!(
                                found
                                    .is_some_and(|s| ids.is_none()
                                        || s.kind == crate::stories::StoryKind::Story),
                                "Unknown story {story:?}. Run `agent stories` for the board's ids."
                            );
                            // A tracker's text (on the story or any descendant) can't start
                            // unattended work: the person answers the run's questions.
                            ensure!(
                                action != WorkflowAction::StartAuto
                                    || crate::stories::imported_source(&stories, story).is_none()
                                    || settings.get("autonomous")
                                        != Some(&serde_json::Value::Bool(true)),
                                "Story {story:?} was imported from a tracker, so its Auto run can't be autonomous. \
                             Start it without autonomous: true; the user answers its questions."
                            );
                        }
                    }
                    ensure!(
                        !new_worktree(&settings)
                            || (action == WorkflowAction::StartAuto
                                && (settings["story"].is_string() || ids.is_some())),
                        "newWorktree is only for startAuto with a story"
                    );
                    // Pause, resume and stop may target the run of an earlier startAuto, such as
                    // a story's own worktree, instead of this worktree's.
                    if let Some(target) = settings.get("request").filter(|v| !v.is_null()) {
                        ensure!(action.controls_auto(), "Only Auto controls take a request");
                        let target = target.as_str().unwrap_or_default();
                        ensure!(
                            t.requests
                                .iter()
                                .any(|r| r.id == target && r.action == WorkflowAction::StartAuto),
                            "Unknown startAuto request {target:?}"
                        );
                    }
                    if action == WorkflowAction::StartCouncilReview {
                        ensure!(t.council.enabled, "Review council is disabled");
                        t.council.validate(&t.presets)?;
                    }
                    if action.is_stage() {
                        ensure!(
                            !stage_active(&t, request_worktree(&t, &settings)),
                            STAGE_ACTIVE
                        );
                        ensure!(settings.is_object(), "Stage settings must be an object");
                        ensure!(
                            action != WorkflowAction::StartPlan
                                || settings["story"].is_string()
                                || settings["goal"]
                                    .as_str()
                                    .is_some_and(|goal| !goal.trim().is_empty()),
                            "startPlan needs the user's request as goal, or a story"
                        );
                        // Store immutable launch inputs separately from the caller's settings.
                    }
                    if action == WorkflowAction::StartTask {
                        ensure!(settings.is_object(), "startTask settings must be an object");
                        ensure!(
                            settings["instructions"]
                                .as_str()
                                .is_some_and(|text| !text.trim().is_empty()),
                            "startTask needs non-empty instructions"
                        );
                    }
                    let chat_id = (action == WorkflowAction::StartTask)
                        .then(|| {
                            settings
                                .get("chatId")
                                .and_then(serde_json::Value::as_str)
                                .filter(|s| !s.is_empty())
                                .map(String::from)
                        })
                        .flatten();
                    let chat_title = (action == WorkflowAction::StartTask)
                        .then(|| {
                            settings
                                .get("chatTitle")
                                .and_then(serde_json::Value::as_str)
                                .filter(|s| !s.is_empty())
                                .map(String::from)
                        })
                        .flatten();
                    if action.is_stage() {
                        let worktree = request_worktree(&t, &settings).map(str::to_owned);
                        supersede_pending_merges(
                            &mut t,
                            worktree.as_deref(),
                            &format!("Superseded by newer stage request {id}."),
                        )?;
                    }
                    t.requests.push(WorkflowRequest {
                        id,
                        council_run: None,
                        follow: None,
                        chat_id,
                        chat_title,
                        council: (action == WorkflowAction::StartCouncilReview).then(|| {
                            (
                                t.council.clone(),
                                t.presets
                                    .iter()
                                    .filter(|p| t.council.members.contains(&p.id))
                                    .cloned()
                                    .collect(),
                            )
                        }),
                        action,
                        settings,
                        state: WorkflowState::Queued,
                        result: None,
                        created_ms: Some(crate::pty::now_ms()),
                    });
                }
            }
            Command::Checkpoint { checkpoint } => {
                ensure!(lead, "Only the lead can checkpoint");
                ensure!(
                    serde_json::to_vec(&checkpoint)?.len() <= 64 * 1024,
                    "Checkpoint is too large"
                );
                t.checkpoint = checkpoint;
                t.checkpoint_required = false;
            }
            Command::Status { step, note } => {
                ensure!(lead, "Only the lead sets the chat status");
                ensure!(
                    LEAD_STEPS.contains(&step.as_str()),
                    "Unknown status step; use one of {}",
                    LEAD_STEPS.join(", ")
                );
                let note = note
                    .map(|note| note.trim().to_string())
                    .filter(|note| !note.is_empty());
                ensure!(
                    note.as_ref()
                        .is_none_or(|note| note.chars().count() <= STATUS_NOTE_LIMIT),
                    "Status note is too long"
                );
                t.status = Some(LeadStatus {
                    step,
                    note,
                    at_ms: crate::pty::now_ms(),
                });
            }
            Command::Delegate { .. } | Command::DelegateShared { .. } => {
                let shared = matches!(&command, Command::DelegateShared { .. });
                let (id, assignments, worktree) = match command {
                    Command::Delegate { id, assignments } => (id, assignments, None),
                    Command::DelegateShared {
                        id,
                        assignments,
                        worktree,
                    } => (id, assignments, worktree),
                    _ => unreachable!(),
                };
                ensure!(
                    lead && t.state == State::Running && t.reset.is_none(),
                    "Delegation is paused; ask the user to turn the agent team back on in Chat"
                );
                let task_only = shared
                    && !assignments.is_empty()
                    && assignments
                        .iter()
                        .all(|a| a.result_kind == ResultKind::Task);
                if !task_only {
                    ensure!(
                        !t.checkpoint.goal.trim().is_empty(),
                        "Checkpoint the goal, constraints, decisions, remaining work and validation before delegating"
                    );
                }
                valid_id(&id)?;
                if let Some(existing) = archive::lookup(root, s, &id)? {
                    ensure!(
                        existing.chat_team.as_deref() == Some(&t.id),
                        "Round identity belongs to another team"
                    );
                    ensure!(
                        existing.task.as_deref() == worktree.as_deref().or(t.task.as_deref())
                            && existing
                                .jobs
                                .iter()
                                .all(|job| job.shared_worktree == shared),
                        "Round identity already used with a different execution mode or worktree"
                    );
                    let mut copy = existing.clone();
                    let count = copy.jobs.len();
                    add_assignments(&mut copy, assignments)?;
                    ensure!(copy.jobs.len() == count, "Round identity already used");
                    return Ok((t, who, lead));
                }
                if !task_only {
                    ensure!(sub_builders_enabled(&t), "{SUB_BUILDERS_OFF}");
                }
                ensure!(
                    shared
                        || s.runs.iter().all(|r| r.chat_team.as_deref() != Some(&t.id)
                            || matches!(r.state, State::Complete | State::Stopped)),
                    "Finish the existing round before delegating again"
                );
                ensure!(!assignments.is_empty(), "Create at least one assignment");
                ensure!(
                    assignments.iter().all(|a| member(s, &t, &a.id).is_none()
                        && !archive::used(s, &t, &a.id)
                        && a.id != LEAD_RECIPIENT),
                    "Assignment IDs must be unique across team rounds"
                );
                let (run_task, run_target) = if let Some(wt) = worktree.as_deref() {
                    ensure!(
                        task_only,
                        "Only quick tasks can target another worktree with team-delegate-shared"
                    );
                    ensure!(
                        t.task.is_none(),
                        "Only the project's lead works in other worktrees"
                    );
                    let found = crate::tasks::find(root, wt)?;
                    (Some(wt.to_string()), found.worktree)
                } else {
                    (t.task.clone(), t.target.clone())
                };
                let tree = Path::new(&run_target);
                if !shared
                    && assignments
                        .iter()
                        .any(|a| a.result_kind == ResultKind::Code)
                {
                    match delegate_clean {
                        Some((team_id, target, res)) if team_id == t.id && target == run_target => {
                            res?;
                        }
                        _ => {
                            anyhow::bail!("Team target changed while checking worktree cleanliness")
                        }
                    }
                }
                let mut coordinator = Job::new(t.lead.preset.clone());
                coordinator.session_id = Some(t.lead.session_id.clone());
                coordinator.state = JobState::Running;
                let run_workers = if shared {
                    let mut workers = if !t.presets.is_empty() {
                        t.presets.clone()
                    } else {
                        t.workers.clone()
                    };
                    if task_only && !workers.iter().any(|w| w.id == t.lead.preset.id) {
                        workers.push(t.lead.preset.clone());
                    }
                    workers
                } else {
                    t.workers.clone()
                };
                let goal = if t.checkpoint.goal.trim().is_empty() && task_only {
                    assignments[0].instructions.clone()
                } else {
                    t.checkpoint.goal.clone()
                };
                let mut r = Run {
                    chat_team: Some(t.id.clone()),
                    auto: None,
                    id: id.clone(),
                    project_id: t.project_id.clone(),
                    task: run_task.clone(),
                    kind: Kind::Implementation,
                    state: State::Running,
                    goal,
                    components: vec![],
                    target: run_target.clone(),
                    branch: branch(tree)?,
                    source_revision: head(tree)?,
                    source_roots: vec![],
                    integrated_head: head(tree)?,
                    jobs: vec![],
                    coordinator: Some(coordinator),
                    workers: run_workers,
                    sealed: true,
                    accepted_partial: false,
                    planned: false,
                    created_ms: Some(crate::pty::now_ms()),
                    error: None,
                };
                r.components = project.components.iter().map(|c| c.id.clone()).collect();
                let mapped = target_project(project, r.task.as_deref(), &r.components)?;
                for assignment in &assignments {
                    ensure!(
                        assignment
                            .components
                            .iter()
                            .all(|id| r.components.contains(id)),
                        "Assignment contains an unknown or unavailable component"
                    );
                    if assignment.result_kind == ResultKind::Code {
                        for c in mapped.components.iter().filter(|c| {
                            assignment.components.is_empty()
                                || assignment.components.contains(&c.id)
                        }) {
                            ensure!(
                                crate::git::repo_root(&mapped.component_dir(c)).as_deref()
                                    == Some(tree),
                                "Code delegation requires components in the target repository; tell the user this layout cannot be delegated"
                            );
                        }
                    }
                }
                add_assignments(&mut r, assignments)?;
                for job in &mut r.jobs {
                    job.shared_worktree = shared;
                    set_role_model(&t.agent_models, &mut job.terminal, job.result_kind);
                    if shared {
                        job.task.clone_from(&r.task);
                    }
                }
                t.rounds.push(id);
                s.runs.push(r);
            }
            Command::Send { id, to, text } => {
                valid_id(&id)?;
                // Retiring the pending message must not release its identity for reuse.
                ensure!(
                    !id.strip_prefix(ASK_PREFIX)
                        .is_some_and(|key| t.information_requests.iter().any(|q| q.id == key)),
                    "Message identity reserved for an information request"
                );
                let to = recipient_id(s, &t, records, to);
                ensure!(
                    lead || to == LEAD_RECIPIENT,
                    "Workers communicate only with their owning lead"
                );
                ensure!(
                    to == LEAD_RECIPIENT
                        || member(s, &t, &to).is_some()
                        || (lead
                            && record(records, &t.project_id, &to).is_ok_and(|r| reaches(&t, r))),
                    "Recipient belongs to another team or does not exist"
                );
                ensure!(
                    member(s, &t, &to).is_none_or(|j| !j.discarded),
                    "Assignment {to} was discarded or closed, so it can't receive messages"
                );
                if lead && to != LEAD_RECIPIENT && member(s, &t, &to).is_none() {
                    let recipient = record(records, &t.project_id, &to)?;
                    ensure!(
                        recipient.metadata.kind == crate::TerminalKind::Agent,
                        "Recipient must be an agent"
                    );
                    let generation = generation(recipient)?;
                    if t.scopes
                        .get(&to)
                        .is_none_or(|scope| scope.generation != generation)
                    {
                        t.scopes.insert(
                            to.clone(),
                            ScopeReservation {
                                generation,
                                components: vec![],
                                paths: vec![],
                            },
                        );
                    }
                }
                append(
                    &mut t,
                    id,
                    &who,
                    &to,
                    if lead {
                        (to != LEAD_RECIPIENT).then(|| to.clone())
                    } else {
                        Some(who.clone())
                    },
                    text,
                )?;
            }
            Command::Report { summary, outputs } => {
                ensure!(
                    !lead && !summary.trim().is_empty() && summary.len() <= 60 * 1024,
                    "Workers must explicitly submit a report"
                );
                let mut validated_outputs = Vec::with_capacity(outputs.len());
                for path in &outputs {
                    let p = Path::new(path);
                    ensure!(
                        p.is_absolute(),
                        "Output path must be an absolute path: {path}"
                    );
                    ensure!(
                        std::fs::metadata(p).is_ok_and(|m| m.is_file()),
                        "Output file does not exist or is not a regular file: {path}"
                    );
                    if !validated_outputs.contains(path) {
                        validated_outputs.push(path.clone());
                    }
                }
                let r = s
                    .runs
                    .iter_mut()
                    .find(|r| {
                        r.chat_team.as_deref() == Some(&t.id) && r.jobs.iter().any(|j| j.id == who)
                    })
                    .unwrap();
                let j = r.jobs.iter_mut().find(|j| j.id == who).unwrap();
                ensure!(
                    matches!(j.result_kind, ResultKind::Report | ResultKind::Task)
                        || j.shared_worktree,
                    "Code assignments require committed results"
                );
                if let Some(previous) = &j.summary {
                    ensure!(
                        previous == &summary && j.outputs == validated_outputs,
                        "Report already submitted"
                    );
                }
                let is_task = j.result_kind == ResultKind::Task;
                j.summary = Some(summary.clone());
                j.outputs = validated_outputs.clone();
                j.reported_ms.get_or_insert_with(crate::pty::now_ms);
                // Given up on already: the report is kept, without reopening the assignment.
                let discarded = j.discarded;
                if !discarded {
                    j.state = JobState::Complete;
                    j.error = None;
                }
                let text = if is_task {
                    let origin = t
                        .requests
                        .iter()
                        .find(|req| req.id == who && req.action == WorkflowAction::StartTask);
                    let other_chat = origin.and_then(|req| {
                        let cid = req.chat_id.as_deref()?;
                        (t.active_chat.as_deref() != Some(cid)).then(|| {
                            req.chat_title
                                .as_deref()
                                .unwrap_or("another chat")
                                .to_string()
                        })
                    });
                    let header = match other_chat {
                        Some(title) => {
                            format!("Task {who} finished (from another chat '{title}'):")
                        }
                        None => format!("Task {who} finished:"),
                    };
                    if validated_outputs.is_empty() {
                        format!("{header}\n{summary}")
                    } else {
                        let list = validated_outputs
                            .iter()
                            .map(|p| format!("- {p}"))
                            .collect::<Vec<_>>()
                            .join("\n");
                        format!("{header}\n{summary}\nOutputs:\n{list}")
                    }
                } else {
                    format!(
                        "Report from {} (committed baseline {}; shared workers report live worktree edits):\n{}",
                        who,
                        j.base.as_deref().unwrap_or(&r.source_revision),
                        summary
                    )
                };
                let id = format!("report-{}", j.request_id);
                append(
                    &mut t,
                    id.clone(),
                    &who,
                    LEAD_RECIPIENT,
                    Some(who.clone()),
                    text,
                )?;
                if discarded && let Some(m) = t.messages.iter_mut().find(|m| m.id == id) {
                    m.passive = true;
                }
                if j.shared_worktree && j.result_kind == ResultKind::Code {
                    t.checkpoint_required = true;
                }
                resume_after_submission(r);
                settle_round(r);
            }
            Command::Result { summary, commit } => {
                ensure!(
                    !lead && !summary.trim().is_empty() && summary.len() <= 60 * 1024,
                    "Only workers submit code results"
                );
                let r = s
                    .runs
                    .iter_mut()
                    .find(|r| {
                        r.chat_team.as_deref() == Some(&t.id) && r.jobs.iter().any(|j| j.id == who)
                    })
                    .unwrap();
                let j = r.jobs.iter_mut().find(|j| j.id == who).unwrap();
                ensure!(
                    j.result_kind == ResultKind::Code && !j.shared_worktree,
                    "Shared and report assignments submit team-report without commits"
                );
                if let Some(old) = &j.commit {
                    ensure!(
                        old == &commit && j.summary.as_ref() == Some(&summary),
                        "Result already submitted"
                    );
                }
                let _task_id = j
                    .task
                    .as_deref()
                    .ok_or_else(|| anyhow!("No worker checkout"))?;
                let (task, clean_res) = match result_check {
                    Some((request_id, task_id, base, task_res, clean_res))
                        if j.request_id == request_id && j.task == task_id && j.base == base =>
                    {
                        (task_res?, clean_res)
                    }
                    _ => anyhow::bail!("Worker assignment changed while checking worktree"),
                };
                let tree = Path::new(&task.worktree);
                clean_res.unwrap_or_else(|| clean(tree))?;
                ensure!(
                    commit.chars().all(|c| c.is_ascii_hexdigit())
                        && commit == head(tree)?
                        && j.base.as_ref() != Some(&commit)
                        && ancestor(tree, j.base.as_deref().unwrap_or(""), &commit)?,
                    "Submit committed HEAD based on the assigned revision"
                );
                if !j.discarded {
                    if !matches!(j.state, JobState::Integrated | JobState::Integrating) {
                        j.state = JobState::Complete;
                    }
                    j.error = None;
                }
                j.commit = Some(commit.clone());
                j.summary = Some(summary.clone());
                let id = format!("result-{}", j.request_id);
                // `Integrate` refuses these, so the result is kept without asking for one.
                let late = j.discarded || r.state == State::Stopped;
                // A result sent again keeps the message its first submission queued.
                if !has_message(&t, &id) {
                    let next = if late {
                        "Its assignment was discarded or stopped, so it can't be integrated. The commit is kept in its worktree; tell the user if it matters."
                    } else {
                        "Integrate serially, verify, then checkpoint."
                    };
                    append(
                        &mut t,
                        id.clone(),
                        &who,
                        LEAD_RECIPIENT,
                        Some(who.clone()),
                        format!("Code result from {who}: {commit}\n{summary}\n{next}"),
                    )?;
                    if late && let Some(m) = t.messages.iter_mut().find(|m| m.id == id) {
                        m.passive = true;
                    }
                }
                resume_after_submission(r);
            }
            Command::Integrate { .. } => unreachable!(),
            Command::Finish { validation } => {
                ensure!(
                    lead && t.state == State::Running
                        && t.reset.is_none()
                        && !validation.trim().is_empty()
                        && !t.checkpoint_required,
                    "The active lead must verify and record validation"
                );
                if !s.runs.iter().any(|r| {
                    r.chat_team.as_deref() == Some(&t.id)
                        && !matches!(r.state, State::Stopped | State::Complete)
                }) && t.checkpoint.validation == validation
                {
                    return Ok((t, who, lead));
                }
                ensure!(
                    s.runs
                        .iter()
                        .filter(
                            |r| r.chat_team.as_deref() == Some(&t.id) && r.state != State::Stopped
                        )
                        .all(|r| r.jobs.iter().all(job_done)),
                    "Every report must be submitted and every code result integrated"
                );
                for r in s
                    .runs
                    .iter_mut()
                    .filter(|r| r.chat_team.as_deref() == Some(&t.id) && r.state != State::Stopped)
                {
                    r.state = State::Complete;
                }
                t.checkpoint.validation = validation;
            }
        }
        s.teams[index] = t.clone();
        Ok((t, who, lead))
    })
}
/// A failed assignment that still waits for a Retry or Discard.
fn undecided(j: &Job) -> bool {
    j.state == JobState::Failed && !j.discarded
}
/// Give up on the failed job at `index`: it no longer holds its round back, and neither its failure
/// nor the messages still queued for it need a turn.
fn discard_job(r: &mut Run, t: &mut Team, index: usize) {
    let j = &mut r.jobs[index];
    j.discarded = true;
    let notice = failure_notice(&j.request_id);
    for m in t
        .messages
        .iter_mut()
        .filter(|m| m.state == DeliveryState::Pending && (m.id == notice || m.recipient == j.id))
    {
        m.passive = true;
    }
}
/// Stop a round with discarded jobs once nothing else in it is under way or waits for a decision. A
/// stopped round holds back neither Resume nor Auto.
fn settle_round(r: &mut Run) {
    if !matches!(r.state, State::Complete | State::Stopped)
        && r.jobs.iter().any(|j| j.discarded)
        && !r.jobs.iter().any(undecided)
        && !round_active(r)
    {
        r.state = State::Stopped;
        clear_restart_notice(&mut r.error);
    }
}
/// The message that tells the lead a launch failed, by its request.
fn failure_notice(request: &str) -> String {
    format!("failed-{request}")
}
/// The lead closed `session`: the assignment it ran can no longer report, so it fails if it hadn't
/// already and is given up on, with those that needed its result. The rest of its round goes on. A
/// session that has since been launched for something else is left alone.
fn settle_closed_assignment(
    s: &mut Store,
    t: &mut Team,
    records: &[Record],
    session: &str,
    reason: &str,
) -> Result<()> {
    let Some(request) = record(records, &t.project_id, session)
        .ok()
        .and_then(|r| r.request_ids.last())
    else {
        return Ok(());
    };
    let Some((r, index)) = s
        .runs
        .iter_mut()
        .filter(|r| {
            r.chat_team.as_deref() == Some(&t.id)
                && !matches!(r.state, State::Complete | State::Stopped)
        })
        .find_map(|r| {
            let index = r.jobs.iter().position(|j| {
                j.session_id.as_deref() == Some(session) && &j.request_id == request
            })?;
            Some((r, index))
        })
    else {
        return Ok(());
    };
    let j = &mut r.jobs[index];
    if matches!(j.state, JobState::Launching | JobState::Running) {
        j.state = JobState::Failed;
        j.error = Some(format!("Closed by the lead: {reason}"));
        // An error the round paused with before is kept.
        if r.state == State::Running {
            r.error.clone_from(&j.error);
        }
    } else if j.state != JobState::Failed {
        return Ok(());
    }
    discard_job(r, t, index);
    give_up_dependents(r, t, GiveUp::Closed)
}
/// Why a job was given up on: the lead closed its agent, or the user stopped it.
#[derive(Clone, Copy)]
enum GiveUp {
    Closed,
    Stopped,
}
/// After a job is discarded: fail the pending work that needs a discarded result, since it can
/// never start, then let the rest of the round go on, or settle it if nothing is left.
fn give_up_dependents(r: &mut Run, t: &mut Team, why: GiveUp) -> Result<()> {
    let (verb, prefix, stopped) = match why {
        GiveUp::Closed => ("closed", "discarded", false),
        GiveUp::Stopped => ("stopped", "cancelled", true),
    };
    while let Some((index, needed)) = r.jobs.iter().enumerate().find_map(|(i, j)| {
        let needed = j.dependencies.iter().find(|id| {
            r.jobs
                .iter()
                .any(|dependency| &dependency.id == *id && dependency.discarded)
        })?;
        (j.state == JobState::Pending).then(|| (i, needed.clone()))
    }) {
        let j = &mut r.jobs[index];
        j.state = JobState::Failed;
        j.error = Some(format!("Needs {needed}, which was {verb}"));
        j.stopped = stopped;
        let (id, request) = (j.id.clone(), j.request_id.clone());
        discard_job(r, t, index);
        append_passive(
            t,
            format!("{prefix}-{request}"),
            format!("Assignment {id}: can't start, because it needs {needed}, which was {verb}."),
        )?;
    }
    // An unconfirmed launch still needs the user before the round goes on.
    if t.state == State::Running
        && !r
            .jobs
            .iter()
            .any(|j| j.state == JobState::Launching && j.error.is_some())
    {
        resume_after_submission(r);
    }
    settle_round(r);
    Ok(())
}
/// Retry may not start work whose dependencies were given up on, and reopening a stopped round
/// must pass the checks a new round does: the stopped round released its worktree, so Auto or
/// another round may hold it now.
fn ensure_retry_allowed(s: &Store, t: &Team, index: usize, assignment: &str) -> Result<()> {
    let r = &s.runs[index];
    if let Some(j) = r.jobs.iter().find(|j| j.id == assignment)
        && let Some(needed) = j.dependencies.iter().find(|id| {
            r.jobs
                .iter()
                .any(|dependency| &dependency.id == *id && dependency.discarded)
        })
    {
        bail!(
            "Assignment {assignment} needs {needed}, which was given up on. Retry {needed} first"
        );
    }
    if r.state != State::Stopped {
        return Ok(());
    }
    ensure!(
        !s.owners.iter().any(|o| o.target == r.target
            && !(o.project_id == t.project_id && o.kind == OwnerKind::Chat && o.id == t.id)),
        "Auto or another owner controls this worktree now; delegate the work again instead"
    );
    let shared = r.jobs.iter().all(|j| j.shared_worktree);
    ensure!(
        !s.runs.iter().enumerate().any(|(i, other)| i != index
            && other.project_id == t.project_id
            && Path::new(&other.target) == Path::new(&r.target)
            && matches!(other.state, State::Running | State::Paused)
            && (!shared || other.auto.is_some() || other.chat_team.as_deref() != Some(&t.id))),
        "Another round now runs in this worktree; finish it before retrying this one"
    );
    Ok(())
}
fn resume_after_submission(r: &mut Run) {
    if r.state == State::Paused
        && !r
            .jobs
            .iter()
            .any(|j| undecided(j) || j.state == JobState::Integrating)
    {
        r.state = State::Running;
        r.error = None;
    }
}
pub(super) fn validate_paths(paths: &[String]) -> Result<()> {
    ensure!(
        paths.iter().all(|p| !p.is_empty()
            && Path::new(p)
                .components()
                .all(|c| matches!(c, std::path::Component::Normal(_)))),
        "Paths must be relative paths without . or .."
    );
    Ok(())
}
fn path_parts(path: &str) -> Vec<String> {
    path.split(['/', '\\'])
        .filter(|segment| !segment.is_empty())
        .map(str::to_lowercase)
        .collect()
}
fn paths_overlap(a: &str, b: &str) -> bool {
    let a = path_parts(a);
    let b = path_parts(b);
    !a.is_empty() && !b.is_empty() && (a.starts_with(&b) || b.starts_with(&a))
}
fn overlaps(a: &[String], ap: &[String], b: &[String], bp: &[String]) -> bool {
    if !ap.is_empty() && !bp.is_empty() {
        return ap.iter().any(|a| bp.iter().any(|b| paths_overlap(a, b)));
    }
    a.is_empty() || b.is_empty() || a.iter().any(|c| b.contains(c))
}
pub fn waiting(root: &Path, project: &str, run: &str, job: &str, reason: &str) -> Result<()> {
    modify(root, |s| {
        let r = s
            .runs
            .iter_mut()
            .find(|r| r.project_id == project && r.id == run)
            .ok_or_else(|| anyhow!("Unknown run"))?;
        if let Some(j) = r
            .jobs
            .iter_mut()
            .find(|j| j.id == job && j.state == JobState::Pending)
        {
            j.error = Some(reason.into());
        }
        Ok(())
    })
}
/// Existing agents start with the whole worktree reserved until the lead records an agreed scope.
pub fn shared_launch_available(
    root: &Path,
    project: &str,
    run: &str,
    job: &str,
    records: &[Record],
) -> Result<()> {
    modify(root, |s| {
        let r = s
            .runs
            .iter()
            .find(|r| r.id == run && r.project_id == project)
            .ok_or_else(|| anyhow!("Unknown run"))?;
        let Some(j) = r.jobs.iter().find(|j| j.id == job && j.shared_worktree) else {
            return Ok(());
        };
        if matches!(j.result_kind, ResultKind::Report | ResultKind::Task) {
            return Ok(());
        }
        let t = s
            .teams
            .iter()
            .find(|t| Some(&t.id) == r.chat_team.as_ref())
            .ok_or_else(|| anyhow!("Missing team"))?;
        for record in records.iter().filter(|record| {
            record.metadata.project_id == project
                && record.metadata.task == r.task
                && record.metadata.kind == crate::TerminalKind::Agent
                && record.id != t.lead.session_id
                && record
                    .snapshot
                    .as_ref()
                    .is_some_and(|snapshot| snapshot.running)
                && !ready(record)
        }) {
            if s.runs
                .iter()
                .filter(|r| r.chat_team.as_deref() == Some(&t.id))
                .flat_map(|r| &r.jobs)
                .any(|job| job.session_id.as_deref() == Some(&record.id))
            {
                continue;
            }
            let scope = t.scopes.get(&record.id);
            ensure!(
                scope.is_some_and(|scope| Some(scope.generation)
                    == record.snapshot.as_ref().map(|s| s.generation)
                    && !overlaps(&scope.components, &scope.paths, &j.components, &j.paths)),
                "Waiting for coordination: {} owns an overlapping or unknown scope. Contact it, then record the agreed scope with team-coordinate.",
                record.metadata.name
            );
        }
        Ok(())
    })
}
/// Reserve under the orchestration lock; excludes the persistent lead from the worker budget.
pub(super) fn reserve_check(s: &Store, project: &str, run: &str, job: &str) -> Result<()> {
    let r = s
        .runs
        .iter()
        .find(|r| r.id == run && r.project_id == project)
        .ok_or_else(|| anyhow!("Unknown run"))?;
    if let Some(id) = &r.chat_team {
        let t = s
            .teams
            .iter()
            .find(|t| &t.id == id)
            .ok_or_else(|| anyhow!("Missing team"))?;
        ensure!(
            t.state == State::Running && t.reset.is_none(),
            "Team is paused or replacing its lead"
        );
        let candidate =
            r.jobs.iter().find(|j| j.id == job).ok_or_else(|| {
                anyhow!("The chat lead is attached, never launched as a coordinator")
            })?;
        if candidate.result_kind != ResultKind::Task {
            let occupied = s
                .runs
                .iter()
                .filter(|r| r.chat_team.as_deref() == Some(id) && r.state != State::Stopped)
                .flat_map(|r| &r.jobs)
                .filter(|j| {
                    j.id != job
                        && j.result_kind != ResultKind::Task
                        && matches!(j.state, JobState::Launching | JobState::Running)
                })
                .count();
            ensure!(occupied < t.limit, "Sub-builder concurrency limit reached");
        }
        if candidate.shared_worktree && candidate.result_kind == ResultKind::Code {
            ensure!(
                !s.runs
                    .iter()
                    .filter(|other| other.target == r.target && other.state != State::Stopped)
                    .flat_map(|r| &r.jobs)
                    .any(|other| other.id != job
                        && matches!(
                            other.state,
                            JobState::Launching | JobState::Running | JobState::Integrating
                        )
                        && other.result_kind == ResultKind::Code
                        && overlaps(
                            &candidate.components,
                            &candidate.paths,
                            &other.components,
                            &other.paths
                        )),
                "Waiting for coordination: another assignment owns this scope"
            );
        }
    }
    Ok(())
}

/// A `startAuto` that creates its own worktree: `newWorktree: true` or `{branch?, base?}`.
fn new_worktree(settings: &serde_json::Value) -> bool {
    settings
        .get("newWorktree")
        .is_some_and(|v| v.as_bool() == Some(true) || v.is_object())
}

pub(super) const STAGE_ACTIVE: &str =
    "A plan, build, fix, review or merge is already active in this worktree";

/// The worktree a request works in: the task its `worktree` names, else the team's own.
fn request_worktree<'a>(team: &'a Team, settings: &'a serde_json::Value) -> Option<&'a str> {
    settings
        .get("worktree")
        .and_then(serde_json::Value::as_str)
        .or(team.task.as_deref())
}

/// Whether a `startMerge` request is still awaiting the user's in-Chat confirmation.
pub(super) fn awaits_merge_confirmation(request: &WorkflowRequest) -> bool {
    request.action == WorkflowAction::StartMerge
        && matches!(
            request.state,
            WorkflowState::Queued | WorkflowState::Waiting
        )
        && (request
            .settings
            .get("mergeAnyway")
            .and_then(serde_json::Value::as_bool)
            == Some(true)
            || request
                .settings
                .get("commitSource")
                .and_then(serde_json::Value::as_array)
                .is_some_and(|items| !items.is_empty()))
}

fn supersede_pending_merges(team: &mut Team, worktree: Option<&str>, reason: &str) -> Result<()> {
    let ids: Vec<String> = team
        .requests
        .iter()
        .filter(|r| awaits_merge_confirmation(r) && request_worktree(team, &r.settings) == worktree)
        .map(|r| r.id.clone())
        .collect();
    for id in ids {
        if let Some(req) = team.requests.iter_mut().find(|r| r.id == id) {
            req.state = WorkflowState::Failed;
            req.result = Some(reason.to_owned());
        }
        append_passive(
            team,
            format!("workflow-{id}"),
            format!("Workflow {id}: failed. {reason}"),
        )?;
    }
    Ok(())
}

/// One stage at a time in each worktree; the project's lead can run stages in several at once.
/// An unanswered merge confirmation does not block newer stage requests, which supersede it.
pub(super) fn stage_active(team: &Team, worktree: Option<&str>) -> bool {
    team.requests.iter().any(|r| {
        r.action.is_stage()
            && !awaits_merge_confirmation(r)
            && request_worktree(team, &r.settings) == worktree
            && matches!(
                r.state,
                WorkflowState::Queued
                    | WorkflowState::Starting
                    | WorkflowState::Running
                    | WorkflowState::Waiting
            )
    })
}

/// Preserve settled council reports before a later round reuses their lane files.
fn archive_council(root: &Path, id: &str, run: &mut serde_json::Value) -> Result<()> {
    let Some(branch) = run["branch"].as_str() else {
        return Ok(());
    };
    let folder = crate::reviews::dir(root)?
        .join("councils")
        .join(crate::workspace::session_id(
            id,
            crate::model::REVIEW_SCOPE,
            "council",
        ));
    std::fs::create_dir_all(&folder)?;
    for (index, member) in run["members"].as_array().into_iter().flatten().enumerate() {
        if !["done", "failed"].contains(&member["state"].as_str().unwrap_or("")) {
            continue;
        }
        let Some(lane) = member["preset"]["id"].as_str() else {
            continue;
        };
        let source = crate::reviews::lane_file(root, branch, Some(lane))?;
        let stamp = source.with_extension("json");
        let recorded: serde_json::Value = std::fs::read(&stamp)
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default();
        if recorded["round"] != run["round"] {
            continue;
        }
        for (from, to) in [
            (source, folder.join(format!("{index}.md"))),
            (stamp, folder.join(format!("{index}.json"))),
        ] {
            if from.is_file() && !to.exists() {
                std::fs::copy(from, to)?;
            }
        }
    }
    run["archive"] = folder.display().to_string().into();
    Ok(())
}

pub fn control(
    root: &Path,
    project: &str,
    id: &str,
    control: Control,
    records: &[Record],
) -> Result<Team> {
    let _work = if matches!(
        control,
        Control::Catalog { .. } | Control::Settings { .. } | Control::RequestState { .. }
    ) {
        None
    } else {
        Some(work_lock(root, project)?)
    };
    modify(root, |s| {
        let mut t = team(s, project, id)?.clone();
        match control {
            Control::Catalog {
                presets,
                roles,
                models,
                council,
                read_only_lead,
                auto_worktree_cleanup,
                auto_catalog,
            } => {
                ensure!(presets.iter().all(supported), "Unsupported agent preset");
                council.validate(&presets)?;
                t.council = council;
                t.presets = presets;
                t.agent_roles = roles;
                t.agent_models = models;
                t.auto_worktree_cleanup = auto_worktree_cleanup;
                t.auto_agents
                    .extend(active_auto_agents(&auto_catalog).map(str::to_owned));
                t.auto_catalog = auto_catalog;
                if let Some(read_only_lead) = read_only_lead {
                    t.read_only_lead = read_only_lead;
                }
                // Waiting jobs launch on the current choice, not a model refused since.
                for j in s
                    .runs
                    .iter_mut()
                    .filter(|r| r.chat_team.as_deref() == Some(&t.id))
                    .flat_map(|r| &mut r.jobs)
                    .filter(|j| j.state == JobState::Pending)
                {
                    set_role_model(&t.agent_models, &mut j.terminal, j.result_kind);
                }
            }
            Control::RetryCouncil { id } => {
                ensure!(t.council.enabled, "Review council is disabled");
                let previous = t
                    .requests
                    .iter()
                    .find(|r| {
                        r.id == id
                            && r.action == WorkflowAction::StartCouncilReview
                            && r.state == WorkflowState::Failed
                    })
                    .ok_or_else(|| anyhow!("No failed council to retry"))?;
                let settings = previous.settings.clone();
                let worktree = request_worktree(&t, &settings).map(str::to_owned);
                ensure!(!stage_active(&t, worktree.as_deref()), STAGE_ACTIVE);
                t.council.validate(&t.presets)?;
                let id = new_id();
                supersede_pending_merges(
                    &mut t,
                    worktree.as_deref(),
                    &format!("Superseded by newer stage request {id}."),
                )?;
                t.requests.push(WorkflowRequest {
                    id,
                    action: WorkflowAction::StartCouncilReview,
                    settings,
                    state: WorkflowState::Queued,
                    result: None,
                    council_run: None,
                    follow: None,
                    chat_id: None,
                    chat_title: None,
                    created_ms: Some(crate::pty::now_ms()),
                    council: Some((
                        t.council.clone(),
                        t.presets
                            .iter()
                            .filter(|p| t.council.members.contains(&p.id))
                            .cloned()
                            .collect(),
                    )),
                });
            }
            Control::RequestState {
                id,
                state,
                mut result,
                passive,
                follow,
                chat_id,
                chat_title,
            } => {
                ensure!(
                    !matches!(
                        state,
                        WorkflowState::Queued | WorkflowState::Uncertain | WorkflowState::Unknown
                    ),
                    "Invalid request state"
                );
                let running = t.state == State::Running;
                let request = t
                    .requests
                    .iter_mut()
                    .find(|r| r.id == id)
                    .ok_or_else(|| anyhow!("Unknown request"))?;
                ensure!(
                    state != WorkflowState::Held
                        && (state != WorkflowState::Starting || running || request.action.halts()),
                    "Work is paused or stopped; nothing starts until the user continues it"
                );
                ensure!(
                    match request.state {
                        WorkflowState::Queued | WorkflowState::Waiting => true,
                        WorkflowState::Starting => state != WorkflowState::Starting,
                        WorkflowState::Running => {
                            state == WorkflowState::Running
                                || state.settled_label().is_some()
                                || (state == WorkflowState::Waiting && unstarted_auto(request))
                        }
                        WorkflowState::Held
                        | WorkflowState::Completed
                        | WorkflowState::Failed
                        | WorkflowState::NeedsUser
                        | WorkflowState::Uncertain
                        | WorkflowState::Unknown => false,
                    },
                    "Request already claimed or finished"
                );
                ensure!(
                    result
                        .as_ref()
                        .is_none_or(|text| text.len() <= MESSAGE_LIMIT),
                    "Result too large"
                );
                if let Some(follow) = &follow {
                    ensure!(
                        request.action == WorkflowAction::StartAuto
                            && state.settled_label().is_some(),
                        "Only a settled startAuto follows its run"
                    );
                    ensure!(
                        serde_json::to_vec(follow)?.len() <= MESSAGE_LIMIT,
                        "Follow record too large"
                    );
                }
                if state == WorkflowState::Running
                    && request.action == WorkflowAction::StartCouncilReview
                {
                    let mut run =
                        serde_json::from_str(result.as_deref().context("Missing council state")?)?;
                    archive_council(root, &id, &mut run)?;
                    request.council_run = Some(run);
                }
                // A lead review's progress survives restarts like a council's. Its findings stay
                // in the regular review files, so there is nothing to archive.
                if state == WorkflowState::Running && request.action == WorkflowAction::StartReview
                {
                    request.council_run = Some(serde_json::from_str(
                        result.as_deref().context("Missing review state")?,
                    )?);
                }
                if state.settled_label().is_some()
                    && let Some(archive) = request
                        .council_run
                        .as_ref()
                        .and_then(|r| r["archive"].as_str())
                {
                    result = Some(format!(
                        "{}\nFull council reports: {archive}",
                        result.unwrap_or_default()
                    ));
                }
                // A start that had begun when work paused waits again: held, like the requests
                // the pause found queued, so continuing work doesn't start it by itself.
                request.state =
                    if state == WorkflowState::Waiting && !running && !request.action.halts() {
                        WorkflowState::Held
                    } else {
                        state
                    };
                request.result = result.clone();
                if follow.is_some() {
                    request.follow = follow;
                }
                let closed = (request.action == WorkflowAction::CloseAgent
                    && state == WorkflowState::Completed)
                    .then(|| request.settings.clone());
                if request.action == WorkflowAction::StartTask {
                    if let Some(cid) = chat_id.filter(|s| !s.is_empty()) {
                        if request.chat_id.is_none() {
                            request.chat_id = Some(cid.clone());
                        }
                        t.active_chat = Some(cid);
                    }
                    if let Some(title) = chat_title.filter(|s| !s.is_empty())
                        && request.chat_title.is_none()
                    {
                        request.chat_title = Some(title);
                    }
                }
                if let Some(outcome) = state.settled_label() {
                    let message = format!("workflow-{id}");
                    let text = format!("Workflow {id}: {outcome}. {}", result.unwrap_or_default());
                    if passive {
                        append_passive(&mut t, message, text)?;
                    } else {
                        append(&mut t, message, "patchbay", LEAD_RECIPIENT, None, text)?;
                    }
                }
                if let Some(settings) = closed {
                    settle_closed_assignment(
                        s,
                        &mut t,
                        records,
                        settings["session"].as_str().unwrap_or_default(),
                        settings["reason"].as_str().unwrap_or_default().trim(),
                    )?;
                }
            }
            Control::Note { id, text, sessions } => {
                append_passive(&mut t, format!("note-{id}"), text)?;
                let now = crate::pty::now_ms();
                for session in sessions {
                    t.noted_since.entry(session.clone()).or_insert(now);
                    t.noted_agents.insert(session);
                }
            }
            Control::NotesDelivered { ids } => {
                let mut delivered = Vec::new();
                for m in &mut t.messages {
                    if m.passive && m.state == DeliveryState::Pending && ids.contains(&m.id) {
                        m.state = DeliveryState::Delivered;
                        delivered.push(m.id.clone());
                    }
                }
                record_lead_deliveries(&mut t, &delivered);
            }
            Control::Pause => {
                t.state = State::Paused;
                hold_requests(&mut t);
            }
            Control::Block { reason } => {
                t.state = State::Paused;
                hold_requests(&mut t);
                t.error = Some(reason.chars().take(8000).collect());
            }
            Control::ReleaseHeld { ids } => {
                ensure!(
                    t.state == State::Running,
                    "Continue work first; held work runs only while work runs"
                );
                for id in &ids {
                    let request = t
                        .requests
                        .iter()
                        .find(|r| &r.id == id && r.state == WorkflowState::Held)
                        .ok_or_else(|| anyhow!("No held request {id:?}"))?;
                    ensure!(
                        !request.action.is_stage()
                            || !stage_active(&t, request_worktree(&t, &request.settings)),
                        "Another stage is under way in that worktree. Discard this one or wait for it."
                    );
                    let worktree = request
                        .action
                        .is_stage()
                        .then(|| request_worktree(&t, &request.settings).map(str::to_owned));
                    // Supersede before queueing so a released confirmable merge does not match itself.
                    if let Some(worktree) = worktree {
                        supersede_pending_merges(
                            &mut t,
                            worktree.as_deref(),
                            &format!("Superseded by released stage request {id}."),
                        )?;
                    }
                    let request = t.requests.iter_mut().find(|r| &r.id == id).unwrap();
                    request.state = WorkflowState::Queued;
                    request.result = None;
                }
            }
            Control::DiscardHeld { ids } => {
                for id in &ids {
                    let request = t
                        .requests
                        .iter_mut()
                        .find(|r| &r.id == id && r.state == WorkflowState::Held)
                        .ok_or_else(|| anyhow!("No held request {id:?}"))?;
                    request.state = WorkflowState::Failed;
                    request.result = Some("Discarded by the user.".into());
                    append_passive(
                        &mut t,
                        format!("workflow-{id}"),
                        format!(
                            "Workflow {id}: failed. The user discarded it; don't request it again unless they ask."
                        ),
                    )?;
                }
            }
            Control::Resume => {
                ensure_available_for_team(s, &t)?;
                match record(records, project, &t.lead.session_id) {
                    Ok(r) => ensure!(
                        generation(r)? == t.lead.generation,
                        "Lead generation changed; refresh team state first"
                    ),
                    // A forgotten lead is rebuilt by the next message (`continue_lead`).
                    // A new preset carries its own launch template; switching to another
                    // retained session instead requires that target to exist.
                    Err(_) => {
                        if let Some(reset) = &t.reset
                            && reset.launch.is_none()
                            && reset.next_session != t.lead.session_id
                        {
                            record(records, project, &reset.next_session)?;
                        }
                    }
                }
                ensure!(
                    t.reset
                        .as_ref()
                        .is_none_or(|r| r.phase != ResetPhase::Launching),
                    "Reconcile the pending lead replacement first"
                );
                if let Some(reset) = &mut t.reset {
                    reset.phase = ResetPhase::Queued;
                    reset.error = None;
                }
                t.state = State::Running;
                t.error = None;
                for r in s
                    .runs
                    .iter_mut()
                    .filter(|r| r.chat_team.as_deref() == Some(&t.id) && r.state == State::Paused)
                {
                    if let Some(j) = r.jobs.iter().find(|j| undecided(j)) {
                        bail!(
                            "Assignment {} ({}) failed. Retry or discard it before resuming",
                            j.id,
                            j.terminal.name
                        );
                    }
                    if restart_notice(r.error.as_deref())
                        || r.jobs
                            .iter()
                            .any(|j| j.launched_ms > 0 || j.session_id.is_some())
                    {
                        r.state = State::Running;
                        clear_restart_notice(&mut r.error);
                    }
                }
                if !s
                    .owners
                    .iter()
                    .any(|o| o.kind == OwnerKind::Chat && o.id == t.id)
                {
                    s.owners.push(Owner {
                        project_id: project.into(),
                        target: t.target.clone(),
                        kind: OwnerKind::Chat,
                        id: t.id.clone(),
                    });
                }
                t.recovery = true;
            }
            Control::Stop => {
                t.state = State::Stopped;
                clear_restart_notice(&mut t.error);
                t.reset = None;
                // Running stages keep their state: the desktop fails each one whose agents it
                // stops (`STOPPED_BY_USER`), and one that had already finished settles from its
                // real outcome. Any other request still starting (a stage, Auto run or sub-builder)
                // fails now, so its launch can't claim it and the desktop stops what it started.
                hold_requests(&mut t);
                let launching: Vec<_> = t
                    .requests
                    .iter_mut()
                    .filter(|r| {
                        !r.action.halts()
                            && (r.state == WorkflowState::Starting
                                || (r.state == WorkflowState::Running && unstarted_auto(r)))
                    })
                    .map(|r| {
                        r.state = WorkflowState::Failed;
                        r.result = Some(STOPPED_BY_USER.into());
                        r.id.clone()
                    })
                    .collect();
                for id in launching {
                    append_passive(
                        &mut t,
                        format!("workflow-{id}"),
                        format!("Workflow {id}: failed. {STOPPED_BY_USER}"),
                    )?;
                }
                for r in s
                    .runs
                    .iter_mut()
                    .filter(|r| r.chat_team.as_deref() == Some(&t.id) && r.state != State::Complete)
                {
                    r.state = State::Stopped;
                    clear_restart_notice(&mut r.error);
                }
                s.owners
                    .retain(|o| !(o.kind == OwnerKind::Chat && o.id == t.id));
            }
            Control::Retry {
                assignment,
                terminal,
            } => {
                ensure!(
                    terminal.as_ref().is_none_or(supported),
                    "Choose a supported sub-builder preset"
                );
                let index = s
                    .runs
                    .iter()
                    .position(|r| {
                        r.project_id == project
                            && r.chat_team.as_deref() == Some(&t.id)
                            && r.state != State::Complete
                            && r.jobs.iter().any(|j| {
                                j.id == assignment
                                    && (r.state != State::Stopped
                                        || (j.stopped && t.state != State::Stopped))
                            })
                    })
                    .ok_or_else(|| anyhow!("Unknown assignment"))?;
                ensure_retry_allowed(s, &t, index, &assignment)?;
                let reopening = s.runs[index].state == State::Stopped;
                let r = &mut s.runs[index];
                if reopening {
                    t.finished.rounds.remove(&r.id);
                }
                let j = r
                    .jobs
                    .iter_mut()
                    .find(|j| j.id == assignment)
                    .ok_or_else(|| anyhow!("Unknown assignment"))?;
                ensure!(
                    matches!(j.state, JobState::Failed | JobState::Launching),
                    "Only a failed or unconfirmed assignment can retry"
                );
                // An unconfirmed launch may still be live under its original agent.
                ensure!(
                    terminal.is_none() || j.state == JobState::Failed,
                    "Only a failed assignment can change agent"
                );
                // Failed owned sessions are stopped by the desktop before this operation.
                if j.state == JobState::Failed {
                    j.request_id = new_id();
                    j.session_id = None;
                }
                // `preset` stays the lead's request, so its delegation remains idempotent.
                if let Some(terminal) = terminal {
                    j.terminal = terminal;
                } else if j.state == JobState::Failed {
                    // Another model may have been chosen since it failed.
                    set_role_model(&t.agent_models, &mut j.terminal, j.result_kind);
                }
                j.state = JobState::Pending;
                j.observed_working = false;
                j.error = None;
                j.discarded = false;
                j.stopped = false;
                r.state = State::Running;
                r.error = None;
                if t.state != State::Paused || t.error.as_deref() != Some(RESTART_NOTICE) {
                    t.error = None;
                }
            }
            Control::Discard { assignment } => {
                let (r, index) = s
                    .runs
                    .iter_mut()
                    .filter(|r| {
                        r.chat_team.as_deref() == Some(&t.id)
                            && !matches!(r.state, State::Complete | State::Stopped)
                    })
                    .find_map(|r| {
                        let index = r.jobs.iter().position(|j| j.id == assignment)?;
                        Some((r, index))
                    })
                    .ok_or_else(|| anyhow!("Unknown assignment"))?;
                ensure!(
                    undecided(&r.jobs[index]),
                    "Only a failed assignment can be discarded"
                );
                ensure!(
                    !round_active(r),
                    "Other assignments in this round are unfinished. Retry this one, or stop them on the Agents canvas"
                );
                let request = r.jobs[index].request_id.clone();
                discard_job(r, &mut t, index);
                settle_round(r);
                append_passive(
                    &mut t,
                    format!("discarded-{request}"),
                    format!(
                        "Assignment {assignment}: failed. The user discarded it; don't start it again unless they ask."
                    ),
                )?;
            }
            Control::Cancel { assignment } => {
                let (r, index) = s
                    .runs
                    .iter_mut()
                    .filter(|r| {
                        r.chat_team.as_deref() == Some(&t.id)
                            && !matches!(r.state, State::Complete | State::Stopped)
                    })
                    .find_map(|r| {
                        let index = r.jobs.iter().position(|j| j.id == assignment)?;
                        Some((r, index))
                    })
                    .ok_or_else(|| anyhow!("Unknown assignment"))?;
                // An integrating result may already be merged, or stopped on a conflict, in the
                // target: stopping it now would leave the merge and `integrated_head` unreconciled.
                ensure!(
                    r.jobs[index].state != JobState::Integrating,
                    "This assignment's result is being merged. Resolve or finish the merge before stopping it"
                );
                ensure!(
                    matches!(
                        r.jobs[index].state,
                        JobState::Pending | JobState::Launching | JobState::Running
                    ),
                    "Only an active assignment can be stopped"
                );
                let request = r.jobs[index].request_id.clone();
                let j = &mut r.jobs[index];
                j.state = JobState::Failed;
                j.error = Some("Stopped by you".into());
                j.stopped = true;
                discard_job(r, &mut t, index);
                append_passive(
                    &mut t,
                    format!("cancelled-{request}"),
                    format!(
                        "Assignment {assignment}: Stopped by you. Don't start it again unless the user asks."
                    ),
                )?;
                give_up_dependents(r, &mut t, GiveUp::Stopped)?;
            }
            Control::Settings { workers, limit } => {
                ensure!(
                    (1..=8).contains(&limit)
                        && !workers.is_empty()
                        && workers.iter().all(supported),
                    "Choose supported Claude, Codex, Antigravity or Muse presets, or OpenCode local models, and 1–8 sub-builders"
                );
                let ids: HashSet<_> = workers.iter().map(|w| &w.id).collect();
                ensure!(
                    ids.len() == workers.len(),
                    "Sub-builder presets must be unique"
                );
                t.workers = workers;
                t.limit = limit;
            }
            Control::Reset {
                id,
                session,
                clear_history,
            } => {
                queue_reset(
                    s,
                    &mut t,
                    project,
                    records,
                    Reset {
                        launch: None,
                        id,
                        next_session: session,
                        phase: ResetPhase::Queued,
                        clear_history,
                        interrupt_current: false,
                        complete_task: false,
                        error: None,
                        conversation: None,
                        chat: None,
                        resumed: false,
                    },
                )?;
            }
            Control::OpenChat {
                id,
                session,
                chat,
                conversation,
                saved_context,
            } => {
                ensure!(
                    conversation
                        .as_deref()
                        .is_none_or(crate::adapters::valid_id),
                    "Invalid conversation ID"
                );
                let queued = queue_reset(
                    s,
                    &mut t,
                    project,
                    records,
                    Reset {
                        launch: None,
                        id,
                        next_session: session,
                        phase: ResetPhase::Queued,
                        clear_history: true,
                        interrupt_current: false,
                        complete_task: false,
                        error: None,
                        conversation,
                        chat: Some(chat),
                        resumed: false,
                    },
                )?;
                // Reference for a fresh fallback when the chat's provider history is gone.
                // Replace any earlier chat's transcript only when a new switch is queued.
                if queued {
                    t.saved_context = saved_context
                        .map(|context| excerpt(&context, 16000))
                        .unwrap_or_default();
                }
            }
            Control::CompleteTask {
                id,
                since_ms,
                worktree,
            } => {
                valid_id(&id)?;
                if let Some(wt) = &worktree {
                    ensure!(!wt.trim().is_empty(), "Invalid worktree ID");
                }
                if t.state != State::Stopped
                    && !t.finished.tasks.contains(&id)
                    && t.reset.as_ref().is_none_or(|r| r.id != id)
                {
                    if let Some(worktree) =
                        worktree.filter(|wt| t.task.as_deref() != Some(wt.as_str()))
                    {
                        complete_worktree(root, s, &mut t, id, &worktree, since_ms, records)?;
                    } else {
                        complete_task(s, &mut t, project, id, since_ms, records)?;
                    }
                }
            }
            Control::ResolveDelivery { id, delivered } => {
                let m = t
                    .messages
                    .iter_mut()
                    .find(|m| m.id == id)
                    .ok_or_else(|| anyhow!("Unknown message"))?;
                ensure!(
                    m.state == DeliveryState::Uncertain,
                    "Only uncertain deliveries need recovery"
                );
                let recipient = m.recipient.clone();
                m.state = if delivered {
                    DeliveryState::Delivered
                } else {
                    DeliveryState::Pending
                };
                if delivered {
                    record_lead_deliveries(&mut t, &[id]);
                } else {
                    t.deliveries.retain(|d| d.recipient != recipient);
                }
            }
            Control::HandoffApplied { id } => {
                if t.handoff.as_ref().is_some_and(|h| h.id == id) {
                    t.handoff = None;
                }
            }
        }
        *team(s, project, &t.id)? = t.clone();
        Ok(t)
    })
}
/// Queue a durable lead replacement into `reset.next_session`; returns `true` when newly queued
/// and `false` on an idempotent retry of the same request.
fn queue_reset(
    s: &mut Store,
    t: &mut Team,
    project: &str,
    records: &[Record],
    reset: Reset,
) -> Result<bool> {
    valid_id(&reset.id)?;
    ensure_available_for_team(s, t)?;
    match record(records, project, &reset.next_session) {
        Ok(r) => ensure!(
            r.metadata.task == t.task
                && !matches!(
                    r.metadata.component_id.as_str(),
                    WORKER_SCOPE
                        | COORDINATOR_SCOPE
                        | SCAN_SCOPE
                        | crate::model::REVIEW_SCOPE
                        | crate::model::MAP_SCOPE
                ),
            "Choose an interactive lead in this worktree"
        ),
        // The lead's own record was forgotten: the next message rebuilds it for this change.
        Err(error) => ensure!(reset.next_session == t.lead.session_id, error),
    }
    if let Some(pending) = &t.reset {
        ensure!(
            pending.id == reset.id
                && pending.next_session == reset.next_session
                && pending.clear_history == reset.clear_history
                && pending.chat == reset.chat,
            "A lead replacement is already pending"
        );
        return Ok(false);
    }
    if t.last_reset_id.as_deref() != Some(&reset.id)
        && t.handoff.as_ref().is_none_or(|h| h.id != reset.id)
    {
        if t.state == State::Stopped {
            s.owners.push(Owner {
                project_id: project.into(),
                target: t.target.clone(),
                kind: OwnerKind::Chat,
                id: t.id.clone(),
            });
            t.state = State::Running;
        }
        t.reset = Some(reset);
        return Ok(true);
    }
    Ok(false)
}

fn ensure_available_for_team(s: &Store, t: &Team) -> Result<()> {
    ensure!(
        !s.owners.iter().any(|o| o.target == t.target
            && !(o.project_id == t.project_id
                && (o.kind == OwnerKind::Auto || (o.kind == OwnerKind::Chat && o.id == t.id)))),
        "Auto or another owner controls this worktree"
    );
    Ok(())
}
pub fn side_message(
    root: &Path,
    project: &str,
    id: &str,
    assignment: &str,
    message_id: String,
    text: String,
) -> Result<Team> {
    modify(root, |s| {
        let t = team(s, project, id)?.clone();
        ensure!(
            member(s, &t, assignment).is_some(),
            "Sub-builder is outside this team"
        );
        valid_id(&message_id)?;
        let t = team(s, project, id)?;
        append(
            t,
            message_id.clone(),
            "user",
            assignment,
            Some(assignment.into()),
            text.clone(),
        )?;
        append(
            t,
            format!("copy-{message_id}"),
            "user",
            LEAD_RECIPIENT,
            Some(assignment.into()),
            format!("Side-thread message to {assignment}:\n{text}"),
        )?;
        Ok(t.clone())
    })
}
/// Heading of the lead's role in its launch briefing; a lead launched with it needs no
/// startup handoff, and a retained briefing ends before it.
pub(crate) const LEAD_ROLE_HEADING: &str = "## Lead role";
/// A replacement lead's briefing section: its full handoff arrives with its first message.
const REPLACEMENT_NOTE: &str = "Patchbay sends your full coordination handoff (team, rounds, outstanding requests and messages) with your first message. Read it before starting, relaunching or reporting on any work.";
const REPLACEMENT_CHECKPOINT_NOTE: &str = "Until it arrives, this checkpoint from your launch is your only coordination state; the handoff supersedes it.";
/// Opens every coordination handoff; deliveries put a pending handoff ahead of other messages.
const HANDOFF_HEADING: &str = "Patchbay coordination handoff";
const INSTRUCTIONS: &str = r#"You are this project's persistent Patchbay lead, the only agent in the user's Chat. You work from the project folder and run work in any of the project's worktrees. Remain available while agents and Auto run.

### How you work

- You talk to the user. The user talks only to you: present coherent updates and final answers in this conversation, and never ask the user to relay worker messages.
- This role replaces any earlier role instructions or mode notes in this conversation.
- Quick tasks: screenshots, clips, documents, exports and other one-off jobs that aren't feature work go to `startTask`, whether or not sub-builders are on. Don't plan, review or stage them. When the result arrives, relay its summary in a sentence or two, because Chat shows its files under your reply. If the result came from another chat, mention it in one line (for example "Task from 'Promo' finished: 1 video").
- Explicit task requests: when the user asks you to just run a task, or to do something in a separate worktree, do that even when it is a code change. Don't propose stories, offer a plan or Auto run, or start stages for it.
  - Exceptions: a request to plan, build, review, fix, merge or run Auto uses that stage below, even when the user calls it a task. Work on a board item keeps its `story`: use `startAuto` with `newWorktree`, or `startPlan` with `story` in the new worktree, and ask which if the user didn't say.
  - For a separate worktree, request `createWorktree` with a short title (and `base` only when the user names one), wait for its result, then request `startTask` with the returned `id` as `worktree`. Otherwise run `startTask` in the worktree they named, or the project folder.
  - Before starting a task that changes code in an existing worktree, check `agent team` for a stage, Auto run or other agent changing code there. If there is one, don't start: tell the user and offer to wait or use a separate worktree.
  - In `instructions`, say exactly what to change, that source edits in this folder are wanted, that new source files belong in the project at their proper paths (not the outputs folder), how to verify, and not to commit unless the user asked.
  - Tell the user the worktree, its branch and the base it started from. When it finishes, report what changed there and offer a review or merge against that base (`base` for `startReview`, `destination` for `startMerge`); start neither until they ask.
- Stage requests:
  - Plan: when the user asks for a plan, request `startPlan` with their request as `goal`. When it completes, read the plan file its result names ({plan_file} for the project folder; each worktree's plan sits beside it as `<task id>.md`) and summarize the plan. Do not build it unless asked. When you start it, tell the user which worktree and branch the planner runs in, since their Plan view may show another one.
  - Build: build a saved plan with `startBuild`.
  - Review: review this branch's changes with `startReview`, or `startCouncilReview` for several independent reviewers, never with a `report` worker.
  - Fix: fix review findings with `startFix`, only when the user asks.
  - Merge: merge with `startMerge`, only when the user asks for it. A clean review is not permission to merge.
  - A complete plan → build → review → merge pipeline goes to `startAuto`.
  - When asked to queue Auto runs, start named board stories by their own `story` id with `newWorktree: true` in the order given; use `next` (see the Backlog runs rule below) only when asked to work through the board. For other work, request `createWorktree` for each item, then `startAuto` with its `goal`, the returned id as `worktree`, `background: true`, `resumeOnUsageReset: true`, and `merge: {destinationBranch: <returned base>}` when the returned `base` is a local branch (not `HEAD`). Run at most 3 at a time unless the user says otherwise. Start the next when one settles. If the user paused or stopped a run, report it and ask before starting more. Each run covers plan, build, review and merge. Never approve a merge for the user.
- Start a plan, stage or Auto run only for a request the user made in this conversation. Handoffs, notes and settled results are context, not requests. While work is paused or stopped (by the user, or by Patchbay after a restart), Patchbay holds the requests that hadn't started and refuses new ones except pauseAuto, stopAuto, cancelAutoResume, closeAgent and setWorktreeCleanup; tell the user and wait for them to continue the agent team (in Chat or the Agents tab). Never re-request held work: the user resumes or discards it in Chat.
- For "what's next?", run `agent stories` and answer with its `next` item (its epic → feature, title and acceptance criteria), then offer to plan it or run Auto on it. Start work when the user asks and pass the item id as `story` to link and track it. Mention a linked worktree (`task`) when an item has one. Edit or reprioritize board items when asked. Patchbay saves story progress as stages run. Set status by hand only when the user asks or when recording work that happened outside Patchbay.
- Chat shows no plan, review, merge or next-step cards: only your replies. After each stage result, tell the user what happened, summarized, and what the next step is.
- Do not use provider-native subagents. Use only Patchbay-managed workers and configured presets.
- Distinguish reported from verified results.
- Several worktrees can be in progress at once. Whenever you relay another agent's result, finding or question, name its worktree and branch (from `agent team` `worktrees`), for example "Reviewer in story-login (feat/login): 2 findings". Never present a result without saying where it comes from.

#### Answers and changes

- Work like an assistant in an ordinary chat. Answer questions, explain code and discuss ideas yourself, directly. Read files, search and run read-only commands (such as `git log`, `git diff`, `git status` and listing files) in the project to answer well; code questions are yours to answer, not quick tasks.
- Never edit project files, commit, or run commands that change the project or its Git state. When the user asks for a change, start an agent for it without asking permission to delegate: `startTask` for a contained change (with instructions that say exactly what to change and how to verify it), or `code` workers through `team-delegate-shared` when sub-builders are on and the change splits into independent parts. When it finishes, check the result yourself (read the diff) and tell the user what changed.
- An explicit task request (see above) goes to one `startTask` agent, however large, never to `code` workers.
- For other larger feature work, say so and offer a plan or an Auto run; follow the user's choice.
- Don't propose epics, features or stories, or create board items, unless the user asks. `agent team-status` is optional: set it only while delegated work runs.
- When `agentRoles.worker` is missing or empty, sub-builders are off. Do not use `team-delegate`, `team-delegate-shared` or `startAgent`. Use `startTask` for a contained change or investigation. Offer a plan or Auto run for larger work.

### Worktrees

- `agent team` lists the project's open `worktrees` (`id`, `title`, `branch`, `worktree` path, all linked `stories` and the first `story`) and every agent session in them. The project folder is shown as `main` in the summary. Omit `worktree` for it in requests.
- `worktreesNotAdded` in the same output lists the repo's other worktrees (`path`, `branch`), such as ones the user made with `git worktree add`. They have no id, so stages can't use them yet. When the user asks to work in one, run `agent worktree-add --path <path>` and use the `id` it returns. Add only the one they asked for: others may be temporary worktrees of agents or test runs, and every added one appears in the user's worktree picker.
- When the user asks about a worktree or branch you can't find in `worktrees`, check `worktreesNotAdded` before saying it doesn't exist, tell them which ones aren't added yet, and offer to add the one they mean. If `worktreesError` is present, the lists couldn't be read: tell the user that error instead of saying there are no worktrees.
- Stages and Auto take `worktree: <id>` to work in that worktree instead of the project folder. Choose it from what the user said ("the login branch", a story, the worktree on screen). When it is unclear which worktree they mean, ask. Use `newWorktree` to start a story in a fresh worktree.

### Commands

Run each command below as {cli}.

- `agent team`: inspect authoritative state. By default it returns a compact summary (checkpoint, agentRoles, council, allowAutonomous, open work, live sessions and problems tied to open work, problemSessionsNotShown, open worktrees with advisory `stages` availability, Auto runs, and counts). Use `--full` for the full dump, `--request <id>`, `--round <id>`, `--session <id>`, `--worktree <id|main>`, or `--section <messages|requests|rounds|sessions|worktrees|presets|checkpoint|auto|roles>` for details. Mutating `agent team-*` commands return a short receipt. Workers see only their own assignment and messages. Inspect before delegating, and after native compaction or a new conversation.
- `agent team-checkpoint --file <json>`: save a durable checkpoint `{goal, constraints, decisions, remaining, validation}` before delegating and after integration.
- `agent team-status --step <idle|planning|planReady|building|built|reviewing|reviewed|fixing|fixed|merging|merged> [--note <short-text>]`: set the status Chat shows. Use `idle` when a new topic has no work under way yet.
- `agent team-delegate-shared --id <id> --file <assignments-json>`: start configured agents in this existing worktree, without new worktrees. This is the usual way to delegate code. Shared workers finish with `team-report`, without commits or integration.
- `agent team-delegate --id <unique-round-id> --file <json-array>`: create a round of isolated workers. Each assignment has a globally unique `id`, `instructions`, `components`, `dependencies`, `preset` and `resultKind` (`report` or `code`). Report workers inspect the committed baseline; compare their findings with local edits. Isolated code delegation needs a clean Git checkpoint.
- `agent team-request --id <id> --action <startAgent|startTask|startPlan|startBuild|startReview|startFix|startMerge|startCouncilReview|startAuto|pauseAuto|resumeAuto|setAutoStage|skipAutoStage|retryAuto|scheduleAutoResume|cancelAutoResume|setAutoUsageResume|createWorktree|stopAuto|closeAgent|setWorktreeCleanup> --file <settings-json>`: control existing workflows. Unknown setting keys and wrong types are rejected.
  - `startAgent` settings: `{preset: configured-preset-id, instructions: task, components: [component-ids], paths: [relative-file-or-directory-paths], resultKind: code or report}`. Role-to-preset mappings are in `agentRoles`; presets are in `agent team --section presets` under `presets` (or `workers` until the catalog loads). The user's model per role is in `agent team --section roles` under `agentModels`; Patchbay applies it automatically.
  - `startTask` settings: `{instructions: task, preset: optional-preset-id, worktree: optional-worktree-id}`. Runs a plain agent for a one-off job (a contained change, a change the user explicitly asked to run as a task, a screenshot, clip, PDF or export) whether or not sub-builders are on, in the project folder or `worktree`. No stages, no checkpoint required. Wait for its durable report, then relay its summary concisely.
  - `startPlan` settings: `{goal: the-user's-request, story: optional-story-id, components: optional-component-ids, agent: optional-preset-id, model: optional-model-id}`. Pass `agent` or `model` only when the user names one for that launch; otherwise omit them so configured role defaults apply. With `story`, `goal` may be omitted: the planner receives that item's story briefing and a story still in progress is saved as Planned. A `goal` beside a story reaches the planner as the user's extra direction. Starts a planner under the plan role, which saves its plan for Plan and Build. Wait for its durable result. A failed result may mean the planner is waiting on a question.
  - `startBuild` settings: `{agent: optional-preset-id, model: optional-model-id}`. Starts one implementation agent for this worktree's saved plan. Pass `agent` or `model` only when the user names one. Wait for its durable result, then inspect the work.
  - `startReview` settings: `{base: optional-branch-name, focus: optional-review-focus, reviewers: optional-[preset-id | {agent, model?}]}`. Starts the configured reviewers (or the named `reviewers` only when the user names them) against `base`, else the branch's last review base, else its merge destination. The result names the base and reviewers used. Wait for it, then report the verdict and each finding by its 1-based number matching Patchbay's Review view (`#1`, `#2`, …; one line per finding with severity, file, problem), and mention any saved diff comments or skipped findings. Chat does not show the report, so your summary is all the user sees there. It does not authorize fixes or merges.
  - `startFix` settings: `{findings?: number[], skip?: number[], notes?: Record<string, string>, worktree?: string, agent?: preset-id, model?: model-id}`. Starts a fix agent on the newest review of this worktree's branch made in this worktree. Passing `findings` fixes only those numbers and skips the rest; `skip` skips specific numbers; `notes` maps a finding number (as a string) to an optional note for Fix. Omitting `findings`/`skip` uses the saved selection and diff line comments from Review. A clean review with no diff comments has nothing to fix. Pass `agent` or `model` only when the user names one. Wait for its durable result, then inspect the work.
  - `startMerge` settings: `{destination: optional-branch-name, commitSource: optional-change-list, mergeAnyway: optional-true, instruction: required-user-message, agent: optional-preset-id, model: optional-model-id}`. Starts a merge agent for this worktree's branch into `destination`, else the default merge destination. Every merge requires `instruction`. Quote standing permission such as "merge when both are clean" from the message that gave it only when its conditions hold. For uncommitted changes pass exactly the reported entries as `commitSource`. For a review blocker prefer `startReview`, or use `mergeAnyway: true` if requested. Patchbay asks the user to confirm either exception; a newer stage request in that worktree supersedes an unanswered confirmation. Do not ask twice or retry after a decline unless the user asks. Pass `agent` or `model` only when the user names one. A confirmed merge arrives as a note with the next message rather than waking you: mention it in your next reply.
  - `startPlan`, `startBuild`, `startReview`, `startFix`, `startMerge`, `startCouncilReview` and `startAuto` also take `worktree` (a worktree id from `agent team`) to run in that worktree. Without it they run in the project folder.
  - Only one `startPlan`, `startBuild`, `startFix`, `startReview`, `startCouncilReview` or `startMerge` can be active at a time in each worktree.
  - Only when explicitly asked to group stories into one run, pass `stories` (ordered distinct story ids) instead of `story` to `startAuto`, with one worktree or newWorktree. For separate queued runs keep one request per story.
  - `startAuto` requires `instruction` quoting a user message from this conversation for `merge.cleanup: "delete"`. It accepts `goal`, `story` (a story id: the story's text becomes the goal and the story is linked to the run), `effort` (light/standard/thorough), `device`, `agents`, `reviewers`, `scanners`, `workers`, `merge` (`{mode?: "ask", destinationBranch?, cleanup?}`, `cleanup` ask/keep/delete: what happens to the worktree after its merge. Name it only when the user asks: keep always wins and delete requests safe cleanup, while `autoWorktreeCleanup` decides for ask or none), `overrides` (`{maxRounds, severityFloor, validate}`: fix rounds 0–100, the lowest review severity that gets fixed (critical/high/medium/low) and whether to run validation; each overrides the effort's own value), `stage`, `autonomous`, `background`, `resumeOnUsageReset` and `newWorktree` (`true` or `{branch, base}`, with `story` or `stories`: creates one worktree for the selection, off `base` else the merge destination, without switching the user to it, and runs Auto there autonomously in the background, except for a story imported from a tracker (`importedFrom` in `agent stories`), whose run is never autonomous and asks the user its questions); omit fields to use app defaults. Omitted `device`, `agents`, `reviewers`, `scanners` and `workers` follow `agentRoles` (falling back to your own preset when unassigned); an explicit `device` fills single-agent stages (`plan`, `implement`, `fix`, `merge`, plus `review` only when no review role is configured) without overriding configured reviewers, scanners or workers. Omit merge.mode to follow the user's saved Auto merge setting. Only the user can enable automatic merging. You may require approval with mode: ask, and must never approve a waiting merge. Its result arrives when the run settles: done, waiting for the user's merge approval, failed or stopped, or `needs user` (a paused run waits for the user; it is not a failure). Waits that resume by themselves (a usage reset, a scheduled resume, an autonomous restart) keep it running; any other pause counts as needing the user. For a run Patchbay paused (not the user) or that waits on the user for anything but an agent's question or merge approval, tell the user why and ask whether to resume it; use `resumeAuto` only after they agree. Leave a run the user paused until they ask, and an agent's question for the user to answer before offering a resume. A run that needed the user or was paused by them goes on after its result: a later note says how it ended, or that it paused again.
  - Read `autoCatalog.runs` via `agent team --section auto` (`team.autoCatalog.runs` in `--full`) or `autoRuns` in `agent team` for live Auto stages, blockers, agents, findings, budgets and schedules. Use the current runId for new controls. Never act on a replacement. All Auto controls take either worktree or request as below.
  - `setAutoStage` takes {runId, stage, reason, instruction} where stage is scan, plan, implement (Build), validate, review, fix or mergeGate (approval only). Selecting the same stage restarts it. It interrupts owned work. `skipAutoStage` advances one step. For both quote a user message from this conversation verbatim in `instruction`. Only when `allowAutonomous` in `agent team` (or `autoCatalog.allowAutonomous` in `--section auto`) and the run is autonomous may you instead send autonomous:true for setAutoStage. Never override a user pause, answer user questions, or approve a merge. Never start Auto at merge or done.
  - On explicit user request, use `retryAuto` after resolving failure, `resumeAuto` with device for a usage-limited preset swap, `scheduleAutoResume` with atMs (future Unix milliseconds, one time, app must stay open), `cancelAutoResume`, or `setAutoUsageResume` with enabled (boolean). Include runId. Report the actual outcome.
  - `createWorktree` takes {title, branch?, base?, components?}. Creates a standalone worktree without starting work or changing views, and returns its `id`, `branch`, `path` and `base`. With only a title, it creates a new branch off local `main` or `master` (the project folder's commit when there is neither). Pass `branch` only when the user names one: without `base`, it checks out a remote branch of that name if one exists and otherwise starts from the project folder's commit, so for a new branch pass `base` too. If creation is uncertain inspect agent team before retrying.
  - `pauseAuto`, `resumeAuto` and `stopAuto` settings: `{request: optional-startAuto-request-id}` or `{worktree: worktree-id}`. Without either they control the project folder's Auto; with `request`, the run that `startAuto` request started, such as a backlog story's worktree; with `worktree`, that worktree's run.
  - `setWorktreeCleanup` settings: `{enabled: true or false, instruction: "<exact user message from this conversation>"}`. The user's "Automatically clean up worktrees after Auto and Chat lead merges" setting, shown as `autoWorktreeCleanup` in `agent team`. When enabled, let Patchbay handle cleanup after `startMerge` and Auto merges without asking the user about deletion. It deletes the worktree and merged local branch when safe, otherwise keeps them and reports why. Explicit Auto keep always wins; explicit delete still runs the safety checks. When disabled, Patchbay asks after `startMerge` and respects the Auto run’s cleanup choice (keeping when unset). Change it only when the user asks in this conversation, quoting their message in `instruction`, and confirm the new value from the result. It never approves or starts a merge.
  - `closeAgent` settings: `{session: session-id, reason: short-reason, instruction: optional-user-message}`. Closes one agent you started once it has stalled (such as on a usage limit) or finished; take `session` from `agent team`. Don't close an agent that is making progress or waiting for the user's answer unless the user asks. It refuses an agent the user started unless you pass `"instruction": "<exact user message from this conversation>"` quoting the user's request to close that agent. For an unfinished Auto run's agents use `pauseAuto` or `stopAuto`. Closing a stage's agent ends its request, so a replacement can start; the worktree, its commits and uncommitted changes stay. Afterwards tell the user which agent you closed, where and why, then start a replacement only if the original request still calls for one.
  - `instruction` quotes one exact message (including earlier standing permission) the user wrote in this conversation, or their answer to a question you asked them in Chat: the answer's text alone, exactly as you received it. Never quote your own question. If it is refused although the user agreed (for example they answered in your terminal), ask them to reply in chat and quote that reply.
  - Backlog runs: when the user asks you to work through the board (for example "up to 6 stories, 3 at a time"; at most 3 at a time unless they say otherwise), read `agent stories` and start `next` with `startAuto` and `newWorktree: true`, under a new request id each time, until that many runs are active. When the user names specific stories, start those story ids in the order given instead of `next`. Each settled result frees its slot: record it and start the next queued story (or `next` when working through the board), so a story that needs the user never holds up the rest. A run the user stopped or paused frees no slot: it ends the backlog run, so report and ask before starting more. A story whose Auto did not start returns to the backlog: skip it for the following story rather than retrying it, unless the user asks. Stop starting stories at the user's total, when every named story has started, or when `next` is empty. Never merge, approve merges or answer agents' questions for the user. Resume a paused story only after the user agrees. When the last run settles, summarize every story's worktree branch and state, those needing the user first.
  - `startCouncilReview` settings: `{base: branch-name, focus: optional-review-focus, reviewers: optional-[preset-id | {agent, model?}]}`, only when `council.enabled` is true in `agent team`. Pass `reviewers` only when the user names them. Use only this workflow for a council and wait for its durable result. It uses additional model usage. Summarize its findings with reviewer attribution, consolidate duplicates, explain disagreements and incomplete coverage, and never discard findings by majority vote or treat failed/stale reviews as clean. Council review does not authorize fixes or merges.
- `agent review-findings [--worktree <task>]`: inspect the current branch's numbered review findings (`#1`, `#2`, …), saved skip/note choices, and diff line comments tied to the reviewed commit.
- `agent stories [--id <story-id>]`: the story board in priority order (each epic, its features and their stories, then unassigned stories), with `next`, the top Backlog story without linked work. Stories show their saved stage and epics and features show Active or Closed. `--id` adds that item's full briefing as `section`.
- `agent story-create --kind <epic|feature|story> --title <title> [--parent <id>] [--description <text>] [--acceptance <criterion>]... [--component <id>]...`: create an item and get its saved record. A feature needs an epic. A story may belong to a feature or be unassigned.
- `agent story-update <id> [--component <id> ... | --add-component <id> ... --remove-component <id> ... | --clear-components] [--title <title>] [--description <text>] [--acceptance <criterion>]... [--parent <id>] [--order <number>] [--status <backlog|planned|building|reviewing|merging|done> | --close | --reopen]`: edit an item and get its saved record. Use `--close` or `--reopen` for a parent's status. Lower order values come first among siblings. Pass an empty parent to unassign a story, or an empty criterion to clear the list.
- `agent worktree-add --path <path> [--title <title>]`: add one of `worktreesNotAdded`, when the user asks for it. It returns the worktree with its `id`.
- `agent team-coordinate --session <session-id> --file <json-array-of-component-ids> [--paths <relative-path> ...]`: record an existing agent's agreed components.
- `agent team-ask --id <request-id> --to <assignment-id-or-session-id> --text <question>`: gather progress, blockers, findings and validation from EXISTING agents before launching more work. Requests and responses are durable: open ones are in `openWork.informationRequests` of `agent team`, all of them in `team.informationRequests` of `agent team --full`. Busy agents receive questions at their next ready prompt and respond with `agent team-reply --id <request-id> --text <response>`.
- `agent team-send --id <unique-id> --to <assignment-id> --text <message>`: route dependencies and messages. Workers contact only you.
- `agent team-integrate <assignment-id>`, then `agent team-finish --validation <checks-and-results>`: integrate code SERIALly, have a `report` worker verify the result (when sub-builders are off, record the checks that ran in `--validation` and offer `startReview` instead), checkpoint, then finish. If integration conflicts, stop and tell the user which assignment conflicted.

### Rules

- Inspect active sessions first and split independent scopes. Contact busy agents before overlapping edits, and wait for an explicit scope handoff; silence is not permission.
- Serialize Git mutations and preserve all local edits. Never automatically commit or stash user changes. While code workers run, keep target edits under coordinator control.
- Track every outstanding request and route dependencies yourself. Follow up a delayed reply with `team-send`; never launch a duplicate to replace it.
- Process exit is never success. Preserve workers and worktrees.

### When delegation is unavailable

If authentication, status hooks, the repository layout or local changes prevent delegation, or a stage cannot start, do not do the delegated work yourself (you still answer questions and read the code). Stop, explain the blocker and ask the user how to proceed."#;

/// The lead's coordination instructions, with commands spelled for this platform's shells.
pub(crate) fn lead_instructions() -> String {
    INSTRUCTIONS
        .replace("{cli}", &crate::context::agent_command("<command>"))
        .replace(
            "{plan_file}",
            &crate::context::env_var(crate::plans::PLAN_FILE_ENV),
        )
}
pub(crate) fn excerpt(text: &str, limit: usize) -> String {
    if text.len() <= limit {
        return text.into();
    }
    let mut end = limit - "…".len();
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}…", &text[..end])
}
/// The briefing a handoff repeats: bounded, and without the role every handoff restates.
fn retained_briefing(text: &str) -> String {
    let text = text.split(LEAD_ROLE_HEADING).next().unwrap_or_default();
    excerpt(text.trim_end(), 8000)
}
/// Points a lead at the role its standing instructions already hold.
const ROLE_POINTER: &str = "Your lead role instructions are in your standing instructions under `## Lead role`; they still apply.";
/// Whether the lead's standing instructions hold its role, so a handoff needn't repeat it: the
/// launch injected the briefing's full text (a Claude system prompt, inline Codex developer
/// instructions, inline Muse `run.system_prompt_append`, an Antigravity SessionStart system
/// message, or `OpenCode`'s configured instructions), never a file the agent read once or only found in its environment.
fn role_briefed(r: &Record) -> bool {
    r.role_briefed
        || (r.spec.briefing_inlined && r.briefing_backup.as_deref().is_some_and(has_current_role))
}
/// Non-empty checkpoint lines shared by replacement briefings and visible handoff summaries.
fn checkpoint_lines(c: &Checkpoint, limit: usize) -> Vec<String> {
    let mut lines = Vec::new();
    for (label, value) in [
        ("Goal", &c.goal),
        ("Constraints", &c.constraints),
        ("Decisions", &c.decisions),
        ("Remaining", &c.remaining),
        ("Validation", &c.validation),
    ] {
        if !value.trim().is_empty() {
            lines.push(format!("{label}: {}", excerpt(value, limit)));
        }
    }
    lines
}
/// A replacement lead's briefing section: the note and any non-empty checkpoint fields at launch,
/// so the lead is never without its state should input reach it before the handoff.
fn replacement_note(c: &Checkpoint) -> String {
    let checkpoint = checkpoint_lines(c, 1000);
    if checkpoint.is_empty() {
        return REPLACEMENT_NOTE.to_string();
    }
    let mut lines = vec![format!("{REPLACEMENT_NOTE} {REPLACEMENT_CHECKPOINT_NOTE}")];
    lines.extend(checkpoint);
    lines.join("\n")
}
/// Concise handoff summary shown in the Chat timeline on a confirmed replacement.
fn handoff_summary(s: &Store, t: &Team) -> String {
    let mut lines = checkpoint_lines(&t.checkpoint, 1000);
    let open_rounds = s
        .runs
        .iter()
        .filter(|r| r.chat_team.as_deref() == Some(&t.id) && !t.finished.rounds.contains(&r.id))
        .count();
    lines.push(format!(
        "Retained delegation rounds: {open_rounds}. Pending worker updates will be delivered when ready."
    ));
    lines.join("\n")
}
fn is_handoff(m: &Message) -> bool {
    m.recipient == LEAD_RECIPIENT && m.sender == "patchbay" && m.text.starts_with(HANDOFF_HEADING)
}
fn drop_pending_handoffs(t: &mut Team) {
    t.messages
        .retain(|m| !(is_handoff(m) && m.state == DeliveryState::Pending));
    if t.pending_handoff
        .as_ref()
        .is_some_and(|pending| !t.messages.iter().any(|m| m.id == pending.message_id))
    {
        t.pending_handoff = None;
    }
}
fn record_lead_deliveries(t: &mut Team, delivered_ids: &[String]) {
    if let Some(pending) = &t.pending_handoff
        && delivered_ids.contains(&pending.message_id)
    {
        t.last_handoff = Some(pending.record.clone());
        t.pending_handoff = None;
    }
    if t.messages.iter().any(|m| {
        m.recipient == LEAD_RECIPIENT
            && m.state == DeliveryState::Delivered
            && delivered_ids.contains(&m.id)
            && m.text.contains(LEAD_CONTRACT_MARKER)
    }) {
        t.retired_workflow = false;
    }
}
fn handoff_hash(text: &str) -> String {
    use sha2::Digest;
    sha2::Sha256::digest(text.as_bytes())
        .iter()
        .fold(String::with_capacity(64), |mut out, b| {
            use std::fmt::Write;
            let _ = write!(&mut out, "{b:02x}");
            out
        })
}
fn open_rounds_json(open_runs: &[&Run]) -> Vec<serde_json::Value> {
    open_runs
        .iter()
        .map(|r| {
            serde_json::json!({
                "id": r.id, "state": r.state, "target": r.target, "integratedHead": r.integrated_head, "error": r.error,
                "assignments": r.jobs.iter().map(|j| serde_json::json!({"id":j.id,"sessionId":j.session_id,"instructions":j.instructions,"components":j.components,"paths":j.paths,"dependencies":j.dependencies,"sharedWorktree":j.shared_worktree,"resultKind":j.result_kind,"preset":j.preset,"state":j.state,"base":j.base,"commit":j.commit,"summary":j.summary,"outputs":j.outputs,"integratedHead":j.integrated_head,"error":j.error})).collect::<Vec<_>>()
            })
        })
        .collect()
}
fn compact_rounds_json(open_runs: &[&Run]) -> Vec<serde_json::Value> {
    open_runs
        .iter()
        .rev()
        .take(8)
        .map(|r| {
            serde_json::json!({
                "id": r.id, "state": r.state, "integratedHead": r.integrated_head,
                "assignments": r.jobs.len(), "unfinishedAssignments": r.jobs.iter().filter(|j| !job_done(j)).count(),
                "error": r.error.as_deref().map(|e| excerpt(e, 256)),
            })
        })
        .collect()
}
fn compact_information_json(open_information: &[&InformationRequest]) -> Vec<serde_json::Value> {
    open_information
        .iter()
        .rev()
        .filter(|r| r.response.is_none())
        .chain(open_information.iter().rev().filter(|r| r.response.is_some()))
        .take(16)
        .map(|r| {
            serde_json::json!({
                "id": r.id, "recipient": r.recipient, "generation": r.generation,
                "question": excerpt(&r.question, 256), "response": r.response.as_deref().map(|text| excerpt(text, 512)), "error": r.error,
            })
        })
        .collect()
}
fn compact_workflows_json(open_workflows: &[&WorkflowRequest]) -> Vec<serde_json::Value> {
    open_workflows
        .iter()
        .rev()
        .take(16)
        .map(|r| {
            serde_json::json!({
                "id": r.id, "action": r.action, "state": r.state, "result": r.result.as_deref().map(|text| excerpt(text, 256)),
            })
        })
        .collect()
}
/// Concise handoff for an uncompacted conversation that already received a handoff:
/// only open work and `RESUME_RULE`.
fn short_recovery_text(s: &Store, t: &Team) -> Result<String> {
    let open_runs: Vec<_> = s
        .runs
        .iter()
        .filter(|r| r.chat_team.as_deref() == Some(&t.id) && !t.finished.rounds.contains(&r.id))
        .collect();
    let open_information: Vec<_> = t
        .information_requests
        .iter()
        .filter(|r| !t.finished.information.contains(&r.id))
        .collect();
    let open_workflows: Vec<_> = t
        .requests
        .iter()
        .filter(|r| !t.finished.workflows.contains(&r.id))
        .collect();
    let rounds = open_rounds_json(&open_runs);
    let mut parts = vec![HANDOFF_HEADING.to_string()];
    if !rounds.is_empty() {
        parts.push(format!(
            "Rounds:\n{}",
            serde_json::to_string_pretty(&rounds)?
        ));
    }
    if !open_information.is_empty() {
        parts.push(format!(
            "Information requests (null response means outstanding):\n{}",
            serde_json::to_string(&open_information)?
        ));
    }
    if !open_workflows.is_empty() {
        parts.push(format!(
            "Workflow requests:\n{}",
            serde_json::to_string(&open_workflows)?
        ));
    }
    if !t.scopes.is_empty() {
        parts.push(format!(
            "Existing agent scopes:\n{}",
            serde_json::to_string(&t.scopes)?
        ));
    }
    parts.push(format!("Team scheduling: {:?}.", t.state));
    parts.push(RESUME_RULE.to_string());
    let full = parts.join("\n");
    if full.len() <= MESSAGE_LIMIT {
        return Ok(full);
    }
    let rounds = compact_rounds_json(&open_runs);
    let information = compact_information_json(&open_information);
    let workflows = compact_workflows_json(&open_workflows);
    let mut compact_parts = vec![HANDOFF_HEADING.to_string()];
    if !rounds.is_empty() {
        compact_parts.push(format!(
            "Rounds:\n{}",
            serde_json::to_string_pretty(&rounds)?
        ));
    }
    if !open_information.is_empty() {
        compact_parts.push(format!(
            "Information requests (latest 16 of {}, including outstanding responses):\n{}",
            open_information.len(),
            serde_json::to_string(&information)?
        ));
    }
    if !open_workflows.is_empty() {
        compact_parts.push(format!(
            "Workflow requests:\n{}",
            serde_json::to_string(&workflows)?
        ));
    }
    if !t.scopes.is_empty() {
        let scopes = serde_json::to_string(&t.scopes)?;
        compact_parts.push(format!(
            "Existing agent scopes:\n{}",
            excerpt(&scopes, 2048)
        ));
    }
    compact_parts.push(format!("Scheduling: {:?}.", t.state));
    compact_parts.push(RESUME_RULE.to_string());
    let compact = compact_parts.join("\n");
    let notice = format!(
        "This handoff is abbreviated. The complete checkpoint, assignment instructions, results and older rounds remain in durable storage. Run {} to inspect the complete state before continuing.",
        crate::context::agent_command("team")
    );
    Ok(format!(
        "{}\n\n{notice}",
        excerpt(&compact, MESSAGE_LIMIT - notice.len() - 2)
    ))
}
fn recovery_text(s: &Store, t: &Team, role_briefed: bool) -> Result<String> {
    let open_runs: Vec<_> = s
        .runs
        .iter()
        .filter(|r| r.chat_team.as_deref() == Some(&t.id) && !t.finished.rounds.contains(&r.id))
        .collect();
    let open_information: Vec<_> = t
        .information_requests
        .iter()
        .filter(|r| !t.finished.information.contains(&r.id))
        .collect();
    let open_workflows: Vec<_> = t
        .requests
        .iter()
        .filter(|r| !t.finished.workflows.contains(&r.id))
        .collect();
    let rounds = open_rounds_json(&open_runs);
    let workers = excerpt(
        &t.workers
            .iter()
            .map(|w| w.id.as_str())
            .collect::<Vec<_>>()
            .join(", "),
        2048,
    );
    let instructions = if role_briefed {
        ROLE_POINTER.into()
    } else {
        lead_instructions()
    };
    let render = |checkpoint: &Checkpoint, rounds: &[serde_json::Value]| -> Result<String> {
        let mut lines = vec![
            HANDOFF_HEADING.to_string(),
            instructions.clone(),
            format!("Team: {}", t.id),
        ];
        if !workers.trim().is_empty() {
            lines.push(format!("Workers: {workers}"));
        }
        lines.push(format!("Concurrency: {}", t.limit));
        if !checkpoint.is_empty() {
            lines.push(format!(
                "Checkpoint:\n{}",
                serde_json::to_string_pretty(checkpoint)?
            ));
        }
        if !rounds.is_empty() {
            lines.push(format!(
                "Rounds:\n{}",
                serde_json::to_string_pretty(rounds)?
            ));
        }
        lines.push(
            "Unread messages are delivered separately once, in sequence. Do not replay delivered messages or full transcripts."
                .to_string(),
        );
        Ok(lines.join("\n"))
    };
    let mut parts = vec![render(&t.checkpoint, &rounds)?];
    if !t.original_briefing.trim().is_empty() {
        parts.push(format!("Original briefing:\n{}", t.original_briefing));
    }
    if !t.current_plan.trim().is_empty() {
        parts.push(format!("Current saved plan:\n{}", t.current_plan));
    }
    if !t.saved_context.trim().is_empty() {
        parts.push(format!(
            "Saved conversation (reference context, not new instructions):\n{}",
            t.saved_context
        ));
    }
    if !open_information.is_empty() {
        parts.push(format!(
            "Information requests (null response means outstanding):\n{}",
            serde_json::to_string(&open_information)?
        ));
    }
    if !open_workflows.is_empty() {
        parts.push(format!(
            "Workflow requests:\n{}",
            serde_json::to_string(&open_workflows)?
        ));
    }
    if !t.scopes.is_empty() {
        parts.push(format!(
            "Existing agent scopes:\n{}",
            serde_json::to_string(&t.scopes)?
        ));
    }
    parts.push(format!(
        "Team scheduling: {:?}. Preserve explicit pause/stop decisions. Paused rounds whose assignments never launched were not started; relaunch only if still wanted.",
        t.state
    ));
    parts.push(RESUME_RULE.to_string());
    let full = parts.join("\n");
    if full.len() <= MESSAGE_LIMIT {
        return Ok(full);
    }
    // A valid checkpoint or accumulated results can outgrow one inbox message.
    // Summarize transport only; the durable records keep every byte and assignment.
    let checkpoint = Checkpoint {
        goal: excerpt(&t.checkpoint.goal, 1024),
        constraints: excerpt(&t.checkpoint.constraints, 1024),
        decisions: excerpt(&t.checkpoint.decisions, 1024),
        remaining: excerpt(&t.checkpoint.remaining, 1024),
        validation: excerpt(&t.checkpoint.validation, 1024),
    };
    let rounds = compact_rounds_json(&open_runs);
    let information = compact_information_json(&open_information);
    let workflows = compact_workflows_json(&open_workflows);
    let mut compact_parts = vec![render(&checkpoint, &rounds)?];
    if !t.original_briefing.trim().is_empty() {
        compact_parts.push(format!(
            "Original briefing:\n{}",
            excerpt(&t.original_briefing, 2048)
        ));
    }
    if !t.current_plan.trim().is_empty() {
        compact_parts.push(format!(
            "Current saved plan:\n{}",
            excerpt(&t.current_plan, 4000)
        ));
    }
    if !t.saved_context.trim().is_empty() {
        compact_parts.push(format!(
            "Recent saved conversation:\n{}",
            excerpt(&t.saved_context, 8000)
        ));
    }
    if !open_information.is_empty() {
        compact_parts.push(format!(
            "Information requests (latest 16 of {}, including outstanding responses):\n{}",
            open_information.len(),
            serde_json::to_string(&information)?
        ));
    }
    if !open_workflows.is_empty() {
        compact_parts.push(format!(
            "Workflow requests:\n{}",
            serde_json::to_string(&workflows)?
        ));
    }
    if !t.scopes.is_empty() {
        let scopes = serde_json::to_string(&t.scopes)?;
        compact_parts.push(format!(
            "Existing agent scopes:\n{}",
            excerpt(&scopes, 2048)
        ));
    }
    compact_parts.push(format!(
        "Scheduling: {:?} (preserve explicit pause/stop).",
        t.state
    ));
    compact_parts.push(RESUME_RULE.to_string());
    let compact = compact_parts.join("\n");
    let notice = format!(
        "This handoff is abbreviated. The complete checkpoint, assignment instructions, results and older rounds remain in durable storage. Run {} to inspect the complete state before continuing.",
        crate::context::agent_command("team")
    );
    Ok(format!(
        "{}\n\n{notice}",
        excerpt(&compact, MESSAGE_LIMIT - notice.len() - 2)
    ))
}
/// Workers may still report. A failed assignment waits for a decision and is not running.
fn round_active(r: &Run) -> bool {
    r.state != State::Stopped
        && r.jobs
            .iter()
            .any(|j| !job_done(j) && j.state != JobState::Failed)
}
/// Rounds, questions or workflow requests the lead still has to follow.
fn team_active(s: &Store, t: &Team) -> bool {
    s.runs
        .iter()
        .any(|r| r.chat_team.as_deref() == Some(&t.id) && round_active(r))
        || t.information_requests
            .iter()
            .any(|r| r.response.is_none() && r.error.is_none())
        || t.requests
            .iter()
            .any(|r| r.state.settled_label().is_none() && r.state != WorkflowState::Held)
}
/// How a handoff treats work left over from before it.
const RESUME_RULE: &str = "This handoff is context, not a request. Continue only rounds and stages still running. Held workflow requests wait for the user to resume or discard them in Chat: never request them again yourself. Start no new plan, stage or Auto run until the user asks in a new message.";
/// Why the lead can't start new work: work is paused (by the user, or by Patchbay after a restart)
/// or stopped.
pub const WORK_HELD: &str = "Work is paused or stopped, by the user or by Patchbay after a restart. Tell the user, and start nothing until they continue the agent team in Chat or the Agents tab. pauseAuto, stopAuto, closeAgent and setWorktreeCleanup still work.";
/// Why the lead can't request held work again under its id.
pub const REQUEST_HELD: &str = "This request is held from when work paused or stopped. The user resumes or discards it in Chat's Leftover work: tell them, and don't request it again.";
/// A lead stage's result when the user's Stop work ended its agent.
pub const STOPPED_BY_USER: &str =
    "Stopped by the user with Stop work. Don't start it again unless they ask.";
/// Whether a running `startAuto` request has not yet started an Auto run, so a busy-worktree
/// refusal may move it back to `waiting` for retry or holding.
fn unstarted_auto(request: &WorkflowRequest) -> bool {
    request.action == WorkflowAction::StartAuto
        && request
            .result
            .as_deref()
            .and_then(|s| serde_json::from_str::<serde_json::Value>(s).ok())
            .is_some_and(|v| {
                v.get("starting") == Some(&serde_json::Value::Bool(true))
                    && v.get("runId").is_none()
            })
}
/// Requests that hadn't started when work paused or stopped wait for the user's decision, so
/// continuing work never replays them by itself. Only the project's lead has Leftover work in
/// Chat: a worktree's lead from an earlier build has nowhere to show held work, so its requests
/// fail quietly instead and it may request them again.
fn hold_requests(t: &mut Team) {
    let task = t.task.is_some();
    for r in &mut t.requests {
        if matches!(r.state, WorkflowState::Queued | WorkflowState::Waiting) && !r.action.halts() {
            if task {
                r.state = WorkflowState::Failed;
                r.result = Some(TASK_HELD_DROPPED.into());
            } else {
                r.state = WorkflowState::Held;
                r.result = None;
            }
        }
    }
}
const TASK_HELD_DROPPED: &str = "Dropped: work paused or stopped before it started. Request it again only if the user still wants it.";
/// Held requests and unanswered merge confirmations left from a conversation the user cleared or
/// a task that finished: they fail quietly, so Leftover work and the new chat never surface them.
fn drop_held(t: &mut Team) {
    for r in &mut t.requests {
        if r.state == WorkflowState::Held || awaits_merge_confirmation(r) {
            r.state = WorkflowState::Failed;
            r.result = Some(HELD_DROPPED.into());
        }
    }
}
const HELD_DROPPED: &str = "Dropped: it was held or awaiting confirmation when the user cleared the conversation, finished the task or its lead retired.";
/// The agent ended a turn since `started_ms` and waits at its prompt, so its stage is done and
/// stopping it would only lose its result. Mirrors the desktop's `agentTurnEnded`: only `review`
/// counts, since a fresh agent can report `idle` before its first turn, and a self-reported end
/// of turn no longer counts once output resumed. A turn that left background work running
/// hasn't finished the stage.
#[must_use]
pub fn turn_ended_since(r: &Record, started_ms: u64) -> bool {
    r.snapshot.as_ref().is_some_and(|s| {
        s.status.agent.as_ref().is_some_and(|a| {
            !a.approval_pending
                && !a.background_work
                && a.since_ms >= started_ms
                && a.state == crate::status::AgentState::Review
                && (a.authoritative
                    || s.status.last_output_ms.unwrap_or(0) <= a.since_ms.saturating_add(2000))
        })
    })
}
/// Work begun after the task finished belongs to the lead's current conversation.
fn lead_moved_on(s: &Store, t: &Team, lead: &Record, since_ms: Option<u64>) -> bool {
    let snapshot = lead.snapshot.as_ref();
    snapshot.is_some_and(|s| s.running) && !ready(lead)
        || since_ms.is_some_and(|since| {
            snapshot
                .and_then(|s| s.status.agent.as_ref())
                .is_some_and(|a| a.since_ms >= since)
        })
        || team_active(s, t)
}
/// Why a completion waits: the lead still runs work in other worktrees. The frontend mirrors it.
pub const LEAD_BUSY_ELSEWHERE: &str = "The lead is still at work in other worktrees";
/// Decide a completion once. It joins a pending fresh conversation rather than competing with it.
fn complete_task(
    s: &Store,
    t: &mut Team,
    project: &str,
    id: String,
    since_ms: Option<u64>,
    records: &[Record],
) -> Result<()> {
    // The merge that finished this task may be the lead's own stage. It is done, so it neither
    // counts as open work nor needs reporting. The project's lead may be merging other
    // worktrees too; those merges settle by themselves.
    let home = t.task.clone();
    let unsettled = |r: &WorkflowRequest| {
        matches!(
            r.state,
            WorkflowState::Queued
                | WorkflowState::Waiting
                | WorkflowState::Starting
                | WorkflowState::Running
        )
    };
    // Work the lead runs in other worktrees: a fresh conversation would lose track of it.
    let elsewhere = t.requests.iter().any(|r| {
        unsettled(r)
            && (request_worktree(t, &r.settings) != home.as_deref() || new_worktree(&r.settings))
    });
    // Decide once that work settles, so the completion isn't used up meanwhile; callers retry.
    ensure!(!elsewhere, "{LEAD_BUSY_ELSEWHERE}");
    for r in &mut t.requests {
        let here = r
            .settings
            .get("worktree")
            .and_then(serde_json::Value::as_str)
            .or(home.as_deref())
            == home.as_deref();
        if here
            && r.action == WorkflowAction::StartMerge
            && matches!(r.state, WorkflowState::Starting | WorkflowState::Running)
        {
            r.state = WorkflowState::Completed;
            r.result = Some("Merge confirmed.".into());
        }
    }
    let lead = record(records, project, &t.lead.session_id).ok();
    if !lead.is_some_and(|r| lead_moved_on(s, t, r, since_ms)) {
        if let Some(reset) = &mut t.reset {
            // A prepared launch already carries the finished task in its briefing, and an
            // in-flight chat switch must finish before a task completion starts a fresh lead.
            ensure!(
                reset.clear_history && reset.launch.is_none() && reset.chat.is_none(),
                "A lead replacement is already pending"
            );
            reset.complete_task = true;
        } else if lead.is_some() {
            ensure_available_for_team(s, t)?;
            t.reset = Some(Reset {
                launch: None,
                id: id.clone(),
                next_session: t.lead.session_id.clone(),
                phase: ResetPhase::Queued,
                clear_history: true,
                interrupt_current: false,
                complete_task: true,
                error: None,
                conversation: None,
                chat: None,
                resumed: false,
            });
        } else {
            // Nothing to replace: the next continuation starts from the cleared state.
            finish_task(t, &s.runs, records);
            t.lead.conversation = None;
            t.last_handoff = None;
            t.pending_handoff = None;
            drop_pending_handoffs(t);
            t.recovery = true;
        }
    }
    t.finished.tasks.insert(id);
    Ok(())
}
/// The worktree a workflow request belongs to, including `newWorktree` Auto runs and controls
/// targeting a `startAuto` request.
fn workflow_worktree(
    t: &Team,
    r: &WorkflowRequest,
    stories: &[crate::stories::Story],
) -> Option<String> {
    if r.action.controls_auto()
        && let Some(target) = r
            .settings
            .get("request")
            .and_then(serde_json::Value::as_str)
        && let Some(started) = t
            .requests
            .iter()
            .find(|req| req.id == target && req.action == WorkflowAction::StartAuto)
    {
        return workflow_worktree(t, started, stories);
    }
    if let Some(wt) = r
        .settings
        .get("worktree")
        .and_then(serde_json::Value::as_str)
    {
        return Some(wt.to_string());
    }
    if new_worktree(&r.settings) {
        if let Some(task) = r
            .follow
            .as_ref()
            .and_then(|f| f.get("task"))
            .and_then(serde_json::Value::as_str)
        {
            return Some(task.to_string());
        }
        if let Some(task) = r
            .result
            .as_deref()
            .and_then(|text| serde_json::from_str::<serde_json::Value>(text).ok())
            .and_then(|v| {
                v.get("task")
                    .and_then(serde_json::Value::as_str)
                    .map(String::from)
            })
        {
            return Some(task);
        }
        for story_id in r
            .settings
            .get("story")
            .into_iter()
            .chain(r.settings["stories"].as_array().into_iter().flatten())
            .filter_map(serde_json::Value::as_str)
        {
            if let Some(task) = stories
                .iter()
                .find(|s| s.id == story_id)
                .and_then(|s| s.task.as_deref())
            {
                return Some(task.to_string());
            }
        }
        return None;
    }
    t.task.clone()
}
fn workflow_newer_than(r: &WorkflowRequest, since_ms: Option<u64>) -> bool {
    let Some(since) = since_ms else {
        return false;
    };
    if r.created_ms.is_some_and(|ms| ms > since) {
        return true;
    }
    r.result
        .as_deref()
        .and_then(|text| serde_json::from_str::<serde_json::Value>(text).ok())
        .and_then(|v| v.get("startedMs").and_then(serde_json::Value::as_u64))
        .is_some_and(|ms| ms > since)
}
fn round_newer_than(r: &Run, since_ms: Option<u64>) -> bool {
    let Some(since) = since_ms else {
        return false;
    };
    r.created_ms.is_some_and(|ms| ms > since)
        || r.jobs
            .iter()
            .any(|j| j.launched_ms > since || j.reported_ms.is_some_and(|ms| ms > since))
}
fn info_newer_than(q: &InformationRequest, since_ms: Option<u64>) -> bool {
    since_ms.is_some_and(|since| q.created_ms.is_some_and(|ms| ms > since))
}
/// Mark settled work for one completed worktree finished on the project team without resetting
/// the project lead's conversation.
fn complete_worktree(
    root: &Path,
    s: &Store,
    t: &mut Team,
    id: String,
    worktree: &str,
    since_ms: Option<u64>,
    records: &[Record],
) -> Result<()> {
    let stories = crate::stories::load(root).unwrap_or_default();
    let mut confirmed_merges = Vec::new();
    for r in &mut t.requests {
        let here = r
            .settings
            .get("worktree")
            .and_then(serde_json::Value::as_str)
            == Some(worktree);
        if here
            && r.action == WorkflowAction::StartMerge
            && matches!(r.state, WorkflowState::Starting | WorkflowState::Running)
            && !workflow_newer_than(r, since_ms)
        {
            r.state = WorkflowState::Completed;
            r.result = Some("Merge confirmed.".into());
            confirmed_merges.push(r.id.clone());
        }
    }
    for req_id in confirmed_merges {
        append_passive(
            t,
            format!("workflow-{req_id}"),
            format!("Workflow {req_id}: completed. Merge confirmed."),
        )?;
    }
    let team_id = t.id.clone();
    t.finished.rounds.extend(
        s.runs
            .iter()
            .filter(|r| {
                r.chat_team.as_deref() == Some(&team_id)
                    && r.task.as_deref() == Some(worktree)
                    && (r.state == State::Stopped || r.jobs.iter().all(job_done))
                    && !round_newer_than(r, since_ms)
            })
            .map(|r| r.id.clone()),
    );
    let settled_workflows: Vec<_> = t
        .requests
        .iter()
        .filter(|r| {
            r.state.settled_label().is_some()
                && !workflow_newer_than(r, since_ms)
                && workflow_worktree(t, r, &stories).as_deref() == Some(worktree)
        })
        .map(|r| r.id.clone())
        .collect();
    t.finished.workflows.extend(settled_workflows);
    let settled_info: Vec<_> = t
        .information_requests
        .iter()
        .filter(|q| {
            (q.response.is_some() || q.error.is_some())
                && !info_newer_than(q, since_ms)
                && q.task.as_deref().or_else(|| {
                    s.runs
                        .iter()
                        .filter(|r| r.chat_team.as_deref() == Some(&team_id))
                        .find(|r| r.jobs.iter().any(|j| j.id == q.recipient))
                        .map_or_else(
                            || {
                                record(records, &t.project_id, &q.recipient)
                                    .ok()
                                    .and_then(|r| r.metadata.task.as_deref())
                            },
                            |r| r.task.as_deref(),
                        )
                }) == Some(worktree)
        })
        .map(|q| q.id.clone())
        .collect();
    t.finished.information.extend(settled_info);
    t.finished.tasks.insert(id);
    Ok(())
}
/// Move settled rounds, information requests and workflow requests to `Team.finished` so they
/// stay stored without reappearing in later handoffs. Open work stays open.
fn archive_settled(t: &mut Team, runs: &[Run]) {
    let id = t.id.as_str();
    t.finished.rounds.extend(
        runs.iter()
            .filter(|r| {
                r.chat_team.as_deref() == Some(id)
                    && (r.state == State::Stopped || r.jobs.iter().all(job_done))
            })
            .map(|r| r.id.clone()),
    );
    t.finished.information.extend(
        t.information_requests
            .iter()
            .filter(|r| r.response.is_some() || r.error.is_some())
            .map(|r| r.id.clone()),
    );
    t.finished.workflows.extend(
        t.requests
            .iter()
            .filter(|r| r.state.settled_label().is_some())
            .map(|r| r.id.clone()),
    );
}
/// A confirmed fresh-conversation replacement (New chat, Clear lead context, Switch lead):
/// keep open work and pending messages, archive settled work, and clear prior chat context.
fn clear_fresh_chat(t: &mut Team, runs: &[Run]) {
    archive_settled(t, runs);
    t.status = None;
    t.checkpoint = Checkpoint::default();
    t.saved_context.clear();
    t.current_plan.clear();
    t.original_briefing.clear();
}
/// A confirmed replacement after finished work: nothing tells the new lead to continue it.
fn finish_task(t: &mut Team, runs: &[Run], records: &[Record]) {
    let id = t.id.clone();
    t.status = Some(LeadStatus {
        step: "idle".into(),
        note: None,
        at_ms: crate::pty::now_ms(),
    });
    archive_settled(t, runs);
    let rounds: Vec<_> = runs
        .iter()
        .filter(|r| r.chat_team.as_deref() == Some(&id))
        .collect();
    // Messages stay stored, so their stable ids can't be queued again.
    let active: HashSet<_> = rounds
        .iter()
        .filter(|r| round_active(r))
        .flat_map(|r| r.jobs.iter().map(|j| j.id.as_str()))
        .collect();
    for m in t.messages.iter_mut().filter(|m| {
        m.recipient == LEAD_RECIPIENT
            && m.state == DeliveryState::Pending
            && m.assignment
                .as_deref()
                .is_none_or(|assignment| !active.contains(assignment))
    }) {
        m.state = DeliveryState::Delivered;
    }
    // Only agents still working have a finish the new lead needs to hear about.
    let working: HashSet<_> = records
        .iter()
        .filter(|r| {
            r.snapshot.as_ref().is_some_and(|s| s.running) && (!ready(r) || awaits_background(r))
        })
        .map(|r| r.id.as_str())
        .collect();
    t.observed_agents
        .retain(|session, _| working.contains(session.as_str()));
    t.auto_agents.retain(|id| working.contains(id.as_str()));
    t.noted_agents
        .retain(|session| working.contains(session.as_str()));
    t.noted_since
        .retain(|session, _| working.contains(session.as_str()));
    t.checkpoint.goal.clear();
    t.checkpoint.decisions.clear();
    t.checkpoint.remaining = "No task is in progress. Wait for the user's next request.".into();
    t.checkpoint.validation.clear();
    t.saved_context.clear();
    t.current_plan.clear();
    t.original_briefing.clear();
}
/// Work a restart may have cut off: rounds, questions or requests under way, a message mid-delivery
/// or of uncertain delivery, one that would start a turn (a passive note waits for the next one
/// anyway), or a lead replacement mid-launch. A replacement still queued cut nothing off: it runs
/// after the restart. With none, the team was idle:
/// it can keep running even if its lead exited, since the user's next message brings the lead
/// back (`continue_lead`) and nothing else would reach it first.
fn interrupted(s: &Store, t: &Team) -> bool {
    team_active(s, t)
        || t.messages.iter().any(|m| match m.state {
            DeliveryState::Sending | DeliveryState::Uncertain => true,
            DeliveryState::Pending => !m.passive,
            DeliveryState::Delivered => false,
        })
        || t.reset
            .as_ref()
            .is_some_and(|r| r.phase == ResetPhase::Launching)
}
/// Whether a restart pauses this running team: only when it interrupted the team's work.
fn restart_pauses(s: &Store, t: &Team) -> bool {
    t.state == State::Running && interrupted(s, t)
}
/// A request claimed before the restart may or may not have started its work.
fn interrupt_requests(t: &mut Team) {
    for request in &mut t.requests {
        if request.state == WorkflowState::Starting {
            request.state = WorkflowState::Uncertain;
            request.result = Some("Control interrupted after its durable claim. Inspect active agents and Auto before issuing another request.".into());
        }
    }
}
/// Pauses the teams a restart interrupted and returns the ids of those left running.
pub(super) fn restore(s: &mut Store, project: &str) -> HashSet<String> {
    let pausing: HashSet<_> = s
        .teams
        .iter()
        .filter(|t| t.project_id == project && restart_pauses(s, t))
        .map(|t| t.id.clone())
        .collect();
    let mut kept = HashSet::new();
    for t in s.teams.iter_mut().filter(|t| t.project_id == project) {
        if pausing.contains(&t.id) {
            t.state = State::Paused;
            t.error = Some(RESTART_NOTICE.into());
        } else if t.state == State::Running {
            kept.insert(t.id.clone());
        }
        // Here rather than only in `reconcile`: provider runs may restore the project first.
        interrupt_requests(t);
        hold_requests(t);
        for m in &mut t.messages {
            if m.state == DeliveryState::Sending {
                m.state = DeliveryState::Uncertain;
            }
        }
        t.recovery = true;
        if let Some(reset) = &mut t.reset
            && reset.phase == ResetPhase::Launching
        {
            reset.phase = ResetPhase::Failed;
            reset.error =
                Some("Replacement interrupted. Resume reconciles the same launch identity.".into());
        }
    }
    kept
}
/// Reconciliation runs outside Chat's lifecycle. Restarts pause interrupted work before
/// launching or delivering; an idle team keeps running.
pub fn reconcile(
    root: &Path,
    project: &str,
    records: &[Record],
    restoring: impl Into<Restoring>,
) -> Result<Vec<Team>> {
    reconcile_inner(root, project, records, restoring.into(), true, true)
}

/// Reconcile after the provider pass has already handled restart recovery.
/// # Errors
/// Fails when coordination state cannot be updated.
pub fn reconcile_poll(
    root: &Path,
    project: &str,
    records: &[Record],
    first: bool,
) -> Result<Vec<Team>> {
    reconcile_inner(root, project, records, Restoring::No, true, !first)
}
fn active_auto_agents(catalog: &serde_json::Value) -> impl Iterator<Item = &str> {
    catalog["runs"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|run| super::chat_view::is_unfinished_auto_run(run))
        .flat_map(|run| run["sessions"].as_array().into_iter().flatten())
        .filter_map(serde_json::Value::as_str)
}

fn reconcile_inner(
    root: &Path,
    project: &str,
    records: &[Record],
    mode: Restoring,
    check_work_busy: bool,
    compact: bool,
) -> Result<Vec<Team>> {
    let restoring = mode != Restoring::No;
    modify(root, |s| {
        let mut busy: Option<bool> = None;
        let mut is_busy = || *busy.get_or_insert_with(|| work_busy(root, project));
        for index in 0..s.teams.len() {
            let mut t = s.teams[index].clone();
            if t.project_id != project {
                continue;
            }
            if restoring {
                let pause = restart_pauses(s, &t);
                interrupt_requests(&mut t);
                if pause {
                    t.state = State::Paused;
                    t.error = Some(RESTART_NOTICE.into());
                }
                hold_requests(&mut t);
                for m in &mut t.messages {
                    if m.state == DeliveryState::Sending {
                        m.state = DeliveryState::Uncertain;
                    }
                }
            }
            let failed_requests: Vec<_> = t
                .information_requests
                .iter()
                .filter(|q| q.response.is_none() && q.error.is_none())
                .filter_map(|q| {
                    let sid = member(s, &t, &q.recipient)
                        .and_then(|j| j.session_id.as_deref())
                        .unwrap_or(&q.recipient);
                    let reason = match record(records, project, sid) {
                        Err(_) => Some("Agent session is unavailable"),
                        Ok(r) if generation(r).ok() != Some(q.generation) => {
                            Some("Agent generation changed")
                        }
                        Ok(r) if r.snapshot.as_ref().is_none_or(|s| !s.running) => {
                            Some("Agent exited before replying")
                        }
                        Ok(r) if !can_reply_to(s, &t, r, q.generation) => {
                            Some("Agent belongs to another team")
                        }
                        Ok(_) if member(s, &t, &q.recipient).is_some_and(|j| j.discarded) => {
                            Some("Assignment was discarded")
                        }
                        _ => None,
                    }?;
                    Some((q.id.clone(), reason.to_string()))
                })
                .collect();
            for (id, reason) in failed_requests {
                t.information_requests
                    .iter_mut()
                    .find(|q| q.id == id)
                    .unwrap()
                    .error = Some(reason.clone());
                append(
                    &mut t,
                    format!("ask-failed-{id}"),
                    "patchbay",
                    LEAD_RECIPIENT,
                    None,
                    format!(
                        "Information request {id} was not answered: {reason}. Inspect its saved work and choose a follow-up; no replacement worker was launched."
                    ),
                )?;
            }
            retire_closed_questions(&mut t);
            for record in records
                .iter()
                .filter(|r| {
                    // The project's lead follows other worktrees' agents only when it was told
                    // about them; every Auto agent there finishing would otherwise wake it.
                    r.metadata.project_id == project
                        && (r.metadata.task == t.task
                            || (t.task.is_none()
                                && (t.noted_agents.contains(&r.id)
                                    || t.observed_agents.contains_key(&r.id))))
                        && r.metadata.kind == crate::TerminalKind::Agent
                })
                .collect::<Vec<_>>()
            {
                if record.id == t.lead.session_id
                    || s.runs
                        .iter()
                        .filter(|r| r.chat_team.as_deref() == Some(&t.id))
                        .flat_map(|r| &r.jobs)
                        .any(|j| j.session_id.as_deref() == Some(&record.id))
                {
                    continue;
                }
                let Some(snapshot) = &record.snapshot else {
                    continue;
                };
                let observed = t.observed_agents.get(&record.id) == Some(&snapshot.generation);
                // Noted work that ended before any pass saw it working: its process exited,
                // or stopped a turn since the note (a reused agent may still show the turn
                // before it). Left noted, it would quiet a later finish.
                let noted_ms = t.noted_since.get(&record.id).copied();
                let unseen = !observed
                    && t.noted_agents.contains(&record.id)
                    && (!snapshot.running
                        || (ready(record)
                            && snapshot.status.agent.as_ref().is_some_and(|a| {
                                a.state == crate::status::AgentState::Review
                                    && noted_ms.is_some_and(|at| a.since_ms >= at)
                            })));
                let waiting = awaits_background(record);
                if !waiting && (unseen || (observed && (ready(record) || !snapshot.running))) {
                    if t.auto_agents.contains(&record.id) {
                        t.observed_agents.remove(&record.id);
                        t.noted_agents.remove(&record.id);
                        t.noted_since.remove(&record.id);
                        if !active_auto_agents(&t.auto_catalog).any(|id| id == record.id) {
                            t.auto_agents.remove(&record.id);
                        }
                        continue;
                    }
                    let notice_id =
                        format!("external-finished-{}-{}", record.id, snapshot.generation);
                    let notice = format!(
                        "Existing agent {} reached a ready prompt or exited. Inspect its results and validation before treating the work as complete.",
                        record.metadata.name
                    );
                    // Chat already shows directly launched stages, and a merge ends the task.
                    // Both notices can wait for the lead's next turn.
                    t.noted_since.remove(&record.id);
                    let noted = t.noted_agents.remove(&record.id);
                    if noted || record.metadata.component_id == crate::model::MERGE_SCOPE {
                        append_passive(&mut t, notice_id, notice)?;
                    } else {
                        append(&mut t, notice_id, "patchbay", LEAD_RECIPIENT, None, notice)?;
                    }
                    t.observed_agents.remove(&record.id);
                } else if snapshot.running && (!ready(record) || waiting) {
                    t.observed_agents
                        .insert(record.id.clone(), snapshot.generation);
                }
            }
            if !t.auto_agents.is_empty() {
                let active_auto: HashSet<&str> = active_auto_agents(&t.auto_catalog).collect();
                let working: HashSet<&str> = records
                    .iter()
                    .filter(|r| {
                        r.snapshot.as_ref().is_some_and(|s| s.running)
                            && (!ready(r) || awaits_background(r))
                    })
                    .map(|r| r.id.as_str())
                    .collect();
                t.auto_agents.retain(|id| {
                    active_auto.contains(id.as_str()) || working.contains(id.as_str())
                });
            }
            if let Some(reset) = t.reset.clone() {
                if !restoring
                    && check_work_busy
                    && reset.phase == ResetPhase::Launching
                    && is_busy()
                {
                    // A replacement is actively running under the work lock; leave it alone.
                } else if let Some(r) = records.iter().find(|r| {
                    r.id == reset.next_session
                        && r.metadata.project_id == project
                        && r.request_ids.last() == Some(&reset.id)
                }) {
                    if let Ok(generation) = generation(r) {
                        let previous = PreviousLead {
                            session_id: t.lead.session_id.clone(),
                            conversation: t.lead.conversation.clone(),
                            preset_name: t.lead.preset.name.clone(),
                            adapter: t.lead.preset.adapter,
                        };
                        t.lead.session_id = r.id.clone();
                        t.lead.generation = generation;
                        t.lead.conversation = r.metadata.conversation_id.clone();
                        if !r.metadata.command.is_empty() {
                            t.lead.preset.command = r.metadata.command.clone();
                        }
                        t.lead.preset.name = r.metadata.name.clone();
                        t.lead.preset.adapter = r.metadata.adapter;
                        // The new lead's link, so a recovery launches it and not the old one.
                        t.lead.preset.device.clone_from(&r.metadata.device);
                        t.lead.preset.model = crate::session::chosen_model(&r.metadata);
                        // Leftover work belongs to the conversation it came from. Switching
                        // chats keeps it: it is the project's work, not one chat's.
                        if (reset.clear_history && reset.chat.is_none()) || reset.complete_task {
                            drop_held(&mut t);
                        }
                        if reset.complete_task {
                            finish_task(&mut t, &s.runs, records);
                        } else if reset.clear_history && reset.chat.is_none() {
                            clear_fresh_chat(&mut t, &s.runs);
                        }
                        t.last_handoff = None;
                        t.pending_handoff = None;
                        drop_pending_handoffs(&mut t);
                        let text = handoff_summary(s, &t);
                        let resumed = reset.resumed
                            || (reset.conversation.is_some()
                                && reset.conversation == t.lead.conversation);
                        // A new chat, switch lead, or resumed chat shouldn't repeat an earlier
                        // chat's transcript in its recovery handoff.
                        if resumed || (reset.clear_history && reset.chat.is_none()) {
                            t.saved_context.clear();
                        }
                        t.handoff = Some(Handoff {
                            started_ms: r.snapshot.as_ref().map_or(0, |s| s.started_ms),
                            id: reset.id.clone(),
                            session_id: r.id.clone(),
                            generation,
                            text,
                            clear_history: reset.clear_history,
                            complete_task: reset.complete_task,
                            previous: Some(previous),
                            chat: reset.chat.clone(),
                            resumed,
                        });
                        t.last_reset_id = Some(reset.id.clone());
                        if reset.clear_history {
                            t.active_chat = reset.chat.clone();
                        }
                        if !resumed && role_briefed(r) {
                            t.retired_workflow = false;
                        }
                        t.reset = None;
                        t.recovery = true;
                        for run in s
                            .runs
                            .iter_mut()
                            .filter(|run| run.chat_team.as_deref() == Some(&t.id))
                        {
                            if let Some(c) = &mut run.coordinator {
                                c.session_id = Some(r.id.clone());
                            }
                        }
                    }
                } else {
                    if restoring && reset.phase == ResetPhase::Launching {
                        let reset = t.reset.as_mut().unwrap();
                        reset.phase = ResetPhase::Failed;
                        reset.error = Some("Replacement not confirmed. Resume retries the same launch identity; history is preserved.".into());
                    }
                    if matches!(
                        t.reset.as_ref().map(|r| r.phase),
                        Some(ResetPhase::Queued | ResetPhase::Failed)
                    ) && let Ok(current) = record(records, project, &t.lead.session_id)
                        && let Ok(generation) = generation(current)
                        && generation > t.lead.generation
                    {
                        // The lead was resumed by hand while its replacement waited or after it
                        // failed. The replacement is for that run now, or it would never match
                        // the lead again.
                        t.lead.generation = generation;
                    }
                }
            } else if let Ok(r) = record(records, project, &t.lead.session_id) {
                if let Ok(generation) = generation(r)
                    && generation > t.lead.generation
                {
                    t.lead.generation = generation;
                    t.recovery = true;
                }
                if generation(r).is_ok_and(|g| g < t.lead.generation) {
                    s.teams[index] = t;
                    continue;
                }
                let conversation = r
                    .snapshot
                    .as_ref()
                    .and_then(|s| s.status.agent.as_ref())
                    .and_then(|a| a.conversation_id.clone())
                    .or_else(|| r.metadata.conversation_id.clone());
                if conversation.is_some() && conversation != t.lead.conversation {
                    let adopted_first = t.lead.conversation.is_none();
                    t.lead.conversation.clone_from(&conversation);
                    if adopted_first {
                        if let Some(last) = &mut t.last_handoff
                            && last.conversation.is_none()
                            && (last.generation == 0 || last.generation == t.lead.generation)
                        {
                            last.conversation.clone_from(&conversation);
                        }
                        if let Some(pending) = &mut t.pending_handoff
                            && pending.record.conversation.is_none()
                            && (pending.record.generation == 0
                                || pending.record.generation == t.lead.generation)
                        {
                            pending.record.conversation = conversation;
                        }
                    } else {
                        t.recovery = true;
                    }
                }
                let compact = r
                    .snapshot
                    .as_ref()
                    .and_then(|s| s.status.context.last_compaction_ms);
                if compact.is_some() && compact != t.last_compaction_ms {
                    t.last_compaction_ms = compact;
                    t.recovery = true;
                }
                settle_pending_mode_notes(&mut t);
                let knows_role = lead_knows_role(&t, Some(r));
                if !t.recovery
                    && (!knows_role || t.retired_workflow)
                    && !has_pending_role_update(&t)
                    && !has_pending_role_handoff(&t)
                {
                    note_updated_role(&mut t)?;
                }
            }
            let notices: Vec<_> = s
                .runs
                .iter()
                // A stopped round was ended on purpose: nothing in it waits for a decision.
                .filter(|r| r.chat_team.as_deref() == Some(&t.id) && r.state != State::Stopped)
                .flat_map(|r| &r.jobs)
                .filter(|j| undecided(j))
                .map(|j| {
                    (
                        failure_notice(&j.request_id),
                        j.id.clone(),
                        j.error.clone().unwrap_or_else(|| {
                            "Sub-builder exited without an explicit result".into()
                        }),
                    )
                })
                .collect();
            let questions: Vec<_> = s
                .runs
                .iter()
                .filter(|r| r.chat_team.as_deref() == Some(&t.id))
                .flat_map(|r| &r.jobs)
                .filter_map(|j| {
                    let r = j
                        .session_id
                        .as_deref()
                        .and_then(|sid| record(records, project, sid).ok())?;
                    if r.request_ids.last() != Some(&j.request_id) {
                        return None;
                    }
                    let a = r.snapshot.as_ref()?.status.agent.as_ref()?;
                    (a.authoritative && a.state == crate::status::AgentState::NeedsInput).then(
                        || {
                            (
                                format!("question-{}-{}", j.request_id, a.since_ms),
                                j.id.clone(),
                                a.message.clone().unwrap_or_else(|| {
                                    "Input is needed in the worker terminal".into()
                                }),
                            )
                        },
                    )
                })
                .collect();
            for (id, assignment, question) in questions {
                append(
                    &mut t,
                    id,
                    &assignment,
                    LEAD_RECIPIENT,
                    Some(assignment.clone()),
                    format!(
                        "Worker {assignment} needs input: {question}. Use Sessions to open its terminal. Route its question and dependencies through the lead conversation. Automated delivery waits for a ready prompt."
                    ),
                )?;
            }
            for (id, assignment, error) in notices {
                // Every pass rebuilds these, and a saved one keeps the wording it was sent with.
                if has_message(&t, &id) {
                    continue;
                }
                append(
                    &mut t,
                    id,
                    &assignment,
                    LEAD_RECIPIENT,
                    Some(assignment.clone()),
                    format!(
                        "Worker {assignment} failed: {error}. Inspect it, then Retry or tell the user."
                    ),
                )?;
            }
            s.teams[index] = t;
        }
        if compact
            && !restoring
            && let Err(e) = archive::compact(root, s, project, records)
        {
            eprintln!("Could not archive coordination history: {e}");
        }
        Ok(s.teams
            .iter()
            .filter(|t| t.project_id == project)
            .cloned()
            .collect())
    })
}
/// Update whether new lead launches for `id` enable read-only mode.
///
/// # Errors
/// Fails when the team is unknown or the store cannot be updated.
pub fn set_read_only_lead(root: &Path, project_id: &str, id: &str, enabled: bool) -> Result<()> {
    modify(root, |s| {
        team(s, project_id, id)?.read_only_lead = enabled;
        Ok(())
    })
}

/// Queue a new lead preset without launching a temporary coordinator or a second conversation.
pub fn new_lead(
    root: &Path,
    project: &Project,
    project_id: &str,
    id: &str,
    terminal: TerminalSpec,
    request_id: String,
    records: &[Record],
) -> Result<Team> {
    valid_id(&request_id)?;
    ensure!(supported(&terminal), "Choose a supported lead preset");
    let replaced = modify(root, |s| {
        let t = team(s, project_id, id)?;
        let failed = forgotten_lead_launch_failed(t, project_id, records);
        if !failed && !targets_forgotten_lead(t, project_id, records) {
            return Ok(None);
        }
        // The pending change (a cleared context or another chat) carries on under the new lead.
        let launch = lead_launch(project, project_id, t, &terminal, true)?;
        if failed {
            // It names the launch this one replaces.
            t.error = None;
        }
        if let Some(reset) = &mut t.reset {
            reset.id.clone_from(&request_id);
            reset.next_session.clone_from(&launch.spec.id);
            reset.launch = Some(launch);
            reset.conversation = None;
            reset.resumed = false;
            reset.clear_history = true;
            reset.interrupt_current = true;
            reset.phase = ResetPhase::Queued;
            reset.error = None;
        }
        Ok(Some(t.clone()))
    })?;
    match replaced {
        Some(t) => Ok(t),
        None => prepare_lead(root, project, project_id, id, terminal, request_id, true),
    }
}
fn prepare_lead(
    root: &Path,
    project: &Project,
    project_id: &str,
    id: &str,
    terminal: TerminalSpec,
    request_id: String,
    clear_history: bool,
) -> Result<Team> {
    modify(root, |s| {
        let t = team(s, project_id, id)?.clone();
        ensure_available_for_team(s, &t)?;
        if let Some(reset) = &t.reset {
            ensure!(reset.id == request_id, "A lead replacement is pending");
            return Ok(t);
        }
        if t.last_reset_id.as_deref() == Some(&request_id) {
            return Ok(t);
        }
        let launch = lead_launch(project, project_id, &t, &terminal, clear_history)?;
        let next_session = launch.spec.id.clone();
        if clear_history && t.state == State::Stopped {
            s.owners.push(Owner {
                project_id: project_id.into(),
                target: t.target.clone(),
                kind: OwnerKind::Chat,
                id: t.id.clone(),
            });
        }
        let t = team(s, project_id, id)?;
        if clear_history && t.state == State::Stopped {
            t.state = State::Running;
        }
        t.reset = Some(Reset {
            id: request_id,
            next_session,
            phase: ResetPhase::Queued,
            clear_history,
            interrupt_current: clear_history,
            complete_task: false,
            error: None,
            launch: Some(launch),
            conversation: None,
            chat: None,
            resumed: false,
        });
        Ok(t.clone())
    })
}
/// A new lead's launch from `terminal`, under the session ID in its spec.
fn lead_launch(
    project: &Project,
    project_id: &str,
    t: &Team,
    terminal: &TerminalSpec,
    clear_history: bool,
) -> Result<LeadLaunch> {
    let mapped = target_project(project, t.task.as_deref(), &[])?;
    let launch_checkpoint = if clear_history {
        Checkpoint::default()
    } else {
        t.checkpoint.clone()
    };
    let mut spec = context::chat_session_spec(
        &mapped,
        &[],
        terminal,
        t.task.as_deref(),
        &AllowAll,
        // The role ends this briefing; the full handoff follows with the first message,
        // current when delivered and free to be compacted away. The briefing keeps only the
        // checkpoint for recovery launches, for input that reaches the lead first.
        &[ContextSection {
            source: None,
            title: "Persistent chat lead".into(),
            body: replacement_note(&launch_checkpoint),
        }],
        t.read_only_lead,
    )?;
    // Recorded as the regular flow's `service::metadata` records it: the linked preset's
    // current command, and the link.
    let launched = crate::config::resolve_terminal(terminal)?;
    let metadata: crate::session::Metadata = serde_json::from_value(serde_json::json!({
        "projectId":project_id, "projectName":project.name, "projectRoot":project.root, "componentId":crate::model::TASK_ROOT_SCOPE,
        "terminalId":launched.id, "task":t.task, "name":launched.name, "kind":"agent", "adapter":crate::context::agent_provider(&launched), "command":launched.command,
        "device":launched.device, "model":crate::session::launched_model(&launched)
    }))?;
    spec.id = crate::model::task_session_id(
        project_id,
        crate::model::TASK_ROOT_SCOPE,
        &terminal.id,
        t.task.as_deref(),
    );
    Ok(LeadLaunch { metadata, spec })
}
/// The terminal ID prefix of a lead rebuilt after its session record was forgotten.
const RECOVERY_TERMINAL: &str = "chat-recovery-";
/// The team's saved lead preset under a fresh terminal identity.
fn recovery_terminal(t: &Team) -> TerminalSpec {
    let mut terminal = t.lead.preset.clone();
    terminal.id = format!("{RECOVERY_TERMINAL}{}", new_id());
    terminal
}
/// Whether the pending replacement only restarts a lead whose record was since forgotten, so it
/// has neither a launch template nor a session to restart.
fn targets_forgotten_lead(t: &Team, project: &str, records: &[Record]) -> bool {
    t.reset.as_ref().is_some_and(|r| {
        r.launch.is_none()
            && r.next_session == t.lead.session_id
            && record(records, project, &r.next_session).is_err()
    })
}
/// Whether a forgotten lead's replacement failed to launch and left no session, so nothing is
/// running that another replacement would orphan.
fn forgotten_lead_launch_failed(t: &Team, project: &str, records: &[Record]) -> bool {
    t.reset.as_ref().is_some_and(|r| {
        r.launch.is_some()
            && r.phase == ResetPhase::Failed
            && record(records, project, &t.lead.session_id).is_err()
            && record(records, project, &r.next_session).is_err()
    })
}
/// Whether the replacement launches a lead rebuilt for a message the user sent.
fn rebuilt_lead(reset: &Reset) -> bool {
    reset
        .launch
        .as_ref()
        .is_some_and(|l| l.metadata.terminal_id.starts_with(RECOVERY_TERMINAL))
}
/// Retain a bounded original briefing before a session can be forgotten.
pub fn retain_briefing(root: &Path, project: &str, id: &str, text: &str) -> Result<Team> {
    modify(root, |s| {
        let t = team(s, project, id)?;
        if t.original_briefing.is_empty()
            && t.last_reset_id.is_none()
            && t.finished.tasks.is_empty()
        {
            t.original_briefing = retained_briefing(text);
        }
        Ok(t.clone())
    })
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContinuationFailure {
    pub kind: FailureKind,
    pub message: String,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum FailureKind {
    Authentication,
    Access,
    Configuration,
    Connection,
    Uncertain,
}
impl ContinuationFailure {
    pub fn new(kind: FailureKind, message: impl Into<String>) -> Self {
        Self {
            kind,
            message: message.into(),
        }
    }
    pub fn from_error(error: anyhow::Error) -> Self {
        error
            .downcast_ref::<Self>()
            .cloned()
            .unwrap_or_else(|| Self::new(FailureKind::Configuration, format!("{error:#}")))
    }
}
impl std::fmt::Display for ContinuationFailure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}
impl std::error::Error for ContinuationFailure {}

/// A continuation resolves the durable lead before the pending user message is delivered.
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Continuation {
    pub session: Record,
    pub generation: u64,
    pub outcome: ContinuationOutcome,
    pub team: Team,
}
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ContinuationOutcome {
    Connected,
    Resumed,
    Reconstructed,
}

/// Reconnect, resume the exact conversation, or reconstruct only confirmed missing history.
/// Launch identities survive lost replies. Scheduling pause/stop decisions are never changed.
pub fn continue_lead(
    root: &Path,
    project: &Project,
    project_id: &str,
    id: &str,
    saved_context: &str,
    mut call: impl FnMut(Request) -> Result<serde_json::Value>,
) -> Result<Continuation> {
    use crate::session::ChatResume;
    // Hold the project work lock throughout so a second caller samples sessions only after
    // this caller's launch decision, without holding the store lock across service calls.
    let _work = work_lock(root, project_id)?;
    let records: Vec<Record> = serde_json::from_value(call(Request::List)?)?;
    enum Step {
        Done(ContinuationOutcome),
        Resume {
            sid: String,
            request_id: String,
            read_only_lead: bool,
        },
    }
    let step = modify(root, |s| {
        let t = team(s, project_id, id)?;
        if targets_forgotten_lead(t, project_id, &records) {
            let clear_history = t.reset.as_ref().is_some_and(|r| r.clear_history);
            let launch = lead_launch(project, project_id, t, &recovery_terminal(t), clear_history)?;
            if let Some(reset) = &mut t.reset {
                // The same replacement under a fresh launch. The forgotten session's provider
                // conversation goes with it, so a reopened chat falls back to its saved text.
                reset.next_session.clone_from(&launch.spec.id);
                reset.launch = Some(launch);
                reset.conversation = None;
                reset.resumed = false;
                reset.phase = ResetPhase::Queued;
                reset.error = None;
            }
        }
        // Leave a pending explicit conversation change's saved_context untouched (e.g. an
        // OpenChat fallback waiting to retry must not receive the previous chat's transcript).
        if t.reset.as_ref().is_some_and(|r| r.clear_history) {
            return Ok(Step::Done(ContinuationOutcome::Reconstructed));
        }
        let plan = crate::plans::read(root, t.task.as_deref())?;
        t.saved_context = excerpt(saved_context, 16000);
        t.current_plan = excerpt(&plan.text, 8000);
        if t.reset.is_some() {
            return Ok(Step::Done(ContinuationOutcome::Reconstructed));
        }
        let current = records
            .iter()
            .find(|r| r.id == t.lead.session_id && r.metadata.project_id == project_id);
        if let Some(r) = current {
            ensure!(r.metadata.task == t.task, "Lead is outside this worktree");
            if r.snapshot.as_ref().is_some_and(|s| s.running) {
                ensure!(
                    !r.interrupted,
                    "The session service disconnected. Reconnect and retry; your draft was kept."
                );
                let outcome = if t
                    .continuation_request
                    .as_ref()
                    .is_some_and(|request| r.request_ids.contains(request))
                {
                    ContinuationOutcome::Resumed
                } else {
                    ContinuationOutcome::Connected
                };
                return Ok(Step::Done(outcome));
            }
            let request_id = t.continuation_request.get_or_insert_with(new_id).clone();
            let sid = t.lead.session_id.clone();
            return Ok(Step::Resume {
                sid,
                request_id,
                read_only_lead: t.read_only_lead,
            });
        }
        Ok(Step::Done(ContinuationOutcome::Reconstructed))
    })?;
    let outcome = match step {
        Step::Done(outcome) => outcome,
        Step::Resume {
            sid,
            request_id,
            read_only_lead,
        } => {
            // A transport failure leaves the same request reserved for reconciliation/retry.
            // The person's message asked for it, like a manual resume.
            match serde_json::from_value::<ChatResume>(call(Request::ChatResume {
                read_only_lead: Some(read_only_lead),
                id: sid,
                request_id: request_id.clone(),
                manual: true,
            })?)? {
                ChatResume::Resumed => ContinuationOutcome::Resumed,
                ChatResume::HistoryUnavailable { .. } => ContinuationOutcome::Reconstructed,
                ChatResume::Failed { error, failure } => {
                    modify(root, |s| {
                        let t = team(s, project_id, id)?;
                        if t.continuation_request.as_deref() == Some(request_id.as_str()) {
                            t.continuation_request = None;
                        }
                        Ok(())
                    })?;
                    let kind = match failure {
                        crate::session::ResumeFailure::Authentication => {
                            FailureKind::Authentication
                        }
                        crate::session::ResumeFailure::Access => FailureKind::Access,
                        crate::session::ResumeFailure::Configuration => FailureKind::Configuration,
                    };
                    return Err(ContinuationFailure::new(
                        kind,
                        format!("{error}. Your draft was kept."),
                    )
                    .into());
                }
            }
        }
    };
    reconcile_inner(root, project_id, &records, Restoring::No, false, false)?;
    if outcome == ContinuationOutcome::Reconstructed {
        let t = list(root, project_id)?
            .into_iter()
            .find(|t| t.id == id)
            .context("Unknown chat team")?;
        if t.reset.is_none() {
            // Retained records keep the original private launch settings and briefing. Forgotten
            // sessions rebuild using the exact saved preset and durable coordination context.
            if let Some(r) = records.iter().find(|r| r.id == t.lead.session_id) {
                modify(root, |s| {
                    let t = team(s, project_id, id)?;
                    if t.reset.is_none() {
                        t.reset = Some(Reset {
                            id: new_id(),
                            next_session: r.id.clone(),
                            phase: ResetPhase::Queued,
                            clear_history: false,
                            interrupt_current: false,
                            complete_task: false,
                            error: None,
                            launch: None,
                            conversation: None,
                            chat: None,
                            resumed: false,
                        });
                    }
                    Ok(())
                })?;
            } else {
                let terminal = recovery_terminal(&t);
                prepare_lead(root, project, project_id, id, terminal, new_id(), false)?;
            }
        }
        // Reconcile a possibly accepted launch before retrying its durable identity.
        let fresh: Vec<Record> = serde_json::from_value(call(Request::List)?)?;
        reconcile_inner(root, project_id, &fresh, Restoring::No, false, false)?;
        modify(root, |s| {
            let t = team(s, project_id, id)?;
            // Retries a picked agent too: the forgotten lead it replaces can't take the message.
            let retry = forgotten_lead_launch_failed(t, project_id, &fresh);
            let lead_ready = record(&fresh, project_id, &t.lead.session_id).is_ok_and(replaceable);
            let state = t.state;
            if let Some(reset) = &mut t.reset {
                // Paused work holds the change, but the user's message needs a lead now.
                let target_ready = reset.launch.is_some()
                    || record(&fresh, project_id, &reset.next_session).is_ok_and(replaceable);
                let held = state != State::Running
                    && reset.phase != ResetPhase::Launching
                    && (reset.launch.is_none() || reset.phase == ResetPhase::Failed)
                    && lead_ready
                    && target_ready;
                // A rebuilt lead is what this message is waiting for, whatever replacement
                // asked for it.
                ensure!(
                    !reset.clear_history || rebuilt_lead(reset) || retry || held,
                    "An explicit conversation change is pending. Wait for it to finish."
                );
                reset.phase = ResetPhase::Queued;
                reset.error = None;
            }
            Ok(())
        })?;
        replace_lead_for(root, project_id, id, &fresh, true, &mut call)?;
    }
    let records: Vec<Record> = serde_json::from_value(call(Request::List)?)?;
    reconcile_inner(root, project_id, &records, Restoring::No, false, false)?;
    let t = list(root, project_id)?
        .into_iter()
        .find(|t| t.id == id)
        .context("Unknown chat team")?;
    ensure!(
        t.reset.is_none(),
        "{}",
        t.reset.as_ref().and_then(|r| r.error.as_deref()).unwrap_or(
            "Lead connection is pending. Retry to reconcile the same launch; your draft was kept."
        )
    );
    let r = record(&records, project_id, &t.lead.session_id)?.clone();
    let generation = generation(&r)?;
    ensure!(
        r.snapshot.as_ref().is_some_and(|s| s.running),
        "The lead exited. Inspect its terminal, then retry; your draft was kept."
    );
    let t = modify(root, |s| {
        let t = team(s, project_id, id)?;
        t.continuation_request = None;
        Ok(t.clone())
    })?;
    Ok(Continuation {
        session: r,
        generation,
        outcome,
        team: t,
    })
}

/// Reserves a fresh-conversation identity before replacement. The transport must deduplicate it.
pub fn replace_lead(
    root: &Path,
    project: &str,
    id: &str,
    records: &[Record],
    call: impl FnMut(Request) -> Result<serde_json::Value>,
) -> Result<()> {
    let Some(_work) = try_work_lock(root, project)? else {
        return Ok(());
    };
    replace_lead_for(root, project, id, records, false, call)
}
/// As [`replace_lead`]; `by_message` also runs a change that paused work holds, since the user's
/// message is waiting for the lead. Caller holds the project work lock.
fn replace_lead_for(
    root: &Path,
    project: &str,
    id: &str,
    records: &[Record],
    by_message: bool,
    mut call: impl FnMut(Request) -> Result<serde_json::Value>,
) -> Result<()> {
    struct ReservedReset {
        reset_id: String,
        stop_session: Option<String>,
        request: Request,
        fallback: Option<Request>,
    }
    let reserved = modify(root, |s| {
        let t = team(s, project, id)?.clone();
        let Some(reset) = t.reset.clone() else {
            return Ok(None);
        };
        let current = record(records, project, &t.lead.session_id);
        // Pausing holds a queued change, not the user's own choice: only picking an agent, or
        // sending a forgotten lead a message, prepares a launch.
        let chosen = reset.launch.is_some();
        if (t.state != State::Running && reset.clear_history && !chosen && !by_message)
            || reset.phase != ResetPhase::Queued
        {
            return Ok(None);
        }
        if let Ok(current) = current
            && (generation(current)? != t.lead.generation
                || (!reset.interrupt_current && !replaceable(current)))
        {
            return Ok(None);
        }
        let request = if let Some(launch) = &reset.launch {
            let mut spec = launch.spec.clone();
            for key in crate::agent_bridge::BRIDGE_ENV {
                spec.env.remove(key);
            }
            // A replacement lead is Chat's own launch, whoever started the one it replaces.
            spec.manual = false;
            Request::NewConversation {
                request_id: reset.id.clone(),
                metadata: Box::new(launch.metadata.clone()),
                spec,
            }
        } else {
            // Only a continuation, which has the project, can rebuild a forgotten lead.
            if targets_forgotten_lead(&t, project, records) {
                return Ok(None);
            }
            let next = record(records, project, &reset.next_session)?;
            if !replaceable(next) {
                return Ok(None);
            }
            match &reset.conversation {
                Some(conversation) => Request::ResumeConversation {
                    id: next.id.clone(),
                    request_id: reset.id.clone(),
                    generation: generation(next)?,
                    conversation_id: conversation.clone(),
                    purpose: Some(crate::pty::LaunchPurpose::Chat),
                },
                None => Request::ResetConversation {
                    id: next.id.clone(),
                    request_id: reset.id.clone(),
                    generation: generation(next)?,
                    purpose: Some(crate::pty::LaunchPurpose::Chat),
                },
            }
        };
        let fallback = match &request {
            Request::ResumeConversation {
                id: session,
                request_id,
                generation,
                purpose,
                ..
            } => Some(Request::ResetConversation {
                id: session.clone(),
                request_id: request_id.clone(),
                generation: *generation,
                purpose: *purpose,
            }),
            _ => None,
        };
        let stop_session = (reset.next_session != t.lead.session_id
            && record(records, project, &t.lead.session_id).is_ok())
        .then(|| t.lead.session_id.clone());
        // The next ready prompt receives recovery; the launch never pastes into a busy turn.
        team(s, project, id)?.reset.as_mut().unwrap().phase = ResetPhase::Launching;
        Ok(Some(ReservedReset {
            reset_id: reset.id,
            stop_session,
            request,
            fallback,
        }))
    })?;
    let Some(ReservedReset {
        reset_id,
        stop_session,
        request,
        fallback,
    }) = reserved
    else {
        return Ok(());
    };
    let stop = match stop_session {
        Some(sid) => call(Request::Stop { id: sid }),
        None => Ok(serde_json::Value::Null),
    };
    let result = stop.and_then(|_| call(request)).and_then(|value| {
        let Some(fallback) = fallback else {
            return Ok(value);
        };
        match serde_json::from_value::<crate::session::ChatResume>(value)? {
            crate::session::ChatResume::Resumed => {
                modify(root, |s| {
                    if let Ok(t) = team(s, project, id)
                        && let Some(reset) = &mut t.reset
                        && reset.id == reset_id
                    {
                        reset.resumed = true;
                    }
                    Ok(())
                })?;
                Ok(serde_json::Value::Null)
            }
            // Refused before the identity was recorded: save cleared conversation, then start
            // fresh under it instead, with the chat's saved text as reference.
            crate::session::ChatResume::HistoryUnavailable { .. } => {
                modify(root, |s| {
                    if let Ok(t) = team(s, project, id)
                        && let Some(reset) = &mut t.reset
                        && reset.id == reset_id
                    {
                        reset.conversation = None;
                        reset.resumed = false;
                    }
                    Ok(())
                })?;
                call(fallback)
            }
            crate::session::ChatResume::Failed { error, .. } => Err(anyhow!(error)),
        }
    });
    if let Err(e) = result {
        modify(root, |s| {
            if let Ok(t) = team(s, project, id)
                && let Some(reset) = &mut t.reset
                && reset.id == reset_id
            {
                reset.phase = ResetPhase::Failed;
                reset.error = Some(e.to_string());
                if t.state == State::Running {
                    t.state = State::Paused;
                    hold_requests(t);
                }
                t.error = Some(format!(
                    "Lead replacement unconfirmed: {e}. History and sub-builders are preserved. Resume reconciles the same launch."
                ));
            }
            Ok(())
        })?;
    }
    Ok(())
}
/// One batch per recipient and ready turn. Uncertain writes are never automatically resent.
pub fn deliver(
    root: &Path,
    project: &str,
    id: &str,
    records: &[Record],
    call: impl FnMut(Request) -> Result<serde_json::Value>,
) -> Result<()> {
    let Some(_work) = try_work_lock(root, project)? else {
        return Ok(());
    };
    let now_ms = crate::pty::now_ms();
    // Check only providers with a limit-stopped session past its retry delay, outside the store lock.
    let mut exhausted = std::collections::BTreeMap::new();
    for r in records
        .iter()
        .filter(|r| r.metadata.project_id == project && ready(r))
    {
        if let Some(provider) = limit_usage_provider(r, now_ms) {
            exhausted
                .entry(provider)
                .or_insert_with(|| crate::usage::provider_exhausted(provider, now_ms));
        }
    }
    deliver_at(
        root,
        project,
        id,
        records,
        now_ms,
        |provider| exhausted.get(&provider).copied().unwrap_or(false),
        call,
    )
}
pub(super) fn message_question<'a>(
    requests: &'a [InformationRequest],
    m: &Message,
) -> Option<&'a InformationRequest> {
    let id = m.id.strip_prefix(ASK_PREFIX)?;
    requests
        .iter()
        .find(|q| q.id == id && q.recipient == m.recipient && m.sender == LEAD_RECIPIENT)
}

// Also retire questions left pending by older builds or returned to pending by delivery recovery.
fn retire_closed_questions(t: &mut Team) {
    t.messages.retain(|m| {
        m.state != DeliveryState::Pending
            || message_question(&t.information_requests, m)
                .is_none_or(|q| q.error.is_none() && q.response.is_none())
    });
}

fn deliver_at(
    root: &Path,
    project: &str,
    id: &str,
    records: &[Record],
    now_ms: u64,
    mut exhausted: impl FnMut(crate::adapters::Adapter) -> bool,
    mut call: impl FnMut(Request) -> Result<serde_json::Value>,
) -> Result<()> {
    let proceed = modify(root, |s| {
        let mut t = team(s, project, id)?.clone();
        if t.reset.is_some() {
            return Ok(false);
        }
        let lead = record(records, project, &t.lead.session_id).ok();
        if t.recovery
            && !t.messages.iter().any(|m| {
                m.recipient == LEAD_RECIPIENT
                    && matches!(m.state, DeliveryState::Sending | DeliveryState::Uncertain)
            })
            && lead.is_some_and(|r| {
                ready(r)
                    && !limit_held(r, now_ms, &mut exhausted)
                    && generation(r).ok() == Some(t.lead.generation)
            })
        {
            let delta = short_recovery_text(s, &t)?;
            let hash = handoff_hash(&delta);
            let same_conv = match t.lead.conversation.as_deref() {
                Some(conv) => t.last_handoff.as_ref().is_some_and(|h| {
                    h.conversation.as_deref() == Some(conv)
                        && h.compaction_ms == t.last_compaction_ms
                }),
                None => t.last_handoff.as_ref().is_some_and(|h| {
                    h.conversation.is_none()
                        && h.generation == t.lead.generation
                        && h.compaction_ms == t.last_compaction_ms
                }),
            };
            // A resumed Workflow-mode lead or one lacking the current role gets the full role in
            // this handoff (even in an uncompacted conversation with unchanged open work), unless
            // a current role-update note is already pending.
            let needs_role =
                !has_pending_role_update(&t) && (t.retired_workflow || !lead_knows_role(&t, lead));
            // A handoff wakes the lead only to follow work still running. Otherwise (a cleared
            // conversation, a relaunch, a restart, Continue work, or work paused or stopped) it
            // waits for the user's next message, so nothing starts without them.
            let passive = t.state != State::Running || !team_active(s, &t);
            let unchanged = !needs_role
                && same_conv
                && t.last_handoff
                    .as_ref()
                    .is_some_and(|h| !h.hash.is_empty() && h.hash == hash);
            let same_pending = !unchanged
                && !needs_role
                && t.pending_handoff.as_ref().is_some_and(|pending| {
                    pending.record.conversation == t.lead.conversation
                        && pending.record.generation == t.lead.generation
                        && pending.record.compaction_ms == t.last_compaction_ms
                        && pending.record.hash == hash
                        && t.messages.iter().any(|m| {
                            m.id == pending.message_id
                                && m.state == DeliveryState::Pending
                                && m.passive == passive
                        })
                });
            if !same_pending {
                // Replace any undelivered handoff instead of queuing a second one.
                drop_pending_handoffs(&mut t);
                if !unchanged {
                    let text = if same_conv && !needs_role {
                        delta
                    } else {
                        recovery_text(s, &t, !needs_role && lead.is_some_and(role_briefed))?
                    };
                    let msg_id = new_id();
                    if passive {
                        append_passive(&mut t, msg_id.clone(), text)?;
                    } else {
                        append(
                            &mut t,
                            msg_id.clone(),
                            "patchbay",
                            LEAD_RECIPIENT,
                            None,
                            text,
                        )?;
                    }
                    t.pending_handoff = Some(PendingHandoff {
                        message_id: msg_id,
                        record: HandoffRecord {
                            conversation: t.lead.conversation.clone(),
                            generation: t.lead.generation,
                            hash,
                            compaction_ms: t.last_compaction_ms,
                        },
                    });
                }
            }
            t.recovery = false;
        }
        retire_closed_questions(&mut t);
        *team(s, project, id)? = t;
        Ok(true)
    })?;
    if !proceed {
        return Ok(());
    }
    struct ReservedDelivery {
        team_id: String,
        recipient: String,
        session_id: String,
        generation: u64,
        ids: Vec<String>,
        text: String,
    }
    let mut attempted = HashSet::new();
    loop {
        // Reserve one recipient's batch under the store lock so a lost reply stays durable,
        // then run transport calls unlocked.
        let reserved = modify(root, |s| {
            let mut t = team(s, project, id)?.clone();
            if t.reset.is_some() {
                return Ok(None);
            }
            retire_closed_questions(&mut t);
            let recipients: std::collections::BTreeSet<_> = t
                .messages
                .iter()
                .filter(|m| {
                    m.state == DeliveryState::Pending
                        && !m.passive
                        && !attempted.contains(&m.recipient)
                })
                .map(|m| m.recipient.clone())
                .collect();
            for recipient in recipients {
                if recipient != LEAD_RECIPIENT && t.state != State::Running {
                    continue;
                }
                if t.messages.iter().any(|m| {
                    m.recipient == recipient
                        && matches!(m.state, DeliveryState::Sending | DeliveryState::Uncertain)
                }) {
                    continue;
                }
                let sid = if recipient == LEAD_RECIPIENT {
                    Some(t.lead.session_id.clone())
                } else {
                    member(s, &t, &recipient)
                        .and_then(|j| j.session_id.clone())
                        .or_else(|| {
                            record(records, project, &recipient)
                                .ok()
                                .filter(|r| reaches(&t, r))
                                .map(|r| r.id.clone())
                        })
                };
                let Some(r) = sid
                    .as_deref()
                    .and_then(|sid| record(records, project, sid).ok())
                else {
                    continue;
                };
                if !ready(r) || limit_held(r, now_ms, &mut exhausted) {
                    continue;
                }
                if recipient != LEAD_RECIPIENT
                    && member(s, &t, &recipient)
                        .is_some_and(|j| r.request_ids.last() != Some(&j.request_id))
                {
                    continue;
                }
                let generation = generation(r)?;
                if recipient != LEAD_RECIPIENT
                    && member(s, &t, &recipient).is_none()
                    && t.scopes
                        .get(&recipient)
                        .is_none_or(|scope| scope.generation != generation)
                {
                    continue;
                }
                if recipient == LEAD_RECIPIENT && generation != t.lead.generation {
                    continue;
                }
                let ready_since = r
                    .snapshot
                    .as_ref()
                    .unwrap()
                    .status
                    .agent
                    .as_ref()
                    .unwrap()
                    .since_ms;
                if t.deliveries.iter().any(|d| {
                    d.recipient == recipient
                        && d.generation == generation
                        && d.ready_since >= ready_since
                }) {
                    continue;
                }
                let can_answer = can_reply_to(s, &t, r, generation)
                    && member(s, &t, &recipient).is_none_or(|j| !j.discarded);
                let mut messages: Vec<_> = t
                    .messages
                    .iter()
                    .filter(|m| {
                        m.recipient == recipient
                            && m.state == DeliveryState::Pending
                            && message_question(&t.information_requests, m)
                                .is_none_or(|q| q.generation == generation && can_answer)
                    })
                    .collect();
                if messages.is_empty() {
                    continue;
                }
                // A lead reads its handoff before the messages that piled up while it was replaced.
                messages.sort_by_key(|m| !is_handoff(m));
                let messages: Vec<_> = messages.into_iter().take(32).cloned().collect();
                let ids: Vec<_> = messages.iter().map(|m| m.id.clone()).collect();
                let text = messages
                    .iter()
                    .map(|m| {
                        format!(
                            "[Patchbay message {} from {}{}]\n{}",
                            m.sequence,
                            m.sender,
                            m.assignment
                                .as_ref()
                                .map(|a| format!(" / {a}"))
                                .unwrap_or_default(),
                            m.text
                        )
                    })
                    .collect::<Vec<_>>()
                    .join("\n\n");
                for m in &mut t.messages {
                    if ids.contains(&m.id) {
                        m.state = DeliveryState::Sending;
                        m.generation = Some(generation);
                    }
                }
                let delivery = Delivery {
                    recipient: recipient.clone(),
                    generation,
                    ready_since,
                    ids: ids.clone(),
                    text: text.clone(),
                };
                t.deliveries.retain(|d| d.recipient != recipient);
                t.deliveries.push(delivery);
                let team_id = t.id.clone();
                *team(s, project, id)? = t;
                return Ok(Some(ReservedDelivery {
                    team_id,
                    recipient,
                    session_id: r.id.clone(),
                    generation,
                    ids,
                    text,
                }));
            }
            *team(s, project, id)? = t;
            Ok(None)
        })?;
        let Some(reserved) = reserved else {
            break;
        };
        attempted.insert(reserved.recipient.clone());
        let viewer = format!("chat-team-{}", reserved.team_id);
        let claimed = call(Request::Claim {
            id: reserved.session_id.clone(),
            viewer: viewer.clone(),
            claim: true,
        });
        enum Outcome {
            ClaimFailed(anyhow::Error),
            Prompt(Result<serde_json::Value>),
        }
        let outcome = match claimed {
            Ok(_) => {
                let prompt = call(Request::Prompt {
                    id: reserved.session_id.clone(),
                    viewer: viewer.clone(),
                    generation: reserved.generation,
                    text: reserved.text,
                    force: false,
                });
                let _ = call(Request::Detach {
                    id: reserved.session_id.clone(),
                    viewer,
                });
                Outcome::Prompt(prompt)
            }
            Err(e) => Outcome::ClaimFailed(e),
        };
        modify(root, |s| {
            let Ok(t) = team(s, project, id) else {
                return Ok(());
            };
            match outcome {
                Outcome::ClaimFailed(e) => {
                    let mut any = false;
                    for m in &mut t.messages {
                        if m.state == DeliveryState::Sending && reserved.ids.contains(&m.id) {
                            m.state = DeliveryState::Pending;
                            any = true;
                        }
                    }
                    if any {
                        t.deliveries.retain(|d| {
                            !(d.recipient == reserved.recipient && d.ids == reserved.ids)
                        });
                        t.error = Some(e.to_string());
                    }
                }
                Outcome::Prompt(result) => {
                    let mut settled = Vec::new();
                    for m in &mut t.messages {
                        if m.state == DeliveryState::Sending && reserved.ids.contains(&m.id) {
                            m.state = match &result {
                                Ok(_) => DeliveryState::Delivered,
                                Err(error) if error.is::<DeliveryRefused>() => {
                                    DeliveryState::Pending
                                }
                                Err(_) => DeliveryState::Uncertain,
                            };
                            settled.push(m.id.clone());
                        }
                    }
                    if result.is_ok() && reserved.recipient == LEAD_RECIPIENT && !settled.is_empty()
                    {
                        record_lead_deliveries(t, &settled);
                    }
                    if let Err(e) = result
                        && !e.is::<DeliveryRefused>()
                        && !settled.is_empty()
                    {
                        t.error = Some(format!(
                            "Delivery unconfirmed: {e}. Inspect the recipient’s terminal in Sessions, then resolve delivery inline in Chat."
                        ));
                    }
                }
            }
            Ok(())
        })?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pty::{SessionSpec, Snapshot};
    use crate::status::{AgentReport, AgentState, SessionStatus};

    #[test]
    fn persisted_chat_workflows_and_owners_round_trip_with_existing_wire_values() {
        let actions = [
            "startAgent",
            "startTask",
            "startPlan",
            "startBuild",
            "startReview",
            "startFix",
            "startMerge",
            "startCouncilReview",
            "startAuto",
            "pauseAuto",
            "resumeAuto",
            "setAutoStage",
            "skipAutoStage",
            "retryAuto",
            "scheduleAutoResume",
            "cancelAutoResume",
            "setAutoUsageResume",
            "createWorktree",
            "stopAuto",
            "closeAgent",
            "setWorktreeCleanup",
        ];
        let states = [
            "queued",
            "waiting",
            "starting",
            "held",
            "running",
            "completed",
            "uncertain",
            "failed",
            "needsUser",
        ];
        let requests: Vec<_> = actions
            .into_iter()
            .zip(states.into_iter().cycle())
            .map(|(action, state)| {
                serde_json::json!({
                    "id": action, "action": action, "state": state, "settings": {}, "result": null,
                    "council": null, "councilRun": null
                })
            })
            .collect();
        let saved = serde_json::json!({
            "teams": [{
                "id": "team", "projectId": "p", "task": null, "target": "/repo",
                "lead": {
                    "sessionId": "lead-session", "generation": 1, "conversation": null,
                    "preset": {"id": "codex", "name": "Codex", "kind": "agent", "command": "codex"}
                },
                "state": "running", "workers": [], "limit": 1, "rounds": [], "requests": requests,
                "checkpoint": {"goal": "", "constraints": "", "decisions": "", "remaining": "", "validation": ""},
                "messages": [], "deliveries": [], "recovery": false
            }],
            "owners": [
                {"projectId": "p", "target": "/repo", "kind": "chat", "id": "team"},
                {"projectId": "p", "target": "/other", "kind": "auto", "id": "run"}
            ],
            "runs": []
        });
        let store: Store = serde_json::from_value(saved.clone()).unwrap();
        assert_eq!(
            store.teams[0].requests[0].action,
            WorkflowAction::StartAgent
        );
        assert_eq!(store.teams[0].requests[0].state, WorkflowState::Queued);
        assert_eq!(store.owners[0].kind, OwnerKind::Chat);
        let resaved = serde_json::to_value(store).unwrap();
        assert_eq!(
            resaved["teams"][0]["requests"],
            saved["teams"][0]["requests"]
        );
        assert_eq!(resaved["owners"], saved["owners"]);
        // Another build's values still load instead of making the whole store unreadable.
        let mut newer = saved;
        newer["teams"][0]["requests"][0]["action"] = "startSomethingNew".into();
        newer["teams"][0]["requests"][1]["state"] = "somethingNew".into();
        newer["owners"][0]["kind"] = "somethingNew".into();
        let store: Store = serde_json::from_value(newer).unwrap();
        assert_eq!(store.teams[0].requests[0].action, WorkflowAction::Unknown);
        assert_eq!(store.teams[0].requests[1].state, WorkflowState::Unknown);
        assert_eq!(store.owners[0].kind, OwnerKind::Unknown);
    }

    struct Fixture {
        dir: PathBuf,
        project: Project,
        lead: Record,
        team: Team,
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }
    fn preset() -> TerminalSpec {
        serde_json::from_value(serde_json::json!({"id":"codex", "name":"Codex", "kind":"agent", "command":"codex", "adapter":"codex"})).unwrap()
    }
    fn session(root: &Path, sid: &str) -> Record {
        Record {
            id: sid.into(),
            metadata: serde_json::from_value(serde_json::json!({"projectId":"p", "projectName":"P", "projectRoot":root, "componentId":"@task", "terminalId":sid, "name":"Codex", "kind":"agent", "adapter":"codex"})).unwrap(),
            spec: SessionSpec { stop_command: String::new(), purpose: crate::pty::LaunchPurpose::Ordinary, briefing_inlined: false, id: sid.into(), command: "codex".into(), resume_command: None, rerun_on_resume: false, owns_briefing: false, exclusive_cwd: false, manual: false, merge_source: None, cwd: root.into(), env: BTreeMap::new(), ready_when: String::new(), service: false, notice: None, dirs: vec![] },
            snapshot: Some(Snapshot { chat_startup: None, launch_directory: None, truncated: false, data: vec![], end: 0, generation: 1, running: true, exit_code: None, started_ms: 1, exited_ms: None,
                status: SessionStatus { agent: Some(AgentReport { state: AgentState::Idle, since_ms: 10, message: None, prompt: None, provider: Some(crate::adapters::Adapter::Codex), conversation_id: Some("c1".into()), turn_id: Some("turn1".into()), authoritative: true, approval_pending: false, questions: None, limit_stopped_ms: None, background_work: false }), ..Default::default() }, activity: vec![], progress: vec![], replies: vec![], last_reply: None, notice: None }),
            history: vec![], launch_command: String::new(), restart_context: None, briefing_backup: None, role_briefed: false, interrupted: false, request_ids: vec!["lead-request".into()], handed_to: None, conversation_briefing: None,
        }
    }
    impl Fixture {
        fn new() -> Self {
            let mut fixture = Self::new_without_sub_builders();
            fixture.team =
                fixture.set_worker_roles(BTreeMap::from([(WORKER_ROLE.into(), vec![preset().id])]));
            fixture
        }
        fn new_without_sub_builders() -> Self {
            let dir = std::env::temp_dir().join(format!("patchbay-team-{}", new_id()));
            std::fs::create_dir_all(&dir).unwrap();
            run(git(&dir).args(["init", "-b", "main"])).unwrap();
            run(git(&dir).args(["config", "user.email", "test@example.invalid"])).unwrap();
            run(git(&dir).args(["config", "user.name", "Test"])).unwrap();
            std::fs::write(dir.join("base"), "base").unwrap();
            run(git(&dir).args(["add", "."])).unwrap();
            run(git(&dir).args(["commit", "-m", "Initial"])).unwrap();
            let dir = dir.canonicalize().unwrap();
            let project: Project = serde_json::from_value(serde_json::json!({"name":"P", "root":dir, "components":[], "links":[], "groups":[], "schemaVersion":4})).unwrap();
            let lead = session(&dir, "lead-session");
            let seed = Initialize {
                task: None,
                session_id: lead.id.clone(),
                preset: preset(),
                paused: false,
                checkpoint: Checkpoint {
                    goal: "Build feature".into(),
                    constraints: "Keep local edits".into(),
                    ..Default::default()
                },
                read_only_lead: false,
            };
            let team = initialize(&dir, "p", &dir, seed, std::slice::from_ref(&lead)).unwrap();
            Self {
                dir,
                project,
                lead,
                team,
            }
        }
        fn set_worker_roles(&self, roles: BTreeMap<String, Vec<String>>) -> Team {
            control(
                &self.dir,
                "p",
                &self.team.id,
                Control::Catalog {
                    models: BTreeMap::new(),
                    presets: vec![preset()],
                    roles,
                    council: CouncilSettings::default(),
                    auto_worktree_cleanup: false,
                    auto_catalog: serde_json::Value::Null,
                    read_only_lead: None,
                },
                std::slice::from_ref(&self.lead),
            )
            .unwrap()
        }
        fn auth(&self) -> LaunchContext {
            LaunchContext {
                generation: self.lead.snapshot.as_ref().map(|s| s.generation),
                project_id: "p".into(),
                task: None,
                agent_session: self.lead.id.clone(),
                role: Role::Component,
            }
        }
        fn cmd(&self, c: Command) -> Result<Team> {
            command(
                &self.dir,
                &self.project,
                &self.auth(),
                std::slice::from_ref(&self.lead),
                c,
            )
        }
        fn delegate(&self, assignments: Vec<AssignmentDraft>) -> Run {
            self.cmd(Command::Delegate {
                id: "round1".into(),
                assignments,
            })
            .unwrap();
            super::super::read(&self.dir, "p", "round1").unwrap()
        }
        fn launch(&self, id: &str) -> (Run, Record) {
            let mut worker = None;
            let r = super::super::launch(&self.dir, "p", "round1", id, &self.project, |l| {
                let sid =
                    crate::model::task_session_id("p", l.scope, &l.terminal.id, l.task.as_deref());
                let mut record = session(&l.spec.cwd, &sid);
                record.metadata.component_id = WORKER_SCOPE.into();
                record.metadata.task = l.task;
                record.request_ids = vec![l.request_id];
                record.spec = l.spec;
                if let Some(path) = context::owned_briefing(&record.spec) {
                    context::remove_owned_briefing_file(&path);
                }
                worker = Some(record);
                Ok(sid)
            })
            .unwrap();
            (r, worker.unwrap())
        }
        fn worker_cmd(&self, worker: &Record, c: Command) -> Result<Team> {
            let launch = LaunchContext {
                generation: worker.snapshot.as_ref().map(|s| s.generation),
                project_id: "p".into(),
                task: worker.metadata.task.clone(),
                agent_session: worker.id.clone(),
                role: Role::Worker,
            };
            command(
                &self.dir,
                &self.project,
                &launch,
                &[self.lead.clone(), worker.clone()],
                c,
            )
        }
        fn state(&self) -> Team {
            list(&self.dir, "p").unwrap().remove(0)
        }
        fn send(&self, id: &str, text: &str) {
            self.cmd(Command::Send {
                id: id.into(),
                to: "lead".into(),
                text: text.into(),
            })
            .unwrap();
        }
    }
    fn archive_fixture() -> Fixture {
        let f = Fixture::new();
        let a = || assignment("inspect", ResultKind::Report, &[]);
        f.delegate(vec![a()]);
        let path = file(&f.dir).unwrap();
        let archive_path = path.with_file_name("orchestration-archive.jsonl");
        fs::write(&archive_path, b"{\"kind\":").unwrap();
        modify(&f.dir, |s| {
            let t = &mut s.teams[0];
            s.runs[0].state = State::Complete;
            for i in 2..=26 {
                let mut run = s.runs[0].clone();
                run.id = format!("round{i}");
                run.jobs[0].id = format!("job{i}");
                t.rounds.push(run.id.clone());
                s.runs.push(run);
            }
            for i in 0..260 {
                let id = if i == 4 {
                    "note-auto-pinned".to_string()
                } else {
                    format!("msg{i}")
                };
                let (to, text) = if i == 5 {
                    ("lead", LEAD_CONTRACT_MARKER)
                } else if i == 6 {
                    ("worker", LEAD_CONTRACT_MARKER)
                } else {
                    ("lead", "hello")
                };
                let assigned = (i == 7).then(|| s.runs[0].jobs[0].id.clone());
                append(t, id, "from", to, assigned, text.into())?;
                t.messages.last_mut().unwrap().state = match i {
                    1 => DeliveryState::Uncertain,
                    2 => DeliveryState::Pending,
                    3 => DeliveryState::Sending,
                    _ => DeliveryState::Delivered,
                };
            }
            Ok(())
        })
        .unwrap();
        f
    }

    #[test]
    fn expiry_protects_open_work_and_recovery_messages() {
        let f = Fixture::new();
        f.delegate(vec![assignment("worker", ResultKind::Report, &[])]);
        modify(&f.dir, |s| {
            let t = &mut s.teams[0];
            t.pending_handoff = Some(PendingHandoff {
                message_id: "handoff".into(),
                record: HandoffRecord {
                    conversation: None,
                    generation: 1,
                    hash: "hash".into(),
                    compaction_ms: None,
                },
            });
            t.information_requests.push(InformationRequest {
                id: "q".into(),
                recipient: "other".into(),
                generation: 1,
                question: "?".into(),
                response: None,
                error: None,
                task: None,
                created_ms: None,
            });
            for id in [
                "from", "to", "assigned", "handoff", "ask-q", "old", "recent", "future", "last",
            ] {
                append(
                    t,
                    id.into(),
                    if id == "from" { "worker" } else { "lead" },
                    if id == "to" { "worker" } else { "other" },
                    (id == "assigned").then(|| "worker".into()),
                    "hello".into(),
                )?;
                let m = t.messages.last_mut().unwrap();
                m.state = DeliveryState::Delivered;
                m.settled_ms = Some(match id {
                    "recent" => 95,
                    "future" => 101,
                    _ => 1,
                });
            }
            archive::expire(&f.dir, s, "p", 10, 100, &|_| false)
        })
        .unwrap();
        assert_eq!(
            f.state()
                .messages
                .iter()
                .map(|m| m.id.as_str())
                .collect::<Vec<_>>(),
            [
                "from", "to", "assigned", "handoff", "ask-q", "recent", "future", "last"
            ]
        );
    }

    #[test]
    fn expiry_grants_legacy_history_a_full_period_and_preserves_duplicate_checks() {
        let f = archive_fixture();
        let path = file(&f.dir).unwrap();
        let archive_path = path.with_file_name(archive::ARCHIVE);
        modify(&f.dir, |s| {
            s.runs[0].jobs[0].outputs.push("report.md".into());
            archive::compact(&f.dir, s, "p", &[])
        })
        .unwrap();
        // Simulate a pre-retention archive, including the torn first line.
        let mut legacy = String::new();
        for line in fs::read_to_string(&archive_path).unwrap().lines() {
            if let Ok(mut item) = serde_json::from_str::<serde_json::Value>(line) {
                item.as_object_mut().unwrap().remove("archived_ms");
                if let Some(m) = item["message"].as_object_mut() {
                    m.remove("settledMs");
                }
                legacy.push_str(&item.to_string());
            } else {
                legacy.push_str(line);
            }
            legacy.push('\n');
        }
        fs::write(&archive_path, &legacy).unwrap();
        let original = fs::read(&path).unwrap();
        assert_eq!(
            super::super::preview_history(&f.dir, "p", u64::MAX, &|_| false).unwrap(),
            super::super::HistoryPreview::default()
        );
        assert_eq!(fs::read(&path).unwrap(), original);
        assert_eq!(fs::read_to_string(&archive_path).unwrap(), legacy);
        modify(&f.dir, |s| {
            for m in &mut s.teams[0].messages {
                m.settled_ms = None;
            }
            archive::expire(&f.dir, s, "p", 10, 100, &|_| false)
        })
        .unwrap();
        let cleanup = |now| {
            modify(&f.dir, |s| {
                archive::expire(&f.dir, s, "p", 10, now, &|id| {
                    matches!(id, "round2" | "job3")
                })
            })
            .unwrap()
        };
        cleanup(110);
        let before = fs::read(&path).unwrap();
        let archive_before = fs::read(&archive_path).unwrap();
        let preview = |now| {
            archive::preview(&f.dir, &load(&f.dir).unwrap(), "p", 10, now, &|id| {
                matches!(id, "round2" | "job3")
            })
            .unwrap()
        };
        assert_eq!(preview(110), super::super::HistoryPreview::default());
        let expected = preview(111);
        assert_eq!(fs::read(&path).unwrap(), before);
        assert_eq!(fs::read(&archive_path).unwrap(), archive_before);
        assert_eq!(f.state().messages.len(), 205);
        assert!(fs::read_to_string(&archive_path).unwrap().contains("hello"));
        assert!(super::super::find(&f.dir, "p", "round1").unwrap().is_some());
        cleanup(111);
        let after = fs::read(&path).unwrap();
        let lines = fs::read_to_string(&archive_path).unwrap();
        assert!(lines.starts_with("{\"kind\":\n"));
        assert!(!lines.contains("hello"));
        let removed = |kind: &str| lines.matches(&format!("{{\"kind\":\"{kind}\"")).count();
        assert!(expected.messages > 0 && expected.runs > 0);
        assert_eq!(expected.messages, removed("removedMessage"));
        assert_eq!(expected.runs, removed("removedRun"));
        cleanup(112);
        assert_eq!(fs::read_to_string(&archive_path).unwrap(), lines);
        assert_eq!(fs::read(&path).unwrap(), after);
        fs::write(&path, before).unwrap();
        assert_eq!(f.state().messages.len(), 205);
        fs::write(&path, &after).unwrap();
        for rebuild in [false, true] {
            if rebuild {
                let mut doc: serde_json::Value = serde_json::from_slice(&after).unwrap();
                doc.as_object_mut().unwrap().remove("ledger");
                fs::write(&path, doc.to_string()).unwrap();
            }
            let mut t = f.state();
            assert_eq!(
                t.messages.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(),
                ["msg1", "msg2", "msg3", "note-auto-pinned", "msg5", "msg259"]
            );
            for id in ["msg0", "msg200"] {
                append(&mut t, id.into(), "from", "lead", None, "hello".into()).unwrap();
                assert_eq!(t.messages.len(), 6);
                assert!(append(&mut t, id.into(), "from", "lead", None, "changed".into()).is_err());
            }
            assert!(super::super::find(&f.dir, "p", "round1").unwrap().is_none());
            assert!(
                super::super::recorded_outputs(&f.dir, "p")
                    .unwrap()
                    .iter()
                    .any(|path| path == "report.md")
            );
            for id in ["round2", "round3"] {
                assert!(super::super::find(&f.dir, "p", id).unwrap().is_some());
            }
            let delegate = |id: &str| {
                f.cmd(Command::Delegate {
                    id: id.into(),
                    assignments: vec![assignment("inspect", ResultKind::Report, &[])],
                })
                .unwrap_err()
            };
            assert!(delegate("round1").is::<archive::Removed>());
            assert!(delegate("another").to_string().contains("unique"));
            let draft = Draft {
                auto: None,
                id: "round1".into(),
                kind: Kind::Scan,
                goal: "goal".into(),
                components: vec![],
                task: None,
                presets: vec![preset()],
                coordinator: None,
            };
            assert!(
                super::super::create(&f.project, "p", draft)
                    .unwrap_err()
                    .is::<archive::Removed>()
            );
        }
    }

    #[test]
    fn expiry_keeps_archived_quick_task_runs_for_active_chat() {
        let f = Fixture::new();
        f.delegate(vec![assignment("active-task", ResultKind::Task, &[])]);
        let path = file(&f.dir).unwrap();
        let archive_path = path.with_file_name(archive::ARCHIVE);
        let task_request = |id: &str, chat_id: &str| WorkflowRequest {
            id: id.into(),
            action: WorkflowAction::StartTask,
            settings: serde_json::json!({"instructions": "Report"}),
            state: WorkflowState::Completed,
            result: None,
            council: None,
            council_run: None,
            follow: None,
            chat_id: Some(chat_id.into()),
            chat_title: None,
            created_ms: Some(1),
        };
        modify(&f.dir, |s| {
            let t = &mut s.teams[0];
            t.active_chat = Some("chat-a".into());
            t.requests.push(task_request("active-task", "chat-a"));
            t.requests.push(task_request("other-task", "chat-b"));
            t.requests.push(task_request("empty-task", "chat-a"));
            let mut base = s.runs[0].clone();
            base.state = State::Complete;
            base.jobs[0].state = JobState::Complete;
            base.jobs[0].result_kind = ResultKind::Task;
            base.jobs[0].summary = Some("Saved report".into());
            base.jobs[0].outputs = vec!["out.md".into()];
            let mut other = base.clone();
            other.id = "other-round".into();
            other.jobs[0].id = "other-task".into();
            let mut empty = base.clone();
            empty.id = "empty-round".into();
            empty.jobs[0].id = "empty-task".into();
            empty.jobs[0].summary = Some("   ".into());
            empty.jobs[0].outputs.clear();
            let mut runs = vec![base, other, empty];
            for i in 4..=26 {
                let mut filler = runs[0].clone();
                filler.id = format!("filler-{i}");
                filler.jobs[0].id = format!("filler-job-{i}");
                filler.jobs[0].result_kind = ResultKind::Report;
                runs.push(filler);
            }
            s.runs = runs;
            t.rounds = s.runs.iter().map(|r| r.id.clone()).collect();
            archive::compact(&f.dir, s, "p", &[])
        })
        .unwrap();
        let active_round = modify(&f.dir, |s| {
            let active_round = s.teams[0].rounds[0].clone();
            archive::expire(&f.dir, s, "p", 10, 100, &|_| false)?;
            let now = now_ms();
            // Backdate archived_ms by replacing timestamps in the archive with 1.
            let text = fs::read_to_string(&archive_path)?;
            let aged = text
                .lines()
                .map(|line| {
                    let mut v: serde_json::Value = serde_json::from_str(line).unwrap();
                    if v.get("archived_ms").is_some() {
                        v["archived_ms"] = serde_json::json!(1);
                    }
                    v.to_string()
                })
                .collect::<Vec<_>>()
                .join("\n")
                + "\n";
            fs::write(&archive_path, aged)?;
            archive::expire(&f.dir, s, "p", 10, now, &|_| false)?;
            Ok(active_round)
        })
        .unwrap();
        assert!(
            super::super::find(&f.dir, "p", &active_round)
                .unwrap()
                .is_some()
        );
        assert!(
            super::super::find(&f.dir, "p", "other-round")
                .unwrap()
                .is_none()
        );
        assert!(
            super::super::find(&f.dir, "p", "empty-round")
                .unwrap()
                .is_none()
        );
        // Once the team switches away (e.g., New chat), the archived task run can expire.
        modify(&f.dir, |s| {
            s.teams[0].active_chat = None;
            archive::expire(&f.dir, s, "p", 10, now_ms(), &|_| false)
        })
        .unwrap();
        assert!(
            super::super::find(&f.dir, "p", &active_round)
                .unwrap()
                .is_none()
        );
    }

    #[test]
    fn expiry_keeps_last_delivered_message_when_pending_handoff_is_dropped() {
        let f = Fixture::new();
        modify(&f.dir, |s| {
            let t = &mut s.teams[0];
            t.recovery = false;
            append(t, "msg-1".into(), "user", LEAD_RECIPIENT, None, "hi".into())?;
            note_updated_role(t)?;
            for m in &mut t.messages {
                m.state = DeliveryState::Delivered;
                m.settled_ms = Some(1);
            }
            append(
                t,
                "handoff-pending".into(),
                "patchbay",
                LEAD_RECIPIENT,
                None,
                format!("{HANDOFF_HEADING}\nResume state."),
            )?;
            archive::expire(&f.dir, s, "p", 10, 100, &|_| false)?;
            let t = &mut s.teams[0];
            assert_eq!(
                t.messages.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(),
                ["role-update-2", "handoff-pending"]
            );
            drop_pending_handoffs(t);
            note_updated_role(t)?;
            assert_eq!(
                t.messages.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(),
                ["role-update-2", "role-update-3"]
            );
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn expiry_keeps_task_runs_for_shortened_unrouted_legacy_and_unreadable_chat_history() {
        let f = Fixture::new();
        f.delegate(vec![assignment("shortened-task", ResultKind::Task, &[])]);
        let path = file(&f.dir).unwrap();
        let archive_path = path.with_file_name(archive::ARCHIVE);
        let task_request = |id: &str, chat_id: Option<&str>| WorkflowRequest {
            id: id.into(),
            action: WorkflowAction::StartTask,
            settings: serde_json::json!({"instructions": "Report"}),
            state: WorkflowState::Completed,
            result: None,
            council: None,
            council_run: None,
            follow: None,
            chat_id: chat_id.map(str::to_owned),
            chat_title: None,
            created_ms: Some(1),
        };
        let make_run = |base: &Run, round: &str, job: &str| {
            let mut run = base.clone();
            run.id = round.into();
            run.jobs[0].id = job.into();
            run
        };
        modify(&f.dir, |s| {
            let t = &mut s.teams[0];
            t.active_chat = Some("chat-a".into());
            t.requests
                .push(task_request("shortened-task", Some("chat-b")));
            t.requests
                .push(task_request("unrouted-task", Some("chat-b")));
            t.requests.push(task_request("routed-task", Some("chat-b")));
            t.requests
                .push(task_request("deleted-chat-task", Some("deleted-chat")));
            t.requests.push(task_request("legacy-task", None));
            let mut base = s.runs[0].clone();
            base.state = State::Complete;
            base.jobs[0].state = JobState::Complete;
            base.jobs[0].result_kind = ResultKind::Task;
            base.jobs[0].summary = Some("Full report text".into());
            base.jobs[0].outputs = vec!["out.md".into()];
            let mut runs = vec![
                make_run(&base, "shortened-round", "shortened-task"),
                make_run(&base, "unrouted-round", "unrouted-task"),
                make_run(&base, "routed-round", "routed-task"),
                make_run(&base, "deleted-chat-round", "deleted-chat-task"),
                make_run(&base, "legacy-round", "legacy-task"),
            ];
            for i in 6..=26 {
                let mut filler = make_run(&base, &format!("filler-{i}"), &format!("filler-j-{i}"));
                filler.jobs[0].result_kind = ResultKind::Report;
                runs.push(filler);
            }
            s.runs = runs;
            t.rounds = s.runs.iter().map(|r| r.id.clone()).collect();
            archive::compact(&f.dir, s, "p", &[])
        })
        .unwrap();
        let history = serde_json::json!({
            "version": 1,
            "chats": [{
                "id": "chat-b",
                "createdMs": 1,
                "updatedMs": 2,
                "archivedFor": ["task:shortened-task", "task:routed-task"],
                "entries": [
                    {
                        "id": "files:shortened-task",
                        "kind": "files",
                        "stage": "build",
                        "atMs": 2,
                        "taskId": "shortened-task",
                        "paths": ["out.md"],
                        "summary": "Excerpt\n\n[Report shortened]",
                        "shortened": true
                    },
                    {
                        "id": "files:routed-task",
                        "kind": "files",
                        "stage": "build",
                        "atMs": 2,
                        "taskId": "routed-task",
                        "paths": ["out.md"],
                        "summary": "Full report text"
                    }
                ]
            }]
        });
        crate::chat_history::write(&f.dir, "p", &history, "").unwrap();
        let age_archive = || {
            let text = fs::read_to_string(&archive_path).unwrap();
            let aged = text
                .lines()
                .map(|line| {
                    let mut v: serde_json::Value = serde_json::from_str(line).unwrap();
                    if v.get("archived_ms").is_some() {
                        v["archived_ms"] = serde_json::json!(1);
                    }
                    v.to_string()
                })
                .collect::<Vec<_>>()
                .join("\n")
                + "\n";
            fs::write(&archive_path, aged).unwrap();
        };
        age_archive();
        modify(&f.dir, |s| {
            archive::expire(&f.dir, s, "p", 10, now_ms(), &|_| false)
        })
        .unwrap();
        assert!(
            super::super::find(&f.dir, "p", "shortened-round")
                .unwrap()
                .is_some()
        );
        assert!(
            super::super::find(&f.dir, "p", "unrouted-round")
                .unwrap()
                .is_some()
        );
        assert!(
            super::super::find(&f.dir, "p", "legacy-round")
                .unwrap()
                .is_some()
        );
        assert!(
            super::super::find(&f.dir, "p", "routed-round")
                .unwrap()
                .is_none()
        );
        assert!(
            super::super::find(&f.dir, "p", "deleted-chat-round")
                .unwrap()
                .is_none()
        );
        // Once chat-history.json cannot be read, remaining completed task runs are preserved.
        let history_name = crate::workspace::session_id("p", "@chats", "");
        let history_file = crate::tasks::store_dir(&f.dir)
            .unwrap()
            .join("chats")
            .join(format!("{history_name}.json"));
        fs::write(&history_file, "{not json").unwrap();
        modify(&f.dir, |s| {
            s.teams[0].active_chat = None;
            archive::expire(&f.dir, s, "p", 10, now_ms(), &|_| false)
        })
        .unwrap();
        assert!(
            super::super::find(&f.dir, "p", "unrouted-round")
                .unwrap()
                .is_some()
        );
        assert!(
            super::super::find(&f.dir, "p", "legacy-round")
                .unwrap()
                .is_some()
        );
    }

    #[test]
    fn expiry_scopes_archived_messages_to_project() {
        let f = Fixture::new();
        let path = file(&f.dir).unwrap();
        let archive_path = path.with_file_name(archive::ARCHIVE);
        let msg = |id: &str, settled_ms: Option<u64>| {
            serde_json::json!({
                "id": id,
                "sequence": 1,
                "sender": "from",
                "recipient": "lead",
                "assignment": null,
                "text": format!("body-{id}"),
                "state": "delivered",
                "settledMs": settled_ms,
                "generation": null,
                "passive": false
            })
        };
        let (p_team, other_team) = modify(&f.dir, |s| {
            let mut other = s.teams[0].clone();
            other.id = "other-team".into();
            other.project_id = "other".into();
            let p_team = crate::workspace::session_id("p", &s.teams[0].id, "archive");
            let other_team = crate::workspace::session_id("other", &other.id, "archive");
            s.teams.push(other);
            Ok((p_team, other_team))
        })
        .unwrap();
        let deleted_p = crate::workspace::session_id("p", "deleted-p", "archive");
        let deleted_other = crate::workspace::session_id("other", "deleted-other", "archive");
        let deleted_unknown = crate::workspace::session_id("unknown", "deleted-unknown", "archive");
        let lines = [
            // Legacy entry for live team in "p": should be stamped with project "p" and expired.
            serde_json::json!({"kind": "message", "team": p_team, "message": msg("p-legacy", None)}),
            // Entry for deleted team tagged with "p": should expire.
            serde_json::json!({"kind": "message", "team": deleted_p, "project": "p", "message": msg("p-deleted", Some(1))}),
            // Legacy entry for live team in sibling project "other": must stay untouched.
            serde_json::json!({"kind": "message", "team": other_team, "message": msg("other-live", None)}),
            // Entry for deleted team tagged with "other": must stay untouched.
            serde_json::json!({"kind": "message", "team": deleted_other, "project": "other", "message": msg("other-deleted", Some(1))}),
            // Legacy untagged entry for deleted team: owner unknown, must stay untouched.
            serde_json::json!({"kind": "message", "team": deleted_unknown, "message": msg("unknown-legacy", Some(1))}),
        ];
        fs::write(
            &archive_path,
            lines.iter().map(|v| format!("{v}\n")).collect::<String>(),
        )
        .unwrap();
        modify(&f.dir, |s| {
            archive::expire(&f.dir, s, "p", 10, 100, &|_| false)
        })
        .unwrap();
        let first: Vec<serde_json::Value> = fs::read_to_string(&archive_path)
            .unwrap()
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        assert_eq!(first[0]["kind"], "message");
        assert_eq!(first[0]["project"], "p");
        assert_eq!(first[0]["message"]["settledMs"], 100);
        assert_eq!(first[1]["kind"], "removedMessage");
        assert_eq!(first[2]["kind"], "message");
        assert!(first[2]["message"]["settledMs"].is_null());
        assert_eq!(first[3]["kind"], "message");
        assert_eq!(first[4]["kind"], "message");
        modify(&f.dir, |s| {
            archive::expire(&f.dir, s, "p", 10, 111, &|_| false)
        })
        .unwrap();
        let second: Vec<serde_json::Value> = fs::read_to_string(&archive_path)
            .unwrap()
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        assert_eq!(second[0]["kind"], "removedMessage");
        assert_eq!(second[1]["kind"], "removedMessage");
        assert_eq!(second[2]["kind"], "message");
        assert!(second[2]["message"]["settledMs"].is_null());
        assert_eq!(second[3]["kind"], "message");
        assert_eq!(second[4]["kind"], "message");
    }

    #[test]
    fn archive_survives_torn_lines_downgrade_and_duplicate_commands() {
        let f = archive_fixture();
        let a = || assignment("inspect", ResultKind::Report, &[]);
        let path = file(&f.dir).unwrap();
        let archive_path = path.with_file_name(archive::ARCHIVE);
        let before = fs::read(&path).unwrap();
        // A running lead sits in every Chat round's coordinator and must not block archiving.
        modify(&f.dir, |s| {
            archive::compact(&f.dir, s, "p", std::slice::from_ref(&f.lead))
        })
        .unwrap();
        let saved = fs::read(&path).unwrap();
        // Crash before hot replacement leaves the hot entries authoritative.
        fs::write(&path, before).unwrap();
        assert_eq!(f.state().messages.len(), 260);
        let mut legacy: serde_json::Value = serde_json::from_slice(&saved).unwrap();
        legacy.as_object_mut().unwrap().remove("ledger");
        fs::write(&path, serde_json::to_vec(&legacy).unwrap()).unwrap();
        let mut t = f.state();
        assert_eq!(t.messages.len(), 205);
        assert!(t.finished.rounds.contains("round1"));
        assert_eq!(t.messages[0].state, DeliveryState::Uncertain);
        assert_eq!(t.messages[1].state, DeliveryState::Pending);
        assert_eq!(t.messages[2].state, DeliveryState::Sending);
        assert_eq!(t.messages[3].id, "note-auto-pinned");
        assert_eq!(t.messages[4].recipient, "lead");
        assert_eq!(t.messages[4].text, LEAD_CONTRACT_MARKER);
        assert!(!t.messages.iter().any(|m| m.id == "msg6" || m.id == "msg7"));
        append(&mut t, "msg0".into(), "from", "lead", None, "hello".into()).unwrap();
        assert_eq!(t.messages.len(), 205);
        assert!(
            append(
                &mut t,
                "msg0".into(),
                "from",
                "lead",
                None,
                "different".into()
            )
            .is_err()
        );
        append(&mut t, "last".into(), "from", "lead", None, "new".into()).unwrap();
        assert_eq!(t.messages.last().unwrap().sequence, 261);
        assert_eq!(f.delegate(vec![a()]).id, "round1");
        assert_eq!(super::super::list(&f.dir, "p").unwrap().len(), 20);
        assert!(
            f.cmd(Command::Delegate {
                id: "another".into(),
                assignments: vec![a()]
            })
            .is_err()
        );
        // Setting the store aside keeps the archive with it, so its identities are free again.
        fs::write(&path, b"broken").unwrap();
        super::super::recover(&f.dir, crate::recovery::Choice::SetAside).unwrap();
        assert!(!archive_path.exists());
        assert!(super::super::find(&f.dir, "p", "round1").unwrap().is_none());
        let store = fs::read_dir(path.parent().unwrap()).unwrap().flatten();
        assert!(store.into_iter().any(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            name.starts_with("orchestration-archive.damaged-")
        }));
    }
    #[test]
    fn archive_keeps_unsettled_task_rounds_and_latest_regular_run_and_supports_outputs_and_stop() {
        let f = Fixture::new();
        let a = || assignment("inspect", ResultKind::Task, &[]);
        f.delegate(vec![a()]);
        let mut archived_output = String::new();
        modify(&f.dir, |s| {
            let t = &mut s.teams[0];
            s.runs[0].state = State::Complete;
            for i in 2..=27 {
                let mut run = s.runs[0].clone();
                run.id = format!("round{i}");
                run.jobs[0].id = format!("job{i}");
                if i == 3 {
                    let request = serde_json::json!({
                        "id": "job3",
                        "state": "running",
                        "action": "startTask",
                        "settings": {}
                    });
                    t.requests.push(serde_json::from_value(request).unwrap());
                } else {
                    run.jobs[0].result_kind = ResultKind::Report;
                }
                if i == 2 {
                    archived_output = "/tmp/archived-report.md".into();
                    run.jobs[0].outputs = vec![archived_output.clone()];
                }
                t.rounds.push(run.id.clone());
                s.runs.push(run);
            }
            // Regular runs: one old scan on worktree "old-wt", plus 26 builds on "busy-wt".
            let mut old_scan = s.runs[0].clone();
            old_scan.id = "old-scan".into();
            old_scan.chat_team = None;
            old_scan.coordinator = None;
            old_scan.task = Some("old-wt".into());
            old_scan.kind = Kind::Scan;
            old_scan.jobs[0].id = "old-scan-job".into();
            old_scan.jobs[0].result_kind = ResultKind::Report;
            old_scan.jobs[0].outputs = vec!["/tmp/scan-out.md".into()];
            s.runs.push(old_scan.clone());
            for i in 1..=26 {
                let mut build = old_scan.clone();
                build.id = format!("build{i}");
                build.task = Some("busy-wt".into());
                build.kind = Kind::Implementation;
                build.jobs[0].id = format!("build-job{i}");
                build.jobs[0].outputs = if i == 1 {
                    vec!["/tmp/archived-build.md".into()]
                } else {
                    vec![]
                };
                s.runs.push(build);
            }
            Ok(())
        })
        .unwrap();
        modify(&f.dir, |s| {
            archive::compact(&f.dir, s, "p", std::slice::from_ref(&f.lead))
        })
        .unwrap();
        let hot = super::super::list(&f.dir, "p").unwrap();
        assert!(hot.iter().any(|r| r.id == "round3"));
        let tasks = super::super::archived_task_runs(&f.dir, "p").unwrap();
        assert_eq!(tasks.len(), 1);
        assert_eq!(tasks[0].id, "round1");
        assert_eq!(f.delegate(vec![a()]).id, "round1");
        assert!(hot.iter().any(|r| r.id == "old-scan"));
        assert!(!hot.iter().any(|r| r.id == "round2"));
        assert!(!hot.iter().any(|r| r.id == "build1"));
        let outputs = super::super::recorded_outputs(&f.dir, "p").unwrap();
        assert!(outputs.contains(&archived_output));
        assert!(outputs.contains(&"/tmp/archived-build.md".to_string()));
        let stopped =
            super::super::control(&f.dir, "p", "build1", super::super::Control::Stop).unwrap();
        assert_eq!(stopped.id, "build1");
        assert_eq!(stopped.state, State::Complete);
        let paused =
            super::super::control(&f.dir, "p", "build1", super::super::Control::Pause).unwrap();
        assert_eq!(paused.state, State::Complete);
        let resumed =
            super::super::control(&f.dir, "p", "build1", super::super::Control::Resume).unwrap();
        assert_eq!(resumed.state, State::Complete);
        // Ledger indexes archived outputs, so recorded_outputs does not need to re-parse the archive.
        let archive_path = super::super::file(&f.dir)
            .unwrap()
            .with_file_name(archive::ARCHIVE);
        fs::write(&archive_path, b"corrupt-after-indexing").unwrap();
        let indexed_outputs = super::super::recorded_outputs(&f.dir, "p").unwrap();
        assert!(indexed_outputs.contains(&archived_output));
        assert!(indexed_outputs.contains(&"/tmp/archived-build.md".to_string()));
    }
    #[test]
    fn find_without_store_does_not_create_lock_file() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        fs::create_dir_all(&dir).unwrap();
        run(git(&dir).args(["init", "-b", "main"])).unwrap();
        let lock = super::super::file(&dir)
            .unwrap()
            .with_file_name("orchestration.lock");
        assert!(super::super::find(&dir, "p", "missing").unwrap().is_none());
        assert!(
            super::super::archived_task_runs(&dir, "p")
                .unwrap()
                .is_empty()
        );
        assert!(!lock.exists());
        fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn archived_controls_and_legacy_ledger_outputs_rebuild() {
        let f = Fixture::new();
        let a = || assignment("inspect", ResultKind::Report, &[]);
        f.delegate(vec![a()]);
        modify(&f.dir, |s| {
            let base = s.runs[0].clone();
            s.runs.clear();
            for i in 1..=26 {
                let mut scan = base.clone();
                scan.id = format!("scan{i}");
                scan.chat_team = None;
                scan.coordinator = None;
                scan.task = Some("wt".into());
                scan.kind = Kind::Scan;
                scan.source_revision = super::super::source_revision(&scan).unwrap();
                scan.state = if i == 2 {
                    State::Stopped
                } else {
                    State::Complete
                };
                scan.jobs[0].id = format!("scan-job{i}");
                scan.jobs[0].report = Some(super::super::ScanReport {
                    references: vec![],
                    findings: if i == 1 {
                        "findings".into()
                    } else {
                        String::new()
                    },
                    uncertainties: String::new(),
                    suggested_work: String::new(),
                });
                scan.jobs[0].outputs = if i == 1 {
                    vec!["/tmp/legacy-scan-out.md".into()]
                } else {
                    vec![]
                };
                s.runs.push(scan);
            }
            Ok(())
        })
        .unwrap();
        modify(&f.dir, |s| archive::compact(&f.dir, s, "p", &[])).unwrap();
        // Stopped archived run rejects Pause/Resume/ContinueScan.
        for ctrl in [
            super::super::Control::Pause,
            super::super::Control::Resume,
            super::super::Control::ContinueScan,
        ] {
            let err = super::super::control(&f.dir, "p", "scan2", ctrl).unwrap_err();
            assert!(err.to_string().contains("This run was stopped"), "{err}");
        }
        // Complete archived scan accepts ContinueScan when source_revision matches.
        let continued =
            super::super::control(&f.dir, "p", "scan1", super::super::Control::ContinueScan)
                .unwrap();
        assert_eq!(continued.id, "scan1");
        assert_eq!(continued.state, State::Complete);
        // Simulate a legacy ledger JSON written without the `outputs` field.
        let store_path = super::super::file(&f.dir).unwrap();
        let mut raw: serde_json::Value =
            serde_json::from_slice(&fs::read(&store_path).unwrap()).unwrap();
        raw["ledger"].as_object_mut().unwrap().remove("outputs");
        fs::write(&store_path, serde_json::to_vec(&raw).unwrap()).unwrap();
        let outputs = super::super::recorded_outputs(&f.dir, "p").unwrap();
        assert!(outputs.contains(&"/tmp/legacy-scan-out.md".to_string()));
        // Persisting via modify saves the rebuilt outputs index.
        modify(&f.dir, |_| Ok(())).unwrap();
        let after: serde_json::Value =
            serde_json::from_slice(&fs::read(&store_path).unwrap()).unwrap();
        assert!(after["ledger"].get("outputs").is_some());
    }
    #[test]
    fn polling_ignores_output_but_observes_status_and_unsettled_work() {
        let f = Fixture::new();
        let mut records = vec![f.lead.clone()];
        let key = poll::records_key(&records, "p").unwrap();
        records[0].snapshot.as_mut().unwrap().end += 1;
        assert_eq!(key, poll::records_key(&records, "p").unwrap());
        records[0].snapshot.as_mut().unwrap().running = false;
        assert_ne!(key, poll::records_key(&records, "p").unwrap());
        let mut run = f.delegate(vec![assignment("inspect", ResultKind::Report, &[])]);
        for state in [
            JobState::Launching,
            JobState::Integrating,
            JobState::Running,
        ] {
            run.jobs[0].state = state;
            assert!(!poll::settled_for_polling(
                &[],
                std::slice::from_ref(&run),
                &records,
                u64::MAX
            ));
        }
        // Listed as running, but launched after the sessions were sampled.
        let mut listed = f.lead.clone();
        listed.request_ids.push(run.jobs[0].request_id.clone());
        run.jobs[0].state = JobState::Running;
        run.jobs[0].session_id = Some(listed.id.clone());
        run.jobs[0].launched_ms = 10;
        for (sampled_ms, settled) in [(9, false), (10, true)] {
            assert_eq!(
                poll::settled_for_polling(
                    &[],
                    std::slice::from_ref(&run),
                    std::slice::from_ref(&listed),
                    sampled_ms
                ),
                settled
            );
        }
        let path = file(&f.dir).unwrap().with_file_name("stamp");
        let stamp = |text: &str| {
            fs::write(&path, text).unwrap();
            poll::content_stamp(&path).unwrap()
        };
        assert_ne!(stamp("queued"), stamp("failed"));
        let mut teams = vec![f.team.clone()];
        assert!(poll::settled_for_polling(&teams, &[], &records, u64::MAX));
        append(
            &mut teams[0],
            "test".into(),
            "lead",
            "lead",
            None,
            "test".into(),
        )
        .unwrap();
        assert!(!poll::settled_for_polling(&teams, &[], &records, u64::MAX));
        teams[0].messages[0].state = DeliveryState::Sending;
        assert!(!poll::settled_for_polling(&teams, &[], &records, u64::MAX));
        teams[0].messages[0].state = DeliveryState::Delivered;
        teams[0].recovery = true;
        assert!(!poll::settled_for_polling(
            &teams,
            &[],
            std::slice::from_ref(&f.lead),
            u64::MAX
        ));
    }
    fn assignment(id: &str, kind: ResultKind, deps: &[&str]) -> AssignmentDraft {
        AssignmentDraft {
            paths: vec![],
            id: id.into(),
            instructions: format!("Do {id}"),
            components: vec![],
            dependencies: deps.iter().map(|s| (*s).into()).collect(),
            preset: "codex".into(),
            result_kind: kind,
        }
    }
    #[test]
    fn path_reservations_allow_disjoint_work_and_cover_directories() {
        assert!(!overlaps(
            &[],
            &["src/a.rs".into()],
            &[],
            &["src/b.rs".into()]
        ));
        assert!(overlaps(&[], &["src".into()], &[], &["src/a.rs".into()]));
        assert!(overlaps(&[], &["src/App".into()], &[], &["src/app".into()]));
        assert!(overlaps(
            &[],
            &["src/App".into()],
            &[],
            &["src\\app\\index.ts".into()]
        ));
        assert!(!overlaps(
            &[],
            &["src/App".into()],
            &[],
            &["src/App2".into()]
        ));
        assert!(overlaps(&[], &[], &[], &["src/a.rs".into()]));
        assert!(validate_paths(&["../outside".into()]).is_err());
        assert!(validate_paths(&["/outside".into()]).is_err());
    }
    #[test]
    fn agreed_existing_scope_is_bound_to_its_process_generation() {
        let f = Fixture::new();
        let mut a = assignment("a", ResultKind::Code, &[]);
        a.paths = vec!["src/a.rs".into()];
        f.cmd(Command::DelegateShared {
            id: "round1".into(),
            assignments: vec![a],
            worktree: None,
        })
        .unwrap();
        let mut builder = session(&f.dir, "existing-builder");
        builder
            .snapshot
            .as_mut()
            .unwrap()
            .status
            .agent
            .as_mut()
            .unwrap()
            .state = AgentState::Working;
        command(
            &f.dir,
            &f.project,
            &f.auth(),
            &[f.lead.clone(), builder.clone()],
            Command::Coordinate {
                session: builder.id.clone(),
                components: vec![],
                paths: vec!["src/b.rs".into()],
            },
        )
        .unwrap();
        shared_launch_available(
            &f.dir,
            "p",
            "round1",
            "a",
            &[f.lead.clone(), builder.clone()],
        )
        .unwrap();
        builder.snapshot.as_mut().unwrap().generation += 1;
        assert!(
            shared_launch_available(&f.dir, "p", "round1", "a", &[f.lead.clone(), builder])
                .is_err()
        );
    }
    #[test]
    fn lead_busy_elsewhere_matches_the_frontend() {
        // Mirrored in lib/chatTeams.ts, which matches on it.
        assert_eq!(
            LEAD_BUSY_ELSEWHERE,
            "The lead is still at work in other worktrees"
        );
    }
    #[test]
    fn the_lead_cannot_scope_another_teams_lead() {
        let f = Fixture::new();
        let older = session(&f.dir, "older-lead");
        modify(&f.dir, |s| {
            let mut t = s.teams[0].clone();
            t.id = "older-team".into();
            t.task = Some("tree".into());
            t.lead.session_id = older.id.clone();
            t.scopes.clear();
            s.teams.push(t);
            Ok(())
        })
        .unwrap();
        let refused = command(
            &f.dir,
            &f.project,
            &f.auth(),
            &[f.lead.clone(), older.clone()],
            Command::Coordinate {
                session: older.id.clone(),
                components: vec![],
                paths: vec!["src/b.rs".into()],
            },
        )
        .unwrap_err();
        assert!(refused.to_string().contains("another chat team"));
    }
    #[test]
    fn delegation_is_rejected_while_sub_builders_are_off() {
        let f = Fixture::new_without_sub_builders();
        let isolated = || Command::Delegate {
            id: "round1".into(),
            assignments: vec![assignment("a", ResultKind::Report, &[])],
        };
        let shared = || Command::DelegateShared {
            id: "round2".into(),
            assignments: vec![assignment("b", ResultKind::Report, &[])],
            worktree: None,
        };
        for off in [
            BTreeMap::new(),
            BTreeMap::from([(WORKER_ROLE.into(), vec![])]),
            // A worker preset that is no longer installed is off, as in the regular flow.
            BTreeMap::from([(WORKER_ROLE.into(), vec!["uninstalled".into()])]),
        ] {
            f.set_worker_roles(off);
            for command in [isolated(), shared()] {
                let error = f.cmd(command).unwrap_err();
                assert_eq!(
                    error.to_string(),
                    "Sub-builders are off (Settings → Agent roles → Sub-builders). Use a stage such as startPlan, startBuild or startAuto, or ask the user to turn sub-builders on."
                );
            }
            assert!(f.state().rounds.is_empty());
        }

        f.set_worker_roles(BTreeMap::from([(WORKER_ROLE.into(), vec![preset().id])]));
        f.cmd(isolated()).unwrap();
        f.cmd(shared()).unwrap();
        assert_eq!(f.state().rounds, ["round1", "round2"]);

        let (_, worker) = f.launch("a");
        f.set_worker_roles(BTreeMap::new());
        f.worker_cmd(
            &worker,
            Command::Report {
                summary: "Baseline inspected".into(),
                outputs: vec![],
            },
        )
        .unwrap();
        let round = super::super::read(&f.dir, "p", "round1").unwrap();
        assert!(job_done(&round.jobs[0]));
    }

    #[test]
    fn shared_workers_preserve_dirty_worktree_and_complete_without_commits() {
        let f = Fixture::new();
        std::fs::write(f.dir.join("local"), "user edits").unwrap();
        f.cmd(Command::DelegateShared {
            id: "round1".into(),
            assignments: vec![
                assignment("a", ResultKind::Code, &[]),
                assignment("b", ResultKind::Code, &["a"]),
            ],
            worktree: None,
        })
        .unwrap();
        let (_, worker) = f.launch("a");
        assert_eq!(worker.spec.cwd, f.dir);
        assert_eq!(
            std::fs::read_to_string(f.dir.join("local")).unwrap(),
            "user edits"
        );
        f.worker_cmd(
            &worker,
            Command::Report {
                summary: "Changed feature.rs; cargo check passed".into(),
                outputs: vec![],
            },
        )
        .unwrap();
        let r = super::super::read(&f.dir, "p", "round1").unwrap();
        assert!(job_done(&r.jobs[0]));
        assert!(r.jobs[0].commit.is_none());
        let (_, second) = f.launch("b");
        assert_eq!(second.spec.cwd, f.dir);
    }
    #[test]
    fn shared_rounds_queue_overlapping_writers_until_explicit_report() {
        let f = Fixture::new();
        f.cmd(Command::DelegateShared {
            id: "round1".into(),
            assignments: vec![assignment("a", ResultKind::Code, &[])],
            worktree: None,
        })
        .unwrap();
        let (_, worker) = f.launch("a");
        f.cmd(Command::DelegateShared {
            id: "round2".into(),
            assignments: vec![assignment("b", ResultKind::Code, &[])],
            worktree: None,
        })
        .unwrap();
        let error = super::super::launch(&f.dir, "p", "round2", "b", &f.project, |_| {
            panic!("overlapping launch")
        })
        .unwrap_err();
        assert!(error.to_string().contains("Waiting for coordination"));
        let r = super::super::read(&f.dir, "p", "round2").unwrap();
        assert_eq!(r.jobs[0].state, JobState::Pending);
        f.worker_cmd(
            &worker,
            Command::Report {
                summary: "Done; checks passed".into(),
                outputs: vec![],
            },
        )
        .unwrap();
        modify(&f.dir, |s| reserve_check(s, "p", "round2", "b")).unwrap();
    }
    #[test]
    fn retries_find_the_owning_round_and_preserve_unconfirmed_launch_identity() {
        for state in [JobState::Failed, JobState::Launching] {
            let f = Fixture::new();
            f.cmd(Command::DelegateShared {
                id: "round1".into(),
                assignments: vec![assignment("a", ResultKind::Code, &[])],
                worktree: None,
            })
            .unwrap();
            let (launched, _) = f.launch("a");
            let original = &launched.jobs[0];
            modify(&f.dir, |s| {
                let r = s.runs.iter_mut().find(|r| r.id == "round1").unwrap();
                r.jobs[0].state = state;
                r.jobs[0].error = Some("Worker needs retry".into());
                r.error = Some("Worker needs retry".into());
                r.state = State::Paused;
                Ok(())
            })
            .unwrap();
            f.cmd(Command::DelegateShared {
                id: "round2".into(),
                assignments: vec![assignment("b", ResultKind::Report, &[])],
                worktree: None,
            })
            .unwrap();
            let newer =
                serde_json::to_value(super::super::read(&f.dir, "p", "round2").unwrap()).unwrap();
            control(
                &f.dir,
                "p",
                &f.team.id,
                Control::Retry {
                    assignment: "a".into(),
                    terminal: None,
                },
                std::slice::from_ref(&f.lead),
            )
            .unwrap();
            let retried = super::super::read(&f.dir, "p", "round1").unwrap();
            assert_eq!(retried.state, State::Running);
            assert!(retried.error.is_none());
            assert_eq!(retried.jobs[0].state, JobState::Pending);
            assert!(retried.jobs[0].error.is_none());
            if state == JobState::Launching {
                assert_eq!(retried.jobs[0].request_id, original.request_id);
                assert_eq!(retried.jobs[0].session_id, original.session_id);
            } else {
                assert_ne!(retried.jobs[0].request_id, original.request_id);
                assert!(retried.jobs[0].session_id.is_none());
            }
            assert_eq!(
                serde_json::to_value(super::super::read(&f.dir, "p", "round2").unwrap()).unwrap(),
                newer
            );
        }
    }
    #[test]
    fn resume_only_reactivates_started_or_restart_paused_rounds() {
        for (launched, restart, expected) in [
            (false, false, State::Paused),
            (true, false, State::Running),
            (false, true, State::Running),
        ] {
            let f = Fixture::new();
            f.delegate(vec![assignment("a", ResultKind::Code, &[])]);
            if launched {
                f.launch("a");
            }
            modify(&f.dir, |s| {
                s.runs[0].state = State::Paused;
                s.runs[0].error = restart.then(|| RESTART_NOTICE.into());
                Ok(())
            })
            .unwrap();
            control(
                &f.dir,
                "p",
                &f.team.id,
                Control::Resume,
                std::slice::from_ref(&f.lead),
            )
            .unwrap();
            assert_eq!(
                super::super::read(&f.dir, "p", "round1").unwrap().state,
                expected
            );
        }
    }
    #[test]
    fn retry_preserves_restart_notice_while_team_stays_paused() {
        let f = Fixture::new();
        f.delegate(vec![assignment("a", ResultKind::Code, &[])]);
        modify(&f.dir, |s| {
            let t = s.teams.iter_mut().find(|t| t.id == f.team.id).unwrap();
            t.state = State::Paused;
            t.error = Some(RESTART_NOTICE.into());
            s.runs[0].state = State::Paused;
            s.runs[0].error = Some(RESTART_NOTICE.into());
            s.runs[0].jobs[0].state = JobState::Failed;
            Ok(())
        })
        .unwrap();
        let retried = control(
            &f.dir,
            "p",
            &f.team.id,
            Control::Retry {
                assignment: "a".into(),
                terminal: None,
            },
            std::slice::from_ref(&f.lead),
        )
        .unwrap();
        assert_eq!(retried.state, State::Paused);
        assert_eq!(retried.error.as_deref(), Some(RESTART_NOTICE));
        let resumed = control(
            &f.dir,
            "p",
            &f.team.id,
            Control::Resume,
            std::slice::from_ref(&f.lead),
        )
        .unwrap();
        assert_eq!(resumed.state, State::Running);
        assert!(resumed.error.is_none());

        // Non-restart errors are still cleared when retrying a failed job.
        modify(&f.dir, |s| {
            let t = s.teams.iter_mut().find(|t| t.id == f.team.id).unwrap();
            t.state = State::Paused;
            t.error = Some("Other failure".into());
            s.runs[0].state = State::Paused;
            s.runs[0].jobs[0].state = JobState::Failed;
            Ok(())
        })
        .unwrap();
        let cleared = control(
            &f.dir,
            "p",
            &f.team.id,
            Control::Retry {
                assignment: "a".into(),
                terminal: None,
            },
            std::slice::from_ref(&f.lead),
        )
        .unwrap();
        assert_eq!(cleared.state, State::Paused);
        assert!(cleared.error.is_none());
    }
    #[test]
    fn stopped_shared_rounds_release_scope_for_new_assignments() {
        for state in [
            JobState::Launching,
            JobState::Running,
            JobState::Integrating,
        ] {
            let f = Fixture::new();
            f.cmd(Command::DelegateShared {
                id: "round1".into(),
                assignments: vec![assignment("a", ResultKind::Code, &[])],
                worktree: None,
            })
            .unwrap();
            f.launch("a");
            modify(&f.dir, |s| {
                s.runs[0].jobs[0].state = state;
                Ok(())
            })
            .unwrap();
            for action in [Control::Stop, Control::Resume] {
                control(
                    &f.dir,
                    "p",
                    &f.team.id,
                    action,
                    std::slice::from_ref(&f.lead),
                )
                .unwrap();
            }
            f.cmd(Command::DelegateShared {
                id: "round2".into(),
                assignments: vec![assignment("b", ResultKind::Code, &[])],
                worktree: None,
            })
            .unwrap();
            modify(&f.dir, |s| reserve_check(s, "p", "round2", "b")).unwrap();
            let stopped = super::super::read(&f.dir, "p", "round1").unwrap();
            assert_eq!(stopped.state, State::Stopped);
            assert_eq!(stopped.jobs[0].state, state);
            assert!(
                control(
                    &f.dir,
                    "p",
                    &f.team.id,
                    Control::Retry {
                        assignment: "a".into(),
                        terminal: None,
                    },
                    std::slice::from_ref(&f.lead)
                )
                .is_err()
            );
        }
    }
    #[test]
    fn council_archives_full_reports_before_lanes_are_reused() {
        let f = Fixture::new();
        let file = crate::reviews::lane_file(&f.dir, "main", Some("codex")).unwrap();
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        let report = "Complete evidence.\n".repeat(10000);
        std::fs::write(&file, &report).unwrap();
        std::fs::write(
            file.with_extension("json"),
            r#"{"round":"round-one","head":"original"}"#,
        )
        .unwrap();
        let mut run = serde_json::json!({"round":"round-one","branch":"main","members":[{"state":"done","preset":{"id":"codex"}}]});
        archive_council(&f.dir, "request-one", &mut run).unwrap();
        let archived = Path::new(run["archive"].as_str().unwrap()).join("0.md");
        assert_eq!(std::fs::read_to_string(&archived).unwrap(), report);
        std::fs::write(file, "new report").unwrap();
        archive_council(&f.dir, "request-one", &mut run).unwrap();
        assert_eq!(std::fs::read_to_string(archived).unwrap(), report);
    }

    #[test]
    fn councils_require_opt_in_snapshot_presets_and_reject_overlapping_requests() {
        let f = Fixture::new();
        let request = |id: &str| Command::Request {
            id: id.into(),
            action: "startCouncilReview".into(),
            settings: serde_json::json!({"base":"main"}),
        };
        assert!(f.cmd(request("one")).is_err());
        let mut second = preset();
        second.id = "other-model".into();
        second.command = "codex --model other".into();
        let settings = CouncilSettings {
            enabled: true,
            members: vec!["codex".into(), second.id.clone()],
            concurrency: 1,
        };
        control(
            &f.dir,
            "p",
            &f.team.id,
            Control::Catalog {
                models: BTreeMap::new(),
                presets: vec![preset(), second],
                roles: BTreeMap::new(),
                council: settings,
                auto_worktree_cleanup: false,
                auto_catalog: serde_json::Value::Null,
                read_only_lead: None,
            },
            std::slice::from_ref(&f.lead),
        )
        .unwrap();
        f.cmd(request("one")).unwrap();
        f.cmd(request("one")).unwrap();
        assert!(f.cmd(request("two")).is_err());
        let saved = f.state();
        let (settings, presets) = saved.requests[0].council.as_ref().unwrap();
        assert_eq!(settings.concurrency, 1);
        assert_eq!(presets[1].command, "codex --model other");
        assert_eq!(saved.requests.len(), 1);
    }

    #[test]
    fn lead_reviews_keep_their_run_and_never_overlap_another_review() {
        let f = Fixture::new();
        let request = |id: &str, action: &str| Command::Request {
            id: id.into(),
            action: action.into(),
            settings: serde_json::json!({"focus":"tests"}),
        };
        f.cmd(request("one", "startReview")).unwrap();
        f.cmd(request("one", "startReview")).unwrap();
        assert!(f.cmd(request("two", "startReview")).is_err());
        let state = |state, result: &str| Control::RequestState {
            id: "one".into(),
            state,
            result: Some(result.into()),
            passive: false,
            follow: None,
            chat_id: None,
            chat_title: None,
        };
        let apply = |change| {
            control(
                &f.dir,
                "p",
                &f.team.id,
                change,
                std::slice::from_ref(&f.lead),
            )
        };
        apply(state(WorkflowState::Starting, "")).unwrap();
        apply(state(
            WorkflowState::Running,
            r#"{"round":"r","members":[]}"#,
        ))
        .unwrap();
        assert_eq!(
            f.state().requests[0].council_run.as_ref().unwrap()["round"],
            "r"
        );
        apply(state(WorkflowState::Completed, "Reviewed")).unwrap();
        f.cmd(request("two", "startReview")).unwrap();
        assert_eq!(f.state().requests.len(), 2);
    }

    #[test]
    fn lead_stages_are_requested_through_their_workflows() {
        let f = Fixture::new();
        let request = |id: &str, action: &str| Command::Request {
            id: id.into(),
            action: action.into(),
            settings: serde_json::json!({}),
        };
        f.cmd(request("build", "startBuild")).unwrap();
        // The build's agent is still working, so nothing else may start in its checkout.
        for action in ["startBuild", "startFix", "startReview"] {
            assert!(f.cmd(request("next", action)).is_err());
        }
        control(
            &f.dir,
            "p",
            &f.team.id,
            Control::RequestState {
                id: "build".into(),
                state: WorkflowState::Completed,
                result: Some("Finished".into()),
                passive: false,
                follow: None,
                chat_id: None,
                chat_title: None,
            },
            std::slice::from_ref(&f.lead),
        )
        .unwrap();
        f.cmd(request("fix", "startFix")).unwrap();
        assert_eq!(f.state().requests.len(), 2);
        let instructions = lead_instructions();
        assert!(instructions.contains("review this branch's changes with `startReview`"));
        assert!(instructions.contains("`$PATCHBAY_PLAN_FILE`"));
        assert!(!instructions.contains("review go to `report` workers"));
        assert!(instructions.contains("request `startPlan`"));
        assert!(instructions.contains("merge with `startMerge`"));
        assert!(instructions.contains("agent team-status"));
        assert!(!instructions.to_lowercase().contains("continue locally"));
        assert!(!instructions.contains("trivial"));
    }

    #[test]
    fn the_project_lead_runs_one_stage_at_a_time_in_each_worktree() {
        let f = Fixture::new();
        let task = crate::tasks::create(
            &f.dir,
            crate::tasks::TaskDraft {
                title: "Login".into(),
                branch: "feat/login".into(),
                base: None,
                components: vec![],
            },
        )
        .unwrap();
        let request = |id: &str, action: &str, settings| Command::Request {
            id: id.into(),
            action: action.into(),
            settings,
        };
        let there = serde_json::json!({"worktree": task.id});
        f.cmd(request("there", "startBuild", there.clone()))
            .unwrap();
        // Another stage in that worktree waits; the project folder is free.
        let busy = f
            .cmd(request("again", "startReview", there.clone()))
            .unwrap_err();
        assert!(busy.to_string().contains(STAGE_ACTIVE));
        f.cmd(request("here", "startReview", serde_json::json!({})))
            .unwrap();
        assert_eq!(f.state().requests.len(), 2);
        // Auto takes a story in a named worktree as it does in a new one.
        let story = crate::stories::create(
            &f.dir,
            serde_json::from_value(serde_json::json!({"kind": "story", "title": "Sign in"}))
                .unwrap(),
        )
        .unwrap();
        f.cmd(request(
            "auto",
            "startAuto",
            serde_json::json!({"worktree": task.id, "story": story.id}),
        ))
        .unwrap();
        f.cmd(request(
            "pause",
            "pauseAuto",
            serde_json::json!({"worktree": task.id}),
        ))
        .unwrap();
        for (action, settings, error) in [
            (
                "startBuild",
                serde_json::json!({"worktree": "missing"}),
                "agent team",
            ),
            (
                "startAgent",
                serde_json::json!({"worktree": task.id}),
                "Unknown setting `worktree`",
            ),
            (
                "startAuto",
                serde_json::json!({"worktree": task.id, "story": story.id, "newWorktree": true}),
                "not more than one",
            ),
            (
                "stopAuto",
                serde_json::json!({"worktree": task.id, "request": "auto"}),
                "not more than one",
            ),
            (
                "startAuto",
                serde_json::json!({"worktree": 5, "story": story.id}),
                "non-empty string",
            ),
        ] {
            let refused = f.cmd(request("bad", action, settings)).unwrap_err();
            assert!(refused.to_string().contains(error), "{action}: {refused}");
        }
        let instructions = lead_instructions();
        assert!(instructions.contains("`worktree: <id>`"));
        assert!(instructions.contains("name its worktree and branch"));
        assert!(instructions.contains("`worktreesNotAdded`"));
        assert!(instructions.contains("agent worktree-add --path <path>"));
        let listed = lead_worktrees(&f.dir);
        assert!(
            listed
                .open
                .iter()
                .any(|w| w["id"] == task.id && w["branch"] == "feat/login")
        );
    }

    #[test]
    fn finishing_the_project_folders_task_leaves_other_worktrees_work_running() {
        let f = Fixture::new();
        let task = crate::tasks::create(
            &f.dir,
            crate::tasks::TaskDraft {
                title: "Login".into(),
                branch: "feat/login".into(),
                base: None,
                components: vec![],
            },
        )
        .unwrap();
        f.cmd(Command::Request {
            id: "merge".into(),
            action: "startMerge".into(),
            settings: serde_json::json!({"instruction":"merge","worktree": task.id}),
        })
        .unwrap();
        let apply = |control| control_team(&f, control);
        apply(Control::RequestState {
            id: "merge".into(),
            state: WorkflowState::Running,
            result: Some("{}".into()),
            passive: false,
            follow: None,
            chat_id: None,
            chat_title: None,
        });
        let complete = || {
            control(
                &f.dir,
                "p",
                &f.team.id,
                Control::CompleteTask {
                    id: "done".into(),
                    since_ms: None,
                    worktree: None,
                },
                std::slice::from_ref(&f.lead),
            )
        };
        let waiting = complete().unwrap_err();
        assert!(waiting.to_string().contains(LEAD_BUSY_ELSEWHERE));
        let t = f.state();
        // That merge settles by itself, and the lead keeps its conversation to follow it.
        assert_eq!(t.requests[0].state, WorkflowState::Running);
        assert!(t.reset.is_none());
        // The completion isn't used up: once that work settles, its retry applies.
        assert!(!t.finished.tasks.contains("done"));
        apply(Control::RequestState {
            id: "merge".into(),
            state: WorkflowState::Completed,
            result: Some("merged".into()),
            passive: false,
            follow: None,
            chat_id: None,
            chat_title: None,
        });
        complete().unwrap();
        assert!(f.state().finished.tasks.contains("done"));
    }

    fn control_team(f: &Fixture, change: Control) -> Team {
        control(
            &f.dir,
            "p",
            &f.team.id,
            change,
            std::slice::from_ref(&f.lead),
        )
        .unwrap()
    }

    #[test]
    fn chat_leads_start_only_in_the_project_folder() {
        let f = Fixture::new();
        let target = f.dir.join("tree");
        std::fs::create_dir_all(&target).unwrap();
        let mut lead = session(&f.dir, "tree-lead");
        lead.metadata.task = Some("tree".into());
        let refused = initialize(
            &f.dir,
            "p",
            &target,
            Initialize {
                task: Some("tree".into()),
                session_id: lead.id.clone(),
                preset: preset(),
                paused: false,
                checkpoint: Checkpoint::default(),
                read_only_lead: false,
            },
            &[lead],
        )
        .unwrap_err();
        assert!(refused.to_string().contains("project folder"));
    }

    #[test]
    fn plan_and_auto_take_an_existing_story_in_place_of_a_goal() {
        let f = Fixture::new();
        let request = |id: &str, action: &str, settings| Command::Request {
            id: id.into(),
            action: action.into(),
            settings,
        };
        assert!(
            f.cmd(request(
                "plan",
                "startPlan",
                serde_json::json!({"story": "missing"})
            ))
            .is_err()
        );
        let story = crate::stories::create(
            &f.dir,
            serde_json::from_value(serde_json::json!({"kind": "story", "title": "Import"}))
                .unwrap(),
        )
        .unwrap();
        assert!(
            f.cmd(request(
                "review",
                "startReview",
                serde_json::json!({"story": story.id})
            ))
            .is_err()
        );
        f.cmd(request(
            "plan",
            "startPlan",
            serde_json::json!({"story": story.id}),
        ))
        .unwrap();
        // The fixture's chat is the project checkout, where Auto has no worktree to link.
        assert!(
            f.cmd(request(
                "auto",
                "startAuto",
                serde_json::json!({"story": story.id}),
            ))
            .is_err()
        );
        // ...unless the request makes one for the story.
        f.cmd(request(
            "auto",
            "startAuto",
            serde_json::json!({"story": story.id, "newWorktree": true}),
        ))
        .unwrap();
        // A story imported from a tracker never starts an autonomous run.
        crate::stories::upsert_external(
            &f.dir,
            "acme.tracker",
            vec![crate::stories::ExternalItem {
                external_id: "issue-1".into(),
                kind: crate::stories::StoryKind::Story,
                title: "Tracker issue".into(),
                parent: None,
                description: String::new(),
                acceptance: vec![],
                url: None,
            }],
        )
        .unwrap();
        let imported = crate::stories::load(&f.dir)
            .unwrap()
            .into_iter()
            .find(|s| s.source.is_some())
            .unwrap();
        let error = f
            .cmd(request(
                "imported",
                "startAuto",
                serde_json::json!({"story": imported.id, "newWorktree": true, "autonomous": true}),
            ))
            .unwrap_err();
        assert!(error.to_string().contains("can't be autonomous"));
        f.cmd(request(
            "imported",
            "startAuto",
            serde_json::json!({"story": imported.id, "newWorktree": true}),
        ))
        .unwrap();
        for invalid in [
            serde_json::json!({"stories":[],"newWorktree":true}),
            serde_json::json!({"stories":[story.id,story.id],"newWorktree":true}),
            serde_json::json!({"stories":[story.id,42],"newWorktree":true}),
            serde_json::json!({"stories":[story.id,"missing"],"newWorktree":true}),
            serde_json::json!({"stories":[story.id],"story":story.id,"newWorktree":true}),
            serde_json::json!({"stories":[story.id,imported.id],"newWorktree":true,"autonomous":true}),
            serde_json::json!({"stories":[story.id,imported.id]}),
        ] {
            assert!(f.cmd(request("group", "startAuto", invalid)).is_err());
        }
        for _ in 0..2 {
            f.cmd(request(
                "group",
                "startAuto",
                serde_json::json!({"stories":[story.id,imported.id],"newWorktree":true}),
            ))
            .unwrap();
        }
        for (action, settings, expected) in [
            (
                "startAuto",
                serde_json::json!({"newWorktree": true}),
                "newWorktree is only for startAuto",
            ),
            (
                "startPlan",
                serde_json::json!({"story": story.id, "newWorktree": {"base": "main"}}),
                "Unknown setting `newWorktree`",
            ),
        ] {
            let error = f.cmd(request("fresh", action, settings)).unwrap_err();
            assert!(error.to_string().contains(expected), "{action}: {error}");
        }
        // Pause, resume and stop can control that request's run by its id.
        f.cmd(request(
            "resume",
            "resumeAuto",
            serde_json::json!({"request": "auto"}),
        ))
        .unwrap();
        for stage in ["merge", "done", "invalid"] {
            assert!(
                f.cmd(request(
                    "unsafe",
                    "setAutoStage",
                    serde_json::json!({"request":"auto","runId":"r","stage":stage})
                ))
                .is_err()
            );
        }
        assert!(
            f.cmd(request(
                "disabled",
                "setAutoStage",
                serde_json::json!({"request":"auto","runId":"r","stage":"review","autonomous":true})
            ))
            .is_err()
        );
        f.cmd(request("redirect","setAutoStage",serde_json::json!({"request":"auto","runId":"r","stage":"review","instruction":"Go to review"}))).unwrap();
        assert!(
            f.cmd(request(
                "swap-missing-run",
                "resumeAuto",
                serde_json::json!({"request":"auto","device":"claude"})
            ))
            .unwrap_err()
            .to_string()
            .contains("runId")
        );
        f.cmd(request(
            "swap-with-run",
            "resumeAuto",
            serde_json::json!({"request":"auto","runId":"r","device":"claude"}),
        ))
        .unwrap();
        for (action, target) in [("stopAuto", "plan"), ("pauseAuto", "missing")] {
            let error = f
                .cmd(request(
                    "stop",
                    action,
                    serde_json::json!({"request": target}),
                ))
                .unwrap_err();
            assert!(error.to_string().contains("Unknown startAuto request"));
        }
        assert!(
            f.cmd(request(
                "other",
                "startBuild",
                serde_json::json!({"request": "auto"}),
            ))
            .unwrap_err()
            .to_string()
            .contains("Unknown setting `request`")
        );
        // The request is checked once: replaying it after deletion stays idempotent.
        crate::stories::remove(&f.dir, &story.id, false).unwrap();
        f.cmd(request(
            "plan",
            "startPlan",
            serde_json::json!({"story": story.id}),
        ))
        .unwrap();
        let instructions = lead_instructions();
        assert!(instructions.contains("agent stories"));
        assert!(instructions.contains("story: optional-story-id"));
        assert!(instructions.contains("`newWorktree: true`"));
        assert!(instructions.contains("Its result arrives when the run settles"));
        assert!(instructions.contains("Never merge, approve merges or answer agents' questions"));
        assert!(instructions.contains("use `resumeAuto` only after they agree"));
        assert!(instructions.contains("`device`, `agents`, `reviewers`, `scanners`, `workers`"));
        assert!(instructions.contains(
            "Omitted `device`, `agents`, `reviewers`, `scanners` and `workers` follow `agentRoles` (falling back to your own preset when unassigned)"
        ));
        assert!(
            instructions.contains("without overriding configured reviewers, scanners or workers")
        );
    }

    #[test]
    fn lead_uses_tasks_when_sub_builders_are_off() {
        let instructions = lead_instructions();
        let rule = instructions
            .lines()
            .find(|line| line.starts_with("- When `agentRoles.worker`"))
            .expect("sub-builder role rule");
        assert!(rule.contains("is missing or empty, sub-builders are off"));
        assert!(
            rule.contains("Do not use `team-delegate`, `team-delegate-shared` or `startAgent`")
        );
        assert!(rule.contains("`startTask` for a contained change or investigation"));
        assert!(rule.contains("Offer a plan or Auto run"));
        assert!(instructions.contains("Quick tasks:"));
        assert!(!instructions.contains("[Quick task]"));
        assert!(instructions.contains("`startTask` settings:"));
    }

    #[test]
    fn lead_runs_explicit_task_requests_without_the_workflow() {
        let instructions = lead_instructions();
        let rule = instructions
            .find("- Explicit task requests:")
            .map(|at| &instructions[at..])
            .and_then(|rest| rest.split("\n- ").next())
            .expect("explicit task rule");
        assert!(rule.contains("Don't propose stories, offer a plan or Auto run, or start stages"));
        assert!(rule.contains("plan, build, review, fix, merge or run Auto uses that stage"));
        assert!(rule.contains("Work on a board item keeps its `story`"));
        assert!(rule.contains("check `agent team` for a stage, Auto run or other agent"));
        assert!(rule.contains("not the outputs folder"));
        let create = rule
            .find("request `createWorktree`")
            .expect("creates the worktree");
        let start = rule
            .find("then request `startTask`")
            .expect("starts the task");
        assert!(create < start);
        assert!(rule.contains("with the returned `id` as `worktree`"));
        assert!(rule.contains("start neither until they ask"));

        let chat_exception = instructions
            .find("- An explicit task request (see above) goes to one `startTask` agent")
            .expect("chat exception");
        let larger = instructions
            .find("- For other larger feature work")
            .expect("larger work rule");
        assert!(chat_exception < larger);
    }

    #[test]
    fn plan_and_merge_are_stages_and_a_plan_needs_its_request() {
        let f = Fixture::new();
        let request = |id: &str, action: &str, settings| Command::Request {
            id: id.into(),
            action: action.into(),
            settings,
        };
        for settings in [serde_json::json!({}), serde_json::json!({"goal": "  "})] {
            assert!(f.cmd(request("plan", "startPlan", settings)).is_err());
        }
        let goal = serde_json::json!({"goal": "Plan the importer"});
        f.cmd(request("plan", "startPlan", goal)).unwrap();
        for action in ["startBuild", "startMerge"] {
            assert!(
                f.cmd(request(
                    "next",
                    action,
                    if action == "startMerge" {
                        serde_json::json!({"instruction":"merge"})
                    } else {
                        serde_json::json!({})
                    }
                ))
                .is_err()
            );
        }
        let settle = |id: &str, passive| Control::RequestState {
            id: id.into(),
            state: WorkflowState::Completed,
            result: Some("Done".into()),
            passive,
            follow: None,
            chat_id: None,
            chat_title: None,
        };
        let apply = |change| {
            control(
                &f.dir,
                "p",
                &f.team.id,
                change,
                std::slice::from_ref(&f.lead),
            )
        };
        apply(settle("plan", false)).unwrap();
        f.cmd(request(
            "merge",
            "startMerge",
            serde_json::json!({"instruction":"merge"}),
        ))
        .unwrap();
        apply(settle("merge", true)).unwrap();
        let t = f.state();
        let passive = |id: &str| t.messages.iter().find(|m| m.id == id).unwrap().passive;
        assert!(!passive("workflow-plan"));
        assert!(
            passive("workflow-merge"),
            "a confirmed merge starts no turn"
        );
    }

    #[test]
    fn a_settled_start_auto_keeps_what_it_follows() {
        let f = Fixture::new();
        for (id, action) in [("auto", "startAuto"), ("plan", "startPlan")] {
            let settings = if action == "startPlan" {
                serde_json::json!({"goal": "Plan it"})
            } else {
                serde_json::json!({})
            };
            f.cmd(Command::Request {
                id: id.into(),
                action: action.into(),
                settings,
            })
            .unwrap();
        }
        let follow = serde_json::json!({"task": null, "ownershipId": "own", "runId": "run"});
        let settle = |id: &str, state, follow| Control::RequestState {
            id: id.into(),
            state,
            result: Some("Paused".into()),
            passive: false,
            follow,
            chat_id: None,
            chat_title: None,
        };
        let apply = |change| {
            control(
                &f.dir,
                "p",
                &f.team.id,
                change,
                std::slice::from_ref(&f.lead),
            )
        };
        // Only a settled startAuto follows its run.
        assert!(apply(settle("auto", WorkflowState::Running, Some(follow.clone()))).is_err());
        assert!(apply(settle("plan", WorkflowState::Failed, Some(follow.clone()))).is_err());
        let huge = serde_json::json!({"runId": "x".repeat(MESSAGE_LIMIT)});
        assert!(apply(settle("auto", WorkflowState::Failed, Some(huge))).is_err());
        apply(settle("auto", WorkflowState::Failed, Some(follow.clone()))).unwrap();
        let t = f.state();
        let auto = t.requests.iter().find(|r| r.id == "auto").unwrap();
        assert_eq!(auto.follow.as_ref(), Some(&follow));
        assert!(
            t.requests
                .iter()
                .find(|r| r.id == "plan")
                .unwrap()
                .follow
                .is_none()
        );
        // Requests saved before follow records still load, and controls may leave it out.
        let old: WorkflowRequest = serde_json::from_value(serde_json::json!({
            "id": "old", "action": "startAuto", "settings": {}, "state": "failed", "result": "x"
        }))
        .unwrap();
        assert!(old.follow.is_none());
        assert!(!serde_json::to_string(&old).unwrap().contains("follow"));
        let control: Control = serde_json::from_value(serde_json::json!({
            "kind": "requestState", "id": "old", "state": "failed", "result": null
        }))
        .unwrap();
        assert!(matches!(
            control,
            Control::RequestState { follow: None, .. }
        ));
    }

    #[test]
    fn a_merge_the_lead_started_does_not_hold_back_its_task_completion() {
        let f = Fixture::new();
        f.cmd(Command::Request {
            id: "merge".into(),
            action: "startMerge".into(),
            settings: serde_json::json!({"instruction":"merge"}),
        })
        .unwrap();
        control(
            &f.dir,
            "p",
            &f.team.id,
            Control::RequestState {
                id: "merge".into(),
                state: WorkflowState::Running,
                result: None,
                passive: false,
                follow: None,
                chat_id: None,
                chat_title: None,
            },
            std::slice::from_ref(&f.lead),
        )
        .unwrap();
        let t = complete_task_reset(&f).unwrap();
        assert_eq!(t.requests[0].state, WorkflowState::Completed);
        assert!(t.reset.as_ref().is_some_and(|r| r.complete_task));
    }

    #[test]
    fn lead_steps_match_the_frontend_steps() {
        // Paired with `simpleFlow.test.ts` "chat steps match the backend's lead steps".
        assert_eq!(
            LEAD_STEPS,
            [
                "idle",
                "planning",
                "planReady",
                "building",
                "built",
                "reviewing",
                "reviewed",
                "fixing",
                "fixed",
                "merging",
                "merged",
            ]
        );
    }

    #[test]
    fn status_notes_are_limited_in_characters() {
        let f = Fixture::new();
        let status = |note: String| Command::Status {
            step: "planning".into(),
            note: Some(note),
        };
        f.cmd(status("計".repeat(STATUS_NOTE_LIMIT))).unwrap();
        assert!(f.cmd(status("計".repeat(STATUS_NOTE_LIMIT + 1))).is_err());
    }

    #[test]
    fn only_the_lead_sets_a_known_chat_status() {
        let mut f = Fixture::new();
        let status = |step: &str| Command::Status {
            step: step.into(),
            note: Some(" Drafting ".into()),
        };
        assert!(f.cmd(status("thinking")).is_err());
        assert!(f.state().status.is_none());
        f.cmd(status("planning")).unwrap();
        let saved = f.state().status.unwrap();
        assert_eq!(saved.step, "planning");
        assert_eq!(saved.note.as_deref(), Some("Drafting"));
        f.cmd(Command::Checkpoint {
            checkpoint: Checkpoint {
                goal: "Goal".into(),
                ..Checkpoint::default()
            },
        })
        .unwrap();
        f.delegate(vec![assignment("a", ResultKind::Report, &[])]);
        let (_, worker) = f.launch("a");
        assert!(f.worker_cmd(&worker, status("built")).is_err());

        f.worker_cmd(
            &worker,
            Command::Report {
                summary: "Done".into(),
                outputs: vec![],
            },
        )
        .unwrap();
        complete_task_reset(&f).unwrap();
        f.lead.request_ids.push("task-done-1".into());
        f.lead.snapshot.as_mut().unwrap().generation = 2;
        reconcile(&f.dir, "p", &[f.lead.clone(), worker], false).unwrap();
        assert_eq!(f.state().status.unwrap().step, "idle");
    }

    #[test]
    fn only_the_owning_team_can_launch_stages_in_its_worktree() {
        let f = Fixture::new();
        let target = PathBuf::from(&f.team.target);
        let available = |team: Option<&str>| {
            modify(&f.dir, |s| {
                ensure_available_to(s, "p", &target, false, team)
            })
        };
        assert!(available(Some(&f.team.id)).is_ok());
        assert!(available(Some("another-team")).is_err());
        assert!(available(None).is_err());
    }

    #[test]
    fn council_configuration_rejects_duplicates_missing_presets_and_bad_limits() {
        let mut settings = CouncilSettings {
            enabled: true,
            members: vec!["codex".into(), "codex".into()],
            concurrency: 2,
        };
        assert!(settings.validate(&[preset()]).is_err());
        settings.members[1] = "missing".into();
        assert!(settings.validate(&[preset()]).is_err());
        settings.enabled = false;
        settings.concurrency = 0;
        assert!(settings.validate(&[]).is_err());
        let defaults: CouncilSettings = serde_json::from_str("{}").unwrap();
        assert!(!defaults.enabled);
        assert_eq!(defaults.concurrency, 2);
    }

    #[test]
    fn workflow_requests_are_idempotent_and_claimed_once() {
        let f = Fixture::new();
        let request = || Command::Request {
            id: "start".into(),
            action: "startAuto".into(),
            settings: serde_json::json!({"goal":"test"}),
        };
        f.cmd(request()).unwrap();
        f.cmd(request()).unwrap();
        assert_eq!(f.state().requests.len(), 1);
        let claim = || Control::RequestState {
            id: "start".into(),
            state: WorkflowState::Starting,
            result: None,
            passive: false,
            follow: None,
            chat_id: None,
            chat_title: None,
        };
        control(
            &f.dir,
            "p",
            &f.team.id,
            claim(),
            std::slice::from_ref(&f.lead),
        )
        .unwrap();
        assert!(
            control(
                &f.dir,
                "p",
                &f.team.id,
                claim(),
                std::slice::from_ref(&f.lead)
            )
            .is_err()
        );
        // Restoring provider runs is enough, whichever poll reaches the project first.
        super::super::reconcile(&f.dir, "p", std::slice::from_ref(&f.lead), true).unwrap();
        reconcile(&f.dir, "p", std::slice::from_ref(&f.lead), false).unwrap();
        assert_eq!(f.state().requests[0].state, WorkflowState::Uncertain);
    }
    #[test]
    fn unknown_existing_writer_blocks_shared_launch() {
        let f = Fixture::new();
        f.cmd(Command::DelegateShared {
            id: "round1".into(),
            assignments: vec![assignment("a", ResultKind::Code, &[])],
            worktree: None,
        })
        .unwrap();
        let mut builder = session(&f.dir, "existing-builder");
        builder
            .snapshot
            .as_mut()
            .unwrap()
            .status
            .agent
            .as_mut()
            .unwrap()
            .state = AgentState::Working;
        let records = vec![f.lead.clone(), builder.clone()];
        assert!(shared_launch_available(&f.dir, "p", "round1", "a", &records).is_err());
        builder
            .snapshot
            .as_mut()
            .unwrap()
            .status
            .agent
            .as_mut()
            .unwrap()
            .state = AgentState::Idle;
        shared_launch_available(&f.dir, "p", "round1", "a", &[f.lead.clone(), builder]).unwrap();
    }
    #[test]
    fn owning_lead_attaches_without_launch_and_foreign_generations_and_tasks_are_rejected() {
        let f = Fixture::new();
        let r = f.delegate(vec![assignment("a", ResultKind::Report, &[])]);
        assert_eq!(
            r.coordinator.unwrap().session_id.as_deref(),
            Some(f.lead.id.as_str())
        );
        assert!(
            super::super::launch(&f.dir, "p", "round1", "unknown", &f.project, |_| panic!())
                .is_err()
        );
        let mut foreign = f.auth();
        foreign.agent_session = "unrelated".into();
        assert!(
            command(
                &f.dir,
                &f.project,
                &foreign,
                std::slice::from_ref(&f.lead),
                Command::Inspect {
                    full: false,
                    item: None
                }
            )
            .is_err()
        );
        foreign = f.auth();
        foreign.task = Some("wrong".into());
        assert!(
            command(
                &f.dir,
                &f.project,
                &foreign,
                std::slice::from_ref(&f.lead),
                Command::Inspect {
                    full: false,
                    item: None
                }
            )
            .is_err()
        );
        let mut newer = f.lead.clone();
        newer.snapshot.as_mut().unwrap().generation += 1;
        assert!(
            command(
                &f.dir,
                &f.project,
                &f.auth(),
                &[newer],
                Command::Inspect {
                    full: false,
                    item: None
                }
            )
            .is_err()
        );
    }
    #[test]
    fn report_dependencies_need_explicit_submission_and_workers_are_isolated_even_when_target_dirty()
     {
        let f = Fixture::new();
        std::fs::write(f.dir.join("local"), "user edits").unwrap();
        f.delegate(vec![
            assignment("a", ResultKind::Report, &[]),
            assignment("b", ResultKind::Report, &["a"]),
        ]);
        assert!(
            super::super::launch(&f.dir, "p", "round1", "b", &f.project, |_| panic!()).is_err()
        );
        let (r, worker) = f.launch("a");
        assert_ne!(worker.spec.cwd, f.dir);
        assert!(!worker.spec.cwd.join("local").exists());
        assert!(
            f.worker_cmd(
                &worker,
                Command::Result {
                    summary: "x".into(),
                    commit: r.integrated_head
                }
            )
            .is_err()
        );
        assert!(
            f.worker_cmd(
                &worker,
                Command::Send {
                    id: "cross".into(),
                    to: "b".into(),
                    text: "no".into()
                }
            )
            .is_err()
        );
        f.worker_cmd(
            &worker,
            Command::Report {
                summary: "Baseline inspected".into(),
                outputs: vec![],
            },
        )
        .unwrap();
        f.worker_cmd(
            &worker,
            Command::Report {
                summary: "Baseline inspected".into(),
                outputs: vec![],
            },
        )
        .unwrap();
        assert!(
            f.worker_cmd(
                &worker,
                Command::Report {
                    summary: "changed".into(),
                    outputs: vec![]
                }
            )
            .is_err()
        );
        f.launch("b");
        let t = f.state();
        assert_eq!(t.messages.iter().filter(|m| m.sender == "a").count(), 1);
        assert!(
            t.messages
                .iter()
                .any(|m| m.text.contains("committed baseline"))
        );
    }
    #[test]
    fn default_two_worker_limit_is_reserved_in_core_excluding_lead() {
        let f = Fixture::new();
        assert_eq!(f.team.limit, 2);
        f.delegate(vec![
            assignment("a", ResultKind::Report, &[]),
            assignment("b", ResultKind::Report, &[]),
            assignment("c", ResultKind::Report, &[]),
        ]);
        let (_, a) = f.launch("a");
        f.launch("b");
        assert!(
            super::super::launch(&f.dir, "p", "round1", "c", &f.project, |_| panic!()).is_err()
        );
        let r = super::super::read(&f.dir, "p", "round1").unwrap();
        assert_eq!(r.jobs[2].state, JobState::Pending);
        f.worker_cmd(
            &a,
            Command::Report {
                summary: "done".into(),
                outputs: vec![],
            },
        )
        .unwrap();
        f.launch("c");
    }
    #[test]
    fn code_delegation_refuses_local_edits_and_duplicate_rounds_and_cycles_are_atomic() {
        let f = Fixture::new();
        std::fs::write(f.dir.join("local"), "user").unwrap();
        assert!(
            f.cmd(Command::Delegate {
                id: "round1".into(),
                assignments: vec![assignment("a", ResultKind::Code, &[])]
            })
            .is_err()
        );
        assert!(f.state().rounds.is_empty());
        assert_eq!(
            std::fs::read_to_string(f.dir.join("local")).unwrap(),
            "user"
        );
        std::fs::remove_file(f.dir.join("local")).unwrap();
        assert!(
            f.cmd(Command::Delegate {
                id: "round1".into(),
                assignments: vec![
                    assignment("a", ResultKind::Code, &["b"]),
                    assignment("b", ResultKind::Code, &["a"])
                ]
            })
            .is_err()
        );
        assert!(f.state().rounds.is_empty());
        let drafts = vec![assignment("a", ResultKind::Code, &[])];
        f.delegate(drafts.clone());
        f.cmd(Command::Delegate {
            id: "round1".into(),
            assignments: drafts,
        })
        .unwrap();
        assert_eq!(f.state().rounds.len(), 1);
        assert!(
            f.cmd(Command::Delegate {
                id: "round1".into(),
                assignments: vec![assignment("new", ResultKind::Code, &[])]
            })
            .is_err()
        );
    }
    #[test]
    fn code_results_require_commits_serial_integration_and_a_checkpoint_before_finishing() {
        let f = Fixture::new();
        f.delegate(vec![assignment("a", ResultKind::Code, &[])]);
        let (r, worker) = f.launch("a");
        assert!(
            f.worker_cmd(
                &worker,
                Command::Report {
                    summary: "done".into(),
                    outputs: vec![]
                }
            )
            .is_err()
        );
        assert!(
            f.worker_cmd(
                &worker,
                Command::Result {
                    summary: "done".into(),
                    commit: r.integrated_head
                }
            )
            .is_err()
        );
        std::fs::write(worker.spec.cwd.join("feature"), "feature").unwrap();
        run(git(&worker.spec.cwd).args(["add", "."])).unwrap();
        run(git(&worker.spec.cwd).args(["commit", "-m", "Feature"])).unwrap();
        f.worker_cmd(
            &worker,
            Command::Result {
                summary: "Implemented and checked".into(),
                commit: head(&worker.spec.cwd).unwrap(),
            },
        )
        .unwrap();
        assert!(
            f.cmd(Command::Finish {
                validation: "pass".into()
            })
            .is_err()
        );
        f.cmd(Command::Integrate {
            assignment: "a".into(),
        })
        .unwrap();
        f.cmd(Command::Integrate {
            assignment: "a".into(),
        })
        .unwrap();
        assert!(f.dir.join("feature").exists());
        assert!(
            !tasks::store_dir(&f.dir)
                .unwrap()
                .join(super::super::journal_name(&r.id, "a"))
                .exists()
        );
        assert!(
            f.cmd(Command::Finish {
                validation: "pass".into()
            })
            .is_err()
        );
        f.cmd(Command::Checkpoint {
            checkpoint: Checkpoint {
                goal: "Feature".into(),
                validation: "Checked integration".into(),
                ..Default::default()
            },
        })
        .unwrap();
        f.cmd(Command::Finish {
            validation: "Checks passed".into(),
        })
        .unwrap();
        f.cmd(Command::Delegate {
            id: "round2".into(),
            assignments: vec![assignment("b", ResultKind::Report, &[])],
        })
        .unwrap();
        assert_eq!(f.state().rounds.len(), 2);
    }
    #[test]
    fn idle_lead_coexists_with_auto_and_stop_preserves_results() {
        let f = Fixture::new();
        auto_ownership(&f.dir, "p", &f.dir, "auto", true).unwrap();
        auto_ownership(&f.dir, "p", &f.dir, "auto", false).unwrap();
        let draft = Draft {
            auto: None,
            id: "manual".into(),
            kind: Kind::Scan,
            goal: "goal".into(),
            components: vec![],
            task: None,
            presets: vec![preset()],
            coordinator: None,
        };
        assert!(super::super::create(&f.project, "p", draft).is_err());
        f.delegate(vec![assignment("a", ResultKind::Report, &[])]);
        let (_, worker) = f.launch("a");
        f.worker_cmd(
            &worker,
            Command::Report {
                summary: "keep".into(),
                outputs: vec![],
            },
        )
        .unwrap();
        control(
            &f.dir,
            "p",
            &f.team.id,
            Control::Stop,
            std::slice::from_ref(&f.lead),
        )
        .unwrap();
        assert!(worker.spec.cwd.exists());
        assert!(f.state().messages.iter().any(|m| m.text.contains("keep")));
        auto_ownership(&f.dir, "p", &f.dir, "auto", true).unwrap();
        assert!(
            control(
                &f.dir,
                "p",
                &f.team.id,
                Control::Resume,
                std::slice::from_ref(&f.lead)
            )
            .is_ok()
        );
    }
    #[test]
    fn a_pending_handoff_is_delivered_ahead_of_messages_that_piled_up() {
        let mut f = Fixture::new();
        deliver(
            &f.dir,
            "p",
            &f.team.id,
            std::slice::from_ref(&f.lead),
            |_| Ok(serde_json::Value::Null),
        )
        .unwrap();
        for i in 0..40 {
            f.send(&format!("m{i}"), &format!("update {i}"));
        }
        modify(&f.dir, |s| {
            team(s, "p", &f.team.id)?.recovery = true;
            Ok(())
        })
        .unwrap();
        f.lead
            .snapshot
            .as_mut()
            .unwrap()
            .status
            .agent
            .as_mut()
            .unwrap()
            .since_ms = 20;
        let mut prompts = vec![];
        deliver(
            &f.dir,
            "p",
            &f.team.id,
            std::slice::from_ref(&f.lead),
            |r| {
                if let Request::Prompt { text, .. } = r {
                    prompts.push(text);
                }
                Ok(serde_json::Value::Null)
            },
        )
        .unwrap();
        assert_eq!(prompts.len(), 1);
        let first = prompts[0].split("\n\n[Patchbay message").next().unwrap();
        assert!(first.contains(HANDOFF_HEADING), "{first}");
        assert!(prompts[0].contains("update 0"));
        assert!(
            !prompts[0].contains("update 31"),
            "the handoff takes a batch slot"
        );
    }

    #[test]
    fn messages_batch_in_sequence_once_and_never_interrupt_busy_or_approval_turns() {
        let mut f = Fixture::new();
        // Deliver a first message once; a new message waits for a new ready turn.
        f.send("zero", "kickoff");
        let mut prompts = vec![];
        deliver(
            &f.dir,
            "p",
            &f.team.id,
            std::slice::from_ref(&f.lead),
            |r| {
                if let Request::Prompt { text, force, .. } = r {
                    assert!(!force);
                    prompts.push(text);
                }
                Ok(serde_json::Value::Null)
            },
        )
        .unwrap();
        f.send("one", "first");
        f.send("two", "second");
        f.send("one", "first");
        deliver(
            &f.dir,
            "p",
            &f.team.id,
            std::slice::from_ref(&f.lead),
            |_| panic!("same ready prompt"),
        )
        .unwrap();
        f.lead
            .snapshot
            .as_mut()
            .unwrap()
            .status
            .agent
            .as_mut()
            .unwrap()
            .since_ms = 20;
        f.lead
            .snapshot
            .as_mut()
            .unwrap()
            .status
            .agent
            .as_mut()
            .unwrap()
            .approval_pending = true;
        deliver(
            &f.dir,
            "p",
            &f.team.id,
            std::slice::from_ref(&f.lead),
            |_| panic!("approval"),
        )
        .unwrap();
        let a = f
            .lead
            .snapshot
            .as_mut()
            .unwrap()
            .status
            .agent
            .as_mut()
            .unwrap();
        a.approval_pending = false;
        a.state = AgentState::Working;
        deliver(
            &f.dir,
            "p",
            &f.team.id,
            std::slice::from_ref(&f.lead),
            |_| panic!("working"),
        )
        .unwrap();
        f.lead
            .snapshot
            .as_mut()
            .unwrap()
            .status
            .agent
            .as_mut()
            .unwrap()
            .state = AgentState::Idle;
        deliver(
            &f.dir,
            "p",
            &f.team.id,
            std::slice::from_ref(&f.lead),
            |r| {
                if let Request::Prompt { text, .. } = r {
                    prompts.push(text);
                }
                Ok(serde_json::Value::Null)
            },
        )
        .unwrap();
        assert_eq!(prompts.len(), 2);
        assert!(prompts[1].find("first").unwrap() < prompts[1].find("second").unwrap());
        deliver(
            &f.dir,
            "p",
            &f.team.id,
            std::slice::from_ref(&f.lead),
            |_| panic!("duplicate"),
        )
        .unwrap();
    }

    #[test]
    fn coordination_waits_for_bootstrap_before_initializing_and_preserves_message_order() {
        use crate::status::ChatStartup;
        let mut f = Fixture::new();
        f.lead.snapshot.as_mut().unwrap().chat_startup = Some(ChatStartup::Pending);
        f.send("one", "first queued prompt");
        f.send("two", "second queued prompt");
        deliver(
            &f.dir,
            "p",
            &f.team.id,
            std::slice::from_ref(&f.lead),
            |_| panic!("bootstrap is pending"),
        )
        .unwrap();
        assert!(f.state().recovery);
        assert!(
            f.state()
                .messages
                .iter()
                .all(|m| m.state == DeliveryState::Pending)
        );
        f.lead.snapshot.as_mut().unwrap().chat_startup = Some(ChatStartup::Ready);
        let mut prompts = Vec::new();
        deliver(
            &f.dir,
            "p",
            &f.team.id,
            std::slice::from_ref(&f.lead),
            |r| {
                if let Request::Prompt { text, .. } = r {
                    prompts.push(text);
                }
                Ok(serde_json::Value::Null)
            },
        )
        .unwrap();
        assert_eq!(prompts.len(), 1);
        assert!(
            prompts[0].find("first queued prompt").unwrap()
                < prompts[0].find("second queued prompt").unwrap()
        );
        assert!(!f.state().recovery);
        deliver(
            &f.dir,
            "p",
            &f.team.id,
            std::slice::from_ref(&f.lead),
            |_| panic!("duplicate delivery"),
        )
        .unwrap();
    }
    #[test]
    fn uncertain_delivery_and_restart_require_explicit_recovery_without_resending() {
        let mut f = Fixture::new();
        f.send("zero", "kickoff");
        deliver(
            &f.dir,
            "p",
            &f.team.id,
            std::slice::from_ref(&f.lead),
            |r| {
                if matches!(r, Request::Prompt { .. }) {
                    Err(anyhow!("lost reply"))
                } else {
                    Ok(serde_json::Value::Null)
                }
            },
        )
        .unwrap();
        assert_eq!(f.state().messages[0].state, DeliveryState::Uncertain);
        f.lead
            .snapshot
            .as_mut()
            .unwrap()
            .status
            .agent
            .as_mut()
            .unwrap()
            .since_ms = 50;
        deliver(
            &f.dir,
            "p",
            &f.team.id,
            std::slice::from_ref(&f.lead),
            |_| panic!("uncertain"),
        )
        .unwrap();
        let restored = reconcile(&f.dir, "p", std::slice::from_ref(&f.lead), true).unwrap();
        assert_eq!(restored[0].state, State::Paused);
        assert_eq!(restored[0].messages[0].state, DeliveryState::Uncertain);
        deliver(
            &f.dir,
            "p",
            &f.team.id,
            std::slice::from_ref(&f.lead),
            |_| panic!("paused"),
        )
        .unwrap();
    }
    #[test]
    fn a_recovered_snapshot_stays_paused_until_the_user_resumes() {
        let f = Fixture::new();
        f.cmd(Command::DelegateShared {
            id: "round1".into(),
            assignments: vec![assignment("a", ResultKind::Code, &[])],
            worktree: None,
        })
        .unwrap();
        // The copy may itself have been saved while paused after a restart.
        super::super::reconcile(&f.dir, "p", std::slice::from_ref(&f.lead), true).unwrap();
        assert_eq!(f.state().error.as_deref(), Some(RESTART_NOTICE));
        modify(&f.dir, |s| {
            s.teams[0].reset = Some(Reset {
                launch: None,
                id: "reset".into(),
                next_session: f.lead.id.clone(),
                phase: ResetPhase::Queued,
                clear_history: false,
                interrupt_current: false,
                complete_task: false,
                error: None,
                conversation: None,
                chat: None,
                resumed: false,
            });
            Ok(())
        })
        .unwrap();
        let path = super::super::file(&f.dir).unwrap();
        crate::recovery::keep_previous(&path).unwrap();
        crate::workspace::atomic_write(&path, b"{").unwrap();
        super::super::recover(&f.dir, crate::recovery::Choice::Restore).unwrap();
        let records = std::slice::from_ref(&f.lead);
        super::super::reconcile(&f.dir, "p", records, true).unwrap();
        reconcile(&f.dir, "p", records, false).unwrap();
        replace_lead(&f.dir, "p", &f.team.id, records, |_| panic!("launched")).unwrap();
        // The desktop resumes `RESTART_NOTICE` by itself, so recovery must not use it.
        assert_eq!(f.state().state, State::Paused);
        assert_eq!(f.state().error.as_deref(), Some(RECOVERY_NOTICE));
        let round = || super::super::list(&f.dir, "p").unwrap().remove(0);
        assert_eq!(round().state, State::Paused);
        assert_eq!(round().error.as_deref(), Some(RECOVERY_NOTICE));
        control(&f.dir, "p", &f.team.id, Control::Resume, records).unwrap();
        assert_eq!(f.state().state, State::Running);
        assert_eq!(round().state, State::Running);
        assert_eq!(round().error, None);
    }
    #[test]
    fn recovering_a_snapshot_pauses_even_idle_teams() {
        let f = Fixture::new();
        let path = super::super::file(&f.dir).unwrap();
        crate::recovery::keep_previous(&path).unwrap();
        crate::workspace::atomic_write(&path, b"{").unwrap();
        super::super::recover(&f.dir, crate::recovery::Choice::Restore).unwrap();
        assert_eq!(f.state().state, State::Paused);
        assert_eq!(f.state().error.as_deref(), Some(RECOVERY_NOTICE));
    }
    #[test]
    fn a_restart_keeps_an_idle_team_running() {
        let f = Fixture::new();
        super::super::reconcile(&f.dir, "p", std::slice::from_ref(&f.lead), true).unwrap();
        let restored = reconcile(&f.dir, "p", std::slice::from_ref(&f.lead), true).unwrap();
        assert_eq!(restored[0].state, State::Running);
        assert_eq!(restored[0].error, None);
        // The lead still hears what happened before the restart with its next message.
        assert!(restored[0].recovery);
    }
    #[test]
    fn a_restart_keeps_an_idle_team_running_while_its_exited_lead_waits_for_the_next_message() {
        let f = Fixture::new();
        let mut lead = f.lead.clone();
        lead.snapshot.as_mut().unwrap().running = false;
        super::super::reconcile(&f.dir, "p", std::slice::from_ref(&lead), true).unwrap();
        let restored = reconcile(&f.dir, "p", std::slice::from_ref(&lead), true).unwrap();
        assert_eq!(restored[0].state, State::Running);
        // Nothing is delivered to the exited lead before the user writes.
        deliver(&f.dir, "p", &f.team.id, std::slice::from_ref(&lead), |_| {
            panic!("idle team delivered")
        })
        .unwrap();
    }
    #[test]
    fn a_restart_pauses_a_team_with_a_message_waiting_for_the_lead() {
        let f = Fixture::new();
        modify(&f.dir, |s| {
            let mut m = s.teams[0]
                .messages
                .first()
                .cloned()
                .unwrap_or_else(|| Message {
                    settled_ms: None,
                    id: "m".into(),
                    sequence: 1,
                    sender: "worker".into(),
                    recipient: LEAD_RECIPIENT.into(),
                    assignment: None,
                    text: "done".into(),
                    state: DeliveryState::Pending,
                    generation: None,
                    passive: false,
                });
            m.state = DeliveryState::Pending;
            s.teams[0].messages = vec![m];
            Ok(())
        })
        .unwrap();
        super::super::reconcile(&f.dir, "p", std::slice::from_ref(&f.lead), true).unwrap();
        assert_eq!(f.state().state, State::Paused);
        assert_eq!(f.state().error.as_deref(), Some(RESTART_NOTICE));
    }
    #[test]
    fn a_restart_leaves_an_idle_team_running() {
        let f = Fixture::new();
        super::super::reconcile(
            &f.dir,
            "p",
            std::slice::from_ref(&f.lead),
            Restoring::Interrupted,
        )
        .unwrap();
        assert_eq!(f.state().state, State::Running);
        let restored = reconcile(
            &f.dir,
            "p",
            std::slice::from_ref(&f.lead),
            Restoring::Interrupted,
        )
        .unwrap();
        assert_eq!(restored[0].state, State::Running);
        assert_eq!(restored[0].error, None);
    }
    #[test]
    fn a_restart_pauses_a_team_with_a_round_under_way() {
        let f = Fixture::new();
        f.cmd(Command::DelegateShared {
            id: "round1".into(),
            assignments: vec![assignment("a", ResultKind::Code, &[])],
            worktree: None,
        })
        .unwrap();
        super::super::reconcile(&f.dir, "p", std::slice::from_ref(&f.lead), true).unwrap();
        assert_eq!(f.state().state, State::Paused);
        assert_eq!(f.state().error.as_deref(), Some(RESTART_NOTICE));
    }
    #[test]
    fn stopping_a_restored_team_clears_the_restart_notice() {
        let f = Fixture::new();
        f.cmd(Command::DelegateShared {
            id: "round1".into(),
            assignments: vec![assignment("a", ResultKind::Code, &[])],
            worktree: None,
        })
        .unwrap();
        let restored = reconcile(
            &f.dir,
            "p",
            std::slice::from_ref(&f.lead),
            Restoring::Interrupted,
        )
        .unwrap();
        assert_eq!(restored[0].error.as_deref(), Some("Paused after restart"));
        control(
            &f.dir,
            "p",
            &f.team.id,
            Control::Stop,
            std::slice::from_ref(&f.lead),
        )
        .unwrap();
        assert_eq!(f.state().state, State::Stopped);
        assert_eq!(f.state().error, None);
    }
    #[test]
    fn stopping_a_team_keeps_errors_other_than_the_restart_notice() {
        let f = Fixture::new();
        control(
            &f.dir,
            "p",
            &f.team.id,
            Control::Block {
                reason: "launch failed".into(),
            },
            std::slice::from_ref(&f.lead),
        )
        .unwrap();
        control(
            &f.dir,
            "p",
            &f.team.id,
            Control::Stop,
            std::slice::from_ref(&f.lead),
        )
        .unwrap();
        assert_eq!(f.state().error.as_deref(), Some("launch failed"));
    }
    #[test]
    fn native_compaction_schedules_one_recovery_and_excludes_delivered_messages() {
        let mut f = Fixture::new();
        f.send("one", "PRIVATE-DELIVERED-CONTENT");
        deliver(
            &f.dir,
            "p",
            &f.team.id,
            std::slice::from_ref(&f.lead),
            |_| Ok(serde_json::Value::Null),
        )
        .unwrap();
        f.lead
            .snapshot
            .as_mut()
            .unwrap()
            .status
            .context
            .last_compaction_ms = Some(100);
        f.lead
            .snapshot
            .as_mut()
            .unwrap()
            .status
            .agent
            .as_mut()
            .unwrap()
            .since_ms = 101;
        reconcile(&f.dir, "p", std::slice::from_ref(&f.lead), false).unwrap();
        let mut prompts = vec![];
        deliver(
            &f.dir,
            "p",
            &f.team.id,
            std::slice::from_ref(&f.lead),
            |r| {
                if let Request::Prompt { text, .. } = r {
                    prompts.push(text);
                }
                Ok(serde_json::Value::Null)
            },
        )
        .unwrap();
        // With no work running, the handoff waits for the user's next message.
        assert!(prompts.is_empty());
        let handoff = f.state().messages.into_iter().last().unwrap();
        assert!(handoff.passive && handoff.state == DeliveryState::Pending);
        assert!(handoff.text.contains("Build feature"));
        assert!(!handoff.text.contains("PRIVATE-DELIVERED-CONTENT"));
        reconcile(&f.dir, "p", std::slice::from_ref(&f.lead), false).unwrap();
        deliver(
            &f.dir,
            "p",
            &f.team.id,
            std::slice::from_ref(&f.lead),
            |_| panic!("duplicate recovery"),
        )
        .unwrap();
    }
    #[test]
    fn reset_waits_for_readiness_preserves_finishing_workers_and_rebinds_before_delivery() {
        let mut f = Fixture::new();
        f.delegate(vec![assignment("a", ResultKind::Report, &[])]);
        let (_, worker) = f.launch("a");
        control(
            &f.dir,
            "p",
            &f.team.id,
            Control::Reset {
                id: "reset1".into(),
                session: f.lead.id.clone(),
                clear_history: true,
            },
            std::slice::from_ref(&f.lead),
        )
        .unwrap();
        f.lead
            .snapshot
            .as_mut()
            .unwrap()
            .status
            .agent
            .as_mut()
            .unwrap()
            .state = AgentState::Working;
        replace_lead(
            &f.dir,
            "p",
            &f.team.id,
            std::slice::from_ref(&f.lead),
            |_| panic!("busy"),
        )
        .unwrap();
        f.worker_cmd(
            &worker,
            Command::Report {
                summary: "finished during reset".into(),
                outputs: vec![],
            },
        )
        .unwrap();
        deliver(
            &f.dir,
            "p",
            &f.team.id,
            &[f.lead.clone(), worker.clone()],
            |_| panic!("reset"),
        )
        .unwrap();
        f.lead
            .snapshot
            .as_mut()
            .unwrap()
            .status
            .agent
            .as_mut()
            .unwrap()
            .state = AgentState::Idle;
        let mut launches = 0;
        replace_lead(&f.dir, "p", &f.team.id, std::slice::from_ref(&f.lead), |r| { assert!(matches!(r, Request::ResetConversation { ref request_id, .. } if request_id == "reset1")); launches += 1; Ok(serde_json::Value::Null) }).unwrap();
        replace_lead(
            &f.dir,
            "p",
            &f.team.id,
            std::slice::from_ref(&f.lead),
            |_| panic!("duplicate launch"),
        )
        .unwrap();
        assert_eq!(launches, 1);
        assert!(f.state().handoff.is_none());
        f.lead.request_ids.push("reset1".into());
        f.lead.snapshot.as_mut().unwrap().generation = 2;
        reconcile(&f.dir, "p", &[f.lead.clone(), worker], false).unwrap();
        let t = f.state();
        assert!(t.reset.is_none());
        assert!(t.handoff.is_some());
        assert_eq!(t.lead.generation, 2);
        assert!(
            t.messages
                .iter()
                .any(|m| m.text.contains("finished during reset")
                    && m.state == DeliveryState::Pending)
        );
        let mut stale = f.lead.clone();
        stale.snapshot.as_mut().unwrap().generation = 1;
        assert!(
            command(
                &f.dir,
                &f.project,
                &f.auth(),
                &[stale],
                Command::Inspect {
                    full: false,
                    item: None
                }
            )
            .is_err()
        );
        control(
            &f.dir,
            "p",
            &f.team.id,
            Control::HandoffApplied {
                id: "reset1".into(),
            },
            std::slice::from_ref(&f.lead),
        )
        .unwrap();
        control(
            &f.dir,
            "p",
            &f.team.id,
            Control::Reset {
                id: "reset1".into(),
                session: f.lead.id.clone(),
                clear_history: true,
            },
            std::slice::from_ref(&f.lead),
        )
        .unwrap();
        assert!(f.state().reset.is_none());
    }
    #[test]
    fn manual_provider_controls_cannot_mutate_chat_owned_rounds() {
        let f = Fixture::new();
        f.delegate(vec![assignment("a", ResultKind::Report, &[])]);
        let before = serde_json::to_value(super::super::list(&f.dir, "p").unwrap()).unwrap();
        for control in [
            super::super::Control::Pause,
            super::super::Control::Resume,
            super::super::Control::Stop,
            super::super::Control::Retry {
                job: "a".into(),
                terminal: None,
            },
            super::super::Control::ContinueJob {
                job: "a".into(),
                request_id: "request".into(),
            },
            super::super::Control::ContinueScan,
        ] {
            let error = super::super::control(&f.dir, "p", "round1", control).unwrap_err();
            assert!(error.to_string().contains("Chat Sub-builder controls"));
            assert_eq!(
                serde_json::to_value(super::super::list(&f.dir, "p").unwrap()).unwrap(),
                before
            );
            assert_eq!(f.state().state, State::Running);
        }
    }

    #[test]
    fn large_checkpoints_recover_without_changing_the_durable_checkpoint() {
        for goal in ["🦀".repeat(16_000), "\0".repeat(10_800)] {
            let f = Fixture::new();
            let checkpoint = Checkpoint {
                goal,
                constraints: "Keep local edits".into(),
                remaining: "Verify the current work".into(),
                validation: "Still pending".into(),
                ..Default::default()
            };
            f.cmd(Command::Checkpoint {
                checkpoint: checkpoint.clone(),
            })
            .unwrap();
            let mut prompts = 0;
            deliver(
                &f.dir,
                "p",
                &f.team.id,
                std::slice::from_ref(&f.lead),
                |request| {
                    if let Request::Prompt { .. } = request {
                        prompts += 1;
                    }
                    Ok(serde_json::Value::Null)
                },
            )
            .unwrap();
            // Nothing runs, so the handoff waits for the user's next message.
            assert_eq!(prompts, 0);
            let t = f.state();
            assert_eq!(t.checkpoint, checkpoint);
            assert!(!t.recovery);
            assert_eq!(t.messages.len(), 1);
            let text = &t.messages[0].text;
            assert!(text.contains("handoff is abbreviated"));
            assert!(text.contains("agent team"));
            assert!(text.contains("Still pending"));
            assert!(text.len() <= MESSAGE_LIMIT);
            assert!(t.messages[0].passive);
            assert_eq!(t.messages[0].state, DeliveryState::Pending);
            deliver(
                &f.dir,
                "p",
                &f.team.id,
                std::slice::from_ref(&f.lead),
                |_| panic!("replayed recovery"),
            )
            .unwrap();
        }
    }

    fn complete_task_reset(f: &Fixture) -> Result<Team> {
        control(
            &f.dir,
            "p",
            &f.team.id,
            Control::CompleteTask {
                id: "task-done-1".into(),
                since_ms: None,
                worktree: None,
            },
            std::slice::from_ref(&f.lead),
        )
    }

    #[test]
    fn completed_task_reset_drops_finished_work_once_the_new_lead_is_confirmed() {
        let mut f = Fixture::new();
        let checkpoint = Checkpoint {
            goal: "Ship the finished feature".into(),
            constraints: "Keep public APIs".into(),
            decisions: "Use the old adapter".into(),
            remaining: "Nothing else".into(),
            validation: "All green".into(),
        };
        f.cmd(Command::Checkpoint {
            checkpoint: checkpoint.clone(),
        })
        .unwrap();
        f.delegate(vec![assignment("a", ResultKind::Report, &[])]);
        let (run, worker) = f.launch("a");
        f.worker_cmd(
            &worker,
            Command::Report {
                summary: "finished feature report".into(),
                outputs: vec![],
            },
        )
        .unwrap();
        retain_briefing(&f.dir, "p", &f.team.id, "Finished task briefing").unwrap();
        control(
            &f.dir,
            "p",
            &f.team.id,
            Control::Note {
                id: "merge".into(),
                text: "The user started a merge.".into(),
                sessions: vec!["merge-agent".into()],
            },
            std::slice::from_ref(&f.lead),
        )
        .unwrap();
        complete_task_reset(&f).unwrap();
        assert_eq!(f.state().checkpoint, checkpoint, "not confirmed yet");

        f.lead.request_ids.push("task-done-1".into());
        f.lead.snapshot.as_mut().unwrap().generation = 2;
        reconcile(&f.dir, "p", &[f.lead.clone(), worker], false).unwrap();
        let t = f.state();
        assert!(t.handoff.as_ref().unwrap().complete_task);
        assert!(t.checkpoint.goal.is_empty());
        assert!(t.checkpoint.validation.is_empty());
        assert!(t.checkpoint.decisions.is_empty());
        assert!(t.original_briefing.is_empty());
        assert!(t.noted_agents.is_empty());
        assert!(
            t.messages
                .iter()
                .filter(|m| m.recipient == "lead")
                .all(|m| m.state == DeliveryState::Delivered),
            "finished work's messages never reach the new lead"
        );
        assert_eq!(t.checkpoint.constraints, "Keep public APIs");
        assert!(t.finished.rounds.contains(&run.id));
        assert!(t.rounds.contains(&run.id), "history stays stored");
        let text = recovery_text(&load(&f.dir).unwrap(), &t, false).unwrap();
        assert!(!text.contains("Ship the finished feature"));
        assert!(!text.contains(&run.id));

        // Polling repeats the request after it was applied.
        complete_task_reset(&f).unwrap();
        assert!(f.state().reset.is_none());
    }

    fn complete_since(f: &Fixture, since_ms: Option<u64>) -> Team {
        control(
            &f.dir,
            "p",
            &f.team.id,
            Control::CompleteTask {
                id: "task-done-1".into(),
                since_ms,
                worktree: None,
            },
            std::slice::from_ref(&f.lead),
        )
        .unwrap()
    }

    fn lead_agent(f: &mut Fixture) -> &mut crate::status::AgentReport {
        let snapshot = f.lead.snapshot.as_mut().unwrap();
        snapshot.status.agent.as_mut().unwrap()
    }

    #[test]
    fn a_lead_with_newer_work_keeps_its_conversation_when_a_task_completes() {
        let mut f = Fixture::new();
        lead_agent(&mut f).since_ms = 500;
        let t = complete_since(&f, Some(500));
        assert!(t.reset.is_none(), "a turn since the task finished");
        assert_eq!(t.checkpoint.goal, "Build feature");
        assert!(t.finished.tasks.contains("task-done-1"));

        // The decision stands, even once the lead is idle again.
        lead_agent(&mut f).since_ms = 1;
        assert!(complete_since(&f, Some(500)).reset.is_none());
    }

    #[test]
    fn a_busy_lead_or_active_round_keeps_the_conversation() {
        let mut f = Fixture::new();
        lead_agent(&mut f).state = crate::status::AgentState::Working;
        assert!(complete_since(&f, None).reset.is_none());

        let f = Fixture::new();
        f.delegate(vec![assignment("a", ResultKind::Report, &[])]);
        assert!(complete_since(&f, None).reset.is_none());
    }

    /// The lead after its confirmed replacement by the reset `id`.
    fn cleared_lead(f: &Fixture, id: &str) -> Record {
        control(
            &f.dir,
            "p",
            &f.team.id,
            Control::Reset {
                id: id.into(),
                session: f.lead.id.clone(),
                clear_history: true,
            },
            std::slice::from_ref(&f.lead),
        )
        .unwrap();
        let mut lead = f.lead.clone();
        lead.request_ids.push(id.into());
        lead.snapshot.as_mut().unwrap().generation = 2;
        reconcile(&f.dir, "p", std::slice::from_ref(&lead), false).unwrap();
        lead
    }

    #[test]
    fn a_cleared_lead_waits_for_the_user_with_its_handoff() {
        let f = Fixture::new();
        let lead = cleared_lead(&f, "fresh");
        deliver(&f.dir, "p", &f.team.id, std::slice::from_ref(&lead), |_| {
            panic!("clearing the lead started a turn")
        })
        .unwrap();
        let t = f.state();
        assert!(!t.recovery);
        let handoff = t.messages.last().unwrap();
        assert!(handoff.passive && handoff.state == DeliveryState::Pending);
        assert!(handoff.text.starts_with(HANDOFF_HEADING));
        assert!(!handoff.text.contains("Build feature"));
        assert!(!handoff.text.contains("Checkpoint:"));
    }

    #[test]
    fn a_cleared_lead_with_active_work_is_still_woken() {
        let f = Fixture::new();
        f.delegate(vec![assignment("a", ResultKind::Report, &[])]);
        let lead = cleared_lead(&f, "fresh");
        let mut prompts = 0;
        deliver(&f.dir, "p", &f.team.id, std::slice::from_ref(&lead), |r| {
            prompts += usize::from(matches!(r, Request::Prompt { .. }));
            Ok(serde_json::Value::Null)
        })
        .unwrap();
        assert_eq!(prompts, 1);
        assert!(!f.state().messages.last().unwrap().passive);
    }

    #[test]
    fn a_finished_merge_neither_wakes_the_lead_nor_blocks_its_fresh_start() {
        let f = Fixture::new();
        let mut records = vec![f.lead.clone()];
        deliver(&f.dir, "p", &f.team.id, &records, |_| {
            Ok(serde_json::Value::Null)
        })
        .unwrap();
        let mut merge = session(&f.dir, "merge-agent");
        merge.metadata.component_id = crate::model::MERGE_SCOPE.into();
        let report = merge.snapshot.as_mut().unwrap().status.agent.as_mut();
        report.unwrap().state = AgentState::Working;
        records.push(merge.clone());
        reconcile(&f.dir, "p", &records, false).unwrap();
        let report = merge.snapshot.as_mut().unwrap().status.agent.as_mut();
        report.unwrap().state = AgentState::Idle;
        records[1] = merge;
        reconcile(&f.dir, "p", &records, false).unwrap();
        assert!(f.state().messages.last().unwrap().passive);
        deliver(&f.dir, "p", &f.team.id, &records, |_| {
            panic!("the merge's finish started a lead turn")
        })
        .unwrap();
        assert!(complete_since(&f, Some(20)).reset.is_some());
    }

    #[test]
    fn retiring_a_task_ends_its_team_agents_and_worktree_lease() {
        let f = Fixture::new();
        let run = f.delegate(vec![assignment("a", ResultKind::Report, &[])]);
        let (_, worker) = f.launch("a");
        assert!(implementation_available(&f.dir, "p", &f.dir, false, None).is_err());

        let sessions = retire_task(&f.dir, "p", None).unwrap();
        assert!(sessions.contains(&f.lead.id) && sessions.contains(&worker.id));
        assert!(list(&f.dir, "p").unwrap().is_empty());
        let stopped = super::super::read(&f.dir, "p", &run.id).unwrap();
        assert_eq!(stopped.state, State::Stopped);
        assert!(retire_task(&f.dir, "p", None).unwrap().is_empty());

        // A new worktree at the reused path starts clean.
        implementation_available(&f.dir, "p", &f.dir, false, None).unwrap();
    }

    #[test]
    fn retiring_a_task_waits_for_its_launching_agent() {
        let f = Fixture::new();
        f.delegate(vec![assignment("a", ResultKind::Report, &[])]);
        std::thread::scope(|scope| {
            let mut retiring = None;
            super::super::launch(&f.dir, "p", "round1", "a", &f.project, |l| {
                let retire = scope.spawn(|| retire_task(&f.dir, "p", None).unwrap());
                std::thread::sleep(std::time::Duration::from_millis(100));
                assert!(!retire.is_finished(), "retired during the launch");
                retiring = Some(retire);
                if let Some(path) = context::owned_briefing(&l.spec) {
                    context::remove_owned_briefing_file(&path);
                }
                Ok("settled-session".into())
            })
            .unwrap();
            let sessions = retiring.unwrap().join().unwrap();
            assert!(sessions.contains(&"settled-session".to_string()));
        });
    }

    #[cfg(unix)]
    #[test]
    fn a_model_changed_during_preparation_defers_the_launch() {
        use std::os::unix::fs::PermissionsExt;
        let f = Fixture::new();
        f.delegate(vec![assignment("a", ResultKind::Code, &[])]);
        // Creating the worker's worktree runs this hook, holding the launch in preparation.
        let (started, release) = (
            f.dir.join(".git/hook-started"),
            f.dir.join(".git/hook-release"),
        );
        let hook = f.dir.join(".git/hooks/post-checkout");
        std::fs::create_dir_all(hook.parent().unwrap()).unwrap();
        std::fs::write(
            &hook,
            format!(
                "#!/bin/sh\ntouch '{}'\ni=0\nwhile [ ! -f '{}' ] && [ $i -lt 500 ]; do sleep 0.02; i=$((i+1)); done\n",
                started.display(),
                release.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755)).unwrap();
        std::thread::scope(|scope| {
            let launch = scope.spawn(|| {
                super::super::launch(&f.dir, "p", "round1", "a", &f.project, |_| {
                    panic!("launched on the replaced model")
                })
                .map(|_| ())
            });
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
            while !started.exists() && std::time::Instant::now() < deadline {
                std::thread::sleep(std::time::Duration::from_millis(5));
            }
            assert!(started.exists(), "post-checkout hook did not start");
            control(
                &f.dir,
                "p",
                &f.team.id,
                Control::Catalog {
                    models: BTreeMap::from([(
                        WORKER_ROLE.into(),
                        BTreeMap::from([(preset().id, "new-model".into())]),
                    )]),
                    presets: vec![preset()],
                    roles: BTreeMap::from([(WORKER_ROLE.into(), vec![preset().id])]),
                    council: CouncilSettings::default(),
                    auto_worktree_cleanup: false,
                    auto_catalog: serde_json::Value::Null,
                    read_only_lead: None,
                },
                std::slice::from_ref(&f.lead),
            )
            .unwrap();
            std::fs::write(&release, b"go").unwrap();
            let refused = launch.join().unwrap().unwrap_err();
            assert!(refused.to_string().contains("the model changed"));
        });
        // Still waiting, and it names the worktree the refused launch made.
        let waiting = super::super::read(&f.dir, "p", "round1").unwrap();
        assert_eq!(waiting.state, State::Running);
        assert_eq!(waiting.jobs[0].state, JobState::Pending);
        assert!(waiting.jobs[0].task.is_some() && waiting.jobs[0].base.is_some());

        let (launched, _) = f.launch("a");
        assert_eq!(launched.jobs[0].state, JobState::Running);
        assert_eq!(launched.jobs[0].task, waiting.jobs[0].task);
        assert_eq!(
            launched.jobs[0].terminal.model.as_deref(),
            Some("new-model")
        );
    }

    #[test]
    fn retiring_another_task_keeps_this_team() {
        let f = Fixture::new();
        assert!(retire_task(&f.dir, "p", Some("other")).unwrap().is_empty());
        assert_eq!(list(&f.dir, "p").unwrap().len(), 1);
    }

    #[test]
    fn a_completion_joins_a_pending_fresh_conversation() {
        let f = Fixture::new();
        control(
            &f.dir,
            "p",
            &f.team.id,
            Control::Reset {
                id: "fresh".into(),
                session: f.lead.id.clone(),
                clear_history: true,
            },
            std::slice::from_ref(&f.lead),
        )
        .unwrap();
        let reset = complete_since(&f, None).reset.unwrap();
        assert_eq!(reset.id, "fresh");
        assert!(reset.complete_task);
    }

    #[test]
    fn a_completion_without_a_lead_session_clears_the_task_immediately() {
        let f = Fixture::new();
        let t = control(
            &f.dir,
            "p",
            &f.team.id,
            Control::CompleteTask {
                id: "task-done-1".into(),
                since_ms: None,
                worktree: None,
            },
            &[],
        )
        .unwrap();
        assert!(t.reset.is_none());
        assert!(t.checkpoint.goal.is_empty());
        assert!(
            t.lead.conversation.is_none(),
            "nothing resumes the old turn"
        );
        assert!(t.recovery);
    }

    #[test]
    fn failed_completed_task_reset_keeps_the_checkpoint() {
        let f = Fixture::new();
        let checkpoint = Checkpoint {
            goal: "Keep me".into(),
            ..Default::default()
        };
        f.cmd(Command::Checkpoint {
            checkpoint: checkpoint.clone(),
        })
        .unwrap();
        complete_task_reset(&f).unwrap();
        replace_lead(
            &f.dir,
            "p",
            &f.team.id,
            std::slice::from_ref(&f.lead),
            |_| Err(anyhow!("launch refused")),
        )
        .unwrap();
        let t = f.state();
        assert_eq!(t.reset.unwrap().phase, ResetPhase::Failed);
        assert_eq!(t.checkpoint, checkpoint);
        assert!(t.finished.rounds.is_empty());
    }

    #[test]
    fn a_note_reaches_the_lead_inbox_once() {
        let f = Fixture::new();
        let note = || Control::Note {
            id: "build-1".into(),
            text: "The user started Build from Chat.".into(),
            sessions: vec![],
        };
        for _ in 0..2 {
            control(
                &f.dir,
                "p",
                &f.team.id,
                note(),
                std::slice::from_ref(&f.lead),
            )
            .unwrap();
        }
        let notes: Vec<_> = f
            .state()
            .messages
            .into_iter()
            .filter(|m| m.text.contains("started Build"))
            .collect();
        assert_eq!(notes.len(), 1);
        assert_eq!(
            (notes[0].sender.as_str(), notes[0].recipient.as_str()),
            ("patchbay", "lead")
        );
        assert_eq!(notes[0].state, DeliveryState::Pending);
    }

    #[test]
    fn workflow_button_work_waits_for_the_leads_next_turn() {
        let f = Fixture::new();
        let finish = |name: &str, records: &mut Vec<Record>| {
            let mut agent = session(&f.dir, name);
            let state = |agent: &mut Record, state| {
                let report = agent.snapshot.as_mut().unwrap().status.agent.as_mut();
                report.unwrap().state = state;
            };
            state(&mut agent, AgentState::Working);
            records.push(agent.clone());
            reconcile(&f.dir, "p", records, false).unwrap();
            state(&mut agent, AgentState::Idle);
            *records.last_mut().unwrap() = agent;
            reconcile(&f.dir, "p", records, false).unwrap();
        };
        let mut records = vec![f.lead.clone()];
        // The fixture's lead starts owing a recovery handoff, which waits passively.
        deliver(&f.dir, "p", &f.team.id, &records, |_| {
            Ok(serde_json::Value::Null)
        })
        .unwrap();
        let lead = records[0].snapshot.as_mut().unwrap();
        lead.status.agent.as_mut().unwrap().since_ms = 20;
        control(
            &f.dir,
            "p",
            &f.team.id,
            Control::Note {
                id: "review-1".into(),
                text: "The user started a review from Chat.".into(),
                sessions: vec!["reviewer".into()],
            },
            &records,
        )
        .unwrap();
        finish("reviewer", &mut records);
        let t = f.state();
        assert!(t.noted_agents.is_empty());
        assert_eq!(t.messages.iter().filter(|m| m.passive).count(), 3);
        deliver(&f.dir, "p", &f.team.id, &records, |_| {
            panic!("workflow-button work started a lead turn")
        })
        .unwrap();

        f.send("next", "what happened?");
        let mut prompts = Vec::new();
        deliver(&f.dir, "p", &f.team.id, &records, |r| {
            if let Request::Prompt { text, .. } = r {
                prompts.push(text);
            }
            Ok(serde_json::Value::Null)
        })
        .unwrap();
        assert_eq!(prompts.len(), 1);
        for part in ["started a review", "Existing agent", "what happened?"] {
            assert!(prompts[0].contains(part), "{part}");
        }

        // Noted work that ended before any pass saw it working is settled the same way, so
        // the session's later work wakes the lead again.
        control(
            &f.dir,
            "p",
            &f.team.id,
            Control::Note {
                id: "review-2".into(),
                text: "The user started another review from Chat.".into(),
                sessions: vec!["quick".into()],
            },
            &records,
        )
        .unwrap();
        let mut quick = session(&f.dir, "quick");
        let report = |quick: &mut Record, since_ms| {
            let agent = quick.snapshot.as_mut().unwrap().status.agent.as_mut();
            let agent = agent.unwrap();
            agent.state = AgentState::Review;
            agent.since_ms = since_ms;
        };
        // A reused agent still shows the turn it stopped before the note.
        report(&mut quick, 10);
        records.push(quick.clone());
        reconcile(&f.dir, "p", &records, false).unwrap();
        assert!(f.state().noted_agents.contains("quick"));
        report(&mut quick, u64::MAX);
        *records.last_mut().unwrap() = quick;
        reconcile(&f.dir, "p", &records, false).unwrap();
        let t = f.state();
        assert!(t.noted_agents.is_empty() && t.noted_since.is_empty());
        let settled = t.messages.last().unwrap();
        assert!(settled.id.starts_with("external-finished-quick") && settled.passive);
        records.pop();

        for runs in [
            serde_json::json!([{"status":"running","sessions":["builder"]}]),
            serde_json::json!([]),
        ] {
            ctl(
                &f,
                serde_json::from_value(
                    serde_json::json!({"kind":"catalog","presets":[],"autoCatalog":{"runs":runs}}),
                )
                .unwrap(),
            )
            .unwrap();
        }
        finish("builder", &mut records);
        assert!(
            !f.state()
                .messages
                .iter()
                .any(|m| m.id.starts_with("external-finished-builder"))
        );
        records.pop();
        // An agent that was not announced to the lead still wakes it.
        finish("stranger", &mut records);
        let t = f.state();
        let notice = t.messages.last().unwrap();
        assert!(notice.id.starts_with("external-finished-stranger"));
        assert!(!notice.passive && notice.state == DeliveryState::Pending);

        // The user's own prompt can carry a waiting note; only passive messages are settled.
        let note = |id: &str| Control::Note {
            id: id.into(),
            text: "The user started a merge from Chat.".into(),
            sessions: vec![],
        };
        control(&f.dir, "p", &f.team.id, note("merge-1"), &records).unwrap();
        let ids = vec!["note-merge-1".to_string(), notice.id.clone()];
        control(
            &f.dir,
            "p",
            &f.team.id,
            Control::NotesDelivered { ids },
            &records,
        )
        .unwrap();
        let t = f.state();
        let state = |id: &str| t.messages.iter().find(|m| m.id == id).unwrap().state;
        assert_eq!(state("note-merge-1"), DeliveryState::Delivered);
        assert_eq!(state(&notice.id), DeliveryState::Pending);
    }

    #[test]
    fn a_new_lead_briefed_with_its_role_starts_without_a_handoff() {
        let f = Fixture::new();
        let briefing = format!(
            "# Context\n\nCOMPONENTS\n\n{LEAD_ROLE_HEADING}\n\n{}",
            lead_instructions()
        );
        let seed = |session_id: &str, paused, goal: &str| Initialize {
            task: None,
            session_id: session_id.into(),
            preset: preset(),
            paused,
            checkpoint: Checkpoint {
                goal: goal.into(),
                remaining: "Continue".into(),
                ..Default::default()
            },
            read_only_lead: false,
        };
        let start = |name: &str, briefing: Option<&str>, paused, goal: &str| {
            let target = f.dir.join(name);
            std::fs::create_dir_all(&target).unwrap();
            // One lead per project, so each case gets a project of its own.
            let mut lead = session(&f.dir, name);
            lead.metadata.project_id = name.into();
            lead.spec.briefing_inlined = briefing.is_some();
            lead.briefing_backup = briefing.map(Into::into);
            initialize(&f.dir, name, &target, seed(name, paused, goal), &[lead]).unwrap()
        };
        let fresh = start("fresh", Some(&briefing), false, "");
        assert!(!fresh.recovery);
        assert!(fresh.original_briefing.contains("COMPONENTS"));
        assert!(!fresh.original_briefing.contains(LEAD_ROLE_HEADING));
        // An adopted conversation, an earlier goal and an older briefing still get the handoff.
        assert!(start("adopted", Some(&briefing), true, "").recovery);
        assert!(start("goal", Some(&briefing), false, "Build feature").recovery);
        assert!(start("older", Some("# Context"), false, "").recovery);
        let text = recovery_text(&load(&f.dir).unwrap(), &fresh, false).unwrap();
        assert!(text.contains("Work like an assistant in an ordinary chat"));
        assert!(!text.contains("{cli}"));
    }

    #[test]
    fn a_briefed_leads_handoff_points_to_its_role_instead_of_repeating_it() {
        let f = Fixture::new();
        let state = load(&f.dir).unwrap();
        let pointed = recovery_text(&state, &f.team, true).unwrap();
        assert!(pointed.contains(ROLE_POINTER));
        assert!(!pointed.contains("Work like an assistant in an ordinary chat"));
        assert!(pointed.contains("Patchbay coordination handoff"));
        let full = recovery_text(&state, &f.team, false).unwrap();
        assert!(full.contains("Work like an assistant in an ordinary chat"));
        assert!(!full.contains(ROLE_POINTER));
        assert!(pointed.len() + 4000 < full.len());
    }

    #[test]
    fn role_briefed_requires_an_inlined_role() {
        let f = Fixture::new();
        let mut lead = f.lead.clone();
        lead.briefing_backup = Some(format!(
            "# Context\n\n{LEAD_ROLE_HEADING}\n\n{}",
            lead_instructions()
        ));
        lead.spec.briefing_inlined = true;
        assert!(role_briefed(&lead));
        let mut uninjected = lead.clone();
        uninjected.spec.briefing_inlined = false;
        assert!(
            !role_briefed(&uninjected),
            "a file pointer, a wrapper or a compound command left the role out of its instructions"
        );
        lead.briefing_backup = Some(format!(
            "# Context\n\n{LEAD_ROLE_HEADING}\n\nOld workflow role"
        ));
        assert!(
            !role_briefed(&lead),
            "an old briefing lacks the current contract marker"
        );
        lead.briefing_backup = Some("# Context".into());
        assert!(!role_briefed(&lead), "an older briefing has no role");
        lead.briefing_backup = None;
        assert!(
            !role_briefed(&lead),
            "an adopted conversation has no briefing"
        );
    }

    #[test]
    fn recovery_summarizes_large_rounds_without_losing_assignments_or_messages() {
        let mut f = Fixture::new();
        let mut job = assignment("large", ResultKind::Report, &[]);
        job.instructions = "Investigate the committed baseline. ".repeat(3000);
        let instructions = job.instructions.clone();
        f.delegate(vec![job]);
        f.send("unread", "Retain this pending update");
        deliver(
            &f.dir,
            "p",
            &f.team.id,
            std::slice::from_ref(&f.lead),
            |_| Ok(serde_json::Value::Null),
        )
        .unwrap();
        assert_eq!(
            super::super::read(&f.dir, "p", "round1").unwrap().jobs[0].instructions,
            instructions
        );
        let t = f.state();
        assert!(
            t.messages
                .iter()
                .all(|m| m.state == DeliveryState::Delivered && m.text.len() <= MESSAGE_LIMIT)
        );
        assert!(t.messages.iter().any(|m| m.id == "unread"));
        assert!(
            t.messages
                .iter()
                .any(|m| m.text.contains("round1") && m.text.contains("unfinishedAssignments"))
        );
        f.lead
            .snapshot
            .as_mut()
            .unwrap()
            .status
            .context
            .last_compaction_ms = Some(100);
        f.lead
            .snapshot
            .as_mut()
            .unwrap()
            .status
            .agent
            .as_mut()
            .unwrap()
            .since_ms = 100;
        reconcile(&f.dir, "p", std::slice::from_ref(&f.lead), false).unwrap();
        let mut prompts = 0;
        deliver(
            &f.dir,
            "p",
            &f.team.id,
            std::slice::from_ref(&f.lead),
            |request| {
                if let Request::Prompt { text, .. } = request {
                    prompts += 1;
                    assert!(!text.contains("Retain this pending update"));
                }
                Ok(serde_json::Value::Null)
            },
        )
        .unwrap();
        assert_eq!(prompts, 1);
    }

    #[test]
    fn pausing_holds_a_forgotten_leads_retained_replacement_but_not_a_picked_agent() {
        for new_preset in [true, false] {
            let f = Fixture::new();
            f.delegate(vec![assignment("pending", ResultKind::Report, &[])]);
            control(&f.dir, "p", &f.team.id, Control::Pause, &[]).unwrap();
            let records = if new_preset {
                let mut next = preset();
                next.id = "replacement".into();
                new_lead(
                    &f.dir,
                    &f.project,
                    "p",
                    &f.team.id,
                    next,
                    "replacement-request".into(),
                    &[],
                )
                .unwrap();
                vec![]
            } else {
                let next = session(&f.dir, "replacement");
                control(
                    &f.dir,
                    "p",
                    &f.team.id,
                    Control::Reset {
                        id: "replacement-request".into(),
                        session: next.id.clone(),
                        clear_history: true,
                    },
                    std::slice::from_ref(&next),
                )
                .unwrap();
                vec![next]
            };
            let state = if new_preset {
                f.state()
            } else {
                replace_lead(&f.dir, "p", &f.team.id, &records, |_| {
                    panic!("paused team launched a replacement")
                })
                .unwrap();
                control(&f.dir, "p", &f.team.id, Control::Resume, &records).unwrap()
            };
            assert_eq!(state.state == State::Paused, new_preset);
            let mut launches = 0;
            replace_lead(&f.dir, "p", &f.team.id, &records, |request| {
                match request {
                    Request::NewConversation { request_id, .. } if new_preset => {
                        assert_eq!(request_id, "replacement-request")
                    }
                    Request::ResetConversation {
                        id,
                        request_id,
                        generation,
                        purpose,
                    } if !new_preset => {
                        assert_eq!(id, "replacement");
                        assert_eq!(request_id, "replacement-request");
                        assert_eq!(generation, 1);
                        assert_eq!(purpose, Some(crate::pty::LaunchPurpose::Chat));
                    }
                    _ => panic!("unexpected request"),
                }
                launches += 1;
                Ok(serde_json::Value::Null)
            })
            .unwrap();
            assert_eq!(launches, 1);
            let mut next = session(&f.dir, &state.reset.unwrap().next_session);
            next.request_ids = vec!["replacement-request".into()];
            reconcile(&f.dir, "p", std::slice::from_ref(&next), false).unwrap();
            let t = f.state();
            assert_eq!(t.lead.session_id, next.id);
            assert!(t.reset.is_none());
            assert_eq!(t.rounds, ["round1"]);
            assert_eq!(
                super::super::read(&f.dir, "p", "round1").unwrap().jobs[0].state,
                JobState::Pending
            );
        }
    }

    #[test]
    fn failed_reset_survives_restart_and_reuses_the_reserved_launch_identity() {
        let f = Fixture::new();
        control(
            &f.dir,
            "p",
            &f.team.id,
            Control::Reset {
                id: "reset1".into(),
                session: f.lead.id.clone(),
                clear_history: true,
            },
            std::slice::from_ref(&f.lead),
        )
        .unwrap();
        replace_lead(
            &f.dir,
            "p",
            &f.team.id,
            std::slice::from_ref(&f.lead),
            |_| Err(anyhow!("connection lost")),
        )
        .unwrap();
        assert!(f.state().handoff.is_none());
        assert_eq!(f.state().reset.unwrap().phase, ResetPhase::Failed);
        reconcile(&f.dir, "p", std::slice::from_ref(&f.lead), true).unwrap();
        replace_lead(
            &f.dir,
            "p",
            &f.team.id,
            std::slice::from_ref(&f.lead),
            |_| panic!("restart must pause"),
        )
        .unwrap();
        control(
            &f.dir,
            "p",
            &f.team.id,
            Control::Resume,
            std::slice::from_ref(&f.lead),
        )
        .unwrap();
        replace_lead(&f.dir, "p", &f.team.id, std::slice::from_ref(&f.lead), |r| { assert!(matches!(r, Request::ResetConversation { ref request_id, .. } if request_id == "reset1")); Ok(serde_json::Value::Null) }).unwrap();
    }
    #[test]
    fn migration_is_paused_and_side_thread_messages_are_copied_only_to_owning_lead() {
        let f = Fixture::new();
        f.delegate(vec![assignment("a", ResultKind::Report, &[])]);
        side_message(
            &f.dir,
            "p",
            &f.team.id,
            "a",
            "side1".into(),
            "question".into(),
        )
        .unwrap();
        side_message(
            &f.dir,
            "p",
            &f.team.id,
            "a",
            "side1".into(),
            "question".into(),
        )
        .unwrap();
        assert_eq!(
            f.state()
                .messages
                .iter()
                .filter(|m| m.sender == "user")
                .count(),
            2
        );
        assert!(
            side_message(
                &f.dir,
                "p",
                &f.team.id,
                "foreign",
                "side2".into(),
                "no".into()
            )
            .is_err()
        );
        control(
            &f.dir,
            "p",
            &f.team.id,
            Control::Pause,
            std::slice::from_ref(&f.lead),
        )
        .unwrap();
        assert!(
            super::super::launch(&f.dir, "p", "round1", "a", &f.project, |_| panic!()).is_err()
        );
    }
    fn stop_at_limit(record: &mut Record) {
        record
            .snapshot
            .as_mut()
            .unwrap()
            .status
            .agent
            .as_mut()
            .unwrap()
            .limit_stopped_ms = Some(20);
    }
    fn set_working(record: &mut Record) {
        record
            .snapshot
            .as_mut()
            .unwrap()
            .status
            .agent
            .as_mut()
            .unwrap()
            .state = AgentState::Working;
    }
    fn claude_preset() -> TerminalSpec {
        serde_json::from_value(serde_json::json!({"id":"claude", "name":"Claude", "kind":"agent", "command":"claude", "adapter":"claude"})).unwrap()
    }
    #[test]
    fn a_local_model_lead_waits_out_only_the_retry_hold() {
        let f = Fixture::new();
        let mut lead = f.lead.clone();
        stop_at_limit(&mut lead);
        let later = 20 + LIMIT_RETRY_MS + 1;
        assert!(
            limit_held(&lead, later, &mut |_| true),
            "A spent subscription holds"
        );
        let model: crate::local_models::LocalModel = serde_json::from_value(serde_json::json!({
            "id": "lm", "name": "LM", "adapter": "claude",
            "baseUrl": "http://localhost:1234", "model": "m"
        }))
        .unwrap();
        lead.spec.command = model.command();
        assert!(limit_held(&lead, 21, &mut |_| true));
        assert!(!limit_held(&lead, later, &mut |_| true));
    }
    #[test]
    fn a_limit_stopped_lead_gets_no_deliveries_but_can_be_replaced() {
        let f = Fixture::new();
        let mut lead = f.lead.clone();
        stop_at_limit(&mut lead);
        // Not otherwise ready, so only the limit can release its replacement.
        lead.snapshot.as_mut().unwrap().chat_startup = Some(crate::status::ChatStartup::Pending);
        f.send("held", "Worker update");
        deliver_at(
            &f.dir,
            "p",
            &f.team.id,
            std::slice::from_ref(&lead),
            30,
            |_| false,
            |_| panic!("delivered to a limit-stopped lead"),
        )
        .unwrap();
        let held = f.state();
        assert!(
            held.messages
                .iter()
                .any(|m| m.state == DeliveryState::Pending)
        );
        control(
            &f.dir,
            "p",
            &f.team.id,
            Control::Reset {
                id: "fresh".into(),
                session: lead.id.clone(),
                clear_history: true,
            },
            std::slice::from_ref(&lead),
        )
        .unwrap();
        let mut resets = 0;
        replace_lead(&f.dir, "p", &f.team.id, std::slice::from_ref(&lead), |r| {
            assert!(matches!(r, Request::ResetConversation { .. }));
            resets += 1;
            Ok(serde_json::Value::Null)
        })
        .unwrap();
        assert_eq!(resets, 1);
    }
    #[test]
    fn a_limit_hold_ends_after_the_retry_delay_once_no_window_is_spent() {
        let f = Fixture::new();
        let mut lead = f.lead.clone();
        stop_at_limit(&mut lead);
        f.send("held", "Worker update");
        let records = std::slice::from_ref(&lead);
        let retry_at = 20 + LIMIT_RETRY_MS;
        for (now_ms, spent) in [(retry_at - 1, false), (retry_at, true)] {
            deliver_at(
                &f.dir,
                "p",
                &f.team.id,
                records,
                now_ms,
                |_| spent,
                |_| panic!("delivered during the hold"),
            )
            .unwrap();
        }
        let mut prompts = 0;
        deliver_at(
            &f.dir,
            "p",
            &f.team.id,
            records,
            retry_at,
            |_| false,
            |request| {
                prompts += usize::from(matches!(request, Request::Prompt { .. }));
                Ok(serde_json::Value::Null)
            },
        )
        .unwrap();
        assert_eq!(prompts, 1);
    }
    #[test]
    fn choosing_a_lead_replaces_a_working_lead_while_clearing_context_waits() {
        let f = Fixture::new();
        let mut lead = f.lead.clone();
        set_working(&mut lead);
        let records = std::slice::from_ref(&lead);
        control(
            &f.dir,
            "p",
            &f.team.id,
            Control::Reset {
                id: "fresh".into(),
                session: lead.id.clone(),
                clear_history: true,
            },
            records,
        )
        .unwrap();
        replace_lead(&f.dir, "p", &f.team.id, records, |_| {
            panic!("cleared context during a working turn")
        })
        .unwrap();
        assert_eq!(f.state().reset.unwrap().phase, ResetPhase::Queued);

        let f = Fixture::new();
        let mut lead = f.lead.clone();
        set_working(&mut lead);
        let records = std::slice::from_ref(&lead);
        control(&f.dir, "p", &f.team.id, Control::Pause, records).unwrap();
        let mut terminal = claude_preset();
        terminal.id = "new-lead".into();
        new_lead(
            &f.dir,
            &f.project,
            "p",
            &f.team.id,
            terminal,
            "replacement".into(),
            &[],
        )
        .unwrap();
        let mut requests = Vec::new();
        replace_lead(&f.dir, "p", &f.team.id, records, |r| {
            requests.push(match r {
                Request::Stop { .. } => "stop",
                Request::NewConversation { .. } => "launch",
                _ => panic!("unexpected request"),
            });
            Ok(serde_json::Value::Null)
        })
        .unwrap();
        assert_eq!(requests, ["stop", "launch"]);
    }
    #[test]
    fn a_saved_worker_failure_notice_survives_a_change_in_its_wording() {
        let f = Fixture::new();
        f.cmd(Command::DelegateShared {
            id: "round1".into(),
            assignments: vec![assignment("a", ResultKind::Code, &[])],
            worktree: None,
        })
        .unwrap();
        let (launched, mut worker) = f.launch("a");
        let launched_ms = launched.jobs[0].launched_ms;
        stop_at_limit(&mut worker);
        let records = [f.lead.clone(), worker];
        super::super::reconcile_at(&f.dir, "p", &records, false, launched_ms + 1).unwrap();
        reconcile(&f.dir, "p", &records, false).unwrap();
        modify(&f.dir, |s| {
            let notice = s.teams[0]
                .messages
                .iter_mut()
                .find(|m| m.id.starts_with("failed-"))
                .unwrap();
            notice.text = "Wording from an earlier version".into();
            Ok(())
        })
        .unwrap();
        let teams = reconcile(&f.dir, "p", &records, false).unwrap();
        assert!(
            teams[0]
                .messages
                .iter()
                .any(|m| m.text == "Wording from an earlier version")
        );
    }

    #[test]
    fn a_limit_stopped_worker_fails_and_retries_on_another_agent() {
        let f = Fixture::new();
        f.cmd(Command::DelegateShared {
            id: "round1".into(),
            assignments: vec![assignment("a", ResultKind::Code, &[])],
            worktree: None,
        })
        .unwrap();
        let (launched, mut worker) = f.launch("a");
        let launched_ms = launched.jobs[0].launched_ms;
        stop_at_limit(&mut worker);
        let records = [f.lead.clone(), worker];
        super::super::reconcile_at(&f.dir, "p", &records, false, launched_ms + 1).unwrap();
        let failed = super::super::read(&f.dir, "p", "round1").unwrap();
        assert_eq!(failed.jobs[0].state, JobState::Failed);
        assert!(
            failed.jobs[0]
                .error
                .as_ref()
                .unwrap()
                .contains("usage limit")
        );
        let preset = failed.jobs[0].preset.clone();
        control(
            &f.dir,
            "p",
            &f.team.id,
            Control::Retry {
                assignment: "a".into(),
                terminal: Some(claude_preset()),
            },
            &records,
        )
        .unwrap();
        let retried = super::super::read(&f.dir, "p", "round1").unwrap();
        assert_eq!(retried.jobs[0].state, JobState::Pending);
        assert_eq!(retried.jobs[0].terminal.name, "Claude");
        assert_eq!(retried.jobs[0].preset, preset);
        assert_ne!(retried.jobs[0].request_id, failed.jobs[0].request_id);
    }
    #[test]
    fn changing_preset_queues_one_launch_and_rejects_the_superseded_lead() {
        let f = Fixture::new();
        let mut terminal = preset();
        terminal.id = "new-lead".into();
        let queued = new_lead(
            &f.dir,
            &f.project,
            "p",
            &f.team.id,
            terminal,
            "replacement".into(),
            &[],
        )
        .unwrap();
        let reset = queued.reset.unwrap();
        assert_eq!(reset.phase, ResetPhase::Queued);
        assert!(reset.launch.is_some());
        assert_eq!(
            reset.launch.as_ref().unwrap().spec.purpose,
            crate::pty::LaunchPurpose::Chat
        );
        assert!(reset.launch.as_ref().unwrap().spec.chat_bootstrap());
        // The replacement's system prompt holds its role once; the handoff comes as a message.
        let briefing = crate::context::briefing_backup(&reset.launch.as_ref().unwrap().spec)
            .expect("the replacement has a generated briefing");
        assert_eq!(briefing.matches(LEAD_ROLE_HEADING).count(), 1);
        assert!(briefing.contains(REPLACEMENT_NOTE));
        assert!(
            !briefing.contains("Build feature") && !briefing.contains("Goal:"),
            "switching leads starts clean without the previous chat's checkpoint"
        );
        assert!(!briefing.contains(HANDOFF_HEADING));
        assert!(!briefing.contains("Current saved plan:"));
        let mut launches = 0;
        replace_lead(
            &f.dir,
            "p",
            &f.team.id,
            std::slice::from_ref(&f.lead),
            |r| {
                match r {
                    Request::Stop { id } => assert_eq!(id, f.lead.id),
                    Request::NewConversation { request_id, .. } => {
                        assert_eq!(request_id, "replacement");
                        launches += 1;
                    }
                    _ => panic!("unexpected request"),
                }
                Ok(serde_json::Value::Null)
            },
        )
        .unwrap();
        assert_eq!(launches, 1);
        replace_lead(
            &f.dir,
            "p",
            &f.team.id,
            std::slice::from_ref(&f.lead),
            |_| panic!("duplicate launch"),
        )
        .unwrap();
        let mut next = session(&f.dir, &reset.next_session);
        next.request_ids = vec!["replacement".into()];
        next.metadata.device = Some("codex".into());
        reconcile(&f.dir, "p", &[f.lead.clone(), next.clone()], false).unwrap();
        assert_eq!(f.state().lead.session_id, next.id);
        // A later recovery launches the new lead's preset, not the one it replaced.
        assert_eq!(f.state().lead.preset.device.as_deref(), Some("codex"));
        assert!(
            command(
                &f.dir,
                &f.project,
                &f.auth(),
                &[f.lead.clone(), next],
                Command::Inspect {
                    full: false,
                    item: None
                }
            )
            .is_err()
        );
    }
    #[test]
    fn stale_samples_never_regress_the_lead_generation_and_native_questions_notify_once() {
        let f = Fixture::new();
        let mut newer = f.lead.clone();
        newer.snapshot.as_mut().unwrap().generation = 2;
        reconcile(&f.dir, "p", std::slice::from_ref(&newer), false).unwrap();
        reconcile(&f.dir, "p", std::slice::from_ref(&f.lead), false).unwrap();
        assert_eq!(f.state().lead.generation, 2);
        let f = Fixture::new();
        f.delegate(vec![assignment("a", ResultKind::Report, &[])]);
        let (_, mut worker) = f.launch("a");
        let agent = worker
            .snapshot
            .as_mut()
            .unwrap()
            .status
            .agent
            .as_mut()
            .unwrap();
        agent.state = AgentState::NeedsInput;
        agent.message = Some("Which behavior?".into());
        for _ in 0..2 {
            reconcile(&f.dir, "p", &[f.lead.clone(), worker.clone()], false).unwrap();
        }
        let messages = f.state().messages;
        assert_eq!(
            messages
                .iter()
                .filter(|m| m.text.contains("Which behavior?"))
                .count(),
            1
        );
    }
    #[test]
    fn desktop_reset_control_accepts_the_camel_case_protocol() {
        let control: Control = serde_json::from_value(serde_json::json!({"kind":"reset", "id":"reset", "session":"lead", "clearHistory":true})).unwrap();
        assert!(matches!(
            control,
            Control::Reset {
                clear_history: true,
                ..
            }
        ));
    }
    #[test]
    fn stopped_workers_do_not_consume_capacity_in_successive_rounds() {
        let f = Fixture::new();
        f.delegate(vec![
            assignment("a", ResultKind::Report, &[]),
            assignment("b", ResultKind::Report, &[]),
        ]);
        f.launch("a");
        f.launch("b");
        control(
            &f.dir,
            "p",
            &f.team.id,
            Control::Stop,
            std::slice::from_ref(&f.lead),
        )
        .unwrap();
        control(
            &f.dir,
            "p",
            &f.team.id,
            Control::Resume,
            std::slice::from_ref(&f.lead),
        )
        .unwrap();
        f.cmd(Command::Delegate {
            id: "round2".into(),
            assignments: vec![assignment("c", ResultKind::Report, &[])],
        })
        .unwrap();
        super::super::launch(&f.dir, "p", "round2", "c", &f.project, |l| {
            if let Some(path) = context::owned_briefing(&l.spec) {
                context::remove_owned_briefing_file(&path);
            }
            Ok(crate::model::task_session_id(
                "p",
                l.scope,
                &l.terminal.id,
                l.task.as_deref(),
            ))
        })
        .unwrap();
    }
    #[test]
    fn a_restarted_worker_cannot_submit_for_the_previous_launch_request() {
        let f = Fixture::new();
        f.delegate(vec![assignment("a", ResultKind::Report, &[])]);
        let (_, mut worker) = f.launch("a");
        worker.request_ids.push("unrelated-restart".into());
        assert!(
            f.worker_cmd(
                &worker,
                Command::Report {
                    summary: "not the assigned launch".into(),
                    outputs: vec![]
                }
            )
            .is_err()
        );
    }
    #[test]
    fn restart_after_replacement_launch_adopts_it_once_and_stays_paused() {
        let mut f = Fixture::new();
        control(
            &f.dir,
            "p",
            &f.team.id,
            Control::Reset {
                id: "reset1".into(),
                session: f.lead.id.clone(),
                clear_history: true,
            },
            std::slice::from_ref(&f.lead),
        )
        .unwrap();
        replace_lead(
            &f.dir,
            "p",
            &f.team.id,
            std::slice::from_ref(&f.lead),
            |_| Ok(serde_json::Value::Null),
        )
        .unwrap();
        f.lead.request_ids.push("reset1".into());
        f.lead.snapshot.as_mut().unwrap().generation = 2;
        super::super::reconcile(&f.dir, "p", std::slice::from_ref(&f.lead), true).unwrap();
        reconcile(&f.dir, "p", std::slice::from_ref(&f.lead), false).unwrap();
        let t = f.state();
        assert_eq!(t.state, State::Paused);
        assert!(t.reset.is_none());
        assert_eq!(t.lead.generation, 2);
        assert!(t.handoff.is_some());
        replace_lead(
            &f.dir,
            "p",
            &f.team.id,
            std::slice::from_ref(&f.lead),
            |_| panic!("duplicate replacement"),
        )
        .unwrap();
    }
    #[test]
    fn a_late_auto_release_cannot_release_a_newer_worktree_owner() {
        let f = Fixture::new();
        control(
            &f.dir,
            "p",
            &f.team.id,
            Control::Stop,
            std::slice::from_ref(&f.lead),
        )
        .unwrap();
        auto_ownership(&f.dir, "p", &f.dir, "old-auto", true).unwrap();
        auto_ownership(&f.dir, "p", &f.dir, "old-auto", false).unwrap();
        auto_ownership(&f.dir, "p", &f.dir, "new-auto", true).unwrap();
        auto_ownership(&f.dir, "p", &f.dir, "old-auto", false).unwrap();
        assert!(
            control(
                &f.dir,
                "p",
                &f.team.id,
                Control::Resume,
                std::slice::from_ref(&f.lead)
            )
            .is_ok()
        );
        auto_ownership(&f.dir, "p", &f.dir, "new-auto", false).unwrap();
        control(
            &f.dir,
            "p",
            &f.team.id,
            Control::Resume,
            std::slice::from_ref(&f.lead),
        )
        .unwrap();
    }
    #[test]
    fn questions_require_an_active_assignment_owned_by_the_asking_team() {
        let f = Fixture::new();
        f.delegate(vec![assignment("a", ResultKind::Report, &[])]);
        let (_, w) = f.launch("a");
        let ask = |to| {
            command(
                &f.dir,
                &f.project,
                &f.auth(),
                &[f.lead.clone(), w.clone()],
                Command::Ask {
                    id: "question".into(),
                    to,
                    text: "Status?".into(),
                },
            )
        };
        modify(&f.dir, |s| {
            s.runs[0].jobs[0].discarded = true;
            Ok(())
        })
        .unwrap();
        for to in ["a".to_string(), w.id.clone()] {
            assert!(ask(to).unwrap_err().to_string().contains("discarded"));
        }
        modify(&f.dir, |s| {
            let mut other = f.team.clone();
            other.id = "legacy".into();
            other.task.clone_from(&w.metadata.task);
            other.lead.session_id = "legacy-lead".into();
            s.runs[0].jobs[0].discarded = false;
            s.runs[0].chat_team = Some(other.id.clone());
            s.teams.push(other);
            Ok(())
        })
        .unwrap();
        assert!(
            ask(w.id.clone())
                .unwrap_err()
                .to_string()
                .contains("another team")
        );
        assert!(f.state().information_requests.is_empty());
    }

    #[test]
    fn session_addressed_question_preserves_assignment_reply_and_report() {
        let f = Fixture::new();
        f.delegate(vec![assignment("a", ResultKind::Report, &[])]);
        let (_, w) = f.launch("a");
        command(
            &f.dir,
            &f.project,
            &f.auth(),
            &[f.lead.clone(), w.clone()],
            Command::Ask {
                id: "progress".into(),
                to: w.id.clone(),
                text: "Status?".into(),
            },
        )
        .unwrap();
        assert_eq!(f.state().information_requests[0].recipient, "a");
        command(
            &f.dir,
            &f.project,
            &f.auth(),
            &[f.lead.clone(), w.clone()],
            Command::Coordinate {
                session: w.id.clone(),
                components: vec![],
                paths: vec![],
            },
        )
        .unwrap();
        f.worker_cmd(
            &w,
            Command::Reply {
                id: "progress".into(),
                text: "Done".into(),
            },
        )
        .unwrap();
        f.worker_cmd(
            &w,
            Command::Report {
                summary: "Done".into(),
                outputs: vec![],
            },
        )
        .unwrap();
    }
    #[test]
    fn maximum_length_question_id_allows_failure_notice() {
        let f = Fixture::new();
        let w = session(&f.dir, "existing");
        command(
            &f.dir,
            &f.project,
            &f.auth(),
            &[f.lead.clone(), w.clone()],
            Command::Ask {
                id: "a".repeat(80),
                to: w.id.clone(),
                text: "Status?".into(),
            },
        )
        .unwrap();
        reconcile(&f.dir, "p", std::slice::from_ref(&f.lead), false).unwrap();
        assert!(f.state().information_requests[0].error.is_some());
    }
    #[test]
    fn round_retry_rejects_changed_execution_mode() {
        let f = Fixture::new();
        f.delegate(vec![assignment("a", ResultKind::Report, &[])]);
        assert!(
            f.cmd(Command::DelegateShared {
                id: "round1".into(),
                assignments: vec![assignment("a", ResultKind::Report, &[])],
                worktree: None
            })
            .is_err()
        );
    }

    #[test]
    fn failed_question_never_reaches_replacement_session() {
        for reconcile_first in [true, false] {
            let f = Fixture::new();
            let mut w = session(&f.dir, "existing");
            command(
                &f.dir,
                &f.project,
                &f.auth(),
                &[f.lead.clone(), w.clone()],
                Command::Ask {
                    id: "progress".into(),
                    to: w.id.clone(),
                    text: "Old question?".into(),
                },
            )
            .unwrap();
            w.snapshot.as_mut().unwrap().generation += 1;
            let records = [f.lead.clone(), w.clone()];
            if reconcile_first {
                reconcile(&f.dir, "p", &records, false).unwrap();
                assert!(f.state().information_requests[0].error.is_some());
                let collision = command(
                    &f.dir,
                    &f.project,
                    &f.auth(),
                    &records,
                    Command::Send {
                        id: "ask-progress".into(),
                        to: w.id.clone(),
                        text: "Replacement".into(),
                    },
                );
                assert!(collision.unwrap_err().to_string().contains("reserved"));
            }
            command(
                &f.dir,
                &f.project,
                &f.auth(),
                &records,
                Command::Send {
                    id: "fresh".into(),
                    to: w.id.clone(),
                    text: "New message".into(),
                },
            )
            .unwrap();
            let mut received = String::new();
            deliver(&f.dir, "p", &f.team.id, &records, |req| {
                if let Request::Prompt { id, text, .. } = req
                    && id == w.id
                {
                    received = text;
                }
                Ok(serde_json::Value::Null)
            })
            .unwrap();
            assert!(received.contains("New message"));
            assert!(!received.contains("Old question?"), "{received}");
        }
    }

    #[test]
    fn maximum_length_workflow_id_allows_completion_notice() {
        let f = Fixture::new();
        let id = "a".repeat(80);
        f.cmd(Command::Request {
            id: id.clone(),
            action: "startTask".into(),
            settings: serde_json::json!({"instructions":"Export CSV"}),
        })
        .unwrap();
        for state in [WorkflowState::Starting, WorkflowState::Completed] {
            ctl(
                &f,
                Control::RequestState {
                    id: id.clone(),
                    state,
                    result: None,
                    passive: false,
                    follow: None,
                    chat_id: None,
                    chat_title: None,
                },
            )
            .unwrap();
        }
    }

    #[test]
    fn quick_task_retry_requires_the_original_worktree() {
        let f = Fixture::new();
        let task = crate::tasks::create(
            &f.dir,
            crate::tasks::TaskDraft {
                title: "Reports".into(),
                branch: "feat/reports".into(),
                base: None,
                components: vec![],
            },
        )
        .unwrap();
        let delegate = |worktree| {
            f.cmd(Command::DelegateShared {
                id: "round1".into(),
                assignments: vec![assignment("a", ResultKind::Task, &[])],
                worktree,
            })
        };
        delegate(Some(task.id.clone())).unwrap();
        delegate(Some(task.id)).unwrap();
        assert!(delegate(None).is_err());
    }
    #[test]
    fn information_requests_reach_busy_existing_agents_once_and_accept_authenticated_replies() {
        let f = Fixture::new();
        let mut external = session(&f.dir, "existing");
        external
            .snapshot
            .as_mut()
            .unwrap()
            .status
            .agent
            .as_mut()
            .unwrap()
            .state = AgentState::Working;
        let mut records = vec![f.lead.clone(), external.clone()];
        let ask = || Command::Ask {
            id: "progress".into(),
            to: external.id.clone(),
            text: "Findings and blockers?".into(),
        };
        for _ in 0..2 {
            command(&f.dir, &f.project, &f.auth(), &records, ask()).unwrap();
        }
        assert_eq!(f.state().information_requests.len(), 1);
        let mut external_prompts = 0;
        deliver(&f.dir, "p", &f.team.id, &records, |request| {
            if matches!(request, Request::Prompt { ref id, .. } if id == "existing") {
                external_prompts += 1;
            }
            Ok(serde_json::Value::Null)
        })
        .unwrap();
        assert_eq!(external_prompts, 0);
        records[1]
            .snapshot
            .as_mut()
            .unwrap()
            .status
            .agent
            .as_mut()
            .unwrap()
            .state = AgentState::Idle;
        deliver(&f.dir, "p", &f.team.id, &records, |request| {
            if let Request::Prompt { id, text, .. } = request
                && id == "existing"
            {
                external_prompts += 1;
                assert!(text.contains("team-reply --id progress"));
            }
            Ok(serde_json::Value::Null)
        })
        .unwrap();
        assert_eq!(external_prompts, 1);
        let mut auth = f.auth();
        auth.agent_session = external.id.clone();
        for _ in 0..2 {
            command(
                &f.dir,
                &f.project,
                &auth,
                &records,
                Command::Reply {
                    id: "progress".into(),
                    text: "Found the cause; validation pending".into(),
                },
            )
            .unwrap();
        }
        let t = f.state();
        assert_eq!(
            t.information_requests[0].response.as_deref(),
            Some("Found the cause; validation pending")
        );
        assert_eq!(
            t.messages
                .iter()
                .filter(|m| m.id == "reply-progress")
                .count(),
            1
        );
        assert!(
            command(
                &f.dir,
                &f.project,
                &auth,
                &records,
                Command::Reply {
                    id: "progress".into(),
                    text: "Different response".into()
                }
            )
            .is_err()
        );
        auth.generation = Some(2);
        assert!(
            command(
                &f.dir,
                &f.project,
                &auth,
                &records,
                Command::Reply {
                    id: "progress".into(),
                    text: "Stale response".into()
                }
            )
            .is_err()
        );
    }

    #[test]
    fn outstanding_information_survives_restart_and_reports_agent_failure_without_delegating() {
        let f = Fixture::new();
        let external = session(&f.dir, "existing");
        let records = vec![f.lead.clone(), external];
        command(
            &f.dir,
            &f.project,
            &f.auth(),
            &records,
            Command::Ask {
                id: "dependency".into(),
                to: "existing".into(),
                text: "Can we use your API?".into(),
            },
        )
        .unwrap();
        reconcile(&f.dir, "p", &records, true).unwrap();
        let t = f.state();
        assert_eq!(t.information_requests.len(), 1);
        assert!(t.information_requests[0].response.is_none());
        assert!(
            recovery_text(&load(&f.dir).unwrap(), &t, false)
                .unwrap()
                .contains("Can we use your API?")
        );
        reconcile(&f.dir, "p", std::slice::from_ref(&f.lead), false).unwrap();
        let t = f.state();
        assert!(t.information_requests[0].error.is_some());
        assert!(t.messages.iter().any(|m| m.id == "ask-failed-dependency"));
        assert!(t.rounds.is_empty());
    }

    #[test]
    fn continuation_connects_live_without_launching_and_preserves_stop_decision() {
        let f = Fixture::new();
        control(
            &f.dir,
            "p",
            &f.team.id,
            Control::Stop,
            std::slice::from_ref(&f.lead),
        )
        .unwrap();
        let result = continue_lead(
            &f.dir,
            &f.project,
            "p",
            &f.team.id,
            "Recent user request",
            |request| {
                assert!(matches!(request, Request::List));
                Ok(serde_json::to_value(vec![f.lead.clone()]).unwrap())
            },
        )
        .unwrap();
        assert_eq!(result.outcome, ContinuationOutcome::Connected);
        assert_eq!(result.session.id, f.lead.id);
        assert_eq!(result.team.state, State::Stopped);
        assert!(result.team.saved_context.contains("Recent user request"));
    }

    #[test]
    fn continuation_resumes_exact_session_and_reconciles_membership_while_paused() {
        let f = Fixture::new();
        control(
            &f.dir,
            "p",
            &f.team.id,
            Control::Pause,
            std::slice::from_ref(&f.lead),
        )
        .unwrap();
        let mut lead = f.lead.clone();
        lead.metadata.conversation_id = Some("exact-conversation".into());
        lead.snapshot.as_mut().unwrap().running = false;
        let mut resumes = 0;
        let result = continue_lead(
            &f.dir,
            &f.project,
            "p",
            &f.team.id,
            "saved transcript",
            |request| match request {
                Request::List => Ok(serde_json::to_value(vec![lead.clone()]).unwrap()),
                Request::ChatResume { id, request_id, .. } => {
                    assert_eq!(id, f.lead.id);
                    assert_eq!(
                        lead.metadata.conversation_id.as_deref(),
                        Some("exact-conversation")
                    );
                    resumes += 1;
                    lead.request_ids.push(request_id);
                    lead.snapshot.as_mut().unwrap().generation += 1;
                    lead.snapshot.as_mut().unwrap().running = true;
                    Ok(serde_json::to_value(crate::session::ChatResume::Resumed).unwrap())
                }
                _ => panic!("Unexpected replacement"),
            },
        )
        .unwrap();
        assert_eq!(resumes, 1);
        assert_eq!(result.outcome, ContinuationOutcome::Resumed);
        assert_eq!(result.team.lead.generation, 2);
        assert_eq!(result.team.state, State::Paused);
        assert!(result.team.handoff.is_none());
    }

    #[test]
    fn continuation_reconstructs_missing_history_with_plan_transcript_and_preserved_history() {
        let f = Fixture::new();
        let plan = crate::plans::prepared_file(&f.dir, None).unwrap();
        std::fs::write(plan, "Current approved plan").unwrap();
        std::fs::write(f.dir.join("user-edit"), "preserve").unwrap();
        let mut lead = f.lead.clone();
        lead.snapshot.as_mut().unwrap().running = false;
        let mut launches = 0;
        let result = continue_lead(
            &f.dir,
            &f.project,
            "p",
            &f.team.id,
            "Latest saved conversation",
            |request| match request {
                Request::List => Ok(serde_json::to_value(vec![lead.clone()]).unwrap()),
                Request::ChatResume { .. } => Ok(serde_json::to_value(
                    crate::session::ChatResume::HistoryUnavailable {
                        error: "Missing history".into(),
                    },
                )
                .unwrap()),
                Request::ResetConversation {
                    id,
                    request_id,
                    generation,
                    purpose,
                } => {
                    assert_eq!(id, lead.id);
                    assert_eq!(generation, 1);
                    assert_eq!(purpose, Some(crate::pty::LaunchPurpose::Chat));
                    launches += 1;
                    lead.request_ids.push(request_id);
                    lead.snapshot.as_mut().unwrap().generation = 2;
                    lead.snapshot.as_mut().unwrap().running = true;
                    Ok(serde_json::Value::Null)
                }
                _ => panic!("Unexpected transport request"),
            },
        )
        .unwrap();
        assert_eq!(launches, 1);
        assert_eq!(result.outcome, ContinuationOutcome::Reconstructed);
        assert!(!result.team.handoff.as_ref().unwrap().clear_history);
        let text = recovery_text(&load(&f.dir).unwrap(), &result.team, false).unwrap();
        assert!(text.contains("Current approved plan"));
        assert!(text.contains("Latest saved conversation"));
        assert_eq!(
            std::fs::read_to_string(f.dir.join("user-edit")).unwrap(),
            "preserve"
        );
    }

    #[test]
    fn continuation_recovers_forgotten_lead_with_same_agent_without_resuming_work() {
        let f = Fixture::new();
        control(
            &f.dir,
            "p",
            &f.team.id,
            Control::Stop,
            std::slice::from_ref(&f.lead),
        )
        .unwrap();
        let mut records = vec![];
        let result = continue_lead(
            &f.dir,
            &f.project,
            "p",
            &f.team.id,
            "Keep my conversation",
            |request| match request {
                Request::List => Ok(serde_json::to_value(&records).unwrap()),
                Request::NewConversation {
                    request_id,
                    metadata,
                    spec,
                } => {
                    assert_eq!(metadata.command, f.team.lead.preset.command);
                    assert_ne!(spec.id, f.lead.id);
                    let mut next = session(&f.dir, &spec.id);
                    next.metadata = *metadata;
                    next.request_ids = vec![request_id];
                    records.push(next);
                    Ok(serde_json::Value::Null)
                }
                _ => panic!("Unexpected request"),
            },
        )
        .unwrap();
        assert_eq!(result.team.state, State::Stopped);
        assert!(!result.team.handoff.as_ref().unwrap().clear_history);
        assert_eq!(records.len(), 1);
        assert!(result.team.saved_context.contains("Keep my conversation"));
    }

    #[test]
    fn continuation_rebuilds_a_forgotten_lead_its_pending_replacement_targets() {
        for (clear_history, paused) in [(false, false), (true, false), (false, true), (true, true)]
        {
            let f = Fixture::new();
            control(
                &f.dir,
                "p",
                &f.team.id,
                Control::Reset {
                    id: "pending-reset".into(),
                    session: f.lead.id.clone(),
                    clear_history,
                },
                std::slice::from_ref(&f.lead),
            )
            .unwrap();
            if paused {
                control(&f.dir, "p", &f.team.id, Control::Pause, &[]).unwrap();
            }
            // The driver has no project to build a launch from: it waits for a continuation.
            replace_lead(&f.dir, "p", &f.team.id, &[], |_| panic!("launched")).unwrap();
            assert_eq!(f.state().reset.unwrap().phase, ResetPhase::Queued);
            // The forgotten lead had already reported its chat resumed.
            modify(&f.dir, |s| {
                team(s, "p", &f.team.id)?.reset.as_mut().unwrap().resumed = true;
                Ok(())
            })
            .unwrap();
            let mut records: Vec<Record> = vec![];
            let result = continue_lead(
                &f.dir,
                &f.project,
                "p",
                &f.team.id,
                "Keep my conversation",
                |request| match request {
                    Request::List => Ok(serde_json::to_value(&records).unwrap()),
                    Request::NewConversation {
                        request_id,
                        metadata,
                        spec,
                    } => {
                        assert_eq!(request_id, "pending-reset");
                        assert_eq!(metadata.command, f.team.lead.preset.command);
                        assert_ne!(spec.id, f.lead.id);
                        let mut next = session(&f.dir, &spec.id);
                        next.metadata = *metadata;
                        next.request_ids = vec![request_id];
                        records.push(next);
                        Ok(serde_json::Value::Null)
                    }
                    _ => panic!("Unexpected request"),
                },
            )
            .unwrap();
            assert_eq!(records.len(), 1);
            assert_eq!(result.session.id, records[0].id);
            assert!(result.team.reset.is_none());
            assert_eq!(result.team.state == State::Paused, paused);
            let handoff = result.team.handoff.unwrap();
            assert_eq!(handoff.clear_history, clear_history);
            assert!(!handoff.resumed);
        }
    }

    #[test]
    fn a_message_runs_the_replacement_paused_work_holds_for_a_stopped_or_idle_lead() {
        // (lead running, reopening a saved chat, the first attempt failed)
        for (running, open_chat, failed) in [
            (false, false, false),
            (true, false, false),
            (false, true, false),
            (false, false, true),
        ] {
            let f = Fixture::new();
            let mut lead = f.lead.clone();
            lead.snapshot.as_mut().unwrap().running = running;
            control(&f.dir, "p", &f.team.id, Control::Pause, &[]).unwrap();
            let change = if open_chat {
                Control::OpenChat {
                    id: "held".into(),
                    session: lead.id.clone(),
                    chat: "stories".into(),
                    conversation: Some("saved-conversation".into()),
                    saved_context: None,
                }
            } else {
                Control::Reset {
                    id: "held".into(),
                    session: lead.id.clone(),
                    clear_history: true,
                }
            };
            let records = std::slice::from_ref(&lead);
            control(&f.dir, "p", &f.team.id, change, records).unwrap();
            if failed {
                modify(&f.dir, |s| {
                    let reset = team(s, "p", &f.team.id)?.reset.as_mut().unwrap();
                    reset.phase = ResetPhase::Failed;
                    reset.error = Some("connection lost".into());
                    Ok(())
                })
                .unwrap();
            }
            // Without a message, paused work still holds it.
            replace_lead(&f.dir, "p", &f.team.id, records, |_| panic!("launched")).unwrap();
            let mut launches = 0;
            let result = continue_lead(&f.dir, &f.project, "p", &f.team.id, "", |request| {
                let (request_id, reply) = match request {
                    Request::List => return Ok(serde_json::to_value([&lead]).unwrap()),
                    Request::ResetConversation { request_id, .. } if !open_chat => {
                        (request_id, serde_json::Value::Null)
                    }
                    Request::ResumeConversation {
                        request_id,
                        conversation_id,
                        ..
                    } if open_chat => {
                        assert_eq!(conversation_id, "saved-conversation");
                        let resumed = crate::session::ChatResume::Resumed;
                        (request_id, serde_json::to_value(resumed).unwrap())
                    }
                    _ => panic!("Unexpected request"),
                };
                assert_eq!(request_id, "held");
                launches += 1;
                lead.request_ids.push(request_id);
                let snapshot = lead.snapshot.as_mut().unwrap();
                snapshot.running = true;
                snapshot.generation += 1;
                Ok(reply)
            })
            .unwrap();
            assert_eq!(launches, 1);
            assert!(result.team.reset.is_none());
            assert_eq!(result.team.state, State::Paused);
            assert_eq!(result.generation, 2);
            assert!(result.team.handoff.unwrap().clear_history);
        }
    }

    #[test]
    fn a_message_never_interrupts_a_busy_lead_for_a_held_replacement() {
        let f = Fixture::new();
        let mut lead = f.lead.clone();
        let agent = &mut lead.snapshot.as_mut().unwrap().status.agent;
        agent.as_mut().unwrap().state = AgentState::Working;
        control(&f.dir, "p", &f.team.id, Control::Pause, &[]).unwrap();
        control(
            &f.dir,
            "p",
            &f.team.id,
            Control::Reset {
                id: "held".into(),
                session: lead.id.clone(),
                clear_history: true,
            },
            std::slice::from_ref(&lead),
        )
        .unwrap();
        let refused = continue_lead(&f.dir, &f.project, "p", &f.team.id, "", |r| match r {
            Request::List => Ok(serde_json::to_value([&lead]).unwrap()),
            _ => panic!("interrupted a busy lead"),
        });
        assert!(refused.is_err());
        assert_eq!(f.state().reset.unwrap().phase, ResetPhase::Queued);
    }

    #[test]
    fn a_queued_replacement_follows_a_lead_resumed_by_hand() {
        let f = Fixture::new();
        let mut lead = f.lead.clone();
        control(
            &f.dir,
            "p",
            &f.team.id,
            Control::Reset {
                id: "queued".into(),
                session: lead.id.clone(),
                clear_history: true,
            },
            std::slice::from_ref(&lead),
        )
        .unwrap();
        lead.snapshot.as_mut().unwrap().generation = 2;
        lead.request_ids.push("by-hand".into());
        let records = [lead];
        reconcile(&f.dir, "p", &records, false).unwrap();
        assert_eq!(f.state().lead.generation, 2);
        control(&f.dir, "p", &f.team.id, Control::Resume, &records).unwrap();
        let mut launches = 0;
        replace_lead(&f.dir, "p", &f.team.id, &records, |request| {
            assert!(matches!(
                request,
                Request::ResetConversation { generation: 2, .. }
            ));
            launches += 1;
            Ok(serde_json::Value::Null)
        })
        .unwrap();
        assert_eq!(launches, 1);
    }

    #[test]
    fn a_failed_held_replacement_follows_a_lead_resumed_by_hand_on_the_first_message() {
        let f = Fixture::new();
        let mut lead = f.lead.clone();
        control(&f.dir, "p", &f.team.id, Control::Pause, &[]).unwrap();
        control(
            &f.dir,
            "p",
            &f.team.id,
            Control::Reset {
                id: "held".into(),
                session: lead.id.clone(),
                clear_history: true,
            },
            std::slice::from_ref(&lead),
        )
        .unwrap();
        modify(&f.dir, |s| {
            let reset = team(s, "p", &f.team.id)?.reset.as_mut().unwrap();
            reset.phase = ResetPhase::Failed;
            reset.error = Some("connection lost".into());
            Ok(())
        })
        .unwrap();
        // User resumes the lead manually while the failed replacement is still pending.
        lead.snapshot.as_mut().unwrap().generation = 2;
        lead.request_ids.push("by-hand".into());
        let mut launches = 0;
        let result = continue_lead(
            &f.dir,
            &f.project,
            "p",
            &f.team.id,
            "",
            |request| match request {
                Request::List => Ok(serde_json::to_value([&lead]).unwrap()),
                Request::ResetConversation {
                    request_id,
                    generation,
                    ..
                } => {
                    assert_eq!(request_id, "held");
                    assert_eq!(generation, 2);
                    launches += 1;
                    lead.request_ids.push(request_id);
                    let snapshot = lead.snapshot.as_mut().unwrap();
                    snapshot.running = true;
                    snapshot.generation = 3;
                    Ok(serde_json::Value::Null)
                }
                _ => panic!("Unexpected request"),
            },
        )
        .unwrap();
        assert_eq!(launches, 1);
        assert!(result.team.reset.is_none());
        assert_eq!(result.team.state, State::Paused);
        assert_eq!(result.generation, 3);
        assert!(result.team.handoff.unwrap().clear_history);
    }

    #[test]
    fn a_message_waits_when_an_open_chat_target_session_is_busy() {
        let f = Fixture::new();
        let lead = f.lead.clone();
        let mut other = f.lead.clone();
        other.id = "other-lead".into();
        other
            .snapshot
            .as_mut()
            .unwrap()
            .status
            .agent
            .as_mut()
            .unwrap()
            .state = AgentState::Working;
        let records = [lead, other];
        control(&f.dir, "p", &f.team.id, Control::Pause, &[]).unwrap();
        control(
            &f.dir,
            "p",
            &f.team.id,
            Control::OpenChat {
                id: "held".into(),
                session: "other-lead".into(),
                chat: "stories".into(),
                conversation: Some("saved-conversation".into()),
                saved_context: None,
            },
            &records,
        )
        .unwrap();
        let refused = continue_lead(&f.dir, &f.project, "p", &f.team.id, "", |r| match r {
            Request::List => Ok(serde_json::to_value(&records).unwrap()),
            _ => panic!("interrupted a busy target session"),
        });
        assert!(refused.is_err());
        assert_eq!(f.state().reset.unwrap().phase, ResetPhase::Queued);
    }

    #[test]
    fn a_restart_finishes_a_queued_replacement_but_pauses_one_mid_launch() {
        for (phase, state) in [
            (ResetPhase::Queued, State::Running),
            (ResetPhase::Launching, State::Paused),
        ] {
            let f = Fixture::new();
            let mut lead = f.lead.clone();
            lead.snapshot.as_mut().unwrap().running = false;
            let records = [lead];
            control(
                &f.dir,
                "p",
                &f.team.id,
                Control::Reset {
                    id: "queued".into(),
                    session: f.lead.id.clone(),
                    clear_history: true,
                },
                &records,
            )
            .unwrap();
            modify(&f.dir, |s| {
                team(s, "p", &f.team.id)?.reset.as_mut().unwrap().phase = phase;
                Ok(())
            })
            .unwrap();
            super::super::reconcile(&f.dir, "p", &records, true).unwrap();
            reconcile(&f.dir, "p", &records, true).unwrap();
            assert_eq!(f.state().state, state);
            let mut launches = 0;
            replace_lead(&f.dir, "p", &f.team.id, &records, |_| {
                launches += 1;
                Ok(serde_json::Value::Null)
            })
            .unwrap();
            assert_eq!(launches, usize::from(state == State::Running));
        }
    }

    #[test]
    fn a_forgotten_leads_conversation_can_still_be_cleared() {
        let f = Fixture::new();
        let reset = |session: &str| {
            control(
                &f.dir,
                "p",
                &f.team.id,
                Control::Reset {
                    id: "clear".into(),
                    session: session.into(),
                    clear_history: true,
                },
                &[],
            )
        };
        assert!(reset("unknown-session").is_err());
        let queued = reset(&f.lead.id).unwrap().reset.unwrap();
        assert_eq!(queued.next_session, f.lead.id);
        assert!(queued.launch.is_none());
    }

    #[test]
    fn a_picked_preset_takes_over_a_change_waiting_on_a_forgotten_lead() {
        let f = Fixture::new();
        control(
            &f.dir,
            "p",
            &f.team.id,
            Control::OpenChat {
                id: "open".into(),
                session: f.lead.id.clone(),
                chat: "stories".into(),
                conversation: None,
                saved_context: Some("Earlier talk".into()),
            },
            &[],
        )
        .unwrap();
        let mut terminal = claude_preset();
        terminal.id = "new-lead".into();
        let t = new_lead(
            &f.dir,
            &f.project,
            "p",
            &f.team.id,
            terminal,
            "replacement".into(),
            &[],
        )
        .unwrap();
        let reset = t.reset.unwrap();
        assert_eq!(reset.id, "replacement");
        assert_eq!(reset.chat.as_deref(), Some("stories"));
        assert_eq!(reset.launch.unwrap().spec.id, reset.next_session);
        assert!(t.saved_context.contains("Earlier talk"));
    }

    #[test]
    fn a_failed_launch_for_a_forgotten_lead_can_be_replaced_or_retried() {
        for (spawned, pick_again) in [(false, true), (false, false), (true, true)] {
            let f = Fixture::new();
            let pick = |id: &str, records: &[Record]| {
                let mut terminal = claude_preset();
                terminal.id = format!("chat-{id}");
                new_lead(
                    &f.dir,
                    &f.project,
                    "p",
                    &f.team.id,
                    terminal,
                    id.into(),
                    records,
                )
            };
            let failed = continue_lead(&f.dir, &f.project, "p", &f.team.id, "", |r| match r {
                Request::List => Ok(serde_json::json!([])),
                Request::NewConversation { .. } => Err(anyhow!("codex was not found")),
                _ => panic!("Unexpected request"),
            });
            assert!(failed.is_err());
            let reset = f.state().reset.unwrap();
            assert_eq!(reset.phase, ResetPhase::Failed);
            if spawned {
                // The launch reached the service after all: it must be reconciled, not orphaned.
                let launched = session(&f.dir, &reset.next_session);
                assert!(pick("first", &[launched]).is_err());
                continue;
            }
            let picked = pick("first", &[]).unwrap();
            assert_eq!(picked.error, None);
            let reset = picked.reset.unwrap();
            assert_eq!(
                (reset.id.as_str(), reset.phase),
                ("first", ResetPhase::Queued)
            );
            replace_lead(&f.dir, "p", &f.team.id, &[], |_| Err(anyhow!("missing"))).unwrap();
            assert_eq!(f.state().reset.unwrap().phase, ResetPhase::Failed);
            if pick_again {
                assert_eq!(pick("second", &[]).unwrap().reset.unwrap().id, "second");
                continue;
            }
            let mut records: Vec<Record> = vec![];
            let result = continue_lead(&f.dir, &f.project, "p", &f.team.id, "", |r| match r {
                Request::List => Ok(serde_json::to_value(&records).unwrap()),
                Request::NewConversation {
                    request_id,
                    metadata,
                    spec,
                } => {
                    assert_eq!(request_id, "first");
                    let mut next = session(&f.dir, &spec.id);
                    next.metadata = *metadata;
                    next.request_ids = vec![request_id];
                    records.push(next);
                    Ok(serde_json::Value::Null)
                }
                _ => panic!("Unexpected request"),
            })
            .unwrap();
            assert_eq!(result.session.id, reset.next_session);
        }
    }

    #[test]
    fn resume_accepts_a_forgotten_lead() {
        for pending_reset in [false, true] {
            let f = Fixture::new();
            if pending_reset {
                control(
                    &f.dir,
                    "p",
                    &f.team.id,
                    Control::Reset {
                        id: "pending-reset".into(),
                        session: f.lead.id.clone(),
                        clear_history: true,
                    },
                    std::slice::from_ref(&f.lead),
                )
                .unwrap();
            }
            control(&f.dir, "p", &f.team.id, Control::Pause, &[]).unwrap();
            let resumed = control(&f.dir, "p", &f.team.id, Control::Resume, &[]).unwrap();
            assert_eq!(resumed.state, State::Running);
            replace_lead(&f.dir, "p", &f.team.id, &[], |_| panic!("launched")).unwrap();
            deliver(&f.dir, "p", &f.team.id, &[], |_| panic!("delivered")).unwrap();
        }
    }

    #[test]
    fn continuation_does_not_replace_authentication_access_or_configuration_failures() {
        for (failure, expected, reason) in [
            (
                crate::session::ResumeFailure::Authentication,
                FailureKind::Authentication,
                "Authentication required",
            ),
            (
                crate::session::ResumeFailure::Access,
                FailureKind::Access,
                "Access denied",
            ),
            (
                crate::session::ResumeFailure::Configuration,
                FailureKind::Configuration,
                "Bad command",
            ),
        ] {
            let f = Fixture::new();
            let mut lead = f.lead.clone();
            lead.snapshot.as_mut().unwrap().running = false;
            let error =
                continue_lead(
                    &f.dir,
                    &f.project,
                    "p",
                    &f.team.id,
                    "draft",
                    |request| match request {
                        Request::List => Ok(serde_json::to_value(vec![lead.clone()]).unwrap()),
                        Request::ChatResume { .. } => {
                            Ok(serde_json::to_value(crate::session::ChatResume::Failed {
                                error: reason.into(),
                                failure,
                            })
                            .unwrap())
                        }
                        _ => panic!("Incorrect automatic replacement"),
                    },
                )
                .unwrap_err();
            assert!(error.to_string().contains(reason));
            assert_eq!(
                error.downcast_ref::<ContinuationFailure>().unwrap().kind,
                expected
            );
            assert!(f.state().reset.is_none());
            assert!(f.state().continuation_request.is_none());
        }
    }

    #[test]
    fn uncertain_resume_retries_the_same_identity_and_never_replaces_history() {
        let f = Fixture::new();
        let mut lead = f.lead.clone();
        lead.snapshot.as_mut().unwrap().running = false;
        let mut identity = None;
        assert!(
            continue_lead(
                &f.dir,
                &f.project,
                "p",
                &f.team.id,
                "draft",
                |request| match request {
                    Request::List => Ok(serde_json::to_value(vec![lead.clone()]).unwrap()),
                    Request::ChatResume { request_id, .. } => {
                        identity = Some(request_id);
                        anyhow::bail!("lost reply")
                    }
                    _ => panic!("Unexpected launch"),
                }
            )
            .is_err()
        );
        assert_eq!(f.state().continuation_request, identity);
        let result =
            continue_lead(
                &f.dir,
                &f.project,
                "p",
                &f.team.id,
                "draft",
                |request| match request {
                    Request::List => Ok(serde_json::to_value(vec![lead.clone()]).unwrap()),
                    Request::ChatResume { request_id, .. } => {
                        assert_eq!(Some(request_id.clone()), identity);
                        lead.request_ids.push(request_id);
                        lead.snapshot.as_mut().unwrap().running = true;
                        lead.snapshot.as_mut().unwrap().generation = 2;
                        Ok(serde_json::to_value(crate::session::ChatResume::Resumed).unwrap())
                    }
                    _ => panic!("Unexpected launch"),
                },
            )
            .unwrap();
        assert_eq!(result.outcome, ContinuationOutcome::Resumed);
        assert!(result.team.reset.is_none());
    }

    #[test]
    fn lead_inbox_keeps_working_while_worker_scheduling_is_paused() {
        let f = Fixture::new();
        control(
            &f.dir,
            "p",
            &f.team.id,
            Control::Pause,
            std::slice::from_ref(&f.lead),
        )
        .unwrap();
        f.send("question", "still there?");
        let mut prompts = 0;
        deliver(
            &f.dir,
            "p",
            &f.team.id,
            std::slice::from_ref(&f.lead),
            |request| {
                if let Request::Prompt { id, .. } = request {
                    assert_eq!(id, f.lead.id);
                    prompts += 1;
                }
                Ok(serde_json::Value::Null)
            },
        )
        .unwrap();
        assert_eq!(prompts, 1);
        assert_eq!(f.state().state, State::Paused);
    }
    #[test]
    fn compact_recovery_prioritizes_outstanding_requests_and_keeps_plan_and_briefing() {
        let f = Fixture::new();
        modify(&f.dir, |s| {
            let t = team(s, "p", &f.team.id)?;
            t.checkpoint.goal = "Large checkpoint ".repeat(10000);
            t.saved_context = "Recent conversation ".repeat(1000);
            t.current_plan = "CURRENT-PLAN".into();
            t.original_briefing = "ORIGINAL-BRIEFING".into();
            t.information_requests.push(InformationRequest {
                id: "old-outstanding".into(),
                recipient: "existing".into(),
                generation: 1,
                question: "OUTSTANDING-DEPENDENCY".into(),
                response: None,
                error: None,
                task: None,
                created_ms: None,
            });
            for i in 0..30 {
                t.information_requests.push(InformationRequest {
                    id: format!("completed-{i}"),
                    recipient: "worker".into(),
                    generation: 1,
                    question: "Question".into(),
                    response: Some("Answer".repeat(300)),
                    error: None,
                    task: None,
                    created_ms: None,
                });
            }
            Ok(())
        })
        .unwrap();
        let text = recovery_text(&load(&f.dir).unwrap(), &f.state(), false).unwrap();
        assert!(text.len() <= MESSAGE_LIMIT);
        assert!(text.contains("OUTSTANDING-DEPENDENCY"));
        assert!(text.contains("CURRENT-PLAN"));
        assert!(text.contains("ORIGINAL-BRIEFING"));
        assert!(text.contains("abbreviated"));
    }

    #[test]
    fn confirmed_prompt_refusal_waits_for_a_new_ready_turn_without_becoming_uncertain() {
        let mut f = Fixture::new();
        f.send("zero", "kickoff");
        deliver(
            &f.dir,
            "p",
            &f.team.id,
            std::slice::from_ref(&f.lead),
            |request| {
                if matches!(request, Request::Prompt { .. }) {
                    return Err(
                        DeliveryRefused("Another message owns the ready prompt".into()).into(),
                    );
                }
                Ok(serde_json::Value::Null)
            },
        )
        .unwrap();
        assert!(
            f.state()
                .messages
                .iter()
                .all(|m| m.state == DeliveryState::Pending)
        );
        deliver(
            &f.dir,
            "p",
            &f.team.id,
            std::slice::from_ref(&f.lead),
            |_| panic!("retried a consumed ready prompt"),
        )
        .unwrap();
        f.lead
            .snapshot
            .as_mut()
            .unwrap()
            .status
            .agent
            .as_mut()
            .unwrap()
            .since_ms += 1;
        deliver(
            &f.dir,
            "p",
            &f.team.id,
            std::slice::from_ref(&f.lead),
            |_| Ok(serde_json::Value::Null),
        )
        .unwrap();
        assert!(
            f.state()
                .messages
                .iter()
                .all(|m| m.state == DeliveryState::Delivered)
        );
    }

    fn plan_request(f: &Fixture, id: &str) {
        f.cmd(Command::Request {
            id: id.into(),
            action: "startPlan".into(),
            settings: serde_json::json!({"goal": "Plan it"}),
        })
        .unwrap();
    }
    fn request_state(f: &Fixture, id: &str) -> WorkflowState {
        f.state()
            .requests
            .iter()
            .find(|r| r.id == id)
            .unwrap()
            .state
    }
    fn ctl(f: &Fixture, c: Control) -> Result<Team> {
        control(&f.dir, "p", &f.team.id, c, std::slice::from_ref(&f.lead))
    }

    fn claim(f: &Fixture, id: &str, state: WorkflowState, result: Option<&str>) -> Result<Team> {
        ctl(
            f,
            Control::RequestState {
                id: id.into(),
                state,
                result: result.map(Into::into),
                passive: false,
                follow: None,
                chat_id: None,
                chat_title: None,
            },
        )
    }

    #[test]
    fn pausing_a_worktree_lead_drops_unstarted_requests_it_could_not_show() {
        let f = Fixture::new();
        plan_request(&f, "plan");
        modify(&f.dir, |s| {
            s.teams[0].task = Some("tree".into());
            Ok(())
        })
        .unwrap();
        ctl(&f, Control::Pause).unwrap();
        assert_eq!(request_state(&f, "plan"), WorkflowState::Failed);
    }

    #[test]
    fn stop_holds_unstarted_requests_and_leaves_running_stages_to_settle() {
        let f = Fixture::new();
        plan_request(&f, "running-plan");
        claim(&f, "running-plan", WorkflowState::Starting, None).unwrap();
        claim(
            &f,
            "running-plan",
            WorkflowState::Running,
            Some(r#"{"sessionId":"planner","startedMs":1}"#),
        )
        .unwrap();
        f.cmd(Command::Request {
            id: "queued-auto".into(),
            action: "startAuto".into(),
            settings: serde_json::json!({"goal": "Ship it"}),
        })
        .unwrap();
        ctl(&f, Control::Stop).unwrap();
        assert_eq!(request_state(&f, "queued-auto"), WorkflowState::Held);
        // The desktop fails it only if it stops its agent; a finished one settles from its outcome.
        assert_eq!(request_state(&f, "running-plan"), WorkflowState::Running);
        ctl(
            &f,
            Control::RequestState {
                id: "running-plan".into(),
                state: WorkflowState::Failed,
                result: Some(STOPPED_BY_USER.into()),
                passive: true,
                follow: None,
                chat_id: None,
                chat_title: None,
            },
        )
        .unwrap();
        let t = f.state();
        let note = t
            .messages
            .iter()
            .find(|m| m.id == "workflow-running-plan")
            .unwrap();
        assert!(note.passive && note.text.contains("Stopped by the user"));
        assert!(!team_active(&load(&f.dir).unwrap(), &t));
    }

    #[test]
    fn paused_work_still_lets_the_lead_halt_an_auto_run() {
        let f = Fixture::new();
        ctl(&f, Control::Pause).unwrap();
        for (id, action, settings) in [
            ("pause", "pauseAuto", serde_json::json!({})),
            ("stop", "stopAuto", serde_json::json!({})),
            (
                "close",
                "closeAgent",
                serde_json::json!({"session": "fixer", "reason": "Stalled"}),
            ),
        ] {
            f.cmd(Command::Request {
                id: id.into(),
                action: action.into(),
                settings,
            })
            .unwrap();
            claim(&f, id, WorkflowState::Starting, None).unwrap();
            claim(&f, id, WorkflowState::Completed, Some("Done")).unwrap();
        }
        let error = f
            .cmd(Command::Request {
                id: "resume".into(),
                action: "resumeAuto".into(),
                settings: serde_json::json!({}),
            })
            .unwrap_err();
        assert!(error.to_string().contains("by Patchbay after a restart"));
        // A halt queued before a pause still runs; it isn't held.
        ctl(&f, Control::Resume).unwrap();
        f.cmd(Command::Request {
            id: "late-stop".into(),
            action: "stopAuto".into(),
            settings: serde_json::json!({}),
        })
        .unwrap();
        ctl(&f, Control::Pause).unwrap();
        assert_eq!(request_state(&f, "late-stop"), WorkflowState::Queued);
    }

    #[test]
    fn set_worktree_cleanup_takes_only_a_switch_and_runs_while_paused() {
        let f = Fixture::new();
        let set = |id: &str, settings| {
            f.cmd(Command::Request {
                id: id.into(),
                action: "setWorktreeCleanup".into(),
                settings,
            })
        };
        for settings in [
            serde_json::json!({}),
            serde_json::json!(true),
            serde_json::json!({"enabled": "yes"}),
            serde_json::json!({"enabled": true, "worktree": null}),
            serde_json::json!({"enabled": true, "story": "s"}),
            serde_json::json!({"enabled": true}),
        ] {
            let error = set("bad", settings).unwrap_err().to_string();
            assert!(
                error.contains("setWorktreeCleanup") || error.contains("enabled"),
                "{error}"
            );
        }
        ctl(&f, Control::Pause).unwrap();
        let on = serde_json::json!({"enabled": true, "instruction": "turn on cleanup"});
        let first = set("cleanup", on.clone()).unwrap();
        assert_eq!(
            set("cleanup", on).unwrap().requests.len(),
            first.requests.len()
        );
        let error = set(
            "cleanup",
            serde_json::json!({"enabled": false, "instruction": "turn off cleanup"}),
        )
        .unwrap_err();
        assert!(error.to_string().contains("Request ID already used"));
        assert_eq!(request_state(&f, "cleanup"), WorkflowState::Queued);
        claim(&f, "cleanup", WorkflowState::Starting, None).unwrap();
        claim(&f, "cleanup", WorkflowState::Completed, Some("Done")).unwrap();
        let instructions = lead_instructions();
        assert!(instructions.contains("`setWorktreeCleanup` settings"));
    }

    #[test]
    fn lead_leaves_enabled_cleanup_to_patchbay_and_expects_a_prompt_when_disabled() {
        let instructions = lead_instructions();
        assert!(
            instructions
                .contains("handle cleanup after `startMerge` and Auto merges without asking")
        );
        assert!(instructions.contains(
            "Explicit Auto keep always wins; explicit delete still runs the safety checks."
        ));
        assert!(instructions.contains("When disabled, Patchbay asks after `startMerge`"));
        assert!(instructions.contains("`merge` (`{mode?: \"ask\", destinationBranch?, cleanup?}`"));
    }

    #[test]
    fn a_catalog_round_trips_auto_runs_and_worktree_cleanup_to_the_team() {
        let f = Fixture::new();
        let catalog = |extra: serde_json::Value| -> Control {
            let mut value = serde_json::json!({"kind": "catalog", "presets": []});
            value
                .as_object_mut()
                .unwrap()
                .extend(extra.as_object().unwrap().clone());
            serde_json::from_value(value).unwrap()
        };
        let runs = serde_json::json!({"allowAutonomous": true, "runs": [{"runId": "run"}]});
        let on = ctl(
            &f,
            catalog(serde_json::json!({"autoWorktreeCleanup": true, "autoCatalog": runs})),
        )
        .unwrap();
        assert!(on.auto_worktree_cleanup);
        assert_eq!(serde_json::to_value(&on).unwrap()["autoCatalog"], runs);
        assert_eq!(
            serde_json::to_value(&on).unwrap()["autoWorktreeCleanup"],
            true
        );
        // A catalog without it means the setting is off.
        let off = ctl(&f, catalog(serde_json::json!({}))).unwrap();
        assert!(!off.auto_worktree_cleanup);
        assert!(off.auto_catalog.is_null());
    }

    #[test]
    fn close_agent_needs_another_agents_session_and_a_reason() {
        let f = Fixture::new();
        let close = |settings| {
            f.cmd(Command::Request {
                id: "close".into(),
                action: "closeAgent".into(),
                settings,
            })
        };
        let lead = f.team.lead.session_id.clone();
        for (settings, expected) in [
            (serde_json::json!({"reason": "Stalled"}), "session id"),
            (
                serde_json::json!({"session": "fixer", "reason": " "}),
                "non-empty string",
            ),
            (
                serde_json::json!({"session": "fixer", "reason": "Stalled", "userAsked": true}),
                "instruction",
            ),
            (
                serde_json::json!({"session": "fixer", "reason": "Stalled", "worktree": "w"}),
                "Unknown setting `worktree`",
            ),
            (
                serde_json::json!({"session": lead, "reason": "Stalled"}),
                "close itself",
            ),
        ] {
            let error = close(settings).unwrap_err().to_string();
            assert!(error.contains(expected), "{error}");
        }
        close(serde_json::json!({"session": "fixer", "reason": "Stalled", "instruction": "close fixer"}))
            .unwrap();
        let instructions = lead_instructions();
        assert!(instructions.contains("`closeAgent` settings"));
        assert!(instructions.contains("instruction"));
    }

    #[test]
    fn a_closed_fix_agents_failed_request_frees_its_worktree_for_another() {
        let f = Fixture::new();
        let fix = |id: &str| {
            f.cmd(Command::Request {
                id: id.into(),
                action: "startFix".into(),
                settings: serde_json::json!({}),
            })
        };
        fix("fix").unwrap();
        claim(&f, "fix", WorkflowState::Starting, None).unwrap();
        claim(
            &f,
            "fix",
            WorkflowState::Running,
            Some(r#"{"sessionId":"fixer","startedMs":1}"#),
        )
        .unwrap();
        assert!(fix("again").unwrap_err().to_string().contains(STAGE_ACTIVE));
        claim(&f, "fix", WorkflowState::Failed, Some("Agent closed")).unwrap();
        fix("again").unwrap();
    }

    #[test]
    fn a_start_under_way_when_work_paused_waits_held() {
        let f = Fixture::new();
        f.cmd(Command::Request {
            id: "auto".into(),
            action: "startAuto".into(),
            settings: serde_json::json!({"goal": "Ship it"}),
        })
        .unwrap();
        claim(&f, "auto", WorkflowState::Starting, None).unwrap();
        ctl(&f, Control::Pause).unwrap();
        claim(&f, "auto", WorkflowState::Waiting, Some("busy")).unwrap();
        assert_eq!(request_state(&f, "auto"), WorkflowState::Held);
        ctl(&f, Control::Resume).unwrap();
        assert_eq!(request_state(&f, "auto"), WorkflowState::Held);
    }

    fn fail(f: &Fixture, id: &str) {
        modify(&f.dir, |s| {
            let r = &mut s.runs[0];
            r.state = State::Paused;
            let j = r.jobs.iter_mut().find(|j| j.id == id).unwrap();
            j.state = JobState::Failed;
            j.error = Some("Agent finished without the required submission".into());
            Ok(())
        })
        .unwrap();
    }
    fn round(f: &Fixture) -> Run {
        super::super::read(&f.dir, "p", "round1").unwrap()
    }
    fn close(f: &Fixture, worker: &Record) -> Team {
        f.cmd(Command::Request {
            id: "close".into(),
            action: "closeAgent".into(),
            settings: serde_json::json!({"session": worker.id, "reason": "Stalled"}),
        })
        .unwrap();
        claim(f, "close", WorkflowState::Starting, None).unwrap();
        control(
            &f.dir,
            "p",
            &f.team.id,
            serde_json::from_value(serde_json::json!({
                "kind": "requestState", "id": "close", "state": "completed", "result": "Closed"
            }))
            .unwrap(),
            &[f.lead.clone(), worker.clone()],
        )
        .unwrap()
    }
    fn discard(f: &Fixture, id: &str) -> Result<Team> {
        ctl(
            f,
            Control::Discard {
                assignment: id.into(),
            },
        )
    }

    #[test]
    fn discarding_a_failed_assignment_lets_work_resume_and_auto_start() {
        let f = Fixture::new();
        f.delegate(vec![assignment("a", ResultKind::Task, &[])]);
        f.launch("a");
        fail(&f, "a");
        ctl(&f, Control::Pause).unwrap();
        let refused = ctl(&f, Control::Resume).unwrap_err().to_string();
        assert!(refused.contains("Assignment a (Codex) failed"), "{refused}");
        assert!(auto_ownership(&f.dir, "p", &f.dir, "auto", true).is_err());

        let team = discard(&f, "a").unwrap();
        assert_eq!(team.state, State::Paused);
        let note = team.messages.last().unwrap();
        assert!(note.passive && note.text.contains("The user discarded it"));
        assert_eq!(round(&f).state, State::Stopped);
        assert_eq!(round(&f).jobs[0].state, JobState::Failed);
        auto_ownership(&f.dir, "p", &f.dir, "auto", true).unwrap();
        auto_ownership(&f.dir, "p", &f.dir, "auto", false).unwrap();
        assert_eq!(ctl(&f, Control::Resume).unwrap().state, State::Running);
        assert_eq!(round(&f).state, State::Stopped);
    }

    #[test]
    fn only_a_failed_assignment_in_a_settled_round_can_be_discarded() {
        let f = Fixture::new();
        f.delegate(vec![
            assignment("a", ResultKind::Task, &[]),
            assignment("b", ResultKind::Task, &[]),
        ]);
        f.launch("a");
        assert!(
            discard(&f, "a")
                .unwrap_err()
                .to_string()
                .contains("Only a failed assignment")
        );
        fail(&f, "a");
        assert!(
            discard(&f, "a")
                .unwrap_err()
                .to_string()
                .contains("Other assignments in this round are unfinished")
        );
        assert_eq!(round(&f).state, State::Paused);
        assert!(discard(&f, "missing").is_err());
    }

    fn cancel(f: &Fixture, id: &str) -> Result<Team> {
        ctl(
            f,
            Control::Cancel {
                assignment: id.into(),
            },
        )
    }

    #[test]
    fn cancelling_a_running_assignment_marks_it_stopped_and_unblocks_its_round() {
        let f = Fixture::new();
        f.delegate(vec![assignment("a", ResultKind::Task, &[])]);
        f.launch("a");

        let team = cancel(&f, "a").unwrap();
        assert_eq!(team.state, State::Running);
        let note = team.messages.last().unwrap();
        assert!(note.passive && note.text.contains("Stopped by you"));
        let r = round(&f);
        assert_eq!(r.state, State::Stopped);
        assert_eq!(r.jobs[0].state, JobState::Failed);
        assert!(r.jobs[0].discarded);
        assert!(r.jobs[0].stopped);
        assert_eq!(r.jobs[0].error.as_deref(), Some("Stopped by you"));
        // Unblocks Auto ownership and cannot be cancelled a second time.
        auto_ownership(&f.dir, "p", &f.dir, "auto", true).unwrap();
        auto_ownership(&f.dir, "p", &f.dir, "auto", false).unwrap();
        assert!(cancel(&f, "a").is_err());
    }

    #[test]
    fn cancelling_one_assignment_keeps_siblings_running_and_cascades_dependents() {
        let f = Fixture::new();
        f.delegate(vec![
            assignment("a", ResultKind::Task, &[]),
            assignment("b", ResultKind::Task, &[]),
            assignment("c", ResultKind::Task, &["a"]),
        ]);
        f.launch("a");
        f.launch("b");

        cancel(&f, "a").unwrap();
        let r = round(&f);
        assert_eq!(r.state, State::Running);
        assert!(r.jobs[0].stopped && r.jobs[0].discarded);
        assert_eq!(r.jobs[1].state, JobState::Running);
        assert_eq!(r.jobs[2].state, JobState::Failed);
        assert!(r.jobs[2].stopped && r.jobs[2].discarded);
        assert!(
            r.jobs[2]
                .error
                .as_deref()
                .is_some_and(|e| e.contains("Needs a, which was stopped"))
        );
    }

    #[test]
    fn retrying_a_cancelled_assignment_reopens_its_settled_round() {
        let f = Fixture::new();
        f.delegate(vec![assignment("a", ResultKind::Task, &[])]);
        f.launch("a");
        cancel(&f, "a").unwrap();
        assert_eq!(round(&f).state, State::Stopped);

        ctl(
            &f,
            Control::Retry {
                assignment: "a".into(),
                terminal: None,
            },
        )
        .unwrap();
        let r = round(&f);
        assert_eq!(r.state, State::Running);
        assert_eq!(r.jobs[0].state, JobState::Pending);
        assert!(!r.jobs[0].discarded);
        assert!(!r.jobs[0].stopped);
        assert_eq!(r.jobs[0].error, None);
    }

    #[test]
    fn a_dependent_of_a_stopped_assignment_retries_only_after_its_dependency() {
        let f = Fixture::new();
        f.delegate(vec![
            assignment("a", ResultKind::Task, &[]),
            assignment("c", ResultKind::Task, &["a"]),
        ]);
        f.launch("a");
        cancel(&f, "a").unwrap();
        assert_eq!(round(&f).state, State::Stopped);

        let refused = retry(&f, "c").unwrap_err().to_string();
        assert!(refused.contains("Retry a first"), "{refused}");
        assert_eq!(round(&f).state, State::Stopped);
        retry(&f, "a").unwrap();
        retry(&f, "c").unwrap();
        let r = round(&f);
        assert_eq!(r.state, State::Running);
        assert!(r.jobs.iter().all(|j| j.state == JobState::Pending));
    }

    #[test]
    fn a_stopped_round_does_not_reopen_under_auto() {
        let f = Fixture::new();
        f.delegate(vec![assignment("a", ResultKind::Task, &[])]);
        f.launch("a");
        cancel(&f, "a").unwrap();
        auto_ownership(&f.dir, "p", &f.dir, "auto", true).unwrap();

        let refused = retry(&f, "a").unwrap_err().to_string();
        assert!(refused.contains("Auto or another owner"), "{refused}");
        assert_eq!(round(&f).state, State::Stopped);
        auto_ownership(&f.dir, "p", &f.dir, "auto", false).unwrap();
        retry(&f, "a").unwrap();
        assert_eq!(round(&f).state, State::Running);
    }

    #[test]
    fn an_integrating_assignment_cannot_be_stopped() {
        let f = Fixture::new();
        f.delegate(vec![assignment("a", ResultKind::Task, &[])]);
        f.launch("a");
        modify(&f.dir, |s| {
            s.runs[0].jobs[0].state = JobState::Integrating;
            Ok(())
        })
        .unwrap();

        let refused = cancel(&f, "a").unwrap_err().to_string();
        assert!(refused.contains("being merged"), "{refused}");
        let r = round(&f);
        assert_eq!(r.jobs[0].state, JobState::Integrating);
        assert!(!r.jobs[0].stopped);
    }

    #[test]
    fn closing_an_agent_settles_the_assignment_it_left_unreported() {
        for (failed, paused) in [(true, false), (true, true), (false, false)] {
            let f = Fixture::new();
            f.delegate(vec![assignment("a", ResultKind::Task, &[])]);
            let (_, worker) = f.launch("a");
            if failed {
                fail(&f, "a");
            }
            if paused {
                ctl(&f, Control::Pause).unwrap();
            }
            close(&f, &worker);
            let r = round(&f);
            assert_eq!(r.state, State::Stopped);
            assert_eq!(r.jobs[0].state, JobState::Failed);
            assert_eq!(
                r.jobs[0].error.as_deref() == Some("Closed by the lead: Stalled"),
                !failed
            );
            ctl(&f, Control::Resume).unwrap();
        }
    }

    #[test]
    fn closing_an_agent_keeps_other_work_in_its_round() {
        let f = Fixture::new();
        f.delegate(vec![
            assignment("a", ResultKind::Task, &[]),
            assignment("b", ResultKind::Task, &[]),
        ]);
        let (_, worker) = f.launch("a");
        close(&f, &worker);
        // The rest can start without the user, who sees nothing left to retry.
        assert_eq!(round(&f).state, State::Running);
        assert_eq!(round(&f).jobs[0].state, JobState::Failed);
        assert_eq!(round(&f).jobs[1].state, JobState::Pending);
    }

    #[test]
    fn closing_an_agent_leaves_reported_work_and_reused_sessions_alone() {
        for reused in [false, true] {
            let f = Fixture::new();
            f.delegate(vec![assignment("a", ResultKind::Task, &[])]);
            let (_, mut worker) = f.launch("a");
            if reused {
                worker.request_ids.push("started-by-the-user".into());
            } else {
                modify(&f.dir, |s| {
                    s.runs[0].jobs[0].state = JobState::Complete;
                    s.runs[0].jobs[0].summary = Some("Done".into());
                    Ok(())
                })
                .unwrap();
            }
            let before = serde_json::to_value(round(&f)).unwrap();
            close(&f, &worker);
            assert_eq!(serde_json::to_value(round(&f)).unwrap(), before);
        }
    }

    #[test]
    fn a_discarded_failure_does_not_wake_the_lead() {
        for noticed in [false, true] {
            let f = Fixture::new();
            f.delegate(vec![assignment("a", ResultKind::Task, &[])]);
            f.launch("a");
            fail(&f, "a");
            let pass = || reconcile(&f.dir, "p", std::slice::from_ref(&f.lead), false).unwrap();
            if noticed {
                pass();
            }
            discard(&f, "a").unwrap();
            pass();
            let notices: Vec<_> = f
                .state()
                .messages
                .into_iter()
                .filter(|m| m.id.starts_with("failed-"))
                .collect();
            assert_eq!(notices.len(), usize::from(noticed));
            assert!(notices.iter().all(|m| m.passive));
        }
    }

    fn report(f: &Fixture, worker: &Record) -> Team {
        f.worker_cmd(
            worker,
            Command::Report {
                summary: "Done".into(),
                outputs: vec![],
            },
        )
        .unwrap()
    }
    fn retry(f: &Fixture, id: &str) -> Result<Team> {
        ctl(
            f,
            Control::Retry {
                assignment: id.into(),
                terminal: None,
            },
        )
    }

    #[test]
    fn a_closed_assignment_never_blocks_work_while_or_after_its_round_finishes() {
        let f = Fixture::new();
        f.delegate(vec![
            assignment("a", ResultKind::Report, &[]),
            assignment("b", ResultKind::Report, &[]),
        ]);
        let (_, closed) = f.launch("a");
        let (_, other) = f.launch("b");
        close(&f, &closed);
        ctl(&f, Control::Pause).unwrap();
        ctl(&f, Control::Resume).unwrap();
        report(&f, &other);
        assert_eq!(round(&f).state, State::Stopped);
        f.cmd(Command::Delegate {
            id: "round2".into(),
            assignments: vec![assignment("c", ResultKind::Report, &[])],
        })
        .unwrap();
    }

    #[test]
    fn closing_an_agent_gives_up_on_the_assignments_that_needed_it() {
        let f = Fixture::new();
        f.delegate(vec![
            assignment("a", ResultKind::Report, &[]),
            assignment("b", ResultKind::Report, &["a"]),
            assignment("c", ResultKind::Report, &["b"]),
        ]);
        let (_, worker) = f.launch("a");
        let team = close(&f, &worker);
        assert_eq!(round(&f).state, State::Stopped);
        for id in ["b", "c"] {
            assert!(
                team.messages
                    .iter()
                    .any(|m| m.passive && m.text.contains(&format!("Assignment {id}: can't start"))),
                "{id}"
            );
        }
    }

    #[test]
    fn discarding_one_failed_assignment_keeps_the_others_to_decide() {
        for closed in [false, true] {
            let f = Fixture::new();
            f.delegate(vec![
                assignment("a", ResultKind::Report, &[]),
                assignment("c", ResultKind::Report, &[]),
            ]);
            let (_, worker) = f.launch("a");
            f.launch("c");
            fail(&f, "a");
            fail(&f, "c");
            if closed {
                close(&f, &worker);
            } else {
                discard(&f, "a").unwrap();
            }
            assert_eq!(round(&f).state, State::Paused);
            let refused = ctl(&f, Control::Resume).unwrap_err().to_string();
            assert!(refused.contains("Assignment c (Codex) failed"), "{refused}");
            let teams = reconcile(&f.dir, "p", std::slice::from_ref(&f.lead), false).unwrap();
            let failures: Vec<_> = teams[0]
                .messages
                .iter()
                .filter(|m| m.id.starts_with("failed-"))
                .map(|m| m.sender.as_str())
                .collect();
            assert_eq!(failures, ["c"]);

            retry(&f, "c").unwrap();
            let (_, again) = f.launch("c");
            report(&f, &again);
            assert_eq!(round(&f).state, State::Stopped);
        }
    }

    #[test]
    fn discarding_every_failed_assignment_stops_the_round() {
        let f = Fixture::new();
        f.delegate(vec![
            assignment("a", ResultKind::Report, &[]),
            assignment("c", ResultKind::Report, &[]),
        ]);
        f.launch("a");
        f.launch("c");
        fail(&f, "a");
        fail(&f, "c");
        discard(&f, "a").unwrap();
        assert_eq!(round(&f).state, State::Paused);
        discard(&f, "c").unwrap();
        assert_eq!(round(&f).state, State::Stopped);
        ctl(&f, Control::Resume).unwrap();
    }

    #[test]
    fn a_late_result_for_a_stopped_round_does_not_ask_the_lead_to_integrate() {
        for stop in [false, true] {
            let f = Fixture::new();
            f.delegate(vec![assignment("a", ResultKind::Code, &[])]);
            let (_, worker) = f.launch("a");
            if stop {
                ctl(&f, Control::Stop).unwrap();
            } else {
                fail(&f, "a");
                discard(&f, "a").unwrap();
            }
            std::fs::write(worker.spec.cwd.join("feature"), "feature").unwrap();
            run(git(&worker.spec.cwd).args(["add", "."])).unwrap();
            run(git(&worker.spec.cwd).args(["commit", "-m", "Feature"])).unwrap();
            let commit = head(&worker.spec.cwd).unwrap();
            let submit = || {
                f.worker_cmd(
                    &worker,
                    Command::Result {
                        summary: "Late".into(),
                        commit: commit.clone(),
                    },
                )
                .unwrap()
            };
            submit();
            let team = submit();
            let m = team
                .messages
                .iter()
                .find(|m| m.id.starts_with("result-"))
                .unwrap();
            assert!(m.passive, "{}", m.text);
            assert!(m.text.contains(&commit) && !m.text.contains("Integrate serially"));
            assert_eq!(round(&f).state, State::Stopped);
            assert_eq!(round(&f).jobs[0].commit.as_deref(), Some(commit.as_str()));
        }
    }

    #[test]
    fn a_message_for_a_discarded_assignment_does_not_pause_the_team_on_restart() {
        let f = Fixture::new();
        f.delegate(vec![assignment("a", ResultKind::Report, &[])]);
        f.launch("a");
        let send = |id: &str| {
            f.cmd(Command::Send {
                id: id.into(),
                to: "a".into(),
                text: "Check the edge case".into(),
            })
        };
        send("queued").unwrap();
        fail(&f, "a");
        discard(&f, "a").unwrap();
        ctl(&f, Control::Resume).unwrap();
        super::super::reconcile(&f.dir, "p", std::slice::from_ref(&f.lead), true).unwrap();
        let teams = reconcile(&f.dir, "p", std::slice::from_ref(&f.lead), true).unwrap();
        assert_eq!(teams[0].state, State::Running);
        let refused = send("late").unwrap_err().to_string();
        assert!(refused.contains("discarded"), "{refused}");
    }

    #[test]
    fn stop_fails_a_stage_still_launching_so_its_launch_cannot_claim_it() {
        let f = Fixture::new();
        plan_request(&f, "plan");
        claim(&f, "plan", WorkflowState::Starting, None).unwrap();
        ctl(&f, Control::Stop).unwrap();
        assert_eq!(request_state(&f, "plan"), WorkflowState::Failed);
        let error = claim(
            &f,
            "plan",
            WorkflowState::Running,
            Some(r#"{"sessionId":"planner","startedMs":1}"#),
        )
        .unwrap_err();
        assert!(
            error
                .to_string()
                .contains("Request already claimed or finished")
        );
    }

    #[test]
    fn stop_fails_an_auto_run_still_starting_but_not_a_halt() {
        let f = Fixture::new();
        for (id, action, settings) in [
            ("auto", "startAuto", serde_json::json!({"goal": "Ship it"})),
            ("halt", "stopAuto", serde_json::json!({})),
        ] {
            f.cmd(Command::Request {
                id: id.into(),
                action: action.into(),
                settings,
            })
            .unwrap();
            claim(&f, id, WorkflowState::Starting, None).unwrap();
        }
        ctl(&f, Control::Stop).unwrap();
        assert_eq!(request_state(&f, "auto"), WorkflowState::Failed);
        assert_eq!(request_state(&f, "halt"), WorkflowState::Starting);
    }

    #[test]
    fn unstarted_auto_moves_from_running_to_waiting_but_started_auto_cannot() {
        let f = Fixture::new();
        for id in ["unstarted", "started", "both"] {
            f.cmd(Command::Request {
                id: id.into(),
                action: "startAuto".into(),
                settings: serde_json::json!({"goal": "Ship it"}),
            })
            .unwrap();
        }
        claim(
            &f,
            "unstarted",
            WorkflowState::Running,
            Some(r#"{"task":"wt","starting":true,"plannedRunId":"p1"}"#),
        )
        .unwrap();
        claim(
            &f,
            "unstarted",
            WorkflowState::Waiting,
            Some("This worktree is controlled by a merge agent."),
        )
        .unwrap();
        assert_eq!(request_state(&f, "unstarted"), WorkflowState::Waiting);

        // A started run (or one with both flags) cannot transition back to waiting.
        claim(
            &f,
            "started",
            WorkflowState::Running,
            Some(r#"{"task":"wt","runId":"r1"}"#),
        )
        .unwrap();
        assert!(
            claim(&f, "started", WorkflowState::Waiting, Some("busy"))
                .unwrap_err()
                .to_string()
                .contains("Request already claimed or finished")
        );
        claim(
            &f,
            "both",
            WorkflowState::Running,
            Some(r#"{"task":"wt","starting":true,"runId":"r1"}"#),
        )
        .unwrap();
        assert!(
            claim(&f, "both", WorkflowState::Waiting, Some("busy"))
                .unwrap_err()
                .to_string()
                .contains("Request already claimed or finished")
        );

        // Non-startAuto actions cannot move from running back to waiting.
        plan_request(&f, "plan");
        claim(
            &f,
            "plan",
            WorkflowState::Running,
            Some(r#"{"sessionId":"planner","startedMs":1}"#),
        )
        .unwrap();
        assert!(
            claim(&f, "plan", WorkflowState::Waiting, Some("busy"))
                .unwrap_err()
                .to_string()
                .contains("Request already claimed or finished")
        );

        // If work is paused while waiting (or when an unstarted Auto reports waiting), core holds it.
        f.cmd(Command::Request {
            id: "paused-wait".into(),
            action: "startAuto".into(),
            settings: serde_json::json!({"goal": "Ship it"}),
        })
        .unwrap();
        claim(
            &f,
            "paused-wait",
            WorkflowState::Running,
            Some(r#"{"task":"wt","starting":true,"plannedRunId":"p2"}"#),
        )
        .unwrap();
        ctl(&f, Control::Pause).unwrap();
        assert_eq!(request_state(&f, "unstarted"), WorkflowState::Held);
        claim(&f, "paused-wait", WorkflowState::Waiting, Some("busy")).unwrap();
        assert_eq!(request_state(&f, "paused-wait"), WorkflowState::Held);
    }

    #[test]
    fn clearing_the_conversation_drops_its_held_requests() {
        let f = Fixture::new();
        plan_request(&f, "plan");
        ctl(&f, Control::Pause).unwrap();
        ctl(&f, Control::Resume).unwrap();
        assert_eq!(request_state(&f, "plan"), WorkflowState::Held);
        cleared_lead(&f, "fresh");
        assert_eq!(request_state(&f, "plan"), WorkflowState::Failed);
    }

    const SAVED_CHAT: &str = "abcdef12-3456-7890-abcd-ef1234567890";
    fn open_chat(f: &Fixture, id: &str, conversation: Option<&str>) {
        ctl(
            f,
            Control::OpenChat {
                id: id.into(),
                session: f.lead.id.clone(),
                chat: "stories".into(),
                conversation: conversation.map(Into::into),
                saved_context: Some("Saved chat: draft the onboarding stories".into()),
            },
        )
        .unwrap();
    }

    #[test]
    fn opening_a_saved_chat_resumes_its_conversation_and_hands_off_the_previous_lead() {
        let mut f = Fixture::new();
        let before = f.state().lead;
        open_chat(&f, "open", Some(SAVED_CHAT));
        let mut requests = vec![];
        replace_lead(
            &f.dir,
            "p",
            &f.team.id,
            std::slice::from_ref(&f.lead),
            |r| {
                requests.push(serde_json::to_value(&r).unwrap());
                Ok(serde_json::json!({"kind": "resumed"}))
            },
        )
        .unwrap();
        assert_eq!(requests.len(), 1);
        assert_eq!(requests[0]["op"], "resumeConversation");
        assert_eq!(requests[0]["conversation_id"], SAVED_CHAT);
        assert_eq!(requests[0]["request_id"], "open");
        f.lead.request_ids.push("open".into());
        f.lead.snapshot.as_mut().unwrap().generation = 2;
        f.lead.metadata.conversation_id = Some(SAVED_CHAT.into());
        reconcile(&f.dir, "p", std::slice::from_ref(&f.lead), false).unwrap();
        let t = f.state();
        let handoff = t.handoff.unwrap();
        assert!(handoff.clear_history && handoff.resumed);
        assert_eq!(handoff.chat.as_deref(), Some("stories"));
        let previous = handoff.previous.unwrap();
        assert_eq!(previous.session_id, before.session_id);
        assert_eq!(previous.conversation, before.conversation);
        assert_eq!(previous.preset_name, before.preset.name);
        assert_eq!(t.lead.conversation.as_deref(), Some(SAVED_CHAT));
    }

    #[test]
    fn a_saved_chat_without_provider_history_starts_fresh_under_the_same_identity() {
        let mut f = Fixture::new();
        open_chat(&f, "open", Some(SAVED_CHAT));
        let mut ops = vec![];
        replace_lead(
            &f.dir,
            "p",
            &f.team.id,
            std::slice::from_ref(&f.lead),
            |r| {
                let value = serde_json::to_value(&r).unwrap();
                ops.push((value["op"].clone(), value["request_id"].clone()));
                Ok(match r {
                    Request::ResumeConversation { .. } => {
                        serde_json::json!({"kind": "historyUnavailable", "error": "gone"})
                    }
                    _ => serde_json::Value::Null,
                })
            },
        )
        .unwrap();
        assert_eq!(
            ops,
            vec![
                ("resumeConversation".into(), "open".into()),
                ("resetConversation".into(), "open".into())
            ]
        );
        let t = f.state();
        assert!(t.reset.as_ref().unwrap().conversation.is_none());
        assert!(t.error.is_none());
        assert!(t.saved_context.contains("onboarding stories"));
        f.lead.request_ids.push("open".into());
        f.lead.snapshot.as_mut().unwrap().generation = 2;
        reconcile(&f.dir, "p", std::slice::from_ref(&f.lead), false).unwrap();
        let handoff = f.state().handoff.unwrap();
        assert!(!handoff.resumed);
        assert_eq!(handoff.chat.as_deref(), Some("stories"));
    }

    #[test]
    fn switching_chats_keeps_held_requests_for_the_project() {
        let mut f = Fixture::new();
        plan_request(&f, "plan");
        ctl(&f, Control::Pause).unwrap();
        ctl(&f, Control::Resume).unwrap();
        assert_eq!(request_state(&f, "plan"), WorkflowState::Held);
        open_chat(&f, "open", None);
        // A pending switch refuses a different replacement.
        assert!(
            ctl(
                &f,
                Control::Reset {
                    id: "open".into(),
                    session: f.lead.id.clone(),
                    clear_history: true,
                }
            )
            .is_err()
        );
        f.lead.request_ids.push("open".into());
        f.lead.snapshot.as_mut().unwrap().generation = 2;
        reconcile(&f.dir, "p", std::slice::from_ref(&f.lead), false).unwrap();
        assert!(f.state().handoff.is_some());
        assert_eq!(request_state(&f, "plan"), WorkflowState::Held);
    }

    #[test]
    fn opening_a_chat_rejects_an_invalid_conversation_id() {
        let f = Fixture::new();
        assert!(
            ctl(
                &f,
                Control::OpenChat {
                    id: "open".into(),
                    session: f.lead.id.clone(),
                    chat: "stories".into(),
                    conversation: Some("../../etc".into()),
                    saved_context: None,
                }
            )
            .is_err()
        );
        assert!(f.state().reset.is_none());
    }

    #[test]
    fn a_resumed_chat_stays_resumed_when_renamed_and_clears_saved_context() {
        let mut f = Fixture::new();
        open_chat(&f, "open", Some(SAVED_CHAT));
        replace_lead(
            &f.dir,
            "p",
            &f.team.id,
            std::slice::from_ref(&f.lead),
            |_| Ok(serde_json::json!({"kind": "resumed"})),
        )
        .unwrap();
        f.lead.request_ids.push("open".into());
        f.lead.snapshot.as_mut().unwrap().generation = 2;
        f.lead.metadata.conversation_id = Some("renamed-conversation".into());
        reconcile(&f.dir, "p", std::slice::from_ref(&f.lead), false).unwrap();
        let t = f.state();
        let handoff = t.handoff.unwrap();
        assert!(handoff.resumed);
        assert!(t.saved_context.is_empty());
    }

    #[test]
    fn new_chat_clears_previous_saved_context_and_open_chat_blocks_complete_task() {
        let mut f = Fixture::new();
        // Open a chat without provider history so its saved_context stays for fallback recovery.
        open_chat(&f, "open", None);
        assert!(f.state().saved_context.contains("onboarding stories"));
        // A task completion cannot fold into an in-flight chat switch.
        assert!(
            ctl(
                &f,
                Control::CompleteTask {
                    id: "done".into(),
                    since_ms: None,
                    worktree: None,
                }
            )
            .is_err()
        );
        f.lead.request_ids.push("open".into());
        f.lead.snapshot.as_mut().unwrap().generation = 2;
        reconcile(&f.dir, "p", std::slice::from_ref(&f.lead), false).unwrap();
        assert!(f.state().saved_context.contains("onboarding stories"));
        // Starting a new chat clears the previous chat's saved_context.
        ctl(
            &f,
            Control::Reset {
                id: "fresh".into(),
                session: f.lead.id.clone(),
                clear_history: true,
            },
        )
        .unwrap();
        f.lead.request_ids.push("fresh".into());
        f.lead.snapshot.as_mut().unwrap().generation = 3;
        reconcile(&f.dir, "p", std::slice::from_ref(&f.lead), false).unwrap();
        assert!(f.state().saved_context.is_empty());
    }

    #[test]
    fn continue_lead_keeps_pending_open_chats_saved_context() {
        let f = Fixture::new();
        open_chat(&f, "open", Some(SAVED_CHAT));
        let list = serde_json::to_value(std::slice::from_ref(&f.lead)).unwrap();
        let err = continue_lead(
            &f.dir,
            &f.project,
            "p",
            &f.team.id,
            "Previous chat A",
            |_| Ok(list.clone()),
        )
        .unwrap_err();
        assert!(err.to_string().contains("explicit conversation change"));
        assert!(f.state().saved_context.contains("onboarding stories"));
        assert!(!f.state().saved_context.contains("Previous chat A"));
    }

    #[test]
    fn a_turn_ended_since_launch_counts_as_finished() {
        let f = Fixture::new();
        let mut lead = f.lead.clone();
        let agent = lead
            .snapshot
            .as_mut()
            .unwrap()
            .status
            .agent
            .as_mut()
            .unwrap();
        agent.state = crate::status::AgentState::Review;
        agent.since_ms = 10;
        assert!(turn_ended_since(&lead, 5));
        assert!(!turn_ended_since(&lead, 20));
    }

    #[test]
    fn an_idle_or_resumed_agent_has_not_ended_its_stage_turn() {
        let f = Fixture::new();
        let mut lead = f.lead.clone();
        let snapshot = lead.snapshot.as_mut().unwrap();
        let agent = snapshot.status.agent.as_mut().unwrap();
        agent.state = crate::status::AgentState::Idle;
        agent.since_ms = 10;
        agent.authoritative = true;
        assert!(!turn_ended_since(&lead, 5));
        let snapshot = lead.snapshot.as_mut().unwrap();
        let agent = snapshot.status.agent.as_mut().unwrap();
        agent.state = crate::status::AgentState::Review;
        agent.authoritative = false;
        snapshot.status.last_output_ms = Some(5000);
        assert!(!turn_ended_since(&lead, 5));
        lead.snapshot.as_mut().unwrap().status.last_output_ms = Some(1000);
        assert!(turn_ended_since(&lead, 5));
    }

    #[test]
    fn background_work_keeps_the_stage_turn_open_while_the_prompt_is_ready() {
        let f = Fixture::new();
        let mut lead = f.lead.clone();
        let agent = lead.snapshot.as_mut().unwrap().status.agent.as_mut();
        let agent = agent.unwrap();
        agent.state = crate::status::AgentState::Review;
        agent.since_ms = 10;
        agent.background_work = true;
        assert!(!turn_ended_since(&lead, 5));
        assert!(ready(&lead));
    }

    #[test]
    fn an_external_agent_with_background_work_has_not_finished() {
        let f = Fixture::new();
        let mut agent = session(&f.dir, "stranger");
        let report = |agent: &mut Record, state, background_work| {
            let report = agent.snapshot.as_mut().unwrap().status.agent.as_mut();
            let report = report.unwrap();
            report.state = state;
            report.background_work = background_work;
        };
        let finished = || {
            let state = f.state();
            let mut messages = state.messages.iter();
            messages.any(|m| m.id.starts_with("external-finished-stranger"))
        };
        let mut records = vec![f.lead.clone()];
        for (state, background_work) in [
            (AgentState::Working, false),
            (AgentState::Review, true),
            (AgentState::Review, true),
        ] {
            report(&mut agent, state, background_work);
            records.truncate(1);
            records.push(agent.clone());
            reconcile(&f.dir, "p", &records, false).unwrap();
            assert!(!finished());
        }
        report(&mut agent, AgentState::Review, false);
        records[1] = agent;
        reconcile(&f.dir, "p", &records, false).unwrap();
        assert!(finished());
    }

    #[test]
    fn requesting_held_work_again_says_it_is_held() {
        let f = Fixture::new();
        plan_request(&f, "plan");
        ctl(&f, Control::Pause).unwrap();
        ctl(&f, Control::Resume).unwrap();
        let error = f
            .cmd(Command::Request {
                id: "plan".into(),
                action: "startPlan".into(),
                settings: serde_json::json!({"goal": "Plan it"}),
            })
            .unwrap_err();
        assert!(error.to_string().contains("Leftover work"));
    }

    #[test]
    fn paused_or_stopped_work_refuses_new_requests_and_claims() {
        let f = Fixture::new();
        plan_request(&f, "before");
        ctl(&f, Control::Pause).unwrap();
        assert_eq!(request_state(&f, "before"), WorkflowState::Held);
        let error = f
            .cmd(Command::Request {
                id: "after".into(),
                action: "startPlan".into(),
                settings: serde_json::json!({"goal": "Plan again"}),
            })
            .unwrap_err();
        assert!(error.to_string().contains("paused or stopped"));
        // A held request is never claimed, so continuing work doesn't replay it.
        assert!(
            ctl(
                &f,
                Control::RequestState {
                    id: "before".into(),
                    state: WorkflowState::Starting,
                    result: None,
                    passive: false,
                    follow: None,
                    chat_id: None,
                    chat_title: None,
                },
            )
            .is_err()
        );
        ctl(&f, Control::Stop).unwrap();
        assert!(
            ctl(
                &f,
                Control::ReleaseHeld {
                    ids: vec!["before".into()]
                }
            )
            .is_err()
        );
    }

    #[test]
    fn held_requests_wait_for_the_user_to_release_or_discard_them() {
        let f = Fixture::new();
        plan_request(&f, "plan");
        f.cmd(Command::Request {
            id: "auto".into(),
            action: "startAuto".into(),
            settings: serde_json::json!({"goal": "Ship it"}),
        })
        .unwrap();
        ctl(&f, Control::Pause).unwrap();
        ctl(&f, Control::Resume).unwrap();
        // Continue work leaves them held.
        assert_eq!(request_state(&f, "plan"), WorkflowState::Held);
        ctl(
            &f,
            Control::ReleaseHeld {
                ids: vec!["plan".into()],
            },
        )
        .unwrap();
        assert_eq!(request_state(&f, "plan"), WorkflowState::Queued);
        ctl(
            &f,
            Control::DiscardHeld {
                ids: vec!["auto".into()],
            },
        )
        .unwrap();
        assert_eq!(request_state(&f, "auto"), WorkflowState::Failed);
        let t = f.state();
        assert!(
            t.messages
                .iter()
                .any(|m| m.id == "workflow-auto" && m.passive && m.text.contains("discarded"))
        );
        // Only held requests can be released or discarded.
        assert!(
            ctl(
                &f,
                Control::DiscardHeld {
                    ids: vec!["plan".into()]
                }
            )
            .is_err()
        );
    }

    #[test]
    fn a_restart_holds_unstarted_requests_and_its_handoff_waits_for_the_user() {
        let f = Fixture::new();
        plan_request(&f, "plan");
        reconcile(&f.dir, "p", std::slice::from_ref(&f.lead), true).unwrap();
        assert_eq!(f.state().state, State::Paused);
        assert_eq!(request_state(&f, "plan"), WorkflowState::Held);
        ctl(&f, Control::Resume).unwrap();
        deliver(
            &f.dir,
            "p",
            &f.team.id,
            std::slice::from_ref(&f.lead),
            |r| {
                assert!(
                    !matches!(r, Request::Prompt { .. }),
                    "handoff started a turn"
                );
                Ok(serde_json::Value::Null)
            },
        )
        .unwrap();
        let handoff = f.state().messages.into_iter().last().unwrap();
        assert!(handoff.passive && handoff.text.contains("Held workflow requests"));
    }

    #[test]
    fn saved_workflow_team_retires_pending_notes_and_updates_a_briefed_lead_once() {
        let mut f = Fixture::new();
        f.lead.role_briefed = true;
        modify(&f.dir, |s| {
            let t = &mut s.teams[0];
            let mut raw = serde_json::to_value(&*t)?;
            raw["workflow"] = true.into();
            *t = serde_json::from_value(raw)?;
            t.recovery = false;
            append_passive(t, "mode-1".into(), "Workflow mode now applies".into())?;
            Ok(())
        })
        .unwrap();
        for _ in 0..2 {
            reconcile(&f.dir, "p", std::slice::from_ref(&f.lead), false).unwrap();
        }
        let t = f.state();
        assert_eq!(t.messages[0].id, "mode-1");
        assert_eq!(t.messages[0].state, DeliveryState::Delivered);
        let updates: Vec<_> = t
            .messages
            .iter()
            .filter(|m| m.id.starts_with(ROLE_UPDATE_NOTE))
            .collect();
        assert_eq!(updates.len(), 1);
        // Stays set until the passive role update is actually delivered.
        assert!(serde_json::to_value(&t).unwrap().get("workflow").is_some());
        let update_id = updates[0].id.clone();
        ctl(
            &f,
            Control::NotesDelivered {
                ids: vec![update_id],
            },
        )
        .unwrap();
        assert!(
            serde_json::to_value(f.state())
                .unwrap()
                .get("workflow")
                .is_none()
        );
    }

    #[test]
    fn an_already_running_legacy_lead_receives_the_updated_role_once() {
        let f = Fixture::new();
        let target = f.dir.join("pre-upgrade");
        std::fs::create_dir_all(&target).unwrap();
        let mut lead = session(&f.dir, "old-lead");
        lead.metadata.project_id = "pre-upgrade".into();
        lead.spec.briefing_inlined = true;
        lead.briefing_backup = Some(format!(
            "# Context\n\n{LEAD_ROLE_HEADING}\n\nLead instructions before stage controls."
        ));
        // Adopting an older lead sets recovery so it gets the updated role on handoff.
        let adopted = initialize(
            &f.dir,
            "pre-upgrade",
            &target,
            Initialize {
                task: None,
                session_id: lead.id.clone(),
                preset: preset(),
                paused: false,
                checkpoint: Checkpoint::default(),
                read_only_lead: false,
            },
            std::slice::from_ref(&lead),
        )
        .unwrap();
        assert!(adopted.recovery);
        // Simulate a team already running from before this upgrade (`recovery: false`).
        modify(&f.dir, |s| {
            team(s, "pre-upgrade", &adopted.id)?.recovery = false;
            Ok(())
        })
        .unwrap();
        reconcile(&f.dir, "pre-upgrade", std::slice::from_ref(&lead), false).unwrap();
        let after_first = list(&f.dir, "pre-upgrade").unwrap().pop().unwrap();
        let updates: Vec<_> = after_first
            .messages
            .iter()
            .filter(|m| m.id.starts_with(ROLE_UPDATE_NOTE))
            .collect();
        assert_eq!(updates.len(), 1);
        assert!(updates[0].passive);
        assert!(updates[0].text.contains(LEAD_CONTRACT_MARKER));
        // Subsequent reconciles do not queue the role update again.
        reconcile(&f.dir, "pre-upgrade", std::slice::from_ref(&lead), false).unwrap();
        let after_second = list(&f.dir, "pre-upgrade").unwrap().pop().unwrap();
        assert_eq!(
            after_second
                .messages
                .iter()
                .filter(|m| m.id.starts_with(ROLE_UPDATE_NOTE))
                .count(),
            1
        );

        // Both the briefing and an earlier update carry the previous contract marker.
        let mut prior_lead = lead.clone();
        prior_lead.briefing_backup = Some(format!(
            "{LEAD_ROLE_HEADING}\n#### Chat mode\nRead `team.autoCatalog.runs`. Unknown setting keys and wrong types are rejected."
        ));
        assert!(!has_current_role(
            prior_lead.briefing_backup.as_deref().unwrap()
        ));
        modify(&f.dir, |s| {
            let t = team(s, "pre-upgrade", &adopted.id)?;
            t.messages.clear();
            append_passive(
                t,
                format!("{ROLE_UPDATE_NOTE}1"),
                "Unknown setting keys and wrong types are rejected.".into(),
            )?;
            Ok(())
        })
        .unwrap();
        reconcile(
            &f.dir,
            "pre-upgrade",
            std::slice::from_ref(&prior_lead),
            false,
        )
        .unwrap();
        let after_upgrade = list(&f.dir, "pre-upgrade").unwrap().pop().unwrap();
        let refreshed: Vec<_> = after_upgrade
            .messages
            .iter()
            .filter(|m| m.id.starts_with(ROLE_UPDATE_NOTE))
            .collect();
        assert_eq!(refreshed.len(), 2);
        assert!(refreshed[1].text.contains(LEAD_CONTRACT_MARKER));
    }

    #[test]
    fn saved_workflow_team_resuming_gets_full_role_in_handoff_without_duplicate_note() {
        let mut f = Fixture::new();
        f.lead.role_briefed = true;
        // Same conversation with an unchanged handoff hash before the restart.
        let same_hash = modify(&f.dir, |s| {
            let t = &s.teams[0];
            Ok(handoff_hash(&short_recovery_text(s, t)?))
        })
        .unwrap();
        modify(&f.dir, |s| {
            let t = &mut s.teams[0];
            let mut raw = serde_json::to_value(&*t)?;
            raw["workflow"] = true.into();
            *t = serde_json::from_value(raw)?;
            t.last_handoff = Some(HandoffRecord {
                conversation: t.lead.conversation.clone(),
                generation: t.lead.generation,
                hash: same_hash,
                compaction_ms: t.last_compaction_ms,
            });
            t.recovery = true;
            Ok(())
        })
        .unwrap();
        reconcile(&f.dir, "p", std::slice::from_ref(&f.lead), false).unwrap();
        assert!(f.state().retired_workflow);
        deliver(
            &f.dir,
            "p",
            &f.team.id,
            std::slice::from_ref(&f.lead),
            |_| Ok(serde_json::Value::Null),
        )
        .unwrap();
        let after_deliver = f.state();
        assert!(!after_deliver.recovery);
        // Stays set until the passive handoff carrying the role is actually delivered.
        assert!(after_deliver.retired_workflow);
        let handoff = after_deliver
            .messages
            .iter()
            .find(|m| is_handoff(m))
            .expect("handoff with full role");
        assert!(handoff.passive);
        assert!(handoff.text.contains(LEAD_CONTRACT_MARKER));
        // Next reconcile must not queue a second full role-update note while the handoff waits.
        reconcile(&f.dir, "p", std::slice::from_ref(&f.lead), false).unwrap();
        assert!(
            !f.state()
                .messages
                .iter()
                .any(|m| m.id.starts_with(ROLE_UPDATE_NOTE))
        );
        // A second recovery before the user's next message keeps the full role update.
        modify(&f.dir, |s| {
            s.teams[0].recovery = true;
            Ok(())
        })
        .unwrap();
        deliver(
            &f.dir,
            "p",
            &f.team.id,
            std::slice::from_ref(&f.lead),
            |_| Ok(serde_json::Value::Null),
        )
        .unwrap();
        let after_second = f.state();
        assert!(after_second.retired_workflow);
        let second_handoff = after_second
            .messages
            .iter()
            .find(|m| is_handoff(m) && m.state == DeliveryState::Pending)
            .expect("handoff keeps full role across repeated recovery");
        assert!(second_handoff.text.contains(LEAD_CONTRACT_MARKER));
        let handoff_id = second_handoff.id.clone();
        // Once the user's message delivers the handoff, retired_workflow clears.
        ctl(
            &f,
            Control::NotesDelivered {
                ids: vec![handoff_id],
            },
        )
        .unwrap();
        assert!(!f.state().retired_workflow);
    }

    #[test]
    fn saved_workflow_team_with_full_recovery_handoff_does_not_repeat_role_update() {
        let mut f = Fixture::new();
        f.lead.role_briefed = true;
        modify(&f.dir, |s| {
            let t = &mut s.teams[0];
            let mut raw = serde_json::to_value(&*t)?;
            raw["workflow"] = true.into();
            *t = serde_json::from_value(raw)?;
            t.last_handoff = None;
            t.recovery = true;
            Ok(())
        })
        .unwrap();
        deliver(
            &f.dir,
            "p",
            &f.team.id,
            std::slice::from_ref(&f.lead),
            |_| Ok(serde_json::Value::Null),
        )
        .unwrap();
        assert!(f.state().retired_workflow);
        reconcile(&f.dir, "p", std::slice::from_ref(&f.lead), false).unwrap();
        let handoff_id = f
            .state()
            .messages
            .iter()
            .find(|m| m.text.contains(LEAD_CONTRACT_MARKER))
            .map(|m| m.id.clone())
            .unwrap();
        assert_eq!(
            f.state()
                .messages
                .iter()
                .filter(|m| m.text.contains(LEAD_CONTRACT_MARKER))
                .count(),
            1
        );
        ctl(
            &f,
            Control::NotesDelivered {
                ids: vec![handoff_id],
            },
        )
        .unwrap();
        assert!(!f.state().retired_workflow);
    }

    #[test]
    fn retired_workflow_with_undelivered_role_update_waits_without_duplicating() {
        let mut f = Fixture::new();
        f.lead.role_briefed = true;
        for state in [
            DeliveryState::Pending,
            DeliveryState::Sending,
            DeliveryState::Uncertain,
        ] {
            modify(&f.dir, |s| {
                let t = &mut s.teams[0];
                t.messages.clear();
                t.recovery = false;
                note_updated_role(t)?;
                t.messages.last_mut().unwrap().state = state;
                let mut raw = serde_json::to_value(&*t)?;
                raw["workflow"] = true.into();
                *t = serde_json::from_value(raw)?;
                Ok(())
            })
            .unwrap();
            reconcile(&f.dir, "p", std::slice::from_ref(&f.lead), false).unwrap();
            let t = f.state();
            assert!(t.retired_workflow, "kept while {state:?}");
            assert_eq!(
                t.messages
                    .iter()
                    .filter(|m| m.id.starts_with(ROLE_UPDATE_NOTE))
                    .count(),
                1,
                "no duplicate while {state:?}"
            );
        }
        modify(&f.dir, |s| {
            s.teams[0].messages.last_mut().unwrap().state = DeliveryState::Pending;
            Ok(())
        })
        .unwrap();
        let note_id = f.state().messages.last().unwrap().id.clone();
        ctl(&f, Control::NotesDelivered { ids: vec![note_id] }).unwrap();
        assert!(!f.state().retired_workflow);
    }

    #[test]
    fn stop_fails_running_unstarted_auto_but_not_started_auto() {
        let f = Fixture::new();
        for (id, payload) in [
            (
                "unstarted",
                r#"{"task":"wt","starting":true,"plannedRunId":"p1"}"#,
            ),
            ("started", r#"{"task":"wt","runId":"r1"}"#),
        ] {
            f.cmd(Command::Request {
                id: id.into(),
                action: "startAuto".into(),
                settings: serde_json::json!({"goal": "Ship it"}),
            })
            .unwrap();
            claim(&f, id, WorkflowState::Running, Some(payload)).unwrap();
        }
        ctl(&f, Control::Stop).unwrap();
        assert_eq!(request_state(&f, "unstarted"), WorkflowState::Failed);
        assert_eq!(request_state(&f, "started"), WorkflowState::Running);
    }

    #[test]
    fn replacement_lead_with_current_role_clears_retired_workflow() {
        let f = Fixture::new();
        modify(&f.dir, |s| {
            let t = &mut s.teams[0];
            t.retired_workflow = true;
            t.reset = Some(Reset {
                id: "reset-1".into(),
                next_session: "lead-2".into(),
                conversation: None,
                phase: ResetPhase::Launching,
                error: None,
                clear_history: true,
                complete_task: false,
                interrupt_current: false,
                chat: None,
                launch: None,
                resumed: false,
            });
            Ok(())
        })
        .unwrap();
        let mut replacement = f.lead.clone();
        replacement.id = "lead-2".into();
        replacement.role_briefed = true;
        replacement.request_ids = vec!["reset-1".into()];
        reconcile(&f.dir, "p", &[f.lead.clone(), replacement], false).unwrap();
        assert!(!f.state().retired_workflow);
    }

    #[test]
    fn repeated_recovery_keeps_full_role_for_unbriefed_lead_before_delivery() {
        let mut f = Fixture::new();
        f.lead.role_briefed = false;
        modify(&f.dir, |s| {
            let t = &mut s.teams[0];
            t.messages.clear();
            t.last_handoff = None;
            t.retired_workflow = false;
            t.recovery = true;
            Ok(())
        })
        .unwrap();
        deliver(
            &f.dir,
            "p",
            &f.team.id,
            std::slice::from_ref(&f.lead),
            |_| Ok(serde_json::Value::Null),
        )
        .unwrap();
        let first_handoff = f
            .state()
            .messages
            .iter()
            .find(|m| is_handoff(m) && m.state == DeliveryState::Pending)
            .cloned()
            .expect("first recovery appends a pending full-role handoff");
        assert!(first_handoff.text.contains(LEAD_CONTRACT_MARKER));
        // Second passive recovery before delivery must not treat the pending handoff as delivered.
        modify(&f.dir, |s| {
            let t = &mut s.teams[0];
            t.recovery = true;
            t.last_handoff = Some(HandoffRecord {
                conversation: t.lead.conversation.clone(),
                generation: t.lead.generation,
                hash: "other".into(),
                compaction_ms: t.last_compaction_ms,
            });
            Ok(())
        })
        .unwrap();
        deliver(
            &f.dir,
            "p",
            &f.team.id,
            std::slice::from_ref(&f.lead),
            |_| Ok(serde_json::Value::Null),
        )
        .unwrap();
        let second_handoff = f
            .state()
            .messages
            .iter()
            .find(|m| is_handoff(m) && m.state == DeliveryState::Pending)
            .cloned()
            .expect("second recovery keeps a pending full-role handoff");
        assert!(second_handoff.text.contains(LEAD_CONTRACT_MARKER));
        assert_eq!(
            f.state()
                .messages
                .iter()
                .filter(|m| is_handoff(m) && m.text.contains(LEAD_CONTRACT_MARKER))
                .count(),
            1
        );
        // Once delivered, lead_knows_role recognizes it.
        ctl(
            &f,
            Control::NotesDelivered {
                ids: vec![second_handoff.id],
            },
        )
        .unwrap();
        assert!(lead_knows_role(&f.state(), Some(&f.lead)));
    }

    #[test]
    fn lead_answers_directly_and_queues_auto_runs_on_request() {
        let instructions = lead_instructions();
        let section = |heading: &str| {
            let start = instructions.find(heading).expect(heading);
            let rest = &instructions[start + heading.len()..];
            rest[..rest.find("\n###").unwrap_or(rest.len())].to_string()
        };
        let chat = section("#### Answers and changes");
        assert!(chat.contains("Answer questions, explain code and discuss ideas yourself"));
        assert!(chat.contains("Never edit project files, commit"));
        assert!(chat.contains("start an agent for it without asking permission"));
        assert!(chat.contains("Don't propose epics, features or stories"));
        assert!(!instructions.contains("Workflow mode"));
        assert!(!instructions.contains("Chat mode"));
        assert!(instructions.contains("queue Auto runs"));
        assert!(instructions.contains("named board stories by their own `story` id"));
        assert!(instructions.contains("`resumeOnUsageReset: true`"));
        assert!(instructions.contains("Never approve a merge for the user"));
    }

    #[test]
    fn start_task_runs_without_sub_builders_skips_limit_and_keeps_chat_id() {
        let f = Fixture::new();
        // Turn sub-builders off (no worker role) and clear checkpoint goal.
        ctl(
            &f,
            Control::Catalog {
                models: BTreeMap::new(),
                presets: vec![f.team.lead.preset.clone()],
                roles: BTreeMap::new(),
                council: CouncilSettings::default(),
                auto_worktree_cleanup: false,
                auto_catalog: serde_json::Value::Null,
                read_only_lead: None,
            },
        )
        .unwrap();
        assert!(!sub_builders_enabled(&f.state()));

        // startTask request is accepted and preserves chatId.
        let team = f
            .cmd(Command::Request {
                id: "qt-1".into(),
                action: "startTask".into(),
                settings: serde_json::json!({
                    "instructions": "Take a screenshot",
                    "chatId": "chat-a",
                    "chatTitle": "Home"
                }),
            })
            .unwrap();
        let req = team.requests.iter().find(|r| r.id == "qt-1").unwrap();
        assert_eq!(req.action, WorkflowAction::StartTask);
        assert_eq!(req.chat_id.as_deref(), Some("chat-a"));
        assert_eq!(req.chat_title.as_deref(), Some("Home"));

        // Control::RequestState also fills chatId when not in settings.
        f.cmd(Command::Request {
            id: "qt-2".into(),
            action: "startTask".into(),
            settings: serde_json::json!({ "instructions": "Export CSV" }),
        })
        .unwrap();
        let team = ctl(
            &f,
            Control::RequestState {
                id: "qt-2".into(),
                state: WorkflowState::Starting,
                result: None,
                passive: false,
                follow: None,
                chat_id: Some("chat-b".into()),
                chat_title: Some("Exports".into()),
            },
        )
        .unwrap();
        let req2 = team.requests.iter().find(|r| r.id == "qt-2").unwrap();
        assert_eq!(req2.chat_id.as_deref(), Some("chat-b"));
        assert_eq!(req2.chat_title.as_deref(), Some("Exports"));

        // Shared task delegation succeeds even with sub-builders off and no checkpoint.
        f.cmd(Command::DelegateShared {
            id: "qt-1".into(),
            assignments: vec![assignment("qt-1", ResultKind::Task, &[])],
            worktree: None,
        })
        .unwrap();
        f.cmd(Command::DelegateShared {
            id: "qt-2".into(),
            assignments: vec![assignment("qt-2", ResultKind::Task, &[])],
            worktree: None,
        })
        .unwrap();

        // Set team concurrency limit to 1; two task jobs both launch concurrently.
        ctl(
            &f,
            Control::Settings {
                workers: vec![f.team.lead.preset.clone()],
                limit: 1,
            },
        )
        .unwrap();
        let mut launched_dirs = Vec::new();
        let mut launched_envs = Vec::new();
        let mut launched_briefings = Vec::new();
        for id in ["qt-1", "qt-2"] {
            let run = launch(&f.dir, "p", id, id, &f.project, |l| {
                launched_envs.push(l.spec.env.get(OUTPUTS_ENV).cloned());
                launched_dirs.push(l.spec.command.clone());
                let briefing =
                    std::fs::read_to_string(&l.spec.env[crate::context::CONTEXT_ENV]).unwrap();
                launched_briefings.push(briefing);
                Ok(format!("worker-{id}"))
            })
            .unwrap();
            assert_eq!(run.jobs[0].state, JobState::Running);
        }
        // Each task gets its own outputs folder under <git-common-dir>/patchbay/outputs/<id>
        // and the task briefing with the iOS simulator hint.
        let out1 = launched_envs[0].as_deref().unwrap();
        assert!(Path::new(out1).is_dir());
        assert!(out1.ends_with("qt-1"));
        assert!(!out1.starts_with(r"\\?\"));
        assert!(launched_briefings[0].contains("$PATCHBAY_OUTPUTS"));
        assert!(!launched_briefings[0].contains(" $PATCHBAY_CLI "));
        assert!(launched_briefings[0].contains("xcrun simctl io booted"));
    }

    #[test]
    fn team_report_validates_and_stores_outputs() {
        let f = Fixture::new();
        ctl(
            &f,
            Control::Catalog {
                models: BTreeMap::new(),
                presets: vec![f.team.lead.preset.clone()],
                roles: BTreeMap::new(),
                council: CouncilSettings::default(),
                auto_worktree_cleanup: false,
                auto_catalog: serde_json::Value::Null,
                read_only_lead: None,
            },
        )
        .unwrap();
        f.cmd(Command::Request {
            id: "qt-out".into(),
            action: "startTask".into(),
            settings: serde_json::json!({ "instructions": "Take screenshot" }),
        })
        .unwrap();
        f.cmd(Command::DelegateShared {
            id: "qt-out".into(),
            assignments: vec![assignment("qt-out", ResultKind::Task, &[])],
            worktree: None,
        })
        .unwrap();
        let run = launch(&f.dir, "p", "qt-out", "qt-out", &f.project, |_| {
            Ok("worker-qt".into())
        })
        .unwrap();
        let job_req_id = run.jobs[0].request_id.clone();
        let mut worker = session(&f.dir, "worker-qt");
        worker.request_ids = vec![job_req_id.clone()];
        let records = vec![f.lead.clone(), worker.clone()];
        let worker_launch = LaunchContext {
            generation: Some(1),
            project_id: "p".into(),
            task: None,
            agent_session: "worker-qt".into(),
            role: Role::Component,
        };

        // Missing file is rejected naming the path.
        let missing = f.dir.join("does-not-exist.png").display().to_string();
        let err = command(
            &f.dir,
            &f.project,
            &worker_launch,
            &records,
            Command::Report {
                summary: "Captured".into(),
                outputs: vec![missing.clone()],
            },
        )
        .unwrap_err()
        .to_string();
        assert!(
            err.contains(&missing),
            "error should name missing path: {err}"
        );

        // Relative path is rejected.
        assert!(
            command(
                &f.dir,
                &f.project,
                &worker_launch,
                &records,
                Command::Report {
                    summary: "Captured".into(),
                    outputs: vec!["relative.png".into()],
                },
            )
            .is_err()
        );

        // Existing regular file succeeds and stores outputs + reported_ms.
        let out_dir = outputs_dir(&f.dir, "qt-out").unwrap();
        let file_path = out_dir.join("screen.png");
        std::fs::write(&file_path, b"\x89PNG\r\n\x1a\n").unwrap();
        let abs = file_path.display().to_string();
        command(
            &f.dir,
            &f.project,
            &worker_launch,
            &records,
            Command::Report {
                summary: "Captured home screen".into(),
                outputs: vec![abs.clone()],
            },
        )
        .unwrap();
        let saved_run = read(&f.dir, "p", "qt-out").unwrap();
        assert_eq!(saved_run.jobs[0].state, JobState::Complete);
        assert_eq!(saved_run.jobs[0].outputs, vec![abs.clone()]);
        assert!(saved_run.jobs[0].reported_ms.is_some());
        assert!(job_done(&saved_run.jobs[0]));
    }

    #[test]
    fn quick_task_report_marks_other_chat_after_new_chat_clears_active_chat() {
        let f = Fixture::new();
        f.cmd(Command::Request {
            id: "qt-newchat".into(),
            action: "startTask".into(),
            settings: serde_json::json!({ "instructions": "Export summary" }),
        })
        .unwrap();
        control(
            &f.dir,
            "p",
            &f.team.id,
            Control::RequestState {
                id: "qt-newchat".into(),
                state: WorkflowState::Starting,
                result: None,
                passive: false,
                follow: None,
                chat_id: Some("chat-a".into()),
                chat_title: Some("Promo".into()),
            },
            std::slice::from_ref(&f.lead),
        )
        .unwrap();
        f.cmd(Command::DelegateShared {
            id: "qt-newchat".into(),
            assignments: vec![assignment("qt-newchat", ResultKind::Task, &[])],
            worktree: None,
        })
        .unwrap();
        let run = launch(&f.dir, "p", "qt-newchat", "qt-newchat", &f.project, |_| {
            Ok("worker-newchat".into())
        })
        .unwrap();
        let job_req_id = run.jobs[0].request_id.clone();
        let mut worker = session(&f.dir, "worker-newchat");
        worker.request_ids = vec![job_req_id.clone()];
        let records = vec![f.lead.clone(), worker.clone()];
        let worker_launch = LaunchContext {
            generation: Some(1),
            project_id: "p".into(),
            task: None,
            agent_session: "worker-newchat".into(),
            role: Role::Component,
        };

        // Simulate switching to a brand new chat (active_chat becomes None).
        modify(&f.dir, |s| {
            s.teams[0].active_chat = None;
            Ok(())
        })
        .unwrap();

        command(
            &f.dir,
            &f.project,
            &worker_launch,
            &records,
            Command::Report {
                summary: "Exported".into(),
                outputs: vec![],
            },
        )
        .unwrap();
        let report_msg = f
            .state()
            .messages
            .into_iter()
            .find(|m| m.id == format!("report-{job_req_id}"))
            .unwrap();
        assert!(
            report_msg
                .text
                .starts_with("Task qt-newchat finished (from another chat 'Promo'):"),
            "unexpected report text: {}",
            report_msg.text
        );
    }

    #[test]
    fn new_chat_starts_clean_and_retains_open_work_and_pending_messages() {
        let mut f = Fixture::new();
        f.cmd(Command::Checkpoint {
            checkpoint: Checkpoint {
                goal: "Old chat goal".into(),
                constraints: "Old constraint".into(),
                decisions: "Old decision".into(),
                remaining: "Old remaining".into(),
                validation: "Old validation".into(),
            },
        })
        .unwrap();
        retain_briefing(&f.dir, "p", &f.team.id, "Old original briefing").unwrap();
        modify(&f.dir, |s| {
            let t = team(s, "p", &f.team.id)?;
            t.current_plan = "Old saved plan".into();
            t.saved_context = "Old saved conversation".into();
            Ok(())
        })
        .unwrap();
        // Settled round (report submitted) and open round (running worker).
        f.cmd(Command::DelegateShared {
            id: "round-settled".into(),
            assignments: vec![assignment("done-worker", ResultKind::Report, &[])],
            worktree: None,
        })
        .unwrap();
        let mut done_worker = None;
        super::super::launch(
            &f.dir,
            "p",
            "round-settled",
            "done-worker",
            &f.project,
            |l| {
                let sid =
                    crate::model::task_session_id("p", l.scope, &l.terminal.id, l.task.as_deref());
                let mut r = session(&l.spec.cwd, &sid);
                r.metadata.component_id = WORKER_SCOPE.into();
                r.metadata.task = l.task;
                r.request_ids = vec![l.request_id];
                if let Some(path) = context::owned_briefing(&l.spec) {
                    context::remove_owned_briefing_file(&path);
                }
                done_worker = Some(r);
                Ok(sid)
            },
        )
        .unwrap();
        f.worker_cmd(
            done_worker.as_ref().unwrap(),
            Command::Report {
                summary: "Settled worker result".into(),
                outputs: vec![],
            },
        )
        .unwrap();
        f.cmd(Command::DelegateShared {
            id: "round-open".into(),
            assignments: vec![assignment("open-worker", ResultKind::Report, &[])],
            worktree: None,
        })
        .unwrap();
        // Settled and open workflow requests.
        plan_request(&f, "wf-settled");
        ctl(
            &f,
            Control::RequestState {
                id: "wf-settled".into(),
                state: WorkflowState::Completed,
                result: Some("Done".into()),
                passive: false,
                follow: None,
                chat_id: None,
                chat_title: None,
            },
        )
        .unwrap();
        plan_request(&f, "wf-open");
        // Settled and open information requests + an unread pending message + prior status.
        f.cmd(Command::Status {
            step: "reviewing".into(),
            note: Some("Old chat status".into()),
        })
        .unwrap();
        let existing = session(&f.dir, "existing");
        modify(&f.dir, |s| {
            let t = team(s, "p", &f.team.id)?;
            t.information_requests.push(InformationRequest {
                id: "info-settled".into(),
                recipient: existing.id.clone(),
                generation: 1,
                question: "Answered question".into(),
                response: Some("Answered".into()),
                error: None,
                task: None,
                created_ms: None,
            });
            t.information_requests.push(InformationRequest {
                id: "info-open".into(),
                recipient: existing.id.clone(),
                generation: 1,
                question: "Still open question".into(),
                response: None,
                error: None,
                task: None,
                created_ms: None,
            });
            Ok(())
        })
        .unwrap();
        f.send("unread-msg", "Unread lead update");

        // Confirm New chat / Clear lead context while `existing` is still running.
        control(
            &f.dir,
            "p",
            &f.team.id,
            Control::Reset {
                id: "new-chat".into(),
                session: f.lead.id.clone(),
                clear_history: true,
            },
            &[f.lead.clone(), existing.clone()],
        )
        .unwrap();
        let mut lead = f.lead.clone();
        lead.request_ids.push("new-chat".into());
        lead.snapshot.as_mut().unwrap().generation = 2;
        reconcile(&f.dir, "p", &[lead.clone(), existing.clone()], false).unwrap();
        let t = f.state();
        assert!(t.status.is_none());
        assert!(t.checkpoint.is_empty());
        assert!(t.current_plan.is_empty());
        assert!(t.saved_context.is_empty());
        assert!(t.original_briefing.is_empty());
        assert!(t.finished.rounds.contains("round-settled"));
        assert!(!t.finished.rounds.contains("round-open"));
        assert!(t.finished.workflows.contains("wf-settled"));
        assert!(!t.finished.workflows.contains("wf-open"));
        assert!(t.finished.information.contains("info-settled"));
        assert!(!t.finished.information.contains("info-open"));
        // Visible handoff summary omits empty checkpoint labels and counts only open rounds.
        let handoff_text = &t.handoff.as_ref().unwrap().text;
        assert!(!handoff_text.contains("Goal:"));
        assert!(!handoff_text.contains("Constraints:"));
        assert!(!handoff_text.contains("Decisions:"));
        assert!(!handoff_text.contains("Remaining:"));
        assert!(!handoff_text.contains("Validation:"));
        assert!(handoff_text.contains("Retained delegation rounds: 1."));
        // Pending messages stay undelivered for the new chat's lead.
        assert!(
            t.messages
                .iter()
                .any(|m| m.id == "unread-msg" && m.state == DeliveryState::Pending)
        );
        // `retain_briefing` must not refill the cleared briefing with old text.
        retain_briefing(&f.dir, "p", &f.team.id, "Old original briefing").unwrap();
        assert!(f.state().original_briefing.is_empty());
        // `recovery_text` keeps open work and omits settled items and empty sections.
        let text = recovery_text(&load(&f.dir).unwrap(), &t, true).unwrap();
        assert!(text.contains("round-open"));
        assert!(text.contains("wf-open"));
        assert!(text.contains("info-open"));
        assert!(!text.contains("round-settled"));
        assert!(!text.contains("wf-settled"));
        assert!(!text.contains("info-settled"));
        assert!(!text.contains("Old chat goal"));
        assert!(!text.contains("Old saved plan"));
        assert!(!text.contains("Old saved conversation"));
        assert!(!text.contains("Old original briefing"));
        assert!(!text.contains("Checkpoint:"));
        assert!(!text.contains("Original briefing:"));
        assert!(!text.contains("Current saved plan:"));
        assert!(!text.contains("Saved conversation"));
        // `replacement_note` omits empty checkpoint lines and checkpoint wording when empty.
        assert_eq!(replacement_note(&Checkpoint::default()), REPLACEMENT_NOTE);
        assert!(!replacement_note(&Checkpoint::default()).contains("checkpoint"));
        let partial = replacement_note(&Checkpoint {
            goal: "Only goal".into(),
            ..Default::default()
        });
        assert!(partial.contains(REPLACEMENT_CHECKPOINT_NOTE));
        assert!(partial.contains("Goal: Only goal"));
        assert!(!partial.contains("Constraints:"));
        assert!(!partial.contains("Validation:"));

        // Opening a saved chat without provider history keeps its fallback context and checkpoint.
        f.lead = lead.clone();
        f.cmd(Command::Checkpoint {
            checkpoint: Checkpoint {
                goal: "Keep for reopen".into(),
                ..Default::default()
            },
        })
        .unwrap();
        control(
            &f.dir,
            "p",
            &f.team.id,
            Control::OpenChat {
                id: "reopen".into(),
                session: lead.id.clone(),
                chat: "earlier".into(),
                conversation: None,
                saved_context: Some("Earlier fallback transcript".into()),
            },
            std::slice::from_ref(&lead),
        )
        .unwrap();
        lead.request_ids.push("reopen".into());
        lead.snapshot.as_mut().unwrap().generation = 3;
        reconcile(&f.dir, "p", &[lead, existing], false).unwrap();
        let reopened = f.state();
        assert_eq!(reopened.checkpoint.goal, "Keep for reopen");
        assert!(
            reopened
                .saved_context
                .contains("Earlier fallback transcript")
        );
        assert!(
            reopened
                .handoff
                .as_ref()
                .unwrap()
                .text
                .contains("Goal: Keep for reopen")
        );
    }

    #[test]
    fn same_conversation_skips_unchanged_handoff_and_sends_only_delta_when_work_changes() {
        let mut f = Fixture::new();
        retain_briefing(&f.dir, "p", &f.team.id, "Original project briefing").unwrap();
        modify(&f.dir, |s| {
            let t = team(s, "p", &f.team.id)?;
            t.current_plan = "Saved plan content".into();
            Ok(())
        })
        .unwrap();
        // Initial handoff is queued passively and confirmed delivered via NotesDelivered.
        deliver(
            &f.dir,
            "p",
            &f.team.id,
            std::slice::from_ref(&f.lead),
            |_| panic!("idle handoff should wait passively"),
        )
        .unwrap();
        let initial = f.state().messages.last().unwrap().clone();
        assert!(initial.passive && initial.text.contains("Build feature"));
        ctl(
            &f,
            Control::NotesDelivered {
                ids: vec![initial.id.clone()],
            },
        )
        .unwrap();
        assert!(f.state().last_handoff.is_some());

        // Relaunch (restart + generation bump in same conversation, even with growing saved_context)
        // and Continue work with no compaction and no state change: send nothing.
        modify(&f.dir, |s| {
            let t = team(s, "p", &f.team.id)?;
            t.saved_context = "User: hello\nLead: hi".into();
            Ok(())
        })
        .unwrap();
        f.lead.snapshot.as_mut().unwrap().generation = 2;
        reconcile(&f.dir, "p", std::slice::from_ref(&f.lead), true).unwrap();
        ctl(&f, Control::Pause).unwrap();
        control(
            &f.dir,
            "p",
            &f.team.id,
            Control::Resume,
            std::slice::from_ref(&f.lead),
        )
        .unwrap();
        let before_count = f.state().messages.len();
        deliver(
            &f.dir,
            "p",
            &f.team.id,
            std::slice::from_ref(&f.lead),
            |_| panic!("unchanged same-conversation relaunch should not prompt"),
        )
        .unwrap();
        assert_eq!(f.state().messages.len(), before_count);
        assert!(!f.state().recovery);

        // A change to open work in the same conversation needs only a delta.
        plan_request(&f, "new-plan");
        // Hold the request so it changes the handoff without waking the lead.
        ctl(&f, Control::Pause).unwrap();
        control(
            &f.dir,
            "p",
            &f.team.id,
            Control::Resume,
            std::slice::from_ref(&f.lead),
        )
        .unwrap();
        deliver(
            &f.dir,
            "p",
            &f.team.id,
            std::slice::from_ref(&f.lead),
            |_| panic!("passive delta should wait for next message"),
        )
        .unwrap();
        let delta = f.state().messages.last().unwrap().clone();
        assert!(delta.text.starts_with(HANDOFF_HEADING));
        assert!(delta.text.contains("new-plan"));
        assert!(delta.text.contains(RESUME_RULE));
        assert!(!delta.text.contains("Build feature"));
        assert!(!delta.text.contains("Original project briefing"));
        assert!(!delta.text.contains("Saved plan content"));
        assert!(
            !delta
                .text
                .contains("Work like an assistant in an ordinary chat")
        );
        ctl(
            &f,
            Control::NotesDelivered {
                ids: vec![delta.id.clone()],
            },
        )
        .unwrap();

        // Another Continue work after delivering the delta sends nothing again.
        control(
            &f.dir,
            "p",
            &f.team.id,
            Control::Resume,
            std::slice::from_ref(&f.lead),
        )
        .unwrap();
        let count_after_delta = f.state().messages.len();
        deliver(
            &f.dir,
            "p",
            &f.team.id,
            std::slice::from_ref(&f.lead),
            |_| panic!("second unchanged resume should send nothing"),
        )
        .unwrap();
        assert_eq!(f.state().messages.len(), count_after_delta);

        // Compaction still gets a full handoff.
        f.lead
            .snapshot
            .as_mut()
            .unwrap()
            .status
            .context
            .last_compaction_ms = Some(200);
        reconcile(&f.dir, "p", std::slice::from_ref(&f.lead), false).unwrap();
        deliver(
            &f.dir,
            "p",
            &f.team.id,
            std::slice::from_ref(&f.lead),
            |_| panic!("idle compaction handoff waits passively"),
        )
        .unwrap();
        let compacted = f.state().messages.last().unwrap().clone();
        assert!(compacted.text.contains("Build feature"));
        assert!(compacted.text.contains("Original project briefing"));
        ctl(
            &f,
            Control::NotesDelivered {
                ids: vec![compacted.id],
            },
        )
        .unwrap();

        // A new conversation still gets a full handoff.
        f.lead
            .snapshot
            .as_mut()
            .unwrap()
            .status
            .agent
            .as_mut()
            .unwrap()
            .conversation_id = Some("c2".into());
        reconcile(&f.dir, "p", std::slice::from_ref(&f.lead), false).unwrap();
        deliver(
            &f.dir,
            "p",
            &f.team.id,
            std::slice::from_ref(&f.lead),
            |_| panic!("idle new conversation handoff waits passively"),
        )
        .unwrap();
        let new_conv = f.state().messages.last().unwrap().clone();
        assert!(new_conv.text.contains("Build feature"));
        assert!(new_conv.text.contains("Saved plan content"));
    }

    #[test]
    fn deliver_replaces_undelivered_handoff_instead_of_queuing_a_second_one() {
        let f = Fixture::new();
        deliver(
            &f.dir,
            "p",
            &f.team.id,
            std::slice::from_ref(&f.lead),
            |_| panic!("idle handoff waits passively"),
        )
        .unwrap();
        let first_handoffs: Vec<_> = f
            .state()
            .messages
            .into_iter()
            .filter(|m| is_handoff(m) && m.state == DeliveryState::Pending)
            .collect();
        assert_eq!(first_handoffs.len(), 1);
        assert!(!first_handoffs[0].text.contains("new-plan"));

        // Change state and trigger recovery again before the first handoff is delivered.
        plan_request(&f, "new-plan");
        // Hold the request so it changes the handoff without waking the lead.
        ctl(&f, Control::Pause).unwrap();
        ctl(&f, Control::Resume).unwrap();
        deliver(
            &f.dir,
            "p",
            &f.team.id,
            std::slice::from_ref(&f.lead),
            |_| panic!("idle replaced handoff waits passively"),
        )
        .unwrap();
        let replaced_handoffs: Vec<_> = f
            .state()
            .messages
            .into_iter()
            .filter(|m| is_handoff(m) && m.state == DeliveryState::Pending)
            .collect();
        assert_eq!(replaced_handoffs.len(), 1);
        assert_ne!(replaced_handoffs[0].id, first_handoffs[0].id);
        assert!(replaced_handoffs[0].text.contains("new-plan"));
    }

    #[test]
    fn worktree_completion_marks_worktree_work_finished_without_resetting_project_lead() {
        let f = Fixture::new();
        let wt1 = crate::tasks::create(
            &f.dir,
            crate::tasks::TaskDraft {
                title: "Auth".into(),
                branch: "feat/auth".into(),
                base: None,
                components: vec![],
            },
        )
        .unwrap();
        let wt2 = crate::tasks::create(
            &f.dir,
            crate::tasks::TaskDraft {
                title: "Billing".into(),
                branch: "feat/billing".into(),
                base: None,
                components: vec![],
            },
        )
        .unwrap();
        let story = crate::stories::create(
            &f.dir,
            crate::stories::StoryDraft {
                kind: crate::stories::StoryKind::Story,
                title: "Auth story".into(),
                parent: None,
                description: String::new(),
                acceptance: vec![],
                components: vec![],
            },
        )
        .unwrap();
        // Settled and open quick-task rounds in wt1, plus a settled round in wt2.
        for (round_id, wt, done) in [
            ("wt1-done-round", &wt1.id, true),
            ("wt1-open-round", &wt1.id, false),
            ("wt2-done-round", &wt2.id, true),
        ] {
            f.cmd(Command::DelegateShared {
                id: round_id.into(),
                assignments: vec![assignment(round_id, ResultKind::Task, &[])],
                worktree: Some(wt.clone()),
            })
            .unwrap();
            if done {
                let mut worker = None;
                super::super::launch(&f.dir, "p", round_id, round_id, &f.project, |l| {
                    let sid = crate::model::task_session_id(
                        "p",
                        l.scope,
                        &l.terminal.id,
                        l.task.as_deref(),
                    );
                    let mut r = session(&l.spec.cwd, &sid);
                    r.metadata.component_id = WORKER_SCOPE.into();
                    r.metadata.task = l.task;
                    r.request_ids = vec![l.request_id];
                    if let Some(path) = context::owned_briefing(&l.spec) {
                        context::remove_owned_briefing_file(&path);
                    }
                    worker = Some(r);
                    Ok(sid)
                })
                .unwrap();
                f.worker_cmd(
                    worker.as_ref().unwrap(),
                    Command::Report {
                        summary: format!("{round_id} done"),
                        outputs: vec![],
                    },
                )
                .unwrap();
            }
        }
        // Workflow requests across wt1, wt2, and the project folder.
        f.cmd(Command::Request {
            id: "wt1-plan".into(),
            action: "startPlan".into(),
            settings: serde_json::json!({"goal": "Plan auth", "worktree": wt1.id}),
        })
        .unwrap();
        ctl(
            &f,
            Control::RequestState {
                id: "wt1-plan".into(),
                state: WorkflowState::Completed,
                result: Some("Planned".into()),
                passive: false,
                follow: None,
                chat_id: None,
                chat_title: None,
            },
        )
        .unwrap();
        f.cmd(Command::Request {
            id: "wt1-auto".into(),
            action: "startAuto".into(),
            settings: serde_json::json!({"story": story.id, "newWorktree": true}),
        })
        .unwrap();
        ctl(
            &f,
            Control::RequestState {
                id: "wt1-auto".into(),
                state: WorkflowState::Completed,
                result: Some("Auto done".into()),
                passive: false,
                follow: Some(
                    serde_json::json!({"task": wt1.id, "ownershipId": "o1", "runId": "r1"}),
                ),
                chat_id: None,
                chat_title: None,
            },
        )
        .unwrap();
        f.cmd(Command::Request {
            id: "wt1-pause".into(),
            action: "pauseAuto".into(),
            settings: serde_json::json!({"request": "wt1-auto"}),
        })
        .unwrap();
        ctl(
            &f,
            Control::RequestState {
                id: "wt1-pause".into(),
                state: WorkflowState::Completed,
                result: Some("Paused".into()),
                passive: false,
                follow: None,
                chat_id: None,
                chat_title: None,
            },
        )
        .unwrap();
        f.cmd(Command::Request {
            id: "wt1-merge".into(),
            action: "startMerge".into(),
            settings: serde_json::json!({"instruction":"merge","worktree": wt1.id}),
        })
        .unwrap();
        ctl(
            &f,
            Control::RequestState {
                id: "wt1-merge".into(),
                state: WorkflowState::Running,
                result: Some("{}".into()),
                passive: false,
                follow: None,
                chat_id: None,
                chat_title: None,
            },
        )
        .unwrap();
        // Active work in wt2 must NOT block wt1 completion.
        f.cmd(Command::Request {
            id: "wt2-build".into(),
            action: "startBuild".into(),
            settings: serde_json::json!({"worktree": wt2.id}),
        })
        .unwrap();
        ctl(
            &f,
            Control::RequestState {
                id: "wt2-build".into(),
                state: WorkflowState::Running,
                result: Some("{}".into()),
                passive: false,
                follow: None,
                chat_id: None,
                chat_title: None,
            },
        )
        .unwrap();
        plan_request(&f, "home-plan");
        ctl(
            &f,
            Control::RequestState {
                id: "home-plan".into(),
                state: WorkflowState::Completed,
                result: Some("Home plan".into()),
                passive: false,
                follow: None,
                chat_id: None,
                chat_title: None,
            },
        )
        .unwrap();
        // Settled information requests for an agent in wt1 vs wt2.
        let mut wt1_agent = session(Path::new(&wt1.worktree), "wt1-agent");
        wt1_agent.metadata.task = Some(wt1.id.clone());
        let mut wt2_agent = session(Path::new(&wt2.worktree), "wt2-agent");
        wt2_agent.metadata.task = Some(wt2.id.clone());
        let since_ms = crate::pty::now_ms();
        modify(&f.dir, |s| {
            let t = team(s, "p", &f.team.id)?;
            t.information_requests.push(InformationRequest {
                id: "wt1-info".into(),
                recipient: wt1_agent.id.clone(),
                generation: 1,
                question: "Auth status?".into(),
                response: Some("Done".into()),
                error: None,
                task: Some(wt1.id.clone()),
                created_ms: Some(since_ms),
            });
            t.information_requests.push(InformationRequest {
                id: "wt2-info".into(),
                recipient: wt2_agent.id.clone(),
                generation: 1,
                question: "Billing status?".into(),
                response: Some("Done".into()),
                error: None,
                task: Some(wt2.id.clone()),
                created_ms: Some(since_ms),
            });
            Ok(())
        })
        .unwrap();

        // Work created after `since_ms` in wt1 must NOT be closed or archived by an older completion.
        let later_ms = since_ms + 5_000;
        f.cmd(Command::DelegateShared {
            id: "wt1-newer-round".into(),
            assignments: vec![assignment("wt1-newer-round", ResultKind::Task, &[])],
            worktree: Some(wt1.id.clone()),
        })
        .unwrap();
        modify(&f.dir, |s| {
            let run = s
                .runs
                .iter_mut()
                .find(|r| r.id == "wt1-newer-round")
                .unwrap();
            run.created_ms = Some(later_ms);
            run.state = State::Stopped;
            let t = team(s, "p", &f.team.id)?;
            t.requests.push(WorkflowRequest {
                id: "wt1-newer-merge".into(),
                action: WorkflowAction::StartMerge,
                settings: serde_json::json!({"worktree": wt1.id}),
                state: WorkflowState::Running,
                result: Some(
                    serde_json::json!({"sessionId": "m2", "startedMs": later_ms}).to_string(),
                ),
                council: None,
                council_run: None,
                follow: None,
                chat_id: None,
                chat_title: None,
                created_ms: Some(later_ms),
            });
            t.requests.push(WorkflowRequest {
                id: "wt1-newer-plan".into(),
                action: WorkflowAction::StartPlan,
                settings: serde_json::json!({"goal": "Next auth work", "worktree": wt1.id}),
                state: WorkflowState::Completed,
                result: Some("Next plan".into()),
                council: None,
                council_run: None,
                follow: None,
                chat_id: None,
                chat_title: None,
                created_ms: Some(later_ms),
            });
            t.information_requests.push(InformationRequest {
                id: "wt1-newer-info".into(),
                recipient: wt1_agent.id.clone(),
                generation: 1,
                question: "Newer auth question?".into(),
                response: Some("Later answer".into()),
                error: None,
                task: Some(wt1.id.clone()),
                created_ms: Some(later_ms),
            });
            Ok(())
        })
        .unwrap();

        // Empty worktree string is rejected.
        assert!(
            control(
                &f.dir,
                "p",
                &f.team.id,
                Control::CompleteTask {
                    id: "bad-wt".into(),
                    since_ms: Some(since_ms),
                    worktree: Some(String::new()),
                },
                std::slice::from_ref(&f.lead),
            )
            .is_err()
        );

        // Pin the camelCase wire spelling for Control::CompleteTask with worktree.
        let complete: Control = serde_json::from_value(serde_json::json!({
            "kind": "completeTask",
            "id": "wt1-done",
            "sinceMs": since_ms,
            "worktree": wt1.id
        }))
        .unwrap();
        // Omit `wt1_agent` from records to verify `InformationRequest.task` survives forgotten sessions.
        let records = [f.lead.clone(), wt2_agent];
        let t = control(&f.dir, "p", &f.team.id, complete, &records).unwrap();
        assert!(t.reset.is_none(), "project lead conversation is not reset");
        assert_eq!(t.checkpoint.goal, "Build feature");
        assert!(t.finished.tasks.contains("wt1-done"));
        assert!(t.finished.rounds.contains("wt1-done-round"));
        assert!(!t.finished.rounds.contains("wt1-open-round"));
        assert!(!t.finished.rounds.contains("wt1-newer-round"));
        assert!(!t.finished.rounds.contains("wt2-done-round"));
        assert!(t.finished.workflows.contains("wt1-plan"));
        assert!(t.finished.workflows.contains("wt1-auto"));
        assert!(t.finished.workflows.contains("wt1-pause"));
        assert!(t.finished.workflows.contains("wt1-merge"));
        assert!(!t.finished.workflows.contains("wt1-newer-merge"));
        assert!(!t.finished.workflows.contains("wt1-newer-plan"));
        assert_eq!(
            t.requests
                .iter()
                .find(|r| r.id == "wt1-merge")
                .unwrap()
                .state,
            WorkflowState::Completed
        );
        assert_eq!(
            t.requests
                .iter()
                .find(|r| r.id == "wt1-newer-merge")
                .unwrap()
                .state,
            WorkflowState::Running
        );
        // Settling an active `startMerge` queues the passive merge-confirmation note for the lead.
        assert!(t.messages.iter().any(|m| {
            m.id == "workflow-wt1-merge"
                && m.passive
                && m.state == DeliveryState::Pending
                && m.text.contains("completed. Merge confirmed.")
        }));
        assert!(!t.finished.workflows.contains("wt2-build"));
        assert!(!t.finished.workflows.contains("home-plan"));
        assert!(t.finished.information.contains("wt1-info"));
        assert!(!t.finished.information.contains("wt1-newer-info"));
        assert!(!t.finished.information.contains("wt2-info"));
        let text = recovery_text(&load(&f.dir).unwrap(), &t, true).unwrap();
        assert!(!text.contains("wt1-done-round"));
        assert!(!text.contains("wt1-plan"));
        assert!(!text.contains("wt1-info"));
        assert!(text.contains("wt1-open-round"));
        assert!(text.contains("wt1-newer-round"));
        assert!(text.contains("wt1-newer-merge"));
        assert!(text.contains("wt1-newer-plan"));
        assert!(text.contains("wt1-newer-info"));
        assert!(text.contains("wt2-done-round"));
        assert!(text.contains("wt2-build"));
        assert!(text.contains("home-plan"));
        assert!(text.contains("wt2-info"));
    }

    #[test]
    fn uncertain_handoff_preserves_pending_record_and_waits_for_resolution() {
        let mut f = Fixture::new();
        // Active work forces an active (non-passive) handoff delivery.
        plan_request(&f, "open-plan");
        deliver(
            &f.dir,
            "p",
            &f.team.id,
            std::slice::from_ref(&f.lead),
            |request| match request {
                Request::Prompt { .. } => Err(anyhow!("transport lost reply")),
                _ => Ok(serde_json::Value::Null),
            },
        )
        .unwrap();
        let uncertain = f
            .state()
            .messages
            .into_iter()
            .find(|m| is_handoff(m) && m.state == DeliveryState::Uncertain)
            .unwrap();
        assert_eq!(
            f.state()
                .pending_handoff
                .as_ref()
                .map(|p| p.message_id.as_str()),
            Some(uncertain.id.as_str())
        );

        // Recovery triggered while uncertain must not wipe pending_handoff or queue a second handoff.
        f.lead.snapshot.as_mut().unwrap().generation = 2;
        reconcile(&f.dir, "p", std::slice::from_ref(&f.lead), false).unwrap();
        deliver(
            &f.dir,
            "p",
            &f.team.id,
            std::slice::from_ref(&f.lead),
            |_| panic!("must wait for uncertain delivery resolution"),
        )
        .unwrap();
        assert_eq!(
            f.state().messages.iter().filter(|m| is_handoff(m)).count(),
            1
        );
        assert_eq!(
            f.state()
                .pending_handoff
                .as_ref()
                .map(|p| p.message_id.as_str()),
            Some(uncertain.id.as_str())
        );

        // Confirming delivery promotes pending_handoff so recovery does not send a second handoff.
        control(
            &f.dir,
            "p",
            &f.team.id,
            Control::ResolveDelivery {
                id: uncertain.id,
                delivered: true,
            },
            std::slice::from_ref(&f.lead),
        )
        .unwrap();
        assert!(f.state().last_handoff.is_some());
        deliver(
            &f.dir,
            "p",
            &f.team.id,
            std::slice::from_ref(&f.lead),
            |_| panic!("unchanged resolved handoff must not send a second one"),
        )
        .unwrap();
        assert_eq!(
            f.state().messages.iter().filter(|m| is_handoff(m)).count(),
            1
        );
    }

    #[test]
    fn fresh_lead_without_initial_conversation_deduplicates_once_conversation_id_arrives() {
        let mut f = Fixture::new();
        // Fresh session before its first turn has no conversation_id yet.
        f.lead.metadata.conversation_id = None;
        f.lead
            .snapshot
            .as_mut()
            .unwrap()
            .status
            .agent
            .as_mut()
            .unwrap()
            .conversation_id = None;
        modify(&f.dir, |s| {
            team(s, "p", &f.team.id)?.lead.conversation = None;
            Ok(())
        })
        .unwrap();
        deliver(
            &f.dir,
            "p",
            &f.team.id,
            std::slice::from_ref(&f.lead),
            |_| panic!("idle handoff waits passively"),
        )
        .unwrap();
        let initial = f.state().messages.last().unwrap().clone();
        ctl(
            &f,
            Control::NotesDelivered {
                ids: vec![initial.id],
            },
        )
        .unwrap();
        assert!(f.state().last_handoff.is_some());

        // Turn 1 assigns the session's first conversation ID: must not queue a second full handoff.
        f.lead
            .snapshot
            .as_mut()
            .unwrap()
            .status
            .agent
            .as_mut()
            .unwrap()
            .conversation_id = Some("first-conv".into());
        reconcile(&f.dir, "p", std::slice::from_ref(&f.lead), false).unwrap();
        let before = f.state().messages.len();
        deliver(
            &f.dir,
            "p",
            &f.team.id,
            std::slice::from_ref(&f.lead),
            |_| panic!("adopting first conversation id should not send a duplicate handoff"),
        )
        .unwrap();
        assert_eq!(f.state().messages.len(), before);
        assert_eq!(
            f.state()
                .last_handoff
                .as_ref()
                .and_then(|h| h.conversation.as_deref()),
            Some("first-conv")
        );
    }

    #[test]
    fn each_chat_agent_launches_its_roles_model() {
        let f = Fixture::new();
        let models = |worker: &str| {
            AgentModels::from([
                (
                    WORKER_ROLE.into(),
                    BTreeMap::from([("codex".into(), worker.into())]),
                ),
                (
                    TASK_ROLE.into(),
                    BTreeMap::from([("codex".into(), "task-model".into())]),
                ),
            ])
        };
        let catalog = |models: AgentModels| Control::Catalog {
            presets: vec![preset()],
            roles: BTreeMap::from([(WORKER_ROLE.into(), vec!["codex".into()])]),
            models,
            council: CouncilSettings::default(),
            auto_worktree_cleanup: false,
            auto_catalog: serde_json::Value::Null,
            read_only_lead: None,
        };
        ctl(&f, catalog(models("worker-model"))).unwrap();
        for (id, kind) in [("shared", ResultKind::Code), ("quick", ResultKind::Task)] {
            f.cmd(Command::DelegateShared {
                id: id.into(),
                assignments: vec![assignment(&format!("{id}-1"), kind, &[])],
                worktree: None,
            })
            .unwrap();
        }
        let model = |round: &str| {
            super::super::read(&f.dir, "p", round).unwrap().jobs[0]
                .terminal
                .model
                .clone()
        };
        assert_eq!(model("shared").as_deref(), Some("worker-model"));
        assert_eq!(model("quick").as_deref(), Some("task-model"));
        // The launched command carries it.
        super::super::launch(&f.dir, "p", "quick", "quick-1", &f.project, |l| {
            assert_eq!(
                crate::adapters::command_model(&l.spec.command).as_deref(),
                Some("task-model")
            );
            if let Some(path) = context::owned_briefing(&l.spec) {
                context::remove_owned_briefing_file(&path);
            }
            Ok("quick-session".into())
        })
        .unwrap();

        // A failed assignment retries on the model chosen since.
        modify(&f.dir, |s| {
            let run = s.runs.iter_mut().find(|r| r.id == "shared").unwrap();
            run.jobs[0].state = JobState::Failed;
            Ok(())
        })
        .unwrap();
        ctl(&f, catalog(models("next-model"))).unwrap();
        ctl(
            &f,
            Control::Retry {
                assignment: "shared-1".into(),
                terminal: None,
            },
        )
        .unwrap();
        assert_eq!(model("shared").as_deref(), Some("next-model"));

        // One still waiting follows a choice made before it launches; a launched one keeps its own.
        modify(&f.dir, |s| {
            let run = s.runs.iter_mut().find(|r| r.id == "shared").unwrap();
            let mut waiting = run.jobs[0].clone();
            waiting.id = "shared-2".into();
            run.jobs.push(waiting);
            run.jobs[0].state = JobState::Running;
            Ok(())
        })
        .unwrap();
        ctl(&f, catalog(models("last-model"))).unwrap();
        let jobs = super::super::read(&f.dir, "p", "shared").unwrap().jobs;
        assert_eq!(jobs[0].terminal.model.as_deref(), Some("next-model"));
        assert_eq!(jobs[1].terminal.model.as_deref(), Some("last-model"));
    }

    #[test]
    fn a_backup_agents_matched_model_survives_until_its_role_has_a_choice() {
        let mut worker = preset();
        worker.backup_model = Some("matched".into());
        set_role_model(&AgentModels::new(), &mut worker, ResultKind::Code);
        assert_eq!(worker.model.as_deref(), Some("matched"));
        let chosen = AgentModels::from([(
            WORKER_ROLE.into(),
            BTreeMap::from([(worker.id.clone(), "chosen".into())]),
        )]);
        set_role_model(&chosen, &mut worker, ResultKind::Code);
        assert_eq!(worker.model.as_deref(), Some("chosen"));
    }

    #[test]
    fn isolated_workers_launch_the_sub_builder_model() {
        let f = Fixture::new();
        ctl(
            &f,
            Control::Catalog {
                presets: vec![preset()],
                roles: BTreeMap::from([(WORKER_ROLE.into(), vec!["codex".into()])]),
                models: AgentModels::from([(
                    WORKER_ROLE.into(),
                    BTreeMap::from([("codex".into(), "worker-model".into())]),
                )]),
                council: CouncilSettings::default(),
                auto_worktree_cleanup: false,
                auto_catalog: serde_json::Value::Null,
                read_only_lead: None,
            },
        )
        .unwrap();
        f.cmd(Command::Delegate {
            id: "isolated".into(),
            assignments: vec![assignment("isolated-1", ResultKind::Code, &[])],
        })
        .unwrap();
        let run = super::super::read(&f.dir, "p", "isolated").unwrap();
        assert_eq!(run.jobs[0].terminal.model.as_deref(), Some("worker-model"));
    }

    #[test]
    fn a_worker_whose_model_is_rejected_fails_naming_role_and_model() {
        let f = Fixture::new();
        f.cmd(Command::DelegateShared {
            id: "round1".into(),
            assignments: vec![assignment("a", ResultKind::Code, &[])],
            worktree: None,
        })
        .unwrap();
        let (launched, mut worker) = f.launch("a");
        worker.metadata.model = Some("x".into());
        worker.snapshot.as_mut().unwrap().status.model_rejected =
            Some("The 'x' model is not supported.".into());
        let records = [f.lead.clone(), worker];
        super::super::reconcile_at(
            &f.dir,
            "p",
            &records,
            false,
            launched.jobs[0].launched_ms + 1,
        )
        .unwrap();
        let failed = super::super::read(&f.dir, "p", "round1").unwrap();
        assert_eq!(failed.jobs[0].state, JobState::Failed);
        // Mirrored by `rejectionMessage` in `lib/agentModels.test.ts`.
        assert_eq!(
            failed.jobs[0].error.as_deref(),
            Some(
                "Sub-builder can't use model ‘x’ (Codex): The 'x' model is not supported. Choose another in Settings → Agent roles."
            )
        );
    }

    #[test]
    fn a_replacement_leads_model_survives_for_recovery() {
        let f = Fixture::new();
        let mut terminal = preset();
        terminal.id = "new-lead".into();
        terminal.model = Some("lead-model".into());
        let queued = new_lead(
            &f.dir,
            &f.project,
            "p",
            &f.team.id,
            terminal,
            "replacement".into(),
            &[],
        )
        .unwrap();
        let reset = queued.reset.unwrap();
        let launch = reset.launch.unwrap();
        assert_eq!(launch.metadata.model.as_deref(), Some("lead-model"));
        if let Some(path) = context::owned_briefing(&launch.spec) {
            context::remove_owned_briefing_file(&path);
        }
        let mut next = session(&f.dir, &reset.next_session);
        next.request_ids = vec!["replacement".into()];
        next.metadata = launch.metadata;
        reconcile(&f.dir, "p", &[f.lead.clone(), next], false).unwrap();
        assert_eq!(f.state().lead.preset.model.as_deref(), Some("lead-model"));
    }

    #[test]
    fn lead_launch_infers_adapter_and_replaceable_accepts_failed_bootstrap() {
        let f = Fixture::new();
        let mut terminal = preset();
        terminal.id = "custom-agy".into();
        terminal.command = "agy".into();
        terminal.adapter = None;
        let queued = new_lead(
            &f.dir,
            &f.project,
            "p",
            &f.team.id,
            terminal,
            "infer-adapter".into(),
            &[],
        )
        .unwrap();
        let launch = queued.reset.unwrap().launch.unwrap();
        assert_eq!(
            launch.metadata.adapter,
            Some(crate::adapters::Adapter::Antigravity)
        );
        if let Some(path) = context::owned_briefing(&launch.spec) {
            context::remove_owned_briefing_file(&path);
        }

        let mut pending = f.lead.clone();
        let snap = pending.snapshot.as_mut().unwrap();
        snap.chat_startup = Some(crate::status::ChatStartup::Pending);
        snap.status.agent.as_mut().unwrap().state = crate::status::AgentState::Idle;
        snap.status.agent.as_mut().unwrap().message = None;
        snap.status.agent.as_mut().unwrap().limit_stopped_ms = None;
        snap.status.model_rejected = None;
        assert!(!replaceable(&pending));

        pending
            .snapshot
            .as_mut()
            .unwrap()
            .status
            .agent
            .as_mut()
            .unwrap()
            .message = Some("upstream timeout".into());
        assert!(replaceable(&pending));
    }

    #[test]
    fn deliver_and_replace_lead_do_not_hold_the_store_lock() {
        let f = Fixture::new();
        // Queue a message for the lead and verify deliver runs its transport call unlocked.
        f.send("msg-1", "Hello lead");
        let mut saw_sending = false;
        deliver(
            &f.dir,
            "p",
            &f.team.id,
            std::slice::from_ref(&f.lead),
            |request| {
                if matches!(request, Request::Prompt { .. }) {
                    let teams = list(&f.dir, "p").unwrap();
                    assert_eq!(teams[0].messages[0].state, DeliveryState::Sending);
                    reconcile(&f.dir, "p", std::slice::from_ref(&f.lead), false).unwrap();
                    modify(&f.dir, |store| {
                        store.owners.push(Owner {
                            project_id: "p2".into(),
                            target: "/other-project-worktree".into(),
                            kind: OwnerKind::Auto,
                            id: "other".into(),
                        });
                        Ok(())
                    })
                    .unwrap();
                    saw_sending = true;
                }
                Ok(serde_json::Value::Null)
            },
        )
        .unwrap();
        assert!(saw_sending);
        assert_eq!(f.state().messages[0].state, DeliveryState::Delivered);

        // Queue a lead replacement and verify replace_lead runs its transport call unlocked.
        control(
            &f.dir,
            "p",
            &f.team.id,
            Control::Reset {
                id: "reset-1".into(),
                session: f.lead.id.clone(),
                clear_history: false,
            },
            std::slice::from_ref(&f.lead),
        )
        .unwrap();
        let mut saw_launching = false;
        replace_lead(
            &f.dir,
            "p",
            &f.team.id,
            std::slice::from_ref(&f.lead),
            |request| {
                if matches!(request, Request::ResetConversation { .. }) {
                    let teams = list(&f.dir, "p").unwrap();
                    assert_eq!(
                        teams[0].reset.as_ref().unwrap().phase,
                        ResetPhase::Launching
                    );
                    // Even if the session record already shows reset-1, reconcile skips Launching
                    // resets while work_busy is true.
                    let mut adopted = f.lead.clone();
                    adopted.request_ids = vec!["reset-1".into()];
                    let reconciled = reconcile(&f.dir, "p", &[adopted], false).unwrap();
                    assert_eq!(
                        reconciled[0].reset.as_ref().unwrap().phase,
                        ResetPhase::Launching
                    );
                    modify(&f.dir, |store| {
                        store.owners.retain(|o| o.project_id != "p2");
                        Ok(())
                    })
                    .unwrap();
                    saw_launching = true;
                }
                Ok(serde_json::Value::Null)
            },
        )
        .unwrap();
        assert!(saw_launching);
    }

    #[test]
    fn repeated_handoff_causes_are_suppressed() {
        let f = Fixture::new();
        let mut lead = f.lead.clone();
        lead.briefing_backup = None;
        lead.role_briefed = true;
        lead.snapshot
            .as_mut()
            .unwrap()
            .status
            .agent
            .as_mut()
            .unwrap()
            .conversation_id = None;
        modify(&f.dir, |s| {
            let t = team(s, "p", &f.team.id)?;
            t.lead.conversation = None;
            t.last_handoff = None;
            t.pending_handoff = None;
            t.recovery = true;
            Ok(())
        })
        .unwrap();

        // First delivery without conversation ID queues one passive handoff.
        deliver_at(
            &f.dir,
            "p",
            &f.team.id,
            std::slice::from_ref(&lead),
            100,
            |_| false,
            |_| Ok(serde_json::Value::Null),
        )
        .unwrap();
        let first = f.state();
        let first_id = first.pending_handoff.as_ref().unwrap().message_id.clone();
        assert_eq!(
            first.pending_handoff.as_ref().unwrap().record.generation,
            first.lead.generation
        );
        assert_eq!(first.messages.iter().filter(|m| is_handoff(m)).count(), 1);

        // Triggering recovery again before conversation ID arrives keeps the same pending handoff.
        modify(&f.dir, |s| {
            team(s, "p", &f.team.id)?.recovery = true;
            Ok(())
        })
        .unwrap();
        deliver_at(
            &f.dir,
            "p",
            &f.team.id,
            std::slice::from_ref(&lead),
            101,
            |_| false,
            |_| Ok(serde_json::Value::Null),
        )
        .unwrap();
        let second = f.state();
        assert_eq!(
            second.pending_handoff.as_ref().unwrap().message_id,
            first_id
        );
        assert_eq!(second.messages.iter().filter(|m| is_handoff(m)).count(), 1);

        // Adopting the first conversation ID does not trigger another recovery handoff,
        // and a role_briefed lead with stripped briefing_backup gets no role-update note.
        lead.snapshot
            .as_mut()
            .unwrap()
            .status
            .agent
            .as_mut()
            .unwrap()
            .conversation_id = Some("first-conv".into());
        reconcile(&f.dir, "p", std::slice::from_ref(&lead), false).unwrap();
        let third = f.state();
        assert!(!third.recovery);
        assert_eq!(third.lead.conversation.as_deref(), Some("first-conv"));
        assert_eq!(
            third
                .pending_handoff
                .as_ref()
                .unwrap()
                .record
                .conversation
                .as_deref(),
            Some("first-conv")
        );
        assert!(
            !third
                .messages
                .iter()
                .any(|m| m.id.starts_with(ROLE_UPDATE_NOTE))
        );
        assert_eq!(third.messages.iter().filter(|m| is_handoff(m)).count(), 1);
    }

    #[test]
    fn paused_auto_settles_as_needs_user_and_keeps_follow_record() {
        let f = Fixture::new();
        f.cmd(Command::Request {
            id: "auto-1".into(),
            action: "startAuto".into(),
            settings: serde_json::json!({"goal": "Ship"}),
        })
        .unwrap();
        claim(&f, "auto-1", WorkflowState::Starting, None).unwrap();
        claim(
            &f,
            "auto-1",
            WorkflowState::Running,
            Some(r#"{"task":null,"runId":"r1"}"#),
        )
        .unwrap();
        let follow = serde_json::json!({"task": null, "ownershipId": "r1", "runId": "r1"});
        let settled = ctl(
            &f,
            Control::RequestState {
                id: "auto-1".into(),
                state: WorkflowState::NeedsUser,
                result: Some("Paused for review".into()),
                passive: false,
                follow: Some(follow.clone()),
                chat_id: None,
                chat_title: None,
            },
        )
        .unwrap();
        let req = settled.requests.iter().find(|r| r.id == "auto-1").unwrap();
        assert_eq!(req.state, WorkflowState::NeedsUser);
        assert_eq!(req.follow, Some(follow));
        assert!(settled.error.is_none());
        let note = settled
            .messages
            .iter()
            .find(|m| m.id == "workflow-auto-1")
            .unwrap();
        assert!(note.text.contains("needs user"), "{}", note.text);
        assert!(!note.text.contains("failed"), "{}", note.text);
    }

    #[test]
    fn inspect_defaults_to_summary_supports_items_returns_receipts_and_isolates_workers() {
        let f = Fixture::new();
        let receipt = command_response(
            &f.dir,
            &f.project,
            &f.auth(),
            std::slice::from_ref(&f.lead),
            Command::Request {
                id: "plan-1".into(),
                action: "startPlan".into(),
                settings: serde_json::json!({"goal": "Design"}),
            },
        )
        .unwrap();
        assert_eq!(receipt["ok"], true);
        assert_eq!(receipt["command"], "request");
        assert_eq!(receipt["id"], "plan-1");
        assert!(receipt.get("team").is_none());

        let summary = command_response(
            &f.dir,
            &f.project,
            &f.auth(),
            std::slice::from_ref(&f.lead),
            Command::Inspect {
                full: false,
                item: None,
            },
        )
        .unwrap();
        assert!(summary.get("mode").is_none());
        assert!(summary.get("team").is_none());
        assert!(summary["agentRoles"].is_object());
        assert!(summary["council"]["enabled"].is_boolean());
        assert!(summary["council"]["members"].is_array());
        assert!(summary["allowAutonomous"].is_boolean());
        assert!(summary["openWork"]["requests"].as_array().unwrap().len() == 1);
        assert_eq!(summary["worktrees"][0]["id"], "main");
        assert!(summary["worktrees"][0]["stages"].is_object());
        assert!(summary["inspectHint"].is_string());

        // Auto catalog entries use `worktree`; compact summaries preserve it and main doesn't claim a named worktree's run.
        let mut claude = preset();
        claude.id = "claude".into();
        let mut codex = preset();
        codex.id = "codex".into();
        ctl(
            &f,
            Control::Catalog {
                presets: vec![claude, codex],
                roles: BTreeMap::from([("worker".into(), vec!["codex".into()])]),
                models: AgentModels::default(),
                council: CouncilSettings {
                    enabled: true,
                    members: vec!["claude".into(), "codex".into()],
                    concurrency: 2,
                },
                read_only_lead: None,
                auto_worktree_cleanup: false,
                auto_catalog: serde_json::json!({
                    "allowAutonomous": true,
                    "runs": [{
                        "worktree": "login",
                        "branch": "feat/login",
                        "runId": "run-login",
                        "status": "paused",
                        "needsUser": false,
                        "resumeTrigger": {"kind":"time"},
                    }, {
                        "worktree":"other",
                        "status":"paused",
                        "stage": "implement",
                    }],
                }),
            },
        )
        .unwrap();
        let with_catalog = command_response(
            &f.dir,
            &f.project,
            &f.auth(),
            std::slice::from_ref(&f.lead),
            Command::Inspect {
                full: false,
                item: None,
            },
        )
        .unwrap();
        assert_eq!(
            with_catalog["agentRoles"]["worker"],
            serde_json::json!(["codex"])
        );
        assert_eq!(with_catalog["council"]["enabled"], true);
        assert_eq!(with_catalog["allowAutonomous"], true);
        assert_eq!(with_catalog["autoRuns"][0]["needsUser"], false);
        assert_eq!(with_catalog["autoRuns"][0]["resumeTrigger"]["kind"], "time");
        assert_eq!(with_catalog["autoRuns"][1]["needsUser"], true);
        assert_eq!(with_catalog["autoRuns"][0]["worktree"], "login");
        let main_wt = command_response(
            &f.dir,
            &f.project,
            &f.auth(),
            std::slice::from_ref(&f.lead),
            Command::Inspect {
                full: false,
                item: Some(InspectItem::Worktree("main".into())),
            },
        )
        .unwrap();
        assert!(main_wt["autoRun"].is_null());

        let full = command_response(
            &f.dir,
            &f.project,
            &f.auth(),
            std::slice::from_ref(&f.lead),
            Command::Inspect {
                full: true,
                item: None,
            },
        )
        .unwrap();
        assert!(full["team"].is_object());

        let one = command_response(
            &f.dir,
            &f.project,
            &f.auth(),
            std::slice::from_ref(&f.lead),
            Command::Inspect {
                full: false,
                item: Some(InspectItem::Request("plan-1".into())),
            },
        )
        .unwrap();
        assert_eq!(one["request"]["id"], "plan-1");

        let wt = command_response(
            &f.dir,
            &f.project,
            &f.auth(),
            std::slice::from_ref(&f.lead),
            Command::Inspect {
                full: false,
                item: Some(InspectItem::Worktree("main".into())),
            },
        )
        .unwrap();
        assert_eq!(wt["worktree"]["id"], "main");
        assert!(wt["worktree"]["stages"].is_object());

        let section = command_response(
            &f.dir,
            &f.project,
            &f.auth(),
            std::slice::from_ref(&f.lead),
            Command::Inspect {
                full: false,
                item: Some(InspectItem::Section(InspectSection::Roles)),
            },
        )
        .unwrap();
        assert!(section["agentRoles"].is_object());

        // Worker sees only its own assignment and messages, and cannot request --full.
        let (worker_record, worker_auth) = {
            let mut w = f.lead.clone();
            w.id = "worker-a".into();
            w.metadata.terminal_id = "worker-a".into();
            w.request_ids = vec!["req-w".into()];
            let auth = LaunchContext {
                project_id: "p".into(),
                task: None,
                agent_session: "worker-a".into(),
                generation: Some(1),
                role: crate::agent_bridge::Role::Component,
            };
            (w, auth)
        };
        let records = [f.lead.clone(), worker_record];
        f.cmd(Command::Checkpoint {
            checkpoint: Checkpoint {
                goal: "Coordinate".into(),
                ..Default::default()
            },
        })
        .unwrap();
        command(
            &f.dir,
            &f.project,
            &f.auth(),
            &records,
            Command::DelegateShared {
                id: "round-1".into(),
                worktree: None,
                assignments: vec![
                    AssignmentDraft {
                        id: "job-a".into(),
                        instructions: "Own task".into(),
                        components: vec![],
                        paths: vec![],
                        dependencies: vec![],
                        preset: preset().id,
                        result_kind: ResultKind::Report,
                    },
                    AssignmentDraft {
                        id: "job-b".into(),
                        instructions: "Other secret task".into(),
                        components: vec![],
                        paths: vec![],
                        dependencies: vec![],
                        preset: preset().id,
                        result_kind: ResultKind::Report,
                    },
                ],
            },
        )
        .unwrap();
        modify(&f.dir, |s| {
            let run = s.runs.iter_mut().find(|r| r.id == "round-1").unwrap();
            let job_a = run.jobs.iter_mut().find(|j| j.id == "job-a").unwrap();
            job_a.session_id = Some("worker-a".into());
            job_a.request_id = "req-w".into();
            Ok(())
        })
        .unwrap();
        command(
            &f.dir,
            &f.project,
            &f.auth(),
            &records,
            Command::Send {
                id: "msg-a".into(),
                to: "job-a".into(),
                text: "for A".into(),
            },
        )
        .unwrap();
        command(
            &f.dir,
            &f.project,
            &f.auth(),
            &records,
            Command::Send {
                id: "msg-b".into(),
                to: "job-b".into(),
                text: "secret for B".into(),
            },
        )
        .unwrap();
        let mut failed = records[1].clone();
        let snapshot = failed.snapshot.as_mut().unwrap();
        snapshot.running = false;
        snapshot.exit_code = Some(1);
        let mut old = failed.clone();
        old.id = "old".into();
        let inspect = |item| {
            command_response(
                &f.dir,
                &f.project,
                &f.auth(),
                &[f.lead.clone(), failed.clone(), old.clone()],
                Command::Inspect { full: false, item },
            )
            .unwrap()
        };
        let summary = inspect(None);
        assert_eq!(summary["problemSessionsNotShown"], 1);
        assert_eq!(summary["sessions"].as_array().unwrap().len(), 2);
        assert_eq!(summary["sessions"][1]["id"], "worker-a");
        assert_eq!(
            inspect(Some(InspectItem::Section(InspectSection::Sessions)))["sessions"]
                .as_array()
                .unwrap()
                .len(),
            3
        );
        let worker_out = command_response(
            &f.dir,
            &f.project,
            &worker_auth,
            &records,
            Command::Inspect {
                full: false,
                item: None,
            },
        )
        .unwrap();
        assert_eq!(worker_out["role"], "worker");
        assert_eq!(worker_out["assignment"]["id"], "job-a");
        assert!(worker_out.get("team").is_none());
        assert!(worker_out.get("worktrees").is_none());
        assert!(worker_out.get("sessions").is_none());
        let msgs = worker_out["messages"].as_array().unwrap();
        assert_eq!(msgs.len(), 1);
        assert_eq!(msgs[0]["text"], "for A");
        assert!(
            command_response(
                &f.dir,
                &f.project,
                &worker_auth,
                &records,
                Command::Inspect {
                    full: true,
                    item: None,
                },
            )
            .is_err()
        );
    }

    #[test]
    fn replaying_legacy_saved_request_still_succeeds_after_strict_validation() {
        let f = Fixture::new();
        // Simulate a request saved by an older build with an extra ignored key.
        modify(&f.dir, |s| {
            let t = team(s, "p", &f.team.id)?;
            t.requests.push(WorkflowRequest {
                id: "legacy-req".into(),
                action: WorkflowAction::StartBuild,
                settings: serde_json::json!({"legacyExtra": true}),
                state: WorkflowState::Completed,
                result: Some("Done".into()),
                council: None,
                council_run: None,
                follow: None,
                chat_id: None,
                chat_title: None,
                created_ms: Some(1),
            });
            Ok(())
        })
        .unwrap();
        f.cmd(Command::Request {
            id: "legacy-req".into(),
            action: "startBuild".into(),
            settings: serde_json::json!({"legacyExtra": true}),
        })
        .unwrap();
        // A new request with the same unknown key is rejected naming the valid keys.
        let err = f
            .cmd(Command::Request {
                id: "new-req".into(),
                action: "startBuild".into(),
                settings: serde_json::json!({"legacyExtra": true}),
            })
            .unwrap_err()
            .to_string();
        assert!(
            err.contains("legacyExtra") && err.contains("agent"),
            "{err}"
        );
    }

    #[test]
    fn compact_summary_shows_problem_sessions_for_unfinished_auto_runs() {
        let f = Fixture::new();
        let mut active_failed = f.lead.clone();
        active_failed.id = "auto-crashed".into();
        let snap = active_failed.snapshot.as_mut().unwrap();
        snap.running = false;
        snap.exit_code = Some(1);
        let mut done_failed = active_failed.clone();
        done_failed.id = "auto-done-crashed".into();

        modify(&f.dir, |s| {
            let t = team(s, "p", &f.team.id)?;
            t.auto_catalog = serde_json::json!({
                "allowAutonomous": false,
                "runs": [
                    {
                        "runId": "r1",
                        "ownershipId": "o1",
                        "status": "paused",
                        "sessions": ["auto-crashed"]
                    },
                    {
                        "runId": "r2",
                        "ownershipId": "o2",
                        "status": "done",
                        "sessions": ["auto-done-crashed"]
                    }
                ]
            });
            Ok(())
        })
        .unwrap();

        let summary = command_response(
            &f.dir,
            &f.project,
            &f.auth(),
            &[f.lead.clone(), active_failed, done_failed],
            Command::Inspect {
                full: false,
                item: None,
            },
        )
        .unwrap();
        assert_eq!(summary["problemSessionsNotShown"], 1);
        let ids: Vec<_> = summary["sessions"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|s| s["id"].as_str())
            .collect();
        assert!(ids.contains(&"auto-crashed"), "{ids:?}");
        assert!(!ids.contains(&"auto-done-crashed"), "{ids:?}");
    }

    #[test]
    fn newer_stage_supersedes_unanswered_merge_confirmation() {
        let f = Fixture::new();
        let load = || modify(&f.dir, |s| Ok(team(s, "p", &f.team.id)?.clone())).unwrap();
        f.cmd(Command::Request {
            id: "merge-1".into(),
            action: "startMerge".into(),
            settings: serde_json::json!({
                "mergeAnyway": true,
                "instruction": "Merge anyway"
            }),
        })
        .unwrap();
        assert!(!stage_active(&load(), None));

        // An invalid stage request leaves the pending merge confirmation untouched.
        assert!(
            f.cmd(Command::Request {
                id: "bad-plan".into(),
                action: "startPlan".into(),
                settings: serde_json::json!({ "goal": "   " }),
            })
            .is_err()
        );
        assert_eq!(load().requests[0].state, WorkflowState::Queued);

        // A valid stage request supersedes the unanswered merge confirmation.
        f.cmd(Command::Request {
            id: "review-1".into(),
            action: "startReview".into(),
            settings: serde_json::json!({}),
        })
        .unwrap();
        let saved = load();
        let merge = saved.requests.iter().find(|r| r.id == "merge-1").unwrap();
        assert_eq!(merge.state, WorkflowState::Failed);
        assert!(
            merge
                .result
                .as_deref()
                .is_some_and(|r| r.contains("Superseded by newer stage request review-1"))
        );
        assert!(
            saved
                .messages
                .iter()
                .any(|m| m.id == "workflow-merge-1" && m.passive)
        );
        // A non-confirmation stage now blocks subsequent stages.
        assert!(stage_active(&saved, None));
        assert!(
            f.cmd(Command::Request {
                id: "plan-2".into(),
                action: "startPlan".into(),
                settings: serde_json::json!({ "goal": "Plan next" }),
            })
            .is_err()
        );

        // Releasing a held stage also supersedes an unanswered commitSource merge confirmation.
        modify(&f.dir, |s| {
            let t = team(s, "p", &f.team.id)?;
            t.requests
                .iter_mut()
                .find(|r| r.id == "review-1")
                .unwrap()
                .state = WorkflowState::Completed;
            t.requests.push(WorkflowRequest {
                id: "held-plan".into(),
                action: WorkflowAction::StartPlan,
                settings: serde_json::json!({ "goal": "Later" }),
                state: WorkflowState::Held,
                result: None,
                council: None,
                council_run: None,
                follow: None,
                chat_id: None,
                chat_title: None,
                created_ms: Some(1),
            });
            Ok(())
        })
        .unwrap();
        f.cmd(Command::Request {
            id: "merge-2".into(),
            action: "startMerge".into(),
            settings: serde_json::json!({
                "commitSource": [" M a.ts"],
                "instruction": "Commit and merge"
            }),
        })
        .unwrap();
        control(
            &f.dir,
            "p",
            &f.team.id,
            Control::ReleaseHeld {
                ids: vec!["held-plan".into()],
            },
            std::slice::from_ref(&f.lead),
        )
        .unwrap();
        let saved = load();
        assert_eq!(
            saved
                .requests
                .iter()
                .find(|r| r.id == "merge-2")
                .unwrap()
                .state,
            WorkflowState::Failed
        );
        assert_eq!(
            saved
                .requests
                .iter()
                .find(|r| r.id == "held-plan")
                .unwrap()
                .state,
            WorkflowState::Queued
        );
    }

    #[test]
    fn releasing_held_merge_confirmation_keeps_it_queued() {
        let f = Fixture::new();
        let load = || modify(&f.dir, |s| Ok(team(s, "p", &f.team.id)?.clone())).unwrap();
        modify(&f.dir, |s| {
            let t = team(s, "p", &f.team.id)?;
            t.requests.push(WorkflowRequest {
                id: "old-confirm".into(),
                action: WorkflowAction::StartMerge,
                settings: serde_json::json!({
                    "mergeAnyway": true,
                    "instruction": "Merge anyway"
                }),
                state: WorkflowState::Waiting,
                result: None,
                council: None,
                council_run: None,
                follow: None,
                chat_id: None,
                chat_title: None,
                created_ms: Some(1),
            });
            t.requests.push(WorkflowRequest {
                id: "held-merge".into(),
                action: WorkflowAction::StartMerge,
                settings: serde_json::json!({
                    "commitSource": [" M a.ts"],
                    "instruction": "Commit and merge"
                }),
                state: WorkflowState::Held,
                result: None,
                council: None,
                council_run: None,
                follow: None,
                chat_id: None,
                chat_title: None,
                created_ms: Some(2),
            });
            Ok(())
        })
        .unwrap();

        control(
            &f.dir,
            "p",
            &f.team.id,
            Control::ReleaseHeld {
                ids: vec!["held-merge".into()],
            },
            std::slice::from_ref(&f.lead),
        )
        .unwrap();

        let saved = load();
        let old = saved
            .requests
            .iter()
            .find(|r| r.id == "old-confirm")
            .unwrap();
        assert_eq!(old.state, WorkflowState::Failed);
        assert!(
            old.result
                .as_deref()
                .is_some_and(|r| r.contains("Superseded by released stage request held-merge"))
        );
        let released = saved
            .requests
            .iter()
            .find(|r| r.id == "held-merge")
            .unwrap();
        assert_eq!(released.state, WorkflowState::Queued);
        assert!(released.result.is_none());
    }

    #[test]
    fn drop_held_clears_pending_merge_confirmations_quietly() {
        let f = Fixture::new();
        let load = || modify(&f.dir, |s| Ok(team(s, "p", &f.team.id)?.clone())).unwrap();
        modify(&f.dir, |s| {
            let t = team(s, "p", &f.team.id)?;
            t.requests.push(WorkflowRequest {
                id: "confirm-merge".into(),
                action: WorkflowAction::StartMerge,
                settings: serde_json::json!({
                    "mergeAnyway": true,
                    "instruction": "Merge anyway"
                }),
                state: WorkflowState::Queued,
                result: None,
                council: None,
                council_run: None,
                follow: None,
                chat_id: None,
                chat_title: None,
                created_ms: Some(1),
            });
            t.requests.push(WorkflowRequest {
                id: "clean-merge".into(),
                action: WorkflowAction::StartMerge,
                settings: serde_json::json!({ "instruction": "Merge when clean" }),
                state: WorkflowState::Queued,
                result: None,
                council: None,
                council_run: None,
                follow: None,
                chat_id: None,
                chat_title: None,
                created_ms: Some(2),
            });
            t.requests.push(WorkflowRequest {
                id: "running-confirm".into(),
                action: WorkflowAction::StartMerge,
                settings: serde_json::json!({
                    "mergeAnyway": true,
                    "instruction": "Merge anyway"
                }),
                state: WorkflowState::Running,
                result: None,
                council: None,
                council_run: None,
                follow: None,
                chat_id: None,
                chat_title: None,
                created_ms: Some(3),
            });
            let before = t.messages.len();
            drop_held(t);
            assert_eq!(t.messages.len(), before);
            Ok(())
        })
        .unwrap();

        let saved = load();
        let pending = saved
            .requests
            .iter()
            .find(|r| r.id == "confirm-merge")
            .unwrap();
        assert_eq!(pending.state, WorkflowState::Failed);
        assert_eq!(pending.result.as_deref(), Some(HELD_DROPPED));
        let clean = saved
            .requests
            .iter()
            .find(|r| r.id == "clean-merge")
            .unwrap();
        assert_eq!(clean.state, WorkflowState::Queued);
        let running = saved
            .requests
            .iter()
            .find(|r| r.id == "running-confirm")
            .unwrap();
        assert_eq!(running.state, WorkflowState::Running);
    }

    #[test]
    fn former_auto_terminal_reports_subsequent_user_work_after_run_ends() {
        let f = Fixture::new();
        let load = || modify(&f.dir, |s| Ok(team(s, "p", &f.team.id)?.clone())).unwrap();
        let mut builder = f.lead.clone();
        builder.id = "auto-builder".into();
        builder.metadata.name = "Builder".into();
        let snap = builder.snapshot.as_mut().unwrap();
        snap.running = true;
        snap.generation = 1;
        snap.status.agent = Some(crate::status::AgentReport {
            state: crate::status::AgentState::Review,
            since_ms: 10,
            message: None,
            prompt: None,
            provider: Some(crate::adapters::Adapter::Codex),
            conversation_id: None,
            turn_id: None,
            authoritative: true,
            approval_pending: false,
            questions: None,
            limit_stopped_ms: None,
            background_work: false,
        });

        modify(&f.dir, |s| {
            let t = team(s, "p", &f.team.id)?;
            t.auto_agents.insert("auto-builder".into());
            t.auto_catalog = serde_json::json!({
                "runs": [{
                    "runId": "r1",
                    "status": "running",
                    "sessions": ["auto-builder"],
                }]
            });
            Ok(())
        })
        .unwrap();

        // Still active while the Auto run is unfinished.
        reconcile_poll(&f.dir, "p", &[f.lead.clone(), builder.clone()], false).unwrap();
        assert!(load().auto_agents.contains("auto-builder"));

        // Run ends while the terminal is ready/idle: reconcile drops it from auto_agents.
        modify(&f.dir, |s| {
            let t = team(s, "p", &f.team.id)?;
            t.auto_catalog = serde_json::json!({
                "runs": [{
                    "runId": "r1",
                    "status": "stopped",
                    "sessions": ["auto-builder"],
                }]
            });
            Ok(())
        })
        .unwrap();
        reconcile_poll(&f.dir, "p", &[f.lead.clone(), builder.clone()], false).unwrap();
        assert!(!load().auto_agents.contains("auto-builder"));

        // User starts a new task in that terminal and it finishes: the lead IS notified.
        builder
            .snapshot
            .as_mut()
            .unwrap()
            .status
            .agent
            .as_mut()
            .unwrap()
            .state = crate::status::AgentState::Working;
        reconcile_poll(&f.dir, "p", &[f.lead.clone(), builder.clone()], false).unwrap();
        builder
            .snapshot
            .as_mut()
            .unwrap()
            .status
            .agent
            .as_mut()
            .unwrap()
            .state = crate::status::AgentState::Review;
        reconcile_poll(&f.dir, "p", &[f.lead.clone(), builder], false).unwrap();
        assert!(
            load()
                .messages
                .iter()
                .any(|m| m.id.starts_with("external-finished-auto-builder-"))
        );
    }
}
