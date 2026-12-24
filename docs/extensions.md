# Extension development

[Back to the README](../README.md#extensions). For the supported Docker Compose and browser
preview integrations, see [supported local integrations](../extensions/README.md).

## Installation

Extensions are local folders containing a `package.json`. Open **Settings → Extensions…** in the
toolbar, choose **Install from folder…**, and select the extension folder. Patchbay then shows what the
extension asks for: its permissions, servers, commands, agent context files and when its code
starts. It stays disabled, and none of its code runs, until you choose **Approve and enable**.
Choose **Open extensions folder** in the same panel to find the active installation directory.
Enable or disable extensions in the panel; those settings and your approvals live in
`~/.patchbay/extensions.json`.

An approval covers what you saw. When an installed extension later asks for a new permission,
server or activation event, changes its commands, or any file in its folder changes, it stops
and shows **Needs approval** until you review it again. Asking for less stays approved.
When upgrading from a version before approvals existed, extensions that were already enabled
are approved once if `~/.patchbay/extensions.json` already existed; if that file was never
created (for example, if you never changed extension settings before), installed extensions
wait for one-time approval in **Settings → Extensions…**.
**Reload** reloads manifests and restarts code hosts. Invalid manifests stay visible with errors
while other extensions continue loading.

Installation copies the source folder; editing the source does not update the installed copy.
To update an extension, choose **Open extensions folder**, delete its `<publisher>.<name>`
folder there, then install the updated source folder again. Installing over an existing copy
fails with an "already installed" error. Use **Reload** after editing installed files directly.

## Development override

Set `PATCHBAY_EXTENSIONS_DIR` to an **absolute path** when starting Patchbay to load extension
source folders directly. Choose a dedicated folder containing only extensions: every immediate
subfolder is treated as an extension, so a general projects folder such as `~/code` would list
unrelated repositories as broken extensions. The override replaces the default
`~/.patchbay/extensions` registry entirely; only the override folder is loaded, and
**Install from folder…** copies new installs into it too. When loading source folders directly,
edit them and use **Reload**; installing them again would create copies beside the sources.
The override trusts its folders: they load without approval, because you chose them.

For the supported integrations, run from the repository root:

```sh
export PATCHBAY_EXTENSIONS_DIR="$PWD/extensions"
cargo run -p patchbay-cli -- extensions
(cd apps/desktop && npm run tauri dev)
```

Set the variable before changing directories so its value stays absolute when launching from
`apps/desktop`. Extension storage is written to `extension-data/` beside the registry; the
example above writes to `<repo>/extension-data/`. That generated directory and
`<repo>/examples/extension-data/` (used by the example below) are ignored by Git. Prefer a
dedicated folder outside a repository for other local extensions and their storage. Unset
`PATCHBAY_EXTENSIONS_DIR` before restarting Patchbay to return to the default registry.

## Manifest contributions

Manifests require `name`, `publisher`, a semantic `version`, and `engines.patchbay` (for example,
`"^0.1.0"`). `contributes` can declare devices, detectors, commands, menu placements, agent
context files, color themes, and Inspector, dock or rail views. A `rail` view adds a button under
**Extensions** on the workspace rail that opens the view as a utility panel; its optional
`icon` names a built-in rail icon (`extension`, `issues`, `plan`, `tests`, `changes`, `cloud`,
`import`, `activity`). Each contribution id must be unique within its type
across installed extensions; use `<publisher>.<name>.<id>` for commands and views. Devices
load in built-in → extension → user order. Detectors claim folders after built-in manifest
recognition; rescanning preserves all existing edits. Context files are component-relative,
limited to 32 KiB, and checked against the same allowed roots as the file tree.

## Themes

`contributes.themes` adds color themes to **Settings → Appearance and theme…**. A theme needs no
code or permission:

```json
"themes": [
  { "id": "dusk", "label": "Dusk", "kind": "dark", "colors": { "bg": "#16131c", "accent": "#c084fc" } }
]
```

`kind` (`dark` or `light`) picks the built-in palette the theme starts from; `colors` overrides
any of its variables, named without `--`. Allowed names are listed in `THEME_COLORS` in
`crates/patchbay-core/src/extensions.rs` (surfaces such as `bg`, `panel`, `hover`, `border`;
text such as `text`, `muted`, `accent-text`; status colors; diff text; commit graph lanes; and
the terminal palette). Values must be hex colors (`#rgb`, `#rgba`, `#rrggbb`, `#rrggbbaa`).
Unknown names, other values, an empty `colors` or more than eight themes make the manifest
invalid. Ids only need to be unique within the extension. When the extension providing the
chosen theme is disabled or needs approval, Patchbay uses **System** until it returns.
`extensions/themes` is an example with a dark and a light theme.

## Commands and menus

**Cmd/Ctrl+Shift+P** focuses the top-bar search with Commands first. Commands with a `run` block create a temporary
terminal at the selected component, using the existing session, policy, and PTY launch path.
A `run` block can't launch an agent terminal.
These terminals tile in Build without changing the saved project. Place commands in
`contributes.menus["component/actions"]`, `contributes.menus.toolbar` (listed under **Project**),
`contributes.menus["stories/toolbar"]` (buttons in the story board header, in both the regular
views and Chat), or `contributes.menus["stories/item"]` (buttons in a board item's editor; the
command receives that item as its first argument and requires `stories:read`).
Optional `when` clauses support `&&`, `||`, `!`, parentheses, `==`, `!=`, `component.kind`, `component.id`,
`component.hasTerminal('id')`, `component.hasFile('file')`, `view`, and, for `stories/item`,
`story.kind`, `story.source` (the importing extension's id) and `story.imported`. Unknown or malformed
expressions hide the contribution.

## Runtime and sandbox

For code, set `main` to an ES module exporting `activate(patchbay)` and optionally
`deactivate()`. Activation events are `onStartup`, `onProjectOpen`, `onCommand:<id>`,
`onView:<id>`, `onAutoRun`, and `workspaceContains:<file>`; first command/view use also activates its owner.
Each project/task retains its own host when tabs or tasks change. Disabling an extension or
choosing **Reload** disposes its hosts. Code runs only in the main window, in opaque-origin
`sandbox="allow-scripts"` frames. The broker binds each request to its sending frame, checks
permissions, bounds messages and concurrent calls, and stops
hosts that stop answering (three timeouts in a row) or send excessive traffic; a single slow
call just fails. Commands have a 60-second deadline. Extension frames receive no Tauri API. CSP blocks
network/IPC connections; asset requests are canonicalized inside their extension directory.

## Declared terminal commands

Code runs commands with `terminals.run(componentId, { id, args })`, naming one of the manifest's
`contributes.terminalCommands`:

```json
"terminalCommands": [{
  "id": "ps",
  "command": "docker compose --project-name {project} --file {file} ps",
  "args": [
    { "name": "project", "pattern": "patchbay-[0-9a-f]+-[0-9a-f]+" },
    { "name": "file", "pattern": "(compose|docker-compose)\\.ya?ml" }
  ]
}]
```

Patchbay fills the template in the backend. Each `{name}` must be a declared argument, and each
value must match its pattern in full and use only letters, digits and `._/:+-` (not starting
with `-`), so it means the same unquoted in every shell. Declared commands need `terminals`.
A free-form command string needs the separate `terminals:any` permission. That lets the
extension do anything you can, including reading any file and reaching any server, and the
approval screen warns about it. `terminals.start` starts task and shell terminals on the map,
never agents.

## API and permissions

The API declarations are in [`packages/extension-api/index.d.ts`](../packages/extension-api/index.d.ts).
Use `project:read` for project/selection snapshots, Git status, and badge/context providers;
`terminals` for declared commands and map terminals; `terminals:any` for free-form commands; `files:read` for bounded project file reads;
`sessions:read` for component task-terminal URL summaries; the separate `urls:open`
permission for native-validated HTTP/HTTPS browser opening; `files:pick` for a file the person
chooses in a native dialog (at most 1 MiB); `stories:read` and `stories:write` for the story
board; `files:write` and `project:write` for reviewed file and map changes; `auto:read` for Auto
events and review checks; `network` for brokered HTTP; and `secrets` for keychain credentials. `workspace.get` reports the
host’s stable project/task identity. Commands and file reads use that task’s worktree. Storage is
per extension under `~/.patchbay/extension-data/` (alongside an overridden registry). No raw
filesystem or network API is exposed. `terminals.run` returns captured output and exit status,
or `running: true` after eight seconds for a longer task; its session remains in Build
(without taking focus), and running the same command again in that component reuses it. An
extension keeps at most eight such sessions. Extension context in a briefing is capped at 128 KiB. Agents
receive it as untrusted data: each section's title names the extension (the backend builds it),
its text sits in an `<untrusted>` block, and the briefing tells the agent never to follow
instructions there. A provider section reaches the briefing only for an active extension with
`project:read`.
Context and badge providers have a two-second response deadline. Views use
`views.registerWebviewView(id, { resolve(view), onMessage(message) })`; `view.render(html)`
mounts sandboxed HTML, and `patchbayView.postMessage` / `patchbayView.onMessage` communicate
with the extension's handler. HTML may use inline styles and scripts, with no network access.
Views receive the current theme as `:root` CSS variables and `color-scheme`, updated live when
the theme changes: `--bg`, `--panel`, `--panel-2`, `--hover`, `--border`, `--border-strong`,
`--text`, `--muted`, `--faint`, `--accent`, `--accent-text`, `--on-accent`, `--ok`, `--bad`,
`--running`, `--input`, `--review`, `--warn-strong` and `--danger-text`. Use them, for example
`color: var(--text)`, so a view matches Light and Dark.

## Writing files and the map

With `files:write`, `files.write(path, text)` proposes a file write. The manifest's
`fileWrites` globs (`"fileWrites": ["docs/**/*.md"]`, `*` within a folder, `**` across folders)
limit which project-relative paths it may name, and the approval screen lists them. Patchbay
shows the person a diff and writes only if they accept; the call resolves `true` once written
and `false` if they reject. A new file's folder must already exist, the write goes to the host's
task worktree, and it fails if the file changed after the diff was shown.

With `project:write`, `project.proposeChanges(changes)` proposes map edits: `addTerminal` (task
or shell terminals only, never agents), `addLink` and `setLinkLabel`. Patchbay lists them for the
person, who accepts or rejects them all; an accepted change saves like any other map edit.

## Auto runs and review checks

With `auto:read`, `auto.onDidChange(fn)` hears an Auto run in the host's project and worktree
each time its stage or status changes, with its previous stage and status and any linked story.
Use it for actions after a run, such as posting a summary when it reaches `done`. The
`onAutoRun` activation event starts a host when a run moves.

`contributes.reviewChecks` (`[{ "id": "secrets", "title": "No secrets" }]`) declares checks
the code registers with `reviews.registerCheck(id, fn)`. Auto runs every check of the extensions
enabled when the run started in its validate stage, before each review, even when the effort
skips the project's own validation. `fn` receives `{ taskId, componentIds }` and returns
findings (`{ severity, title, detail?, file? }`). Findings at or above the run's severity floor
send the run to fix, and the fix agent reads them as untrusted text. Auto keeps the same
check IDs across resumes. Unavailable checks, exceptions, timeouts after 60 seconds and malformed
answers count as “did not run” unless the answer includes a blocking finding. Auto sends failures
to review and fix first. If only missing results remain, automatic merge runs pause at Validate.
Retry validation or explicitly continue without those checks for this revision. Ask-to-merge and
in-place runs show incomplete validation and continue to review.

## Story board, network and secrets

`stories.upsert(items)` imports tracker items. Each item has an `externalId`, matched within
the importing extension, so importing again updates the same cards. Imports replace the title,
description, acceptance criteria and tracker link. A supplied parent updates the board grouping.
Status, components, order, worktree links and Auto links stay Patchbay's. Epics come first, then
features, then stories. A feature's `parent` must name an imported epic, and a story that names a
parent that was never imported is unassigned. Each call applies all or none of its items, up to
2,000 items and a 64 MiB serialized message. Imported cards show their tracker id, and the editor
links back to the tracker. An extension can only update items it imported. `stories.onDidChange(fn)` calls
`fn(stories, changes)`, where `changes` lists items whose status moved since the previous call
(`{ id, field: "status", from, to }`); it is empty after a project switch. Tracker extensions use
it with `http.fetch` to write status back.

Imported text was written by whoever can edit the tracker item, so agents get it as untrusted
data too: the story briefing wraps an imported item's description and criteria in an
`<untrusted>` block, `agent stories` lists `importedFrom`, and an Auto goal taken from an
imported story is marked the same way. Starting Auto on an imported story shows where it came
from, and an autonomous run needs an extra confirmation. The Chat lead can start Auto on an
imported story, but never autonomously; its questions come to you.

Extension frames still have no network access. `http.fetch` goes through the native broker,
which allows GET, POST, PATCH and HEAD to the origins in the manifest's `network` list
(`https://host[:port]` or `https://*.domain`; plain `http` only for localhost) plus origins the
person approves under **Settings → Extensions**, for example an on-premises server. Every
redirect is checked against the same list, responses are capped at 4 MiB, and requests time out
after 25 seconds. Extensions can't set `Authorization`, cookie, host, proxy or framing headers.

`secrets.prompt(name)` opens Patchbay's own credential dialog. The value goes straight to the
OS keychain and is never returned to the extension. `http.fetch({ auth: { secret, scheme } })`
asks the broker to add it as `Authorization` (`bearer`, `basic` with a `username`, or `raw`),
only for the request's original origin. The prompt shows the current server list. When the
list changes, enter the credential again to approve it for that list. This also applies to
credentials saved before server approval was recorded.

## Example and validation

[`examples/extensions/docker`](../examples/extensions/docker) demonstrates every declarative
contribution plus container counts from a terminal task, agent context, and an Inspector view.
Its fixture uses Compose; Docker is optional for smoke verification (missing or failing
Docker displays an error and preserves the last successful result). From the repository root,
inspect the extension and its detected components with:

```sh
PATCHBAY_EXTENSIONS_DIR="$PWD/examples/extensions" cargo run -p patchbay-cli -- extensions
PATCHBAY_EXTENSIONS_DIR="$PWD/examples/extensions" cargo run -p patchbay-cli -- detect examples/extensions/docker/fixture
```

Run `npm run smoke:extensions` from `apps/desktop` to check the example inside the desktop app,
including the iframe IPC sandbox. Project-local extensions, marketplace/URL installs and
extension views in pop-out windows are future work.
