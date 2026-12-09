//! Explicit graph actions, shared by desktop and other core clients.
use crate::context;
use crate::model::{Project, TerminalAction, TerminalKind, TerminalSpec, task_session_id};
use crate::policy::AllowAll;
use crate::pty::{SessionSpec, Snapshot};
use anyhow::{Result, anyhow, bail, ensure};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

/// One terminal a graph action launches, with the ids its session is recorded under.
pub struct Launch {
    pub spec: SessionSpec,
    pub component_id: String,
    pub terminal: TerminalSpec,
    pub task: Option<String>,
}

/// The terminal operations graph actions need, implemented where the PTYs live
/// (the session service, or a local [`crate::pty::PtyManager`] in tests).
pub trait Terminals {
    /// The session's lifecycle state; output may be left out.
    fn snapshot(&self, id: &str) -> Option<Snapshot>;
    /// [`Self::snapshot`] with the end of the session's output, enough to name its last
    /// line when a start fails.
    fn output(&self, id: &str) -> Option<Snapshot> {
        self.snapshot(id)
    }
    fn is_running(&self, id: &str) -> bool;
    /// Whether the running session was launched with this configuration.
    fn launch_matches(&self, spec: &SessionSpec) -> bool;
    /// Start a managed session (see [`crate::pty::PtyManager::spawn_managed`]).
    ///
    /// # Errors
    /// Fails if the session is already running or can't start.
    fn launch(&self, launch: Launch) -> Result<()>;
    /// See [`crate::pty::PtyManager::stop_generation`].
    ///
    /// # Errors
    /// Fails if the run doesn't finish stopping.
    fn stop_generation(&self, id: &str, generation: u64) -> Result<()>;
    /// [`Self::stop_generation`], with its stop command sharing `deadline` with the others
    /// of the same request (see [`crate::pty::PtyManager::stop_generation_until`]).
    ///
    /// # Errors
    /// As [`Self::stop_generation`].
    fn stop_generation_until(&self, id: &str, generation: u64, _deadline: Instant) -> Result<()> {
        self.stop_generation(id, generation)
    }
    /// Adopt `spec`'s stop command for the running session a start reuses (see
    /// [`crate::pty::PtyManager::refresh_stop_command`]).
    fn refresh_stop_command(&self, _spec: &SessionSpec) {}
    /// Get ready to run `commands` (start the container runtime they need), once a start
    /// has passed its refusal and lane checks. Returns what it did or couldn't do, in words,
    /// for the report; it never refuses the start.
    fn prepare(&self, _commands: &[String]) -> Option<String> {
        None
    }
}
use std::time::{Duration, Instant};

/// How every refusal of an action while another action holds its lane starts. Auto
/// waits on these instead of pausing, matching them by this text (mirrored as
/// `ACTION_BUSY` in `types.ts`).
pub const ACTION_RUNNING: &str = "Another environment start or validation is";
/// How the refusal while an environment still stops starts (mirrored as `ACTION_BUSY`).
pub const ENVIRONMENT_STOPPING: &str = "An environment is still stopping";

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ActionRequest {
    StartGroup {
        #[serde(rename = "groupId")]
        group_id: String,
    },
    ValidateAffected {
        #[serde(rename = "componentId")]
        component_id: String,
    },
    ValidateSelected {
        #[serde(rename = "componentIds")]
        component_ids: Vec<String>,
    },
    ValidateChanged {
        #[serde(rename = "componentIds")]
        component_ids: Vec<String>,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActionPlan {
    pub request: ActionRequest,
    /// Component ids per startup stage; validation keeps graph distance order.
    pub stages: Vec<Vec<String>>,
    pub skipped: Vec<String>,
    pub sessions: Vec<String>,
    /// The task whose worktree the terminals run in; `None` for the open one.
    pub task: Option<String>,
    /// The project's local identity, which session ids and environments are scoped to.
    pub project_id: String,
}

impl ActionPlan {
    /// Resolve which components and terminals an action runs, in order.
    /// `project` should already be the task's ([`crate::tasks::project_in`]).
    ///
    /// # Errors
    /// Fails for an invalid map, an unknown group or component, a dependency
    /// cycle in an ordered group, an out-of-range readiness timeout, a graph
    /// action that isn't a task with a command, or a group with nothing to start.
    pub fn build(
        project: &Project,
        project_id: &str,
        request: ActionRequest,
        task: Option<&str>,
    ) -> Result<Self> {
        project.validate()?;
        let (stages, action) = match &request {
            ActionRequest::StartGroup { group_id } => {
                let group = project
                    .groups
                    .iter()
                    .find(|g| &g.id == group_id)
                    .ok_or_else(|| anyhow!("Unknown group {group_id}"))?;
                ensure!(
                    !group.component_ids.is_empty(),
                    "Group {} has no components",
                    group.name
                );
                ensure!(
                    (1..=3600).contains(&group.readiness_timeout_seconds),
                    "Readiness timeout of {} must be between 1 and 3600 seconds",
                    group.name
                );
                let stages = if group.ordered_startup {
                    startup_stages(project, &group.component_ids)?
                } else {
                    vec![group.component_ids.clone()]
                };
                (stages, TerminalAction::Development)
            }
            ActionRequest::ValidateAffected { component_id } => (
                validation_stages(project, std::slice::from_ref(component_id))?,
                TerminalAction::Validation,
            ),
            ActionRequest::ValidateSelected { component_ids } => {
                ensure!(!component_ids.is_empty(), "Select at least one component");
                (
                    vec![
                        component_ids
                            .iter()
                            .cloned()
                            .collect::<std::collections::BTreeSet<_>>()
                            .into_iter()
                            .collect(),
                    ],
                    TerminalAction::Validation,
                )
            }
            ActionRequest::ValidateChanged { component_ids } => (
                validation_stages(project, component_ids)?,
                TerminalAction::Validation,
            ),
        };
        let mut skipped = Vec::new();
        let mut sessions = Vec::new();
        for id in stages.iter().flatten() {
            let component = project
                .component(id)
                .ok_or_else(|| anyhow!("Unknown component {id}"))?;
            let selected: Vec<_> = component
                .terminals
                .iter()
                .filter(|t| t.action == Some(action))
                .collect();
            if selected.is_empty() {
                skipped.push(id.clone());
            }
            for terminal in &selected {
                // Checked here rather than in `validate`, so a terminal still
                // being configured doesn't block every other command.
                ensure!(
                    terminal.kind == TerminalKind::Task && !terminal.command.trim().is_empty(),
                    "{} › {} needs to be a task with a command to run as a graph action",
                    component.name,
                    terminal.name
                );
                sessions.push(task_session_id(project_id, id, &terminal.id, task));
            }
        }
        if action == TerminalAction::Development {
            ensure!(
                !sessions.is_empty(),
                "This group has no development task terminals configured"
            );
        }
        Ok(Self {
            request,
            stages,
            skipped,
            sessions,
            task: task.map(str::to_string),
            project_id: project_id.into(),
        })
    }

    #[must_use]
    pub fn component_ids(&self) -> Vec<String> {
        self.stages.iter().flatten().cloned().collect()
    }

    /// The commands (and stop commands) of the terminals it runs.
    #[must_use]
    pub fn commands(&self, project: &Project) -> Vec<String> {
        let selected: HashSet<_> = self.sessions.iter().collect();
        let selected = &selected;
        self.stages
            .iter()
            .flatten()
            .filter_map(|id| project.component(id).map(|c| (id, c)))
            .flat_map(|(id, component)| {
                component.terminals.iter().filter(move |t| {
                    selected.contains(&task_session_id(
                        &self.project_id,
                        id,
                        &t.id,
                        self.task.as_deref(),
                    ))
                })
            })
            .flat_map(|t| [t.command.clone(), t.stop_command.clone()])
            .filter(|c| !c.trim().is_empty())
            .collect()
    }

    fn specs(&self, project: &Project) -> Result<Vec<Vec<Launch>>> {
        let selected: HashSet<_> = self.sessions.iter().collect();
        self.stages
            .iter()
            .map(|stage| {
                let mut specs = Vec::new();
                for id in stage {
                    let component = project
                        .component(id)
                        .ok_or_else(|| anyhow!("Unknown component {id}"))?;
                    for terminal in &component.terminals {
                        let session = task_session_id(
                            &self.project_id,
                            id,
                            &terminal.id,
                            self.task.as_deref(),
                        );
                        if selected.contains(&session) {
                            let mut spec = context::session_spec_for(
                                project,
                                id,
                                &terminal.id,
                                self.task.as_deref(),
                                &AllowAll,
                                &[],
                            )?;
                            spec.id = session;
                            specs.push(Launch {
                                spec,
                                component_id: id.clone(),
                                terminal: terminal.clone(),
                                task: self.task.clone(),
                            });
                        }
                    }
                }
                Ok(specs)
            })
            .collect()
    }
}

fn validation_stages(project: &Project, changed: &[String]) -> Result<Vec<Vec<String>>> {
    let mut ids = changed.to_vec();
    ids.sort();
    ids.dedup();
    for id in &ids {
        ensure!(project.component(id).is_some(), "Unknown component {id}");
    }
    ids.extend(project.dependents(&ids).into_iter().map(|(id, _)| id));
    for id in &ids {
        ensure!(
            project.component(id).is_some(),
            "Unknown affected component {id}"
        );
    }
    Ok(ids.into_iter().map(|id| vec![id]).collect())
}

fn startup_stages(project: &Project, ids: &[String]) -> Result<Vec<Vec<String>>> {
    let members: HashSet<_> = ids.iter().collect();
    let mut remaining = ids.to_vec();
    let mut stages = Vec::new();
    while !remaining.is_empty() {
        let stage: Vec<_> = remaining
            .iter()
            .filter(|id| {
                !project.links.iter().any(|link| {
                    &link.source == *id
                        && members.contains(&link.target)
                        && remaining.contains(&link.target)
                })
            })
            .cloned()
            .collect();
        ensure!(
            !stage.is_empty(),
            "Startup dependency cycle among: {}",
            remaining.join(", ")
        );
        remaining.retain(|id| !stage.contains(id));
        stages.push(stage);
    }
    Ok(stages)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActionReport {
    pub plan: ActionPlan,
    pub results: Vec<TaskResult>,
    /// What an environment start stopped in other checkouts to run here, in words
    /// ("Stopped Local stack in main and started it here.").
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub moved: Option<String>,
    /// The container runtime started before the terminals ran, or why it couldn't be, in words
    /// (`container_runtime::ensure`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runtime: Option<String>,
}

impl ActionReport {
    /// Every task started, was reused or passed, and no affected component lacked a validator.
    #[must_use]
    pub fn succeeded(&self) -> bool {
        let complete = matches!(self.plan.request, ActionRequest::StartGroup { .. })
            || self.plan.skipped.is_empty();
        complete && !self.failed()
    }

    /// Some task it ran didn't start, pass or get reused. A component without a
    /// validator is skipped, not failed.
    #[must_use]
    pub fn failed(&self) -> bool {
        !self.results.iter().all(|r| {
            matches!(
                r.outcome,
                TaskOutcome::Passed | TaskOutcome::Started | TaskOutcome::Reused
            )
        })
    }

    /// The sessions it ran, in order.
    #[must_use]
    pub fn session_ids(&self) -> Vec<String> {
        self.results.iter().map(|r| r.session_id.clone()).collect()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskResult {
    pub session_id: String,
    pub outcome: TaskOutcome,
    pub exit_code: Option<i32>,
    /// Why a task failed without an exit code (a validator that timed out).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TaskOutcome {
    Started,
    Reused,
    Passed,
    Failed,
    /// A validator whose terminal the user stopped, or the one running when
    /// the validation was stopped.
    Stopped,
    /// A validator that never ran because the validation was stopped.
    Cancelled,
}

/// How a validator's run ended.
enum Exit {
    Code(i32),
    Stopped,
    Cancelled,
    /// Still running at the validation deadline.
    TimedOut,
}

/// How long one validator may run before it is stopped and fails. Validation waits for
/// each validator to exit, so one that never does (a watch mode, a server) would block
/// `agent validate` and Auto forever. Half an hour leaves room for slow full test suites,
/// including a cold build, while still ending a hung run the same working session.
pub const VALIDATION_TIMEOUT: Duration = Duration::from_secs(30 * 60);

/// The failure reported for a validator stopped at its deadline.
fn timed_out_message(timeout: Duration) -> String {
    let after = if timeout.as_secs() >= 60 && timeout.as_secs().is_multiple_of(60) {
        format!("{} min", timeout.as_secs() / 60)
    } else {
        format!("{timeout:?}")
    };
    format!(
        "Timed out after {after}: validators must exit on their own; is it running in watch mode?"
    )
}

/// Who asked for an environment start. The person (a view's Start, a desktop
/// `graph_action_*` command) may move a stack from any checkout; an agent may move only
/// a stack whose agent has ended.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum StartedBy {
    #[default]
    User,
    Agent,
}

/// Who started an environment, and the checkout it runs in as people know it.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Starter {
    #[serde(default)]
    pub by: StartedBy,
    /// "main", or the task's title; empty when the caller didn't name it.
    #[serde(default)]
    pub checkout: String,
    /// The agent's session id, for an agent's start; empty for the person's.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub agent: String,
    /// The checkout's folder, so the project folder's environment is one stack whether it
    /// was started as the main checkout or as the task open there (`Task.current`). Empty
    /// when the caller didn't say.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub folder: String,
}

impl Starter {
    /// The checkout's name for people: the recorded one, else "main" or the task id.
    fn checkout_name(&self, task: Option<&str>) -> String {
        if !self.checkout.trim().is_empty() {
            return self.checkout.clone();
        }
        task.map_or_else(|| "main".into(), |t| format!("task {t}"))
    }

    /// Whether both name the same checkout folder.
    fn same_folder(&self, other: &Self) -> bool {
        !self.folder.is_empty() && self.folder == other.folder
    }
}

/// What a stack Stop did in the checkout it was asked for.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GroupStop {
    /// Whether any of the stack's terminals were running there.
    pub stopped: bool,
    /// The other checkouts the stack still runs in, by name ("main", a task's title).
    #[serde(default)]
    pub running_in: Vec<String>,
}

/// Environments are per project and task: the same group runs separately in
/// each open project and worktree.
/// JSON, so free-text group ids can't make two environments share a key.
fn environment_key(project_id: &str, group_id: &str, task: Option<&str>) -> String {
    serde_json::to_string(&(project_id, group_id, task)).unwrap_or_default()
}

/// The `(project, group, task)` an [`environment_key`] was made from.
fn environment_of(key: &str) -> Option<(String, String, Option<String>)> {
    serde_json::from_str(key).ok()
}

#[derive(Clone, PartialEq, Eq)]
struct Run {
    id: String,
    generation: u64,
}
/// Which coordinated operations an action excludes: the whole project, or, once run & test
/// detection found parallel instances safe (`Project.instances`), only its own checkout.
#[derive(Clone, Debug, PartialEq, Eq)]
enum Lane {
    Project,
    Checkout(Option<String>),
}
impl Lane {
    fn of(project: &Project, task: Option<&str>) -> Self {
        if project.instances.as_ref().is_some_and(|i| i.parallel_safe) {
            Self::Checkout(task.map(Into::into))
        } else {
            Self::Project
        }
    }
    fn conflicts(&self, other: &Self) -> bool {
        *self == Self::Project || *other == Self::Project || self == other
    }
}
struct Active {
    key: String,
    cancelled: Arc<AtomicBool>,
    sessions: Vec<String>,
    lane: Lane,
    task: Option<String>,
}
#[derive(Default)]
struct State {
    epoch: u64,
    /// Running coordinated operations: one per project, or one per checkout when parallel.
    active: Vec<Active>,
    stopping: bool,
    environments: BTreeMap<String, Vec<Run>>,
    environment_components: BTreeMap<String, Vec<String>>,
    /// Who started each environment ([`environment_key`]), so an agent's start elsewhere
    /// doesn't move a stack the person is using.
    starters: BTreeMap<String, Starter>,
}

impl State {
    fn reset(&mut self) {
        self.epoch += 1;
        for active in &self.active {
            active.cancelled.store(true, Ordering::SeqCst);
        }
        self.environments.clear();
        self.environment_components.clear();
        self.starters.clear();
    }
}

/// Runs one coordinated operation at a time. Groups share managed sessions;
/// manually started sessions are reused but never owned or stopped by a group.
/// The second field is the deadline for each validator ([`VALIDATION_TIMEOUT`]).
pub struct GraphActions(Mutex<State>, Duration);

impl Default for GraphActions {
    fn default() -> Self {
        Self::with_validation_timeout(VALIDATION_TIMEOUT)
    }
}

impl GraphActions {
    /// Graph actions whose validators fail once they run longer than `timeout`.
    #[must_use]
    pub fn with_validation_timeout(timeout: Duration) -> Self {
        Self(Mutex::default(), timeout)
    }

    /// Require affected components' managed environments and coordinated operations to be stopped.
    /// # Errors
    /// Fails while a coordinated action is active or an environment owns an affected session.
    pub fn with_maintenance_guard<T>(
        &self,
        session_ids: &[String],
        component_ids: &[String],
        apply: impl FnOnce() -> Result<T>,
    ) -> Result<T> {
        let state = self.0.lock().unwrap();
        ensure!(
            state.active.is_empty() && !state.stopping,
            "Stop graph actions before changing component folders or removing components"
        );
        ensure!(
            !state
                .environments
                .values()
                .flatten()
                .any(|run| session_ids.contains(&run.id)),
            "Stop managed environments before changing component folders or removing components"
        );
        ensure!(
            !state
                .environment_components
                .values()
                .flatten()
                .any(|id| component_ids.contains(id)),
            "Stop managed environments before changing their component scope"
        );
        apply()
    }

    /// The project generation; a bulk stop bumps it. Callers read it
    /// before doing slow work so a project switch in between is detected.
    ///
    /// # Panics
    /// Panics if the internal lock is poisoned.
    #[must_use]
    pub fn epoch(&self) -> u64 {
        self.0.lock().unwrap().epoch
    }

    /// Run a planned action: start a group's development terminals stage by
    /// stage, waiting for readiness, or run validators one at a time. A failed
    /// start stops what this attempt launched. A stopped validation returns the
    /// results so far (see [`Self::cancel_validation`]).
    ///
    /// # Errors
    /// Fails if the project changed since `epoch`, another action is running,
    /// the plan no longer builds, a terminal can't start, or (for a group) a
    /// task exits, times out on readiness or is cancelled before it's ready.
    ///
    /// # Panics
    /// Panics if an internal lock is poisoned.
    pub fn execute(
        &self,
        project: &Project,
        plan: ActionPlan,
        epoch: u64,
        pty: &dyn Terminals,
    ) -> Result<ActionReport> {
        self.execute_as(project, plan, epoch, pty, &Starter::default())
    }

    /// [`Self::execute`] for `starter`. Unless worktrees run in parallel
    /// (`Project.instances.parallelSafe`), an environment start first stops every
    /// environment of the project running in another checkout, since they share
    /// containers and ports: the stack moves here. An agent's start refuses to move a
    /// stack the person started.
    ///
    /// # Errors
    /// As [`Self::execute`], and when an agent would move the person's stack or the
    /// other checkout's environment doesn't finish stopping.
    ///
    /// # Panics
    /// Panics if an internal lock is poisoned.
    #[allow(clippy::too_many_lines)]
    pub fn execute_as(
        &self,
        project: &Project,
        plan: ActionPlan,
        epoch: u64,
        pty: &dyn Terminals,
        starter: &Starter,
    ) -> Result<ActionReport> {
        // Rebuild against the current map; callers may have edited it since previewing.
        let plan = ActionPlan::build(
            project,
            &plan.project_id,
            plan.request,
            plan.task.as_deref(),
        )?;
        // Resolve every launch before running any commands.
        let stages = plan.specs(project)?;
        let (key, environment, timeout) = match &plan.request {
            ActionRequest::StartGroup { group_id } => {
                let group = project.groups.iter().find(|g| &g.id == group_id).unwrap();
                let environment = environment_key(&plan.project_id, group_id, plan.task.as_deref());
                (
                    format!("group:{environment}"),
                    Some(environment),
                    Duration::from_secs(group.readiness_timeout_seconds),
                )
            }
            ActionRequest::ValidateAffected { component_id } => {
                (format!("validation:{component_id}"), None, Duration::ZERO)
            }
            ActionRequest::ValidateSelected { .. } => {
                ("validation:selected".into(), None, Duration::ZERO)
            }
            ActionRequest::ValidateChanged { .. } => {
                ("validation:changed".into(), None, Duration::ZERO)
            }
        };
        let environment_components = match &plan.request {
            ActionRequest::StartGroup { group_id } => project
                .groups
                .iter()
                .find(|g| &g.id == group_id)
                .unwrap()
                .component_ids
                .clone(),
            _ => vec![],
        };
        let cancelled = Arc::new(AtomicBool::new(false));
        let project_id = plan.project_id.clone();
        let here = plan.task.clone();
        // Another checkout's environment of this project, which a start here replaces. The
        // project folder is one checkout, whether started as main or as the task open there.
        let elsewhere = |key: &str, theirs: &Starter| {
            environment_of(key).is_some_and(|(p, _, t)| p == project_id && t != here)
                && !theirs.same_folder(starter)
        };
        let (others, moving) = {
            let mut state = self.0.lock().unwrap();
            ensure!(
                state.epoch == epoch,
                "Project changed before action started"
            );
            let lane = Lane::of(project, plan.task.as_deref());
            ensure!(
                !state.stopping,
                "{ENVIRONMENT_STOPPING}; retry when it has stopped"
            );
            if let Some(other) = state.active.iter().find(|a| a.lane.conflicts(&lane)) {
                let checkout = other
                    .task
                    .as_deref()
                    .map_or_else(|| "the main checkout".into(), |t| format!("task {t}"));
                if lane == Lane::Project {
                    anyhow::bail!(
                        "{ACTION_RUNNING} running in {checkout}. This \
                         project runs them one at a time because run & test detection hasn't \
                         found parallel instances safe; retry when it finishes"
                    );
                }
                anyhow::bail!(
                    "{ACTION_RUNNING} still running in {checkout}; \
                     retry when it finishes"
                );
            }
            if environment.is_none() {
                for id in &plan.sessions {
                    ensure!(
                        !pty.is_running(id),
                        "Validation terminal {id} is already running"
                    );
                }
            }
            // Every environment registered elsewhere, which this start stops first (exited
            // ones too, so their stop commands run), and those of them still running.
            let others: HashSet<String> = if environment.is_some() && lane == Lane::Project {
                state
                    .environments
                    .keys()
                    .chain(state.environment_components.keys())
                    .filter(|k| elsewhere(k, &state.starters.get(*k).cloned().unwrap_or_default()))
                    .cloned()
                    .collect()
            } else {
                HashSet::new()
            };
            let mut moving: Vec<(String, Starter)> = state
                .environments
                .iter()
                .filter(|(k, runs)| {
                    others.contains(*k) && runs.iter().any(|r| pty.is_running(&r.id))
                })
                .map(|(k, _)| {
                    (
                        k.clone(),
                        state.starters.get(k).cloned().unwrap_or_default(),
                    )
                })
                .collect();
            moving.sort_by(|a, b| a.0.cmp(&b.0));
            if starter.by == StartedBy::Agent
                && let Some(refusal) = move_refusal(project, &moving, pty)
            {
                bail!(refusal);
            }
            // Registered before stopping the others, so no other start slips in between.
            state.active.push(Active {
                key,
                cancelled: cancelled.clone(),
                sessions: plan.sessions.clone(),
                lane,
                task: plan.task.clone(),
            });
            (others, moving)
        };
        let moved = moved_message(project, &moving, &environment);
        // Whether the start got as far as stopping the others, for its error.
        let mut stopped_others = None;
        let mut launched = Vec::new();
        let mut acquired = Vec::new();
        let mut participating = Vec::new();
        // "Component › Terminal" for each participating run, for failure messages.
        let mut labels = HashMap::new();
        // When this start last spawned a Development terminal, for the early-exit grace.
        let mut last_launch = None;
        let mut result = (|| {
            // After the refusal and lane checks, and before the others' stop commands, which
            // may need the runtime too.
            let runtime = pty.prepare(&plan.commands(project));
            if !others.is_empty() {
                let deadline = Instant::now() + crate::pty::STOP_COMMAND_GRACE;
                stopped_others = Some(false);
                self.stop_environments(epoch, pty, deadline, |k, _| others.contains(k))?;
                stopped_others = Some(true);
            }
            let mut results = Vec::new();
            for stage in stages {
                let mut waits = Vec::new();
                for launch in stage {
                    let spec = &launch.spec;
                    if environment.is_none() && cancelled.load(Ordering::SeqCst) {
                        // Stopped by the user: report what's left as not run.
                        // A project reset changes the epoch and fails instead.
                        ensure!(self.epoch() == epoch, "Graph action cancelled");
                        results.push(TaskResult {
                            session_id: spec.id.clone(),
                            outcome: TaskOutcome::Cancelled,
                            exit_code: None,
                            message: None,
                        });
                        continue;
                    }
                    check_cancelled(&cancelled)?;
                    check_environment_running(pty, &participating, &labels)?;
                    let id = spec.id.clone();
                    let ready = spec.ready_when.trim().to_string();
                    let session = id.clone();
                    let launched_run = loop {
                        // Stop/reset cannot interleave between spawning and recording ownership.
                        let mut state = self.0.lock().unwrap();
                        if cancelled.load(Ordering::SeqCst) {
                            // A stopped validation keeps its report, as above.
                            if environment.is_none() && state.epoch == epoch {
                                break None;
                            }
                            bail!("Graph action cancelled");
                        }
                        if state.stopping {
                            drop(state);
                            std::thread::sleep(Duration::from_millis(20));
                            continue;
                        }
                        let existing = pty.snapshot(&id).filter(|s| s.running);
                        let reused = existing.is_some();
                        if let Some(snapshot) = &existing {
                            ensure!(
                                environment.is_some(),
                                "Validation terminal {id} is already running"
                            );
                            ensure!(!snapshot.status.stopped, "Terminal {id} is still stopping");
                            ensure!(
                                pty.launch_matches(spec),
                                "Terminal {id} configuration changed; restart it before starting this environment"
                            );
                            pty.refresh_stop_command(spec);
                        } else {
                            pty.launch(Launch {
                                spec: spec.clone(),
                                component_id: launch.component_id.clone(),
                                terminal: launch.terminal.clone(),
                                task: launch.task.clone(),
                            })?;
                        }
                        let snapshot = pty
                            .snapshot(&id)
                            .ok_or_else(|| anyhow!("No snapshot for {id}"))?;
                        if let Some(existing) = existing {
                            ensure!(
                                existing.generation == snapshot.generation,
                                "Terminal {id} was restarted during startup"
                            );
                        }
                        let run = Run {
                            id,
                            generation: snapshot.generation,
                        };
                        if !reused {
                            launched.push(run.clone());
                        }
                        if let Some(group) = &environment {
                            let managed = !reused
                                || state.environments.values().any(|runs| runs.contains(&run));
                            if managed {
                                let runs = state.environments.entry(group.clone()).or_default();
                                if !runs.contains(&run) {
                                    runs.push(run.clone());
                                    acquired.push(run.clone());
                                }
                            }
                        }
                        break Some((run, reused));
                    };
                    let Some((run, reused)) = launched_run else {
                        results.push(TaskResult {
                            session_id: session,
                            outcome: TaskOutcome::Cancelled,
                            exit_code: None,
                            message: None,
                        });
                        continue;
                    };
                    if environment.is_some() {
                        let label = format!(
                            "{} › {}",
                            project
                                .component(&launch.component_id)
                                .map_or(launch.component_id.as_str(), |c| c.name.as_str()),
                            launch.terminal.name
                        );
                        labels.insert(run.id.clone(), label.clone());
                        // Readiness text gates a terminal that has it; the grace is for
                        // those without.
                        if !reused && ready.is_empty() {
                            last_launch = Some(Instant::now());
                        }
                        participating.push(run.clone());
                        results.push(TaskResult {
                            session_id: run.id.clone(),
                            outcome: if reused {
                                TaskOutcome::Reused
                            } else {
                                TaskOutcome::Started
                            },
                            exit_code: None,
                            message: None,
                        });
                        waits.push((
                            run,
                            ready,
                            label,
                            !launch.terminal.stop_command.trim().is_empty(),
                        ));
                    } else {
                        let deadline = Instant::now() + self.1;
                        let mut message = None;
                        let (outcome, exit_code) =
                            match wait_for_exit(pty, &run, &cancelled, deadline)? {
                                Exit::Code(0) => (TaskOutcome::Passed, Some(0)),
                                Exit::Code(code) => (TaskOutcome::Failed, Some(code)),
                                Exit::Stopped => (TaskOutcome::Stopped, None),
                                Exit::Cancelled => {
                                    ensure!(self.epoch() == epoch, "Graph action cancelled");
                                    pty.stop_generation(&run.id, run.generation)?;
                                    (TaskOutcome::Stopped, None)
                                }
                                Exit::TimedOut => {
                                    // A hung validator fails; the others still run.
                                    pty.stop_generation(&run.id, run.generation)?;
                                    message = Some(timed_out_message(self.1));
                                    (TaskOutcome::Failed, None)
                                }
                            };
                        results.push(TaskResult {
                            session_id: run.id,
                            outcome,
                            exit_code,
                            message,
                        });
                    }
                }
                if environment.is_some() {
                    let deadline = Instant::now() + timeout;
                    for (run, ready, name, stops) in &waits {
                        wait_for_readiness(
                            pty,
                            (run, name, *stops),
                            ready,
                            deadline,
                            &cancelled,
                            (&participating, &labels),
                        )?;
                    }
                }
            }
            if environment.is_some() {
                // A terminal without readiness text would pass as soon as it spawns; one
                // that fails at once (a bad command, a script that exits early) fails the
                // start instead.
                if let Some(at) = last_launch {
                    while at.elapsed() < EARLY_EXIT_GRACE {
                        check_cancelled(&cancelled)?;
                        check_environment_running(pty, &participating, &labels)?;
                        std::thread::sleep(Duration::from_millis(50));
                    }
                }
                check_cancelled(&cancelled)?;
                check_environment_running(pty, &participating, &labels)?;
            }
            Ok(ActionReport {
                plan,
                results,
                moved,
                runtime,
            })
        })();
        if result.is_err() {
            let rollback = {
                let mut state = self.0.lock().unwrap();
                if let Some(group) = &environment
                    && let Some(runs) = state.environments.get_mut(group)
                {
                    runs.retain(|run| !acquired.contains(run));
                }
                let mut rollback = launched.clone();
                // A different group may have stopped while this one was starting.
                // Release reused sessions too if this attempt was their last owner.
                rollback.extend(
                    acquired
                        .iter()
                        .filter(|run| {
                            !launched.contains(run)
                                && !state.environments.values().any(|runs| runs.contains(run))
                        })
                        .cloned(),
                );
                rollback
            };
            let mut failures = Vec::new();
            // Dependents first, each stop command then its hang-up, within one grace.
            let deadline = Instant::now() + crate::pty::STOP_COMMAND_GRACE;
            for run in rollback.iter().rev() {
                if let Err(error) = pty.stop_generation_until(&run.id, run.generation, deadline) {
                    failures.push(error.to_string());
                    // Preserve a retryable owner when cleanup did not finish.
                    let mut state = self.0.lock().unwrap();
                    if state.epoch == epoch
                        && let Some(group) = &environment
                    {
                        state
                            .environments
                            .entry(group.clone())
                            .or_default()
                            .push(run.clone());
                    }
                }
            }
            if !failures.is_empty() {
                result = Err(anyhow!(
                    "{}; rollback incomplete: {}",
                    result.unwrap_err(),
                    failures.join("; ")
                ));
            }
        }
        {
            let mut state = self.0.lock().unwrap();
            if state.epoch == epoch
                && let Some(group) = &environment
                && state
                    .environments
                    .get(group)
                    .is_some_and(|runs| !runs.is_empty())
            {
                let scope = state
                    .environment_components
                    .entry(group.clone())
                    .or_default();
                for id in environment_components {
                    if !scope.contains(&id) {
                        scope.push(id);
                    }
                }
                // The person's start keeps the stack theirs, even when an agent reuses it.
                let recorded = state
                    .starters
                    .entry(group.clone())
                    .or_insert_with(|| starter.clone());
                if starter.by == StartedBy::User {
                    recorded.by = StartedBy::User;
                    recorded.agent.clear();
                }
                recorded.checkout.clone_from(&starter.checkout);
                if !starter.folder.is_empty() {
                    recorded.folder.clone_from(&starter.folder);
                }
            }
            state
                .active
                .retain(|a| !Arc::ptr_eq(&a.cancelled, &cancelled));
        }
        // A failed move leaves the stack running nowhere; say what it stopped.
        let list = moved_list(project, &moving);
        match (stopped_others, list) {
            (Some(true), Some(list)) => result.map_err(|e| {
                anyhow!("{e}. Stopped {list} before starting here, so it isn't running there now.")
            }),
            (Some(false), Some(list)) => {
                result.map_err(|e| anyhow!("{e}, while stopping {list} to move it here."))
            }
            _ => result,
        }
    }

    /// Cancel startup before stopping a session, only if its
    /// plan includes this session; individual validators keep their reports and continue.
    /// Established ownership and the project epoch are unchanged.
    ///
    /// # Panics
    /// Panics if the internal lock is poisoned.
    pub fn with_session_stop_guard<T>(&self, id: &str, stop: impl FnOnce() -> T) -> T {
        let state = self.0.lock().unwrap();
        for active in state.active.iter().filter(|a| {
            a.key.starts_with("group:") && a.sessions.iter().any(|session| session == id)
        }) {
            active.cancelled.store(true, Ordering::SeqCst);
        }
        drop(state);
        stop()
    }

    /// Stop the running validation: the validator in progress is stopped,
    /// the rest are reported as cancelled. Returns whether one was running.
    ///
    /// # Panics
    /// Panics if the internal lock is poisoned.
    pub fn cancel_validation(&self) -> bool {
        self.cancel_validation_in(None)
    }

    /// [`Self::cancel_validation`] for one checkout (`Some(task)`, `Some(None)` for the main
    /// one): a parallel validation in another checkout keeps running, while a project-wide
    /// one is stopped from any checkout.
    ///
    /// # Panics
    /// Panics if the internal lock is poisoned.
    pub fn cancel_validation_in(&self, checkout: Option<Option<&str>>) -> bool {
        let state = self.0.lock().unwrap();
        let mut cancelled = false;
        for active in state.active.iter().filter(|a| {
            a.key.starts_with("validation:")
                && checkout.is_none_or(|task| a.lane == Lane::Project || a.task.as_deref() == task)
        }) {
            active.cancelled.store(true, Ordering::SeqCst);
            cancelled = true;
        }
        cancelled
    }

    /// Cancel in-flight startup and stop owned sessions in reverse startup order.
    ///
    /// # Errors
    /// Fails if the project changed since `epoch`, another environment is
    /// stopping, or a terminal doesn't finish stopping (it stays owned, so
    /// stopping again retries).
    ///
    /// # Panics
    /// Panics if the internal lock is poisoned.
    pub fn stop_group(
        &self,
        project_id: &str,
        group_id: &str,
        task: Option<&str>,
        epoch: u64,
        pty: &dyn Terminals,
    ) -> Result<GroupStop> {
        self.stop_group_in(project_id, group_id, task, "", epoch, pty)
    }

    /// [`Self::stop_group`] for the checkout in `folder` (empty when unknown): the project
    /// folder's environment stops whether it was started as main or as the task open there.
    /// Reports whether anything ran there and where else the stack still runs.
    ///
    /// # Errors
    /// As [`Self::stop_group`].
    ///
    /// # Panics
    /// Panics if the internal lock is poisoned.
    pub fn stop_group_in(
        &self,
        project_id: &str,
        group_id: &str,
        task: Option<&str>,
        folder: &str,
        epoch: u64,
        pty: &dyn Terminals,
    ) -> Result<GroupStop> {
        let key = environment_key(project_id, group_id, task);
        let this = Starter {
            folder: folder.into(),
            ..Starter::default()
        };
        let ours = |k: &str, theirs: &Starter| {
            k == key
                || (theirs.same_folder(&this)
                    && environment_of(k).is_some_and(|(p, g, _)| p == project_id && g == group_id))
        };
        let deadline = Instant::now() + crate::pty::STOP_COMMAND_GRACE;
        let stopped = self.stop_environments(epoch, pty, deadline, ours)?;
        let state = self.0.lock().unwrap();
        let mut running_in: Vec<String> = state
            .environments
            .iter()
            .filter(|(_, runs)| runs.iter().any(|r| pty.is_running(&r.id)))
            .filter_map(|(k, _)| {
                let (p, g, t) = environment_of(k)?;
                let theirs = state.starters.get(k).cloned().unwrap_or_default();
                (p == project_id && g == group_id && !ours(k, &theirs))
                    .then(|| theirs.checkout_name(t.as_deref()))
            })
            .collect();
        running_in.sort();
        running_in.dedup();
        Ok(GroupStop {
            stopped: !stopped.is_empty(),
            running_in,
        })
    }

    /// Release the environment ownership of `runs` of session `id` once the person stopped
    /// that terminal directly (its stop command ran): an environment left with no runs no
    /// longer holds its components, so their scope can change again.
    ///
    /// # Panics
    /// Panics if the internal lock is poisoned.
    pub fn release_stopped(&self, runs: &[(String, u64)]) {
        let mut state = self.0.lock().unwrap();
        let mut emptied = Vec::new();
        for (key, owned) in &mut state.environments {
            let before = owned.len();
            owned.retain(|r| {
                !runs
                    .iter()
                    .any(|(id, generation)| *id == r.id && *generation == r.generation)
            });
            if owned.is_empty() && before > 0 {
                emptied.push(key.clone());
            }
        }
        for key in emptied {
            // A start still running for it settles its own scope.
            if state
                .active
                .iter()
                .any(|a| a.key.strip_prefix("group:") == Some(key.as_str()))
            {
                continue;
            }
            state.environments.remove(&key);
            state.environment_components.remove(&key);
            state.starters.remove(&key);
        }
    }

    /// Stop every environment started in `task`'s worktree, including those of groups
    /// no longer on the map, before the task goes away. Their stop commands end by
    /// `deadline`, which the caller shares with the task's other terminals.
    ///
    /// # Errors
    /// As [`GraphActions::stop_group`].
    ///
    /// # Panics
    /// Panics if the internal lock is poisoned.
    pub fn stop_task(
        &self,
        project_id: &str,
        task: &str,
        epoch: u64,
        pty: &dyn Terminals,
        deadline: Instant,
    ) -> Result<()> {
        self.stop_environments(epoch, pty, deadline, |key, _| {
            environment_of(key)
                .is_some_and(|(p, _, t)| p == project_id && t.as_deref() == Some(task))
        })
        .map(drop)
    }

    /// Stop the environments `matches` picks (by key and starter). Returns those that had a
    /// terminal running.
    fn stop_environments(
        &self,
        epoch: u64,
        pty: &dyn Terminals,
        deadline: Instant,
        matches: impl Fn(&str, &Starter) -> bool,
    ) -> Result<Vec<String>> {
        let (stopping, running) = {
            let mut state = self.0.lock().unwrap();
            ensure!(state.epoch == epoch, "Project changed before stop started");
            ensure!(!state.stopping, "An environment is already stopping");
            let starter =
                |state: &State, k: &str| state.starters.get(k).cloned().unwrap_or_default();
            for active in state.active.iter().filter(|a| {
                a.key
                    .strip_prefix("group:")
                    .is_some_and(|k| matches(k, &starter(&state, k)))
            }) {
                active.cancelled.store(true, Ordering::SeqCst);
            }
            state.stopping = true;
            let mut keys: Vec<String> = state
                .environments
                .keys()
                .chain(state.environment_components.keys())
                .filter(|k| matches(k, &starter(&state, k)))
                .cloned()
                .collect();
            keys.sort();
            keys.dedup();
            let running: Vec<String> = keys
                .iter()
                .filter(|k| {
                    state
                        .environments
                        .get(*k)
                        .is_some_and(|runs| runs.iter().any(|r| pty.is_running(&r.id)))
                })
                .cloned()
                .collect();
            let mut stopping = Vec::new();
            for key in keys {
                let mut runs = state.environments.remove(&key).unwrap_or_default();
                runs.retain(|run| !state.environments.values().any(|other| other.contains(run)));
                stopping.push((key, runs));
            }
            (stopping, running)
        };
        let mut failures = Vec::new();
        let mut unfinished = Vec::new();
        // Dependents first, each stop command then its hang-up, so a dependency's stop
        // command never runs under a live dependent. They share one grace, so a stack stays
        // within the request's deadline however many stop commands it has.
        for (key, runs) in stopping {
            let mut left = Vec::new();
            for run in runs.iter().rev() {
                if let Err(error) = pty.stop_generation_until(&run.id, run.generation, deadline) {
                    failures.push(error.to_string());
                    left.push(run.clone());
                }
            }
            left.reverse();
            unfinished.push((key, left));
        }
        let mut state = self.0.lock().unwrap();
        if state.epoch == epoch {
            for (key, left) in unfinished {
                if left.is_empty() {
                    state.environment_components.remove(&key);
                    state.starters.remove(&key);
                } else {
                    state.environments.entry(key).or_default().extend(left);
                }
            }
        }
        state.stopping = false;
        ensure!(
            failures.is_empty(),
            "Environment did not finish stopping: {}",
            failures.join("; ")
        );
        Ok(running)
    }

    pub(crate) fn reset(&self) {
        self.0.lock().unwrap().reset();
    }
}

/// Why an agent's start may not move the environments it would stop elsewhere: the person
/// started one, or another agent that is still running did. A stack whose agent has ended
/// moves freely.
fn move_refusal(
    project: &Project,
    moving: &[(String, Starter)],
    pty: &dyn Terminals,
) -> Option<String> {
    // "Local stack is running in main": the stack moving may not be the one starting.
    let stack = |key: &str, theirs: &Starter| {
        let (_, group, task) = environment_of(key).unwrap_or_default();
        format!(
            "{} is running in {}",
            group_name(project, &group),
            theirs.checkout_name(task.as_deref())
        )
    };
    if let Some((key, theirs)) = moving.iter().find(|(_, s)| s.by == StartedBy::User) {
        return Some(format!(
            "{} for the user. Ask them before moving it.",
            stack(key, theirs)
        ));
    }
    let (key, theirs) = moving
        .iter()
        .find(|(_, s)| s.agent.is_empty() || pty.is_running(&s.agent))?;
    Some(format!(
        "{} for another agent. Ask the user to stop it there or move it; agents don't stop \
         each other's environments.",
        stack(key, theirs)
    ))
}

/// "Local stack in main and API in a", for the environments a start stops elsewhere.
fn moved_list(project: &Project, moving: &[(String, Starter)]) -> Option<String> {
    let mut stopped: Vec<String> = Vec::new();
    for (key, starter) in moving {
        let Some((_, group, task)) = environment_of(key) else {
            continue;
        };
        let line = format!(
            "{} in {}",
            group_name(project, &group),
            starter.checkout_name(task.as_deref())
        );
        if !stopped.contains(&line) {
            stopped.push(line);
        }
    }
    (!stopped.is_empty()).then(|| stopped.join(" and "))
}

fn group_name(project: &Project, group: &str) -> String {
    project
        .groups
        .iter()
        .find(|g| g.id == group)
        .map_or_else(|| group.to_string(), |g| g.name.clone())
}

/// "Stopped Local stack in main and started it here.", for the environments a start
/// stopped in other checkouts.
fn moved_message(
    project: &Project,
    moving: &[(String, Starter)],
    environment: &Option<String>,
) -> Option<String> {
    let stopped = moved_list(project, moving)?;
    let this = environment
        .as_deref()
        .and_then(environment_of)
        .map(|(_, group, _)| group)
        .unwrap_or_default();
    let started = if moving
        .iter()
        .filter_map(|(key, _)| environment_of(key))
        .all(|(_, group, _)| group == this)
    {
        "it".to_string()
    } else {
        group_name(project, &this)
    };
    Some(format!("Stopped {stopped} and started {started} here."))
}

fn check_cancelled(cancelled: &AtomicBool) -> Result<()> {
    ensure!(!cancelled.load(Ordering::SeqCst), "Graph action cancelled");
    Ok(())
}

fn snapshot_run(pty: &dyn Terminals, run: &Run) -> Result<Snapshot> {
    let snapshot = pty
        .snapshot(&run.id)
        .ok_or_else(|| anyhow!("Session {} disappeared", run.id))?;
    ensure!(
        snapshot.generation == run.generation,
        "Session {} was restarted",
        run.id
    );
    ensure!(!snapshot.status.stopped, "Session {} was stopped", run.id);
    Ok(snapshot)
}

fn wait_for_exit(
    pty: &dyn Terminals,
    run: &Run,
    cancelled: &AtomicBool,
    deadline: Instant,
) -> Result<Exit> {
    loop {
        if cancelled.load(Ordering::SeqCst) {
            return Ok(Exit::Cancelled);
        }
        let snapshot = pty
            .snapshot(&run.id)
            .ok_or_else(|| anyhow!("Session {} disappeared", run.id))?;
        ensure!(
            snapshot.generation == run.generation,
            "Session {} was restarted",
            run.id
        );
        // A validator the user stopped doesn't fail the others.
        if snapshot.status.stopped {
            return Ok(Exit::Stopped);
        }
        if !snapshot.running {
            return Ok(Exit::Code(snapshot.exit_code.unwrap_or(-1)));
        }
        if Instant::now() >= deadline {
            return Ok(Exit::TimedOut);
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// How long a start keeps watching its Development terminals after it last spawned one
/// without readiness text, so one that fails at once fails the start instead of passing.
const EARLY_EXIT_GRACE: Duration = if cfg!(test) {
    Duration::from_millis(300)
} else {
    Duration::from_secs(3)
};

fn check_environment_running(
    pty: &dyn Terminals,
    runs: &[Run],
    labels: &HashMap<String, String>,
) -> Result<()> {
    for run in runs {
        let snapshot = snapshot_run(pty, run)?;
        if failed(&snapshot) {
            bail!(exited_message(
                pty,
                run,
                labels.get(&run.id).map_or(run.id.as_str(), String::as_str),
                &snapshot
            ));
        }
    }
    Ok(())
}

/// Whether a Development terminal has failed: it exited with an error. One that
/// finished cleanly (a build-install-launch command, or `docker compose up -d --wait`
/// and a marker) did its work.
fn failed(snapshot: &Snapshot) -> bool {
    !snapshot.running && snapshot.exit_code != Some(0)
}

/// How much of a failed Development terminal's output [`Terminals::output`] needs to
/// find its last line.
pub const START_FAILURE_OUTPUT: usize = 64 * 1024;

/// Why a Development terminal failed the start: its name, exit code and the terminal's
/// last line, so a silent failure says so. That line may come from the login shell's
/// own startup when the command printed nothing.
fn exited_message(pty: &dyn Terminals, run: &Run, label: &str, snapshot: &Snapshot) -> String {
    let code = snapshot
        .exit_code
        .map_or_else(String::new, |code| format!(" with code {code}"));
    let data = pty
        .output(&run.id)
        .filter(|output| output.generation == run.generation)
        .map(|output| output.data)
        .unwrap_or_default();
    let printed = crate::pty::last_line(&data).map_or_else(
        || "it printed nothing".to_string(),
        |line| format!("its terminal's last line: {line}"),
    );
    format!("{label} exited before startup completed{code}; {printed}")
}

fn wait_for_readiness(
    pty: &dyn Terminals,
    (run, name, has_stop_command): (&Run, &str, bool),
    ready: &str,
    deadline: Instant,
    cancelled: &AtomicBool,
    (participating, labels): (&[Run], &HashMap<String, String>),
) -> Result<()> {
    loop {
        check_cancelled(cancelled)?;
        check_environment_running(pty, participating, labels)?;
        let snapshot = snapshot_run(pty, run)?;
        // Empty means no configured readiness gate; do not infer one from URLs.
        let reported = ready.is_empty() || snapshot.status.ready;
        if failed(&snapshot) || (!snapshot.running && !reported) {
            let message = exited_message(pty, run, name, &snapshot);
            if snapshot.exit_code == Some(0) {
                bail!("{message}. It finished without printing: {ready}");
            }
            bail!(message);
        }
        if reported {
            return Ok(());
        }
        if Instant::now() >= deadline {
            // A service left running by an earlier stop doesn't print its startup output again.
            let hint = if has_stop_command {
                ""
            } else {
                ". If the service may still be running from an earlier start, it won't print \
                 its startup output again: give the terminal a stop command so Stop really \
                 stops it, or a command that reports readiness on every start (for example \
                 `docker compose up -d --wait <service> && echo '<service> ready' && docker \
                 compose logs -f --since 1s <service>`, with `<service> ready` as its \
                 readiness text)"
            };
            bail!("Timed out waiting for {name} to report: {ready}{hint}");
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

#[cfg(test)]
mod lane_tests {
    use super::*;

    fn project(parallel: bool) -> Project {
        let mut p: Project = serde_json::from_value(serde_json::json!({
            "schemaVersion": 5, "name": "p", "root": "/tmp/p", "components": [], "links": []
        }))
        .unwrap();
        p.instances = Some(crate::model::Instances {
            parallel_safe: parallel,
            ..Default::default()
        });
        p
    }

    #[test]
    fn busy_refusals_keep_the_text_auto_waits_on() {
        // Pinned beside `ACTION_BUSY` in `types.ts`.
        assert_eq!(ACTION_RUNNING, "Another environment start or validation is");
        assert_eq!(ENVIRONMENT_STOPPING, "An environment is still stopping");
    }

    #[test]
    fn parallel_safe_projects_lock_per_checkout() {
        let serial = Lane::of(&project(false), Some("a"));
        assert_eq!(serial, Lane::Project);
        assert!(serial.conflicts(&Lane::Checkout(Some("b".into()))));
        let a = Lane::of(&project(true), Some("a"));
        let main = Lane::of(&project(true), None);
        assert_eq!(main, Lane::Checkout(None));
        assert!(!a.conflicts(&main));
        assert!(!a.conflicts(&Lane::Checkout(Some("b".into()))));
        assert!(a.conflicts(&Lane::Checkout(Some("a".into()))));
        assert!(a.conflicts(&Lane::Project));
        let mut legacy = project(true);
        legacy.instances = None;
        assert_eq!(Lane::of(&legacy, Some("a")), Lane::Project);
    }

    #[test]
    fn cancelling_a_checkout_leaves_other_parallel_validations_running() {
        let actions = GraphActions::default();
        let active = |task: Option<&str>, lane: Lane| Active {
            key: "validation:selected".into(),
            cancelled: Arc::default(),
            sessions: vec![],
            lane,
            task: task.map(Into::into),
        };
        {
            let mut state = actions.0.lock().unwrap();
            state
                .active
                .push(active(Some("a"), Lane::Checkout(Some("a".into()))));
            state.active.push(active(None, Lane::Checkout(None)));
        }
        assert!(actions.cancel_validation_in(Some(Some("a"))));
        {
            let state = actions.0.lock().unwrap();
            assert!(state.active[0].cancelled.load(Ordering::SeqCst));
            assert!(!state.active[1].cancelled.load(Ordering::SeqCst));
        }
        assert!(!actions.cancel_validation_in(Some(Some("b"))));
        // A project-wide run stops from any checkout.
        actions.0.lock().unwrap().active = vec![active(Some("a"), Lane::Project)];
        assert!(actions.cancel_validation_in(Some(None)));
        assert!(actions.cancel_validation());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::TerminalKind;
    use serde_json::json;

    fn project() -> Project {
        serde_json::from_value(json!({
            "name": "shop", "root": "/tmp",
            "components": [
                {"id":"web","name":"Web","path":".","terminals":[
                    {"id":"dev","name":"Dev","kind":"task","command":"sleep 30","action":"development"},
                    {"id":"check","name":"Check","kind":"task","command":"exit 0","action":"validation"}
                ]},
                {"id":"api","name":"API","path":".","terminals":[
                    {"id":"dev","name":"Dev","kind":"task","command":"printf 'ready\\n'; sleep 30","readyWhen":"READY","action":"development"},
                    {"id":"check","name":"Check","kind":"task","command":"exit 3","action":"validation"}
                ]},
                {"id":"lib","name":"Library","path":".","terminals":[]}
            ],
            "links": [
                {"id":"web-api","source":"web","target":"api"},
                {"id":"api-lib","source":"api","target":"lib"},
                {"id":"web-lib","source":"web","target":"lib"}
            ],
            "groups":[{"id":"dev","name":"Development","componentIds":["web","api","lib"],"orderedStartup":true}]
        })).unwrap()
    }

    fn build(project: &Project, request: ActionRequest) -> Result<ActionPlan> {
        ActionPlan::build(project, "p", request, None)
    }

    /// The session id of a terminal of the test project `"p"`.
    fn sid(component: &str, terminal: &str) -> String {
        task_session_id("p", component, terminal, None)
    }

    fn start() -> ActionRequest {
        ActionRequest::StartGroup {
            group_id: "dev".into(),
        }
    }

    #[test]
    fn individual_stop_preserves_ownership_and_bulk_reset_clears_it() {
        let actions = Arc::new(GraphActions::default());
        actions.0.lock().unwrap().environments.insert(
            "established".into(),
            vec![Run {
                id: "running".into(),
                generation: 1,
            }],
        );
        actions.with_session_stop_guard("running", || {
            assert!(actions.0.try_lock().is_ok());
        });
        assert!(
            actions
                .0
                .lock()
                .unwrap()
                .environments
                .contains_key("established")
        );
        actions.reset();
        assert!(actions.0.lock().unwrap().environments.is_empty());
    }

    #[test]
    fn maintenance_also_guards_managed_group_members_without_terminals() {
        let actions = GraphActions::default();
        actions.0.lock().unwrap().environment_components.insert(
            environment_key("p", "dev", None),
            vec!["no-terminal-library".into()],
        );
        assert!(
            actions
                .with_maintenance_guard(&[], &["no-terminal-library".into()], || Ok(()))
                .is_err()
        );
        assert!(
            actions
                .with_maintenance_guard(&[], &["unrelated".into()], || Ok(()))
                .is_ok()
        );
        actions.reset();
        assert!(
            actions
                .with_maintenance_guard(&[], &["no-terminal-library".into()], || Ok(()))
                .is_ok()
        );
    }

    #[test]
    fn a_validation_missing_validators_does_not_succeed() {
        let report = |request: serde_json::Value,
                      skipped: &[&str],
                      outcome: &str|
         -> ActionReport {
            serde_json::from_value(serde_json::json!({
                "plan": {"projectId":"p","task":null,"request":request,"stages":[],"skipped":skipped,"sessions":["s"]},
                "results": [{"sessionId":"s","outcome":outcome,"exitCode":null}],
            }))
            .unwrap()
        };
        let validate = serde_json::json!({"kind":"validateAffected","componentId":"web"});
        let start = serde_json::json!({"kind":"startGroup","groupId":"dev"});
        assert!(report(validate.clone(), &[], "passed").succeeded());
        assert!(!report(validate.clone(), &["lib"], "passed").succeeded());
        assert!(!report(validate.clone(), &["lib"], "passed").failed());
        assert!(report(validate.clone(), &[], "failed").failed());
        assert!(!report(validate, &[], "failed").succeeded());
        assert!(report(start.clone(), &[], "reused").succeeded());
        assert!(!report(start, &[], "stopped").succeeded());
    }

    #[test]
    fn stopping_a_task_stops_its_environments_even_for_groups_off_the_map() {
        struct Recording(Mutex<Vec<String>>);
        impl Terminals for Recording {
            fn snapshot(&self, _: &str) -> Option<Snapshot> {
                None
            }
            fn is_running(&self, _: &str) -> bool {
                false
            }
            fn launch_matches(&self, _: &SessionSpec) -> bool {
                false
            }
            fn launch(&self, _: Launch) -> Result<()> {
                Ok(())
            }
            fn stop_generation(&self, id: &str, _: u64) -> Result<()> {
                self.0.lock().unwrap().push(id.into());
                Ok(())
            }
        }
        let actions = GraphActions::default();
        let run = |id: &str| {
            vec![Run {
                id: id.into(),
                generation: 1,
            }]
        };
        {
            let mut state = actions.0.lock().unwrap();
            state
                .environments
                .insert(environment_key("p", "removed", Some("t1")), run("a"));
            state
                .environments
                .insert(environment_key("p", "dev", Some("t1")), run("b"));
            state
                .environments
                .insert(environment_key("p", "dev", Some("t2")), run("c"));
            state
                .environments
                .insert(environment_key("p", "dev", None), run("d"));
            state
                .environments
                .insert(environment_key("q", "dev", Some("t1")), run("e"));
        }
        let terminals = Recording(Mutex::default());
        actions
            .stop_task(
                "p",
                "t1",
                actions.epoch(),
                &terminals,
                Instant::now() + crate::pty::STOP_COMMAND_GRACE,
            )
            .unwrap();
        let mut stopped = terminals.0.into_inner().unwrap();
        stopped.sort();
        assert_eq!(stopped, ["a", "b"]);
        assert_eq!(actions.0.lock().unwrap().environments.len(), 3);
    }

    #[test]
    fn maintenance_requires_releasing_environment_ownership_even_after_exit() {
        let actions = GraphActions::default();
        actions.0.lock().unwrap().environments.insert(
            environment_key("p", "dev", None),
            vec![Run {
                id: "owned-session".into(),
                generation: 9,
            }],
        );
        assert!(
            actions
                .with_maintenance_guard(&["owned-session".into()], &[], || Ok(()))
                .is_err()
        );
        assert!(
            actions
                .with_maintenance_guard(&["other-session".into()], &[], || Ok(()))
                .is_ok()
        );
        actions.0.lock().unwrap().environments.clear();
        assert!(
            actions
                .with_maintenance_guard(&["owned-session".into()], &[], || Ok(()))
                .is_ok()
        );
    }

    #[test]
    fn old_maps_default_to_manual_tasks_and_no_groups() {
        let p: Project = serde_json::from_value(json!({"name":"old","components":[{
            "id":"api","name":"API","path":".","terminals":[{
                "id":"dev","name":"Dev","kind":"task","command":"npm run dev"
            }]
        }]}))
        .unwrap();
        assert!(p.groups.is_empty());
        assert_eq!(p.components[0].terminals[0].action, None);
        assert!(build(&p, start()).is_err());
    }

    #[test]
    fn configuration_round_trips_and_rejects_invalid_members_and_roles() {
        let mut p = project();
        let encoded = serde_json::to_string(&p).unwrap();
        let decoded: Project = serde_json::from_str(&encoded).unwrap();
        assert_eq!(decoded.groups[0].readiness_timeout_seconds, 30);
        assert_eq!(
            decoded.components[0].terminals[0].action,
            Some(TerminalAction::Development)
        );
        p.groups[0].component_ids.push("missing".into());
        assert!(p.validate().is_err());
        p.groups[0].component_ids.pop();
        p.groups[0].component_ids.push("web".into());
        assert!(p.validate().is_err());
        p.groups[0].component_ids.pop();
        // A half-configured role only fails the action, never the whole map.
        p.components[0].terminals[0].kind = TerminalKind::Shell;
        assert!(p.validate().is_ok());
        assert!(build(&p, start()).is_err());
        p.components[0].terminals[0].kind = TerminalKind::Task;
        p.components[0].terminals[0].command.clear();
        assert!(p.validate().is_ok());
        let error = build(&p, start()).unwrap_err().to_string();
        assert!(
            error.contains("needs to be a task with a command"),
            "{error}"
        );
        p.components[0].terminals[0].command = "sleep 30".into();
        p.groups[0].readiness_timeout_seconds = 0;
        assert!(p.validate().is_ok());
        assert!(build(&p, start()).is_err());
    }

    #[test]
    fn task_plans_use_task_session_ids() {
        let plan = ActionPlan::build(&project(), "p", start(), Some("t1")).unwrap();
        assert_eq!(
            plan.sessions,
            [
                task_session_id("p", "api", "dev", Some("t1")),
                task_session_id("p", "web", "dev", Some("t1"))
            ]
        );
        assert_ne!(plan.sessions[0], sid("api", "dev"));
        assert_ne!(
            environment_key("p", "dev", Some("t1")),
            environment_key("p", "dev", None)
        );
        assert_ne!(
            environment_key("q", "dev", None),
            environment_key("p", "dev", None)
        );
        // Free-text group ids can't collide with another group's task environment.
        assert_ne!(
            environment_key("p", "dev@task-t1", None),
            environment_key("p", "dev", Some("t1"))
        );
        assert_eq!(
            environment_of(&environment_key("p", "dev", Some("t1"))),
            Some(("p".into(), "dev".into(), Some("t1".into())))
        );
    }

    #[test]
    fn startup_is_ordered_only_when_configured_and_stays_inside_group() {
        let mut p = project();
        let plan = build(&p, start()).unwrap();
        assert_eq!(plan.stages, [vec!["lib"], vec!["api"], vec!["web"]]);
        assert_eq!(plan.skipped, ["lib"]);
        p.groups[0].ordered_startup = false;
        assert_eq!(
            build(&p, start()).unwrap().stages,
            [vec!["web", "api", "lib"]]
        );
        p.groups[0].component_ids = vec!["web".into()];
        p.groups[0].ordered_startup = true;
        assert_eq!(build(&p, start()).unwrap().sessions, [sid("web", "dev")]);
    }

    #[test]
    fn ordering_cycles_fail_and_validation_deduplicates_diamonds_and_cycles() {
        let mut p = project();
        p.links.push(crate::Link {
            detection: None,
            id: "cycle".into(),
            source: "lib".into(),
            target: "web".into(),
            label: None,
        });
        assert!(
            build(&p, start())
                .unwrap_err()
                .to_string()
                .contains("cycle")
        );
        let plan = build(
            &p,
            ActionRequest::ValidateAffected {
                component_id: "lib".into(),
            },
        )
        .unwrap();
        assert_eq!(plan.sessions, [sid("api", "check"), sid("web", "check")]);
        assert_eq!(plan.skipped, ["lib"]);
        assert_eq!(plan.component_ids(), ["lib", "api", "web"]);
    }

    #[test]
    fn selected_validation_excludes_dependents_and_deduplicates() {
        let p = project();
        let plan = build(
            &p,
            ActionRequest::ValidateSelected {
                component_ids: vec!["api".into(), "api".into()],
            },
        )
        .unwrap();
        let mut external = p.clone();
        external
            .components
            .iter_mut()
            .find(|c| c.id == "api")
            .unwrap()
            .path = "/tmp/separate-validation-repo".into();
        let launches = plan.specs(&external).unwrap();
        assert_eq!(
            launches[0][0].spec.cwd,
            std::path::PathBuf::from("/tmp/separate-validation-repo")
        );
        assert_eq!(plan.component_ids(), ["api"]);
        assert_eq!(plan.sessions, [sid("api", "check")]);
        assert!(
            build(
                &p,
                ActionRequest::ValidateSelected {
                    component_ids: vec![]
                }
            )
            .is_err()
        );
        assert!(
            build(
                &p,
                ActionRequest::ValidateSelected {
                    component_ids: vec!["missing".into()]
                }
            )
            .is_err()
        );
    }

    #[test]
    fn changed_components_validate_shared_dependents_once() {
        let p = project();
        let plan = build(
            &p,
            ActionRequest::ValidateChanged {
                component_ids: vec!["api".into(), "lib".into(), "api".into()],
            },
        )
        .unwrap();
        assert_eq!(plan.component_ids(), ["api", "lib", "web"]);
        assert_eq!(plan.sessions, [sid("api", "check"), sid("web", "check")]);
        assert_eq!(plan.skipped, ["lib"]);
        let empty = build(
            &p,
            ActionRequest::ValidateChanged {
                component_ids: vec![],
            },
        )
        .unwrap();
        assert!(empty.sessions.is_empty());
        assert!(
            build(
                &p,
                ActionRequest::ValidateChanged {
                    component_ids: vec!["missing".into()]
                }
            )
            .is_err()
        );
    }

    #[cfg(unix)]
    mod execution {
        use super::*;
        use crate::pty::PtyManager;
        use crate::{EventSink, TerminalEvent};
        use std::sync::atomic::AtomicU64;
        struct Fixture {
            project: Project,
            pty: Arc<PtyManager>,
            actions: Arc<GraphActions>,
        }
        struct Silent;
        impl EventSink for Silent {
            fn emit(&self, _: TerminalEvent) {}
        }
        /// Graph actions over a local `PtyManager`, as the session service runs them.
        struct Local(Arc<PtyManager>);
        impl Terminals for Local {
            // Like the session service's: lifecycle only, output on request.
            fn snapshot(&self, id: &str) -> Option<Snapshot> {
                self.0.snapshot_with(id, 0)
            }
            fn output(&self, id: &str) -> Option<Snapshot> {
                self.0.snapshot_with(id, START_FAILURE_OUTPUT)
            }
            fn is_running(&self, id: &str) -> bool {
                self.0.is_running(id)
            }
            fn launch_matches(&self, spec: &SessionSpec) -> bool {
                self.0.launch_matches(spec)
            }
            fn launch(&self, launch: Launch) -> Result<()> {
                self.0.spawn_managed(launch.spec, Arc::new(Silent))
            }
            fn stop_generation(&self, id: &str, generation: u64) -> Result<()> {
                self.0.stop_generation(id, generation)
            }
            fn stop_generation_until(
                &self,
                id: &str,
                generation: u64,
                deadline: Instant,
            ) -> Result<()> {
                self.0.stop_generation_until(id, generation, deadline)
            }
            fn refresh_stop_command(&self, spec: &SessionSpec) {
                self.0.refresh_stop_command(spec);
            }
        }
        /// Inject a row Stop while group cleanup is in progress.
        struct RowStopDuringCleanup<'a> {
            local: Local,
            actions: &'a GraphActions,
            fail: bool,
        }
        impl Terminals for RowStopDuringCleanup<'_> {
            fn snapshot(&self, id: &str) -> Option<Snapshot> {
                self.local.snapshot(id)
            }
            fn output(&self, id: &str) -> Option<Snapshot> {
                self.local.output(id)
            }
            fn is_running(&self, id: &str) -> bool {
                self.local.is_running(id)
            }
            fn launch_matches(&self, spec: &SessionSpec) -> bool {
                self.local.launch_matches(spec)
            }
            fn launch(&self, launch: Launch) -> Result<()> {
                self.local.launch(launch)
            }
            fn stop_generation(&self, id: &str, generation: u64) -> Result<()> {
                self.actions.with_session_stop_guard(id, || {});
                if self.fail {
                    bail!("Injected cleanup failure");
                }
                self.local.stop_generation(id, generation)
            }
        }

        impl Fixture {
            fn new() -> Self {
                static NEXT: AtomicU64 = AtomicU64::new(0);
                let root = std::env::temp_dir().join(format!(
                    "patchbay-actions-{}-{}",
                    std::process::id(),
                    NEXT.fetch_add(1, Ordering::Relaxed)
                ));
                std::fs::create_dir_all(&root).unwrap();
                let mut project = project();
                project.root = root.canonicalize().unwrap().display().to_string();
                Self {
                    project,
                    pty: Arc::new(PtyManager::new()),
                    actions: Arc::new(GraphActions::default()),
                }
            }
            fn run(&self, request: ActionRequest) -> Result<ActionReport> {
                let plan = build(&self.project, request)?;
                self.actions.execute(
                    &self.project,
                    plan,
                    self.actions.epoch(),
                    &Local(self.pty.clone()),
                )
            }
            fn start_in_thread(&self) -> std::thread::JoinHandle<Result<ActionReport>> {
                let project = self.project.clone();
                let pty = self.pty.clone();
                let actions = self.actions.clone();
                let epoch = actions.epoch();
                std::thread::spawn(move || {
                    actions.execute(
                        &project,
                        build(&project, start())?,
                        epoch,
                        &Local(pty.clone()),
                    )
                })
            }
            /// Start the stack in `task`'s checkout (`None` for main) for `by`; an agent's
            /// session is "agent-<checkout>".
            fn start_in(&self, task: Option<&str>, by: StartedBy) -> Result<ActionReport> {
                let checkout = task.unwrap_or("main");
                self.start_as(
                    task,
                    &Starter {
                        by,
                        checkout: checkout.into(),
                        agent: if by == StartedBy::Agent {
                            format!("agent-{checkout}")
                        } else {
                            String::new()
                        },
                        folder: format!("/folders/{checkout}"),
                    },
                )
            }
            fn start_as(&self, task: Option<&str>, starter: &Starter) -> Result<ActionReport> {
                let plan = ActionPlan::build(&self.project, "p", start(), task)?;
                self.actions.execute_as(
                    &self.project,
                    plan,
                    self.actions.epoch(),
                    &Local(self.pty.clone()),
                    starter,
                )
            }
            /// Keep the agent of `checkout` running, as [`Self::start_in`] names it.
            fn agent_running(&self, checkout: &str) {
                let mut spec = self.manual("web", "check");
                spec.id = format!("agent-{checkout}");
                spec.command = "sleep 30".into();
                self.pty.spawn(spec, Arc::new(Silent)).unwrap();
            }
            /// Whether the stack's web terminal runs in `task`'s checkout.
            fn web_running(&self, task: Option<&str>) -> bool {
                self.pty
                    .is_running(&task_session_id("p", "web", "dev", task))
            }
            /// A manually started terminal's spec, under the id the service gives it.
            fn manual(&self, component: &str, terminal: &str) -> SessionSpec {
                let mut spec =
                    context::session_spec(&self.project, component, terminal, &AllowAll, &[])
                        .unwrap();
                spec.id = sid(component, terminal);
                spec
            }
            fn wait_running(&self, id: &str) {
                let deadline = Instant::now() + Duration::from_secs(5);
                while !self.pty.is_running(id) {
                    assert!(Instant::now() < deadline, "{id} never started");
                    std::thread::sleep(Duration::from_millis(10));
                }
            }
        }
        impl Drop for Fixture {
            fn drop(&mut self) {
                self.actions.reset();
                self.pty.reset();
                let _ = std::fs::remove_dir_all(&self.project.root);
            }
        }

        #[test]
        fn a_user_start_in_another_worktree_moves_the_stack_there() {
            let f = Fixture::new();
            f.start_in(None, StartedBy::User).unwrap();
            assert!(f.web_running(None));
            let report = f.start_in(Some("b"), StartedBy::User).unwrap();
            assert!(!f.web_running(None));
            assert!(!f.pty.is_running(&sid("api", "dev")));
            assert!(f.web_running(Some("b")));
            assert_eq!(
                report.moved.as_deref(),
                Some("Stopped Development in main and started it here.")
            );
            // Starting again where it runs moves nothing.
            assert_eq!(f.start_in(Some("b"), StartedBy::User).unwrap().moved, None);
        }

        #[test]
        fn an_agent_start_does_not_move_the_users_stack() {
            let f = Fixture::new();
            f.start_in(None, StartedBy::User).unwrap();
            let error = f.start_in(Some("b"), StartedBy::Agent).unwrap_err();
            assert_eq!(
                error.to_string(),
                "Development is running in main for the user. Ask them before moving it."
            );
            assert!(f.web_running(None));
            assert!(!f.web_running(Some("b")));
            // An agent reusing the person's stack where it runs keeps it theirs.
            f.start_in(None, StartedBy::Agent).unwrap();
            assert!(f.start_in(Some("b"), StartedBy::Agent).is_err());
        }

        #[test]
        fn an_agent_start_does_not_stop_a_running_agents_stack_in_another_worktree() {
            let f = Fixture::new();
            f.agent_running("a");
            f.start_in(Some("a"), StartedBy::Agent).unwrap();
            let error = f.start_in(Some("b"), StartedBy::Agent).unwrap_err();
            assert_eq!(
                error.to_string(),
                "Development is running in a for another agent. Ask the user to stop it there \
                 or move it; agents don't stop each other's environments."
            );
            assert!(f.web_running(Some("a")));
            assert!(!f.web_running(Some("b")));
            // The person can still move it.
            let report = f.start_in(Some("b"), StartedBy::User).unwrap();
            assert!(!f.web_running(Some("a")));
            assert_eq!(
                report.moved.as_deref(),
                Some("Stopped Development in a and started it here.")
            );
            f.pty.stop("agent-a");
        }

        #[test]
        fn an_agent_start_moves_a_stack_whose_agent_has_ended() {
            let f = Fixture::new();
            f.start_in(Some("a"), StartedBy::Agent).unwrap();
            let report = f.start_in(Some("b"), StartedBy::Agent).unwrap();
            assert!(!f.web_running(Some("a")));
            assert!(f.web_running(Some("b")));
            assert_eq!(
                report.moved.as_deref(),
                Some("Stopped Development in a and started it here.")
            );
        }

        #[test]
        fn the_project_folder_is_one_checkout_as_main_or_as_its_current_task() {
            let f = Fixture::new();
            let folder = |by, checkout: &str| Starter {
                by,
                checkout: checkout.into(),
                agent: String::new(),
                folder: "/folders/main".into(),
            };
            f.start_as(None, &folder(StartedBy::User, "main")).unwrap();
            // The task open in the project folder starts beside it rather than moving it.
            let report = f
                .start_as(Some("here"), &folder(StartedBy::User, "Here"))
                .unwrap();
            assert_eq!(report.moved, None);
            assert!(f.web_running(None) && f.web_running(Some("here")));
            // Stopping as main stops both; nothing runs anywhere else.
            let epoch = f.actions.epoch();
            let stop = f
                .actions
                .stop_group_in(
                    "p",
                    "dev",
                    None,
                    "/folders/main",
                    epoch,
                    &Local(f.pty.clone()),
                )
                .unwrap();
            assert_eq!(
                stop,
                GroupStop {
                    stopped: true,
                    running_in: vec![],
                }
            );
            assert!(!f.web_running(None) && !f.web_running(Some("here")));
        }

        #[test]
        fn stopping_where_the_stack_does_not_run_says_where_it_does() {
            let f = Fixture::new();
            f.start_in(Some("a"), StartedBy::User).unwrap();
            let stop = f
                .actions
                .stop_group("p", "dev", Some("b"), 0, &Local(f.pty.clone()))
                .unwrap();
            assert_eq!(
                stop,
                GroupStop {
                    stopped: false,
                    running_in: vec!["a".into()],
                }
            );
            assert!(f.web_running(Some("a")));
            let stop = f
                .actions
                .stop_group("p", "dev", Some("a"), 0, &Local(f.pty.clone()))
                .unwrap();
            assert!(stop.stopped && stop.running_in.is_empty());
        }

        #[test]
        fn a_failed_start_after_a_move_says_what_it_stopped() {
            let mut f = Fixture::new();
            f.start_in(None, StartedBy::User).unwrap();
            // The API never prints its ready text, so the start here times out.
            f.project.groups[0].readiness_timeout_seconds = 1;
            f.project.components[1].terminals[0].command = "sleep 30".into();
            let error = f.start_in(Some("b"), StartedBy::User).unwrap_err();
            assert!(
                error.to_string().ends_with(
                    ". Stopped Development in main before starting here, so it isn't running \
                     there now."
                ),
                "{error}"
            );
            assert!(!f.web_running(None));
            assert!(!f.web_running(Some("b")));
        }

        #[test]
        fn stopping_a_terminal_directly_releases_its_stacks_scope() {
            let f = Fixture::new();
            f.run(start()).unwrap();
            let runs: Vec<(String, u64)> = ["api", "web"]
                .iter()
                .map(|c| {
                    let id = sid(c, "dev");
                    let generation = f.pty.snapshot(&id).unwrap().generation;
                    (id, generation)
                })
                .collect();
            f.pty.stop(&runs[0].0);
            f.actions.release_stopped(&runs[..1]);
            // The web terminal still runs, so the stack keeps its scope.
            assert!(
                f.actions
                    .with_maintenance_guard(&[], &["lib".into()], || Ok(()))
                    .is_err()
            );
            f.pty.stop(&runs[1].0);
            f.actions.release_stopped(&runs[1..]);
            assert!(
                f.actions
                    .with_maintenance_guard(&[], &["lib".into()], || Ok(()))
                    .is_ok()
            );
            let stop = f
                .actions
                .stop_group("p", "dev", None, 0, &Local(f.pty.clone()))
                .unwrap();
            assert!(!stop.stopped);
        }

        #[test]
        fn a_parallel_safe_start_leaves_other_worktrees_running() {
            let mut f = Fixture::new();
            f.project.instances = Some(crate::model::Instances {
                parallel_safe: true,
                ..Default::default()
            });
            f.start_in(None, StartedBy::User).unwrap();
            let report = f.start_in(Some("b"), StartedBy::Agent).unwrap();
            assert!(f.web_running(None));
            assert!(f.web_running(Some("b")));
            assert_eq!(report.moved, None);
        }

        #[test]
        fn routine_stop_between_epoch_capture_and_action_entry_is_allowed() {
            let f = Fixture::new();
            let epoch = f.actions.epoch();
            f.actions.with_session_stop_guard("unrelated", || {});
            f.actions
                .execute(
                    &f.project,
                    build(&f.project, start()).unwrap(),
                    epoch,
                    &Local(f.pty.clone()),
                )
                .unwrap();
            let epoch = f.actions.epoch();
            f.actions.with_session_stop_guard(&sid("api", "dev"), || {
                f.pty.stop(&sid("api", "dev"));
            });
            f.actions
                .stop_group("p", "dev", None, epoch, &Local(f.pty.clone()))
                .unwrap();
            assert!(
                f.actions
                    .with_maintenance_guard(&[], &["lib".into()], || Ok(()))
                    .is_ok()
            );
        }

        #[test]
        fn row_stop_during_group_stop_releases_scope_or_keeps_retryable_owners() {
            for fail in [false, true] {
                let f = Fixture::new();
                f.run(start()).unwrap();
                let terminals = RowStopDuringCleanup {
                    local: Local(f.pty.clone()),
                    actions: &f.actions,
                    fail,
                };
                let result = f.actions.stop_group("p", "dev", None, 0, &terminals);
                assert_eq!(result.is_err(), fail);
                assert_eq!(f.actions.epoch(), 0);
                assert_eq!(
                    f.actions
                        .with_maintenance_guard(&[], &["lib".into()], || Ok(()))
                        .is_err(),
                    fail,
                );
                if fail {
                    assert!(
                        !f.actions.0.lock().unwrap().environments
                            [&environment_key("p", "dev", None)]
                            .is_empty()
                    );
                    f.actions
                        .stop_group("p", "dev", None, 0, &Local(f.pty.clone()))
                        .unwrap();
                    assert!(
                        f.actions
                            .with_maintenance_guard(&[], &["lib".into()], || Ok(()))
                            .is_ok()
                    );
                }
            }
        }

        #[test]
        fn environment_stop_and_failed_startup_run_stop_commands_dependents_first() {
            let mut f = Fixture::new();
            for c in [0, 1] {
                let id = f.project.components[c].id.clone();
                f.project.components[c].terminals[0].stop_command = format!("echo {id} >> stops");
            }
            let stops = std::path::Path::new(&f.project.root).join("stops");
            f.run(start()).unwrap();
            f.actions
                .stop_group("p", "dev", None, 0, &Local(f.pty.clone()))
                .unwrap();
            assert_eq!(std::fs::read_to_string(&stops).unwrap(), "web\napi\n");
            assert!(!f.pty.is_running(&sid("api", "dev")));

            // A readiness timeout rolls back what it started through the same stop commands.
            std::fs::remove_file(&stops).unwrap();
            f.project.groups[0].readiness_timeout_seconds = 1;
            f.project.components[0].terminals[0].ready_when = "NEVER PRINTED".into();
            let error = f.run(start()).unwrap_err().to_string();
            // It has a stop command, so the error doesn't suggest adding one.
            assert!(
                error.contains("Timed out waiting for Web › Dev to report")
                    && !error.contains("stop command"),
                "{error}"
            );
            assert_eq!(std::fs::read_to_string(&stops).unwrap(), "web\napi\n");
        }

        #[test]
        fn row_stop_during_failed_rollback_preserves_ownership_and_scope_for_retry() {
            let mut f = Fixture::new();
            f.project.components[0].terminals[0].command = "exit 2".into();
            f.project.components[0].terminals[0].ready_when = "WEB READY".into();
            let terminals = RowStopDuringCleanup {
                local: Local(f.pty.clone()),
                actions: &f.actions,
                fail: true,
            };
            let error = f
                .actions
                .execute(
                    &f.project,
                    build(&f.project, start()).unwrap(),
                    0,
                    &terminals,
                )
                .unwrap_err()
                .to_string();
            assert!(error.contains("rollback incomplete"), "{error}");
            assert_eq!(f.actions.epoch(), 0);
            assert!(
                !f.actions.0.lock().unwrap().environments[&environment_key("p", "dev", None)]
                    .is_empty()
            );
            assert!(
                f.actions
                    .with_maintenance_guard(&[], &["lib".into()], || Ok(()))
                    .is_err()
            );
            f.actions
                .stop_group("p", "dev", None, 0, &Local(f.pty.clone()))
                .unwrap();
            assert!(
                f.actions
                    .with_maintenance_guard(&[], &["lib".into()], || Ok(()))
                    .is_ok()
            );
        }

        #[test]
        fn readiness_gates_consumers_and_shared_groups_release_the_last_owner() {
            let mut f = Fixture::new();
            f.project.components[1].terminals[0].command =
                "sleep 0.2; touch ready; printf '\\033[32mREADY\\033[0m\\n'; sleep 30".into();
            f.project.components[0].terminals[0].command =
                "test -f ready || exit 7; sleep 30".into();
            let report = f.run(start()).unwrap();
            assert_eq!(report.results.len(), 2);
            assert!(f.pty.snapshot(&sid("api", "dev")).unwrap().status.ready);
            assert!(f.pty.is_running(&sid("web", "dev")));
            let mut second = f.project.groups[0].clone();
            second.id = "second".into();
            f.project.groups.push(second);
            let report = f
                .run(ActionRequest::StartGroup {
                    group_id: "second".into(),
                })
                .unwrap();
            assert!(
                report
                    .results
                    .iter()
                    .all(|r| matches!(r.outcome, TaskOutcome::Reused))
            );
            f.actions
                .stop_group("p", "dev", None, 0, &Local(f.pty.clone()))
                .unwrap();
            assert!(f.pty.is_running(&sid("api", "dev")));
            f.actions
                .stop_group("p", "second", None, 0, &Local(f.pty.clone()))
                .unwrap();
            let deadline = Instant::now() + Duration::from_secs(3);
            while f.pty.is_running(&sid("api", "dev")) || f.pty.is_running(&sid("web", "dev")) {
                assert!(Instant::now() < deadline);
                std::thread::sleep(Duration::from_millis(10));
            }
        }

        #[test]
        fn readiness_timeout_does_not_accept_a_url_and_rolls_back_new_tasks() {
            let mut f = Fixture::new();
            f.project.groups[0].readiness_timeout_seconds = 1;
            f.project.components[1].terminals[0].command =
                "printf 'http://localhost:9999\\n'; sleep 30".into();
            let error = f.run(start()).unwrap_err().to_string();
            assert!(error.contains("Timed out"), "{error}");
            assert!(!f.pty.is_running(&sid("api", "dev")));
            assert!(f.pty.snapshot(&sid("web", "dev")).is_none());
        }

        #[test]
        fn a_terminal_without_readiness_that_exits_at_once_fails_the_start_by_name() {
            for (command, expected) in [
                (
                    "exit 2",
                    "Web › Dev exited before startup completed with code 2; it printed nothing",
                ),
                (
                    "echo 'simulator lookup failed' >&2; exit 1",
                    "Web › Dev exited before startup completed with code 1; \
                     its terminal's last line: simulator lookup failed",
                ),
            ] {
                let mut f = Fixture::new();
                f.project.components[0].terminals[0].command = command.into();
                let error = f.run(start()).unwrap_err().to_string();
                assert!(error.contains(expected), "{error}");
                // Its dependency, already ready, rolls back with it.
                assert!(!f.pty.is_running(&sid("api", "dev")));
            }
        }

        #[test]
        fn a_terminal_that_finishes_cleanly_passes_the_start() {
            // A build-install-launch command, without readiness text.
            let mut f = Fixture::new();
            f.project.components[0].terminals[0].command = "echo launched".into();
            f.run(start()).unwrap();
            assert!(f.pty.is_running(&sid("api", "dev")));

            // `up -d --wait && echo marker`, with the marker as readiness text.
            let mut f = Fixture::new();
            f.project.components[0].terminals[0].command = "echo 'web ready'".into();
            f.project.components[0].terminals[0].ready_when = "web ready".into();
            f.run(start()).unwrap();
            assert!(f.pty.is_running(&sid("api", "dev")));
        }

        #[test]
        fn a_terminal_that_finishes_cleanly_without_its_readiness_text_fails_the_start() {
            let mut f = Fixture::new();
            f.project.components[0].terminals[0].command = "echo built".into();
            f.project.components[0].terminals[0].ready_when = "web ready".into();
            let error = f.run(start()).unwrap_err().to_string();
            assert!(
                error.contains(
                    "Web › Dev exited before startup completed with code 0; its terminal's \
                     last line: built. It finished without printing: web ready"
                ),
                "{error}"
            );
            assert!(!f.pty.is_running(&sid("api", "dev")));
        }

        #[test]
        fn startup_early_exit_stops_before_consumers_and_preserves_manual_sessions() {
            let mut f = Fixture::new();
            // A manually launched API is reused and must survive stopping the group.
            f.pty
                .spawn(f.manual("api", "dev"), Arc::new(Silent))
                .unwrap();
            f.run(start()).unwrap();
            f.actions
                .stop_group("p", "dev", None, 0, &Local(f.pty.clone()))
                .unwrap();
            assert!(f.pty.is_running(&sid("api", "dev")));
            f.actions.reset();
            f.pty.reset();
            f.project.components[1].terminals[0].command = "exit 2".into();
            assert!(
                f.run(start())
                    .unwrap_err()
                    .to_string()
                    .contains("exited before")
            );
            assert!(f.pty.snapshot(&sid("web", "dev")).is_none());
        }

        #[test]
        fn a_ready_task_exiting_during_other_tasks_startup_rolls_back_the_environment() {
            for ordered in [true, false] {
                let mut f = Fixture::new();
                f.project.groups[0].ordered_startup = ordered;
                f.project.components[1].terminals[0].command =
                    "printf 'READY\\n'; sleep 0.3; exit 7".into();
                f.project.components[0].terminals[0].command =
                    "sleep 1; printf 'WEB READY\\n'; cat".into();
                f.project.components[0].terminals[0].ready_when = "WEB READY".into();
                let error = f.run(start()).unwrap_err().to_string();
                assert!(
                    error.contains("API › Dev exited before startup completed with code 7"),
                    "{error}"
                );
                assert!(!f.pty.is_running(&sid("api", "dev")));
                assert!(!f.pty.is_running(&sid("web", "dev")));
                assert!(f.pty.snapshot(&sid("web", "dev")).unwrap().status.stopped);
            }
        }

        #[test]
        fn stop_and_project_reset_cancel_pending_startup() {
            let mut f = Fixture::new();
            f.project.components[1].terminals[0].command = "sleep 30".into();
            let worker = f.start_in_thread();
            f.wait_running(&sid("api", "dev"));
            assert!(f.run(start()).is_err());
            f.actions
                .stop_group("p", "dev", None, 0, &Local(f.pty.clone()))
                .unwrap();
            assert!(worker.join().unwrap().is_err());
            assert!(f.pty.snapshot(&sid("web", "dev")).is_none());
            let worker = f.start_in_thread();
            f.wait_running(&sid("api", "dev"));
            f.actions.reset();
            f.pty.reset();
            assert!(worker.join().unwrap().is_err());
            assert!(f.pty.snapshot(&sid("web", "dev")).is_none());
            assert!(
                f.actions
                    .execute(
                        &f.project,
                        build(&f.project, start()).unwrap(),
                        0,
                        &Local(f.pty.clone()),
                    )
                    .is_err()
            );
        }

        #[test]
        fn row_stop_guard_cancels_later_stages() {
            let mut f = Fixture::new();
            f.project.components[1].terminals[0].command = "sleep 30".into();
            let worker = f.start_in_thread();
            f.wait_running(&sid("api", "dev"));
            f.actions
                .with_session_stop_guard(&sid("api", "dev"), || f.pty.stop(&sid("api", "dev")));
            assert!(worker.join().unwrap().is_err());
            assert!(f.pty.snapshot(&sid("web", "dev")).is_none());
            assert_eq!(f.actions.epoch(), 0);
        }

        #[test]
        fn selected_validation_runs_in_monorepo_and_external_repository_folders() {
            let mut f = Fixture::new();
            let local = std::path::Path::new(&f.project.root).join("api");
            let external = std::env::temp_dir()
                .join(format!("patchbay-external-check-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&local).unwrap();
            std::fs::create_dir_all(&external).unwrap();
            std::fs::write(local.join("local-marker"), "").unwrap();
            std::fs::write(external.join("external-marker"), "").unwrap();
            f.project.components[1].path = "api".into();
            f.project.components[1].terminals[1].command = "test -f local-marker".into();
            f.project.components[0].path = external.display().to_string();
            f.project.components[0].terminals[1].command = "test -f external-marker".into();
            let report = f
                .run(ActionRequest::ValidateSelected {
                    component_ids: vec!["api".into(), "web".into()],
                })
                .unwrap();
            assert_eq!(report.results.len(), 2);
            assert!(
                report
                    .results
                    .iter()
                    .all(|r| matches!(r.outcome, TaskOutcome::Passed))
            );
            std::fs::remove_dir_all(external).unwrap();
        }

        #[test]
        fn selected_validation_supports_cancellation() {
            let mut f = Fixture::new();
            f.project.components[1].terminals[1].command = "sleep 30".into();
            let project = f.project.clone();
            let actions = f.actions.clone();
            let pty = f.pty.clone();
            let worker = std::thread::spawn(move || {
                let request = ActionRequest::ValidateSelected {
                    component_ids: vec!["api".into()],
                };
                actions.execute(&project, build(&project, request)?, 0, &Local(pty))
            });
            f.wait_running(&sid("api", "check"));
            assert!(f.actions.cancel_validation());
            let report = worker.join().unwrap().unwrap();
            assert_eq!(report.results.len(), 1);
            assert!(matches!(
                report.results[0].outcome,
                TaskOutcome::Cancelled | TaskOutcome::Stopped
            ));
        }

        #[test]
        fn selected_validation_reports_failure_without_running_dependents() {
            let f = Fixture::new();
            let report = f
                .run(ActionRequest::ValidateSelected {
                    component_ids: vec!["api".into()],
                })
                .unwrap();
            assert_eq!(report.results.len(), 1);
            assert_eq!(report.results[0].exit_code, Some(3));
            assert!(f.pty.snapshot(&sid("web", "check")).is_none());
        }

        #[test]
        fn validators_continue_after_failures_and_skip_unconfigured_components() {
            let f = Fixture::new();
            let report = f
                .run(ActionRequest::ValidateAffected {
                    component_id: "lib".into(),
                })
                .unwrap();
            assert_eq!(report.plan.skipped, ["lib"]);
            assert_eq!(report.results.len(), 2);
            assert!(matches!(report.results[0].outcome, TaskOutcome::Failed));
            assert_eq!(report.results[0].exit_code, Some(3));
            assert!(matches!(report.results[1].outcome, TaskOutcome::Passed));
        }

        #[test]
        fn stopping_a_validation_keeps_its_results() {
            let mut f = Fixture::new();
            f.project.components[1].terminals[1].command = "exit 0".into();
            f.project.components[0].terminals[1].command = "sleep 30".into();
            let mut extra = f.project.components[0].clone();
            extra.id = "app".into();
            extra.terminals[1].command = "exit 0".into();
            f.project.components.push(extra);
            f.project.links.push(crate::Link {
                detection: None,
                id: "app-web".into(),
                source: "app".into(),
                target: "web".into(),
                label: None,
            });
            let worker = {
                let project = f.project.clone();
                let actions = f.actions.clone();
                let pty = f.pty.clone();
                std::thread::spawn(move || {
                    let request = ActionRequest::ValidateAffected {
                        component_id: "lib".into(),
                    };
                    actions.execute(&project, build(&project, request)?, 0, &Local(pty.clone()))
                })
            };
            f.wait_running(&sid("web", "check"));
            assert!(f.actions.cancel_validation());
            let report = worker.join().unwrap().unwrap();
            let ids: Vec<_> = report
                .results
                .iter()
                .map(|r| r.session_id.clone())
                .collect();
            assert_eq!(
                ids,
                [
                    sid("api", "check"),
                    sid("web", "check"),
                    sid("app", "check")
                ]
            );
            let outcomes: Vec<_> = report.results.iter().map(|r| r.outcome).collect();
            assert!(matches!(
                outcomes[..],
                [
                    TaskOutcome::Passed,
                    TaskOutcome::Stopped,
                    TaskOutcome::Cancelled
                ]
            ));
            assert!(!f.pty.is_running(&sid("web", "check")));
            assert!(f.pty.snapshot(&sid("app", "check")).is_none());
            assert!(!f.actions.cancel_validation());
        }

        #[test]
        fn a_validator_that_never_exits_times_out_and_fails() {
            let mut f = Fixture::new();
            f.actions = Arc::new(GraphActions::with_validation_timeout(
                Duration::from_millis(300),
            ));
            f.project.components[1].terminals[1].command = "sleep 30".into();
            let report = f
                .run(ActionRequest::ValidateAffected {
                    component_id: "lib".into(),
                })
                .unwrap();
            let api = &report.results[0];
            assert!(matches!(api.outcome, TaskOutcome::Failed));
            assert_eq!(api.exit_code, None);
            assert!(api.message.as_deref().unwrap().contains("watch mode"));
            assert!(!f.pty.is_running(&sid("api", "check")));
            // The next validator still runs.
            assert!(matches!(report.results[1].outcome, TaskOutcome::Passed));
            assert!(report.failed());
            assert_eq!(
                timed_out_message(VALIDATION_TIMEOUT),
                "Timed out after 30 min: validators must exit on their own; is it running in watch mode?"
            );
        }

        #[test]
        fn a_validator_stopped_by_the_user_does_not_end_the_validation() {
            let mut f = Fixture::new();
            f.project.components[1].terminals[1].command = "sleep 30".into();
            let worker = {
                let project = f.project.clone();
                let actions = f.actions.clone();
                let pty = f.pty.clone();
                std::thread::spawn(move || {
                    let request = ActionRequest::ValidateAffected {
                        component_id: "lib".into(),
                    };
                    actions.execute(&project, build(&project, request)?, 0, &Local(pty.clone()))
                })
            };
            f.wait_running(&sid("api", "check"));
            f.actions.with_session_stop_guard(&sid("api", "check"), || {
                f.pty.stop(&sid("api", "check"));
            });
            let report = worker.join().unwrap().unwrap();
            assert!(matches!(report.results[0].outcome, TaskOutcome::Stopped));
            assert!(matches!(report.results[1].outcome, TaskOutcome::Passed));
        }

        #[test]
        fn running_validator_is_rejected_before_other_tasks_launch() {
            let mut f = Fixture::new();
            f.project.components[0].terminals[1].command = "sleep 30".into();
            f.pty
                .spawn(f.manual("web", "check"), Arc::new(Silent))
                .unwrap();
            assert!(
                f.run(ActionRequest::ValidateAffected {
                    component_id: "lib".into()
                })
                .is_err()
            );
            assert!(f.pty.snapshot(&sid("api", "check")).is_none());
        }

        #[test]
        fn failed_shared_start_releases_new_ownership() {
            let mut f = Fixture::new();
            f.run(start()).unwrap();
            let mut second = f.project.groups[0].clone();
            second.id = "second".into();
            f.project.groups.push(second);
            // The API is reused before the changed web configuration fails.
            f.project.components[0].terminals[0].command = "sleep 29".into();
            assert!(
                f.run(ActionRequest::StartGroup {
                    group_id: "second".into()
                })
                .is_err()
            );
            f.actions
                .stop_group("p", "dev", None, 0, &Local(f.pty.clone()))
                .unwrap();
            assert!(
                !f.pty.is_running(&sid("api", "dev")),
                "failed group retained a shared owner"
            );
        }

        #[test]
        fn unordered_groups_still_wait_for_explicit_readiness() {
            let mut f = Fixture::new();
            f.project.groups[0].ordered_startup = false;
            f.project.groups[0].readiness_timeout_seconds = 1;
            f.project.components[1].terminals[0].command = "sleep 30".into();
            assert!(
                f.run(start())
                    .unwrap_err()
                    .to_string()
                    .contains("Timed out")
            );
            assert!(f.pty.snapshot(&sid("web", "dev")).unwrap().status.stopped);
            assert!(!f.pty.is_running(&sid("api", "dev")));
        }

        #[test]
        fn changed_readiness_cannot_reuse_a_manual_runs_ready_status() {
            let mut f = Fixture::new();
            f.pty
                .spawn(f.manual("api", "dev"), Arc::new(Silent))
                .unwrap();
            f.project.components[1].terminals[0].ready_when = "a different gate".into();
            let error = f.run(start()).unwrap_err().to_string();
            assert!(error.contains("configuration changed"), "{error}");
            assert!(f.pty.is_running(&sid("api", "dev")));
            assert!(f.pty.snapshot(&sid("web", "dev")).is_none());
        }

        #[test]
        fn group_stop_escalates_and_never_signals_a_newer_generation() {
            let mut f = Fixture::new();
            f.project.groups[0].component_ids = vec!["api".into()];
            f.project.components[1].terminals[0].command =
                "trap '' HUP; printf 'READY\\n'; cat".into();
            f.run(start()).unwrap();
            let generation = f.pty.snapshot(&sid("api", "dev")).unwrap().generation;
            f.actions
                .stop_group("p", "dev", None, 0, &Local(f.pty.clone()))
                .unwrap();
            assert!(
                !f.pty.is_running(&sid("api", "dev")),
                "Stop returned before the process exited"
            );
            assert!(
                !f.pty.snapshot(&sid("api", "dev")).unwrap().running,
                "Stop returned before the terminal lifecycle completed"
            );
            f.run(start()).unwrap();
            f.pty
                .stop_generation(&sid("api", "dev"), generation)
                .unwrap();
            assert!(f.pty.is_running(&sid("api", "dev")));
            assert!(f.pty.snapshot(&sid("api", "dev")).unwrap().generation > generation);
        }

        #[test]
        fn startup_waits_before_reusing_a_run_selected_for_shutdown() {
            let mut f = Fixture::new();
            let mut stubborn = f.project.components[1].clone();
            stubborn.id = "stubborn".into();
            stubborn.terminals[0].command =
                "trap '' HUP; printf 'READY\\n'; while :; do sleep 1; done".into();
            f.project.components.push(stubborn);
            f.project.components[0].terminals[0].command =
                "sleep 0.3; printf 'READY\\n'; cat".into();
            f.project.components[0].terminals[0].ready_when = "READY".into();
            f.project.components[1].terminals[0].command = "printf 'READY\\n'; cat".into();
            f.project.links = serde_json::from_value(serde_json::json!([
                {"id":"one", "source":"stubborn", "target":"api"},
                {"id":"two", "source":"api", "target":"web"}
            ]))
            .unwrap();
            f.project.groups[0].component_ids = vec!["api".into(), "stubborn".into()];
            f.run(start()).unwrap();
            let generation = f.pty.snapshot(&sid("api", "dev")).unwrap().generation;
            let mut second = f.project.groups[0].clone();
            second.id = "second".into();
            second.component_ids = vec!["api".into(), "web".into()];
            f.project.groups.push(second);
            let worker = {
                let project = f.project.clone();
                let actions = f.actions.clone();
                let pty = f.pty.clone();
                std::thread::spawn(move || {
                    actions.execute(
                        &project,
                        build(
                            &project,
                            ActionRequest::StartGroup {
                                group_id: "second".into(),
                            },
                        )?,
                        0,
                        &Local(pty.clone()),
                    )
                })
            };
            f.wait_running(&sid("web", "dev"));
            f.actions
                .stop_group("p", "dev", None, 0, &Local(f.pty.clone()))
                .unwrap();
            worker.join().unwrap().unwrap();
            assert!(f.pty.is_running(&sid("api", "dev")));
            assert!(f.pty.snapshot(&sid("api", "dev")).unwrap().generation > generation);
            f.actions
                .stop_group("p", "second", None, 0, &Local(f.pty.clone()))
                .unwrap();
            assert!(!f.pty.is_running(&sid("api", "dev")));
        }

        #[test]
        fn stop_and_rollback_clean_up_background_workers_after_the_shell_exits() {
            for rollback in [false, true] {
                let mut f = Fixture::new();
                f.project.components[1].terminals[0].command =
                    "sh -c 'trap \"\" HUP; echo $$ > worker.pid; printf \"READY\\n\"; while :; do sleep 1; done' & wait".into();
                if rollback {
                    f.project.components[0].terminals[0].command = "exit 7".into();
                    f.project.components[0].terminals[0].ready_when = "WEB READY".into();
                    assert!(f.run(start()).is_err());
                } else {
                    f.project.groups[0].component_ids = vec!["api".into()];
                    f.run(start()).unwrap();
                    f.actions
                        .stop_group("p", "dev", None, 0, &Local(f.pty.clone()))
                        .unwrap();
                }
                let pid = std::fs::read_to_string(
                    std::path::Path::new(&f.project.root).join("worker.pid"),
                )
                .unwrap()
                .trim()
                .parse::<u32>()
                .unwrap();
                let mut system = sysinfo::System::new();
                let pid = sysinfo::Pid::from_u32(pid);
                system.refresh_processes(sysinfo::ProcessesToUpdate::Some(&[pid]), true);
                assert!(
                    system.process(pid).is_none_or(|process| matches!(
                        process.status(),
                        sysinfo::ProcessStatus::Zombie | sysinfo::ProcessStatus::Dead
                    )),
                    "background worker survived {}",
                    if rollback { "rollback" } else { "Stop" }
                );
            }
        }

        #[test]
        fn saved_groups_and_task_roles_survive_loading_the_project() {
            let f = Fixture::new();
            f.project.save().unwrap();
            let loaded = Project::load(std::path::Path::new(&f.project.root))
                .unwrap()
                .unwrap();
            assert_eq!(loaded.groups[0].component_ids, ["web", "api", "lib"]);
            assert!(loaded.groups[0].ordered_startup);
            assert_eq!(
                loaded.components[0].terminals[1].action,
                Some(TerminalAction::Validation)
            );
            assert_eq!(loaded.schema_version, crate::model::SCHEMA_VERSION);
            let file = std::path::Path::new(&f.project.root).join(crate::model::PROJECT_FILE);
            let text = std::fs::read_to_string(&file).unwrap().replacen(
                &format!("\"schemaVersion\": {}", crate::model::SCHEMA_VERSION),
                "\"schemaVersion\": 99",
                1,
            );
            std::fs::write(&file, text).unwrap();
            let error = Project::load(std::path::Path::new(&f.project.root))
                .unwrap_err()
                .to_string();
            assert!(error.contains("newer Patchbay"), "{error}");
        }
    }
}
