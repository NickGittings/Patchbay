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

fn reason(
    automatic: bool,
    planner: Option<(&Metadata, &SessionSpec)>,
    builder: &Metadata,
    spec: &SessionSpec,
) -> &'static str {
    if !automatic {
        return "Start fresh selected";
    }
    let Some((source, original)) = planner else {
        return "no recorded planner";
    };
    if source.adapter != builder.adapter {
        return "provider changed";
    }
    if source.model != builder.model {
        return "model changed";
    }
    if source.device != builder.device || source.command != builder.command {
        return "preset changed";
    }
    if original.cwd != spec.cwd || original.dirs != spec.dirs {
        return "scope changed";
    }
    if source.model.is_none() {
        return "default model unverified";
    }
    // No adapter currently attests account, active model, grants and role replacement.
    "provider continuity unverified"
}

#[derive(Serialize, Deserialize, PartialEq, Eq, Debug)]
#[serde(rename_all = "camelCase")]
pub(crate) enum State {
    Pending,
    Confirmed,
    FailedBeforeDelivery,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Attempt {
    request_id: String,
    destination: String,
    source: Option<String>,
    generation: Option<u64>,
    revision: String,
    approved_ms: u64,
    updated_ms: u64,
    outcome: String,
    state: State,
}
impl Attempt {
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
            self.state == State::Confirmed || record.is_some(),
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
        let path = dir.join(format!(
            "build-{}.json",
            digest(&(&builder.project_id, task))?
        ));
        match std::fs::read(&path) {
            Ok(bytes) => serde_json::from_slice::<Attempt>(&bytes)?.check(
                request,
                self.approved_ms,
                records,
            )?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
            Err(e) => return Err(e.into()),
        }
        let Source { planner, stop } =
            self.source(records, &builder.project_id, task, &spec.cwd)?;
        let generation = self.generation;
        let outcome = format!(
            "Started fresh · {}",
            reason(
                self.automatic,
                planner.map(|r| (&r.metadata, &r.spec)),
                builder,
                spec
            )
        );
        spec.notice = Some(
            spec.notice
                .take()
                .map_or_else(|| outcome.clone(), |n| format!("{outcome} · {n}")),
        );
        let attempt = Attempt {
            request_id: request.into(),
            destination: spec.id.clone(),
            source: planner.map(|_| self.planner.clone()),
            generation,
            revision: self.revision.clone(),
            approved_ms: self.approved_ms,
            updated_ms: crate::status::unix_ms(std::time::SystemTime::now()),
            outcome,
            state: State::Pending,
        };
        crate::workspace::atomic_write(&path, &serde_json::to_vec(&attempt)?)?;
        Ok((path, attempt, stop))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
            generation: None,
            revision: "revision".into(),
            approved_ms: 1,
            updated_ms: 2,
            outcome: "Started fresh".into(),
            state: State::Pending,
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
        assert_eq!(reason(false, None, &source, &spec), "Start fresh selected");
        assert_eq!(
            reason(true, Some((&source, &spec)), &source, &spec),
            "default model unverified"
        );
        source.model = Some("one".into());
        let mut builder = source.clone();
        let mut launch = spec.clone();
        let source = Some((&source, &spec));
        assert_eq!(
            reason(true, source, &builder, &launch),
            "provider continuity unverified"
        );
        launch.dirs.push("/external".into());
        assert_eq!(reason(true, source, &builder, &launch), "scope changed");
        builder.model = Some("two".into());
        assert_eq!(reason(true, source, &builder, &launch), "model changed");
        builder.adapter = None;
        assert_eq!(reason(true, source, &builder, &launch), "provider changed");
    }
}
