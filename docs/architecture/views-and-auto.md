### Views

Auto mode (`lib/auto.ts`, `components/auto/`) is a per-worktree frontend controller: plan → implement → validate → review ⇄ fix → merge gate → merge (or Done, for a run in place). Light/Standard/Thorough presets set the fix budget, severity floor and validation; Advanced overrides and ask/automatic merge are chosen per run. Each agent stage launches its own preset (`AutoRun.agents`, else `device`, the only one older runs record; `agentFor`), seeded in the dialog from the global agent roles; the implement stage still hands off the plan stage's planner. With several reviewers (`AutoRun.reviewers`), the review stage launches them in one round (`startReviewAgents`), tracks the first and owns the rest (`laneSessions`, stopped when the stage ends, on Stop, Skip and settling); its completion waits while another reviewer still works, before judging the combined verdict. Every session a run tracks is an `AutoLaunch` (session id, start time, launch request, review lane, turn): the primary in the run's `session*` fields, reviewers beside it in `laneSessions`; `launches`/`track` convert between them, so a reviewer taking the lead just moves to the front. Auto owns a launch while its process generation is the one it launched: its start time, else its launch request is still its record's latest (`owns`), and `stopOwned` rechecks that as it stops each one. `startReviewAgents` always sends a round id (also for one reviewer) and returns each started reviewer's session id, request id and lane (`started`), adopting after its one reconciliation a start whose lost reply the backend couldn't recover yet; the run records them and `reviewRound`. `observe` judges every tracked session the same way for the drive and Resume (failed: forgotten, stopped, relaunched, or exited or idle before finishing its turn; asking for input counts as being in a turn, and only the reviewer an input wait opened counts as stopped while it waits), and `roundStatus` classifies Auto's round from those and the findings, matched by lane: `superseded` when the latest round isn't `reviewRound` (someone started a newer review), `broken` when a reviewer failed before writing or an untracked launch was never confirmed, `complete` once every reviewer finished its turn or failed after writing, else `running`. The drive pauses on a superseded or broken round with what to do, and stops tracking reviewers that failed after writing, also during an input wait (it follows a tracked agent while the run is running or waiting on you; Pause or Stop end that). Resume (refused while the session service is disconnected) keeps a running or complete round's reviewers that still work. It ends a broken round: it stops the round's reviewers it owns and infers the stage again, so it reviews anew, but asks the user to close any it can't prove it started instead. A superseded round stops only what Auto owns; the newer review's sessions stay and inference follows them. A review launch the service refuses with `session::TERMINAL_RUNNING` (↔ `types.ts` `TERMINAL_RUNNING`, matched by exact text) pauses rather than failing the run. It can infer the next stage from manual work, pauses for input or interruptions, and requires installed authoritative status hooks. `TaskWorkspace.auto` is UI state in the workspace layout, never `patchbay.json` or `dirty`; every unfinished restored run is Paused until Resume, its explicit scheduled trigger, or an eligible autonomous startup continuation (done, stopped and failed runs stay so) and keeps tracking, and owning, the agent it launched, which outlives the app in the service. A task's inferred goal comes from its own plan only. Every worktree, including the main checkout, owns its planner and plan. Only an explicit project-draft handoff transfers plans and history into a new worktree; ordinary creation, attachment and the Auto dialog's New worktree… button do not inherit project drafts. A start of a terminal a run still tracks sends the run's recorded brief (`AutoRun.sessionBrief`, and a planner's `plan` kickoff, whose resume command drops its prompt) so Restart's fingerprint matches. The plan stage finishes only once its worktree plan or proposal differs from when the planner launched (`planMark`). A new run on a branch whose earlier work is already merged plans its goal instead of ending as Done; the dialog previews with the same inference. Automatic merge needs a HEAD whose current findings leave nothing to fix at the run's severity floor (`mergeableHead`); otherwise the merge gate asks, and skipping a fix whose budget ran out goes there too. An agent whose stage didn't finish (an incomplete merge, an unreadable verdict) stays running and tracked for the user. Validation runs through `lib/actions.ts` `graphActionIn` and pauses when the backend refuses it. A run records its branch (`AutoRun.branch`) when it starts and judges only that branch: when its worktree has another one checked out, a running run pauses and the approval wait reports it. The approval wait shows merge-status errors in `AutoRun.gateError`, never in its reason, and keeps retrying. A merge agent that ends, is stopped or forgotten, while waiting or not, first checks Git, so a merge finished by hand ends the run Done; every path that finds the branch integrated (`settleIntegrated`) also stops an owned agent still running, since a finished run offers no Stop. Start is refused only while a launch may still attach its agent; a drive of a stopped run acts only on its own `runId`. Snapshots read `merge_outcome` only while merging or inferring the stage of a reviewed or merged branch (a fresh branch is trivially an ancestor). Auto reviews against the merge destination when it is a branch, resolves the project folder to the current worktree, and treats the planner as its own only while planning or tracking it. Validation without a validation terminal is skipped, not failed. Validation failures (`AutoRun.validationFindings`) keep a review from reaching the merge gate until a validation passes or the user skips validation; while they remain, finished work and resumed changed branches go to Validate whatever the effort's validation setting, and skipping or resuming an interrupted fix keeps them. A fix round counts once its launch returns a session, even if confirming it fails. The main window's `followAuto` watches raw agent reports and polls findings; updates are pinned through `patchTask`, and launches pause when the worktree is not driveable (see [Scheduler](scheduler.md)). Review completion requires a fresh structured verdict, and merge completion is checked in Git. `smoke:auto` uses a fake agent writing hook journals, findings, a fix commit and a real merge on scratch worktrees. Every stage Auto launches and still owns is recorded in its worktree's chat with `origin: 'auto'` and its run id (`recordStageLaunch`), so Chat and the Review view show it like any other launch. The Auto panel's strip is the shared Plan → Build → Review → Merge `StageStrip` (`autoStepper`); once work outside an ended run starts, it shows that work's stages instead, under a note. The Plan and Review views show no strip; they use the model only to pick their primary action. Review makes the next step's button primary (Fix, or Merge into… when the model offers a merge) and shows only the shown worktree's reviewers and merges. The Plan view defaults to the running planner's tab and makes Implement primary once a plan is ready.

Auto launch controls in Full and Simple mode expose two independent, default-off toggles:
**Autonomous execution** (`AutoRun.autonomous`, also saved in dialog drafts and the backend
`AutoBrief`) and **Merge automatically after review** (`merge.mode`). Autonomous runs can launch
while another worktree is selected as long as their project remains open. Their briefing tells
agents to make reasonable decisions, resolve routine problems and save required artifacts while
preserving command permissions. Full mode uses Standard effort with Advanced overrides. Simple mode
uses Light effort and applies only the fix budget override, including when a Chat lead inherits
settings from the previous run. Clearing Fix rounds disables Start until the field has a value.
Both modes can select either merge setting. A Chat lead's `startAuto` uses the same mode default
unless the request explicitly sets an effort.

The existing controller serializes autonomous recovery with launching and scheduling. It recovers
missing plans, unreadable review artifacts, incomplete stages and interrupted owned sessions.
Before recovery it reconciles service records and checks process ownership, the source branch and
competing agents. Confirmed conversational prompts receive a task-specific continuation through
`terminal_prompt`, which checks generation, authority and hook-confirmed readiness again in the
service; `needsInput` and pending approvals remain blocked pauses, with no terminal approval text.
Both continuations first take this window's terminal authority (`simpleComposer.ts`
`withTerminalAuthority`, as Chat's composer and Interrupt do), since a background run's agent is
usually on no screen. They pass `take: false`, so they gain it only while no viewer holds it: a
window someone uses for that terminal keeps it, and the refused prompt pauses the run for them.
Holds are counted per session, so authority is handed back, unless a terminal here shows that
session, only when the last overlapping hold ends. A resume gives the run a new id, and the stories
linked to the old one follow it (`stories.ts` `relinkAutoStories`), so the run can still complete
them and the lead's note about a followed story run still arrives.
Otherwise recovery stops only owned processes and relaunches. Optional scanner, Builder and
Sub-builder jobs receive the same autonomous briefing in their persisted provider run. Recovery uses
the provider's stable request identities, continues owned conversational prompts through a guarded
`continueJob` control and `terminal_prompt`, and retries failed jobs while retaining submitted
reports, assignments and isolated Sub-builder checkouts. Persisted `recovery` records the
stage, required artifact fingerprint, attempt count, action identity, timestamp and a pending
relaunch reservation. Polling and restart cannot submit the same prompt twice. A completed stage
or changed required artifact resets the budget; resetting sessions or review round IDs does not.
Three attempts without progress fail the run with the unresolved reason. Pause and Stop invalidate
in-flight recovery, and the panel and activity log show decisions, attempts and exhausted budgets.
If prompt submission fails, Auto pauses with the stage recovery summary or provider job ID and
the service's error message. An uncertain delivery warns that the continuation may have reached
the agent and asks the user to inspect it before resuming.

Recovery cannot increase the configured fix-round limit: autonomous runs fail when blocking
findings or validation failures remain at that limit. Automatic merge requires a current, covered
review at the severity threshold and required validation for the current HEAD and file modification
fingerprint (`validationHead`/`validationMark`). Changes after review return autonomous execution to
validation/review. Merge preparation in core also checks `MergeRequest.expectedSourceHead`,
so a commit made during asynchronous frontend preflight cannot bypass the reviewed HEAD.
With automatic merge disabled, execution waits at Ready to merge for approval.

Auto offers every other local branch as a merge destination. The dialog and the Chat lead's
`startAuto` request default to the open checkout's branch when eligible, then local `main` or
`master`. Runs that merge require an existing destination distinct from the source. When
inferring the next stage of previously reviewed or merged work, Auto checks integration even if
the destination has no checkout, so the dialog can leave an already integrated goal blank. The
merge stage and approval wait use the same fallback to recognize a merge done by hand. An approval
wait with a missing destination pauses for the user to choose a local branch. Before
resolving the destination checkout, Auto refreshes task ownership and checks that the run can
still launch and no other Auto run holds the checkout. Resolution uses the same path as manual
merges. Auto publishes task changes once it returns and rechecks that the run can launch before
starting the agent (see [Worktrees](worktrees.md)).

A worktree with no branch to review against, the project folder on its default (`main`/`master`)
or only branch (not a detached HEAD), runs Auto in place: plan → implement → validate → review ⇄
fix → Done, with no merge gate or merge. `autoSnapshot` falls back to the current HEAD as the base
for a run not started yet (`AutoSnapshot.inPlace`), and Start records it as `AutoRun.baseCommit`
and `IN_PLACE_MERGE`, which every later review of the run compares against (the backend accepts a
commit id wherever it takes a review base, `reviews::prepare` and `git::review`). Uncommitted work
present at Start is part of the first review, since reviews include the worktree's changes. A clean
review, skipping a review, or skipping the wait on an exhausted fix budget ends the run Done
(`afterReview` gives each run's stage after review); an autonomous run whose fix budget runs out
fails, as any run does. Clean findings of an unchanged HEAD start a new goal of a run in place at
Plan instead. In-place runs refuse to start at Merge or Ready to merge and never read
`merge_outcome`; restore keeps `baseCommit` only when it is a full commit id (`isCommitId`), so a
malformed one leaves a run that fails Resume with `NoReviewBase`. The dialog shows "Runs in place
on <branch>, reviewing against <short sha>, no merge." in place of the merge settings
(`MergeFields`), still offers New worktree…, and reloads when a Git refresh changes what the base
was judged from or the HEAD it shows (`reviewBaseMoved` against a `JudgedBase`), so a new commit
updates the sha and a checked-out feature branch or attached base switches it back to merging. The
run panel drops Merge from its stage strip and Merge now, and in place of the destination and merge
mode says the run is in place with no merge and which commit it reviews against. Findings and other
views show a commit as a short sha (`lib/commitId.ts`). Task worktrees and project folders on
another branch still need a destination and merge; one with no base at all still fails with
`NoReviewBase`, as does a started run without `baseCommit`. A run whose worktree checks out
another branch pauses (`BranchMoved`) as before.
Startup continuation and explicit schedule precedence are described in [Scheduler](scheduler.md).

The main window switches between Navigation (the canvas, with no component list since unified search finds components (Enter runs a component named exactly what was typed first, else the first result of the priority group, never another group's, so late file results can't change it, `lib/search.ts`; `focusComponent` in `lib/navigation.ts` centers one, after a view switch too, dropping React Flow's pending initial fit, and `withoutHierarchy` gives an old layout's list width to the canvas); nodes show changes, map issues, a dashed outline when they depend on a changed component (`lib/plan.ts` `affectedIds`), and a chip per role agent (Plan/Build/Fix/Review/Merge) whose hook activity wrote their files (`activity.ts` `writeActivity`; reads don't count), pulsing for ten seconds (`lib/activity.ts` `componentActivity`, published by `lib/mapActivity.ts` while Navigation or Chat's map is mounted, re-run on session changes and by a timer only while a pulse is live; a chip reveals that session); the Inspector's Files tab marks changed and agent-written files (root-relative, `../` for external components, as `activityFile` names them) and opens a changed file's diff below the tree; the inspector while `showsInspector` — the per-project `inspector` (opened or closed by the user) or else an existing selected component or link — and `ExtensionDock` while an extension contributes a `dock` view (Navigation and Chat show no terminals: every terminal opens in Build, Plan or Review, and Chat's drawer holds its agents); hidden panels collapse rather than unmount, so their tabs keep their state, since react-resizable-panels can't add a panel to a mounted group and the canvas must not remount, and reopen at the size remembered under `panels['App-open']`), Plan (highlighted canvas above a project-level planner dock, with New worktree in Planner scope), Implementation (labelled **Build** in the UI; ids, types and storage keep `implementation`; a controls row with Add terminal and New worktree, and an ordered component list with a visibility flag per entry, reached with Plan's "Implement →"; click a pill to toggle its visibility, × to remove it from Implementation, and "Add component…" to append one; Plan highlights update the same list and unhighlighting retains a hidden pill; each component's tiled terminals — `lib/taskTerminals.ts` also tiles every other session running in the worktree (stacks, validation, extension terminals), run & test and dependency detection agents (`MAP_SCOPE`) in every worktree, and exited sessions in `keptTerminals` (revealed with `setActiveSession`, started from Navigation's Inspector or component menu, failed, or exited while active; not agents in Chat, whose drawer holds them) until their × (`closeTerminalTile`, which also drops it as revealed, maximized and active, so the closed run's exit doesn't keep it again; on a detection tile it only stops the project's detection and keeps its record) — with an "+ Add terminal…" select that saves to the map, a per-tile maximize and × that asks for confirmation, waits for pending launches/restarts and stops every worktree copy before removing the saved terminal, and a pop-out button on each component's header; `revealTerminal` sets the UI-only `revealed`, which shows its component after the highlighted ones without joining them and un-maximizes other tiles), and Review (every changed component's files and diffs, plus project files, filterable by component chips and following the rail's Worktree panel; the components that may be affected, and whether each one's task terminals ran since the change: `ReviewView.tsx`, `lib/review.ts`). Review offers “Review branch…” then “Merge into…”, with both sessions in `ReviewAgentPanel` (`lib/reviewAgents.ts`, reserved `@review`/`@merge` scopes). Findings render as cards, never raw text (`components/findings/FindingsPanel.tsx`: verdict, severity filters, per-reviewer sections; `lib/findings.ts` splits the text into `[severity]`-tagged findings and `path:line` refs leniently, for display only, since counts come from the backend verdict; `lib/markdown.ts` renders their Markdown as elements, never HTML). Review's Findings button shows the source branch's findings in place of the diff, where a ref to a changed file opens its diff with a way back; Auto's utility panel shows the verdict and opens it there (`reviewFindingsFocus`, UI only). Review sessions also have a read-only Findings toggle, which keeps the terminal mounted underneath; the title reports whether findings cover HEAD and every uncommitted change in the reviewed worktree made before the review started (`Findings.edited_since_start`, computed in core, so the status never depends on Review's change list). Review bases include local branches (`git_branches` ↔ `gitBranches`). Findings refresh on focus and review exit, and every 5s while shown (Review's source branch, or while a review of the panel's worktree is busy or its Findings toggle is open); the merge dialog reports their status without blocking. Hide/Show agents, Sessions and Attention recover either scope without moving the active task or adding a Build tile. Panel layout ids remain `ReviewView-merge` and `ReviewView-merge-terminal`. Fixes stay in Implementation: a finished review with nonempty saved findings offers "Fix in Build →" (`lib/reviewHandoff.ts`), which asks the backend for the review's task (`review_fix_task`, `null` for the project folder, selected exactly; refreshing the task list first if it lacks that task or lists it as missing), activates it, and starts a fresh root agent with a preset of the reviewer's provider (session records keep no preset id), else `agentDevices`' first. The button waits while any review of that worktree may still be writing (`reviewWorktreeBusy`: running unless it reported the end of its turn, `review` (a self-reported one only until output resumes more than 2s later, since a follow-up turn doesn't change it), or its provider hooks confirmed it `idle`/`ended`; a permission prompt, a stale or unconfirmed `idle`, or no report at all keep it busy until exit), since interactive reviewers keep running at their prompt. A launch that fails removes the fix tile and switches back to the previous worktree, unless the user moved on. Only that agent receives the findings of the reviewed branch and the fix prompt; the view switches after launch succeeds if the user is still in that worktree, and unknown worktrees must first be added as tasks. `lib/diff.ts` parses a patch into hunks with old/new line numbers for `DiffView`. The shared pieces live in `components/changes/`; Review, the pop-out's Changes tab and Chat's diff step through changed files with ↑/↓ (and ←/→) in a change list, ←/→ in a focused diff once it can't scroll further that way, and the diff header's ‹ › buttons (`lib/changeNav.ts`; Review skips collapsed groups); with focus on body, `useStepKeys` steps only while the last click landed in the list or a diff (or before any click), so arrows still scroll the chat thread or findings; `ChangesPanel` also backs the pop-out's Changes tab. Change lists and diffs reload whenever the store's `gitChanges` object is replaced, which happens on every Git refresh. `view`, `highlighted`, `implementationComponents` (ordered ids and visibility), and `planStartedWith` are persisted in the per-user workspace layout; they never change `dirty` or `patchbay.json`. Plan terminals come from agent devices and use the reserved `@plan/<terminalId>` session scope. `plan_start` / `plan_context` in the Tauri adapter ↔ `planStart` / `planContext` in `lib/ipc.ts`; `context::scoped_plan_session_spec` launches in the selected checkout with the scoped briefing (Claude and Codex also get `--add-dir` for in-scope or nearby components outside the root), while `policy::Scope` supplies either a component or the planner's real component set to policy checks. `TerminalGrid` is shared by Implementation and component pop-outs. Navigation, Plan, Implementation (Build) and Review use ⌘1–4; open projects are listed in the rail's Project panel (`ProjectSwitcher`: switch, close, Open folder…; closing asks first while a project has running terminals); a saved `tasks` view falls back to Navigation. All views use the same session and xterm registries, preserving scrollback and window ownership.

Agent roles (Settings → Agent roles…, `lib/agentRoles.ts`) set global defaults for Scan, Plan, Builder, Sub-builders, Review, Fix and Merge: `agentRoles` lives in workspace settings, never `patchbay.json` or `dirty`. Legacy project assignments migrate once, preferring the active project and filling unassigned roles from the remaining projects; saved global settings, including cleared assignments, take precedence. `roleDevice` falls back to the caller's default (the planner's agent for Builder, the reviewer's provider for Fix), else the first preset. Review and Merge dialogs preselect the role, Plan shows its planner tab until one is picked, and an explicit preset (Auto's) wins over the role.

#### Agent preset compaction

Set compaction overrides in the agent preset's command; role assignments and `AutoRun.agents` let plan, implement, review, fix and merge use different presets. `context::decorate_agent` preserves Claude's `--settings` and Codex `-c` overrides when adding the briefing; `context::codex_review_command` also keeps the compaction override in native reviews. Claude's `-c` means `--continue`, not a configuration override.

- Claude (POSIX shell): `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE=60 claude`. Patchbay recognises the leading variable assignment. If a Claude settings file sets the same variable under `env`, it can replace the inherited value; use `claude --settings '{"env":{"CLAUDE_AUTOCOMPACT_PCT_OVERRIDE":"60"}}'` for a session override of user/project settings. See [Claude environment precedence](https://code.claude.com/docs/en/env-vars#precedence) and [settings precedence](https://code.claude.com/docs/en/settings#settings-precedence); managed settings still take priority.
- Claude (Windows): Patchbay runs preset commands through `cmd.exe`, so the POSIX assignment and single-quoted JSON above do not work. Save `{"env":{"CLAUDE_AUTOCOMPACT_PCT_OVERRIDE":"60"}}` in a JSON file, then use `claude --settings "C:\agent-presets\compact-60.json"`, replacing the example with the file's absolute path so it works in every worktree.
- Codex (POSIX and Windows): `codex -c model_auto_compact_token_limit=120000` is an example for a model with a 200000-token context window. Choose a token count for the selected model, leaving headroom below its context limit for tool results and output; this number is not a percentage or a universal recommendation. See the [Codex configuration reference](https://learn.chatgpt.com/docs/config-file/config-reference).

For long-lived, resumed plan and implementation sessions, consider an earlier threshold, such as 50–60% of the context window, to reduce input tokens per subsequent turn. Compaction summarizes the transcript and can lose file details; it also rebuilds the cached conversation prefix, so compacting more often is not a cache-retention strategy or a guarantee of lower total cost. See [Claude's prompt cache statistics](https://code.claude.com/docs/en/costs#prompt-cache-statistics).

Leave provider defaults for review, fix and merge unless there is a measured reason to tune them. [Claude's override can only lower the threshold](https://code.claude.com/docs/en/env-vars#variables); values above its default are ignored. For Codex, keep any override safely below the selected model's context window so compaction can run before context is exhausted. These overrides need no dedicated Patchbay setting.

Compaction trims a running conversation. Finished work is handled separately: see stage retirement and task completion in [Chat mode](chat-mode.md).

### Navigation presentation

The navigation rail defaults to compact (52px). Its bottom toggle saves optional labels
(168px) in `patchbay.railExpanded`; unavailable local storage falls back to in-memory state.
Windows narrower than 1100px temporarily render compact without overwriting that preference.
Expanded navigation separates Views, Mode and Tools. Expanding never changes view or Chat state.
Utility-panel width bounds account for the actual rail width, and pointer resizing measures
from the rail's rendered right edge. Rail tooltips wait 350ms on pointer entry and appear
immediately on keyboard focus; exit, blur, click, Escape and unmount cancel pending tooltips.

Navigation offers **Map**, **Stories** and **Agents**; the **All work** toggle is Chat's only, and Navigation's Map and
Review keep to the focused worktree. Agents uses the same canvas as Chat:
every running agent of the project and the lead's assignments, each card naming its worktree and branch.
The map stays mounted with its viewport and selection and is inert while Agents is open.
An agent card's Terminal button opens the exact recorded session in its role's view through
`revealTerminal`: builders in Build, reviewers and merges in Review, planners in Plan.

Navigation and Chat never show terminals. Starting one from there (Inspector Start, the map's
component menu, a stack or validation run, run & test or dependency detection, an extension
command) runs it in place: it tiles in Build and `lib/launchNotice.ts` `announceLaunch` posts a
toast with **View in Build** (or **View terminal** for an agent Chat owns). Show, View and
terminal-chip buttons are explicit and go to the owning view.

Review groups task/branch and comparison context with verdict and findings above its file list;
the full worktree path is disclosed on demand. Review and component Changes use `PanelStatus`
for loading and retryable failures, with technical details collapsed. Validation remains scoped
to each component rather than being implied by the review verdict.

### Blocked work controls

Auto's panel is shared by Chat and the regular views. A paused run gives **Resume** priority.
**Stop and configure new run** confirms the goal and worktree, checks the run and checkout again,
and waits for the run's owned agents and active work to settle. If stopping fails or remains in
progress, the panel shows the reason and a retry stays available. Until that stop succeeds, the
run keeps `stopPending`: the shared launch checks refuse other work in that worktree, and only the
user can resume it (a scheduled resume is dropped; its usage wait is kept). A plain **Stop**, from
the panel or Chat's **Stop work**, that cannot confirm its agents exited falls back to stopping
the run at once and warns that work may still be exiting. Stop waits briefly for an in-flight
Resume, Pause, or skip, but never blocks on one that hangs. A successful stop opens setup in
the same worktree with the previous goal, agent presets, and applicable run settings. The starting
stage returns to **Detected** and the replacement begins only with **Start**, with its fix-round
count at zero. The rail still infers a starting stage from work already underway.

The shared Build, Review, Fix, and Merge launch checks identify the Auto-owned worktree in their
feedback. **Open Auto** selects that exact worktree, including a merge destination discovered
during resolution. After a direct **Stop** from that recovery route, Patchbay returns to the
original worktree and stage controls for an explicit retry. Dialogs keep failed launches visible
after closing. Existing ownership and launch checks still apply.
