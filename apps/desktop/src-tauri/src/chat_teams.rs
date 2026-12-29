//! Session transport for chat coordination. All durable scheduling decisions live in core.
use crate::orchestration::{drive, restored};
use crate::{AppState, CmdResult, blocking, err, task_repo};
use patchbay_core::{
    orchestration::{
        self,
        chat::{self, Control, Team},
    },
    session::{Record, Request},
};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::sync::{Mutex, MutexGuard};
use std::time::Instant;
use tauri::{Manager, State, WebviewWindow};

fn target(root: &Path, task: Option<&str>) -> CmdResult<PathBuf> {
    let path = match task {
        Some(task) => PathBuf::from(
            patchbay_core::tasks::find(root, task)
                .map_err(err)?
                .worktree,
        ),
        None => root.to_path_buf(),
    };
    patchbay_core::git::repo_root(&path).ok_or_else(|| {
        "Chat teams need a supported Git repository; continue locally in the lead terminal".into()
    })
}
#[derive(serde::Serialize)]
pub struct ChatPoll {
    revision: String,
    teams: Option<Vec<Team>>,
    runs: Option<Vec<orchestration::Run>>,
}
const AUTO_RUN_REF_FIELDS: [&str; 3] = ["scanRound", "implementationRun", "implementationLaunch"];

// Acquire `slot` before `workspace` so workspace commands never wait on a slow reconcile.
fn take_history_cleanup(
    state: &AppState,
    slot: &Mutex<crate::orchestration::Restored>,
    now: Instant,
) -> Option<(u64, HashSet<String>)> {
    if !state.workspace_ready.load(Ordering::Acquire) {
        return None;
    }
    let mut restored = slot.lock().unwrap();
    if !restored.chats_ready() {
        return None;
    }
    take_history_cleanup_locked(&state.workspace_ready, &state.workspace, &mut restored, now)
}

fn take_history_cleanup_locked(
    ready: &std::sync::atomic::AtomicBool,
    workspace: &Mutex<crate::Workspace>,
    restored: &mut MutexGuard<'_, crate::orchestration::Restored>,
    now: Instant,
) -> Option<(u64, HashSet<String>)> {
    if !ready.load(Ordering::Acquire) {
        return None;
    }
    let workspace = workspace.lock().unwrap();
    let Some(keep) = orchestration::history_retention_ms(&workspace.settings) else {
        restored.keep_forever();
        return None;
    };
    if !restored.begin_cleanup(keep, now) {
        return None;
    }
    Some((keep, history_references(&workspace)))
}

fn collect_auto_run_ids(layout: &serde_json::Value, ids: &mut HashSet<String>) {
    let Some(auto) = layout.get("auto").and_then(serde_json::Value::as_object) else {
        return;
    };
    for key in AUTO_RUN_REF_FIELDS {
        if let Some(id) = auto.get(key).and_then(serde_json::Value::as_str)
            && !id.is_empty()
        {
            ids.insert(id.to_owned());
        }
    }
}

fn history_references(workspace: &crate::Workspace) -> HashSet<String> {
    let mut ids = HashSet::new();
    for project in &workspace.projects {
        collect_auto_run_ids(&project.layout, &mut ids);
        if let Some(tasks) = project
            .layout
            .get("taskWorkspaces")
            .and_then(serde_json::Value::as_object)
        {
            for layout in tasks.values() {
                collect_auto_run_ids(layout, &mut ids);
            }
        }
    }
    ids
}

#[tauri::command]
pub async fn preview_history(
    days: u64,
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> CmdResult<orchestration::HistoryPreview> {
    crate::workspace_window_only(&window)?;
    if !state
        .workspace_ready
        .load(std::sync::atomic::Ordering::Acquire)
    {
        return Err("Workspace is still loading".into());
    }
    let (keep, references) = {
        let workspace = state.workspace.lock().unwrap();
        let mut settings = workspace.settings.clone();
        settings[orchestration::HISTORY_DAYS_SETTING] = days.into();
        let keep = orchestration::history_retention_ms(&settings).ok_or("No history limit")?;
        (keep, history_references(&workspace))
    };
    let ids: Vec<_> = state.projects.read().unwrap().keys().cloned().collect();
    let mut projects = Vec::new();
    for id in ids {
        let (root, _) = task_repo(&state, &id)?;
        projects.push((id, root));
    }
    blocking(move || {
        let mut total = orchestration::HistoryPreview::default();
        for (id, root) in projects {
            let count =
                orchestration::preview_history(&root, &id, keep, &|key| references.contains(key))
                    .map_err(err)?;
            total.messages += count.messages;
            total.runs += count.runs;
        }
        Ok(total)
    })
    .await
}

#[tauri::command]
pub async fn chat_teams(
    known: Option<String>,
    window: WebviewWindow,
    project_id: String,
    state: State<'_, AppState>,
) -> CmdResult<ChatPoll> {
    crate::workspace_window_only(&window)?;
    let (root, scoped) = task_repo(&state, &project_id)?;
    let bridge = state.service.clone();
    let server = state.agent_commands.lock().unwrap().clone();
    let app = window.app_handle().clone();
    blocking(move || {
        let _driver = drive(&scoped, &root, &project_id)?;
        let sampled_ms = orchestration::now_ms();
        let records = bridge.list()?;
        use orchestration::poll;
        let slot = restored(&project_id);
        let cleanup = take_history_cleanup(&app.state::<AppState>(), &slot, Instant::now());
        if let Some((keep, references)) = cleanup
            && let Err(e) = orchestration::expire_history(&root, &project_id, keep, &|id| {
                references.contains(id)
            })
        {
            eprintln!("Could not clean up Chat and run history: {e}");
        }
        let before = poll::revision(&root).map_err(err)?;
        let key = poll::records_key(&records, &project_id).map_err(err)?;
        let pass = {
            let mut state = slot.lock().unwrap();
            if state
                .idle
                .as_ref()
                .is_some_and(|(rev, k)| *rev == before && *k == key)
            {
                if known.as_ref() == Some(&before) {
                    return Ok(ChatPoll {
                        revision: before,
                        teams: None,
                        runs: None,
                    });
                }
                None
            } else {
                state.idle = None;
                Some(state.reconcile_chat(&root, &project_id, &records, sampled_ms)?)
            }
        };
        let first = pass.as_ref().is_some_and(|(_, first)| *first);
        if let Some((teams, false)) = pass {
            for team in &teams {
                let mut call = |mut request: Request| {
                    if let Request::NewConversation { spec, metadata, .. } = &mut request {
                        crate::agent_commands::inject(
                            server.clone(),
                            &project_id,
                            metadata.task.as_deref(),
                            spec,
                        );
                    }
                    if let Request::Prompt {
                        id,
                        viewer,
                        generation,
                        text,
                        force,
                    } = request
                    {
                        return match bridge
                            .call::<patchbay_core::session::ChatPrompt>(Request::ChatPrompt {
                                id,
                                viewer,
                                generation,
                                text,
                                force,
                            })
                            .map_err(anyhow::Error::msg)?
                        {
                            patchbay_core::session::ChatPrompt::Delivered => {
                                Ok(serde_json::Value::Null)
                            }
                            patchbay_core::session::ChatPrompt::Refused { error } => {
                                Err(chat::DeliveryRefused(error).into())
                            }
                            patchbay_core::session::ChatPrompt::Uncertain { error } => {
                                Err(anyhow::anyhow!(error))
                            }
                        };
                    }
                    bridge.call(request).map_err(anyhow::Error::msg)
                };
                chat::replace_lead(&root, &project_id, &team.id, &records, &mut call)
                    .map_err(err)?;
                // A replacement must rebind before any delivery can resume.
                let fresh: Vec<Record> = bridge.list()?;
                chat::reconcile(&root, &project_id, &fresh, false).map_err(err)?;
                chat::deliver(&root, &project_id, &team.id, &fresh, &mut call).map_err(err)?;
            }
        }
        let (revision, teams, runs) = poll::snapshot(&root, &project_id).map_err(err)?;
        if !first
            && revision == before
            && poll::settled_for_polling(&teams, &runs, &records, sampled_ms)
        {
            let mut state = slot.lock().unwrap();
            if state.is_paused() {
                state.idle = Some((revision.clone(), key));
            }
        }
        let changed = known.as_ref() != Some(&revision);
        Ok(ChatPoll {
            revision,
            teams: changed.then_some(teams),
            runs: changed.then_some(runs),
        })
    })
    .await
}
#[tauri::command]
pub async fn chat_team_initialize(
    window: WebviewWindow,
    project_id: String,
    seed: chat::Initialize,
    state: State<'_, AppState>,
) -> CmdResult<Team> {
    crate::workspace_window_only(&window)?;
    let (root, scoped) = task_repo(&state, &project_id)?;
    let bridge = state.service.clone();
    blocking(move || {
        let _driver = drive(&scoped, &root, &project_id)?;
        let sampled_ms = orchestration::now_ms();
        let records = bridge.list()?;
        let slot = restored(&project_id);
        let mut restored = slot.lock().unwrap();
        if !restored.is_paused() {
            restored.reconcile(&root, &project_id, &records, sampled_ms)?;
        }
        drop(restored);
        let target = target(&root, seed.task.as_deref())?;
        let session = seed.session_id.clone();
        let team = chat::initialize(&root, &project_id, &target, seed, &records).map_err(err)?;
        let briefing: String = bridge.call(Request::ChatBriefing { id: session })?;
        chat::retain_briefing(&root, &project_id, &team.id, &briefing).map_err(err)
    })
    .await
}
#[tauri::command]
pub async fn chat_team_control(
    window: WebviewWindow,
    project_id: String,
    id: String,
    control: Control,
    state: State<'_, AppState>,
) -> CmdResult<Team> {
    crate::workspace_window_only(&window)?;
    let (root, scoped) = task_repo(&state, &project_id)?;
    let bridge = state.service.clone();
    blocking(move || {
        let _driver = drive(&scoped, &root, &project_id)?;
        apply_control(&root, &project_id, &id, control, &|| bridge.list(), &|id| {
            bridge.call(Request::Stop { id })
        })
    })
    .await
}
/// Save `control`, and stop the agents whose work it ends. `list` and `stop` reach the session
/// service.
fn apply_control(
    root: &Path,
    project_id: &str,
    id: &str,
    control: Control,
    list: &dyn Fn() -> CmdResult<Vec<Record>>,
    stop: &dyn Fn(String) -> CmdResult<()>,
) -> CmdResult<Team> {
    let records = list()?;
    let before = chat::list(root, project_id)
        .map_err(err)?
        .into_iter()
        .find(|t| t.id == id)
        .ok_or("Unknown chat team")?;
    // Every stop is tried; the failures are collected so one doesn't leave the rest running.
    let stop_workers = |only: Option<&str>, failures: &mut Vec<String>| -> CmdResult<()> {
        let runs = orchestration::list(root, project_id).map_err(err)?;
        let records = list()?;
        for job in runs
            .iter()
            .filter(|r| r.chat_team.as_deref() == Some(&before.id))
            .flat_map(|r| &r.jobs)
            .filter(|j| {
                only.is_none_or(|id| j.id == id && j.state == orchestration::JobState::Failed)
            })
        {
            if let Some(record) = records.iter().find(|r| {
                job.session_id.as_deref() == Some(&r.id)
                    && r.request_ids.last() == Some(&job.request_id)
            }) && let Err(error) = stop(record.id.clone())
            {
                failures.push(error);
            }
        }
        Ok(())
    };
    if let Control::Retry { assignment, .. } = &control {
        let mut failures = Vec::new();
        stop_workers(Some(assignment), &mut failures)?;
        if let Some(error) = failures.into_iter().next() {
            return Err(error);
        }
    }
    let stopping = matches!(control, Control::Stop);
    let stop_single = match &control {
        Control::Discard { assignment } => Some((assignment.clone(), "Job discarded")),
        Control::Cancel { assignment } => Some((assignment.clone(), "Job stopped")),
        _ => None,
    };
    let result = chat::control(root, project_id, id, control, &records).map_err(err)?;
    // Only once the discard or cancel is saved: a refused one leaves the agent at work.
    if let Some((assignment, label)) = stop_single {
        let mut failures = Vec::new();
        stop_workers(Some(&assignment), &mut failures)?;
        if let Some(error) = failures.into_iter().next() {
            return Err(format!(
                "{label}, but its agent could not be stopped: {error}"
            ));
        }
    }
    if !stopping {
        return Ok(result);
    }
    // Stop work ends the lead's running stages too: each request with the agents it runs.
    // Read after the Stop, so a stage that saved its launch meanwhile is included.
    let stages: Vec<(String, StageAgents)> = result
        .requests
        .iter()
        .filter(|r| r.state == chat::WorkflowState::Running)
        .filter_map(|r| Some((r.id.clone(), stage_sessions(r)?)))
        .collect();
    let mut failures = Vec::new();
    stop_workers(None, &mut failures)?;
    // Listed again, so an agent launched since the first listing is seen running.
    let records: Vec<Record> = list()?;
    let mut stopped_any = false;
    for (request, agents) in stages {
        // A review with reviewers still to launch is cut short whether or not one runs.
        let mut stopped = agents.unlaunched;
        for (session, started_ms) in agents.sessions {
            // Agents stay at their prompt once done: one whose turn ended has finished its
            // stage, which settles from its real outcome.
            if !records.iter().any(|r| {
                r.id == session
                    && r.snapshot.as_ref().is_some_and(|s| s.running)
                    && !started_ms.is_some_and(|ms| chat::turn_ended_since(r, ms))
            }) {
                continue;
            }
            match stop(session) {
                Ok(()) => stopped = true,
                Err(error) => failures.push(error),
            }
        }
        // A stage whose agents had already finished keeps running until it settles from its
        // real outcome; only one whose work this Stop cut short fails.
        if stopped {
            stopped_any = true;
            // It may have settled meanwhile, which is its outcome then.
            let _ = chat::control(
                root,
                project_id,
                id,
                Control::RequestState {
                    id: request,
                    state: chat::WorkflowState::Failed,
                    result: Some(chat::STOPPED_BY_USER.into()),
                    passive: true,
                    follow: None,
                    chat_id: None,
                    chat_title: None,
                },
                &records,
            );
        }
    }
    if !failures.is_empty() {
        return Err(format!(
            "Work stopped, but some agents could not be stopped: {}",
            failures.join("; ")
        ));
    }
    if !stopped_any {
        return Ok(result);
    }
    Ok(chat::list(root, project_id)
        .map_err(err)?
        .into_iter()
        .find(|t| t.id == id)
        .unwrap_or(result))
}
/// The agents a running lead stage works with.
struct StageAgents {
    /// Each agent's session and when its launch began, if saved.
    sessions: Vec<(String, Option<u64>)>,
    /// A review or council with reviewers not yet launched, which a stopped team never launches.
    unlaunched: bool,
}
fn member_state(m: &serde_json::Value) -> &str {
    m.get("state")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("")
}
/// A plan, build, fix or merge's one agent, which its saved result names, or a review's or
/// council's reviewers (the desktop's `CouncilRun` members).
fn stage_sessions(r: &chat::WorkflowRequest) -> Option<StageAgents> {
    if r.action.is_agent_stage() {
        let result: serde_json::Value = serde_json::from_str(r.result.as_deref()?).ok()?;
        return Some(StageAgents {
            sessions: vec![(
                result.get("sessionId")?.as_str()?.to_owned(),
                result.get("startedMs").and_then(serde_json::Value::as_u64),
            )],
            unlaunched: false,
        });
    }
    let members = r.council_run.as_ref()?.get("members")?.as_array()?;
    Some(StageAgents {
        sessions: members
            .iter()
            .filter(|m| member_state(m) == "running")
            .filter_map(|m| {
                Some((
                    m.get("sessionId")?.as_str()?.to_owned(),
                    m.get("startedMs").and_then(serde_json::Value::as_u64),
                ))
            })
            .collect(),
        unlaunched: members
            .iter()
            .any(|m| matches!(member_state(m), "queued" | "launching")),
    })
}
/// The project's saved Chat conversations (`lib/chatHistory.ts` owns their schema).
#[tauri::command]
pub async fn chat_history_read(
    window: WebviewWindow,
    project_id: String,
    state: State<'_, AppState>,
) -> CmdResult<patchbay_core::chat_history::Saved> {
    crate::workspace_window_only(&window)?;
    let (root, _) = task_repo(&state, &project_id)?;
    blocking(move || patchbay_core::chat_history::read(&root, &project_id).map_err(err)).await
}
#[tauri::command]
pub async fn chat_history_write(
    window: WebviewWindow,
    project_id: String,
    document: serde_json::Value,
    revision: String,
    state: State<'_, AppState>,
) -> CmdResult<bool> {
    crate::workspace_window_only(&window)?;
    let (root, _) = task_repo(&state, &project_id)?;
    blocking(move || {
        patchbay_core::chat_history::write(&root, &project_id, &document, &revision).map_err(err)
    })
    .await
}
#[tauri::command]
pub async fn chat_team_message(
    window: WebviewWindow,
    project_id: String,
    id: String,
    assignment: String,
    message_id: String,
    text: String,
    state: State<'_, AppState>,
) -> CmdResult<Team> {
    crate::workspace_window_only(&window)?;
    let (root, scoped) = task_repo(&state, &project_id)?;
    blocking(move || {
        let _driver = drive(&scoped, &root, &project_id)?;
        chat::side_message(&root, &project_id, &id, &assignment, message_id, text).map_err(err)
    })
    .await
}
#[tauri::command]
pub async fn auto_worktree_ownership(
    window: WebviewWindow,
    project_id: String,
    task: Option<String>,
    id: String,
    acquire: bool,
    state: State<'_, AppState>,
) -> CmdResult<()> {
    crate::workspace_window_only(&window)?;
    let (root, scoped) = task_repo(&state, &project_id)?;
    blocking(move || {
        let _driver = drive(&scoped, &root, &project_id)?;
        let tree = if acquire {
            target(&root, task.as_deref())?
        } else {
            root.clone()
        };
        chat::auto_ownership(&root, &project_id, &tree, &id, acquire).map_err(err)
    })
    .await
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn chat_team_new_lead(
    window: WebviewWindow,
    project_id: String,
    project: patchbay_core::Project,
    id: String,
    terminal: patchbay_core::TerminalSpec,
    request_id: String,
    read_only_lead: Option<bool>,
    state: State<'_, AppState>,
) -> CmdResult<Team> {
    crate::workspace_window_only(&window)?;
    let (root, scoped) = task_repo(&state, &project_id)?;
    let access = scoped.access.snapshot();
    let bridge = state.service.clone();
    blocking(move || {
        let _driver = drive(&scoped, &root, &project_id)?;
        let project = access.restrict(project, &[]).map_err(err)?;
        if let Some(enabled) = read_only_lead {
            chat::set_read_only_lead(&root, &project_id, &id, enabled).map_err(err)?;
        }
        let records: Vec<Record> = bridge.list()?;
        chat::new_lead(
            &root,
            &project,
            &project_id,
            &id,
            terminal,
            request_id,
            &records,
        )
        .map_err(err)
    })
    .await
}

/// Main-window workflow driver uses the same authenticated lead command and durable job IDs.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn chat_team_delegate_shared(
    window: WebviewWindow,
    project_id: String,
    project: patchbay_core::Project,
    id: String,
    request_id: String,
    assignments: Vec<orchestration::AssignmentDraft>,
    worktree: Option<String>,
    state: State<'_, AppState>,
) -> CmdResult<Team> {
    crate::workspace_window_only(&window)?;
    let (root, scoped) = task_repo(&state, &project_id)?;
    let access = scoped.access.snapshot();
    let bridge = state.service.clone();
    blocking(move || {
        let _driver = drive(&scoped, &root, &project_id)?;
        let project = access.restrict(project, &[]).map_err(err)?;
        let team = chat::list(&root, &project_id)
            .map_err(err)?
            .into_iter()
            .find(|t| t.id == id)
            .ok_or("Unknown team")?;
        let launch = patchbay_core::agent_bridge::LaunchContext {
            generation: Some(team.lead.generation),
            project_id,
            task: team.task,
            agent_session: team.lead.session_id,
            role: patchbay_core::agent_bridge::Role::Component,
        };
        chat::command(
            &root,
            &project,
            &launch,
            &bridge.list()?,
            chat::Command::DelegateShared {
                id: request_id,
                assignments,
                worktree,
            },
        )
        .map_err(err)
    })
    .await
}

/// Resolve the worktree's existing conversation before submitting a user message.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn chat_continue(
    window: WebviewWindow,
    project_id: String,
    project: patchbay_core::Project,
    id: String,
    saved_context: String,
    read_only_lead: Option<bool>,
    state: State<'_, AppState>,
) -> Result<chat::Continuation, chat::ContinuationFailure> {
    use chat::{ContinuationFailure, FailureKind};
    crate::workspace_window_only(&window)
        .map_err(|e| ContinuationFailure::new(FailureKind::Configuration, e))?;
    let (root, scoped) = task_repo(&state, &project_id)
        .map_err(|e| ContinuationFailure::new(FailureKind::Configuration, e))?;
    let access = scoped.access.snapshot();
    let bridge = state.service.clone();
    let server = state.agent_commands.lock().unwrap().clone();
    tauri::async_runtime::spawn_blocking(move || -> anyhow::Result<chat::Continuation> {
        let _driver = drive(&scoped, &root, &project_id)
            .map_err(|e| ContinuationFailure::new(FailureKind::Configuration, e))?;
        let project = access
            .restrict(project, &[])
            .map_err(|e| ContinuationFailure::new(FailureKind::Access, e.to_string()))?;
        if let Some(enabled) = read_only_lead {
            chat::set_read_only_lead(&root, &project_id, &id, enabled)
                .map_err(|e| ContinuationFailure::new(FailureKind::Configuration, e.to_string()))?;
        }
        chat::continue_lead(
            &root,
            &project,
            &project_id,
            &id,
            &saved_context,
            |mut request| {
                if let Request::ChatResume { id, .. }
                | Request::ResetConversation { id, .. }
                | Request::ResumeConversation { id, .. } = &request
                {
                    let records = bridge
                        .list()
                        .map_err(|e| ContinuationFailure::new(FailureKind::Connection, e))?;
                    let record = records.iter().find(|r| &r.id == id).ok_or_else(|| {
                        ContinuationFailure::new(
                            FailureKind::Connection,
                            "Session unavailable; retry to reconcile",
                        )
                    })?;
                    let mut roots = match &record.metadata.task {
                        Some(task) => vec![target(&root, Some(task)).map_err(anyhow::Error::msg)?],
                        None => scoped.roots(),
                    };
                    roots.extend(patchbay_core::plans::existing_dir(&root));
                    roots.extend(patchbay_core::orchestration::existing_outputs_root(&root));
                    patchbay_core::session::check_resume(record, &roots).map_err(|e| {
                        ContinuationFailure::new(FailureKind::Access, format!("{e:#}"))
                    })?;
                }
                if let Request::NewConversation { spec, metadata, .. } = &mut request {
                    crate::agent_commands::inject(
                        server.clone(),
                        &project_id,
                        metadata.task.as_deref(),
                        spec,
                    );
                }
                bridge
                    .call_reporting(request)
                    .map_err(|(message, uncertain)| {
                        ContinuationFailure::new(
                            if uncertain {
                                FailureKind::Uncertain
                            } else {
                                FailureKind::Connection
                            },
                            message,
                        )
                        .into()
                    })
            },
        )
    })
    .await
    .map_err(|e| ContinuationFailure::new(FailureKind::Uncertain, e.to_string()))?
    .map_err(ContinuationFailure::from_error)
}

#[cfg(test)]
mod tests {
    use super::*;
    use patchbay_core::orchestration::JobState;
    use std::cell::RefCell;
    use std::process::Command;

    struct Repo(PathBuf);
    impl Drop for Repo {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn record(root: &Path, id: &str, request: &str) -> Record {
        serde_json::from_value(serde_json::json!({
            "id": id,
            "metadata": {
                "projectId": "p", "projectName": "P", "projectRoot": root, "componentId": "@task",
                "terminalId": id, "name": "Codex", "kind": "agent", "adapter": "codex"
            },
            "spec": {"id": id, "command": "codex", "cwd": root, "env": {}, "ready_when": "", "service": false},
            "snapshot": {
                "data": "", "end": 0, "truncated": false, "generation": 1, "running": true,
                "exitCode": null, "startedMs": 1, "exitedMs": null,
                "status": patchbay_core::status::SessionStatus::default()
            },
            "history": [],
            "interrupted": false,
            "requestIds": [request]
        }))
        .unwrap()
    }

    /// A team with one round, whose failed assignment `a` still has a live agent.
    fn team_with_failed_job(sibling: JobState) -> (Repo, String, Vec<Record>) {
        static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let dir = std::env::temp_dir().join(format!(
            "patchbay-control-{}-{}-{sibling:?}",
            std::process::id(),
            NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let repo = Repo(dir.canonicalize().unwrap());
        let root = repo.0.as_path();
        for args in [
            &["init", "-b", "main"][..],
            &[
                "-c",
                "user.email=test@example.invalid",
                "-c",
                "user.name=Test",
                "commit",
                "--allow-empty",
                "-m",
                "Initial",
            ],
        ] {
            assert!(
                Command::new("git")
                    .current_dir(root)
                    .args(args)
                    .output()
                    .unwrap()
                    .status
                    .success()
            );
        }
        let preset = serde_json::json!({
            "id": "codex", "name": "Codex", "kind": "agent", "command": "codex", "adapter": "codex"
        });
        let records = vec![
            record(root, "lead", "lead-request"),
            record(root, "worker", "request-a"),
        ];
        let seed = serde_json::from_value(serde_json::json!({
            "task": null, "sessionId": "lead", "preset": preset, "paused": false,
            "checkpoint": {
                "goal": "Build", "constraints": "", "decisions": "", "remaining": "",
                "validation": ""
            }
        }))
        .unwrap();
        let team = chat::initialize(root, "p", root, seed, &records).unwrap();
        let job = |id: &str, state: JobState, session: Option<&str>| {
            serde_json::json!({
                "id": id, "preset": "codex", "terminal": preset, "state": state,
                "requestId": format!("request-{id}"), "sessionId": session, "error": null,
                "report": null, "instructions": "Do it", "components": [], "dependencies": [],
                "task": null, "base": null, "commit": null, "summary": null,
                "integrationBase": null, "integratedHead": null, "resultKind": "report"
            })
        };
        let file = patchbay_core::tasks::store_dir(root)
            .unwrap()
            .join("orchestration.json");
        let mut store: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
        store["runs"] = serde_json::json!([{
            "chatTeam": team.id, "id": "round", "projectId": "p", "task": null,
            "kind": "implementation", "state": "paused", "goal": "Build", "components": [],
            "target": root, "branch": "main", "sourceRevision": "", "sourceRoots": [],
            "integratedHead": "", "coordinator": null, "workers": [], "sealed": true,
            "acceptedPartial": false, "error": null,
            "jobs": [job("a", JobState::Failed, Some("worker")), job("b", sibling, None)]
        }]);
        std::fs::write(&file, serde_json::to_vec(&store).unwrap()).unwrap();
        (repo, team.id, records)
    }

    fn discard(
        repo: &Repo,
        team: &str,
        records: &[Record],
        stop: &dyn Fn(String) -> CmdResult<()>,
    ) -> CmdResult<Team> {
        apply_control(
            &repo.0,
            "p",
            team,
            Control::Discard {
                assignment: "a".into(),
            },
            &|| Ok(records.to_vec()),
            stop,
        )
    }

    #[test]
    fn a_refused_discard_leaves_the_agent_running() {
        let (repo, team, records) = team_with_failed_job(JobState::Pending);
        let stopped = RefCell::new(vec![]);
        let refused = discard(&repo, &team, &records, &|id| {
            stopped.borrow_mut().push(id);
            Ok(())
        })
        .unwrap_err();
        assert!(refused.contains("unfinished"), "{refused}");
        assert!(stopped.borrow().is_empty(), "{stopped:?}");
    }

    #[test]
    fn a_discard_stops_only_the_discarded_jobs_agent() {
        let (repo, team, records) = team_with_failed_job(JobState::Failed);
        let stopped = RefCell::new(vec![]);
        discard(&repo, &team, &records, &|id| {
            stopped.borrow_mut().push(id);
            Ok(())
        })
        .unwrap();
        assert_eq!(*stopped.borrow(), ["worker"]);
    }

    #[test]
    fn a_cancel_stops_the_running_jobs_agent() {
        let (repo, team, records) = team_with_failed_job(JobState::Running);
        let file = patchbay_core::tasks::store_dir(&repo.0)
            .unwrap()
            .join("orchestration.json");
        let mut store: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
        store["runs"][0]["jobs"][0]["state"] = serde_json::json!("running");
        std::fs::write(&file, serde_json::to_vec(&store).unwrap()).unwrap();
        let stopped = RefCell::new(vec![]);
        apply_control(
            &repo.0,
            "p",
            &team,
            Control::Cancel {
                assignment: "a".into(),
            },
            &|| Ok(records.clone()),
            &|id| {
                stopped.borrow_mut().push(id);
                Ok(())
            },
        )
        .unwrap();
        assert_eq!(*stopped.borrow(), ["worker"]);
    }

    #[test]
    fn provider_runs_restoring_first_still_defers_the_first_chat_pass() {
        let (repo, _, records) = team_with_failed_job(JobState::Failed);
        let file = patchbay_core::tasks::store_dir(&repo.0)
            .unwrap()
            .join("orchestration.json");
        let mut store: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
        store["teams"][0]["requests"] = serde_json::json!([{
            "id": "req-1", "action": "startPlan", "settings": {"goal": "Plan"},
            "state": "starting", "result": null, "council": null, "councilRun": null
        }]);
        std::fs::write(&file, serde_json::to_vec(&store).unwrap()).unwrap();

        let mut restored = crate::orchestration::Restored::default();
        restored
            .reconcile(&repo.0, "p", &records, orchestration::now_ms())
            .unwrap();
        assert!(restored.is_paused());
        let teams = chat::list(&repo.0, "p").unwrap();
        assert_eq!(teams[0].requests[0].state, chat::WorkflowState::Uncertain);

        let (teams, first) = restored
            .reconcile_chat(&repo.0, "p", &records, orchestration::now_ms())
            .unwrap();
        assert!(first);
        assert_eq!(teams[0].requests[0].state, chat::WorkflowState::Uncertain);

        let (_, second) = restored
            .reconcile_chat(&repo.0, "p", &records, orchestration::now_ms())
            .unwrap();
        assert!(!second);
    }

    #[test]
    fn a_failed_chat_pass_does_not_pause_again() {
        let (repo, _, records) = team_with_failed_job(JobState::Failed);
        let file = patchbay_core::tasks::store_dir(&repo.0)
            .unwrap()
            .join("orchestration.json");
        let mut store: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
        store["runs"] = serde_json::json!([]);
        store["teams"][0]["informationRequests"] = serde_json::json!([{
            "id": "q", "recipient": "missing-session", "generation": 1,
            "question": "Status?", "response": null, "error": null
        }]);
        store["teams"][0]["messages"] = serde_json::json!([{
            "id": "ask-failed-q", "sequence": 1, "sender": "patchbay",
            "recipient": "lead", "assignment": null, "text": "conflicting text",
            "state": "delivered", "generation": null, "passive": false
        }]);
        std::fs::write(&file, serde_json::to_vec(&store).unwrap()).unwrap();

        let mut restored = crate::orchestration::Restored::default();
        assert!(
            restored
                .reconcile_chat(&repo.0, "p", &records, orchestration::now_ms())
                .is_err()
        );
        assert!(restored.is_paused());
        let paused = chat::list(&repo.0, "p").unwrap();
        assert_eq!(paused[0].state, orchestration::State::Paused);
        assert_eq!(
            paused[0].error.as_deref(),
            Some(orchestration::RESTART_NOTICE)
        );

        let mut store: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
        store["teams"][0]["messages"] = serde_json::json!([]);
        store["teams"][0]["state"] = serde_json::json!("running");
        store["teams"][0]["error"] = serde_json::Value::Null;
        std::fs::write(&file, serde_json::to_vec(&store).unwrap()).unwrap();

        let (teams, first) = restored
            .reconcile_chat(&repo.0, "p", &records, orchestration::now_ms())
            .unwrap();
        assert!(first);
        assert_eq!(teams[0].state, orchestration::State::Running);
        assert!(teams[0].information_requests[0].error.is_some());
    }

    #[test]
    fn recovering_state_restores_the_project_again() {
        let (repo, _, records) = team_with_failed_job(JobState::Failed);
        let mut restored = crate::orchestration::Restored::default();
        let (_, first) = restored
            .reconcile_chat(&repo.0, "p", &records, orchestration::now_ms())
            .unwrap();
        assert!(first);
        assert!(restored.is_paused());

        restored.forget();
        assert!(!restored.is_paused());
        let (_, again) = restored
            .reconcile_chat(&repo.0, "p", &records, orchestration::now_ms())
            .unwrap();
        assert!(again);
    }

    #[test]
    fn reopening_a_project_reuses_the_driver_a_running_command_holds() {
        let (repo, _, _) = team_with_failed_job(JobState::Failed);
        let mut restored = crate::orchestration::Restored::default();
        let running = restored.drive(&repo.0, "p").unwrap();
        restored.release();
        let reopened = restored.drive(&repo.0, "p").unwrap();
        assert!(std::sync::Arc::ptr_eq(&running, &reopened));

        // Closed for good, the last command gives the lock up.
        restored.release();
        drop((running, reopened));
        assert!(
            orchestration::drive_as(&repo.0, "p", "other-process")
                .unwrap()
                .is_some()
        );
    }

    #[test]
    fn a_command_cannot_drive_a_project_closed_since_it_started() {
        let (repo, _, _) = team_with_failed_job(JobState::Failed);
        let scoped = crate::ProjectAccess::default();
        drop(drive(&scoped, &repo.0, "closing").unwrap());
        scoped
            .closed
            .store(true, std::sync::atomic::Ordering::SeqCst);
        restored("closing").lock().unwrap().release();
        assert!(drive(&scoped, &repo.0, "closing").is_err());
        assert!(
            orchestration::drive_as(&repo.0, "closing", "other-process")
                .unwrap()
                .is_some()
        );
    }

    #[test]
    fn driver_takeover_forgets_project_but_same_process_release_does_not() {
        let (repo, _, records) = team_with_failed_job(JobState::Failed);
        let mut restored = crate::orchestration::Restored::default();
        let d1 = restored.drive(&repo.0, "p").unwrap();
        assert!(d1.taken_over());
        let (_, first) = restored
            .reconcile_chat(&repo.0, "p", &records, orchestration::now_ms())
            .unwrap();
        assert!(first);
        assert!(restored.is_paused());
        let (_, second) = restored
            .reconcile_chat(&repo.0, "p", &records, orchestration::now_ms())
            .unwrap();
        assert!(!second);

        // Releasing and re-acquiring in the same process preserves restore state.
        drop(d1);
        restored.release();
        let d2 = restored.drive(&repo.0, "p").unwrap();
        assert!(!d2.taken_over());
        assert!(restored.is_paused());
        let (_, after_reopen) = restored
            .reconcile_chat(&repo.0, "p", &records, orchestration::now_ms())
            .unwrap();
        assert!(!after_reopen);

        // Another process taking over while released causes the next drive here to forget state.
        drop(d2);
        restored.release();
        let other = orchestration::drive_as(&repo.0, "p", "other-process")
            .unwrap()
            .unwrap();
        assert_eq!(
            restored.drive(&repo.0, "p").unwrap_err(),
            orchestration::DRIVEN_ELSEWHERE
        );
        drop(other);

        let d3 = restored.drive(&repo.0, "p").unwrap();
        assert!(d3.taken_over());
        assert!(!restored.is_paused());
        let (_, after_takeover) = restored
            .reconcile_chat(&repo.0, "p", &records, orchestration::now_ms())
            .unwrap();
        assert!(after_takeover);
    }

    #[test]
    fn history_references_only_matches_exact_auto_run_ids() {
        let workspace = crate::Workspace {
            version: 1,
            active_project: Some("p".into()),
            windows: serde_json::json!({}),
            settings: serde_json::json!({
                "note": "review plan build",
                "historyDays": 7,
            }),
            projects: vec![patchbay_core::workspace::WorkspaceProject {
                id: "p".into(),
                root: "/tmp/p".into(),
                name: "p".into(),
                saved_fingerprint: String::new(),
                draft: None,
                layout: serde_json::json!({
                    "auto": {
                        "scanRound": "scan-123",
                        "implementationRun": "impl-456",
                        "implementationLaunch": "launch-789",
                        "goal": "review plan",
                    },
                    "simple": {
                        "log": [{ "kind": "prompt", "text": "review and plan" }],
                    },
                    "taskWorkspaces": {
                        "task-1": {
                            "auto": {
                                "scanRound": "task-scan-1",
                            }
                        }
                    }
                }),
            }],
        };
        let refs = history_references(&workspace);
        assert!(refs.contains("scan-123"));
        assert!(refs.contains("impl-456"));
        assert!(refs.contains("launch-789"));
        assert!(refs.contains("task-scan-1"));
        assert!(!refs.contains("review"));
        assert!(!refs.contains("plan"));
        assert!(!refs.contains("scan-12"));
        assert!(!refs.contains("build"));
    }

    #[test]
    fn take_history_cleanup_rechecks_live_retention_and_references() {
        let (repo, _, records) = team_with_failed_job(JobState::Failed);
        let ready = std::sync::atomic::AtomicBool::new(true);
        let workspace = Mutex::new(crate::Workspace {
            version: 1,
            active_project: Some("p".into()),
            windows: serde_json::json!({}),
            settings: serde_json::json!({ orchestration::HISTORY_DAYS_SETTING: 7 }),
            projects: vec![],
        });
        let slot = Mutex::new(crate::orchestration::Restored::default());
        {
            let mut guard = slot.lock().unwrap();
            assert!(
                take_history_cleanup_locked(&ready, &workspace, &mut guard, Instant::now())
                    .is_none()
            );
            guard
                .reconcile_chat(&repo.0, "p", &records, orchestration::now_ms())
                .unwrap();
            let now = Instant::now();
            let (keep, refs) =
                take_history_cleanup_locked(&ready, &workspace, &mut guard, now).unwrap();
            assert_eq!(keep, 7 * 86_400_000);
            assert!(refs.is_empty());
            // Already ran for this retention period.
            assert!(take_history_cleanup_locked(&ready, &workspace, &mut guard, now).is_none());

            // Switching to Keep forever resets the clock and skips cleanup.
            workspace.lock().unwrap().settings[orchestration::HISTORY_DAYS_SETTING] = 0.into();
            assert!(take_history_cleanup_locked(&ready, &workspace, &mut guard, now).is_none());

            // Switching back with a new Auto reference re-reads both retention and references.
            let mut doc = workspace.lock().unwrap();
            doc.settings[orchestration::HISTORY_DAYS_SETTING] = 30.into();
            doc.projects
                .push(patchbay_core::workspace::WorkspaceProject {
                    id: "p".into(),
                    root: "/tmp/p".into(),
                    name: "p".into(),
                    saved_fingerprint: String::new(),
                    draft: None,
                    layout: serde_json::json!({ "auto": { "scanRound": "live-round" } }),
                });
            drop(doc);
            let (keep, refs) =
                take_history_cleanup_locked(&ready, &workspace, &mut guard, now).unwrap();
            assert_eq!(keep, 30 * 86_400_000);
            assert!(refs.contains("live-round"));
        }
    }
}
