use anyhow::{Context, Result, bail};
use clap::{Parser, Subcommand};
use patchbay_core::agent_bridge::StoryEdit;
use patchbay_core::stories::{StoryDraft, StoryKind, StoryStatus};
use patchbay_core::{Project, context, detect, extensions::Registry};
use std::path::{Path, PathBuf};

#[derive(Parser)]
#[command(
    name = "patchbay-cli",
    about = "Inspect Patchbay component maps from the command line"
)]
struct Cli {
    #[command(subcommand)]
    cmd: Cmd,
}

fn parse_story_value<T: serde::de::DeserializeOwned>(value: &str) -> serde_json::Result<T> {
    serde_json::from_value(value.into())
}

fn parse_inspect_section(
    value: &str,
) -> std::result::Result<patchbay_core::orchestration::chat::InspectSection, String> {
    serde_json::from_value(serde_json::Value::String(value.to_owned())).map_err(|_| {
        "Expected one of: messages, requests, rounds, sessions, worktrees, presets, checkpoint, auto, roles".into()
    })
}

#[derive(Subcommand)]
enum Cmd {
    /// Use configured actions in the desktop agent's fixed launch task.
    Agent {
        #[command(subcommand)]
        command: AgentCmd,
    },
    /// Inspect and control independent local terminal sessions.
    Sessions {
        #[command(subcommand)]
        command: SessionsCmd,
    },
    /// List local extensions and validation errors.
    Extensions,
    /// Print subscription usage for configured providers.
    Usage,
    /// Print the component map Patchbay would suggest for a repository.
    Detect {
        #[arg(default_value = ".")]
        dir: PathBuf,
    },
    /// Print a planner briefing for selected component ids, or the whole project.
    Plan {
        #[arg(long, default_value = ".")]
        dir: PathBuf,
        component_ids: Vec<String>,
    },
    /// Print the context an agent terminal on a component receives.
    Context {
        component: String,
        #[arg(long, default_value = ".")]
        dir: PathBuf,
    },
}

/// The saved map if there is one, otherwise a detected one.
fn open(dir: &Path) -> Result<Project> {
    let root = dir
        .canonicalize()
        .with_context(|| format!("{}", dir.display()))?;
    match Project::load(&root)? {
        Some(p) => Ok(p),
        None => detect::detect_with(&root, &Registry::load().detectors()),
    }
}

fn main() -> Result<()> {
    let registry = Registry::load();
    match Cli::parse().cmd {
        Cmd::Agent { command } => {
            if !agent(command)? {
                std::process::exit(1);
            }
        }
        Cmd::Sessions { command } => sessions(command)?,
        Cmd::Usage => println!(
            "{}",
            serde_json::to_string_pretty(&patchbay_core::usage::refresh(
                patchbay_core::pty::now_ms()
            ))?
        ),
        Cmd::Extensions => println!("{}", serde_json::to_string_pretty(&registry)?),
        Cmd::Detect { dir } => {
            let root = dir.canonicalize()?;
            println!(
                "{}",
                serde_json::to_string_pretty(&detect::detect_with(&root, &registry.detectors())?)?
            );
        }
        Cmd::Plan { dir, component_ids } => {
            let project = open(&dir)?;
            for id in &component_ids {
                if project.component(id).is_none() {
                    bail!("unknown component {id}");
                }
            }
            print!(
                "{}",
                context::plan_context(
                    &project,
                    &component_ids,
                    &registry.sections(
                        &project,
                        &component_ids,
                        &[PathBuf::from(&project.root)],
                        vec![],
                    )
                )
            );
        }
        Cmd::Context { component, dir } => {
            let project = open(&dir)?;
            let Some(c) = project
                .components
                .iter()
                .find(|c| c.id == component || c.name == component)
            else {
                bail!("no component named {component}");
            };
            print!(
                "{}",
                context::component_context(
                    &project,
                    &c.id,
                    &registry.sections(
                        &project,
                        std::slice::from_ref(&c.id),
                        &[PathBuf::from(&project.root)],
                        vec![],
                    )
                )
            );
        }
    }
    Ok(())
}

#[derive(Subcommand)]
enum SessionsCmd {
    List,
    /// Attach to a live process; Ctrl+] detaches without stopping it.
    Attach {
        id: String,
    },
    Stop {
        id: String,
    },
    Resume {
        id: String,
    },
    SetConversation {
        id: String,
        conversation_id: String,
    },
    Forget {
        id: String,
    },
    /// Refuses while work runs unless --stop-running is explicit.
    Shutdown {
        #[arg(long)]
        stop_running: bool,
    },
}
fn sessions(command: SessionsCmd) -> Result<()> {
    use patchbay_core::session::{Client, Record, Request};
    let dir = patchbay_core::session::runtime_dir()?;
    let helper = std::env::current_exe()?.with_file_name(if cfg!(windows) {
        "patchbay-sessiond.exe"
    } else {
        "patchbay-sessiond"
    });
    if let SessionsCmd::Shutdown { stop_running } = command
        && let Some(protocol) = patchbay_core::session::retire_outdated(&dir, stop_running)?
    {
        eprintln!("Shut down an older session service (protocol {protocol}).");
        return Ok(());
    }
    let mut client = match command {
        SessionsCmd::Shutdown { .. } => Client::connect(&dir)?,
        _ => Client::ensure(&dir, &helper)?,
    };
    match command {
        SessionsCmd::List => println!(
            "{}",
            serde_json::to_string_pretty(&client.call::<Vec<Record>>(Request::List)?)?
        ),
        SessionsCmd::Stop { id } => client.call::<()>(Request::Stop { id })?,
        SessionsCmd::Resume { id } => println!(
            "{}",
            client.call::<String>(Request::Resume {
                id,
                request_id: format!(
                    "cli-{}-{:?}",
                    std::process::id(),
                    std::time::SystemTime::now()
                ),
                manual: false,
            })?
        ),
        SessionsCmd::SetConversation {
            id,
            conversation_id,
        } => client.call::<()>(Request::Conversation {
            id,
            conversation_id,
        })?,
        SessionsCmd::Forget { id } => client.call::<()>(Request::Forget { id })?,
        SessionsCmd::Shutdown { stop_running } => {
            client.call::<()>(Request::Shutdown { stop_running })?
        }
        SessionsCmd::Attach { id } => interactive_attach(&mut client, &id)?,
    }
    Ok(())
}
/// Ctrl+] (GS), which detaches instead of reaching the session.
const DETACH: u8 = 0x1d;

/// The byte a Ctrl+key sends. In raw mode crossterm reports 0x1C–0x1F (Ctrl+\\,
/// Ctrl+], Ctrl+^, Ctrl+_) as Ctrl+4 to Ctrl+7 and NUL as Ctrl+Space; keyboard
/// enhancement reports the symbols themselves.
fn control_byte(c: char) -> Option<u8> {
    let c = u8::try_from(u32::from(c)).ok()?;
    match c {
        b' ' | b'2' | b'@' => Some(0),
        b'3' | b'[' => Some(0x1b),
        b'4' | b'\\' => Some(0x1c),
        b'5' | b']' => Some(0x1d),
        b'6' | b'^' => Some(0x1e),
        b'7' | b'_' | b'/' => Some(0x1f),
        b'8' | b'?' => Some(0x7f),
        b'a'..=b'z' | b'A'..=b'Z' => Some(c & 0x1f),
        _ => None,
    }
}

fn interactive_attach(client: &mut patchbay_core::session::Client, id: &str) -> Result<()> {
    use crossterm::event::{self, Event, KeyCode, KeyEventKind, KeyModifiers};
    use patchbay_core::pty::Snapshot;
    use patchbay_core::session::{Batch, Request};
    use std::io::Write;
    let viewer = format!("cli-{}", std::process::id());
    let baseline: Batch = client.call(Request::Poll { after: 0 })?;
    let snapshot: Option<Snapshot> = client.call(Request::Attach {
        id: id.into(),
        viewer: viewer.clone(),
        claim: true,
    })?;
    let snapshot = snapshot.context("Unknown session")?;
    anyhow::ensure!(
        snapshot.running,
        "Session ended; use resume explicitly or inspect its retained output with sessions list"
    );
    crossterm::terminal::enable_raw_mode()?;
    struct Raw;
    impl Drop for Raw {
        fn drop(&mut self) {
            let _ = crossterm::terminal::disable_raw_mode();
        }
    }
    let _raw = Raw;
    let (cols, rows) = crossterm::terminal::size()?;
    client.call::<()>(Request::Resize {
        id: id.into(),
        viewer: viewer.clone(),
        cols,
        rows,
    })?;
    let mut output = std::io::stdout();
    output.write_all(&snapshot.data)?;
    output.flush()?;
    let mut after = baseline.end;
    let mut end = snapshot.end;
    let mut generation = snapshot.generation;
    loop {
        let batch: Batch = client.call(Request::Poll { after })?;
        if batch.gap {
            let snapshot: Option<Snapshot> = client.call(Request::Snapshot {
                id: id.into(),
                output_limit: None,
            })?;
            if let Some(s) = snapshot {
                let start = s.end.saturating_sub(s.data.len() as u64);
                let covered = usize::try_from(end.saturating_sub(start))?.min(s.data.len());
                output.write_all(&s.data[covered..])?;
                end = s.end;
            }
            after = batch.end;
        } else {
            for envelope in batch.events {
                after = envelope.sequence;
                if envelope.event.session_id() != id {
                    continue;
                }
                match envelope.event {
                    patchbay_core::TerminalEvent::Output {
                        seq,
                        data,
                        generation: g,
                        ..
                    } => {
                        if g != generation {
                            generation = g;
                            end = 0;
                        }
                        let covered = usize::try_from(end.saturating_sub(seq))?.min(data.len());
                        output.write_all(&data[covered..])?;
                        end = end.max(seq + data.len() as u64);
                    }
                    patchbay_core::TerminalEvent::Exited { .. } => {
                        return Ok(());
                    }
                    _ => {}
                }
            }
        }
        output.flush()?;
        if event::poll(std::time::Duration::from_millis(50))? {
            let data = match event::read()? {
                Event::Key(key) if key.kind != KeyEventKind::Release => {
                    let control = key.modifiers.contains(KeyModifiers::CONTROL);
                    let byte = match key.code {
                        KeyCode::Char(c) if control => control_byte(c),
                        _ => None,
                    };
                    if byte == Some(DETACH) {
                        break;
                    }
                    match key.code {
                        KeyCode::Char(_) if control => {
                            byte.map(|b| char::from(b).to_string()).unwrap_or_default()
                        }
                        KeyCode::Char(c) => c.to_string(),
                        KeyCode::Enter => "\r".into(),
                        KeyCode::Backspace => "\x7f".into(),
                        KeyCode::Tab => "\t".into(),
                        KeyCode::Esc => "\x1b".into(),
                        KeyCode::Up => "\x1b[A".into(),
                        KeyCode::Down => "\x1b[B".into(),
                        KeyCode::Right => "\x1b[C".into(),
                        KeyCode::Left => "\x1b[D".into(),
                        _ => String::new(),
                    }
                }
                Event::Resize(cols, rows) => {
                    client.call::<()>(Request::Resize {
                        id: id.into(),
                        viewer: viewer.clone(),
                        cols,
                        rows,
                    })?;
                    String::new()
                }
                _ => String::new(),
            };
            if !data.is_empty() {
                let write = |data: String| Request::Write {
                    id: id.into(),
                    viewer: viewer.clone(),
                    data,
                };
                // A desktop window may have taken input; typing here takes it back.
                if client.call::<()>(write(data.clone())).is_err() {
                    client.call::<()>(Request::Claim {
                        id: id.into(),
                        viewer: viewer.clone(),
                        claim: true,
                    })?;
                    client.call::<()>(write(data))?;
                }
            }
        }
    }
    client.call::<()>(Request::Detach {
        id: id.into(),
        viewer,
    })?;
    Ok(())
}

#[derive(Subcommand)]
enum AgentCmd {
    /// Request progress, findings or a dependency from an existing agent.
    TeamAsk {
        #[arg(long)]
        id: String,
        #[arg(long)]
        to: String,
        #[arg(long)]
        text: String,
    },
    /// Respond durably to an information request from your lead.
    TeamReply {
        #[arg(long)]
        id: String,
        #[arg(long)]
        text: String,
    },
    TeamCoordinate {
        #[arg(long)]
        paths: Vec<String>,
        #[arg(long)]
        session: String,
        #[arg(long)]
        file: PathBuf,
    },
    TeamRequest {
        #[arg(long)]
        id: String,
        #[arg(long)]
        action: String,
        #[arg(long)]
        file: PathBuf,
    },
    TeamDelegateShared {
        #[arg(long)]
        id: String,
        #[arg(long)]
        file: PathBuf,
        #[arg(long)]
        worktree: Option<String>,
    },
    /// Inspect your persistent chat team (compact summary by default).
    Team {
        /// Return the full team, rounds, worktrees, and sessions payload.
        #[arg(long, conflicts_with_all = ["request", "round", "session", "worktree", "section"])]
        full: bool,
        /// Return one workflow request in full.
        #[arg(long, conflicts_with_all = ["round", "session", "worktree", "section"])]
        request: Option<String>,
        /// Return one delegation round in full.
        #[arg(long, conflicts_with_all = ["session", "worktree", "section"])]
        round: Option<String>,
        /// Return one session detail.
        #[arg(long, conflicts_with_all = ["worktree", "section"])]
        session: Option<String>,
        /// Return one worktree detail ("main" for the project folder, or a worktree id).
        #[arg(long, conflicts_with = "section")]
        worktree: Option<String>,
        /// Return one section in full.
        #[arg(long, value_name = "messages|requests|rounds|sessions|worktrees|presets|checkpoint|auto|roles", value_parser = parse_inspect_section)]
        section: Option<patchbay_core::orchestration::chat::InspectSection>,
    },
    /// Save goal, constraints, decisions, remaining work and validation as JSON.
    TeamCheckpoint {
        #[arg(long)]
        file: PathBuf,
    },
    /// Set the status your chat shows, such as planning or reviewed.
    TeamStatus {
        #[arg(long)]
        step: String,
        #[arg(long)]
        note: Option<String>,
    },
    /// Delegate a JSON array of report/code assignments to managed workers.
    TeamDelegate {
        #[arg(long)]
        id: String,
        #[arg(long)]
        file: PathBuf,
    },
    /// Send a durable message to your lead or (for leads) an assignment.
    TeamSend {
        #[arg(long)]
        id: String,
        #[arg(long)]
        to: String,
        #[arg(long)]
        text: String,
    },
    TeamReport {
        #[arg(long)]
        summary: String,
        #[arg(long = "output")]
        outputs: Vec<String>,
    },
    TeamResult {
        #[arg(long)]
        summary: String,
        #[arg(long)]
        commit: String,
    },
    TeamIntegrate {
        assignment: String,
    },
    TeamFinish {
        #[arg(long)]
        validation: String,
    },
    /// Submit an explicit investigation report (references, findings, uncertainties, suggestedWork).
    ScanReport {
        #[arg(long)]
        file: PathBuf,
    },
    /// Inspect this session's scan round or implementation assignments.
    Assignments,
    /// Create assignments from a JSON array (id, instructions, components, dependencies, preset).
    AssignmentsCreate {
        #[arg(long)]
        file: PathBuf,
    },
    /// Finish creating assignments; validation waits for every assignment to be integrated.
    AssignmentsSeal,
    /// Submit a clean, committed worker result.
    WorkerResult {
        #[arg(long)]
        commit: String,
        #[arg(long)]
        summary: String,
    },
    /// Integrate a completed assignment into the coordinator's target checkout.
    AssignmentIntegrate {
        assignment: String,
    },
    Context,
    /// List the story board in priority order and its next unstarted story;
    /// `--id` adds that item's briefing.
    Stories {
        #[arg(long)]
        id: Option<String>,
    },
    /// Create an epic, feature or story on the board.
    StoryCreate {
        #[arg(long, value_name = "epic|feature|story", value_parser = parse_story_value::<StoryKind>)]
        kind: StoryKind,
        #[arg(long)]
        parent: Option<String>,
        #[arg(long)]
        title: String,
        #[arg(long, default_value = "")]
        description: String,
        #[arg(long)]
        acceptance: Vec<String>,
        #[arg(long = "component")]
        components: Vec<String>,
    },
    /// Edit a board item. Use --close or --reopen to change an epic or feature's status.
    StoryUpdate {
        id: String,
        #[arg(long="component", conflicts_with_all=["add_components","remove_components","clear_components"])]
        components: Option<Vec<String>>,
        #[arg(long = "add-component")]
        add_components: Vec<String>,
        #[arg(long = "remove-component")]
        remove_components: Vec<String>,
        #[arg(long, conflicts_with_all=["add_components","remove_components"])]
        clear_components: bool,
        #[arg(long)]
        title: Option<String>,
        #[arg(long)]
        description: Option<String>,
        /// Replace the acceptance criteria. Pass an empty string to clear them.
        #[arg(long)]
        acceptance: Option<Vec<String>>,
        /// Change the parent. Pass an empty string to unassign a story.
        #[arg(long)]
        parent: Option<String>,
        #[arg(long, value_name = "backlog|planned|building|reviewing|merging|done", value_parser = parse_story_value::<StoryStatus>)]
        status: Option<StoryStatus>,
        #[arg(long, conflicts_with_all = ["status", "reopen"])]
        close: bool,
        #[arg(long, conflicts_with = "status")]
        reopen: bool,
        /// Set priority within siblings. Lower values appear first.
        #[arg(long)]
        order: Option<u32>,
    },
    /// Inspect numbered review findings, skip/note selections, and diff comments.
    ReviewFindings {
        #[arg(long)]
        worktree: Option<String>,
    },
    /// Add an existing worktree of the repo to Patchbay, so work can run in it.
    WorktreeAdd {
        /// The worktree's folder, from `worktreesNotAdded` in `agent team`.
        #[arg(long)]
        path: String,
        /// Its name in Patchbay. Defaults to its branch.
        #[arg(long)]
        title: Option<String>,
    },
    Environment {
        #[command(subcommand)]
        command: EnvironmentCmd,
    },
    ValidateSelected {
        component_ids: Vec<String>,
    },
    Validate {
        component_id: String,
    },
    Status,
    Logs {
        session_id: String,
    },
    /// Propose a plan and assignments (`-` reads stdin).
    Propose {
        #[arg(long)]
        file: PathBuf,
    },
    /// Propose dependencies between the map's components (`-` reads stdin).
    ProposeLinks {
        #[arg(long)]
        file: PathBuf,
    },
    /// Retired: checks go in a version 2 `propose-stack` proposal.
    #[command(hide = true)]
    ProposeValidation {
        #[arg(long)]
        file: PathBuf,
    },
    /// Propose how to run and test the project: Development terminals, checks, worktree
    /// preparation and parallel-instance isolation (`-` reads stdin).
    ProposeStack {
        #[arg(long)]
        file: PathBuf,
    },
}
#[derive(Subcommand)]
enum EnvironmentCmd {
    Start { group_id: String },
    Stop { group_id: String },
}
/// JSON text as written by Windows PowerShell too, whose `Out-File` and `>` write UTF-16 and
/// whose UTF-8 starts with a byte order mark.
fn json_text(bytes: &[u8]) -> Result<String> {
    let utf16 = |bytes: &[u8], unit: fn([u8; 2]) -> u16| {
        let (pairs, rest) = bytes.as_chunks::<2>();
        anyhow::ensure!(rest.is_empty(), "Incomplete UTF-16 text");
        let units: Vec<_> = pairs.iter().map(|pair| unit(*pair)).collect();
        Ok(String::from_utf16(&units)?)
    };
    match bytes {
        [0xff, 0xfe, rest @ ..] => utf16(rest, u16::from_le_bytes),
        [0xfe, 0xff, rest @ ..] => utf16(rest, u16::from_be_bytes),
        [0xef, 0xbb, 0xbf, rest @ ..] => Ok(std::str::from_utf8(rest)?.to_owned()),
        _ => Ok(std::str::from_utf8(bytes)?.to_owned()),
    }
}

/// A proposal's JSON from `file`, or stdin for `-`, up to 1 MiB.
fn read_proposal<T: serde::de::DeserializeOwned>(file: &std::path::Path) -> Result<T> {
    use std::io::Read;
    const LIMIT: u64 = 1024 * 1024;
    let mut bytes = Vec::new();
    if file.as_os_str() == "-" {
        std::io::stdin().take(LIMIT + 1).read_to_end(&mut bytes)?;
    } else {
        std::fs::File::open(file)?
            .take(LIMIT + 1)
            .read_to_end(&mut bytes)?;
    }
    anyhow::ensure!(bytes.len() as u64 <= LIMIT, "Proposal file is too large");
    json_text(&bytes)
        .and_then(|text| Ok(serde_json::from_str(&text)?))
        .with_context(|| {
            if file.as_os_str() == "-" {
                "Couldn't read the JSON from stdin".into()
            } else {
                format!("Couldn't read the JSON in {}", file.display())
            }
        })
}

fn agent(command: AgentCmd) -> Result<bool> {
    use patchbay_core::agent_bridge::{self, Action, Response};
    let response = Response::from_result((|| {
        use patchbay_core::orchestration::chat::Command as TeamCommand;
        let action = match command {
            AgentCmd::Team {
                full,
                request,
                round,
                session,
                worktree,
                section,
            } => {
                use patchbay_core::orchestration::chat::InspectItem;
                let item = request
                    .map(InspectItem::Request)
                    .or_else(|| round.map(InspectItem::Round))
                    .or_else(|| session.map(InspectItem::Session))
                    .or_else(|| worktree.map(InspectItem::Worktree))
                    .or_else(|| section.map(InspectItem::Section));
                Action::ChatTeam {
                    command: TeamCommand::Inspect { full, item },
                }
            }
            AgentCmd::TeamCoordinate {
                session,
                file,
                paths,
            } => Action::ChatTeam {
                command: TeamCommand::Coordinate {
                    session,
                    paths,
                    components: read_proposal(&file)?,
                },
            },
            AgentCmd::TeamRequest { id, action, file } => Action::ChatTeam {
                command: TeamCommand::Request {
                    id,
                    action,
                    settings: read_proposal(&file)?,
                },
            },
            AgentCmd::TeamDelegateShared { id, file, worktree } => Action::ChatTeam {
                command: TeamCommand::DelegateShared {
                    id,
                    assignments: read_proposal(&file)?,
                    worktree,
                },
            },
            AgentCmd::TeamCheckpoint { file } => Action::ChatTeam {
                command: TeamCommand::Checkpoint {
                    checkpoint: read_proposal(&file)?,
                },
            },
            AgentCmd::TeamStatus { step, note } => Action::ChatTeam {
                command: TeamCommand::Status { step, note },
            },
            AgentCmd::TeamDelegate { id, file } => Action::ChatTeam {
                command: TeamCommand::Delegate {
                    id,
                    assignments: read_proposal(&file)?,
                },
            },
            AgentCmd::TeamAsk { id, to, text } => Action::ChatTeam {
                command: TeamCommand::Ask { id, to, text },
            },
            AgentCmd::TeamReply { id, text } => Action::ChatTeam {
                command: TeamCommand::Reply { id, text },
            },
            AgentCmd::TeamSend { id, to, text } => Action::ChatTeam {
                command: TeamCommand::Send { id, to, text },
            },
            AgentCmd::TeamReport { summary, outputs } => Action::ChatTeam {
                command: TeamCommand::Report { summary, outputs },
            },
            AgentCmd::TeamResult { summary, commit } => Action::ChatTeam {
                command: TeamCommand::Result { summary, commit },
            },
            AgentCmd::TeamIntegrate { assignment } => Action::ChatTeam {
                command: TeamCommand::Integrate { assignment },
            },
            AgentCmd::TeamFinish { validation } => Action::ChatTeam {
                command: TeamCommand::Finish { validation },
            },
            AgentCmd::ScanReport { file } => Action::ProviderRun {
                command: patchbay_core::orchestration::Command::SubmitScan {
                    report: read_proposal(&file)?,
                },
            },
            AgentCmd::Assignments => Action::ProviderRun {
                command: patchbay_core::orchestration::Command::Inspect,
            },
            AgentCmd::AssignmentsCreate { file } => Action::ProviderRun {
                command: patchbay_core::orchestration::Command::CreateAssignments {
                    assignments: read_proposal(&file)?,
                },
            },
            AgentCmd::AssignmentsSeal => Action::ProviderRun {
                command: patchbay_core::orchestration::Command::SealAssignments,
            },
            AgentCmd::WorkerResult { commit, summary } => Action::ProviderRun {
                command: patchbay_core::orchestration::Command::SubmitWorker { commit, summary },
            },
            AgentCmd::AssignmentIntegrate { assignment } => Action::ProviderRun {
                command: patchbay_core::orchestration::Command::Integrate { assignment },
            },
            AgentCmd::Context => Action::Context {},
            AgentCmd::Stories { id } => Action::Stories { id },
            AgentCmd::StoryCreate {
                kind,
                parent,
                title,
                description,
                acceptance,
                components,
            } => Action::StoryCreate {
                draft: StoryDraft {
                    kind,
                    parent,
                    title,
                    description,
                    acceptance,
                    components,
                },
            },
            AgentCmd::StoryUpdate {
                id,
                components,
                add_components,
                remove_components,
                clear_components,
                title,
                description,
                acceptance,
                parent,
                status,
                close,
                reopen,
                order,
            } => Action::StoryUpdate {
                id,
                edit: StoryEdit {
                    components: if clear_components {
                        Some(vec![])
                    } else {
                        components
                    },
                    add_components,
                    remove_components,
                    title,
                    description,
                    acceptance,
                    parent,
                    status,
                    close,
                    reopen,
                    order,
                },
            },
            AgentCmd::ReviewFindings { worktree } => Action::ReviewFindings { worktree },
            AgentCmd::WorktreeAdd { path, title } => Action::WorktreeAdd { path, title },
            AgentCmd::Status => Action::Status {},
            AgentCmd::Logs { session_id } => Action::Logs { session_id },
            AgentCmd::ValidateSelected { component_ids } => {
                Action::ValidateSelected { component_ids }
            }
            AgentCmd::Validate { component_id } => Action::Validate { component_id },
            AgentCmd::Environment {
                command: EnvironmentCmd::Start { group_id },
            } => Action::EnvironmentStart { group_id },
            AgentCmd::Environment {
                command: EnvironmentCmd::Stop { group_id },
            } => Action::EnvironmentStop { group_id },
            AgentCmd::ProposeLinks { file } => Action::ProposeLinks {
                proposal: read_proposal(&file)?,
            },
            AgentCmd::ProposeValidation { .. } => {
                bail!(patchbay_core::validation_proposals::RETIRED)
            }
            AgentCmd::ProposeStack { file } => Action::ProposeStack {
                proposal: read_proposal(&file)?,
            },
            AgentCmd::Propose { file } => Action::Propose {
                proposal: read_proposal(&file)?,
            },
        };
        let response = agent_bridge::call_from_env(action)?;
        if !response.ok {
            bail!(
                "{}",
                response
                    .error
                    .unwrap_or_else(|| "Agent command failed".into())
            );
        }
        Ok(response.result.unwrap_or(serde_json::Value::Null))
    })());
    println!("{}", serde_json::to_string_pretty(&response)?);
    Ok(response.ok)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plan_ids_are_positional_and_directory_is_a_flag() {
        let Cli {
            cmd: Cmd::Plan { dir, component_ids },
        } = Cli::try_parse_from(["patchbay-cli", "plan", "api", "web"]).unwrap()
        else {
            panic!("expected plan command")
        };
        assert_eq!(dir, PathBuf::from("."));
        assert_eq!(component_ids, ["api", "web"]);

        let Cli {
            cmd: Cmd::Plan { dir, component_ids },
        } = Cli::try_parse_from(["patchbay-cli", "plan", "api", "--dir", "../shop"]).unwrap()
        else {
            panic!("expected plan command")
        };
        assert_eq!(dir, PathBuf::from("../shop"));
        assert_eq!(component_ids, ["api"]);
    }

    #[test]
    fn json_files_are_read_in_every_encoding_powershell_writes() {
        let text = r#"{"goal":"café 🦀"}"#;
        let utf16 = |unit: fn(u16) -> [u8; 2]| -> Vec<u8> {
            format!("\u{feff}{text}")
                .encode_utf16()
                .flat_map(unit)
                .collect()
        };
        let file = std::env::temp_dir().join(format!("patchbay-cli-json-{}", std::process::id()));
        for bytes in [
            text.as_bytes().to_vec(),
            format!("\u{feff}{text}").into_bytes(),
            utf16(u16::to_le_bytes),
            utf16(u16::to_be_bytes),
        ] {
            std::fs::write(&file, bytes).unwrap();
            let value: serde_json::Value = read_proposal(&file).unwrap();
            assert_eq!(value["goal"], "café 🦀");
        }
        for broken in [b"{oops".as_slice(), b"\xff\xfe{", b"\xc3"] {
            std::fs::write(&file, broken).unwrap();
            let error = read_proposal::<serde_json::Value>(&file).unwrap_err();
            assert!(format!("{error:#}").contains(&file.display().to_string()));
        }
        std::fs::remove_file(&file).unwrap();
    }

    #[test]
    fn agent_commands_accept_configured_ids_and_require_proposal_files() {
        for args in [
            vec!["patchbay-cli", "agent", "context"],
            vec!["patchbay-cli", "agent", "status"],
            vec!["patchbay-cli", "agent", "validate", "web"],
            vec!["patchbay-cli", "agent", "environment", "start", "dev"],
            vec!["patchbay-cli", "agent", "environment", "stop", "dev"],
            vec!["patchbay-cli", "agent", "logs", "s-1"],
            vec![
                "patchbay-cli",
                "agent",
                "propose",
                "--file",
                "proposal.json",
            ],
            vec![
                "patchbay-cli",
                "agent",
                "propose-links",
                "--file",
                "links.json",
            ],
            vec!["patchbay-cli", "agent", "propose-stack", "--file", "-"],
        ] {
            assert!(Cli::try_parse_from(args).is_ok());
        }
        assert!(Cli::try_parse_from(["patchbay-cli", "agent", "validate"]).is_err());
        assert!(Cli::try_parse_from(["patchbay-cli", "agent", "propose"]).is_err());
        assert!(Cli::try_parse_from(["patchbay-cli", "agent", "propose-links"]).is_err());
        assert!(Cli::try_parse_from(["patchbay-cli", "agent", "propose-stack"]).is_err());
        assert!(
            Cli::try_parse_from([
                "patchbay-cli",
                "agent",
                "environment",
                "start",
                "dev",
                "--command",
                "echo hi"
            ])
            .is_err()
        );
    }

    #[test]
    fn control_keys_map_to_terminal_bytes() {
        // crossterm 0.29 parses raw 0x1D (Ctrl+]) as Ctrl+5.
        assert_eq!(control_byte('5'), Some(DETACH));
        assert_eq!(control_byte(']'), Some(DETACH));
        assert_eq!(control_byte('4'), Some(0x1c));
        assert_eq!(control_byte('c'), Some(0x03));
        assert_eq!(control_byte(' '), Some(0));
        assert_eq!(control_byte('é'), None);
    }

    #[test]
    fn story_commands_parse_repeatable_fields_and_exclusive_status_options() {
        let parse = |args: &[&str]| {
            Cli::try_parse_from(
                ["patchbay-cli", "agent"]
                    .into_iter()
                    .chain(args.iter().copied()),
            )
        };
        let created = parse(&[
            "story-create",
            "--kind",
            "story",
            "--title",
            "Add filters",
            "--parent",
            "f1",
            "--acceptance",
            "Filter epics",
            "--acceptance",
            "Filter stories",
            "--component",
            "ui",
        ])
        .unwrap();
        assert!(matches!(created.cmd, Cmd::Agent {
            command: AgentCmd::StoryCreate { kind: StoryKind::Story, acceptance, components, .. },
        } if acceptance == ["Filter epics", "Filter stories"] && components == ["ui"]));
        let patched = parse(&[
            "story-update",
            "s1",
            "--add-component",
            "web",
            "--remove-component",
            "api",
        ])
        .unwrap();
        assert!(
            matches!(patched.cmd,Cmd::Agent{command:AgentCmd::StoryUpdate{add_components,remove_components,..}} if add_components==["web"] && remove_components==["api"])
        );
        assert!(parse(&["story-update", "s1", "--clear-components"]).is_ok());
        assert!(
            parse(&[
                "story-update",
                "s1",
                "--clear-components",
                "--component",
                "web"
            ])
            .is_err()
        );
        let added = parse(&["worktree-add", "--path", "/repo-side"]).unwrap();
        assert!(matches!(added.cmd, Cmd::Agent {
            command: AgentCmd::WorktreeAdd { path, title: None },
        } if path == "/repo-side"));
        let updated = parse(&[
            "story-update",
            "s1",
            "--status",
            "merging",
            "--acceptance",
            "",
        ])
        .unwrap();
        assert!(matches!(updated.cmd, Cmd::Agent {
            command: AgentCmd::StoryUpdate { status: Some(StoryStatus::Merging), acceptance: Some(criteria), .. },
        } if criteria == [""]));
        for args in [
            vec!["story-create", "--kind", "unknown", "--title", "Invalid"],
            vec!["story-update", "s1", "--status", "active"],
            vec!["story-update", "s1", "--close", "--reopen"],
            vec!["story-update", "s1", "--reopen", "--status", "done"],
        ] {
            assert!(parse(&args).is_err());
        }
    }

    #[test]
    fn plan_without_ids_uses_the_current_project() {
        let Cli {
            cmd: Cmd::Plan { dir, component_ids },
        } = Cli::try_parse_from(["patchbay-cli", "plan"]).unwrap()
        else {
            panic!("expected plan command")
        };
        assert_eq!(dir, PathBuf::from("."));
        assert!(component_ids.is_empty());
    }

    #[test]
    fn team_inspect_parses_default_full_items_sections_and_rejects_conflicts() {
        use patchbay_core::orchestration::chat::InspectSection;
        let parse = |args: &[&str]| {
            Cli::try_parse_from(
                ["patchbay-cli", "agent", "team"]
                    .into_iter()
                    .chain(args.iter().copied()),
            )
        };
        assert!(matches!(
            parse(&[]).unwrap().cmd,
            Cmd::Agent {
                command: AgentCmd::Team {
                    full: false,
                    request: None,
                    round: None,
                    session: None,
                    worktree: None,
                    section: None,
                }
            }
        ));
        assert!(matches!(
            parse(&["--full"]).unwrap().cmd,
            Cmd::Agent {
                command: AgentCmd::Team { full: true, .. }
            }
        ));
        assert!(matches!(
            parse(&["--request", "r1"]).unwrap().cmd,
            Cmd::Agent {
                command: AgentCmd::Team { request: Some(id), .. }
            } if id == "r1"
        ));
        assert!(matches!(
            parse(&["--round", "rd1"]).unwrap().cmd,
            Cmd::Agent {
                command: AgentCmd::Team { round: Some(id), .. }
            } if id == "rd1"
        ));
        assert!(matches!(
            parse(&["--session", "s1"]).unwrap().cmd,
            Cmd::Agent {
                command: AgentCmd::Team { session: Some(id), .. }
            } if id == "s1"
        ));
        assert!(matches!(
            parse(&["--worktree", "main"]).unwrap().cmd,
            Cmd::Agent {
                command: AgentCmd::Team { worktree: Some(id), .. }
            } if id == "main"
        ));
        assert!(matches!(
            parse(&["--section", "auto"]).unwrap().cmd,
            Cmd::Agent {
                command: AgentCmd::Team {
                    section: Some(InspectSection::Auto),
                    ..
                }
            }
        ));
        for args in [
            vec!["--full", "--request", "r1"],
            vec!["--full", "--section", "messages"],
            vec!["--request", "r1", "--round", "rd1"],
            vec!["--session", "s1", "--worktree", "main"],
            vec!["--section", "bogus"],
        ] {
            assert!(parse(&args).is_err(), "{args:?}");
        }
    }
}
