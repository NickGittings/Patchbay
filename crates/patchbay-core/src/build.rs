//! Accepted Plan → Build transitions. Only the session service may commit a dispatch.
use crate::{
    model::{COORDINATOR_SCOPE, WORKER_SCOPE},
    planning, plans,
    pty::SessionSpec,
    session::{Metadata, Record},
    status::{AgentState, SessionStatus},
};
use anyhow::{Result, ensure};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Approval {
    pub plan: plans::Plan,
    pub planner: String,
    pub generation: Option<u64>,
    pub automatic: bool,
    pub approved_ms: u64,
    /// Approved outside Auto. See [`settled`] for what each may retire.
    #[serde(default)]
    pub manual: bool,
}

#[derive(Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Transition {
    planner: String,
    generation: Option<u64>,
    automatic: bool,
    approved_ms: u64,
    revision: String,
    #[serde(default)]
    manual: bool,
}

fn digest(data: &impl Serialize) -> Result<String> {
    Ok(format!("{:x}", Sha256::digest(serde_json::to_vec(data)?)))
}

fn revision(root: &Path, task: Option<&str>, expected: Option<&plans::Plan>) -> Result<String> {
    let scope = planning::artifact_task(task);
    let plan = plans::read(root, scope)?;
    ensure!(
        !plan.text.trim().is_empty() && !plan.cut && expected.is_none_or(|p| p == &plan),
        "Plan changed, missing or too long. Review it before building."
    );
    ensure!(
        crate::proposals::read(root, scope, false)?.is_none(),
        "Assignments changed. Review the proposal before building."
    );
    let applied = crate::proposals::read(root, scope, true)?;
    let trees = crate::git::try_worktrees(root)?;
    let tree = crate::git::owning_worktree(&trees, root)
        .ok_or_else(|| anyhow::anyhow!("Checkout unavailable"))?;
    digest(&(
        root.canonicalize()?,
        task,
        &tree.branch,
        &tree.head,
        plan,
        applied,
    ))
}

impl Approval {
    /// Capture the exact inputs before preparing the Builder briefing.
    /// # Errors
    /// Returns an error if the accepted worktree plan is no longer current.
    pub fn prepare(self, root: &Path, task: Option<&str>) -> Result<Transition> {
        Ok(Transition {
            revision: revision(root, task, Some(&self.plan))?,
            planner: self.planner,
            generation: self.generation,
            automatic: self.automatic,
            approved_ms: self.approved_ms,
            manual: self.manual,
        })
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
enum Reason {
    FreshSelected,
    MissingPlanner,
    ProviderChanged,
    ModelChanged,
    PresetChanged,
    ScopeChanged,
    UnknownModel,
    Unverified,
}
impl std::fmt::Display for Reason {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::FreshSelected => "Start fresh selected",
            Self::MissingPlanner => "no recorded planner",
            Self::ProviderChanged => "provider changed",
            Self::ModelChanged => "model changed",
            Self::PresetChanged => "preset changed",
            Self::ScopeChanged => "scope changed",
            Self::UnknownModel => "default model unverified",
            Self::Unverified => "provider continuity unverified",
        })
    }
}

// Evidence is scoped to one exact pair of launches. Never infer active identity
// from a preset, a matching command or a previous provider turn.
#[derive(Default, Clone, Copy)]
struct Evidence {
    active_identity: bool,
    live_transition: bool,
    exact_history: bool,
}

#[derive(Debug, PartialEq, Eq)]
enum Route {
    Fresh(Reason),
    Live,
    Resume,
}

fn decide(reason: Reason, evidence: Evidence) -> Route {
    if reason != Reason::Unverified || !evidence.active_identity {
        Route::Fresh(reason)
    } else if evidence.live_transition {
        Route::Live
    } else if evidence.exact_history {
        Route::Resume
    } else {
        Route::Fresh(Reason::Unverified)
    }
}

fn reason(
    automatic: bool,
    planner: Option<(&Metadata, &SessionSpec)>,
    builder: &Metadata,
    spec: &SessionSpec,
) -> Reason {
    if !automatic {
        return Reason::FreshSelected;
    }
    let Some((source, original)) = planner else {
        return Reason::MissingPlanner;
    };
    if source.adapter != builder.adapter {
        return Reason::ProviderChanged;
    }
    if source.model != builder.model {
        return Reason::ModelChanged;
    }
    if source.device != builder.device || source.command != builder.command {
        return Reason::PresetChanged;
    }
    if original.cwd != spec.cwd || original.dirs != spec.dirs {
        return Reason::ScopeChanged;
    }
    if source.model.is_none() {
        return Reason::UnknownModel;
    }
    // No adapter currently attests account, active model, grants and role replacement.
    Reason::Unverified
}

#[derive(Serialize, Deserialize, PartialEq, Eq, Debug)]
#[serde(rename_all = "camelCase")]
pub enum State {
    Prepared,
    Pending,
    Confirmed,
    FailedBeforeDelivery,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Attempt {
    request_id: String,
    destination: String,
    source: Option<String>,
    #[serde(default)]
    story: Option<String>,
    generation: Option<u64>,
    revision: String,
    approved_ms: u64,
    updated_ms: u64,
    outcome: String,
    state: State,
    #[serde(default)]
    reason: Option<Reason>,
    #[serde(default)]
    automatic: bool,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Control {
    Inspect {
        request_id: Option<String>,
    },
    Reserve {
        request_id: String,
        destination: String,
        story: Option<String>,
        transition: Transition,
    },
    Release {
        request_id: String,
    },
    Cancel {
        request_id: String,
    },
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    #[serde(flatten)]
    attempt: Attempt,
    launch_confirmed: bool,
    provider_turn_confirmed: Option<bool>,
    current: bool,
    running: bool,
    /// The destination is in a turn, waiting for an answer or running background work,
    /// whichever request started it.
    working: bool,
}

fn receipt(dir: &Path, project: &str, task: Option<&str>) -> Result<PathBuf> {
    Ok(dir.join(format!("build-{}.json", digest(&(project, task))?)))
}
fn archive(path: &Path, request: &str) -> Result<PathBuf> {
    Ok(path.with_extension(format!("{}.json", digest(&request)?)))
}
fn read(path: &Path) -> Result<Option<Attempt>> {
    match std::fs::read(path) {
        Ok(bytes) => Ok(Some(serde_json::from_slice(&bytes)?)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.into()),
    }
}
fn cancelled(path: &Path, request: &str) -> Result<PathBuf> {
    Ok(archive(path, request)?.with_extension("cancelled"))
}
/// Refuse beside a Builder or fix still editing a worktree, whichever launch started it: one left
/// at its prompt may have been given more work since. `here` picks the worktree's sessions.
///
/// # Errors
/// Fails with [`BUILDER_WORKING`] or [`FIXER_WORKING`], or when receipts can't be read.
pub(crate) fn check_idle(
    dir: &Path,
    records: &[Record],
    here: impl Fn(&Record) -> bool,
) -> Result<()> {
    let now = crate::status::unix_ms(std::time::SystemTime::now());
    for record in records.iter().filter(|r| here(r) && engaged(r, now)) {
        let scope = record.metadata.component_id.as_str();
        let root = scope == crate::model::TASK_ROOT_SCOPE;
        // Only a fix records the reviewed branch.
        ensure!(!root || record.metadata.branch.is_none(), FIXER_WORKING);
        ensure!(
            !matches!(scope, COORDINATOR_SCOPE | WORKER_SCOPE) && !(root && built(dir, record)?),
            BUILDER_WORKING
        );
    }
    Ok(())
}
/// Whether a direct Build started this root agent, rather than the user.
fn built(dir: &Path, record: &Record) -> Result<bool> {
    let path = receipt(
        dir,
        &record.metadata.project_id,
        record.metadata.task.as_deref(),
    )?;
    let latest = read(&path)?.map(|a| a.request_id);
    for request in &record.request_ids {
        if latest.as_ref() == Some(request) || archive(&path, request)?.try_exists()? {
            return Ok(true);
        }
    }
    Ok(false)
}

impl Control {
    // Published before waiting on the session operation lock, including while the planner exits.
    pub(crate) fn invalidate(&self, dir: &Path, project: &str, task: Option<&str>) -> Result<()> {
        if let Self::Cancel { request_id } = self {
            crate::workspace::atomic_write(
                &cancelled(&receipt(dir, project, task)?, request_id)?,
                b"1",
            )?;
        }
        Ok(())
    }
    pub(crate) fn apply(
        self,
        dir: &Path,
        project: &str,
        task: Option<&str>,
        records: &[Record],
    ) -> Result<Option<Status>> {
        let path = receipt(dir, project, task)?;
        // Dispatch checks the marker under the operation lock this caller holds, so a
        // cancelled preparation can never be delivered, even if nobody released it.
        let settle = |attempt: Option<Attempt>| -> Result<Option<Attempt>> {
            let Some(mut a) = attempt else {
                return Ok(None);
            };
            if a.state == State::Prepared && cancelled(&path, &a.request_id)?.try_exists()? {
                a.state = State::FailedBeforeDelivery;
            }
            Ok(Some(a))
        };
        let latest = settle(read(&path)?)?;
        let attempt = match self {
            Self::Reserve {
                request_id,
                destination,
                story,
                transition,
            } => {
                ensure!(
                    !request_id.is_empty() && !cancelled(&path, &request_id)?.try_exists()?,
                    "Build cancelled"
                );
                ensure!(
                    !archive(&path, &request_id)?.try_exists()?,
                    "Build request already used. Inspect the original Builder."
                );
                if let Some(old) = &latest {
                    old.check(&request_id, &transition, records)?;
                }
                check_idle(dir, records, |r| {
                    r.metadata.project_id == project && r.metadata.task.as_deref() == task
                })?;
                if let Some(old) = latest.filter(|old| old.request_id != request_id) {
                    crate::workspace::atomic_write(
                        &archive(&path, &old.request_id)?,
                        &serde_json::to_vec(&old)?,
                    )?;
                }
                let attempt = Attempt {
                    request_id,
                    destination,
                    source: Some(transition.planner),
                    story,
                    generation: transition.generation,
                    revision: transition.revision,
                    approved_ms: transition.approved_ms,
                    updated_ms: crate::status::unix_ms(std::time::SystemTime::now()),
                    state: State::Prepared,
                    automatic: transition.automatic,
                    reason: None,
                    outcome: String::new(),
                };
                crate::workspace::atomic_write(&path, &serde_json::to_vec(&attempt)?)?;
                attempt
            }
            Self::Inspect { request_id: None } => {
                let Some(a) = latest else { return Ok(None) };
                a
            }
            action => {
                let id = match &action {
                    Self::Inspect {
                        request_id: Some(id),
                    }
                    | Self::Cancel { request_id: id }
                    | Self::Release { request_id: id } => id,
                    _ => unreachable!(),
                };
                let (target, found) = if latest.as_ref().is_some_and(|a| a.request_id == *id) {
                    (path.clone(), latest)
                } else {
                    let archived = archive(&path, id)?;
                    let found = settle(read(&archived)?)?;
                    (archived, found)
                };
                let Some(mut a) = found else {
                    return Ok(None);
                };
                if !matches!(action, Self::Inspect { .. }) && a.state == State::Prepared {
                    a.state = State::FailedBeforeDelivery;
                    a.updated_ms = crate::status::unix_ms(std::time::SystemTime::now());
                    crate::workspace::atomic_write(&target, &serde_json::to_vec(&a)?)?;
                }
                a
            }
        };
        let record = attempt
            .record(records)
            .filter(|r| r.metadata.project_id == project && r.metadata.task.as_deref() == task);
        let current = record.is_some_and(|r| {
            r.request_ids.last() == Some(&attempt.request_id) && r.snapshot.is_some()
        });
        Ok(Some(Status {
            launch_confirmed: attempt.state == State::Confirmed
                || record.is_some_and(|r| r.snapshot.is_some()),
            provider_turn_confirmed: None,
            current,
            working: record.is_some_and(|r| open(r) && working(r)),
            running: current
                && record.is_some_and(|r| r.snapshot.as_ref().is_some_and(|s| s.running)),
            attempt,
        }))
    }
}
// A Stop issued from another window knows only the opaque session ID.
// Keep both ends addressable until the service finishes dispatch.
#[derive(Default)]
pub(crate) struct Reservations(std::sync::Mutex<std::collections::BTreeMap<String, Reservation>>);
struct Reservation {
    source: Option<String>,
    destination: String,
    marker: PathBuf,
}
impl Reservations {
    /// Reload uncancelled prepared reservations from disk so Stop and Shutdown still
    /// cancel in-flight preparations after a session service restart.
    pub(crate) fn load(dir: &Path) -> Self {
        let mut entries = std::collections::BTreeMap::new();
        let Ok(read_dir) = std::fs::read_dir(dir) else {
            return Self::default();
        };
        for entry in read_dir.flatten() {
            let name = entry.file_name();
            let Some(name) = name.to_str() else {
                continue;
            };
            if !name.starts_with("build-")
                || !name.ends_with(".json")
                || name.matches('.').count() != 1
            {
                continue;
            }
            let path = entry.path();
            let Ok(Some(attempt)) = read(&path) else {
                continue;
            };
            if attempt.state != State::Prepared {
                continue;
            }
            let Ok(marker) = cancelled(&path, &attempt.request_id) else {
                continue;
            };
            if marker.try_exists().unwrap_or(false) {
                continue;
            }
            entries.insert(
                attempt.request_id,
                Reservation {
                    source: attempt.source,
                    destination: attempt.destination,
                    marker,
                },
            );
        }
        Self(std::sync::Mutex::new(entries))
    }
    pub(crate) fn update(
        &self,
        dir: &Path,
        project: &str,
        task: Option<&str>,
        status: &Status,
    ) -> Result<()> {
        let a = &status.attempt;
        let mut entries = self.0.lock().unwrap();
        if a.state == State::Prepared {
            entries.insert(
                a.request_id.clone(),
                Reservation {
                    source: a.source.clone(),
                    destination: a.destination.clone(),
                    marker: cancelled(&receipt(dir, project, task)?, &a.request_id)?,
                },
            );
        } else {
            entries.remove(&a.request_id);
        }
        Ok(())
    }
    pub(crate) fn finish(&self, request: &str) {
        self.0.lock().unwrap().remove(request);
    }
    pub(crate) fn cancel(&self, session: Option<&str>) -> Result<()> {
        for entry in self.0.lock().unwrap().values() {
            if session
                .is_none_or(|id| entry.destination == id || entry.source.as_deref() == Some(id))
            {
                crate::workspace::atomic_write(&entry.marker, b"1")?;
            }
        }
        Ok(())
    }
}

impl Status {
    pub(crate) fn owner(&self) -> Option<&str> {
        self.running.then_some(&self.attempt.destination)
    }
}
/// Mirrored by `FIXER_WORKING` in lib/fixOwner.ts.
const FIXER_WORKING: &str =
    "A Fix agent is still working in this worktree. Wait for it to finish or stop it.";
/// Mirrored by `BUILDER_WORKING` in lib/buildTransition.ts.
const BUILDER_WORKING: &str =
    "A Builder is still working in this worktree. Wait for it to finish or stop it.";

impl Attempt {
    pub(crate) fn before_spawn(
        &mut self,
        path: &Path,
        root: &Path,
        task: Option<&str>,
    ) -> Result<()> {
        ensure!(
            revision(root, task, None)? == self.revision,
            "Checkout, plan or assignments changed during Build"
        );
        ensure!(
            !cancelled(path, &self.request_id)?.try_exists()?,
            "Build cancelled"
        );
        self.state = State::Pending;
        crate::workspace::atomic_write(path, &serde_json::to_vec(self)?)?;
        ensure!(
            !cancelled(path, &self.request_id)?.try_exists()?,
            "Build cancelled"
        );
        Ok(())
    }
    pub(crate) fn finish(mut self, path: &Path, state: State) -> Result<()> {
        self.state = state;
        self.updated_ms = crate::status::unix_ms(std::time::SystemTime::now());
        crate::workspace::atomic_write(path, &serde_json::to_vec(&self)?)
    }
    /// The Builder this request started, which later requests may have resumed.
    fn record<'a>(&self, records: &'a [Record]) -> Option<&'a Record> {
        records
            .iter()
            .find(|r| r.id == self.destination && r.request_ids.contains(&self.request_id))
    }
    /// Whether `next` may replace this attempt under its own `request`.
    fn check(&self, request: &str, next: &Transition, records: &[Record]) -> Result<()> {
        if self.state == State::FailedBeforeDelivery {
            return Ok(());
        }
        let record = self.record(records);
        // A confirmed launch stays settled after its Builder is closed or resumed.
        ensure!(
            self.state == State::Confirmed || record.is_some_and(|r| r.snapshot.is_some()),
            "Build delivery uncertain. Inspect the original Builder before continuing."
        );
        let builder = record.filter(|r| open(r));
        // Mirrored by BUILDER_ACCEPTED in lib/buildTransition.ts.
        ensure!(
            self.request_id != request
                && (self.revision != next.revision
                    // The same plan again: only once its Builder is gone, and never from an
                    // approval given before that Builder started.
                    || builder.is_none() && self.updated_ms < next.approved_ms),
            "A Builder already accepted this plan. Continue in its terminal, or stop it to build again."
        );
        ensure!(!builder.is_some_and(working), BUILDER_WORKING);
        Ok(())
    }
}

/// Running, and not already being stopped.
pub(crate) fn open(record: &Record) -> bool {
    record
        .snapshot
        .as_ref()
        .is_some_and(|s| s.running && !s.status.stopped)
}

/// An idle agent at its prompt isn't working. Without provider hooks, output is the only sign.
pub(crate) fn working(record: &Record) -> bool {
    let Some(status) = record.snapshot.as_ref().map(|s| &s.status) else {
        return false;
    };
    status.agent.as_ref().map_or(status.active, |a| {
        matches!(a.state, AgentState::Working | AgentState::NeedsInput)
            || a.approval_pending
            || a.background_work
            || (!a.authoritative && status.active)
    })
}

/// How long an agent that hasn't replied yet counts as working: it may not have reported its
/// first turn.
const STARTUP_GRACE_MS: u64 = 30_000;

/// Whether an agent is working or still starting.
pub(crate) fn engaged(record: &Record, now: u64) -> bool {
    open(record)
        && (working(record)
            || record.snapshot.as_ref().is_some_and(|s| {
                s.last_reply.is_none() && now.saturating_sub(s.started_ms) < STARTUP_GRACE_MS
            }))
}

/// Whether accepting the plan may stop its running planner.
///
/// Approving by hand also answers `plan_dialog`, the provider's own approval of that plan,
/// and may stop a quiet planner whose provider reports nothing. Auto needs a confirmed end of
/// turn, but has already judged the new plan complete, so background work doesn't hold it.
pub(crate) fn settled(status: &SessionStatus, manual: bool, plan_dialog: bool) -> bool {
    let Some(a) = &status.agent else {
        return manual && !status.active;
    };
    if a.approval_pending || a.questions.as_ref().is_some_and(|q| !q.is_empty()) {
        return false;
    }
    match a.state {
        AgentState::NeedsInput => manual && a.authoritative && plan_dialog,
        AgentState::Idle | AgentState::Review | AgentState::Ended if a.authoritative => {
            !manual || !a.background_work
        }
        AgentState::Idle | AgentState::Review | AgentState::Ended => manual && !status.active,
        _ => false,
    }
}

type Dispatch = (PathBuf, Attempt, Option<(String, u64)>);
pub(crate) struct Source<'a> {
    planner: Option<&'a Record>,
    pub(crate) stop: Option<(String, u64)>,
}
impl Transition {
    pub(crate) fn source<'a>(
        &self,
        records: &'a [Record],
        project_id: &str,
        task: Option<&str>,
        root: &Path,
        plan_dialog: &dyn Fn(u64) -> bool,
    ) -> Result<Source<'a>> {
        ensure!(
            revision(root, task, None)? == self.revision,
            "Checkout, plan or assignments changed during Build"
        );
        let mut planner = None;
        let mut stop = None;
        for record in records {
            let m = &record.metadata;
            if m.project_id != project_id
                || m.component_id != crate::model::PLAN_SCOPE
                || m.task.as_deref() != planning::artifact_task(task)
            {
                continue;
            }
            let live = record.snapshot.as_ref().filter(|s| s.running);
            ensure!(
                live.is_none() || record.id == self.planner,
                "Another planner owns this worktree"
            );
            if record.id != self.planner {
                continue;
            }
            planner = Some(record);
            if let Some(snapshot) = live {
                ensure!(
                    snapshot
                        .launch_directory
                        .as_ref()
                        .unwrap_or(&record.spec.cwd)
                        .canonicalize()?
                        == root.canonicalize()?,
                    "Planner checkout changed"
                );
                ensure!(
                    settled(
                        &snapshot.status,
                        self.manual,
                        plan_dialog(snapshot.generation)
                    ),
                    "Wait for the planner to finish and answer any questions or approvals, or stop it manually."
                );
                stop = Some((record.id.clone(), snapshot.generation));
            }
        }
        let generation = planner
            .and_then(|r| r.snapshot.as_ref())
            .map(|s| s.generation);
        ensure!(
            self.generation == generation,
            "Planner generation changed. Review the plan again."
        );
        if stop.is_some() {
            // Closing the dialog makes the provider withdraw a plan it only presented.
            plans::accept(root, planning::artifact_task(task))?;
        }
        Ok(Source { planner, stop })
    }

    pub(crate) fn begin(
        &self,
        dir: &Path,
        records: &[Record],
        request: &str,
        builder: &Metadata,
        spec: &mut SessionSpec,
        plan_dialog: &dyn Fn(u64) -> bool,
    ) -> Result<Dispatch> {
        ensure!(
            builder.component_id == crate::model::TASK_ROOT_SCOPE
                && builder.kind == crate::TerminalKind::Agent
                && spec.purpose == crate::pty::LaunchPurpose::Ordinary
                && builder.conversation_id.is_none(),
            "Build requires a fresh Builder slot"
        );
        ensure!(
            !records
                .iter()
                .any(|r| r.id == spec.id || r.request_ids.iter().any(|id| id == request)),
            "This Build was already dispatched. Inspect the original Builder."
        );
        let task = builder.task.as_deref();
        let path = receipt(dir, &builder.project_id, task)?;
        let mut attempt = read(&path)?
            .ok_or_else(|| anyhow::anyhow!("Build delivery uncertain. Missing reservation."))?;
        ensure!(
            attempt.state == State::Prepared
                && attempt.request_id == request
                && attempt.destination == spec.id
                && attempt.source.as_deref() == Some(&self.planner)
                && attempt.generation == self.generation
                && attempt.revision == self.revision
                && attempt.automatic == self.automatic
                && attempt.approved_ms == self.approved_ms,
            "Build reservation changed. Inspect the original Builder."
        );
        ensure!(!cancelled(&path, request)?.try_exists()?, "Build cancelled");
        check_idle(dir, records, |r| {
            r.metadata.project_id == builder.project_id && r.metadata.task == builder.task
        })?;
        let Source { planner, stop } =
            self.source(records, &builder.project_id, task, &spec.cwd, plan_dialog)?;
        let code = reason(
            self.automatic,
            planner.map(|r| (&r.metadata, &r.spec)),
            builder,
            spec,
        );
        // Until an adapter can attest this launch, neither route is eligible.
        let Route::Fresh(code) = decide(code, Evidence::default()) else {
            anyhow::bail!("This Builder requires a verified handoff operation")
        };
        let outcome = format!("Started fresh · {code}");
        attempt.reason = Some(code);
        spec.notice = Some(
            spec.notice
                .take()
                .map_or_else(|| outcome.clone(), |n| format!("{outcome} · {n}")),
        );
        attempt.outcome = outcome;
        Ok((path, attempt, stop))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_verified_identity_can_use_independent_live_and_history_evidence() {
        let mut evidence = Evidence {
            active_identity: false,
            live_transition: true,
            exact_history: true,
        };
        assert_eq!(
            decide(Reason::Unverified, evidence),
            Route::Fresh(Reason::Unverified)
        );
        evidence.active_identity = true;
        for reason in [
            Reason::FreshSelected,
            Reason::MissingPlanner,
            Reason::UnknownModel,
            Reason::ScopeChanged,
            Reason::ModelChanged,
            Reason::ProviderChanged,
            Reason::PresetChanged,
        ] {
            assert_eq!(decide(reason, evidence), Route::Fresh(reason));
        }
        assert_eq!(decide(Reason::Unverified, evidence), Route::Live);
        evidence.live_transition = false;
        assert_eq!(decide(Reason::Unverified, evidence), Route::Resume);
        evidence.exact_history = false;
        assert_eq!(
            decide(Reason::Unverified, evidence),
            Route::Fresh(Reason::Unverified)
        );
    }

    fn approval(dir: &Path, plan: &str) -> Transition {
        plans::write(dir, planning::artifact_task(None), plan).unwrap();
        Approval {
            plan: plans::read(dir, planning::artifact_task(None)).unwrap(),
            planner: "planner".into(),
            generation: None,
            automatic: false,
            approved_ms: 3,
            manual: true,
        }
        .prepare(dir, None)
        .unwrap()
    }

    fn next(revision: &str) -> Transition {
        Transition {
            planner: "planner".into(),
            generation: None,
            automatic: false,
            approved_ms: 3,
            revision: revision.into(),
            manual: true,
        }
    }

    fn builder(requests: &[&str], running: bool, status: &serde_json::Value) -> Record {
        let mut full = serde_json::to_value(SessionStatus::default()).unwrap();
        for (key, value) in status.as_object().unwrap() {
            full[key] = value.clone();
        }
        serde_json::from_value(serde_json::json!({
            "id": "builder",
            "metadata": {"projectId": "p", "projectName": "P", "projectRoot": "/p",
                "componentId": "root", "terminalId": "agent", "name": "Agent", "kind": "agent"},
            "spec": {"id": "builder", "command": "claude", "cwd": "/p", "env": {},
                "ready_when": "", "service": false, "notice": null},
            "snapshot": {"chatStartup": "ready", "data": "", "end": 0, "generation": 1,
                "running": running, "exitCode": null, "startedMs": 1, "exitedMs": null,
                "truncated": false, "status": full, "notice": null},
            "history": [], "launchCommand": "claude", "interrupted": false,
            "requestIds": requests
        }))
        .unwrap()
    }

    #[test]
    fn a_confirmed_build_is_settled_once_its_builder_is_closed_resumed_or_idle() {
        // A receipt from before reasons were recorded.
        let bytes = br#"{"requestId":"old","destination":"builder","revision":"abc","approvedMs":1,"updatedMs":2,"outcome":"Started fresh","state":"confirmed"}"#;
        let attempt: Attempt = serde_json::from_slice(bytes).unwrap();
        assert_eq!(attempt.reason, None);
        let idle =
            serde_json::json!({"agent": {"state": "idle", "sinceMs": 1, "authoritative": true}});
        let refusal = |request: &str, revision: &str, record: Option<Record>| {
            attempt
                .check(request, &next(revision), record.as_slice())
                .err()
                .map(|e| e.to_string())
        };
        // Closed, exited, restarted since, or left at its prompt.
        assert_eq!(refusal("new", "abc", None), None);
        assert_eq!(
            refusal("new", "abc", Some(builder(&["old"], false, &idle))),
            None
        );
        assert_eq!(
            refusal("new", "def", Some(builder(&["old", "again"], true, &idle))),
            None
        );
        assert_eq!(
            refusal("new", "def", Some(builder(&["old"], true, &idle))),
            None
        );
        // The clock may step back between two plans, but an old approval can't repeat a build.
        let early = |revision: &str| {
            let mut transition = next(revision);
            transition.approved_ms = 1;
            attempt.check("new", &transition, &[]).is_ok()
        };
        assert!(early("def") && !early("abc"));
        // One being stopped no longer holds the plan it accepted.
        let mut stopping = idle.clone();
        stopping["stopped"] = true.into();
        assert_eq!(
            refusal("new", "abc", Some(builder(&["old"], true, &stopping))),
            None
        );

        let accepted = refusal("new", "abc", Some(builder(&["old"], true, &idle)));
        assert!(accepted.unwrap().contains("already accepted this plan"));
        assert!(
            refusal("old", "def", None)
                .unwrap()
                .contains("already accepted")
        );
        for status in [
            serde_json::json!({"agent": {"state": "working", "sinceMs": 1, "authoritative": true}}),
            serde_json::json!({"agent": {"state": "needsInput", "sinceMs": 1, "authoritative": true}}),
            serde_json::json!({"agent": {"state": "review", "sinceMs": 1, "authoritative": true, "backgroundWork": true}}),
            serde_json::json!({"active": true}),
        ] {
            let working = refusal("new", "def", Some(builder(&["old"], true, &status)));
            assert!(working.unwrap().contains("still working"), "{status}");
        }
    }

    #[test]
    fn an_older_builder_working_again_refuses_a_build_after_a_cancelled_one() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        crate::workspace::private_dir(&dir).unwrap();
        let reserve = |request: &str, records: &[Record]| {
            Control::Reserve {
                request_id: request.into(),
                destination: request.into(),
                story: None,
                transition: next(request),
            }
            .apply(&dir, "p", None, records)
        };
        let release = |request: &str| {
            let request_id = request.into();
            Control::Release { request_id }
                .apply(&dir, "p", None, &[])
                .unwrap();
        };
        let old = |active: bool| {
            let mut old = builder(&["old"], true, &serde_json::json!({"active": active}));
            old.metadata.component_id = crate::model::TASK_ROOT_SCOPE.into();
            [old]
        };
        reserve("old", &[]).unwrap();
        release("old");
        reserve("cancelled", &old(false)).unwrap();
        release("cancelled");
        let error = reserve("new", &old(true)).err().unwrap();
        assert!(error.to_string().contains("still working"), "{error}");
        // A root agent no Build started may keep working, as may one left at its prompt.
        let mut own = old(true);
        own[0].request_ids = vec!["terminal".into()];
        reserve("new", &own).unwrap();
        release("new");
        reserve("newer", &old(false)).unwrap();
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn builds_and_fixes_hold_a_worktree_from_each_other_only_while_working() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        crate::workspace::private_dir(&dir).unwrap();
        let agent = |scope: &str, branch: Option<&str>, active: bool| {
            let mut record = builder(&["old"], true, &serde_json::json!({"active": active}));
            record.metadata.component_id = scope.into();
            record.metadata.branch = branch.map(Into::into);
            record
        };
        let refusal = |record: &Record| {
            check_idle(&dir, std::slice::from_ref(record), |_| true)
                .err()
                .map(|e| e.to_string())
        };
        let root = crate::model::TASK_ROOT_SCOPE;
        // An agent the user opened there is theirs to manage.
        assert_eq!(refusal(&agent(root, None, true)), None);
        let fix = Some("feature");
        assert_eq!(refusal(&agent(root, fix, true)).unwrap(), FIXER_WORKING);
        assert_eq!(refusal(&agent(root, fix, false)), None);
        for scope in [COORDINATOR_SCOPE, WORKER_SCOPE] {
            assert_eq!(refusal(&agent(scope, None, true)).unwrap(), BUILDER_WORKING);
            assert_eq!(refusal(&agent(scope, None, false)), None);
        }
        // The newest Build counts before anything archives its receipt.
        let reserve = |records: &[Record]| {
            Control::Reserve {
                request_id: "old".into(),
                destination: "builder".into(),
                story: None,
                transition: next("rev"),
            }
            .apply(&dir, "p", None, records)
        };
        let error = reserve(&[agent(root, fix, true)]).err().unwrap();
        assert_eq!(error.to_string(), FIXER_WORKING);
        reserve(&[]).unwrap();
        assert_eq!(refusal(&agent(root, None, true)).unwrap(), BUILDER_WORKING);
        assert_eq!(refusal(&agent(root, None, false)), None);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_cancelled_preparation_is_settled_without_a_release() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        crate::workspace::private_dir(&dir).unwrap();
        assert!(
            std::process::Command::new("git")
                .current_dir(&dir)
                .args(["init", "-q"])
                .status()
                .unwrap()
                .success()
        );
        let reserve = |request: &str| Control::Reserve {
            request_id: request.into(),
            destination: "builder".into(),
            story: None,
            transition: approval(&dir, "plan"),
        };
        let status = reserve("first")
            .apply(&dir, "p", None, &[])
            .unwrap()
            .unwrap();
        let reservations = Reservations::default();
        reservations.update(&dir, "p", None, &status).unwrap();
        // Quitting cancels every reservation, and nothing is left to release this one.
        reservations.cancel(None).unwrap();
        let inspect = Control::Inspect { request_id: None };
        let status = inspect.apply(&dir, "p", None, &[]).unwrap().unwrap();
        assert_eq!(status.attempt.state, State::FailedBeforeDelivery);
        assert!(reserve("first").apply(&dir, "p", None, &[]).is_err());
        assert!(reserve("second").apply(&dir, "p", None, &[]).is_ok());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn stop_while_retiring_the_planner_invalidates_the_final_spawn_check() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        crate::workspace::private_dir(&dir).unwrap();
        assert!(
            std::process::Command::new("git")
                .current_dir(&dir)
                .args(["init", "-q"])
                .status()
                .unwrap()
                .success()
        );
        let scope = planning::artifact_task(None);
        plans::write(&dir, scope, "plan").unwrap();
        let transition = Approval {
            plan: plans::read(&dir, scope).unwrap(),
            planner: "planner".into(),
            generation: None,
            automatic: false,
            approved_ms: 1,
            manual: true,
        }
        .prepare(&dir, None)
        .unwrap();
        let status = Control::Reserve {
            request_id: "request".into(),
            destination: "builder".into(),
            story: None,
            transition,
        }
        .apply(&dir, "project", None, &[])
        .unwrap()
        .unwrap();
        let reservations = Reservations::default();
        reservations.update(&dir, "project", None, &status).unwrap();
        reservations.cancel(Some("planner")).unwrap();
        let path = receipt(&dir, "project", None).unwrap();
        let mut attempt = read(&path).unwrap().unwrap();
        assert!(
            attempt
                .before_spawn(&path, &dir, None)
                .unwrap_err()
                .to_string()
                .contains("cancelled")
        );
        assert_eq!(read(&path).unwrap().unwrap().state, State::Prepared);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn only_a_finished_planner_or_its_accepted_plan_dialog_authorizes_a_stop() {
        let mut status = SessionStatus::default();
        // Without a report only a manual approval of a quiet planner counts.
        assert!(settled(&status, true, false) && !settled(&status, false, false));
        status.active = true;
        assert!(!settled(&status, true, false));
        status.active = false;
        let mut report: crate::status::AgentReport =
            serde_json::from_value(serde_json::json!({"state":"idle","sinceMs":1})).unwrap();
        let check = |report: &crate::status::AgentReport, manual, dialog| {
            let agent = Some(report.clone());
            settled(
                &SessionStatus {
                    agent,
                    ..status.clone()
                },
                manual,
                dialog,
            )
        };
        assert!(check(&report, true, false) && !check(&report, false, false));
        report.authoritative = true;
        assert!(check(&report, true, false) && check(&report, false, false));
        report.approval_pending = true;
        assert!(!check(&report, true, true) && !check(&report, false, true));
        report.approval_pending = false;
        // Auto accepts a plan saved by a turn that left work behind.
        report.background_work = true;
        assert!(!check(&report, true, false) && check(&report, false, false));
        report.background_work = false;
        report.state = AgentState::Working;
        assert!(!check(&report, true, true) && !check(&report, false, true));
        // Only the plan's own dialog is answered by approving the plan.
        report.state = AgentState::NeedsInput;
        assert!(!check(&report, true, false) && !check(&report, false, true));
        assert!(check(&report, true, true));
        report.authoritative = false;
        assert!(!check(&report, true, true));
    }

    #[test]
    fn pending_without_a_matching_record_blocks_after_restart_but_failed_spawn_allows_retry() {
        let mut attempt = Attempt {
            request_id: "id".into(),
            destination: "builder".into(),
            source: None,
            story: None,
            generation: None,
            revision: "revision".into(),
            approved_ms: 1,
            updated_ms: 2,
            outcome: "Started fresh".into(),
            state: State::Pending,
            automatic: false,
            reason: None,
        };
        let restored: Attempt =
            serde_json::from_slice(&serde_json::to_vec(&attempt).unwrap()).unwrap();
        assert!(restored.check("other", &next("other"), &[]).is_err());
        attempt.state = State::FailedBeforeDelivery;
        assert!(attempt.check("other", &next("other"), &[]).is_ok());
    }

    #[test]
    fn neither_matching_defaults_nor_explicit_models_enable_unverified_reuse() {
        let mut source: Metadata=serde_json::from_value(serde_json::json!({
            "projectId":"p","projectName":"project","projectRoot":"/p","componentId":"plan","terminalId":"one","name":"Agent","kind":"agent","adapter":"claude"
        })).unwrap();
        let spec:SessionSpec=serde_json::from_value(serde_json::json!({
            "id":"one","command":"claude","cwd":"/p","env":{},"ready_when":"","service":false,"notice":null
        })).unwrap();
        assert_eq!(reason(false, None, &source, &spec), Reason::FreshSelected);
        assert_eq!(
            reason(true, Some((&source, &spec)), &source, &spec),
            Reason::UnknownModel
        );
        source.model = Some("one".into());
        let mut builder = source.clone();
        let mut launch = spec.clone();
        let source = Some((&source, &spec));
        assert_eq!(reason(true, source, &builder, &launch), Reason::Unverified);
        launch.dirs.push("/external".into());
        assert_eq!(
            reason(true, source, &builder, &launch),
            Reason::ScopeChanged
        );
        builder.model = Some("two".into());
        assert_eq!(
            reason(true, source, &builder, &launch),
            Reason::ModelChanged
        );
        builder.adapter = None;
        assert_eq!(
            reason(true, source, &builder, &launch),
            Reason::ProviderChanged
        );
    }

    #[test]
    fn reservations_reload_uncancelled_prepared_receipts_after_service_restart() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        crate::workspace::private_dir(&dir).unwrap();
        let reserve = |project: &str, request: &str| {
            Control::Reserve {
                request_id: request.into(),
                destination: format!("{project}-builder"),
                story: None,
                transition: next("rev"),
            }
            .apply(&dir, project, None, &[])
            .unwrap()
            .unwrap()
        };
        let _active = reserve("p1", "req-active");
        let _released = reserve("p2", "req-released");
        Control::Release {
            request_id: "req-released".into(),
        }
        .apply(&dir, "p2", None, &[])
        .unwrap();

        let reloaded = Reservations::load(&dir);
        reloaded.cancel(Some("p1-builder")).unwrap();
        let status = Control::Inspect { request_id: None }
            .apply(&dir, "p1", None, &[])
            .unwrap()
            .unwrap();
        assert_eq!(status.attempt.state, State::FailedBeforeDelivery);
        assert!(
            Control::Reserve {
                request_id: "req-active".into(),
                destination: "p1-builder".into(),
                story: None,
                transition: next("rev"),
            }
            .apply(&dir, "p1", None, &[])
            .err()
            .unwrap()
            .to_string()
            .contains("Build cancelled")
        );
        std::fs::remove_dir_all(dir).unwrap();
    }
}
