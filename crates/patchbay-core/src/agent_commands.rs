//! Headless orchestration for authenticated agent commands and manual graph actions.
use crate::actions::{ActionPlan, ActionReport, ActionRequest};
use crate::agent_bridge::{Action, LaunchContext, Proposes, Role, StoryEdit};
use crate::session::{Record, Request};
use crate::stories::{self, StoryKind, StoryPatch, StoryStatus};
use crate::{Project, access::AccessSnapshot, context, tasks};
use anyhow::{Context as _, Result};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

/// Desktop-owned state supplied at the integration boundary.
pub trait Host {
    /// Snapshot backend-owned permissions and the current configured map.
    ///
    /// # Errors
    /// Fails if the launch project is no longer open.
    fn project(&self, id: &str) -> Result<ProjectScope>;
    /// Send a typed request to the session service.
    ///
    /// # Errors
    /// Fails if the service is unavailable or rejects the request.
    fn request(&self, request: Request) -> Result<Value>;
    fn activities(&self) -> Vec<Activity>;
    fn emit_activity(&self, activity: &Activity);
    fn proposal_submitted(&self, launch: &LaunchContext);
    fn links_proposed(&self, launch: &LaunchContext);
    fn stack_proposed(&self, launch: &LaunchContext);
    /// An agent added a worktree to the launch's project, so windows re-read the list.
    fn worktrees_changed(&self, launch: &LaunchContext);
    /// Whether agents may set up run & test for the project themselves (`auto_setup`).
    fn auto_setup_enabled(&self, _project_id: &str) -> bool {
        false
    }
    /// Ask the desktop to start run & test detection for the launch's project, applied
    /// without review; it reports back through `auto_setup::finish`.
    ///
    /// # Errors
    /// Fails when the desktop can't start one.
    fn request_setup(&self, _launch: &LaunchContext) -> Result<()> {
        anyhow::bail!("Automatic run & test setup is unavailable")
    }
    /// Offer an agent's questions to the user in Chat and wait for answers, one per
    /// question, until `wait` ends. `None` when Chat doesn't take the question, the
    /// user skips it, or no answer arrives in time.
    fn ask_user(
        &self,
        _launch: &LaunchContext,
        _questions: Vec<crate::agent_hooks::UserQuestion>,
        _permission: bool,
        _wait: std::time::Duration,
    ) -> Option<Vec<String>> {
        None
    }
}

pub struct ProjectScope {
    pub access: AccessSnapshot,
    pub project: Option<Project>,
    pub roots: Vec<PathBuf>,
}
impl ProjectScope {
    fn project(&self) -> Result<Project> {
        let mut project = self
            .project
            .clone()
            .ok_or_else(|| anyhow::anyhow!("Open the launch project in Patchbay"))?;
        self.access.trust(&mut project)?;
        Ok(project)
    }
}
fn call<T: DeserializeOwned>(host: &impl Host, request: Request) -> Result<T> {
    Ok(serde_json::from_value(host.request(request)?)?)
}

/// Bounded activity history shared by all windows.
#[derive(Default)]
pub struct ActivityLog(Mutex<Vec<Activity>>);
impl ActivityLog {
    pub fn record(&self, activity: &Activity) {
        let mut activities = self
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(previous) = activities.iter_mut().find(|a| a.id == activity.id) {
            *previous = activity.clone();
        } else {
            activities.push(activity.clone());
        }
        if activities.len() > 200
            && let Some(index) = activities.iter().position(|a| a.state != "running")
        {
            activities.remove(index);
        }
    }
    #[must_use]
    pub fn list(&self) -> Vec<Activity> {
        self.0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
    }
}

/// Move a trusted, restricted project into its stored task worktree.
///
/// # Errors
/// Fails if the task or required components are unavailable.
pub fn for_task(
    project: Project,
    task: Option<&str>,
    required: &[String],
    roots: Vec<PathBuf>,
) -> Result<(Project, Vec<PathBuf>, Option<context::ContextSection>)> {
    let Some(id) = crate::planning::checkout_task(task) else {
        return Ok((project, roots, None));
    };
    let task = tasks::stored(Path::new(&project.root), id)?;
    let (moved, dropped) = tasks::project_in(&project, &task, required)?;
    let section = tasks::context_section(&moved, &task, &dropped);
    let roots = vec![PathBuf::from(&moved.root)];
    Ok((moved, roots, Some(section)))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Activity {
    id: String,
    pub project_id: String,
    task: Option<String>,
    initiator: String,
    action: Action,
    state: String,
    report: Option<ActionReport>,
    error: Option<String>,
    preview_urls: Vec<String>,
}

fn records(state: &impl Host, launch: &LaunchContext) -> Result<Vec<Record>> {
    Ok(call::<Vec<Record>>(state, Request::List)?
        .into_iter()
        .filter(|record| {
            record.metadata.project_id == launch.project_id && record.metadata.task == launch.task
        })
        .collect())
}

fn previews(state: &impl Host, ids: impl IntoIterator<Item = String>) -> Result<Vec<String>> {
    call(
        state,
        Request::PreviewUrlsBatch {
            ids: ids.into_iter().collect(),
        },
    )
}

fn emit(host: &impl Host, activity: &Activity) {
    host.emit_activity(activity);
}

/// Run a graph action, recorded as task activity. Returns the report and the preview URLs
/// its sessions printed.
///
/// # Errors
/// Fails for inaccessible components, unavailable tasks or service errors.
pub fn run_action(
    app: &impl Host,
    project_id: &str,
    mut project: Project,
    request: ActionRequest,
    task: Option<&str>,
    initiator: &str,
) -> Result<(ActionReport, Vec<String>)> {
    let action = Action::from(request.clone());
    let mut activity = Activity {
        id: crate::agent_bridge::new_id(),
        project_id: project_id.into(),
        task: task.map(Into::into),
        initiator: initiator.into(),
        action,
        state: "running".into(),
        report: None,
        error: None,
        preview_urls: vec![],
    };
    emit(app, &activity);
    let state = app;
    let result = (|| {
        let scoped = state.project(project_id)?;
        let access = scoped.access;
        access.trust(&mut project)?;
        // Affected traversal precedes restriction, preserving missing/locked component errors.
        let plan = ActionPlan::build(&project, project_id, request, task)?;
        let ids = plan.component_ids();
        let project = access.restrict(project, &ids)?;
        let store_root = PathBuf::from(&project.root);
        let (project, _, _) = for_task(project, task, &ids, scoped.roots)?;
        if initiator == "User" && !matches!(plan.request, ActionRequest::StartGroup { .. }) {
            crate::orchestration::ensure_integrated(
                &store_root,
                project_id,
                Path::new(&project.root),
            )?;
        }
        let user = initiator == "User";
        let starter = crate::actions::Starter {
            by: if user {
                crate::actions::StartedBy::User
            } else {
                crate::actions::StartedBy::Agent
            },
            checkout: match task {
                Some(task) => crate::tasks::stored(&store_root, task)?.title,
                None => "main".into(),
            },
            agent: if user {
                String::new()
            } else {
                initiator.into()
            },
            folder: checkout_folder(Path::new(&project.root)),
        };
        call::<ActionReport>(
            state,
            Request::ActionRun {
                project: Box::new(project),
                plan: Box::new(plan),
                starter,
            },
        )
    })();
    let result = result.map(|report| {
        let urls = previews(state, report.session_ids()).unwrap_or_default();
        (report, urls)
    });
    match &result {
        Ok((report, urls)) => {
            // The report still lists components without a validator.
            activity.state = if report.failed() {
                "failed"
            } else {
                "finished"
            }
            .into();
            activity.report = Some(report.clone());
            activity.preview_urls.clone_from(urls);
        }
        Err(error) => {
            activity.state = "failed".into();
            activity.error = Some(error.to_string());
        }
    }
    emit(app, &activity);
    result
}

/// A checkout's folder as environments record it ([`crate::actions::Starter::folder`]).
fn checkout_folder(folder: &Path) -> String {
    folder
        .canonicalize()
        .unwrap_or_else(|_| folder.to_path_buf())
        .to_string_lossy()
        .into_owned()
}

/// Stops by id rather than by the map, so an environment whose group was renamed or
/// deleted can still be stopped. A task that no longer exists has nothing left running
/// (removing it stopped its environments), so stopping there only reports that.
///
/// # Errors
/// Fails if the project or session service is unavailable, or the stack doesn't finish
/// stopping.
pub fn stop_group(
    app: &impl Host,
    project_id: &str,
    root: &std::path::Path,
    group_id: &str,
    task: Option<&str>,
    initiator: &str,
) -> Result<crate::actions::GroupStop> {
    let mut activity = Activity {
        id: crate::agent_bridge::new_id(),
        project_id: project_id.into(),
        task: task.map(Into::into),
        initiator: initiator.into(),
        action: Action::EnvironmentStop {
            group_id: group_id.into(),
        },
        state: "running".into(),
        report: None,
        error: None,
        preview_urls: vec![],
    };
    emit(app, &activity);
    let state = app;
    let result = (|| {
        state.project(project_id)?;
        let folder = match task {
            Some(task) => crate::tasks::stored(root, task)
                .ok()
                .map(|t| checkout_folder(Path::new(&t.worktree))),
            None => Some(checkout_folder(root)),
        };
        call::<Option<crate::actions::GroupStop>>(
            state,
            Request::ActionStopGroup {
                project_id: project_id.into(),
                group_id: group_id.into(),
                task: task.map(Into::into),
                folder: folder.unwrap_or_default(),
            },
        )
        .map(Option::unwrap_or_default)
    })();
    activity.state = if result.is_ok() { "finished" } else { "failed" }.into();
    activity.error = result.as_ref().err().map(ToString::to_string);
    emit(app, &activity);
    result
}

/// `agent environment stop`'s answer: whether anything stopped in the agent's checkout, and
/// where else the stack runs, which the agent can't stop from here.
fn stop_result(group_id: &str, stop: &crate::actions::GroupStop) -> serde_json::Value {
    let mut result = json!({"stopped":stop.stopped,"groupId":group_id});
    if !stop.running_in.is_empty() {
        result["runningIn"] = json!(stop.running_in);
    }
    if !stop.stopped {
        result["note"] = json!(match stop.running_in.as_slice() {
            [] => "Nothing from this stack was running in your checkout.".to_string(),
            elsewhere => format!(
                "Nothing from this stack was running in your checkout. It runs in {}; ask the user \
                 before stopping it there.",
                elsewhere.join(", ")
            ),
        });
    }
    result
}

/// Whether a provider `conversation` is the one the session's native status follows;
/// any is accepted until the session has reported one.
fn current_conversation(current: Option<&str>, conversation: Option<&str>) -> bool {
    match (current, conversation) {
        (Some(current), Some(conversation)) => current == conversation,
        _ => true,
    }
}

/// The checkout holding a planner's plan, for its own provider conversation only: a
/// nested run (`claude -p`) inherits the planner's capability but not its conversation.
fn planner_root(
    state: &impl Host,
    scoped: ProjectScope,
    launch: &LaunchContext,
    conversation: Option<&str>,
) -> Result<PathBuf> {
    anyhow::ensure!(
        launch.role == Role::Planner,
        "Only planner sessions can save plans"
    );
    let snapshot: Option<crate::pty::Snapshot> = call(
        state,
        Request::Snapshot {
            id: launch.agent_session.clone(),
            output_limit: Some(0),
        },
    )?;
    anyhow::ensure!(
        current_conversation(
            snapshot
                .as_ref()
                .and_then(|s| s.status.agent.as_ref()?.conversation_id.as_deref()),
            conversation
        ),
        "Only the planner's own conversation can save its plan"
    );
    let project = scoped.project()?;
    let readable = scoped.access.restrict(project, &[])?;
    let (mapped, _, _) = for_task(readable, launch.task.as_deref(), &[], scoped.roots)?;
    Ok(PathBuf::from(mapped.root))
}

/// The board in priority order for an agent: compact items, the next unstarted
/// story, and with `id` the same briefing a story planner receives.
fn stories_view(root: &Path, id: Option<&str>) -> Result<Value> {
    let stories = stories::load(root)?;
    let item = |s: &stories::Story| {
        let status = stories::parent_status(s, &stories)
            .map_or_else(|| json!(s.status), |status| json!(status));
        json!({
            "id": s.id,
            "kind": s.kind,
            "title": s.title,
            "parent": s.parent,
            "status": status,
            "order": s.order,
            "components": s.components,
            "task": s.task,
            "autoRunId": s.auto_run_id,
            "acceptance": s.acceptance,
            // Imported text is the tracker's, not the person's: see the briefing's note.
            "importedFrom": s.source.as_ref().map(|source| json!({
                "extension": source.extension,
                "url": source.url,
            })),
        })
    };
    let section = id
        .map(|id| stories::section(&stories, id))
        .transpose()?
        .map(|s| s.body);
    Ok(json!({
        "items": stories::board_order(&stories).into_iter().map(item).collect::<Vec<_>>(),
        "next": stories::next(&stories).map(item),
        "section": section,
    }))
}

fn edit_story_board(
    app: &impl Host,
    root: &Path,
    launch: &LaunchContext,
    edit: impl FnOnce() -> Result<stories::Story>,
) -> Result<Value> {
    let saved = if launch.role == Role::Planner {
        edit()?
    } else {
        let records: Vec<Record> = call(app, Request::List)?;
        crate::orchestration::chat::with_lead(
            root,
            launch,
            &records,
            "Only the lead or a planner can edit the story board",
            edit,
        )?
    };
    Ok(serde_json::to_value(saved)?)
}

fn edit_story(project: &Project, id: &str, edit: StoryEdit) -> Result<stories::Story> {
    let root = Path::new(&project.root);
    anyhow::ensure!(
        edit.components.is_none()
            || (edit.add_components.is_empty() && edit.remove_components.is_empty()),
        "Replace components or edit individual components, not both"
    );
    anyhow::ensure!(
        !edit
            .add_components
            .iter()
            .any(|id| edit.remove_components.contains(id)),
        "Cannot add and remove the same component"
    );
    for component in edit.components.iter().flatten().chain(&edit.add_components) {
        anyhow::ensure!(
            project.components.iter().any(|c| c.id == *component),
            "Unknown component {component}"
        );
    }
    anyhow::ensure!(
        !(edit.close && edit.reopen || edit.status.is_some() && (edit.close || edit.reopen)),
        "Choose one of --status, --close or --reopen"
    );
    let unknown_removal = edit
        .remove_components
        .iter()
        .find(|component| !project.components.iter().any(|c| c.id == **component));
    if edit.status.is_some() || unknown_removal.is_some() {
        let item = stories::load(root)?
            .into_iter()
            .find(|story| story.id == id)
            .ok_or_else(|| anyhow::anyhow!("Unknown story {id}"))?;
        if edit.status.is_some() {
            anyhow::ensure!(
                item.kind == StoryKind::Story,
                "Use --close or --reopen for epics and features"
            );
        }
        // Allow removing a stale component id that was deleted from the map while still rejecting typos.
        for component in &edit.remove_components {
            anyhow::ensure!(
                project.components.iter().any(|c| c.id == *component)
                    || item.components.contains(component),
                "Unknown component {component}"
            );
        }
    }
    stories::update_with_components(
        root,
        id,
        StoryPatch {
            components: edit.components,
            title: edit.title,
            parent: edit.parent,
            description: edit.description,
            acceptance: edit.acceptance,
            status: if edit.close {
                Some(StoryStatus::Done)
            } else {
                edit.status
            },
            reopen: edit.reopen,
            order: edit.order,
            ..Default::default()
        },
        &edit.add_components,
        &edit.remove_components,
    )
}

/// Execute an authenticated command in its fixed launch context.
///
/// # Errors
/// Fails for unavailable projects, invalid actions or service errors.
pub fn dispatch(app: &impl Host, launch: &LaunchContext, action: Action) -> Result<Value> {
    let state = app;
    let scoped = state.project(&launch.project_id)?;
    anyhow::ensure!(
        !matches!(launch.role, Role::Mapper(_))
            || matches!(
                action,
                Action::Context {}
                    | Action::Status {}
                    | Action::ProposeLinks { .. }
                    | Action::ProposeValidation { .. }
                    | Action::ProposeStack { .. }
            ),
        "Map detection can only read context and propose links or a stack"
    );
    anyhow::ensure!(
        launch.role != Role::Scanner
            || matches!(
                action,
                Action::Context {}
                    | Action::Status {}
                    | Action::ProviderRun { .. }
                    | Action::ChatTeam { .. }
            ),
        "Scanners may only investigate and submit reports"
    );
    match action {
        Action::ChatTeam { command } => {
            let project = scoped.project()?;
            let records: Vec<Record> = call(app, Request::List)?;
            let team = crate::orchestration::chat::command(
                Path::new(&project.root),
                &project,
                launch,
                &records,
                command,
            )?;
            let rounds: Vec<_> =
                crate::orchestration::list(Path::new(&project.root), &launch.project_id)?
                    .into_iter()
                    .filter(|r| r.chat_team.as_deref() == Some(&team.id))
                    .collect();
            let root = Path::new(&project.root);
            // The project's lead works in every worktree; a legacy worktree team sees its own.
            let sessions: Vec<_> = records
                .iter()
                .filter(|r| {
                    r.metadata.project_id == launch.project_id
                        && (team.task.is_none() || r.metadata.task == team.task)
                })
                .collect();
            let worktrees = if team.task.is_none() {
                crate::orchestration::chat::lead_worktrees(root)
            } else {
                crate::orchestration::chat::LeadWorktrees::default()
            };
            let mut view = json!({
                "team": team,
                "rounds": rounds,
                "worktrees": worktrees.open,
                "worktreesNotAdded": worktrees.not_added,
                "sessions": sessions,
            });
            if let Some(error) = worktrees.error {
                view["worktreesError"] = json!(error);
            }
            Ok(view)
        }
        Action::ProviderRun { command } => {
            let project = scoped.project()?;
            Ok(serde_json::to_value(crate::orchestration::command(
                Path::new(&project.root),
                launch,
                command,
            )?)?)
        }
        Action::Context {} => {
            let project = scoped.project()?;
            let readable = scoped.access.restrict(project, &[])?;
            let (mapped, _, _) = for_task(readable, launch.task.as_deref(), &[], scoped.roots)?;
            let root = std::path::Path::new(&mapped.root);
            let task = launch
                .task
                .as_deref()
                .map(|id| crate::tasks::find(root, id))
                .transpose()?;
            // A task without components hasn't been scoped yet, so the whole map is in scope.
            let scope = match &task {
                Some(t) if !t.components.is_empty() => t.components.clone(),
                _ => mapped.components.iter().map(|c| c.id.clone()).collect(),
            };
            let plan = crate::plans::read(root, launch.task.as_deref()).ok();
            let assignments = crate::proposals::read(root, launch.task.as_deref(), true)
                .ok()
                .flatten()
                .map(|p| p.assignments);
            Ok(
                json!({"projectId":launch.project_id,"taskId":launch.task,"task":task,"scope":scope,"plan":plan,"assignments":assignments,"agentSessionId":launch.agent_session,"project":mapped}),
            )
        }
        Action::Stories { id } => {
            let project = scoped.project()?;
            stories_view(Path::new(&project.root), id.as_deref())
        }
        Action::StoryCreate { draft } => {
            let project = scoped.project()?;
            let root = Path::new(&project.root);
            edit_story_board(app, root, launch, || stories::create(root, draft))
        }
        Action::StoryUpdate { id, edit } => {
            let project = scoped.project()?;
            let root = Path::new(&project.root);
            edit_story_board(app, root, launch, || edit_story(&project, &id, edit))
        }
        Action::ReviewFindings { worktree } => {
            let project = scoped.project()?;
            let readable = scoped.access.restrict(project, &[])?;
            let (mapped, _, _) = for_task(
                readable,
                worktree.as_deref().or(launch.task.as_deref()),
                &[],
                scoped.roots,
            )?;
            let root = Path::new(&mapped.root);
            let branch = crate::reviews::current_branch(root)
                .ok_or_else(|| anyhow::anyhow!("No branch is checked out in this worktree"))?;
            let Some(findings) = crate::reviews::read(root, &branch) else {
                return Ok(json!({
                    "branch": branch,
                    "reviewedHead": null,
                    "round": "",
                    "verdict": null,
                    "items": [],
                    "comments": [],
                    "selection": null,
                }));
            };
            let selection = findings.reviewed_head.as_deref().and_then(|commit| {
                crate::reviews::read_fix_selection(
                    root,
                    &branch,
                    Some(commit),
                    Some(&findings.round),
                )
            });
            let choices: std::collections::BTreeMap<u32, &crate::reviews::FindingChoice> =
                selection
                    .as_ref()
                    .map(|s| s.findings.iter().map(|c| (c.index, c)).collect())
                    .unwrap_or_default();
            let items: Vec<Value> = findings
                .items
                .iter()
                .map(|item| {
                    let choice = choices.get(&item.index).copied();
                    json!({
                        "index": item.index,
                        "reviewer": item.reviewer,
                        "severity": item.severity,
                        "title": item.title,
                        "body": item.body,
                        "included": !choice.is_some_and(|c| c.skip),
                        "note": choice.map_or("", |c| c.note.as_str()),
                    })
                })
                .collect();
            let comments = selection
                .as_ref()
                .map(|s| s.comments.clone())
                .unwrap_or_default();
            Ok(json!({
                "branch": branch,
                "reviewedHead": findings.reviewed_head,
                "round": findings.round,
                "verdict": findings.verdict,
                "items": items,
                "comments": comments,
                "selection": selection,
            }))
        }
        Action::WorktreeAdd { path, title } => {
            let project = scoped.project()?;
            let records: Vec<Record> = call(app, Request::List)?;
            let added = crate::orchestration::chat::add_lead_worktree(
                Path::new(&project.root),
                launch,
                &records,
                &path,
                title,
            )?;
            app.worktrees_changed(launch);
            Ok(serde_json::to_value(added)?)
        }
        Action::Status {} => {
            let sessions = records(state, launch)?;
            let urls = previews(state, sessions.iter().map(|s| s.id.clone()))?;
            let activities: Vec<_> = state
                .activities()
                .into_iter()
                .filter(|a| a.project_id == launch.project_id && a.task == launch.task)
                .collect();
            Ok(json!({"sessions":sessions.iter().map(|s| json!({
                    "sessionId":s.id,"componentId":s.metadata.component_id,"name":s.metadata.name,
                    "kind":s.metadata.kind,"taskId":s.metadata.task,
                    "running":s.snapshot.as_ref().is_some_and(|snapshot| snapshot.running),
                    "exitCode":s.snapshot.as_ref().and_then(|snapshot| snapshot.exit_code),
                    "status":s.snapshot.as_ref().map(|snapshot| &snapshot.status),
                    "interrupted":s.interrupted,
                })).collect::<Vec<_>>(),"activities":activities,"previewUrls":urls}))
        }
        Action::Logs { session_id } => {
            let record = records(state, launch)?
                .into_iter()
                .find(|r| r.id == session_id)
                .ok_or_else(|| anyhow::anyhow!("Session is outside the launch task"))?;
            let snapshot: Option<crate::pty::Snapshot> = call(
                state,
                Request::Snapshot {
                    id: session_id.clone(),
                    output_limit: None,
                },
            )?;
            let output = snapshot
                .as_ref()
                .map(|s| String::from_utf8_lossy(&s.data).into_owned())
                .unwrap_or_default();
            Ok(
                json!({"sessionId":record.id,"output":output,"running":snapshot.as_ref().is_some_and(|s| s.running),"truncated":snapshot.as_ref().is_some_and(|s| s.truncated),"previewUrls":previews(state, [session_id])?}),
            )
        }
        Action::SavePlan {
            plan,
            conversation,
            presented,
        } => {
            anyhow::ensure!(!plan.trim().is_empty(), "The plan is empty");
            let root = planner_root(state, scoped, launch, conversation.as_deref())?;
            // PreToolUse, PermissionRequest and PostToolUse can carry the same plan.
            // Leave applied assignments intact when its contents haven't changed.
            if crate::plans::capture(&root, launch.task.as_deref(), &plan, presented)? {
                app.proposal_submitted(launch);
            }
            Ok(json!({"saved":true}))
        }
        Action::WithdrawPlan { conversation } => {
            let root = planner_root(state, scoped, launch, conversation.as_deref())?;
            let withdrawn = crate::plans::withdraw(&root, launch.task.as_deref())?;
            if withdrawn {
                app.proposal_submitted(launch);
            }
            Ok(json!({"withdrawn":withdrawn}))
        }
        Action::AskUser {
            conversation,
            questions,
            permission,
        } => {
            let questions = crate::agent_hooks::UserQuestion::bounded(questions);
            anyhow::ensure!(!questions.is_empty(), "The question is empty");
            // A nested run (`claude -p`) inherits the capability but not the conversation.
            let snapshot: Option<crate::pty::Snapshot> = call(
                state,
                Request::Snapshot {
                    id: launch.agent_session.clone(),
                    output_limit: Some(0),
                },
            )?;
            let snapshot = snapshot.context("The agent's session has ended")?;
            // Unlike plans, both must be known: an agent whose conversation isn't reported
            // yet asks in its terminal rather than risk showing a nested run's question.
            let current = snapshot
                .status
                .agent
                .as_ref()
                .and_then(|a| a.conversation_id.as_deref());
            anyhow::ensure!(
                snapshot.running && current.is_some() && current == conversation.as_deref(),
                "Only the agent's own conversation can ask in Chat"
            );
            // Leave the provider time to show its own menu once the hook stops waiting.
            let wait = crate::agent_hooks::ANSWER_WAIT.saturating_sub(Duration::from_secs(10));
            Ok(json!({"answers": app.ask_user(launch, questions, permission, wait)}))
        }
        Action::ProposeLinks { proposal } => {
            anyhow::ensure!(
                launch.role == Role::Mapper(Proposes::Links),
                "Only dependency detection sessions can propose links"
            );
            // Locked components are unknown ids to the agent.
            let readable = scoped.access.restrict(scoped.project()?, &[])?;
            let pending =
                crate::link_proposals::submit(&readable, &launch.agent_session, &proposal)?;
            if pending.links.is_empty() {
                return Ok(json!({
                    "submitted":0,
                    "alreadyOnMap":pending.skipped.len(),
                    "applied":false,
                    "note":"Every proposed link is already on the map, so there is nothing to review",
                }));
            }
            app.links_proposed(launch);
            Ok(
                json!({"submitted":pending.links.len(),"alreadyOnMap":pending.skipped.len(),"applied":false}),
            )
        }
        Action::ProposeValidation { .. } => {
            anyhow::bail!(crate::validation_proposals::RETIRED)
        }
        Action::ProposeStack { proposal } => {
            anyhow::ensure!(
                launch.role == Role::Mapper(Proposes::Stack),
                "Only stack detection sessions can propose a stack"
            );
            let options: crate::stack_proposals::Launch = call(
                state,
                Request::DetectionLaunch {
                    id: launch.agent_session.clone(),
                },
            )?;
            // Locked components are unknown ids to the agent.
            let readable = scoped.access.restrict(scoped.project()?, &[])?;
            let pending = crate::stack_proposals::submit(
                &readable,
                &launch.agent_session,
                &proposal,
                &options,
            )?;
            app.stack_proposed(launch);
            Ok(json!({
                "submitted":pending.terminals.len(),
                "checks":pending.checks.len(),
                "applied":false,
                "autoApply":pending.auto,
            }))
        }
        Action::Propose { proposal } => {
            let project = scoped.project()?;
            let readable = scoped.access.restrict(project, &[])?;
            let (mapped, _, _) = for_task(readable, launch.task.as_deref(), &[], scoped.roots)?;
            if launch.role != Role::Planner {
                anyhow::bail!("Only planner sessions can submit proposals");
            }
            crate::proposals::submit(&mapped, launch.task.as_deref(), &proposal)?;
            app.proposal_submitted(launch);
            Ok(json!({"submitted":true,"applied":false}))
        }
        Action::EnvironmentStop { group_id } => {
            let stop = stop_group(
                app,
                &launch.project_id,
                &scoped
                    .access
                    .root()
                    .ok_or_else(|| anyhow::anyhow!("Project unavailable"))?,
                &group_id,
                launch.task.as_deref(),
                &launch.agent_session,
            )?;
            Ok(stop_result(&group_id, &stop))
        }
        action @ (Action::EnvironmentStart { .. }
        | Action::Validate { .. }
        | Action::ValidateSelected { .. }
        | Action::ValidateChanged { .. }) => {
            let request = ActionRequest::try_from(action)?;
            let validation = !matches!(request, ActionRequest::StartGroup { .. });
            if launch.role == Role::Planner {
                anyhow::bail!(
                    "Switch to implementation before {}",
                    if validation {
                        "running checks"
                    } else {
                        "starting environments"
                    }
                );
            }
            let mut project = scoped.project()?;
            let mut setup = Vec::new();
            let mut hint = None;
            if crate::auto_setup::needed(
                &project,
                &launch.project_id,
                &request,
                launch.task.as_deref(),
            ) {
                if app.auto_setup_enabled(&launch.project_id) {
                    match crate::auto_setup::run(app, launch, &project) {
                        Ok(lines) => {
                            setup = lines;
                            project = crate::auto_setup::reload(app, &launch.project_id)?;
                        }
                        Err(e) => {
                            setup.push(format!("{e:#}. Continuing with the current configuration."))
                        }
                    }
                } else {
                    hint = Some(crate::auto_setup::DISABLED_HINT);
                }
            }
            let (report, urls) = run_action(
                app,
                &launch.project_id,
                project,
                request,
                launch.task.as_deref(),
                &launch.agent_session,
            )
            .map_err(|e| match hint {
                Some(hint) => e.context(hint),
                None => e,
            })?;
            let mut result = if validation {
                json!({"passed":report.succeeded(),"missingValidators":report.plan.skipped,"sessionIds":report.session_ids(),"report":report,"previewUrls":urls})
            } else {
                json!({"report":report,"sessionIds":report.session_ids(),"previewUrls":urls})
            };
            if !setup.is_empty() {
                result["setup"] = json!(setup);
            }
            if let Some(hint) = hint {
                result["hint"] = json!(hint);
            }
            Ok(result)
        }
    }
}

impl From<ActionRequest> for Action {
    fn from(request: ActionRequest) -> Self {
        match request {
            ActionRequest::StartGroup { group_id } => Self::EnvironmentStart { group_id },
            ActionRequest::ValidateAffected { component_id } => Self::Validate { component_id },
            ActionRequest::ValidateSelected { component_ids } => {
                Self::ValidateSelected { component_ids }
            }
            ActionRequest::ValidateChanged { component_ids } => {
                Self::ValidateChanged { component_ids }
            }
        }
    }
}

impl TryFrom<Action> for ActionRequest {
    type Error = anyhow::Error;

    fn try_from(action: Action) -> Result<Self> {
        match action {
            Action::EnvironmentStart { group_id } => Ok(Self::StartGroup { group_id }),
            Action::Validate { component_id } => Ok(Self::ValidateAffected { component_id }),
            Action::ValidateSelected { component_ids } => {
                Ok(Self::ValidateSelected { component_ids })
            }
            Action::ValidateChanged { component_ids } => {
                Ok(Self::ValidateChanged { component_ids })
            }
            Action::ChatTeam { .. }
            | Action::ProviderRun { .. }
            | Action::Context {}
            | Action::Stories { .. }
            | Action::StoryCreate { .. }
            | Action::StoryUpdate { .. }
            | Action::ReviewFindings { .. }
            | Action::WorktreeAdd { .. }
            | Action::Status {}
            | Action::Logs { .. }
            | Action::EnvironmentStop { .. }
            | Action::Propose { .. }
            | Action::ProposeLinks { .. }
            | Action::ProposeValidation { .. }
            | Action::ProposeStack { .. }
            | Action::SavePlan { .. }
            | Action::WithdrawPlan { .. }
            | Action::AskUser { .. } => anyhow::bail!("Unsupported graph command"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn environment_stop_says_when_nothing_ran_in_the_agents_checkout() {
        let stopped = crate::actions::GroupStop {
            stopped: true,
            running_in: vec![],
        };
        assert_eq!(
            stop_result("dev", &stopped),
            json!({"stopped":true,"groupId":"dev"})
        );
        let elsewhere = crate::actions::GroupStop {
            stopped: false,
            running_in: vec!["Checkout".into()],
        };
        assert_eq!(
            stop_result("dev", &elsewhere),
            json!({
                "stopped":false,
                "groupId":"dev",
                "runningIn":["Checkout"],
                "note":"Nothing from this stack was running in your checkout. It runs in \
                        Checkout; ask the user before stopping it there.",
            })
        );
    }

    #[test]
    fn graph_commands_round_trip_with_their_payloads() {
        for request in [
            ActionRequest::StartGroup {
                group_id: "env".into(),
            },
            ActionRequest::ValidateAffected {
                component_id: "web".into(),
            },
            ActionRequest::ValidateChanged {
                component_ids: vec!["web".into(), "api".into()],
            },
        ] {
            let expected = serde_json::to_value(&request).unwrap();
            let action = Action::from(request);
            let actual = ActionRequest::try_from(action).unwrap();
            assert_eq!(serde_json::to_value(actual).unwrap(), expected);
        }
        assert!(ActionRequest::try_from(Action::Context {}).is_err());
        assert!(
            ActionRequest::try_from(Action::EnvironmentStop {
                group_id: "env".into()
            })
            .is_err()
        );
    }

    struct Fixture {
        calls: Mutex<Vec<Request>>,
        project: Option<Project>,
        sessions: Option<Vec<Record>>,
        saves: Mutex<usize>,
    }
    impl Host for Fixture {
        fn project(&self, _: &str) -> Result<ProjectScope> {
            if let Some(project) = &self.project {
                let access = crate::access::Access::default();
                access.open(project)?;
                return Ok(ProjectScope {
                    access: access.snapshot(),
                    project: Some(project.clone()),
                    roots: vec![PathBuf::from(&project.root)],
                });
            }
            // No map or checkout: status and logs must use session records only.
            Ok(ProjectScope {
                access: AccessSnapshot::default(),
                project: None,
                roots: vec![],
            })
        }
        fn request(&self, request: Request) -> Result<Value> {
            let response = match &request {
                Request::List if self.sessions.is_some() => json!(self.sessions),
                Request::List => json!([
                    record("one", "task"),
                    record("two", "task"),
                    record("other", "elsewhere")
                ]),
                Request::PreviewUrlsBatch { ids } => {
                    assert!(!ids.contains(&"other".to_string()));
                    json!(["http://localhost:3000"])
                }
                Request::Snapshot { id, .. } => {
                    assert_eq!(id, "one");
                    Value::Null
                }
                Request::DetectionLaunch { .. } => json!({}),
                _ => panic!("unexpected service request"),
            };
            self.calls.lock().unwrap().push(request);
            Ok(response)
        }
        fn activities(&self) -> Vec<Activity> {
            vec![]
        }
        fn emit_activity(&self, _: &Activity) {}
        fn proposal_submitted(&self, _: &LaunchContext) {
            *self.saves.lock().unwrap() += 1;
        }
        fn stack_proposed(&self, _: &LaunchContext) {}
        fn worktrees_changed(&self, _: &LaunchContext) {
            *self.saves.lock().unwrap() += 1;
        }
        fn links_proposed(&self, _: &LaunchContext) {
            *self.saves.lock().unwrap() += 1;
        }
    }
    fn record(id: &str, task: &str) -> Value {
        json!({"id":id,"metadata":{"projectId":"p","projectName":"P","projectRoot":"/missing",
            "componentId":"web","terminalId":"agent","task":task,"name":"Agent","kind":"agent"},
            "spec":{"id":id,"command":"cat","cwd":"/missing","env":{},"ready_when":"","service":false,"notice":null,"dirs":[]},
            "snapshot":null,"history":[],"interrupted":false,"requestIds":[]})
    }
    /// A host whose session `one` runs conversation `mine` and whose Chat answers "Blue".
    struct Asking {
        running: bool,
        asked: Mutex<Vec<(String, usize)>>,
    }
    impl Host for Asking {
        fn project(&self, _: &str) -> Result<ProjectScope> {
            Ok(ProjectScope {
                access: AccessSnapshot::default(),
                project: None,
                roots: vec![],
            })
        }
        fn request(&self, request: Request) -> Result<Value> {
            let Request::Snapshot { id, .. } = request else {
                panic!("unexpected service request")
            };
            assert_eq!(id, "one");
            let agent = crate::status::AgentReport {
                state: crate::status::AgentState::NeedsInput,
                since_ms: 0,
                message: None,
                prompt: None,
                provider: None,
                conversation_id: Some("mine".into()),
                turn_id: None,
                authoritative: true,
                approval_pending: false,
                questions: None,
                limit_stopped_ms: None,
                background_work: false,
            };
            Ok(json!(crate::pty::Snapshot {
                chat_startup: None,
                launch_directory: None,
                truncated: false,
                data: vec![],
                end: 0,
                generation: 1,
                running: self.running,
                exit_code: None,
                started_ms: 0,
                exited_ms: None,
                status: crate::status::SessionStatus {
                    agent: Some(agent),
                    ..Default::default()
                },
                activity: vec![],
                progress: vec![],
                replies: vec![],
                last_reply: None,
                notice: None,
            }))
        }
        fn activities(&self) -> Vec<Activity> {
            vec![]
        }
        fn emit_activity(&self, _: &Activity) {}
        fn proposal_submitted(&self, _: &LaunchContext) {}
        fn stack_proposed(&self, _: &LaunchContext) {}
        fn links_proposed(&self, _: &LaunchContext) {}
        fn worktrees_changed(&self, _: &LaunchContext) {}
        fn ask_user(
            &self,
            launch: &LaunchContext,
            questions: Vec<crate::agent_hooks::UserQuestion>,
            _: bool,
            _: Duration,
        ) -> Option<Vec<String>> {
            self.asked
                .lock()
                .unwrap()
                .push((launch.agent_session.clone(), questions.len()));
            Some(vec!["Blue".into()])
        }
    }
    #[test]
    fn only_the_agents_own_running_conversation_asks_in_chat() {
        let ask = |conversation: &str, questions: usize| Action::AskUser {
            conversation: Some(conversation.into()),
            questions: (0..questions)
                .map(|i| crate::agent_hooks::UserQuestion {
                    question: format!("Question {i}"),
                    header: String::new(),
                    multi_select: false,
                    options: vec![],
                })
                .collect(),
            permission: false,
        };
        let host = Asking {
            running: true,
            asked: Mutex::default(),
        };
        assert_eq!(
            dispatch(&host, &launch(), ask("mine", 1)).unwrap(),
            json!({"answers":["Blue"]})
        );
        // A nested run inherits the capability but not the conversation.
        assert!(dispatch(&host, &launch(), ask("nested", 1)).is_err());
        let mut unknown = ask("mine", 1);
        if let Action::AskUser { conversation, .. } = &mut unknown {
            *conversation = None;
        }
        assert!(dispatch(&host, &launch(), unknown).is_err());
        assert!(dispatch(&host, &launch(), ask("mine", 0)).is_err());
        dispatch(&host, &launch(), ask("mine", 9)).unwrap();
        assert_eq!(
            *host.asked.lock().unwrap(),
            vec![
                ("one".into(), 1),
                ("one".into(), crate::agent_hooks::QUESTION_LIMIT)
            ]
        );
        let mut mapper = launch();
        mapper.role = Role::Mapper(Proposes::Links);
        assert!(dispatch(&host, &mapper, ask("mine", 1)).is_err());
        let ended = Asking {
            running: false,
            asked: Mutex::default(),
        };
        assert!(dispatch(&ended, &launch(), ask("mine", 1)).is_err());
        assert!(ended.asked.lock().unwrap().is_empty());
    }
    fn launch() -> LaunchContext {
        LaunchContext {
            generation: None,
            project_id: "p".into(),
            task: Some("task".into()),
            agent_session: "one".into(),
            role: Role::Component,
        }
    }
    #[test]
    fn status_uses_one_preview_scan_without_resolving_the_map_or_task() {
        let host = Fixture {
            calls: Mutex::default(),
            project: None,
            sessions: None,
            saves: Mutex::default(),
        };
        let result = dispatch(&host, &launch(), Action::Status {}).unwrap();
        assert_eq!(result["sessions"].as_array().unwrap().len(), 2);
        assert_eq!(result["previewUrls"][0], "http://localhost:3000");
        let calls = host.calls.lock().unwrap();
        assert_eq!(calls.len(), 2);
        assert!(matches!(&calls[1], Request::PreviewUrlsBatch { ids } if ids == &["one", "two"]));
    }
    #[test]
    fn logs_remain_task_bound_without_resolving_a_checkout() {
        let host = Fixture {
            calls: Mutex::default(),
            project: None,
            sessions: None,
            saves: Mutex::default(),
        };
        let result = dispatch(
            &host,
            &launch(),
            Action::Logs {
                session_id: "one".into(),
            },
        )
        .unwrap();
        assert_eq!(result["sessionId"], "one");
        assert!(
            dispatch(
                &host,
                &launch(),
                Action::Logs {
                    session_id: "other".into()
                }
            )
            .is_err()
        );
    }

    #[test]
    fn the_project_lead_sees_its_projects_sessions_in_every_worktree() {
        use crate::orchestration::chat::{self, Checkpoint, Command, Initialize};

        // One lead per project, in the project folder.
        let task: Option<&str> = None;
        {
            let root = std::env::temp_dir()
                .join(format!("patchbay-team-sessions-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&root).unwrap();
            assert!(
                std::process::Command::new("git")
                    .arg("-C")
                    .arg(&root)
                    .args(["init", "-q"])
                    .status()
                    .unwrap()
                    .success()
            );
            let root = root.canonicalize().unwrap();
            let mut own = record("one", "task");
            own["metadata"]["task"] = json!(task);
            own["snapshot"] = json!({
                "data":"", "end":0, "generation":1, "running":true,
                "startedMs":1, "status":crate::status::SessionStatus::default()
            });
            let mut unrelated = own.clone();
            unrelated["id"] = json!("unrelated");
            unrelated["metadata"]["projectId"] = json!("other-project");
            let mut other_task = own.clone();
            other_task["id"] = json!("other-task");
            other_task["metadata"]["task"] = json!("elsewhere");
            let sessions: Vec<Record> =
                serde_json::from_value(json!([own, unrelated, other_task])).unwrap();
            chat::initialize(
                &root,
                "p",
                &root,
                Initialize {
                    task: task.map(str::to_owned),
                    session_id: "one".into(),
                    preset: serde_json::from_value(json!({
                        "id":"codex", "name":"Codex", "kind":"agent", "command":"codex", "adapter":"codex"
                    })).unwrap(),
                    paused: false,
                    checkpoint: Checkpoint::default(),
                    workflow: false,
                },
                &sessions,
            ).unwrap();
            let host = Fixture {
                calls: Mutex::default(),
                saves: Mutex::default(),
                sessions: Some(sessions),
                project: Some(
                    serde_json::from_value(json!({
                        "name":"P", "root":root, "schemaVersion":4, "components":[], "links":[]
                    }))
                    .unwrap(),
                ),
            };
            let mut launch = launch();
            launch.task = task.map(str::to_owned);
            launch.generation = Some(1);
            let result = dispatch(
                &host,
                &launch,
                Action::ChatTeam {
                    command: Command::Inspect,
                },
            )
            .unwrap();
            let mut ids: Vec<_> = result["sessions"]
                .as_array()
                .unwrap()
                .iter()
                .map(|s| s["id"].as_str().unwrap().to_owned())
                .collect();
            ids.sort();
            // Another worktree's agent is the lead's to coordinate; another project's is not.
            assert_eq!(ids, ["one", "other-task"]);
            assert!(result["worktrees"].is_array());
            std::fs::remove_dir_all(root).unwrap();
        }
    }

    #[test]
    fn link_proposals_are_mapper_only_and_mappers_run_nothing_else() {
        let host = Fixture {
            calls: Mutex::default(),
            saves: Mutex::default(),
            sessions: None,
            project: Some(Project {
                worktree_setup: None,
                instances: None,
                schema_version: crate::model::SCHEMA_VERSION,
                name: "Map fixture".into(),
                root: std::env::temp_dir().display().to_string(),
                components: vec![],
                links: vec![],
                groups: vec![],
            }),
        };
        let propose = || Action::ProposeLinks {
            proposal: serde_json::from_value(json!({"version":1,"links":[]})).unwrap(),
        };
        let stack = || Action::ProposeStack {
            proposal: serde_json::from_value(json!({"version":1,"name":"Local","terminals":[]}))
                .unwrap(),
        };
        let mut session = launch();
        session.task = None;
        let err = dispatch(&host, &session, propose())
            .unwrap_err()
            .to_string();
        assert!(err.contains("Only dependency detection"), "{err}");
        let err = dispatch(&host, &session, stack()).unwrap_err().to_string();
        assert!(err.contains("Only stack detection"), "{err}");
        // Retired for every role, pointing to the combined proposal.
        for role in [Role::Component, Role::Mapper(Proposes::Stack)] {
            session.role = role;
            let validation = Action::ProposeValidation {
                proposal: json!({"version":1,"terminals":[],"missing":[]}),
            };
            let err = dispatch(&host, &session, validation)
                .unwrap_err()
                .to_string();
            assert!(err.contains("propose-stack"), "{err}");
        }
        session.role = Role::Component;
        // Each detection agent submits only what its own terminal detects.
        session.role = Role::Mapper(Proposes::Stack);
        let err = dispatch(&host, &session, propose())
            .unwrap_err()
            .to_string();
        assert!(err.contains("Only dependency detection"), "{err}");
        session.role = Role::Mapper(Proposes::Nothing);
        let err = dispatch(&host, &session, stack()).unwrap_err().to_string();
        assert!(err.contains("Only stack detection"), "{err}");
        session.role = Role::Mapper(Proposes::Links);
        let err = dispatch(&host, &session, stack()).unwrap_err().to_string();
        assert!(err.contains("Only stack detection"), "{err}");
        // Validated before anything is saved.
        let err = dispatch(&host, &session, propose())
            .unwrap_err()
            .to_string();
        assert!(err.contains("needs links"), "{err}");
        session.role = Role::Mapper(Proposes::Stack);
        let err = dispatch(&host, &session, stack()).unwrap_err().to_string();
        assert!(err.contains("needs terminals"), "{err}");
        for role in [Proposes::Links, Proposes::Stack, Proposes::Nothing] {
            session.role = Role::Mapper(role);
            for action in [
                Action::Validate {
                    component_id: "web".into(),
                },
                Action::Logs {
                    session_id: "other".into(),
                },
                Action::EnvironmentStart {
                    group_id: "env".into(),
                },
                Action::Propose {
                    proposal: serde_json::from_value(
                        json!({"version":1,"plan":"p","assignments":[{"componentId":"web","assignment":"a"}]}),
                    )
                    .unwrap(),
                },
            ] {
                let err = dispatch(&host, &session, action).unwrap_err().to_string();
                assert!(err.contains("only read context and propose links or a stack"), "{err}");
            }
        }
        assert_eq!(*host.saves.lock().unwrap(), 0);
        // Only stack detection's launch options were read.
        assert!(
            host.calls
                .lock()
                .unwrap()
                .iter()
                .all(|r| matches!(r, Request::DetectionLaunch { .. }))
        );
    }

    #[test]
    fn map_roles_follow_the_detection_terminal() {
        use crate::model::{MAP_SCOPE, PLAN_SCOPE};
        assert_eq!(
            Role::of(MAP_SCOPE, crate::link_proposals::MAP_TERMINAL),
            Role::Mapper(Proposes::Links)
        );
        assert_eq!(
            Role::of(MAP_SCOPE, crate::stack_proposals::STACK_TERMINAL),
            Role::Mapper(Proposes::Stack)
        );
        assert_eq!(
            Role::of(MAP_SCOPE, "shell"),
            Role::Mapper(Proposes::Nothing)
        );
        // The retired discovery terminal may submit nothing.
        assert_eq!(
            Role::of(MAP_SCOPE, crate::validation_proposals::VALIDATION_TERMINAL),
            Role::Mapper(Proposes::Nothing)
        );
        assert_eq!(Role::of(PLAN_SCOPE, "claude"), Role::Planner);
        assert_eq!(Role::of("web", "stack"), Role::Component);
    }

    #[test]
    fn stories_lists_the_board_in_priority_order_with_next_and_briefing() {
        use crate::stories::{StoryDraft, StoryKind, StoryPatch, StoryStatus};
        let root = std::env::temp_dir().join(format!("patchbay-stories-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        assert!(
            std::process::Command::new("git")
                .arg("-C")
                .arg(&root)
                .args(["init", "-q"])
                .status()
                .unwrap()
                .success()
        );
        let draft = |kind, parent: Option<&str>, title: &str| StoryDraft {
            kind,
            parent: parent.map(Into::into),
            title: title.into(),
            description: format!("{title} details"),
            acceptance: vec![format!("{title} works")],
            components: vec![],
        };
        let epic = crate::stories::create(&root, draft(StoryKind::Epic, None, "Epic")).unwrap();
        let feature =
            crate::stories::create(&root, draft(StoryKind::Feature, Some(&epic.id), "Feature"))
                .unwrap();
        let done =
            crate::stories::create(&root, draft(StoryKind::Story, Some(&feature.id), "Done"))
                .unwrap();
        let top = crate::stories::create(&root, draft(StoryKind::Story, Some(&feature.id), "Top"))
            .unwrap();
        crate::stories::update(
            &root,
            &done.id,
            StoryPatch {
                status: Some(StoryStatus::Done),
                ..Default::default()
            },
        )
        .unwrap();
        let host = Fixture {
            calls: Mutex::default(),
            saves: Mutex::default(),
            sessions: None,
            project: Some(Project {
                worktree_setup: None,
                schema_version: crate::model::SCHEMA_VERSION,
                name: "Stories fixture".into(),
                root: root.display().to_string(),
                components: vec![],
                links: vec![],
                groups: vec![],
                instances: None,
            }),
        };
        let result = dispatch(&host, &launch(), Action::Stories { id: None }).unwrap();
        let ids: Vec<_> = result["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|i| i["id"].as_str().unwrap())
            .collect();
        assert_eq!(ids, [&epic.id, &feature.id, &done.id, &top.id]);
        assert_eq!(result["items"][0]["status"], "active");
        assert_eq!(result["items"][1]["status"], "active");
        assert_eq!(result["items"][2]["status"], "done");
        assert_eq!(result["next"]["id"], top.id.as_str());
        assert_eq!(result["next"]["acceptance"][0], "Top works");
        assert!(result["section"].is_null());
        let result = dispatch(
            &host,
            &launch(),
            Action::Stories {
                id: Some(feature.id.clone()),
            },
        )
        .unwrap();
        let section = result["section"].as_str().unwrap();
        assert!(section.starts_with("Epic\n") && section.contains("- [ ] Top works"));
        assert!(
            dispatch(
                &host,
                &launch(),
                Action::Stories {
                    id: Some("missing".into())
                }
            )
            .is_err()
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    /// A new repo whose project lead is session `one`.
    fn lead_host() -> (PathBuf, Fixture, LaunchContext) {
        use crate::orchestration::chat::{self, Checkpoint, Initialize};
        let root =
            std::env::temp_dir().join(format!("patchbay-story-commands-{}", uuid::Uuid::new_v4()));
        assert!(
            std::process::Command::new("git")
                .args(["init", "-q"])
                .arg(&root)
                .status()
                .unwrap()
                .success()
        );
        let root = root.canonicalize().unwrap();
        let mut lead_record = record("one", "task");
        // The project's lead runs in the project folder.
        lead_record["metadata"]["task"] = Value::Null;
        lead_record["snapshot"] = json!({
            "data":"", "end":0, "generation":1, "running":true,
            "startedMs":1, "status":crate::status::SessionStatus::default()
        });
        let mut worker = lead_record.clone();
        worker["id"] = json!("worker");
        let records = serde_json::from_value::<Vec<Record>>(json!([lead_record, worker])).unwrap();
        chat::initialize(&root, "p", &root, Initialize {
            task: None,
            session_id: "one".into(),
            preset: serde_json::from_value(json!({
                "id":"codex", "name":"Codex", "kind":"agent", "command":"codex", "adapter":"codex"
            })).unwrap(),
            paused: false,
            checkpoint: Checkpoint::default(),
            workflow: false,
        }, &records).unwrap();
        let host = Fixture {
            calls: Mutex::default(),
            saves: Mutex::default(),
            sessions: Some(records),
            project: Some(
                serde_json::from_value(json!({
                    "name":"P", "root":root, "schemaVersion":4, "components":[], "links":[]
                }))
                .unwrap(),
            ),
        };
        let lead = LaunchContext {
            generation: Some(1),
            task: None,
            ..launch()
        };
        (root, host, lead)
    }

    #[test]
    fn the_lead_sees_hand_made_worktrees_and_adds_the_one_the_user_asks_for() {
        let (root, host, lead) = lead_host();
        let git = |args: &[&str]| crate::git::run(crate::git::git(&root).args(args)).unwrap();
        git(&["config", "user.name", "Test"]);
        git(&["config", "user.email", "test@example.invalid"]);
        git(&["commit", "-q", "--allow-empty", "-m", "Initial"]);
        let folder = |name: &str| {
            let path = root.with_file_name(format!(
                "{}-{name}",
                root.file_name().unwrap().to_str().unwrap()
            ));
            tasks::launch_root(path.to_str().unwrap())
        };
        let (side, detached, gone) = (folder("side"), folder("detached"), folder("gone"));
        git(&["worktree", "add", "-q", "-b", "side", &side]);
        git(&["worktree", "add", "-q", "--detach", &detached]);
        git(&["worktree", "add", "-q", "-b", "gone", &gone]);
        std::fs::remove_dir_all(&gone).unwrap();
        let inspect = || {
            let command = crate::orchestration::chat::Command::Inspect;
            dispatch(&host, &lead, Action::ChatTeam { command }).unwrap()
        };
        let add = |launch: &LaunchContext, path: &str| {
            let action = Action::WorktreeAdd {
                path: path.into(),
                title: None,
            };
            dispatch(&host, launch, action)
        };
        // Neither the main checkout nor a missing worktree is offered, and nothing is added yet.
        let before = inspect();
        assert_eq!(before["worktrees"], json!([]));
        let offered = before["worktreesNotAdded"].as_array().unwrap();
        assert_eq!(offered.len(), 2, "{offered:?}");
        assert!(offered.contains(&json!({"path": side, "branch": "side"})));
        assert!(offered.contains(&json!({"path": detached, "branch": null})));
        assert!(before.get("worktreesError").is_none());

        let worker = LaunchContext {
            agent_session: "worker".into(),
            ..lead.clone()
        };
        let in_worktree = LaunchContext {
            task: Some("task".into()),
            ..lead.clone()
        };
        assert!(add(&worker, &side).is_err());
        assert!(add(&in_worktree, &side).is_err());
        for (path, error) in [
            (root.to_str().unwrap(), "project folder"),
            (std::env::temp_dir().to_str().unwrap(), "isn't a worktree"),
            ("side", "full path"),
            (&gone, "Can't open"),
        ] {
            let refused = add(&lead, path).unwrap_err().to_string();
            assert!(refused.contains(error), "{path}: {refused}");
        }
        assert!(tasks::list(&root).unwrap().is_empty());
        assert_eq!(*host.saves.lock().unwrap(), 0);

        let added = add(&lead, &side).unwrap();
        assert_eq!(added["title"], "side");
        assert_eq!(*host.saves.lock().unwrap(), 1);
        assert_eq!(add(&lead, &side).unwrap()["id"], added["id"]);
        let after = inspect();
        assert_eq!(after["worktrees"][0]["id"], added["id"]);
        assert_eq!(
            after["worktreesNotAdded"],
            json!([{"path": detached, "branch": null}])
        );
        // Its id works in stage requests like any other worktree's.
        let request = crate::orchestration::chat::Command::Request {
            id: "build".into(),
            action: "startBuild".into(),
            settings: json!({"worktree": added["id"]}),
        };
        dispatch(&host, &lead, Action::ChatTeam { command: request }).unwrap();

        for path in [side, detached] {
            std::fs::remove_dir_all(path).unwrap();
        }
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn a_failed_worktree_listing_reaches_the_lead_as_an_error() {
        let (root, host, lead) = lead_host();
        let store = tasks::store_dir(&root).unwrap().join("tasks.json");
        std::fs::write(store, "not json").unwrap();
        let command = crate::orchestration::chat::Command::Inspect;
        let view = dispatch(&host, &lead, Action::ChatTeam { command }).unwrap();
        assert_eq!(view["worktrees"], json!([]));
        let error = view["worktreesError"].as_str().unwrap();
        assert!(error.contains("tasks.json"), "{error}");
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn lead_and_planner_can_create_edit_close_and_reopen_board_items() {
        let (root, mut host, lead) = lead_host();
        host.project.as_mut().unwrap().components.push(
            serde_json::from_value(json!({"id": "api", "name": "API", "path": "."})).unwrap(),
        );
        let planner = LaunchContext {
            role: Role::Planner,
            ..launch()
        };
        let create = |kind, parent: Option<&str>, title: &str| Action::StoryCreate {
            draft: stories::StoryDraft {
                kind,
                parent: parent.map(str::to_owned),
                title: title.into(),
                description: "Details".into(),
                acceptance: vec!["Works".into()],
                components: vec!["api".into()],
            },
        };
        let update = |id: &str, edit| Action::StoryUpdate {
            id: id.into(),
            edit,
        };
        let epic = dispatch(&host, &lead, create(StoryKind::Epic, None, "Epic")).unwrap();
        let epic_id = epic["id"].as_str().unwrap();
        assert!(dispatch(&host, &lead, create(StoryKind::Feature, None, "Invalid")).is_err());
        let feature = dispatch(
            &host,
            &planner,
            create(StoryKind::Feature, Some(epic_id), "Feature"),
        )
        .unwrap();
        let feature_id = feature["id"].as_str().unwrap();
        let story = dispatch(
            &host,
            &lead,
            create(StoryKind::Story, Some(feature_id), "Story"),
        )
        .unwrap();
        let story_id = story["id"].as_str().unwrap();
        assert_eq!(story["parent"], feature_id);
        assert_eq!(story["description"], "Details");
        assert_eq!(story["components"], json!(["api"]));
        for id in [epic_id, feature_id] {
            let result = dispatch(
                &host,
                &lead,
                update(
                    id,
                    StoryEdit {
                        status: Some(StoryStatus::Done),
                        ..Default::default()
                    },
                ),
            )
            .unwrap_err();
            assert!(result.to_string().contains("Use --close or --reopen"));
        }
        let edited = dispatch(
            &host,
            &planner,
            update(
                story_id,
                StoryEdit {
                    title: Some("Edited".into()),
                    order: Some(0),
                    acceptance: Some(vec!["New criterion".into()]),
                    status: Some(StoryStatus::Reviewing),
                    ..Default::default()
                },
            ),
        )
        .unwrap();
        assert_eq!(edited["title"], "Edited");
        assert_eq!(edited["acceptance"], json!(["New criterion"]));
        assert_eq!(edited["order"], 0);
        assert_eq!(edited["status"], "reviewing");
        // Component edits validate map IDs, deduplicate replacements, and allow removing stale IDs.
        stories::update(
            &root,
            story_id,
            stories::StoryPatch {
                components: Some(vec!["api".into(), "stale".into()]),
                ..Default::default()
            },
        )
        .unwrap();
        let cleaned = dispatch(
            &host,
            &lead,
            update(
                story_id,
                StoryEdit {
                    remove_components: vec!["stale".into()],
                    ..Default::default()
                },
            ),
        )
        .unwrap();
        assert_eq!(cleaned["components"], json!(["api"]));
        assert!(
            dispatch(
                &host,
                &lead,
                update(
                    story_id,
                    StoryEdit {
                        remove_components: vec!["missing".into()],
                        ..Default::default()
                    },
                ),
            )
            .is_err()
        );
        let replaced = dispatch(
            &host,
            &lead,
            update(
                story_id,
                StoryEdit {
                    components: Some(vec!["api".into(), "api".into()]),
                    ..Default::default()
                },
            ),
        )
        .unwrap();
        assert_eq!(replaced["components"], json!(["api"]));
        let board =
            || dispatch(&host, &lead, Action::Stories { id: None }).unwrap()["items"].clone();
        assert_eq!(board()[2]["components"], json!(["api"]));
        for (edit, saved, shown) in [
            (
                StoryEdit {
                    close: true,
                    ..Default::default()
                },
                "done",
                "closed",
            ),
            (
                StoryEdit {
                    reopen: true,
                    ..Default::default()
                },
                "backlog",
                "active",
            ),
        ] {
            assert_eq!(
                dispatch(&host, &lead, update(feature_id, edit)).unwrap()["status"],
                saved
            );
            assert_eq!(board()[0]["status"], shown);
            assert_eq!(board()[1]["status"], shown);
        }
        for denied in [
            LaunchContext {
                agent_session: "worker".into(),
                ..lead.clone()
            },
            LaunchContext {
                generation: Some(2),
                ..lead.clone()
            },
            LaunchContext {
                role: Role::Mapper(Proposes::Nothing),
                ..lead.clone()
            },
            LaunchContext {
                role: Role::Scanner,
                ..lead.clone()
            },
        ] {
            assert!(dispatch(&host, &denied, create(StoryKind::Story, None, "Denied")).is_err());
            assert!(
                dispatch(
                    &host,
                    &denied,
                    update(
                        story_id,
                        StoryEdit {
                            close: true,
                            ..Default::default()
                        }
                    )
                )
                .is_err()
            );
        }
        assert_eq!(board().as_array().unwrap().len(), 3);
        assert_eq!(board()[2]["status"], "reviewing");
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn captured_plans_are_planner_only_task_bound_and_idempotent() {
        let root =
            std::env::temp_dir().join(format!("patchbay-native-plan-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        assert!(
            std::process::Command::new("git")
                .arg("-C")
                .arg(&root)
                .args(["init", "-q"])
                .status()
                .unwrap()
                .success()
        );
        let root = root.canonicalize().unwrap();
        let host = Fixture {
            calls: Mutex::default(),
            saves: Mutex::default(),
            sessions: None,
            project: Some(Project {
                worktree_setup: None,
                instances: None,
                schema_version: crate::model::SCHEMA_VERSION,
                name: "Plan fixture".into(),
                root: root.display().to_string(),
                components: vec![],
                links: vec![],
                groups: vec![],
            }),
        };
        let mut planner = launch();
        planner.task = None;
        let save = || Action::SavePlan {
            plan: "# Native plan".into(),
            conversation: None,
            presented: false,
        };
        assert!(dispatch(&host, &planner, save()).is_err());
        assert!(crate::plans::read(&root, None).unwrap().text.is_empty());
        planner.role = Role::Planner;
        crate::plans::write(&root, Some("other"), "Other task's plan").unwrap();
        dispatch(&host, &planner, save()).unwrap();
        let stamp = std::fs::metadata(crate::plans::plan_file(&root, None).unwrap())
            .unwrap()
            .modified()
            .unwrap();
        dispatch(&host, &planner, save()).unwrap();
        assert_eq!(*host.saves.lock().unwrap(), 1);
        assert_eq!(
            std::fs::metadata(crate::plans::plan_file(&root, None).unwrap())
                .unwrap()
                .modified()
                .unwrap(),
            stamp
        );
        assert_eq!(
            crate::plans::read(&root, None).unwrap().text,
            "# Native plan"
        );
        assert_eq!(
            crate::plans::read(&root, Some("other")).unwrap().text,
            "Other task's plan"
        );
        planner.task = Some("unknown-task".into());
        assert!(dispatch(&host, &planner, save()).is_err());
        planner.task = None;
        assert!(
            dispatch(
                &host,
                &planner,
                Action::SavePlan {
                    plan: " ".into(),
                    conversation: None,
                    presented: false,
                }
            )
            .is_err()
        );
        assert!(
            dispatch(
                &host,
                &planner,
                Action::SavePlan {
                    plan: "x".repeat(crate::plans::PLAN_LIMIT + 1),
                    conversation: None,
                    presented: false,
                }
            )
            .is_err()
        );
        // A plan shown for approval is put back when the dialog closes without it.
        let shown = Action::SavePlan {
            plan: "# Shown".into(),
            conversation: Some("12345678-conversation".into()),
            presented: true,
        };
        dispatch(&host, &planner, shown).unwrap();
        assert_eq!(crate::plans::read(&root, None).unwrap().text, "# Shown");
        let withdraw = Action::WithdrawPlan { conversation: None };
        assert_eq!(
            dispatch(&host, &planner, withdraw).unwrap()["withdrawn"],
            true
        );
        assert_eq!(
            crate::plans::read(&root, None).unwrap().text,
            "# Native plan"
        );
        // The planner's own session is the only one consulted.
        assert!(
            host.calls
                .lock()
                .unwrap()
                .iter()
                .all(|r| matches!(r, Request::Snapshot { .. }))
        );
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn only_the_planners_conversation_hands_over_plans() {
        assert!(current_conversation(None, Some("nested")));
        assert!(current_conversation(Some("planner"), None));
        assert!(current_conversation(Some("planner"), Some("planner")));
        assert!(!current_conversation(Some("planner"), Some("nested")));
    }
}
