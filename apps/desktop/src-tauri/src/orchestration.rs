//! Desktop boundary for persistent provider runs. Core owns records, scopes and Git operations.
use crate::{AppState, CmdResult, Project, ProjectAccess, blocking, err, service, task_repo};
use patchbay_core::orchestration::{self, Control, Draft, Driver, Restoring, Run, chat};
use patchbay_core::session::{Record, Request};
use patchbay_core::tasks;
use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::Ordering;
use std::sync::{Arc, LazyLock, Mutex, Weak};
use std::time::{Duration, Instant};
use tauri::{State, WebviewWindow};

/// What each project has done since this process began driving it.
#[derive(Default)]
pub(crate) struct Restored {
    pub(crate) idle: Option<(String, u64)>,
    /// Interrupted work was paused, by whichever command came first.
    paused: bool,
    /// The first Chat pass finished; that pass launches and delivers nothing.
    chats: bool,
    cleaned: Option<(Instant, u64)>,
    /// Exclusive project drivers held by this process.
    driver: Option<Arc<Driver>>,
    /// Drivers of closed projects, which a running command may still hold.
    released: Weak<Driver>,
}

impl Restored {
    pub(crate) fn chats_ready(&self) -> bool {
        self.chats
    }

    pub(crate) fn cleanup_due(&self, keep: u64, now: Instant) -> bool {
        self.chats
            && self.cleaned.is_none_or(|(last, previous)| {
                previous != keep || now.duration_since(last) >= Duration::from_secs(3600)
            })
    }

    pub(crate) fn begin_cleanup(&mut self, keep: u64, now: Instant) -> bool {
        if !self.cleanup_due(keep, now) {
            return false;
        }
        self.cleaned = Some((now, keep));
        true
    }

    pub(crate) fn keep_forever(&mut self) {
        self.cleaned = None;
    }

    pub(crate) fn drive(&mut self, root: &Path, id: &str) -> CmdResult<Arc<Driver>> {
        let expected = orchestration::driver_path(root, id).map_err(err)?;
        if let Some(existing) = self.driver.as_ref()
            && existing.path() == expected
        {
            return Ok(Arc::clone(existing));
        }
        self.driver = None;
        // A command from before the project was closed and reopened may still hold the lock.
        let released = self.released.upgrade();
        if let Some(existing) = released.filter(|d| d.path() == expected) {
            self.driver = Some(Arc::clone(&existing));
            return Ok(existing);
        }
        let driver = orchestration::drive(root, id)
            .map_err(err)?
            .ok_or_else(|| orchestration::DRIVEN_ELSEWHERE.to_string())?;
        if driver.taken_over() {
            self.forget();
        }
        let driver = Arc::new(driver);
        self.driver = Some(Arc::clone(&driver));
        Ok(driver)
    }

    /// Give up the project's driver once the commands still using it finish.
    pub(crate) fn release(&mut self) {
        self.idle = None;
        if let Some(driver) = self.driver.take() {
            self.released = Arc::downgrade(&driver);
        }
    }

    pub(crate) fn is_paused(&self) -> bool {
        self.paused
    }

    pub(crate) fn reconcile(
        &mut self,
        root: &Path,
        id: &str,
        records: &[Record],
        sampled_ms: u64,
    ) -> CmdResult<Vec<Run>> {
        let mode = Restoring::from(!self.is_paused());
        let runs = orchestration::reconcile_at(root, id, records, mode, sampled_ms).map_err(err)?;
        self.paused = true;
        Ok(runs)
    }

    pub(crate) fn reconcile_chat(
        &mut self,
        root: &Path,
        id: &str,
        records: &[Record],
        sampled_ms: u64,
    ) -> CmdResult<(Vec<chat::Team>, bool)> {
        self.reconcile(root, id, records, sampled_ms)?;
        let teams = chat::reconcile_poll(root, id, records, !self.chats).map_err(err)?;
        let first = !self.chats;
        self.chats = true;
        Ok((teams, first))
    }

    pub(crate) fn forget(&mut self) {
        self.idle = None;
        self.paused = false;
        self.chats = false;
        self.cleaned = None;
    }
}

type Projects = HashMap<String, Arc<Mutex<Restored>>>;
static RESTORED: LazyLock<Mutex<Projects>> = LazyLock::new(Mutex::default);
pub(crate) fn restored(id: &str) -> Arc<Mutex<Restored>> {
    RESTORED
        .lock()
        .unwrap()
        .entry(id.into())
        .or_default()
        .clone()
}

/// Drive the project for a command that resolved `scoped`, unless it was closed since: nothing
/// would release its driver again. `project_close` marks it closed before releasing.
pub(crate) fn drive(scoped: &ProjectAccess, root: &Path, id: &str) -> CmdResult<Arc<Driver>> {
    let slot = restored(id);
    let mut restored = slot.lock().unwrap();
    if scoped.closed.load(Ordering::SeqCst) {
        return Err("This project was closed".into());
    }
    restored.drive(root, id)
}

#[tauri::command]
pub async fn archived_task_runs(
    project_id: String,
    state: State<'_, AppState>,
) -> CmdResult<Vec<Run>> {
    let (root, _) = task_repo(&state, &project_id)?;
    blocking(move || orchestration::archived_task_runs(&root, &project_id).map_err(err)).await
}

#[tauri::command]
pub async fn provider_run_read(
    project_id: String,
    id: String,
    state: State<'_, AppState>,
) -> CmdResult<Option<Run>> {
    let (root, _) = task_repo(&state, &project_id)?;
    blocking(move || orchestration::find(&root, &project_id, &id).map_err(err)).await
}
#[tauri::command]
pub async fn provider_runs(project_id: String, state: State<'_, AppState>) -> CmdResult<Vec<Run>> {
    let (root, scoped) = task_repo(&state, &project_id)?;
    let bridge = state.service.clone();
    blocking(move || {
        let _driver = drive(&scoped, &root, &project_id)?;
        let sampled_ms = orchestration::now_ms();
        let records = bridge.list()?;
        restored(&project_id)
            .lock()
            .unwrap()
            .reconcile(&root, &project_id, &records, sampled_ms)
    })
    .await
}
#[tauri::command]
pub async fn provider_run_create(
    window: WebviewWindow,
    project_id: String,
    mut project: Project,
    draft: Draft,
    state: State<'_, AppState>,
) -> CmdResult<Run> {
    crate::workspace_window_only(&window)?;
    let (root, scoped) = task_repo(&state, &project_id)?;
    let access = scoped.access.snapshot();
    let bridge = state.service.clone();
    blocking(move || {
        let _driver = drive(&scoped, &root, &project_id)?;
        access.trust(&mut project).map_err(err)?;
        let project = access.restrict(project, &draft.components).map_err(err)?;
        // Existing runs restore paused even when creation is the first operation after restart.
        let slot = restored(&project_id);
        let mut restored = slot.lock().unwrap();
        if !restored.is_paused() {
            let sampled_ms = orchestration::now_ms();
            restored.reconcile(&root, &project_id, &bridge.list()?, sampled_ms)?;
        }
        drop(restored);
        orchestration::create(&project, &project_id, draft).map_err(err)
    })
    .await
}
#[tauri::command]
pub async fn provider_run_control(
    window: WebviewWindow,
    project_id: String,
    id: String,
    control: Control,
    state: State<'_, AppState>,
) -> CmdResult<Run> {
    crate::workspace_window_only(&window)?;
    let (root, scoped) = task_repo(&state, &project_id)?;
    let bridge = state.service.clone();
    blocking(move || {
        let _driver = drive(&scoped, &root, &project_id)?;
        let previous = orchestration::read(&root, &project_id, &id).map_err(err)?;
        if previous.chat_team.is_some() {
            return Err("Use Chat Sub-builder controls for chat-owned rounds".into());
        }
        if let Control::ContinueJob { job, request_id } = &control {
            let owned = previous
                .jobs
                .iter()
                .chain(previous.coordinator.iter())
                .find(|j| &j.id == job && &j.request_id == request_id)
                .ok_or("Provider job ownership changed")?;
            let records = bridge.list()?;
            let ready = records.iter().any(|r| {
                r.request_ids.last() == Some(request_id)
                    && owned.session_id.as_deref() == Some(&r.id)
                    && r.snapshot.as_ref().is_some_and(|s| {
                        s.running
                            && !s.status.stopped
                            && s.status.agent.as_ref().is_some_and(|a| {
                                a.authoritative
                                    && !a.approval_pending
                                    && matches!(
                                        a.state,
                                        patchbay_core::status::AgentState::Idle
                                            | patchbay_core::status::AgentState::Review
                                    )
                            })
                    })
            });
            if !ready {
                return Err("Provider job is not at an owned conversational prompt".into());
            }
        }
        let stopping = matches!(control, Control::Stop | Control::ContinueScan);
        let retry = match &control {
            Control::Retry { job, .. } => Some(job.as_str()),
            _ => None,
        };
        // Stop an old failed process before a retry makes its preserved checkout schedulable.
        let stop_jobs = |run: &Run, only: Option<&str>| -> CmdResult<()> {
            let records = bridge.list()?;
            for job in run.jobs.iter().chain(run.coordinator.iter()).filter(|j| {
                only.is_none()
                    || (Some(j.id.as_str()) == only && j.state == orchestration::JobState::Failed)
            }) {
                if let Some(record) = records.iter().find(|r| {
                    r.request_ids.last() == Some(&job.request_id)
                        && job.session_id.as_deref() == Some(&r.id)
                }) {
                    bridge.call::<()>(Request::Stop {
                        id: record.id.clone(),
                    })?;
                }
            }
            Ok(())
        };
        if let Some(job) = retry {
            stop_jobs(&previous, Some(job))?;
        }
        let result =
            orchestration::control(&root, &project_id, &id, control.clone()).map_err(err)?;
        // The final record includes launches that settled while Stop waited for the core lock.
        if stopping {
            stop_jobs(&result, None)?;
        }
        Ok(result)
    })
    .await
}
#[tauri::command]
pub async fn provider_job_start(
    window: WebviewWindow,
    project_id: String,
    project: Project,
    id: String,
    job: String,
    state: State<'_, AppState>,
) -> CmdResult<Run> {
    crate::workspace_window_only(&window)?;
    let (root, scoped) = task_repo(&state, &project_id)?;
    let access = scoped.access.snapshot();
    let bridge = state.service.clone();
    let server = state.agent_commands.lock().unwrap().clone();
    blocking(move || {
        let _driver = drive(&scoped, &root, &project_id)?;
        let saved = orchestration::read(&root, &project_id, &id).map_err(err)?;
        let project = access.restrict(project, &saved.components).map_err(err)?;
        if saved.chat_team.is_some() {
            if server.is_none() { return Err("The agent command bridge is unavailable; restart Patchbay or continue locally in the lead terminal".into()); }
            crate::agent_commands::cli()?;
        }
        if let Err(error) = orchestration::chat::shared_launch_available(&root, &project_id, &id, &job, &bridge.list()?) {
            orchestration::chat::waiting(&root, &project_id, &id, &job, &error.to_string()).map_err(err)?;
            return Err(err(error));
        }
        orchestration::launch(&root, &project_id, &id, &job, &project, |mut launch| {
            if let Some(task) = launch.task.as_deref() {
                let mut call = |r| bridge.call(r).map_err(anyhow::Error::msg);
                let setup = patchbay_core::worktree_setup::read(&root, task, &mut call)?;
                if let Some(setup) = setup {
                    if setup.attempt == 0
                        && setup.status == patchbay_core::worktree_setup::Status::Preparing
                        && !setup.needs_approval
                    {
                        patchbay_core::worktree_setup::action(
                            &project,
                            &project_id,
                            task,
                            "start",
                            &mut call,
                        )?;
                    }
                    match patchbay_core::worktree_setup::require_ready(&root, task, &mut call) {
                        Err(_) => return Err(patchbay_core::worktree_setup::Pending.into()),
                        // A failed setup lets the agent start, told why.
                        Ok(Some(warning)) => {
                            patchbay_core::worktree_setup::warn_in_briefing(&launch.spec, &warning);
                        }
                        Ok(None) => {}
                    }
                }
            }
            let mut metadata =
                service::metadata(&project_id, &launch.project, launch.scope, &launch.terminal);
            metadata.task.clone_from(&launch.task);
            metadata.project_root.clone_from(&project.root);
            crate::agent_commands::inject(
                server,
                &project_id,
                launch.task.as_deref(),
                &mut launch.spec,
            );
            bridge
                .launch(launch.spec, metadata, launch.request_id, false)
                .map_err(anyhow::Error::msg)
        })
        .map_err(err)
    })
    .await
}

#[tauri::command]
pub async fn orchestration_damage(
    project_id: String,
    state: State<'_, AppState>,
) -> CmdResult<Option<patchbay_core::recovery::Damage>> {
    let (root, _) = task_repo(&state, &project_id)?;
    blocking(move || orchestration::damage(&root).map_err(err)).await
}

#[tauri::command]
pub async fn orchestration_recover(
    window: WebviewWindow,
    project_id: String,
    choice: patchbay_core::recovery::Choice,
    state: State<'_, AppState>,
) -> CmdResult<()> {
    crate::workspace_window_only(&window)?;
    let (root, scoped) = task_repo(&state, &project_id)?;
    let open: Vec<_> = state
        .projects
        .read()
        .unwrap()
        .iter()
        .filter_map(|(id, p)| Some((id.clone(), p.access.snapshot().root()?)))
        .collect();
    blocking(move || {
        let _driver = drive(&scoped, &root, &project_id)?;
        // Every project in the repository reads the same file, so each one restores again.
        let store = tasks::store_dir(&root).map_err(err)?;
        let sharing: Vec<_> = open
            .into_iter()
            .filter(|(_, root)| tasks::store_dir(root).is_ok_and(|dir| dir == store))
            .map(|(id, _)| id)
            .collect();
        let mut ids = sharing;
        ids.push(project_id);
        ids.sort();
        ids.dedup();
        orchestration::recover(&root, choice).map_err(err)?;
        for id in ids {
            restored(&id).lock().unwrap().forget();
        }
        Ok(())
    })
    .await
}

#[test]
fn cleanup_waits_for_recovery_then_runs_hourly_or_on_change() {
    let mut state = Restored::default();
    let now = Instant::now();
    assert!(!state.begin_cleanup(30, now));
    state.chats = true;
    assert!(state.begin_cleanup(30, now));
    assert!(!state.begin_cleanup(30, now + Duration::from_secs(3599)));
    assert!(state.begin_cleanup(30, now + Duration::from_secs(3600)));
    assert!(state.begin_cleanup(7, now + Duration::from_secs(3601)));
    state.keep_forever();
    assert!(state.begin_cleanup(7, now + Duration::from_secs(3602)));
    state.forget();
    assert!(!state.begin_cleanup(7, now + Duration::from_secs(7203)));
}
