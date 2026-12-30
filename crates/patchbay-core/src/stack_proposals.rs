//! How to prepare, run and test the project in a worktree, as one detection agent
//! proposes it: which terminals start the project's servers (and what each prints once
//! ready), the one-shot checks that validate each component, one-time worktree
//! preparation, and what two simultaneous copies of the app would share. Like link
//! proposals it is an artifact the user reviews (or, for detection an agent triggered,
//! the desktop applies with Undo), never an edit to `patchbay.json` by the agent.
use crate::context;
use crate::model::{MAP_SCOPE, Project, TerminalAction, TerminalKind, TerminalSpec};
use crate::policy::Policy;
use crate::pty::SessionSpec;
use crate::submissions::{Store, Submission};
use crate::validation_proposals::{MissingCheck, ProposedCheck};
use anyhow::{Result, ensure};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};
use std::fmt::Write as _;
use std::path::Path;

/// Submissions awaiting review, one per project root under `~/.patchbay/stack-proposals/`.
static SUBMISSIONS: Store = Store::new("stack-proposals");

/// The stack detection terminal, beside dependency detection at `MAP_SCOPE`.
pub const STACK_TERMINAL: &str = "stack";
/// The replacement target retained privately with the detection session.
pub const TARGET_ENV: &str = "PATCHBAY_STACK_TARGET";
/// The component selection (JSON ids) that narrows the checks section, retained privately.
pub const SELECTION_ENV: &str = "PATCHBAY_VALIDATION_SELECTION";
/// Set on detection an agent's `validate` or `environment start` triggered, so its
/// submission is applied without review.
pub const AUTO_ENV: &str = "PATCHBAY_STACK_AUTO";
/// The newest proposal version; version 1 has no checks or isolation.
pub const VERSION: u32 = 2;
pub const MAX_TERMINALS: usize = 50;
pub const MAX_RESOURCES: usize = 50;
pub const KIND_LIMIT: usize = 40;
pub const NAME_LIMIT: usize = 60;
pub const COMMAND_LIMIT: usize = 1000;
pub const READY_LIMIT: usize = 200;
pub const REASON_LIMIT: usize = 1000;
const PROMPT: &str = "Work out how to run and test this project, as your Patchbay briefing describes, and submit it with propose-stack.";

/// One terminal of the stack: an existing one by `terminal`, optionally replacing
/// its `command`, or a new one with `name` and `command`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProposedTerminal {
    pub component: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub terminal: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(default)]
    pub ready_when: String,
    /// Run before the terminal stops, for what outlives it (detached containers, a
    /// simulator app). Empty clears it; absent keeps an existing terminal's.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stop_command: Option<String>,
    pub reason: String,
}

/// One-time preparation at each new worktree root, separate from service startup.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProposedSetup {
    pub command: String,
    pub reason: String,
}

/// Something two simultaneous copies of the app would share (a port, database name,
/// compose project, socket, cache or simulator), and how this proposal keeps it apart.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct IsolatedResource {
    pub name: String,
    pub kind: String,
    /// How the commands derive it from the instance variables.
    pub approach: String,
    pub evidence: String,
}

/// A shared resource the proposal could not isolate, and why.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct IsolationBlocker {
    pub name: String,
    pub reason: String,
}

/// Whether worktrees can run their own copy of the app at the same time.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Isolation {
    pub parallel_safe: bool,
    #[serde(default)]
    pub resources: Vec<IsolatedResource>,
    #[serde(default)]
    pub blockers: Vec<IsolationBlocker>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StackProposal {
    pub version: u32,
    pub name: String,
    /// Stable id of the stack to replace; omitted by older, additive proposals.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stack_id: Option<String>,
    #[serde(default)]
    pub ordered_startup: bool,
    pub terminals: Vec<ProposedTerminal>,
    /// Version 2: one-shot Validation checks, and why components have none.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub checks: Vec<ProposedCheck>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub missing_checks: Vec<MissingCheck>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree_setup: Option<ProposedSetup>,
    /// Version 2: what parallel instances share and how they are kept apart.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub isolation: Option<Isolation>,
}

/// A submission awaiting review. `id` is unique per submission, so clearing one
/// never removes a newer one.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Pending {
    pub id: String,
    pub session_id: String,
    pub submitted_ms: u64,
    /// The proposal's version; submissions saved before version 2 read as 1.
    #[serde(default = "first_version")]
    pub version: u32,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stack_id: Option<String>,
    pub ordered_startup: bool,
    pub terminals: Vec<ProposedTerminal>,
    #[serde(default)]
    pub checks: Vec<ProposedCheck>,
    #[serde(default)]
    pub missing_checks: Vec<MissingCheck>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree_setup: Option<ProposedSetup>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub isolation: Option<Isolation>,
    /// The selection that narrowed checks; empty for the whole map.
    #[serde(default)]
    pub component_ids: Vec<String>,
    /// Detection an agent triggered: the desktop applies it without review.
    #[serde(default)]
    pub auto: bool,
}

fn first_version() -> u32 {
    1
}

impl Submission for Pending {
    fn id(&self) -> &str {
        &self.id
    }
}

/// A terminal name compared ignoring case and spacing, as the frontend's `sameName` does, so
/// `Dev  Server` is `dev server`.
fn name_key(name: &str) -> String {
    name.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

fn one_line(text: &str, limit: usize) -> bool {
    !text.contains(['\n', '\r']) && text.trim().chars().count() <= limit
}

impl StackProposal {
    /// Check against the readable map: known components and task terminals (never
    /// Validation ones, which applying would turn into Development), new
    /// terminals with a name and command that no terminal of the component already
    /// has, no repeats, and bounded single-line text with a reason. Errors name the
    /// entry.
    ///
    /// Version 2 also checks `checks` and `missingChecks` (`validation_proposals::
    /// validate_checks`, narrowed to the launch `scope` when there is one) and `isolation`.
    ///
    /// # Errors
    /// Fails for another version, nothing to propose or too much, or an invalid entry.
    pub fn validate(&self, project: &Project, scope: &[String]) -> Result<()> {
        ensure!(
            matches!(self.version, 1 | VERSION),
            "Unsupported proposal version; submit version {VERSION}"
        );
        ensure!(
            self.version == VERSION
                || (self.checks.is_empty()
                    && self.missing_checks.is_empty()
                    && self.isolation.is_none()),
            "checks, missingChecks and isolation need \"version\":{VERSION}"
        );
        ensure!(
            !self.name.trim().is_empty() && one_line(&self.name, NAME_LIMIT),
            "Name the stack in one line of at most {NAME_LIMIT} characters"
        );
        if let Some(id) = &self.stack_id {
            ensure!(
                project.groups.iter().any(|g| &g.id == id),
                "Unknown stack {id}"
            );
        }
        ensure!(
            !self.terminals.is_empty()
                || self.worktree_setup.is_some()
                || self.stack_id.is_some()
                || !self.checks.is_empty()
                || !self.missing_checks.is_empty()
                || self.isolation.is_some(),
            "The proposal needs terminals, checks or worktree setup"
        );
        if let Some(setup) = &self.worktree_setup {
            ensure!(
                !setup.command.trim().is_empty() && one_line(&setup.command, COMMAND_LIMIT),
                "Preparation commands are one line of at most {COMMAND_LIMIT} characters"
            );
            ensure!(
                !setup.reason.trim().is_empty() && setup.reason.chars().count() <= REASON_LIMIT,
                "Preparation needs a reason of at most {REASON_LIMIT} characters"
            );
        }
        ensure!(
            self.terminals.len() <= MAX_TERMINALS,
            "Propose at most {MAX_TERMINALS} terminals"
        );
        // Existing terminals by id, new ones by name: an id never stands for a name.
        let mut existing_seen = HashSet::new();
        let mut new_seen = HashSet::new();
        for (n, t) in self.terminals.iter().enumerate() {
            let label = t.terminal.as_deref().or(t.name.as_deref()).unwrap_or("?");
            let at = format!("Terminal {} ({} › {label})", n + 1, t.component);
            let Some(component) = project.component(&t.component) else {
                anyhow::bail!("{at}: unknown component {}", t.component);
            };
            match (&t.terminal, &t.name, &t.command) {
                (Some(id), None, command) => {
                    if let Some(command) = command {
                        ensure!(
                            !command.trim().is_empty() && one_line(command, COMMAND_LIMIT),
                            "{at}: commands are one line of at most {COMMAND_LIMIT} characters"
                        );
                    }
                    let existing = component.terminals.iter().find(|x| &x.id == id);
                    ensure!(existing.is_some(), "{at}: unknown terminal {id}");
                    ensure!(
                        existing.is_some_and(|x| x.kind == TerminalKind::Task),
                        "{at}: only task terminals can join a stack"
                    );
                    // Applying makes it Development, which would silently drop its validator role.
                    ensure!(
                        existing.is_some_and(|x| x.action != Some(TerminalAction::Validation)),
                        "{at}: {id} is a Validation terminal; propose a new terminal instead"
                    );
                    ensure!(
                        existing_seen.insert((&t.component, id.as_str())),
                        "{at}: repeated terminal"
                    );
                }
                (None, Some(name), Some(command)) => {
                    ensure!(
                        !name.trim().is_empty() && one_line(name, NAME_LIMIT),
                        "{at}: names are one line of at most {NAME_LIMIT} characters"
                    );
                    ensure!(
                        !command.trim().is_empty() && one_line(command, COMMAND_LIMIT),
                        "{at}: commands are one line of at most {COMMAND_LIMIT} characters"
                    );
                    let key = name_key(name);
                    let slug = crate::detect::slug(name.trim());
                    if let Some(same) = component
                        .terminals
                        .iter()
                        .find(|x| name_key(&x.name) == key || x.id == slug)
                    {
                        anyhow::bail!(
                            "{at}: {} already has terminal {} ({}); propose it by id instead",
                            t.component,
                            same.id,
                            same.name
                        );
                    }
                    ensure!(
                        new_seen.insert((&t.component, key)),
                        "{at}: repeated terminal"
                    );
                }
                _ => anyhow::bail!(
                    "{at}: give either an existing terminal id, or a name and command for a new one"
                ),
            }
            ensure!(
                one_line(&t.ready_when, READY_LIMIT),
                "{at}: ready text is one line of at most {READY_LIMIT} characters"
            );
            ensure!(
                t.stop_command
                    .as_deref()
                    .is_none_or(|c| one_line(c, COMMAND_LIMIT)),
                "{at}: stop commands are one line of at most {COMMAND_LIMIT} characters"
            );
            ensure!(!t.reason.trim().is_empty(), "{at}: give a reason");
            ensure!(
                t.reason.chars().count() <= REASON_LIMIT,
                "{at}: the reason is longer than {REASON_LIMIT} characters"
            );
        }
        if self.version == VERSION {
            let development: Vec<(&str, &str)> = self
                .terminals
                .iter()
                .filter_map(|t| Some((t.component.as_str(), t.terminal.as_deref()?)))
                .collect();
            crate::validation_proposals::validate_checks(
                project,
                scope,
                &self.checks,
                &self.missing_checks,
                &development,
            )?;
            // A new check and a new service in one component can't share a name.
            for check in &self.checks {
                if let Some(name) = &check.name {
                    ensure!(
                        !self.terminals.iter().any(|t| t.component == check.component
                            && t.name
                                .as_deref()
                                .is_some_and(|n| name_key(n) == name_key(name))),
                        "Check {} › {name}: a proposed Development terminal has that name",
                        check.component
                    );
                }
            }
        }
        if let Some(isolation) = &self.isolation {
            isolation.validate()?;
        }
        Ok(())
    }
}

impl Isolation {
    /// Bounded one-line entries; parallel runs are safe only without blockers.
    ///
    /// # Errors
    /// Fails for too many entries, empty or oversized text, or blockers with `parallelSafe`.
    pub fn validate(&self) -> Result<()> {
        ensure!(
            self.resources.len() <= MAX_RESOURCES && self.blockers.len() <= MAX_RESOURCES,
            "Report at most {MAX_RESOURCES} resources and {MAX_RESOURCES} blockers"
        );
        let filled = |text: &str, limit: usize| !text.trim().is_empty() && one_line(text, limit);
        for (n, r) in self.resources.iter().enumerate() {
            ensure!(
                filled(&r.name, NAME_LIMIT)
                    && filled(&r.kind, KIND_LIMIT)
                    && filled(&r.approach, REASON_LIMIT)
                    && filled(&r.evidence, REASON_LIMIT),
                "Isolation resource {}: give a one-line name, kind, approach and evidence",
                n + 1
            );
        }
        for (n, b) in self.blockers.iter().enumerate() {
            ensure!(
                filled(&b.name, NAME_LIMIT) && filled(&b.reason, REASON_LIMIT),
                "Isolation blocker {}: give a one-line name and reason",
                n + 1
            );
        }
        ensure!(
            !self.parallel_safe || self.blockers.is_empty(),
            "Set parallelSafe to false while blockers remain"
        );
        Ok(())
    }
}

fn trimmed(text: Option<String>) -> Option<String> {
    text.map(|s| s.trim().to_string())
}

/// What the detection session was launched with, retained privately with it.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Launch {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stack_id: Option<String>,
    #[serde(default)]
    pub component_ids: Vec<String>,
    #[serde(default)]
    pub auto: bool,
}

impl Launch {
    /// Read back from a detection session's environment.
    #[must_use]
    pub fn from_env(env: &BTreeMap<String, String>) -> Self {
        Self {
            stack_id: env.get(TARGET_ENV).cloned(),
            component_ids: env
                .get(SELECTION_ENV)
                .and_then(|s| serde_json::from_str(s).ok())
                .unwrap_or_default(),
            auto: env.get(AUTO_ENV).is_some_and(|v| v == "1"),
        }
    }
}

fn trimmed_check(c: &ProposedCheck) -> ProposedCheck {
    ProposedCheck {
        component: c.component.clone(),
        path: c.path.clone(),
        terminal: trimmed(c.terminal.clone()),
        name: trimmed(c.name.clone()),
        command: c.command.trim().into(),
        reason: c.reason.trim().into(),
    }
}

fn submit_in(
    store: &Path,
    project: &Project,
    session: &str,
    launch: &Launch,
    proposal: &StackProposal,
    now_ms: u64,
) -> Result<Pending> {
    let _guard = SUBMISSIONS.lock();
    proposal.validate(project, &launch.component_ids)?;
    let pending = Pending {
        id: uuid::Uuid::new_v4().to_string(),
        session_id: session.into(),
        submitted_ms: now_ms,
        version: proposal.version,
        checks: proposal.checks.iter().map(trimmed_check).collect(),
        missing_checks: proposal
            .missing_checks
            .iter()
            .map(|m| MissingCheck {
                component: m.component.clone(),
                reason: m.reason.trim().into(),
            })
            .collect(),
        isolation: proposal.isolation.clone(),
        component_ids: launch.component_ids.clone(),
        auto: launch.auto,
        name: proposal.name.trim().into(),
        stack_id: proposal.stack_id.clone(),
        ordered_startup: proposal.ordered_startup,
        worktree_setup: proposal.worktree_setup.as_ref().map(|setup| ProposedSetup {
            command: setup.command.trim().into(),
            reason: setup.reason.trim().into(),
        }),
        terminals: proposal
            .terminals
            .iter()
            .cloned()
            .map(|t| ProposedTerminal {
                terminal: trimmed(t.terminal),
                name: trimmed(t.name),
                command: trimmed(t.command),
                ready_when: t.ready_when.trim().into(),
                stop_command: t.stop_command.map(|c| c.trim().to_owned()),
                reason: t.reason.trim().into(),
                ..t
            })
            .collect(),
    };
    SUBMISSIONS.write_in(store, &project.root, &pending)?;
    Ok(pending)
}

fn read_in(store: &Path, root: &str) -> Result<Option<Pending>> {
    SUBMISSIONS.read_in(store, root)
}

fn clear_in(store: &Path, root: &str, id: &str) -> Result<bool> {
    SUBMISSIONS.clear_in::<Pending>(store, root, id)
}

/// Save an agent's proposal for review, replacing any earlier one.
///
/// # Errors
/// Fails if the proposal is invalid for `project` or can't be saved.
pub fn submit(
    project: &Project,
    session: &str,
    proposal: &StackProposal,
    launch: &Launch,
) -> Result<Pending> {
    submit_in(
        &SUBMISSIONS.dir()?,
        project,
        session,
        launch,
        proposal,
        crate::pty::now_ms(),
    )
}

/// The proposal awaiting review for the project at `root`.
///
/// # Errors
/// Fails if the file can't be read or parsed.
pub fn read(root: &str) -> Result<Option<Pending>> {
    read_in(&SUBMISSIONS.dir()?, root)
}

/// Forget the reviewed proposal `id`, unless a newer one has replaced it.
///
/// # Errors
/// Fails if the file can't be read or removed.
pub fn clear(root: &str, id: &str) -> Result<bool> {
    clear_in(&SUBMISSIONS.dir()?, root, id)
}

fn describe(t: &TerminalSpec) -> String {
    let kind = match t.kind {
        TerminalKind::Shell => "shell",
        TerminalKind::Task => "task",
        TerminalKind::Agent => "agent",
    };
    let role = match t.action {
        Some(TerminalAction::Development) => ", Development",
        Some(TerminalAction::Validation) => ", Validation",
        None => "",
    };
    let ready = if t.ready_when.is_empty() {
        String::new()
    } else {
        format!(", ready when `{}`", t.ready_when)
    };
    format!(
        "  - `{}`: {} ({kind}{role}{ready}){}{}",
        t.id,
        t.name,
        if t.command.is_empty() {
            String::new()
        } else {
            format!(": `{}`", t.command)
        },
        if t.stop_command.is_empty() {
            String::new()
        } else {
            format!("; stops with `{}`", t.stop_command)
        }
    )
}

/// The detection agent's briefing: components with their terminals, the
/// dependencies and stacks already on the map, and how to submit.
#[must_use]
pub fn stack_context(project: &Project) -> String {
    stack_context_for(project, None, &[])
}

/// Briefing for a new stack or a replacement of the stack with `stack_id`. A non-empty
/// `selection` narrows only the checks section.
#[must_use]
pub fn stack_context_for(
    project: &Project,
    stack_id: Option<&str>,
    selection: &[String],
) -> String {
    let mut out = format!(
        "# Patchbay run & test detection\n\nProject: {}\nRoot: {}\n\nWork out how to prepare, \
         run and test this project in a worktree, and what two copies running at the same time \
         would share. Submit it all as one proposal.\n\n## Components and their terminals\n\n",
        project.name, project.root
    );
    for c in &project.components {
        let _ = writeln!(
            out,
            "- `{}`: {} ({:?}) at `{}`",
            c.id, c.name, c.kind, c.path
        );
        if c.terminals.is_empty() {
            out.push_str("  - no terminals\n");
        }
        for t in &c.terminals {
            let _ = writeln!(out, "{}", describe(t));
        }
    }
    out.push_str("\n## Dependencies (`source → target`: source depends on target)\n\n");
    if project.links.is_empty() {
        out.push_str("None.\n");
    }
    for l in &project.links {
        let _ = writeln!(out, "- `{}` → `{}`", l.source, l.target);
    }
    out.push_str("\n## Stacks already on the map\n\n");
    if project.groups.is_empty() {
        out.push_str("None.\n");
    }
    for g in &project.groups {
        let _ = writeln!(
            out,
            "- {}: {} (id `{}`, orderedStartup: {}, readiness timeout: {}s)",
            g.name,
            g.component_ids.join(", "),
            g.id,
            g.ordered_startup,
            g.readiness_timeout_seconds
        );
    }
    if let Some(id) = stack_id {
        let _ = writeln!(
            out,
            "\n## Replace stack `{id}`\n\nInclude \"stackId\":\"{id}\" in your proposal. Correct or replace its commands, readiness conditions and component membership. Submit the complete resulting set of terminals, omitting obsolete ones; do not append duplicates. Reuse existing task terminal ids wherever possible. An empty set removes all members. The current configuration is listed above."
        );
    }
    let _ = writeln!(
        out,
        "\n## Current worktree setup\n\n{}",
        project
            .worktree_setup
            .as_ref()
            .map_or("None.", |s| s.command.as_str())
    );
    out.push_str(SECRETS);
    out.push_str(
        "\n## Run\n\nWork out how a developer runs this project locally: the long-running \
         processes that must be up together, such as databases and queues (often in \
         docker-compose files), API servers, workers, web or mobile dev servers, and native \
         development apps and simulators. Read \
         README files, package scripts, Makefiles, Procfiles, docker-compose files and \
         framework configuration, including native project files and shared run schemes. \
         Check whether local development requires Xcode, Simulator, Android Studio, or an emulator, \
         even when the project has no backend or dev server. Verify installed native app bundle \
         paths and executable availability using read-only checks before proposing commands. Names \
         and locations vary by tool version (for example, DeviceHub.app versus Simulator.app); do \
         not assume an app name from documentation is installed or registered with the OS launcher. \
         Prefer verified bundle paths when name lookup may fail. Propose documented native app launchers \
         as Development terminals so Start stack opens them; do not put them in worktreeSetup. \
         When a GUI launch command hands off to another process, keep its terminal attached to the \
         app (for example, use open -W on macOS); stack startup expects Development terminals to \
         stay running. Leave readyWhen empty for GUI launchers without readiness output. \
         Explain any manual destination selection or Run action still needed; opening an IDE or \
         simulator does not build, install, or launch the project app. \
         Prefer an existing task terminal that isn't a Validation \
         one, supplying command to replace its faulty command when needed; propose a new one \
         (with a name and a one-line command run from the component's \
         folder) only when none fits. \
         Include repeatable dependency installation, generated assets, required builds and actual app \
         launch in the Development command, chained with && so a failed preparation or build prevents launch. \
         Commands run relative to the component in the selected worktree; never hard-code another checkout. \
         Opening an IDE alone is not app launch. Report missing system tools, credentials and unavoidable \
         manual steps in the reasons without reading secrets. Leave tests and linters out of service terminals.\n\n\
         Every component a developer runs as an app belongs in the stack, not only servers: a \
         mobile or desktop app that talks to a backend gets its own Development terminal that \
         builds, installs and launches it, and `orderedStartup` starts it after the services it \
         uses. For an iOS app that means one command chaining `xcodebuild … -destination \
         'platform=iOS Simulator,id=<udid>' -derivedDataPath <folder in the worktree> build`, \
         `xcrun simctl boot` (tolerating an already booted device), `xcrun simctl install` and \
         `xcrun simctl launch --console-pty <udid> <bundle id>`, which stays attached to the app; \
         Android is similar with Gradle, `adb install` and `adb shell am start`.\n\n\
         For each terminal give `readyWhen`: text the process prints once it accepts \
         connections (matched case-insensitively, such as `Listening on`), or an empty string \
         when you can't tell. Readiness must be printed on every start, including when the \
         service is already running or was left running by an earlier crash: \
         `docker compose up <service>` attaches to a running container without printing its \
         startup log again, so its readiness text never appears. For Docker Compose services, \
         prefer `docker compose up -d --wait <service> && echo '<service> ready' && docker \
         compose logs -f --since 1s <service>` with that echoed marker as `readyWhen`; \
         `--wait` uses the service's healthcheck when it has one. End that marker with the \
         address the host reaches the service on (`echo \"web ready at \
         http://127.0.0.1:$PORT\"`): a container's own log names its port inside the \
         container, so Patchbay shows and checks an address the command prints itself first. \
         Set `orderedStartup` when some members depend on others, so dependencies start \
         first and each waits until ready.\n\n\
         Commands run through the user's login shell (`$SHELL -ilc`, often zsh), so write \
         POSIX sh. With `set -e`, a lookup that can find nothing (`grep`, `pgrep`, \
         `docker ps -q`, `xcrun simctl list … | grep`) inside `$(…)` or as a pipeline's last \
         command ends the script silently before its fallback runs; end it with `|| true`, \
         as in `U=$(xcrun simctl list devices available | grep -F \"$N (\" | grep -oE \
         '[0-9A-F-]{36}' || true); [ -n \"$U\" ] || U=$(xcrun simctl create …)`. A command \
         that gives up prints why before it exits (`|| { echo 'no simulator runtime' >&2; \
         exit 1; }`), so a failed start never leaves an empty terminal.\n\n\
         Unless `isolation.parallelSafe` is true, worktrees take turns with one copy of the \
         stack: Start in a worktree stops the copy running in another checkout and starts it \
         from the selected worktree. Images are shared between checkouts, so a compose start \
         command for a service built from the repository passes `--build` (`docker compose up \
         -d --build --wait <service>`) to run the selected worktree's code; never rely on \
         worktreeSetup to pre-build shared images. A terminal or worktreeSetup that needs a \
         daemon or service that may not be running (a database server, a simulator service) \
         starts it first when it isn't up, and its reason names that dependency. Patchbay \
         starts Docker itself (Colima or Docker Desktop) before a stack that uses it.\n\n",
    );
    let _ = writeln!(
        out,
        "Give `stopCommand` to every terminal whose work outlives its process: Patchbay \
         hangs up the terminal and force-kills it a second later, so detached containers, \
         containers with a restart policy, simulator apps and background daemons keep \
         running unless a stop command ends them. Patchbay runs it from the same folder with \
         the same environment before every stop, rollback after a failed start, and worktree \
         removal, waiting up to {grace} seconds in all. Examples: `docker compose stop <service>` and \
         `xcrun simctl terminate <udid> <bundle id>`. Leave it empty when the process's exit \
         ends everything.",
        grace = crate::pty::STOP_COMMAND_GRACE.as_secs(),
    );
    out.push_str(
        "\n## Checks\n\nFind each component's one-shot test, lint, type check and format check \
         commands in its documentation, scripts and test or static-check configuration. Use \
         check-only modes that exit after one run; leave out watchers, servers and automatic \
         fixes. Never run the checks. Commands run from the component folder; don't broaden a \
         check to other components. Reuse an unassigned task terminal with the same command \
         (give its terminal id, name null and its exact command); never repurpose Development, \
         shell or agent terminals, and don't propose validators that are already configured. \
         Give each check the component's `path` as listed above and file:line evidence in \
         `reason`. Report every component that has no Validation terminal yet: with checks, or \
         in `missingChecks` with the missing tooling or prerequisites.\n",
    );
    if !selection.is_empty() {
        let _ = writeln!(
            out,
            "\nFor checks, consider ONLY these components: {}. Report each of them.",
            selection
                .iter()
                .map(|id| format!("`{id}`"))
                .collect::<Vec<_>>()
                .join(", ")
        );
    }
    out.push_str(
        "\n## Parallel instances\n\nEach worktree may run its own copy of the app, and its \
         checks, while the main checkout's copy runs. Every Development and Validation terminal \
         and worktreeSetup gets PATCHBAY_INSTANCE (0 in the main checkout, 1, 2, … in \
         worktrees), PATCHBAY_INSTANCE_ID (`main` or the task id), PATCHBAY_PROJECT_ROOT (the \
         main checkout) and PATCHBAY_WORKTREE_ROOT (this checkout). List everything two \
         simultaneous copies would share: ports, database names, docker compose project names, \
         container names, sockets, caches and lock files (excluding a package manager's \
         concurrency-safe global cache or content-addressed store, which needs neither \
         isolating nor reporting as a blocker), simulators or emulators, and \
         anything else global. For each, either derive it from the instance variables in the \
         Development commands, checks or worktreeSetup, with shell defaults so the main \
         checkout behaves exactly as before (for example \
         `PORT=$((3000 + ${PATCHBAY_INSTANCE:-0}*10)) npm run dev` or \
         `COMPOSE_PROJECT_NAME=shop-${PATCHBAY_INSTANCE_ID:-main}`), and report it in \
         `isolation.resources`; or report it in `isolation.blockers` with the reason. Set \
         `isolation.parallelSafe` only when no blockers remain. When a value that needs \
         isolating appears only in a secret file (not in a template), report it as a blocker: \
         isolation is uncertain. Don't use templating; Patchbay sets only these variables.\n\n\
         The main checkout (instance 0) must keep exactly the names, ports and data it has \
         now: never rename its compose project, containers, volumes or databases. A compose \
         file's top-level `name:` is overridden by `COMPOSE_PROJECT_NAME`, so keep the current \
         name for instance 0 and suffix it only in worktrees, for example \
         `COMPOSE_PROJECT_NAME=shop$( [ \"${PATCHBAY_INSTANCE:-0}\" = 0 ] || echo \"-$PATCHBAY_INSTANCE\")`. \
         Use that same project name in every compose command, including any in worktreeSetup, \
         or a worktree rebuilds the main checkout's images. Fixed host ports in a compose file \
         can be replaced only in worktrees by a generated override file with `ports: !override` \
         (Docker Compose 2.24 or later), written into the worktree (by worktreeSetup or the \
         command itself) and selected with `COMPOSE_FILE`; never edit the tracked compose file \
         or change ports for instance 0. A native app built in a worktree needs that \
         worktree's backend address: pass it as a build setting override on the build command \
         line (for example `API_BASE_URL=https://host:<port>` after the `xcodebuild` \
         arguments, when Info.plist reads `$(API_BASE_URL)`), never by reading or editing \
         secret configuration files. Give each worktree its own simulator or emulator (for \
         example create one named after PATCHBAY_INSTANCE_ID when it doesn't exist) and \
         install any per-instance local certificate authority it must trust \
         (`xcrun simctl keychain <udid> add-root-cert`).\n",
    );
    out.push_str(
        "\n## Worktree setup\n\nCheck dependency installation, gitignored environment files \
         and generated assets a fresh worktree needs. Propose worktreeSetup: {command, reason}, \
         with file:line evidence, whenever a fresh worktree would lack dependencies or files its \
         builds or checks need. The command runs once from the worktree root \
         before implementation; use PATCHBAY_PROJECT_ROOT and PATCHBAY_WORKTREE_ROOT for paths. \
         It may copy gitignored secret files from $PATCHBAY_PROJECT_ROOT without reading them \
         (`cp -n`, never symlinks). Put per-instance values in a generated override file the \
         app's loader reads after .env (for example .env.patchbay.local) or on the command \
         line, never in edits to .env. This is not a stack-start hook: starting a stack does not \
         rerun worktreeSetup. Keep services and native app launchers in terminals. Omit \
         worktreeSetup when no preparation change is needed. The user reviews the proposal; \
         detection another agent triggered is applied at once, and its worktree setup is \
         approved and run in that agent's worktree.\n\n\
         For dependencies, here and in Development commands, assume no particular tool: work \
         out each part's own package manager and toolchain, in any language, from its \
         lockfiles, manifests, version pins and configuration. Never switch the project to \
         another tool or change its lockfile or configuration; use the tool's locked or frozen \
         install mode where it has one. Among the options that tool and version support, \
         choose the one that adds the least disk use per worktree:\n\
         1. A shared global cache or content-addressed store that the worktree uses directly \
         or through links or copy-on-write clones. Links and clones usually need the store and \
         worktree on the same volume. A tool that fetches into such a cache on demand during \
         builds may need no setup command. When the store is concurrency-safe, it needs \
         neither per-instance isolation nor reporting in `isolation.blockers`.\n\
         2. A copy-on-write clone of the main checkout's dependency folder, only when \
         `PATCHBAY_WORKTREE_ROOT` differs from `PATCHBAY_PROJECT_ROOT` (never self-clone in \
         the main checkout), the platform and filesystem support it, the folder works from \
         another path (a Python virtualenv doesn't), and the command first checks that both \
         lockfiles match. Skip cloning when the target dependency folder already exists (and \
         when a Development command re-runs, keep it up to date with the normal install). \
         Because matching lockfiles don't prove the main checkout's folder is current, also \
         verify it matches its lockfile with the tool's own check or run the tool's locked, \
         offline-preferring install on the clone afterwards. If cloning isn't eligible or \
         fails, remove only a partial copy created by that clone attempt (never an existing \
         dependency folder or the main checkout's) and run the normal install.\n\
         3. A normal install that prefers the local cache or offline packages. This saves \
         downloads, not disk.\n\n\
         Never symlink a mutable dependency folder between worktrees: an install in one would \
         change the others. Don't share build output where concurrent worktrees would contend \
         for it or corrupt it. Write the command for the user's platform, shell (`$SHELL -ilc` \
         POSIX sh on Unix, `cmd.exe` on Windows) and filesystem, and record that scope in the \
         reason. Also say in the reason why it is the most storage-efficient safe option for \
         that tool.\n",
    );
    out.push_str(
        "\n## Verify before submitting\n\nCheck each command you propose with read-only \
         commands and cite what you saw in its reason: `docker compose version` (2.24 or later \
         for `!override`), and `docker compose config` with the proposed environment and files \
         to confirm the project name and published ports for instance 0 and instance 1; \
         `xcodebuild -list` for the scheme, `xcrun simctl list devices available` for the \
         destination, and the bundle identifier and build setting names from the project \
         files and Info.plist; that each `readyWhen` is printed by the proposed command itself \
         on every start; and that every terminal either ends all of its work when its process \
         exits or has a `stopCommand`. Syntax-check every command and stop command with \
         `\"$SHELL\" -n -c '<command>'`. Run each command's read-only lookups (`xcrun simctl \
         list`, `docker ps`, `adb devices`, `docker compose config`) as the main checkout and \
         again as a worktree that has never started (`PATCHBAY_INSTANCE=1` and a \
         `PATCHBAY_INSTANCE_ID` no simulator, emulator or compose project uses yet), and confirm \
         both reach the step that creates or starts what is missing, without running that \
         step; a lookup that finds nothing must not end the script. Never start, stop, build \
         or install anything while verifying. Say in the reason what you could not verify.\n",
    );
    let _ = write!(
        out,
        "\n## Submit\n\nOnly read; don't edit project files, install anything, start servers or \
         run checks. Use only the component and terminal ids above. Give each terminal a reason \
         with file:line evidence. Every list may be empty. The values in the JSON below are \
         illustrative, not defaults: use this project's own tools, commands and files.\n\n\
         Submit JSON {{\"version\":{VERSION},\"name\":\"Local stack\",\"orderedStartup\":true,\
         \"terminals\":[{{\"component\":\"api\",\"terminal\":\"dev\",\"readyWhen\":\"Listening on\",\
         \"reason\":\"api/package.json:7 runs the server\"}},{{\"component\":\"api\",\"name\":\"Postgres\",\
         \"command\":\"docker compose up -d --wait db && echo 'db ready' && docker compose logs -f --since 1s db\",\
         \"readyWhen\":\"db ready\",\"stopCommand\":\"docker compose stop db\",\
         \"reason\":\"docker-compose.yml:3 defines the database with a healthcheck\"}}],\
         \"checks\":[{{\"component\":\"api\",\"path\":\"api\",\"terminal\":null,\"name\":\"Tests\",\
         \"command\":\"npm test -- --run\",\"reason\":\"api/package.json:10\"}}],\
         \"missingChecks\":[{{\"component\":\"web\",\"reason\":\"no test or lint tooling configured\"}}],\
         \"worktreeSetup\":{{\"command\":\"<this project's own locked install command>\",\
         \"reason\":\"<lockfile:line, and why this is the most storage-efficient safe option>\"}},\
         \"isolation\":{{\"parallelSafe\":true,\"resources\":[{{\"name\":\"API port\",\"kind\":\"port\",\
         \"approach\":\"PORT=$((3000 + ${{PATCHBAY_INSTANCE:-0}}*10))\",\"evidence\":\"api/src/server.ts:4 reads PORT\"}}],\
         \"blockers\":[]}}}} by piping it to {} on \
         standard input; don't write it to a file. Submitting again replaces the earlier \
         proposal.\n",
        context::agent_command("propose-stack --file -")
    );
    out
}

/// Files the detection agent must never open, search or print. Enforced for detection
/// sessions by `agent_hooks` (`SECRET_GUARD_ENV`), best effort for shell commands.
const SECRETS: &str = "\n## Secret files\n\nNever open, cat, grep or search .env, .env.*, \
     *.pem, *.key, *.p12, id_*, credentials*, secrets*, .npmrc, .netrc, *.tfvars, .aws/ or \
     .ssh/, and never search hidden or ignored files (no `rg --hidden`/`-uu`, no recursive grep \
     without excludes). Only .env.example, .env.sample and .env.template may be read, and only \
     for variable names. Learn that a secret file exists from `ls` or `git check-ignore` alone. \
     Patchbay blocks these reads.\n";

/// The stack detection terminal and its launch for `preset`, at the project root.
///
/// # Errors
/// Fails for a preset that isn't an agent, briefing I/O, or a rejected policy check.
pub fn prepare(
    project: &Project,
    preset: &TerminalSpec,
    policy: &dyn Policy,
) -> Result<(TerminalSpec, SessionSpec)> {
    prepare_for(project, preset, &Launch::default(), policy)
}

/// Prepare detection for `launch`: replacing a stable stack id (failing if it no longer
/// exists), narrowing checks to a component selection, and marking a detection an agent
/// triggered. The session reads no secret files (`agent_hooks::SECRET_GUARD_ENV`).
///
/// # Errors
/// Fails for an unknown stack or component, invalid preset, briefing I/O or a rejected
/// policy check.
pub fn prepare_for(
    project: &Project,
    preset: &TerminalSpec,
    launch: &Launch,
    policy: &dyn Policy,
) -> Result<(TerminalSpec, SessionSpec)> {
    if let Some(id) = &launch.stack_id {
        ensure!(
            project.groups.iter().any(|g| &g.id == id),
            "Unknown stack {id}"
        );
    }
    for id in &launch.component_ids {
        ensure!(project.component(id).is_some(), "Unknown component {id}");
    }
    let mut terminal = preset.clone();
    terminal.id = STACK_TERMINAL.into();
    terminal.name = format!("Detect run & test · {}", preset.name);
    let mut env = BTreeMap::new();
    if let Some(id) = &launch.stack_id {
        env.insert(TARGET_ENV.into(), id.clone());
    }
    if !launch.component_ids.is_empty() {
        env.insert(
            SELECTION_ENV.into(),
            serde_json::to_string(&launch.component_ids)?,
        );
    }
    if launch.auto {
        env.insert(AUTO_ENV.into(), "1".into());
    }
    env.insert(crate::agent_hooks::SECRET_GUARD_ENV.into(), "1".into());
    let spec = context::job_agent_spec(
        project,
        &terminal,
        &stack_context_for(project, launch.stack_id.as_deref(), &launch.component_ids),
        project.external_dirs(),
        MAP_SCOPE,
        PROMPT,
        env,
        policy,
    )?;
    Ok((terminal, spec))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn project() -> Project {
        serde_json::from_value(json!({
            "schemaVersion": 4, "name": "shop", "root": "/tmp/shop",
            "components": [
                {"id":"api","name":"API","kind":"backend","path":"api","terminals":[
                    {"id":"dev","name":"Dev","kind":"task","command":"npm run dev"},
                    {"id":"test","name":"Test","kind":"task","command":"npm test","action":"validation"},
                    {"id":"agent","name":"Claude","kind":"agent","command":"claude"}
                ]},
                {"id":"web","name":"Web","kind":"frontend","path":"web","terminals":[]}
            ],
            "links": [{"id":"web->api","source":"web","target":"api"}],
            "groups": [{"id":"g","name":"Old","componentIds":["api"]}]
        }))
        .unwrap()
    }
    fn proposal(terminals: serde_json::Value) -> StackProposal {
        serde_json::from_value(
            json!({"version":1,"name":"Local stack","orderedStartup":true,"terminals":terminals}),
        )
        .unwrap()
    }

    #[test]
    fn validation_names_the_offending_entry() {
        let p = project();
        let existing = json!({"component":"api","terminal":"dev","readyWhen":"Listening","reason":"api/package.json:3"});
        let new = json!({"component":"web","name":"Vite","command":"npx vite","reason":"web/vite.config.ts:1"});
        assert!(proposal(json!([existing, new])).validate(&p, &[]).is_ok());
        // Names repeat only within a component.
        let web_dev = json!({"component":"web","name":"Dev","command":"npm run dev","reason":"x"});
        assert!(
            proposal(json!([existing, web_dev]))
                .validate(&p, &[])
                .is_ok()
        );
        for (terminals, error) in [
            (json!([]), "needs terminals, checks"),
            (
                json!([{"component":"db","terminal":"dev","reason":"x"}]),
                "unknown component db",
            ),
            (
                json!([{"component":"api","terminal":"nope","reason":"x"}]),
                "unknown terminal nope",
            ),
            (
                json!([{"component":"api","terminal":"dev","command":" ","reason":"x"}]),
                "commands are one line",
            ),
            (
                json!([{"component":"api","terminal":"dev","command":"a\nb","reason":"x"}]),
                "commands are one line",
            ),
            (
                json!([{"component":"api","terminal":"agent","reason":"x"}]),
                "only task terminals",
            ),
            (
                json!([{"component":"api","terminal":"test","reason":"x"}]),
                "test is a Validation terminal",
            ),
            (
                json!([{"component":"web","name":"Vite","reason":"x"}]),
                "either an existing terminal id",
            ),
            (
                json!([{"component":"api","terminal":"dev","name":"Dev","command":"x","reason":"x"}]),
                "either an existing terminal id",
            ),
            (
                json!([{"component":"web","name":"Vite","command":"a\nb","reason":"x"}]),
                "commands are one line",
            ),
            (
                json!([existing, existing]),
                "Terminal 2 (api › dev): repeated",
            ),
            (
                json!([new, {"component":"web","name":" vite ","command":"vite","reason":"x"}]),
                "Terminal 2 (web ›  vite ): repeated",
            ),
            (
                json!([{"component":"api","name":"DEV","command":"npm start","reason":"x"}]),
                "api already has terminal dev (Dev); propose it by id",
            ),
            (
                json!([{"component":"api","name":"Test","command":"vitest","reason":"x"}]),
                "api already has terminal test (Test)",
            ),
            (
                json!([{"component":"api","terminal":"dev","readyWhen":"a\nb","reason":"x"}]),
                "ready text",
            ),
            (
                json!([{"component":"api","terminal":"dev","reason":" "}]),
                "give a reason",
            ),
        ] {
            let err = proposal(terminals)
                .validate(&p, &[])
                .unwrap_err()
                .to_string();
            assert!(err.contains(error), "{err}");
        }
        let mut unnamed = proposal(json!([existing]));
        unnamed.name = " ".into();
        assert!(unnamed.validate(&p, &[]).is_err());
        let mut v3 = proposal(json!([existing]));
        v3.version = 3;
        assert!(v3.validate(&p, &[]).is_err());
        assert!(
            serde_json::from_value::<StackProposal>(
                json!({"version":1,"name":"x","terminals":[],"extra":1})
            )
            .is_err()
        );
    }

    #[test]
    fn replacement_targets_a_stable_id_and_persists_corrected_commands() {
        let project = project();
        let mut replacement = proposal(json!([{
            "component":"api", "terminal":"dev", "command":" npm ci && npm run dev ",
            "readyWhen":"", "reason":"package.json:3"
        }]));
        replacement.stack_id = Some("g".into());
        replacement.name = "Corrected stack".into();
        assert!(replacement.validate(&project, &[]).is_ok());
        let store = std::env::temp_dir().join(format!("patchbay-stack-{}", uuid::Uuid::new_v4()));
        let pending =
            submit_in(&store, &project, "s", &Launch::default(), &replacement, 1).unwrap();
        assert_eq!(pending.stack_id.as_deref(), Some("g"));
        assert_eq!(
            pending.terminals[0].command.as_deref(),
            Some("npm ci && npm run dev")
        );
        assert_eq!(read_in(&store, &project.root).unwrap(), Some(pending));
        replacement.terminals.clear();
        assert!(
            replacement.validate(&project, &[]).is_ok(),
            "can remove all members"
        );
        replacement.stack_id = Some("missing".into());
        assert!(
            replacement
                .validate(&project, &[])
                .unwrap_err()
                .to_string()
                .contains("Unknown stack")
        );
        let text = stack_context_for(&project, Some("g"), &[]);
        assert!(text.contains("Include \"stackId\":\"g\""));
        assert!(text.contains("omitting obsolete ones"));
        assert!(text.contains("chained with &&"));
        assert!(text.contains("selected worktree"));
        let _ = std::fs::remove_dir_all(store);
    }

    #[test]
    fn preparation_is_optional_validated_and_persisted() {
        let p = project();
        let mut proposal = proposal(json!([]));
        assert!(proposal.worktree_setup.is_none());
        assert!(proposal.validate(&p, &[]).is_err());
        proposal.worktree_setup = Some(ProposedSetup {
            command: " npm ci ".into(),
            reason: " package-lock.json:1 ".into(),
        });
        assert!(proposal.validate(&p, &[]).is_ok());
        let store = std::env::temp_dir().join(format!("patchbay-stack-{}", uuid::Uuid::new_v4()));
        let pending = submit_in(&store, &p, "s", &Launch::default(), &proposal, 1).unwrap();
        let setup = pending.worktree_setup.as_ref().unwrap();
        assert_eq!(setup.command, "npm ci");
        assert_eq!(setup.reason, "package-lock.json:1");
        assert_eq!(read_in(&store, &p.root).unwrap(), Some(pending));
        for command in [
            "",
            "  ",
            "npm ci\nnpm start",
            &"x".repeat(COMMAND_LIMIT + 1),
        ] {
            proposal.worktree_setup.as_mut().unwrap().command = command.into();
            assert!(proposal.validate(&p, &[]).is_err());
        }
        proposal.worktree_setup.as_mut().unwrap().command = "npm ci".into();
        proposal.worktree_setup.as_mut().unwrap().reason = " ".into();
        assert!(proposal.validate(&p, &[]).is_err());
        let mut old = serde_json::to_value(
            submit_in(
                &store,
                &p,
                "s",
                &Launch::default(),
                &self::proposal(json!([{
                    "component": "api", "terminal": "dev", "reason": "Makefile:1"
                }])),
                2,
            )
            .unwrap(),
        )
        .unwrap();
        old.as_object_mut().unwrap().remove("worktreeSetup");
        assert!(
            serde_json::from_value::<Pending>(old)
                .unwrap()
                .worktree_setup
                .is_none()
        );
        let _ = std::fs::remove_dir_all(store);
    }

    #[test]
    fn names_match_ignoring_case_and_spacing() {
        let mut p = project();
        p.components[0].terminals.push(
            serde_json::from_value(
                json!({"id":"serve","name":"Web  Server","kind":"task","command":"npm start"}),
            )
            .unwrap(),
        );
        let err = proposal(json!([
            {"component":"api","name":" web\tserver ","command":"node server.js","reason":"x"}
        ]))
        .validate(&p, &[])
        .unwrap_err()
        .to_string();
        assert!(err.contains("api already has terminal serve"), "{err}");
        let err = proposal(json!([
            {"component":"web","name":"Vite  Dev","command":"vite","reason":"x"},
            {"component":"web","name":"vite dev","command":"npx vite","reason":"x"}
        ]))
        .validate(&p, &[])
        .unwrap_err()
        .to_string();
        assert!(
            err.contains("Terminal 2 (web › vite dev): repeated"),
            "{err}"
        );
    }

    #[test]
    fn submissions_are_trimmed_and_clear_only_themselves() {
        let store = std::env::temp_dir().join(format!("patchbay-stack-{}", uuid::Uuid::new_v4()));
        let p = project();
        let terminals = json!([
            {"component":"web","name":" Vite ","command":" npx vite ","readyWhen":" ready in ","reason":" web/vite.config.ts:1 "}
        ]);
        let first = submit_in(
            &store,
            &p,
            "s-1",
            &Launch::default(),
            &proposal(terminals.clone()),
            10,
        )
        .unwrap();
        assert_eq!(first.terminals[0].name.as_deref(), Some("Vite"));
        assert_eq!(first.terminals[0].command.as_deref(), Some("npx vite"));
        assert_eq!(first.terminals[0].ready_when, "ready in");
        assert!(first.ordered_startup);
        assert_eq!(read_in(&store, &p.root).unwrap().as_ref(), Some(&first));
        let second = submit_in(
            &store,
            &p,
            "s-1",
            &Launch::default(),
            &proposal(terminals),
            10,
        )
        .unwrap();
        assert_ne!(first.id, second.id);
        assert!(
            !clear_in(&store, &p.root, &first.id).unwrap(),
            "a newer submission stays"
        );
        assert!(clear_in(&store, &p.root, &second.id).unwrap());
        assert_eq!(read_in(&store, &p.root).unwrap(), None);
        let _ = std::fs::remove_dir_all(store);
    }

    #[test]
    fn briefing_lists_terminals_stacks_and_the_submit_command() {
        let text = stack_context(&project());
        assert!(text.contains("- `dev`: Dev (task): `npm run dev`"));
        assert!(text.contains("- `web` → `api`"));
        assert!(text.contains("- Old: api"));
        assert!(text.contains("agent propose-stack --file -"));
        assert!(text.contains("worktreeSetup"));
        assert!(text.contains("starting a stack does not rerun worktreeSetup"));
        assert!(text.contains("Xcode, Simulator, Android Studio, or an emulator"));
        assert!(text.contains("as Development terminals so Start stack opens them"));
        assert!(text.contains("do not put them in worktreeSetup"));
        assert!(text.contains("passes `--build`"));
        assert!(text.contains("never rely on worktreeSetup to pre-build shared images"));
        assert!(text.contains("its reason names that dependency"));
        assert!(text.contains("DeviceHub.app versus Simulator.app"));
        assert!(text.contains("Verify installed native app bundle"));
        assert!(text.contains("Prefer verified bundle paths when name lookup may fail"));
        assert!(text.contains("open -W on macOS"));
        assert!(text.contains("does not build, install, or launch the project app"));
        let mut configured = project();
        configured.worktree_setup = Some(crate::model::WorktreeSetup {
            command: "npm ci".into(),
        });
        assert!(stack_context(&configured).contains("npm ci"));
    }

    fn v2(value: serde_json::Value) -> StackProposal {
        let mut base = json!({"version":2,"name":"Local stack","terminals":[]});
        base.as_object_mut()
            .unwrap()
            .extend(value.as_object().unwrap().clone());
        serde_json::from_value(base).unwrap()
    }

    #[test]
    fn version_two_carries_checks_and_isolation_and_version_one_still_parses() {
        let p = project();
        let check = json!({"component":"web","path":"web","name":"Lint","command":"npm run lint","reason":"web/package.json:4"});
        let proposal = v2(json!({
            "terminals":[{"component":"api","terminal":"dev","reason":"api/package.json:3"}],
            "checks":[check],
            "isolation":{"parallelSafe":true,"resources":[{"name":"API port","kind":"port",
                "approach":"PORT=$((3000 + ${PATCHBAY_INSTANCE:-0}*10))","evidence":"api/server.ts:2"}]}
        }));
        // `api` already has a validator, so only `web` needs a report.
        proposal.validate(&p, &[]).unwrap();
        let store = std::env::temp_dir().join(format!("patchbay-stack-{}", uuid::Uuid::new_v4()));
        let launch = Launch {
            stack_id: None,
            component_ids: vec!["web".into()],
            auto: true,
        };
        let pending = submit_in(&store, &p, "s", &launch, &proposal, 1).unwrap();
        assert_eq!(pending.version, 2);
        assert_eq!(pending.checks.len(), 1);
        assert!(pending.auto);
        assert_eq!(pending.component_ids, ["web"]);
        assert!(pending.isolation.as_ref().unwrap().parallel_safe);
        // A submission saved before version 2 reads as version 1 without checks.
        let mut old = serde_json::to_value(&pending).unwrap();
        for key in [
            "version",
            "checks",
            "missingChecks",
            "isolation",
            "componentIds",
            "auto",
        ] {
            old.as_object_mut().unwrap().remove(key);
        }
        let old: Pending = serde_json::from_value(old).unwrap();
        assert_eq!((old.version, old.checks.len(), old.auto), (1, 0, false));
        let _ = std::fs::remove_dir_all(store);

        for (value, scope, error) in [
            (
                json!({"terminals":[{"component":"api","terminal":"dev","reason":"x"}]}),
                vec![],
                "missingChecks explanation for web",
            ),
            (
                json!({"checks":[check]}),
                vec!["api".to_string()],
                "outside the selection",
            ),
            (
                json!({"missingChecks":[{"component":"web","reason":"none"}],
                    "isolation":{"parallelSafe":true,"blockers":[{"name":"db","reason":"fixed name"}]}}),
                vec![],
                "parallelSafe to false",
            ),
            (
                json!({"missingChecks":[{"component":"web","reason":"none"}],
                    "isolation":{"parallelSafe":false,"resources":[{"name":"x","kind":"port","approach":" ","evidence":"e"}]}}),
                vec![],
                "Isolation resource 1",
            ),
            (
                json!({"terminals":[{"component":"web","name":"Lint","command":"vite","reason":"x"}],
                    "checks":[check]}),
                vec![],
                "a proposed Development terminal has that name",
            ),
        ] {
            let err = v2(value).validate(&p, &scope).unwrap_err().to_string();
            assert!(err.contains(error), "{err}");
        }
        let mut v1 = v2(json!({"missingChecks":[{"component":"web","reason":"none"}]}));
        v1.version = 1;
        let err = v1.validate(&p, &[]).unwrap_err().to_string();
        assert!(err.contains("need \"version\":2"), "{err}");
    }

    #[test]
    fn stop_commands_are_one_line_trimmed_and_listed_in_the_briefing() {
        let store = std::env::temp_dir().join(format!("patchbay-stack-{}", uuid::Uuid::new_v4()));
        let mut p = project();
        let db = json!({"component":"api","name":"Postgres","command":"docker compose up -d --wait db",
            "readyWhen":"db ready","stopCommand":"  docker compose stop db ","reason":"compose.yml:3"});
        let pending = submit_in(
            &store,
            &p,
            "s-1",
            &Launch::default(),
            &proposal(json!([db])),
            10,
        )
        .unwrap();
        assert_eq!(
            pending.terminals[0].stop_command.as_deref(),
            Some("docker compose stop db")
        );
        let broken = json!({"component":"api","terminal":"dev","stopCommand":"a\nb","reason":"x"});
        let error = proposal(json!([broken])).validate(&p, &[]).unwrap_err();
        assert!(
            error.to_string().contains("stop commands are one line"),
            "{error}"
        );
        p.components[0].terminals[0].stop_command = "docker compose stop".into();
        assert!(stack_context(&p).contains("stops with `docker compose stop`"));
        let _ = std::fs::remove_dir_all(store);
    }

    #[test]
    fn briefing_requires_repeatable_readiness_stop_commands_app_launch_and_verification() {
        let text = stack_context(&project());
        for part in [
            "Readiness must be printed on every start",
            "docker compose up -d --wait",
            "Give `stopCommand`",
            "xcrun simctl launch --console-pty",
            "Every component a developer runs as an app belongs in the stack",
            "must keep exactly the names, ports and data it has",
            "`ports: !override`",
            "## Verify before submitting",
            "docker compose config",
            "xcrun simctl list devices available",
            "end it with `|| true`",
            "-n -c '<command>'",
            "PATCHBAY_INSTANCE=1",
            "an address the command prints itself first",
        ] {
            assert!(text.contains(part), "{part}");
        }
        // The example the agent copies is itself a well-formed proposal.
        let example = text
            .split("Submit JSON ")
            .nth(1)
            .and_then(|rest| rest.split(" by piping").next())
            .unwrap();
        let example: StackProposal = serde_json::from_str(example).unwrap();
        assert_eq!(
            example.terminals[1].stop_command.as_deref(),
            Some("docker compose stop db")
        );
        assert_eq!(example.terminals[1].ready_when, "db ready");
        // Its setup command is a placeholder, so no package manager reads as the default.
        assert_eq!(
            example.worktree_setup.unwrap().command,
            "<this project's own locked install command>"
        );
    }

    #[test]
    fn briefing_asks_for_stack_agnostic_storage_efficient_dependencies() {
        let text = stack_context(&project());
        let (_, parallel) = text.split_once("## Parallel instances").unwrap();
        let (parallel, _) = parallel.split_once("## Worktree setup").unwrap();
        assert!(parallel.contains("concurrency-safe global cache or content-addressed store"));
        let (_, setup) = text.split_once("## Worktree setup").unwrap();
        let (setup, submit) = setup.split_once("## Verify before submitting").unwrap();
        let mut rest = setup;
        // In order: the storage options are ranked by disk use.
        for part in [
            "whenever a fresh worktree would lack dependencies",
            "here and in Development commands",
            "assume no particular tool",
            "Never switch the project to another tool or change its lockfile",
            "1. A shared global cache or content-addressed store",
            "neither per-instance isolation nor reporting in `isolation.blockers`",
            "2. A copy-on-write clone",
            "`PATCHBAY_WORKTREE_ROOT` differs from `PATCHBAY_PROJECT_ROOT`",
            "both lockfiles match",
            "Skip cloning when the target dependency folder already exists",
            "matching lockfiles don't prove the main checkout's folder is current",
            "partial copy created by that clone attempt",
            "run the normal install",
            "3. A normal install that prefers the local cache",
            "saves downloads, not disk",
            "Never symlink a mutable dependency folder between worktrees",
            "Don't share build output",
            "the user's platform, shell (`$SHELL -ilc` POSIX sh on Unix, `cmd.exe` on Windows)",
            "the most storage-efficient safe option",
        ] {
            let Some((_, after)) = rest.split_once(part) else {
                panic!("missing or out of order: {part}");
            };
            rest = after;
        }
        assert!(!setup.contains("npm"));
        assert!(submit.contains("illustrative, not defaults"));
    }

    #[test]
    fn briefing_covers_checks_isolation_and_secrets_and_detection_is_guarded() {
        let text = stack_context_for(&project(), None, &["web".into()]);
        for part in [
            "## Checks",
            "Never run the checks",
            "consider ONLY these components: `web`",
            "## Parallel instances",
            "PATCHBAY_INSTANCE (0 in the main checkout",
            "${PATCHBAY_INSTANCE:-0}",
            "isolation.blockers",
            "## Secret files",
            "Only .env.example, .env.sample and .env.template may be read",
            "git check-ignore",
            "cp -n",
            ".env.patchbay.local",
            "\"version\":2",
        ] {
            assert!(text.contains(part), "{part}");
        }
        assert!(!text.contains("inspect dependency installation, ignored environment files"));
        assert!(!stack_context(&project()).contains("consider ONLY"));
        let preset: TerminalSpec = serde_json::from_value(
            json!({"id":"claude","name":"Claude","kind":"agent","command":"claude"}),
        )
        .unwrap();
        let launch = Launch {
            stack_id: Some("g".into()),
            component_ids: vec!["web".into()],
            auto: true,
        };
        let (terminal, spec) =
            prepare_for(&project(), &preset, &launch, &crate::policy::AllowAll).unwrap();
        assert_eq!(terminal.id, STACK_TERMINAL);
        assert_eq!(spec.env[crate::agent_hooks::SECRET_GUARD_ENV], "1");
        assert_eq!(Launch::from_env(&spec.env), launch);
        crate::context::remove_owned_briefing_file(&crate::context::owned_briefing(&spec).unwrap());
        let unknown = Launch {
            component_ids: vec!["db".into()],
            ..Launch::default()
        };
        assert!(prepare_for(&project(), &preset, &unknown, &crate::policy::AllowAll).is_err());
    }
}
