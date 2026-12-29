# Patchbay

See your application one component at a time. Patchbay maps a repo's main parts (frontend, API, libraries, services) as nodes on a canvas. Each node has its own live terminals (shell, dev server, tests, an AI agent) plus health at a glance. Links show what depends on what, and agents get that as context. Chat mode puts the conversation beside the map, with a persistent lead agent coordinating work across the project.

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

> **Status:** early (0.1.x). Patchbay is developed and tested mainly on macOS; the Linux and
> Windows code paths exist but are less exercised. Expect rough edges, and please report them.

## Workspace views

The current desktop app, shown with the Northstar demo project. The icon rail on the left
switches views and opens the Project, Worktree, Git, Auto mode, Stack, Sessions and
Usage panels.

### Chat

Talk to a lead agent beside the component map and follow its replies. Alerts, queued messages
and undo actions appear in one status tray above the composer. The composer holds the lead
picker, the **Workflow** toggle, a **Terminal** button and a single
Send/Queue/Stop button.
Use the Changes tab to inspect the lead's work without leaving Chat.

![Chat mode showing the Northstar component map beside a product-search conversation and the composer with its lead picker and Workflow toggle](docs/screenshots/chat.png)

### Navigation

Explore the component map, follow dependencies, and inspect a component alongside its live
terminals.

![Navigation view showing the Northstar component map, the Web app inspector, and its running development server](docs/screenshots/navigation.png)

Tabs at the top of Navigation switch its canvas between **Map**, **Stories** and **Agents**.

### Stories

Open the **Stories** tab in Navigation to plan work as epics, features and stories with
acceptance criteria. Each card shows its status, from Backlog to Done. Choose an epic or feature to
narrow the board to its work, filter a column by status, or search every column. Drag cards to set
their priority. Open a story to edit it, send it to a planner or start Auto on it.

![Stories board for Northstar with a Faster shopping epic, its Product search and Saved cart features, and stories in Backlog, Planned, Building, Review and Done](docs/screenshots/stories.png)

### Agents

Open the **Agents** tab in Navigation to see the project's running agents and the work the lead
has handed out. The lead is at the top, with each worktree's agents in a lane below it, and lines
run from the lead to the agents it started. Each card shows what the agent is doing and whether it
is working, finished or waiting for you. Select a card for details, or use its **Terminal** button
to open the agent's session.

![Agents view with a lead connected to two sub-builders in the project folder, a reviewer in the Add product search worktree, and a builder waiting for an answer in the Saved cart worktree](docs/screenshots/agents.png)

### Plan

Highlight the components in scope, choose a planner from the dropdown above its terminal, and
save a shared implementation plan. The saved plan is shown as a formatted document with an
**Edit** toggle, and the planner's step checklist appears as **Planner progress**.

![Plan view with Web app and Catalog in focus, the rendered saved plan, and a Claude planner terminal under its planner dropdown](docs/screenshots/plan.png)

### Build

Keep each task's worktree and terminals together. Tabs sort them into Agents, Stack, Tests and
Shell, with a dot when one needs you, and All shows everything in one grid. Start and stop stacks
from the Stack tab, and validate from Tests.

![Build view for the Add product search worktree, with a shell, live Web and API servers, and passing Catalog tests](docs/screenshots/build.png)

### Review

Inspect Git changes by component, read diffs, and check affected components before reviewing or
merging a branch. Send a follow-up to a finished Codex reviewer to continue its existing
conversation. Saved findings and Auto’s verdict stay unchanged until you start a new review.
A commit chosen in the Git panel opens in the diff pane. Choose **‹ Changes**, press Escape, or
click the commit again to close it.

![Review view showing the worktree's changes by component, the catalog search diff, and the API as possibly affected](docs/screenshots/review.png)

To retake these screenshots on macOS, stop `tauri dev` and run `npm run screenshots` in
`apps/desktop`; it stages the Northstar demo with stand-in agents and a sample Chat conversation,
then refreshes all seven images in `docs/screenshots/`.

## Layout

| Path                       | What                                                                                                                 |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `crates/patchbay-core`     | Headless engine: project model, repo detection, PTY sessions, agent context, git status, device presets, policy hook |
| `crates/patchbay-cli`      | Project inspection and session lifecycle commands without the UI                                                     |
| `crates/patchbay-sessiond` | Independent local PTY service shared by desktop and CLI                                                              |
| `apps/desktop`             | Tauri 2 + React app (React Flow canvas, xterm.js terminals)                                                          |
| `devices/`                 | Built-in terminal presets (same format as user devices)                                                              |

## Getting started

### Download

Get the installer for your computer from the
[latest release](https://github.com/NickGittings/Patchbay/releases/latest):

| Computer            | File                               |
| ------------------- | ---------------------------------- |
| Mac (Apple Silicon) | `Patchbay_<version>_aarch64.dmg`   |
| Mac (Intel)         | `Patchbay_<version>_x64.dmg`       |
| Windows (x64)       | `Patchbay_<version>_x64_en-US.msi` |

The builds aren't notarized or code-signed, so your system warns you on first launch:

- **macOS:** try to open Patchbay, then go to **System Settings → Privacy & Security** and choose
  **Open Anyway**.
- **Windows:** in the SmartScreen dialog, choose **More info → Run anyway**.

### Build from source

On Linux, or to work on Patchbay, build it yourself.

Prerequisites: Rust 1.89+ (via [rustup](https://rustup.rs)), Node.js (20.19+ on 20.x,
22.12+ on 22.x, or 24+), Git, and the
[Tauri 2 system dependencies](https://v2.tauri.app/start/prerequisites/) for your platform.

```sh
git clone https://github.com/NickGittings/Patchbay.git
cd Patchbay/apps/desktop
npm install
npm run tauri dev        # run the desktop app
npm run tauri build      # or build a local app bundle
```

For agent terminals, install Claude Code, Codex, Antigravity CLI or Muse Code and make its `claude`,
`codex`, `agy` or `muse` command available on your login-shell PATH. Sign in through **Settings → Agent providers** or an
external terminal using the same provider configuration. To run a local model through OpenCode,
install [OpenCode](https://opencode.ai/docs/); see [Local models](#local-models).

The CLI exercises the same core without the UI. After stopping the development app, return
from `apps/desktop` to the repository root:

```sh
cd ../..
cargo run -p patchbay-cli -- detect .                       # suggested component map
cargo run -p patchbay-cli -- context patchbay-core          # what an agent on that component is told
```

### First project

1. Choose **Project → Open folder…** and select your repository. Review the detected components
   in **Navigation**, then choose **Project → Create map configuration** to save `patchbay.json`.
   Later map edits save automatically.
2. Select a component and configure its development and test commands in the Inspector. Give
   task terminals a **Development environment** or **Validation** graph action when you want
   them included in [group startup or affected validation](#graph-actions).
3. Open **Plan**, highlight the components you want to change, and choose a planner from the
   dropdown above its terminal.
   Agree on a plan and check **Saved plan**. You can also paste and save a plan there. To capture
   Claude's native plans, install its hooks through **Settings → Agent providers**.
4. Choose **New worktree** in the Plan view or the worktree picker to name a task and create its
   branch/worktree, then **Implement in \<task\> →**. To work in the open folder instead (also
   without Git), choose **Implement in main worktree →**. Patchbay passes the plan to a fresh agent and opens **Implementation**.
   Prepare dependencies and environment files in the chosen folder. Use **Add terminal** for
   component servers, tests, or a root shell. Named tasks require a Git repository.
5. Run the configured checks, then open **Review** to inspect the task's changes and diffs.
   **Review branch…** starts a review agent; **Merge into…** selects another worktree as the
   destination. [Auto mode](#auto-mode) can coordinate these stages for you.

## Checks

Run these from the repository root before opening a pull request. If you are still in
`apps/desktop`, run `cd ../..` first. Smoke checks need a desktop session; stop `tauri dev`
before running them.

```sh
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace                 # or: cargo nextest run --workspace
(cd apps/desktop && npm run check)     # tsc + oxlint + prettier + vitest
(cd apps/desktop && npm run smoke:all) # end-to-end smoke scripts (stop `tauri dev` first)
```

## Navigation and panels

The top bar searches files and commands. The icon rail switches between Navigation, Plan,
Build and Review, and opens one resizable utility panel at a time: Project, Worktree, Git, Auto
mode, Stack, Sessions or Usage. The Git panel fetches, pulls and pushes, and lists recent
commits. Click a selected utility icon again to close its panel. Panel width is
remembered locally, and panels stay open while switching workspace views.

Use the Chat toggle in the rail, or Cmd/Ctrl+5, to enable Chat mode for the current project. In Chat mode,
the conversation sits beside the map or story board. The Navigation, Plan, Build and Review
buttons, and Cmd/Ctrl+1–4, leave Chat and open the corresponding full workspace view.
Toggling Chat off (the same button or Cmd/Ctrl+5) restores the last full workspace view.

On macOS, Project and Settings commands are in the native menu bar. On Windows and Linux,
Project commands are in its panel and Settings is at the rail's foot. Project contains map-save
status and recovery actions; Stack contains recent runs and
validation setup. Project and Sessions
remain available without an active project.

## Chat mode

Enable **Chat mode** in the rail, choose an agent with the lead picker in the composer, and send
a message. A persistent lead in the project folder keeps the conversation and can delegate
research, implementation and review to workers. Their requests for input appear in Chat.
Earlier conversations stay in Chat History: click the chat's title or press Cmd/Ctrl+K.

Replies support Markdown, code blocks and links. Mention components with `@` to include their
context. With **Workflow** on, the lead proposes stories and runs plan → build → review stages
through agents, reporting each stage in its replies; turn it off for a regular chat. **Hand off
to Auto…** in the chat menu lets [Auto mode](#auto-mode) coordinate those stages with its
configured validation and merge approval gates.

Use **Terminal** in the composer to open the current agent's live terminal. Questions and
supported tool approvals can be answered in Chat; **Answer in terminal** opens the provider's
own interface. Enter sends a message, Shift+Enter adds a line, and messages sent while the agent
is busy queue for its next ready prompt (Alt/⌥+Enter or right-click **Queue** to send now). Type `/` for commands: `/clear` clears the lead's context
and `/compact` compacts a Claude agent's once its turn ends. **Interrupt** ends the current turn while keeping the
agent's process available.

Chat requires Claude, Codex, Antigravity or Muse status hooks installed through **Settings → Agent
providers**; an OpenCode local model needs no installation. For Codex, review and trust the hook
definitions through `/hooks`. Antigravity
approval prompts appear only in its terminal. Configure worker presets and
concurrency through **Settings → Agent roles**. The Chat menu offers **Pause work**,
**Continue work** and **Stop work**, along with **Clear lead context** (also `/clear`) for a
fresh provider conversation with a concise work handoff. Clearing happens immediately; choose
**Reopen previous chat** in the status tray to undo it.

**Settings → Chat and run history…** sets how long to keep delivered messages and archived agent runs (30 days by default, or keep forever). Saved chats stay in History.

## Concepts

- **Project**: open a repo folder. Patchbay loads `patchbay.json` from the root, or, if there isn't one, detects components from `package.json`, `Cargo.toml`, `pyproject.toml`, `requirements.txt`, `go.mod`, Xcode projects/workspaces, and Android Gradle projects. Native apps use their project folder as the component; Android modules stay on their owning project's node. Review the result, then choose **Project → Create map configuration** to write `patchbay.json` (commit it to share the map). Later map edits save automatically after 750 ms of inactivity; the Project panel shows map-saving status. **Save map configuration now** and Cmd/Ctrl+S flush the current map. **Rescan** opens a selectable preview of detected additions, dependencies, stale links, missing folders, and unique package moves. **Apply selected** changes the draft and autosaves it when a map configuration already exists. Existing configuration and manual relationships survive. Inspector and hierarchy show origin and Missing, Locked, or Unreadable folders. Stop live sessions and managed environments before deleting components or repairing paths. See [map maintenance and validation](docs/map-maintenance.md).
- **Repos**: a project can span several git repos. Open a parent folder that holds them, or use **Add repo…** to add a repo that lives beside the project; it is stored as a relative path such as `../billing`, so keep the same folder layout on other machines. Any nested repo becomes a component even without a recognised manifest, and git status is tracked per repo.
- **Component**: a node with a name, kind, folder, notes and terminals. Its health shows which terminals are running, the last exit code (for example tests passing or failing), and uncommitted git changes in its folder.
- **Component window**: click ⧉ on a node, use **Open in window** in the Inspector, or double-click its hierarchy item. Each native window shows all of the component’s terminals alongside a file tree. Sessions and output are shared with the main window; opening a window restores up to 512 KB of earlier output. Expand folders and double-click entries to open them in your preferred editor. **Open in editor** is also available in the Inspector, file tree, and review files; **Reveal in Finder/Explorer** remains a separate action. Closing the main window closes component windows while their terminals keep running; the arrangement restores next launch.
- **Terminal**: a real PTY that opens in the component's folder. Kinds are `shell` (interactive, starts when first viewed), `task` (dev server, tests…) and `agent`.
- **Link**: "depends on". Agent terminals get `PATCHBAY_CONTEXT_FILE`, a briefing with the component's notes and its related components. Claude and Codex additionally receive the briefing as native instructions and the related folders via `--add-dir`, on Unix and Windows. Muse receives the briefing through `-c run.system_prompt_append=…` (falling back to a file pointer above its 64 KiB cap). Antigravity gets `--add-dir` and its kickoff through `-i`; it has no instructions flag, so its briefing arrives through Patchbay's status hooks. An OpenCode local model receives the briefing as an instructions file and may read the related folders. Other agents show a notice that the briefing was not injected automatically.
- **Device**: a terminal preset. Add your own in **Settings → Local models and presets…**, which saves them in `~/.patchbay/config.json`. Custom presets apply to new terminals; a terminal made from a local model or agent profile uses its current settings each time it starts.

### Local models

**Settings → Local models and presets…** runs Claude Code, Codex or OpenCode against a model on your
own server, such as LM Studio or Ollama. Enter the server URL (the server root for Claude, the `/v1`
endpoint for Codex and OpenCode), the model id and, optionally, the context window. Patchbay builds the launch
command each time an agent starts, so changing the context window reaches every terminal made from
that model when it next starts; running sessions keep their command until restarted. Codex models
define their provider on the command line, so `~/.codex/config.toml` needs no entry. Load the model
on the server with at least the context length you set. Local models need no provider sign-in and
spend no subscription usage.

OpenCode was tested with version 1.18.30. It works in terminals, every agent role, Auto and Chat:

- Patchbay passes the provider, model and optional token when OpenCode starts, and leaves your
  OpenCode configuration files alone. Your own instructions, plugins and permissions still apply,
  but only the local model is available in that terminal. A `permission.external_directory` you set
  to a single value is replaced by rules allowing the component's related folders.
- Status comes from a plugin Patchbay loads itself, so there are no hooks to install. If you turn
  OpenCode plugins off, Patchbay can't follow the agent and Auto can't advance.
- Before starting, Patchbay checks that `opencode` is installed and the server answers. A failed
  check leaves a running terminal alone.
- The context meter and `/compact` aren't available, because OpenCode doesn't report them to
  Patchbay. To use another model for a role, add another local model.
- OpenCode's first ever start installs its own support files and can take most of a minute, which
  may outlast Chat's 30-second readiness wait. Run `opencode` once beforehand to avoid it.

A `config.json` or settings export with an OpenCode model can't be read by Patchbay versions from
before OpenCode support.

All of these settings live in `~/.patchbay/config.json` with editor preferences and agent profiles;
**Show config.json** opens its folder. On first launch Patchbay builds it from the older
`editor.json`, `agent-profiles.json` and `devices/*.device.json`, turning hand-written LM Studio
Claude and Codex presets into local models. The older files are left as they were.

Use **Settings → Agent roles…** to choose global presets for plan, implement, review, fix and
merge across all projects. Individual runs can override these defaults. For optional compaction
overrides and commands for POSIX shells and Windows, see
[agent preset compaction](docs/architecture/views-and-auto.md#agent-preset-compaction).

**Dangerously auto-approve permissions** in Agent roles lets all agents run commands and change
files anywhere your account can, without asking, and disables supported provider sandboxes.
It defaults to on for Windows and off for macOS and Linux, and takes effect at start or resume.
Before running Claude unattended, start it interactively with the switch on and review its
one-time bypass warning. Claude waits for your choice. Patchbay omits the Claude bypass flag
for `--restricted` presets and when running as root on macOS or Linux.

## Task workspaces

The **Worktree** panel switches between goals such as **Main worktree**, **Add button** or
**Fix login**, and each worktree owns its terminals. **＋ New worktree** requires a name and creates a new branch/worktree
immediately by default; choose **Existing worktree** to attach one instead. A checkout can belong
to only one task. Non-Git projects keep the Main worktree tab only.

Configure **Settings → Worktree setup…** to prepare new checkouts before implementation,
for example `npm ci --prefix apps/desktop`. The optional project setting is:

```json
{ "worktreeSetup": { "command": "npm ci --prefix apps/desktop" } }
```

Enable the exact command locally before automatic execution. Setup runs at the new worktree’s
root with `PATCHBAY_PROJECT_ROOT` and `PATCHBAY_WORKTREE_ROOT` available to scripts. Build shows
its status and live terminal output, with Stop, Retry setup, Run setup again and Continue without
setup controls. Implementation and Auto wait for success or explicit bypass. Existing checkouts
are not prepared automatically; switching tasks or reopening Patchbay reconnects to the saved
setup run. Failed and stopped runs keep their files and output for repair.

Each worktree has its own planner and **Saved plan**. To plan before a task worktree exists,
choose **Project draft** at the top of the Plan view; **New worktree** then moves the draft and
its history into the new worktree. **Implement in \<task\> →** (or **Implement in main
worktree →**, which works without Git) uses the active worktree. It accepts the plan, stops the
planner, and starts a fresh agent in the chosen folder using the planner's provider. The
implementation agent receives the saved plan and assignments separately from the planner's
conversation. Component scope controls the agent briefing; it does not determine which
terminals a task shows.

A tab lists its own terminals (a new task starts with a stopped root shell for manual setup),
the saved component terminals you add to it, and anything else running in its worktree, such as
an environment or an agent's checks. Choose **Add terminal**, pick **Project root** or a component
under **Where**, then select an agent, saved terminal, preset, or custom command. An agent choice
shows **Start agent**; other terminals are added stopped. A root agent coordinates the task's
selected component scope. **Run…** appears once the map has groups or validation terminals.
× removes a terminal from the tab (asking first while it runs); component terminals stay on the map.
Switching tasks restores each tab's terminals, focus and maximization while other processes keep
running. The tab's ⋯ menu offers rename, notes, review, forget and worktree removal. Removal
checks for changes and cannot delete the open checkout.

Planners can submit an agreed Markdown plan and ordered component assignments:

```json
{
  "version": 1,
  "plan": "# Add button\nImplement and validate the agreed design.",
  "assignments": [
    { "componentId": "web", "assignment": "Add the button and its behavior." }
  ]
}
```

The briefing supplies stable component IDs and `"$PATCHBAY_CLI" agent propose --file proposal.json`.
Submission only creates a proposal. **Apply selection** in Plan saves its plan, assignments and
scope. Users can then adjust the scope. Editing the shared Markdown invalidates assignments
until a proposal is applied again. Implementation receives saved artifacts, separately from the
planner session and its conversation.

### Detecting dependencies

Detection links components whose manifests name each other's packages or point into each other's
folders (`-r ../api/requirements.txt`, `file:../lib`, Cargo/Poetry/uv path dependencies, Go
`replace`, Gradle `includeBuild`). Runtime dependencies such as an app calling a backend's API
aren't in any manifest, so after the first **Create map configuration** of a map with an
unlinked component, Patchbay scans for new links and offers **Detect with an agent** (also under
Project → **Detect dependencies…**). The agent runs at the project root with a briefing listing
the components and submits what it finds:

```sh
"$PATCHBAY_CLI" agent propose-links --file links.json   # or --file - for stdin
```

```json
{
  "version": 1,
  "links": [
    {
      "source": "app",
      "target": "api",
      "label": "REST API",
      "reason": "App/API.swift:12"
    }
  ]
}
```

`source` depends on `target`. Submitting replaces the earlier proposal; nothing changes until
the user adds the reviewed links, which then save with the map (`detection.detector: "agent"`).

Agent sessions receive the packaged `patchbay-cli` path and an authenticated local desktop connection:

```sh
"$PATCHBAY_CLI" agent context
"$PATCHBAY_CLI" agent environment start GROUP_ID
"$PATCHBAY_CLI" agent environment stop GROUP_ID
"$PATCHBAY_CLI" agent validate COMPONENT_ID
"$PATCHBAY_CLI" agent status
"$PATCHBAY_CLI" agent logs SESSION_ID
```

These commands return versioned JSON and use configured action IDs. They stay bound to their
launch project/task when tabs change and require that project to remain open. Validation includes
transitive consumers and reports missing validators as incomplete checks. Environment startup
uses existing readiness, rollback and ownership rules. Results, logs, stop/rerun controls and
preview links appear in the initiating task; background results raise tab attention. Closing the
desktop disconnects these commands while service-owned processes keep running. Restart an agent
session after reopening the desktop to receive a fresh command connection.

Prepare dependencies, environment files, and ports/databases for each worktree yourself.
Worktree deletion is an explicit task-menu action; automatic merging is available through the
opt-in [Auto mode](#auto-mode). `npm run smoke:tasks` covers proposals, root-agent handoff,
configured actions, worktree isolation and switching while commands finish.

## Auto mode

Open **Auto mode** in the left rail to coordinate a task from planning through implementation,
validation, review, fixes, and merge. It detects a starting stage from existing work; you can
choose another stage before starting. Supply a task goal, an agent preset, and a local destination
branch. Auto creates a destination worktree at merge time if the branch needs one.

Auto requires Claude, Codex, Antigravity or Muse status hooks installed through **Settings → Agent
providers**; an OpenCode local model needs no installation.
For Codex, review and trust the hook definitions through `/hooks`. Auto uses native agent status
to advance between stages and waits when an agent needs input. See
[agent status setup](docs/agent-status-validation.md).

Set **Fix rounds** to cap how many review-and-fix rounds Auto runs (3 by default in Full mode, 1 in
Simple mode). Validation after implementation and fixes defaults to on in Full mode and off in
Simple mode. In Full mode, **Advanced** lets you adjust the lowest severity to fix and the
validation setting. Validation uses the map's configured validation terminals.

**Ask before merging** is the default: Auto waits at merge approval until you choose
**Merge now**. Select **Merge automatically** to let Auto proceed when the reviewed branch has
no findings blocking that run's severity threshold and no unresolved validation failures.
Unresolved validation failures send Auto to fixes before it reaches the merge gate, even with a
clean review. Changes after review require a fresh review before automatic merging. Merge
completion is checked against Git.

The Auto panel shows the current stage, review summary, validation results, and run log.
**Pause** stops progression while the current process can keep running; **Stop** also stops the
agent owned by that run and cancels its active validation. **Resume** reassesses the current work.
Auto can pause between stages when its worktree is inactive; switch back and resume to continue.
Unfinished runs restore paused after reopening Patchbay. `npm run smoke:auto` exercises the flow.

When Auto pauses at a usage limit with a known reset time, choose **Wake and resume**,
**Resume without waking**, or **Stay paused** in Auto. The choice applies to this pause only.
Keep Patchbay open with the worktree active or background work enabled. **Cancel schedule**
also cancels the wake. If wake is unavailable, scheduled work waits for the computer to wake.
Power policies, battery state, and a closed lid can prevent a wake.

Wake from sleep requires a signed installation and background item approval on macOS 13 or
later, Windows Task Scheduler with wake timers allowed, or systemd with authorization to
create a system timer on Linux. Manage the Mac helper in **Settings → Notifications**.

Enable **Keep awake while plugged in** under **Power** in the Auto panel to prevent idle sleep while
plugged in during active Auto work or scheduled resume waits. The setting applies across
projects, defaults off, and allows the screen to turn off and lock. Patchbay must stay open;
this does not wake an already sleeping device or override manual sleep or closing a laptop lid.
On Linux, sleep prevention requires UPower, logind, and a supported desktop session power
manager (KDE or the freedesktop power-management interface). GNOME is reported as unsupported
because its suspend inhibitor also blocks manual sleep. The panel reports when power detection
or inhibition is unavailable. Unplugging releases sleep prevention within five seconds;
plugging back in reacquires it if eligible work remains.

## Appearance

Choose **Settings → Appearance and theme…** to switch between System (the default, following
your operating system), Dark, Light, and themes added by [extensions](docs/extensions.md#themes).
The choice applies to every Patchbay window immediately.

## Editor navigation

Choose **Settings → Preferred editor…** to select VS Code (the default), Cursor, Zed, or a custom
executable. Patchbay checks your login-shell PATH and standard installation locations. If a
launcher is unavailable, editor actions open settings with setup guidance. Preferences live in
`~/.patchbay/config.json` (or `PATCHBAY_STATE_DIR`), outside the saved component map.

Custom configuration takes an executable path/name and a JSON argument array, for example
`["--goto", "{file}:{line}:{column}"]`. Each argument stays literal, including spaces and shell
punctuation. `{folder}` is the target directory or a file's parent; `{file}` is the full target
path. Missing line/column values default to 1. Windows custom launchers must be `.exe` files.

**Cmd/Ctrl+P** searches filenames and relative paths in approved project/component folders,
with at most 100 ranked results. Git ignores hide untracked files; tracked files remain searchable.
Components in separately approved sibling repositories are included. Searches and file-tree/editor
navigation follow the active task's worktree. Review actions follow the worktree explicitly selected
for that review, including when another task is active. Changing projects/tasks discards stale
search responses. The top-bar search groups files and eligible built-in/extension commands.
**Cmd/Ctrl+P** prioritizes Files; **Cmd/Ctrl+Shift+P** prioritizes Commands. Use arrow keys
and Enter to choose a result, or Escape to return to the workspace.

Terminal references such as `src/main.rs:12:4` and `src/main.rs(12,4)` open in the editor with
**Cmd/Ctrl-click**. Ordinary dragging still selects terminal text. Quoted filenames may contain
spaces. Relative references resolve only against that session's recorded launch directory;
missing or inaccessible targets show an explanation. Retained terminal links keep their original
process generation and launch folder across restarts and path repairs. Legacy history with an
unknown folder shows an explanation. Canonical access checks reject denied folders and symlink escapes.

Run `npm run smoke:navigation` for the Unix desktop fixture. See
[editor navigation validation](docs/editor-navigation-validation.md) for release checks.

## Extensions

See [extension setup](docs/extensions.md#installation) for installation, updates, and development
overrides.

The supported [Docker Compose and browser preview integrations](extensions/README.md) provide
container actions, status, and links from running development servers. Install each folder
separately. Docker requires Docker Compose and an accessible daemon; opening a browser preview
requires its development server to be running.

Extensions can add terminal presets, detectors, commands, agent context, and Inspector/dock
views. See [extension development](docs/extensions.md#manifest-contributions) for manifests, APIs,
permissions, sandbox behavior, and the example extension.

## Workspace continuity

Projects open in separate tabs. Each canonical folder has a persistent local identity;
Git worktrees and copied folders remain separate projects even when their component IDs
match. Switching tabs keeps drafts, selection, planner scope, view, panel sizes, viewport,
terminals and component windows. Closing a tab detaches its work; **Sessions** continues to
show it, grouped by project.

Shells, tasks and agents run in the independent `patchbay-sessiond` helper. Closing windows
leaves them running. Quitting Patchbay stops them and the helper, as does Patchbay exiting
without quitting (killed, crashed, or an interrupted development build), which the helper
notices within about a second. Turn off **Stop all sessions when Patchbay quits** in
**Sessions** to keep them running after Patchbay quits and reconnect on the next launch.
Click a row in **Sessions** to go to its terminal; the panel stays open. **×** stops a terminal
and removes it with its saved output, without asking. The Chat lead, agents Patchbay runs
for reviews, merges, builds, detection or Auto, and agents of closed projects keep their record
under **Closed**. **Stop** in the row's **⋯** menu terminates a session, keeps its output
and cancels coordinated startup only when its plan includes that session; stopping one validator lets validation
continue. **Stop all work** asks for confirmation, then cancels coordinated actions and stops
sessions across every project, including those hidden by filters, while keeping Patchbay
open. From the CLI, `patchbay-cli sessions shutdown --stop-running` stops all work and shuts down
the helper. Sessions show **Disconnected** while the desktop reconnects; losing a connection
never starts replacement processes. The helper exits after 60 seconds without clients or
running processes.

Local recovery lives in `~/.patchbay/workspaces/default.json`; identities live beside it.
Drafts are written atomically after 500 ms of inactivity and flushed on orderly main-window
closure. Map autosave separately writes existing `patchbay.json` configurations after 750 ms
of inactivity and flushes on orderly closure. A missing configuration requires an explicit
**Create map configuration** first. Failed saves retain the recovery draft and show **Retry**.
External map edits pause autosave; the status menu offers **Reload saved map** or
**Replace with my map**. When the saved map changed while Patchbay was closed, choose
**Recover draft** or **Use saved map**. Missing folders remain
visible with **Locate folder…** and **Remove**. Restored external folders remain locked until
their grants are revalidated through Browse or Add repo.

The private `~/.patchbay/sessiond/` directory contains the versioned loopback endpoint,
credentials and session history. Only the native host connects; credentials are never
sent to webviews. Each process incarnation retains at most 512 KiB of output. Older
incarnations remain accessible in Sessions until **Forget** removes an ended session.
Replay is bounded scrollback, not an exact reconstruction of every full-screen application.
Service crashes and machine reboots mark prior work **Interrupted**; recovery is explicit.
Moved folders must be relinked, and a resumed conversation still needs its recorded working
directory and provider history.

### Backing up settings

**Settings → Export settings…** saves one JSON file with your agent roles, chat agent, Auto,
review council, notification, usage and editor preferences, agent profiles, local models and custom
presets. The file is
readable only by you. When profiles set environment variables, which may hold tokens, export asks
whether to include their values. **Settings → Import settings…** replaces those settings from such
a file after confirming. Imported profiles are added or updated by id, and other profiles are kept.
API keys never leave the OS keychain, so OpenRouter profiles imported on another machine need their
key entered again in **Agent profiles**. Import also names profiles whose executable is missing and
role presets this machine doesn't have.

Some things aren't included:

- the component map, since `patchbay.json` belongs in the repository
- per-project layouts, recovery drafts and pending merge cleanups
- tasks and stories, kept in each repository's `.git/patchbay/`
- extensions
- local model tokens
- `~/.patchbay/sessiond/`, which is machine-local and should never be copied

Agent terminals/devices accept `"adapter": "claude"`, `"adapter": "codex"`,
`"adapter": "antigravity"` or `"adapter": "muse"`. Recognized direct
provider commands get defaults; select an adapter for a custom command. **Resume**
explicitly resumes an ended conversation by its stored provider ID, separately from its PTY ID and process generation. Recognized resume instructions
capture an exact ID; otherwise use **Set conversation ID…** in the row's **⋯** menu, which also
holds **Start new** and **Forget** for ended sessions. Patchbay
never selects the newest conversation in a directory. Resume preserves launch options and
Patchbay context. Unsupported compound/wrapper commands report an error when their options
cannot be preserved safely. See the [Claude CLI reference](https://code.claude.com/docs/en/cli-reference)
and [Codex CLI documentation](https://learn.chatgpt.com/docs/developer-commands?surface=cli).

**Settings → Agent providers** shows CLI authentication and status hooks separately. **Sign in**
runs `claude auth login`, `codex login`, `agy usage` or `muse login` in a temporary embedded terminal. The CLI stores its
credentials; login output stays outside Patchbay's session history. Closing setup cancels the
login process without logging out. New or resumed provider sessions check authentication first;
existing running sessions stay usable. Setup preserves drafts and selections and requires another
Start/Send click after sign-in. Unknown status offers Retry and Continue anyway; custom wrappers
with explicit adapters receive guidance and require explicit continuation.

Status hooks can be installed independently of sign-in. Install,
check, or remove Patchbay-owned entries in the active user hook source while preserving
existing settings. Antigravity's are a `patchbay-status` group in `~/.gemini/config/hooks.json`, and Muse's live in `$XDG_CONFIG_HOME/muse/settings.json` (default `~/.config/muse/settings.json`) with `"schema_version": 1`.
Codex definitions require review/trust through `/hooks`; Patchbay retains
output-based Active/Quiet until native reporting is confirmed. Confirmed hooks report Working,
Needs input, Ready for review, Idle, and Ended, including quiet working turns. See
[setup details and remaining platform/provider release gates](docs/agent-status-validation.md).

```sh
cargo build -p patchbay-cli -p patchbay-sessiond
./target/debug/patchbay-cli sessions list
./target/debug/patchbay-cli sessions attach SESSION_ID   # Ctrl+] detaches
./target/debug/patchbay-cli sessions stop SESSION_ID
./target/debug/patchbay-cli sessions set-conversation SESSION_ID PROVIDER_ID
./target/debug/patchbay-cli sessions resume SESSION_ID
./target/debug/patchbay-cli sessions forget SESSION_ID
./target/debug/patchbay-cli sessions shutdown            # refuses if work is running
./target/debug/patchbay-cli sessions shutdown --stop-running
```

Development and Tauri packaging build and copy the helper automatically. Standalone CLI
installations need `patchbay-sessiond` beside `patchbay-cli`. `PATCHBAY_STATE_DIR` selects isolated
local state for tests; it must be an absolute path. `npm run smoke:workspace` accepts a second
fixture through `PATCHBAY_SMOKE_ROOT_2`. `npm run smoke:lifecycle` creates isolated fixtures,
quits and relaunches the desktop, and verifies the same process and recovered workspace. It
serves the frontend on a free port (1420 when free) passed as `PATCHBAY_DEV_PORT`.

## Graph actions

Use **Groups** beneath the component hierarchy to save reusable component sets in
`patchbay.json`. New groups include the selected canvas components; expand a group to edit
membership. **Plan** uses the group as the planner scope. Groups and task roles autosave once a map configuration exists.

In the component inspector, assign each task terminal a **Graph action**: **Development
environment**, **Validation**, or **Manual only** (the default). Shells and agents are never
started by graph actions. Commands are opt-in; detection (including extension detectors) never assigns a role. A role on a
terminal that isn't a task with a command only fails the action that would run it.

A group's **Start** launches its development tasks together. **Start dependencies first**
opts into dependency ordering within that group: targets start before their consumers.
Components in the same stage start together. A task's configured **Ready when output contains…**
text gates successful startup and the next stage; the match ignores case and terminal escapes. A printed URL cannot
bypass explicit readiness text. Without readiness text, the start watches for 3 seconds after
it last launched such a task: one that fails at once fails the start. A task that exits with code 0
has finished its work (a build-install-launch command, or `docker compose up -d --wait` and a
marker) and passes, if it printed its readiness text first. A failed start names the terminal
("API › Dev"), its exit code and its terminal's last line, or says it printed nothing.
Each group's **Readiness timeout** (whole seconds, 1–3600) bounds how long a task may take to
print its readiness text, ordered or not. Dependencies outside the group are not automatically started. Ordering cycles fail before
any task launches. Readiness timeouts or early exits roll back tasks launched by that attempt.

**Stop** cancels pending startup and stops the group's managed tasks in reverse startup order,
escalating to kill stubborn processes. Tasks shared by another started group keep running.
Manually started tasks are reused but remain outside group ownership. Deleting a group stops
its managed tasks first. Environment ownership lives in the session service; configuration is saved separately.
Switching projects or tasks keeps environments and other terminals running.

**Validate affected** runs the component's validation tasks and the validation tasks of every
transitive consumer, once each. Validation runs sequentially and continues after nonzero exits.
An already-running validation task blocks the run. Components without configured validators
are reported as skipped. Locked or missing component folders fail before any command launches.
Results appear under Groups; click a result to open its terminal output. Stopping one
validator's terminal marks it stopped and moves on; **Stop validation** stops the running one and
reports the rest as not run, keeping earlier results. Only one coordinated graph action runs at a time.

With a task active, graph actions run in its worktree under its session ids, and each task keeps
its own environment per group. A group or validation that needs a component outside the task's
repository fails before anything launches.

`npm run smoke:actions` exercises task roles, group configuration, ordered startup, readiness,
shutdown, affected validation, terminal results, planner reuse and project reset in the app.

## Contributing

Issues and pull requests are welcome. For anything larger than a small fix, please open an issue
first to discuss the approach. Run the [checks](#checks) before submitting. [`CLAUDE.md`](CLAUDE.md)
describes the architecture, the Rust ↔ TypeScript types that must stay in sync, and the test
setup, and is a good map of the codebase for humans and agents alike.

By contributing, you agree that your contributions are licensed under the project's MIT license.

## License

Patchbay is released under the [MIT License](LICENSE).

### Agent profiles and OpenRouter

Open **Settings → Agent profiles…** to create a local Claude Code profile. Choose
**Claude Code via OpenRouter**, enter a full OpenRouter model ID, and provide an API key.
Keys are stored in the OS credential manager, separately from project and workspace files.
Alternatively, reference an environment variable available to the session helper; restart
that helper after changing its environment. Claude Code must already be installed.

Leave the configuration directory blank for a fresh, isolated directory. A reused directory
with a cached Anthropic login may require logging out of Claude Code for that directory.
Save the profile, install its status hooks, and select it in **Agent roles** or an agent picker.
One profile selects one model; duplicate profiles to configure additional models. Duplicates
receive a fresh directory and require their own credential selection.

Saving performs local validation only. Verify actual routing in OpenRouter's activity dashboard.
Profiles retain the Claude Code agent runtime, so model compatibility depends on Claude Code.
OpenRouter profiles do not use Claude subscription usage gates; OpenRouter billing is external.
Archiving hides a profile from new-agent pickers while existing sessions retain their recorded
configuration. Resuming uses the recorded model and directory with the current saved key.
Advanced environment values are non-secret and are retained in launch commands; use the API-key
field for credentials. On Linux, OS credential storage requires a running Secret Service.
