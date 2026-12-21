//! Accepted Plan → Build transitions. Only the session service may commit a dispatch.
use crate::{
    planning, plans,
    pty::SessionSpec,
    session::{Metadata, Record},
    status::AgentState,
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
}

#[derive(Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Transition {
    planner: String,
    generation: Option<u64>,
    automatic: bool,
    approved_ms: u64,
    revision: String,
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
        let latest = read(&path)?;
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
                if let Some(old) = latest {
                    old.check(&request_id, transition.approved_ms, records)?;
                    if old.request_id != request_id {
                        crate::workspace::atomic_write(
                            &archive(&path, &old.request_id)?,
                            &serde_json::to_vec(&old)?,
                        )?;
                    }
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
                let Some(mut a) = (if latest.as_ref().is_some_and(|a| a.request_id == *id) {
                    latest
                } else {
                    read(&archive(&path, id)?)?
                }) else {
                    return Ok(None);
                };
                if !matches!(action, Self::Inspect { .. }) && a.state == State::Prepared {
                    a.state = State::FailedBeforeDelivery;
                    crate::workspace::atomic_write(&path, &serde_json::to_vec(&a)?)?;
                }
                a
            }
        };
        let record = records.iter().find(|r| {
            r.id == attempt.destination
                && r.metadata.project_id == project
                && r.metadata.task.as_deref() == task
                && r.request_ids.contains(&attempt.request_id)
        });
        let current = record.is_some_and(|r| {
            r.request_ids.last() == Some(&attempt.request_id) && r.snapshot.is_some()
        });
        Ok(Some(Status {
            launch_confirmed: attempt.state == State::Confirmed
                || record.is_some_and(|r| r.snapshot.is_some()),
            provider_turn_confirmed: None,
            current,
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
    fn check(&self, request: &str, approved_ms: u64, records: &[Record]) -> Result<()> {
        if self.state == State::FailedBeforeDelivery {
            return Ok(());
        }
        let record = records
            .iter()
            .find(|r| r.id == self.destination && r.request_ids.contains(&self.request_id));
        ensure!(
            record.is_some_and(|r| r.snapshot.is_some()),
            "Build delivery uncertain. Inspect the original Builder before continuing."
        );
        ensure!(
            self.request_id != request
                && self.updated_ms < approved_ms
                && !record.is_some_and(|r| r.snapshot.as_ref().is_some_and(|s| s.running)),
            "A Builder already accepted this plan. Inspect its terminal."
        );
        Ok(())
    }
}

fn settled(report: Option<&crate::status::AgentReport>) -> bool {
    report.is_some_and(|a| {
        a.authoritative
            && !a.background_work
            && !a.approval_pending
            && a.questions.as_ref().is_none_or(Vec::is_empty)
            && matches!(
                a.state,
                AgentState::Idle | AgentState::Review | AgentState::Ended
            )
    })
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
                    settled(snapshot.status.agent.as_ref()),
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
        Ok(Source { planner, stop })
    }

    pub(crate) fn begin(
        &self,
        dir: &Path,
        records: &[Record],
        request: &str,
        builder: &Metadata,
        spec: &mut SessionSpec,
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
        let Source { planner, stop } =
            self.source(records, &builder.project_id, task, &spec.cwd)?;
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

    #[test]
    fn legacy_confirmation_without_a_record_never_authorizes_a_replacement() {
        let bytes=br#"{"requestId":"old","destination":"builder","revision":"abc","approvedMs":1,"updatedMs":2,"outcome":"Started fresh","state":"confirmed"}"#;
        let attempt: Attempt = serde_json::from_slice(bytes).unwrap();
        assert_eq!(attempt.reason, None);
        assert!(attempt.check("new", 3, &[]).is_err());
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
    fn silence_work_and_pending_dialogs_never_authorize_a_stop() {
        assert!(!settled(None));
        let mut report: crate::status::AgentReport =
            serde_json::from_value(serde_json::json!({"state":"idle","sinceMs":1})).unwrap();
        assert!(!settled(Some(&report)));
        report.authoritative = true;
        assert!(settled(Some(&report)));
        report.approval_pending = true;
        assert!(!settled(Some(&report)));
        report.approval_pending = false;
        report.background_work = true;
        assert!(!settled(Some(&report)));
        report.background_work = false;
        for state in [AgentState::Working, AgentState::NeedsInput] {
            report.state = state;
            assert!(!settled(Some(&report)));
        }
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
        assert!(restored.check("other", 3, &[]).is_err());
        attempt.state = State::FailedBeforeDelivery;
        assert!(attempt.check("other", 3, &[]).is_ok());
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
}
