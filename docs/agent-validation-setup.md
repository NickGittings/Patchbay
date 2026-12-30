# Run & test setup with an agent

One detection agent works out how to prepare, run and test a project in a worktree: the
Development terminals a stack starts, the one-shot checks that validate each component, optional
worktree setup, and what two copies of the app running at once would share. It submits
everything as one version 2 proposal (`agent propose-stack --file -`), reviewed in the Stack panel.

Start it from either place:

- **Stack panel → Run & test detection → Detect run & test setup** (optionally targeting a stack
  to replace).
- **Build → Tests tab → Set up validation → Configure checks with an agent…**, which picks components first. The
  selection narrows only the checks; the rest of the proposal covers the whole map.

The review lists Development changes, checks with their execution folder and evidence, why
components have no checks, worktree setup, and the parallel-instance resources and blockers.
**Apply** makes one ordinary map edit: Development startup, Validation terminals, worktree
setup (approved to run, since you reviewed it) and `Project.instances` (`parallelSafe`, notes). **Apply and run checks** also runs the
applied components' validators in the active worktree, without traversing dependents. **Discard**
changes nothing. Changed folders, removed terminals, changed commands and assigned roles are left
unapplied with an explanation.

## Readiness and stopping

The agent's `readyWhen` must appear on every start, including when a service is already
running: an attached `docker compose up` doesn't replay a running container's startup log, so the
briefing prefers `docker compose up -d --wait <service> && echo '<service> ready' && docker
compose logs -f --since 1s <service>` with the marker as `readyWhen`. Terminals whose work outlives
their process (detached containers, containers with a restart policy, simulator apps) get a
`stopCommand`, which Patchbay runs from the same folder and environment before every stop, rollback
and worktree removal (up to 60 seconds in all for one stop, including terminals that already
exited when their worktree is removed). Without one, Stop hangs up the terminal and force-kills it
a second later, leaving those containers running. The review shows each stop command; the Stack
rail and Inspector edit it. Before submitting, the agent verifies its commands with read-only checks
(`docker compose version` and `config`, `xcodebuild -list`, `xcrun simctl list devices available`,
project files) and says in reasons what it couldn't verify. Apps a developer runs, such as an iOS
app on a simulator, get a Development terminal that builds, installs and launches them.

Commands run through the login shell (`$SHELL -ilc`). Under `set -e`, a lookup that can find
nothing, such as `grep` inside `$(…)`, ends the script before its fallback, so the briefing
requires `|| true` on such lookups and an explanatory message before any deliberate exit. The
agent syntax-checks each command with `"$SHELL" -n -c` and runs its read-only lookups both as the
main checkout and as a never-started worktree (`PATCHBAY_INSTANCE=1`, an unused
`PATCHBAY_INSTANCE_ID`), confirming each reaches its create or start step. Compose readiness
markers end with the published address (`echo "web ready at http://127.0.0.1:$PORT"`):
an address the command prints itself replaces any from container log lines (`web-1  | …`),
which name ports inside the container, so the published address is shown and health-checked.

## Parallel instances

Every component terminal and worktree setup gets `PATCHBAY_INSTANCE` (0 in the main
checkout, the lowest free number from 1 per task), `PATCHBAY_INSTANCE_ID` (`main` or the task id),
`PATCHBAY_PROJECT_ROOT` and `PATCHBAY_WORKTREE_ROOT`. Detected commands derive ports, database and
compose project names from them with shell defaults, so the main checkout behaves as before, for
example `PORT=$((3000 + ${PATCHBAY_INSTANCE:-0}*10))`. Patchbay does no templating. The main
checkout keeps its existing compose project name, ports and data; worktrees suffix the compose
project (`COMPOSE_PROJECT_NAME` overrides a file's `name:`) in every compose command, and replace fixed host ports through a generated `ports: !override` file
selected with `COMPOSE_FILE`. Native app builds receive the worktree's backend address as a
build-setting override and run on a per-worktree simulator. When
`instances.parallelSafe` is set, environment starts and validations run per checkout at once.
Otherwise worktrees take turns with one copy of the stack: **Start** in another worktree (shown as
**Move here**, with a "Running in …" line on the stack) stops the copy running elsewhere and starts
it from the selected worktree, and compose commands that build images pass `--build` so that
worktree's code runs. An agent may move a stack an agent started, but not one you started: it is
told to ask you first. Before a stack whose terminals use Docker starts, Patchbay starts the runtime
`docker context show` names (`colima start`, or Docker Desktop) when `docker info` fails, and waits
up to 2 minutes for it. When it can't (another runtime, a remote context, a start that fails), the
stack starts anyway and its notice says why.

## Secret files

The briefing forbids opening or searching `.env`, `.env.*`, keys, certificates, credentials and
similar files; templates (`.env.example`, `.sample`, `.template`) may be read for variable names.
Detection sessions carry `PATCHBAY_SECRET_GUARD=1`, and the Claude/Codex `PreToolUse` hook denies
file tools on matching paths or globs and shell commands that name them or search hidden or
ignored files. Shell matching is best effort: quoting, variables and substitutions can hide a path.
It relies on the provider hook integration being enabled. Worktree setup may copy secret
files from `$PATCHBAY_PROJECT_ROOT` without reading them; per-instance overrides go in a generated
file the app's loader reads after `.env`, never in edits to `.env`.

## Agents set it up themselves

When an agent runs `agent validate…` or `agent environment start` in a project that was never
detected (no `instances.detected`) and has nothing of that kind configured (no Validation terminal
anywhere for a validation that covers components, or no stack at all), Patchbay starts the detection with the agent's provider and applies the result
without review. Agents in other worktrees asking meanwhile join the same detection. The CLI prints
progress lines and waits up to 15 minutes; on failure, timeout or a fallback to review it reports
why and the original request runs with the current configuration. After applying, the detected
worktree setup is approved and run in the asking worktree, and the request continues; a
setup that fails or outlives 10 minutes is marked skipped there, so it never blocks that
worktree's agents. A detection already running or waiting for review answers the agent at once,
and a proposal whose save fails is taken back and left for review. A toast offers **Undo**
(restores what is unchanged since, restores the approval of the setup command approved before or withdraws
it, and keeps the project marked detected) and **Review** (the applied proposal, read-only).
Restarting the detection terminal by hand gives a reviewed proposal unless an agent still waits. Discarding an
agent-triggered proposal that fell back to review also marks the project detected. The Stack
panel's **Let agents set up run & test automatically** (workspace layout, on by default) turns
this off; agents then get the old result with a hint.

Pending submissions left by the retired standalone discovery (`propose-validation`) still get one
last review under Set up validation in Build's Tests tab; the command itself now fails with a pointer to
`propose-stack`.

Verification: `smoke:stack` and `node scripts/smoke-all.mjs validation` cover detection with checks
from the Run entry, retained selection on restart, Apply and run checks, and two checkouts running
at once with distinct `PATCHBAY_INSTANCE` values. Detection with real providers, the secret guard
and automatic setup need hands-on acceptance testing.

## Worktree setup

The Stack panel's **Worktree setup** section holds the project's command that prepares each new
worktree (installs, copied secret files), with its state in the selected worktree: Not run yet,
Running…, Done, Failed (exit code and the last line it printed), Stopped or Skipped. One button
does what fits (**Approve and run**, **Run**, **Run again** or **Stop**), with **Skip** beside it.
A command asks for approval only when it came in through git (`patchbay.json` is tracked) and
isn't the one you approved; saving it in the editor or applying a reviewed proposal approves it, so
a gitignored `patchbay.json` never asks. A worktree whose setup hasn't succeeded runs the
project's current command on its next run. Agents in the worktree wait while setup runs or waits
for you; a failed setup lets them start, with a warning in their briefing. A worktree made before
the project had a setup command offers **Run** too, but its agents never wait for it.

Detection proposes a command whenever a fresh worktree would lack dependencies or files its builds
or checks need. For dependencies—both in `worktreeSetup` and in Development commands—the briefing
assumes no particular stack: the agent works out the project's own package manager from its
lockfiles, manifests and configuration, never switches it or changes the lockfile, and picks the
option that adds the least disk use per worktree. That is a shared global cache or
content-addressed store (used directly, or through links or copy-on-write clones; when
concurrency-safe, it needs no per-instance isolation) first; then a copy-on-write clone of the
main checkout's dependency folder when the platform and filesystem support it, the folder is
relocatable (a Python virtualenv isn't), it runs in a separate worktree without the target folder
already present, and both lockfiles match together with a check that the folder is current (or a
locked, offline-preferring install on the clone afterwards), removing only a partial copy from a
failed clone and falling back to a normal install; then a cache-first install, which saves
downloads but not disk. Mutable dependency folders are never symlinked between worktrees, and
build output isn't shared where worktrees would contend for it. The proposal's reason records the
command's platform, shell and filesystem scope and why it is the most storage-efficient safe
option.
