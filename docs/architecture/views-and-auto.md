### Views

In both modes, `Dialog` centers modals in the window with a scrollable body and a 24px margin (12px at widths up to 560px or heights up to 600px). Set the card width on `.dialog-shell` and keep the overlay full-window. The recent project and worktree switcher shares the same margins. New Stack and Add terminal supply an `anchor` to open beside their buttons, with room reserved at the window edges. Menus and notification toasts manage their own placement.

Auto mode (`lib/auto.ts`, `components/auto/`) is a per-worktree frontend controller: plan → implement → validate → review ⇄ fix → merge gate → merge (or Done, for a run in place). Light/Standard/Thorough presets set the fix budget, severity floor and validation; Advanced overrides and ask/automatic merge are chosen per run. Each agent stage launches its own preset (`AutoRun.agents`, else `device`, the only one older runs record; `agentFor`), seeded in the dialog from the global agent roles; the implement stage still hands off the plan stage's planner. With several reviewers (`AutoRun.reviewers`), the review stage launches them in one round (`startReviewAgents`), tracks the first and owns the rest (`laneSessions`, stopped when the stage ends, on Stop, Skip and settling); its completion waits while another reviewer still works, before judging the combined verdict. Every session a run tracks is an `AutoLaunch` (session id, start time, launch request, review lane, turn): the primary in the run's `session*` fields, reviewers beside it in `laneSessions`; `launches`/`track` convert between them, so a reviewer taking the lead just moves to the front. Auto owns a launch while its process generation is the one it launched: its start time, else its launch request is still its record's latest (`owns`), and `stopOwned` rechecks that as it stops each one. `startReviewAgents` always sends a round id (also for one reviewer) and returns each started reviewer's session id, request id and lane (`started`), adopting after its one reconciliation a start whose lost reply the backend couldn't recover yet; the run records them and `reviewRound`. `observe` judges every tracked session the same way for the drive and Resume (failed: forgotten, stopped, relaunched, or exited or idle before finishing its turn; asking for input counts as being in a turn, and only the reviewer an input wait opened counts as stopped while it waits), and `roundStatus` classifies Auto's round from those and the findings, matched by lane: `superseded` when the latest round isn't `reviewRound` (someone started a newer review), `broken` when a reviewer failed before writing or an untracked launch was never confirmed, `complete` once every reviewer finished its turn or failed after writing, else `running`. The drive pauses on a superseded or broken round with what to do, and stops tracking reviewers that failed after writing, also during an input wait (it follows a tracked agent while the run is running or waiting on you; Pause or Stop end that). Resume (refused while the session service is disconnected) keeps a running or complete round's reviewers that still work. It ends a broken round: it stops the round's reviewers it owns and infers the stage again, so it reviews anew, but asks the user to close any it can't prove it started instead. A superseded round stops only what Auto owns; the newer review's sessions stay and inference follows them. A review launch the service refuses with `session::TERMINAL_RUNNING` (↔ `types.ts` `TERMINAL_RUNNING`, matched by exact text) pauses rather than failing the run. It can infer the next stage from manual work, pauses for input or interruptions, and requires installed authoritative status hooks. `TaskWorkspace.auto` is UI state in the workspace layout, never `patchbay.json` or `dirty`; every unfinished restored run is Paused until Resume, its explicit scheduled trigger, or an eligible autonomous startup continuation (done, stopped and failed runs stay so) and keeps tracking, and owning, the agent it launched, which outlives the app in the service. A task's inferred goal comes from its own plan only. Every worktree, including the main checkout, owns its planner and plan. Only an explicit project-draft handoff transfers plans and history into a new worktree; ordinary creation, attachment and the Auto dialog's New worktree… button do not inherit project drafts. After that button, a goal typed in Auto moves to the worktree's Auto draft as edited in the New worktree dialog (`seedAutoTask`). If Auto's goal was only inferred, or the dialog's goal was cleared, couldn't be saved or gave way to a plan the worktree already had, the new worktree's Auto draft has no goal and Auto infers it from the saved plan. A draft the worktree already had stays. A start of a terminal a run still tracks sends the run's recorded brief (`AutoRun.sessionBrief`, and a planner's `plan` kickoff, whose resume command drops its prompt) to preserve the launch briefing. [Planner restarts](plan-handoff.md#restarting-a-planner) can resume even after the briefing changes. The plan stage finishes only once its worktree plan or proposal differs from when the planner launched (`planMark`). A new run on a branch whose earlier work is already merged plans its goal instead of ending as Done; the dialog previews with the same inference. Automatic merge needs a HEAD whose current findings leave nothing to fix at the run's severity floor (`mergeableHead`); otherwise the merge gate asks, and skipping a fix whose budget ran out goes there too. An agent whose stage didn't finish (an incomplete merge, an unreadable verdict) stays running and tracked for the user. Validation runs through `lib/actions.ts` `graphActionIn` and pauses when the backend refuses it, except while another action (in its worktree or another) or a stopping environment holds it, which it waits on for up to 10 minutes (`VALIDATION_WAIT_MS`) before pausing. A merge started from Review, Chat or the lead after its review check passed is pinned to the HEAD that check covered (`MergeRequest.expectedSourceHead`), as Auto's is. A run records its branch (`AutoRun.branch`) when it starts and judges only that branch: when its worktree has another one checked out, a running run pauses and the approval wait reports it. The approval wait shows merge-status errors in `AutoRun.gateError`, never in its reason, and keeps retrying. A merge agent that ends, is stopped or forgotten, while waiting or not, first checks Git, so a merge finished by hand ends the run Done; every path that finds the branch integrated (`settleIntegrated`) also stops an owned agent still running, since a finished run offers no Stop. Start is refused only while a launch may still attach its agent; a drive of a stopped run acts only on its own `runId`. Snapshots read `merge_outcome` only while merging or inferring the stage of a reviewed or merged branch (a fresh branch is trivially an ancestor). Auto reviews against the merge destination when it is a branch, resolves the project folder to the current worktree, and treats the planner as its own only while planning or tracking it. Validation without a validation terminal is skipped, not failed. Validation failures (`AutoRun.validationFindings`) keep a review from reaching the merge gate until a validation passes or the user skips validation; while they remain, finished work and resumed changed branches go to Validate whatever the effort's validation setting, and skipping or resuming an interrupted fix keeps them. A fix round counts once its launch returns a session, even if confirming it fails. The main window's `followAuto` watches raw agent reports and polls findings; updates are pinned through `patchTask`, and launches pause when the worktree is not driveable (see [Scheduler](scheduler.md)). Review completion requires a fresh structured verdict, and merge completion is checked in Git. `smoke:auto` uses a fake agent writing hook journals, findings, a fix commit and a real merge on scratch worktrees. Every stage Auto launches and still owns is recorded in its worktree's chat with `origin: 'auto'` and its run id (`recordStageLaunch`), so Chat and the Review view show it like any other launch. The Auto panel's strip is the shared Plan → Build → Review → Merge `StageStrip` (`autoStepper`); once work outside an ended run starts, it shows that work's stages instead, under a note. The Plan and Review views show no strip; they use the model only to pick their primary action. Review makes the next step's button primary (Fix, or Merge into… when the model offers a merge) and shows only the shown worktree's reviewers and merges. The Plan view's planner dropdown (`PlannerPicker`) defaults to the running planner and makes Implement primary once a plan is ready.

Auto launch controls in the regular views and Chat expose two independent, default-off toggles:
**Autonomous execution** (`AutoRun.autonomous`, also saved in dialog drafts and the backend
`AutoBrief`) and **Merge automatically after review** (`merge.mode`). Autonomous runs can launch
while another worktree is selected as long as their project remains open. Their briefing tells
agents to make reasonable decisions, resolve routine problems and save required artifacts while
preserving command permissions. Without app-wide settings, regular views start at Standard and Chat starts at Light.
Workspace `autoDefaults` can set effort, fix budget, severity floor and validation in both modes.
Explicit choices for this run take precedence. The Chat lead layers current app defaults over
eligible inherited worktree settings, then applies the request's overrides. Runs record the keys
copied from app defaults in `defaultOverrides`. Restore preserves those keys so replacement drafts
and later lead runs can discard the old defaults before applying the current ones. Clearing a
default therefore affects future runs without changing a running agent's budget.
Both modes can select either merge setting. Clearing Fix rounds disables Start until it has a value.
After merge is a remembered ask/keep/delete choice;
with **Automatically clean up worktrees after Auto and Chat lead merges** on, it defaults to deciding (no `cleanup`)
and Keep or Delete override one run (see [Worktrees](worktrees.md)). A lead's replacement run
carries over a Keep picked while the setting was on (`merge.keepChosen`), as does Replace in the
dialog; an older run's default Keep goes back to deciding. Its `overrides` (`maxRounds`, `severityFloor`,
`validate`, checked by `leadAuto.ts` `parseOverrides`) apply in full, like the regular views'
Advanced settings, over the previous run's inherited fix budget; its `merge` layers named
`destinationBranch` and `cleanup` fields over the previous run (when not creating a worktree),
rejects unknown keys or missing branches before worktree
creation, and refuses explicit `merge` settings for in-place project-folder runs
(`validateLeadMerge`). `AutoPanel` shows the effective fix limit, severity floor and validation
setting in Activity and details in both modes, and `AutoDialog` reveals Advanced in Chat when
replacing a stopped run that had `severityFloor` or `validate` overrides.

The local workspace setting `chatAutoMerge` enables automatic merge after review for new
lead-started branch runs across projects. Only literal true enables it. Auto settings saves it
separately from portable `autoDefaults`. When it is enabled, importing portable `autoDefaults`
keeps a stricter local severity floor or validation default (across both Chat and Full view
baselines) and reports what stayed local. Each run snapshots the user’s severity floor (or the
default effort’s floor) and can tighten it, and keeps validation on when enabled by the user’s
defaults (explicitly or through the default effort). High lets medium and low findings through.
Manual Auto runs still choose their own merge mode, except runs with an imported tracker source (on the story or any descendant), which never merge automatically.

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
fingerprint (`validationHead`/`validationMark`). Auto retries the same extension checks recorded
at run start. Failures go to review and fix first. If checks did not run and nothing failed,
automatic merge runs pause at Validate, including autonomous runs. Retry validation reruns the
checks. Light retries retain same-revision project results and rerun failed actions even after
waiting for another action or redirecting the run. On resume, discarded changes and current
blocking review findings take precedence over retrying incomplete checks. Recorded failures block acceptance and automatic merge even if the
findings text is missing. Continue without these checks verifies the displayed pause and reads
the current HEAD and fingerprint again before accepting the gap.
Resuming review keeps that acceptance until the revision changes. An interrupted retry
does not offer acceptance of the previous attempt. The panel distinguishes checks without a
recorded result from checks that explicitly did not run.
Ask-to-merge and in-place runs report incomplete validation and continue to review.
Merge approval prompts name any outstanding checks.
Changes after review return autonomous execution to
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

Each workspace window switches between Navigation (the canvas, with no component list since unified search finds components (Enter runs a component named exactly what was typed first, else the first result of the priority group, never another group's, so late file results can't change it, `lib/search.ts`; `focusComponent` in `lib/navigation.ts` centers one, after a view switch too, dropping React Flow's pending initial fit, and `withoutHierarchy` gives an old layout's list width to the canvas); nodes show changes, map issues, a dashed outline when they depend on a changed component (`lib/plan.ts` `affectedIds`), and a chip per role agent (Plan/Build/Fix/Review/Merge) whose hook activity wrote their files (`activity.ts` `writeActivity`; reads don't count), pulsing for ten seconds (`lib/activity.ts` `componentActivity`, published by `lib/mapActivity.ts` while Navigation or Chat's map is mounted, re-run on session changes and by a timer only while a pulse is live; a chip reveals that session); the Inspector's Files tab marks changed and agent-written files (root-relative, `../` for external components, as `activityFile` names them) and opens a changed file's diff below the tree; the inspector while `showsInspector` — the per-project `inspector` (opened or closed by the user) or else an existing selected component or link — and `ExtensionDock` while an extension contributes a `dock` view (Navigation and Chat show no terminals: every terminal opens in Build, Plan or Review, and Chat's drawer holds its agents); hidden panels collapse rather than unmount, so their tabs keep their state, since react-resizable-panels can't add a panel to a mounted group and the canvas must not remount, and reopen at the size remembered under `panels['App-open']`), Plan (highlighted canvas beside a side panel at least 280px wide, split under `panels['PlanView-2']`, with the inspector, including New worktree in Planner scope, above the project-level planner terminal; the terminal panel stays mounted and collapses while no planner exists, for the same react-resizable-panels reason, and restoring a layout drops the retired `PlanView-1` split), Implementation (labelled **Build** in the UI; ids, types and storage keep `implementation`; a controls row with Add terminal (`AddTaskTerminal`, a dialog anchored below its button whose Where and Terminal fields are dropdown menus; `lib/implement.ts` `addTaskTerminal`: a preset added to a component is saved once and reused, while an agent starts another numbered copy — "Claude 2" — at the root (task-scoped) or in a component, where it first reuses a saved copy this task isn't showing and that isn't running, so copies don't pile up on the map) and New worktree, and an ordered component list with a visibility flag per entry, reached with Plan's "Implement →"; click a pill to toggle its visibility, × to remove it from Implementation, and "Add component…" to append one; Plan highlights update the same list and unhighlighting retains a hidden pill; each component's tiled terminals — `lib/taskTerminals.ts` also tiles every other session running in the worktree (stacks, validation, extension terminals), run & test and dependency detection agents (`MAP_SCOPE`) in every worktree, and exited or interrupted sessions in `keptTerminals` (kept on exit unless their tile was closed, and folded into Finished until expanded; see [Finished terminals in Build](frontend-terminals.md#finished-terminals-in-build); × collapses a finished tile while preserving its record, and on a running detection tile only stops the project's detection and keeps its record; `closeTerminalTile` drops it as kept, revealed, maximized and active, so a closed run's exit doesn't keep it again) — with an "+ Add terminal…" select that saves to the map, a per-tile maximize and × that asks for confirmation, waits for pending launches/restarts and stops every worktree copy before removing the saved terminal, and a pop-out button on each component's header; `revealTerminal` sets the UI-only `revealed`, which shows its component after the highlighted ones without joining them and un-maximizes other tiles), and Review (every changed component's files and diffs, plus project files, filterable by component chips and following the rail's Worktree panel; the components that may be affected, and whether each one's task terminals ran since the change: `ReviewView.tsx`, `lib/review.ts`). Review offers “Review branch…” then “Merge into…”, with both sessions in `ReviewAgentPanel` (`lib/reviewAgents.ts`, reserved `@review`/`@merge` scopes). Findings render as cards, never raw text (`components/findings/FindingsPanel.tsx`: verdict, severity filters, per-reviewer sections; `lib/findings.ts` splits the text into `[severity]`-tagged findings and `path:line` refs leniently, for display only, since counts come from the backend verdict; `lib/markdown.ts` renders their Markdown as elements, never HTML). Review's Findings button shows the source branch's findings in place of the diff, where a ref to a changed file opens its diff with a way back; Auto's utility panel shows the verdict and opens it there (`reviewFindingsFocus`, UI only). Review sessions also have a read-only Findings toggle, which keeps the terminal mounted underneath; the title reports whether findings cover HEAD and every uncommitted change in the reviewed worktree made before the review started (`Findings.edited_since_start`, computed in core, so the status never depends on Review's change list). Review bases include local branches (`git_branches` ↔ `gitBranches`). Findings refresh on focus and review exit, and every 5s while shown (Review's source branch, or while a review of the panel's worktree is busy or its Findings toggle is open); every merge path checks one review gate (`lib/reviewGate.ts` `mergeReadiness`: a reviewer still writing, an unreviewed or changed branch, findings against another base than the destination, no or uncounted verdict, findings, uncovered or truncated findings): the merge dialog asks to Merge anyway, `launchMerge` refuses without `force`, the lead's `startMerge` refuses unless `mergeAnyway`, and Auto pauses. Every route reviews against `reviewBase` (the chosen destination, the saved findings' base, the default merge destination, then the task base) and fixes `reviewRecordForFix` (the newest review of the branch in that worktree). Hide/Show agents, Sessions and Attention recover either scope without moving the active task or adding a Build tile. Panel layout ids remain `ReviewView-merge` and `ReviewView-merge-terminal`. Fixes stay in Implementation: a finished review with findings left to fix (`fixableFindings`: not a clean verdict; core `fix_task` refuses a clean review unless Auto's `cleanOk`) offers "Fix in Build →" (`lib/reviewHandoff.ts`), which asks the backend for the review's task (`review_fix_task`, `null` for the project folder, selected exactly; refreshing the task list first if it lacks that task or lists it as missing), activates it, and starts a fresh root agent with a preset of the reviewer's provider (session records keep no preset id), else `agentDevices`' first. The button waits while any review of that worktree may still be writing (`reviewWorktreeBusy`: running unless it reported the end of its turn, `review` (a self-reported one only until output resumes more than 2s later, since a follow-up turn doesn't change it), or its provider hooks confirmed it `idle`/`ended`; a permission prompt, a stale or unconfirmed `idle`, or no report at all keep it busy until exit), since interactive reviewers keep running at their prompt. A launch that fails removes the fix tile and switches back to the previous worktree, unless the user moved on. Only that agent receives the findings of the reviewed branch and the fix prompt; the view switches after launch succeeds if the user is still in that worktree, and unknown worktrees must first be added as tasks. `lib/diff.ts` parses a patch into hunks with old/new line numbers for `DiffView`. The shared pieces live in `components/changes/`; Review, the pop-out's Changes tab and Chat's diff step through changed files with ↑/↓ (and ←/→) in a change list, ←/→ in a focused diff once it can't scroll further that way, and the diff header's ‹ › buttons (`lib/changeNav.ts`; Review skips collapsed groups); with focus on body, `useStepKeys` steps only while the last click landed in the list or a diff (or before any click), so arrows still scroll the chat thread or findings; `ChangesPanel` also backs the pop-out's Changes tab. Change lists and diffs reload whenever the store's `gitChanges` object is replaced, which happens on every Git refresh. `view`, `highlighted`, `implementationComponents` (ordered ids and visibility), and `planStartedWith` are persisted in the per-user workspace layout; they never change `dirty` or `patchbay.json`. Plan terminals come from agent devices and use the reserved `@plan/<terminalId>` session scope. `plan_start` / `plan_context` in the Tauri adapter ↔ `planStart` / `planContext` in `lib/ipc.ts`; `context::scoped_plan_session_spec` launches in the selected checkout with the scoped briefing (Claude and Codex also get `--add-dir` for in-scope or nearby components outside the root), while `policy::Scope` supplies either a component or the planner's real component set to policy checks. `TerminalGrid` is shared by Implementation and component pop-outs. Navigation, Plan, Implementation (Build) and Review use ⌘1–4, and ⌘5 toggles Chat mode; open projects are listed in the rail's Project panel (`ProjectSwitcher`: switch, close, Open folder…; closing asks first while a project has running terminals); a saved `tasks` view falls back to Navigation. All views use the same session and xterm registries, preserving scrollback and window ownership.

Plan's scope panel names each planner running elsewhere in the project, such as one Chat's lead started in the project folder or a story's worktree, with a **Show** button that moves the focus there (`lib/plan.ts` `plannersElsewhere`); the planner terminal itself shows only the planning scope's planner.

Agent roles (Settings → Agent roles…, `lib/agentRoles.ts`) set global defaults for Scan, Plan, Builder, Sub-builders, Review, Fix and Merge: `agentRoles` lives in workspace settings, never `patchbay.json` or `dirty`. Legacy project assignments migrate once, preferring the active project and filling unassigned roles from the remaining projects; saved global settings, including cleared assignments, take precedence. `roleDevice` falls back to the caller's default (the planner's agent for Builder, the reviewer's provider for Fix), else the first preset. Review and Merge dialogs preselect the role, Plan shows its planner in the dropdown until one is picked, and both `AutoDialog` and the Chat lead's `startAuto` resolve omitted presets through `autoRoleAgents` so explicit picks win over the role without inheriting an earlier run's presets (falling back to the lead's own preset for unassigned required roles, while uninstalled scanner/sub-builder picks stay off rather than turning on unchosen global presets). The lead's `startAuto` rejects malformed or unavailable preset fields rather than silently falling back, and an explicit `device` fills unnamed single-agent stages (`plan`, `implement`, `fix`, `merge`, plus `review` only when no review role is configured) without overriding configured `reviewers`, `scanners` or `workers`.

Settings → Agent roles → **Dangerously auto-approve permissions** defaults to on for Windows and off for macOS and Linux. Saved choices override the default. Unreadable files and invalid settings disable automatic approval. Project draft compatibility does not affect the launch permission check. The switch displays off during workspace recovery. Claude may wait for a one-time bypass decision. Patchbay omits its Claude bypass flag with `--restricted` or as root on Unix. The machine-local workspace key `dangerouslyApprovePermissions` applies to all agent roles in Chat and regular views, including scheduled work, scans and review councils. Changes apply on the next process launch, including Resume and Restart. A running agent keeps its original permissions. Turning the switch off restores the preset's behavior. Patchbay still asks workflow questions and enforces its own merge gates.

#### Models per role

`workspaceSettings.agentModels` (`lib/agentModels.ts`) holds `{ [role | 'chat']: { [presetId]: modelId } }`, set by the `ModelPicker` rows in Settings → Agent roles. A missing entry is Default: the preset's command runs unchanged. An unassigned Builder or Fix role has a row for each preset it can fall back to (any planner's; the first preset of each provider). Keying by preset keeps a role's choice while it uses another provider. A single assigned preset’s model picker sits beside the agent assignment; fallback and multiple presets stack below it. Each role’s Other presets disclosure allows preconfiguration without assignment and opens for invalid draft IDs. Council-only members have their Review model picker in Review council and are omitted from Review’s disclosure. Model lists come from `agent_models` and stay cached until restart or **Refresh model lists**. **Other…** accepts a valid custom ID. Local models and unknown programs have no choice. A preset whose command starts a wrapper (`caffeinate`, `npx`) takes only Default: `with_model` requires the provider's CLI or a script named after it, and `modelProvider` offers models on the same terms. `-m` names a model only for Codex and Muse. Restarting an agent after only its model changed still resumes its conversation (`only_model_changed`), except a native Codex review, which runs afresh. Council members use the Review choices.

Backups need no choice per role: [Backup agents](scheduler.md#backup-agents) match models by strength.

Each launch site applies its own role with `withModel(preset, role)`, so stage buttons, Chat and Auto agree; Auto reads the setting as each stage starts. A Builder or Fix tile keeps its role (`TerminalSpec.role`, frontend only) rather than a model, so starting it again takes the current choice. Detection agents use Plan's. Agents added by hand have no role and keep their preset's command. The choice travels as `TerminalSpec.model`, never on map components, and core's `config::resolve_terminal` writes the provider's flag with `adapters::with_model` after resolving profiles. `Metadata.model` records what a session launched with, and `presetLabel` and `chatIdentity` show it.

A provider that refuses the model sets `SessionStatus.modelRejected` (from a `StopFailure` hook, Codex's `task_complete` error, or the output of a run that exits at startup); the next prompt clears it. `rejectionText` words it as "Builder can't use model ‘x’ (Codex): … Choose another in Settings → Agent roles." For a lead it adds picking the agent again, and for a hand-added agent it points to its command or profile. `sessions.ts` shows it once per run, Auto pauses with it before any recovery and stops the refused session, a provider job's included, so Resume can start another (it also retries a job whose saved error names the refusal, after the session's status has cleared), lead stages and council members fail with it, and core fails a provider job with the same text (`adapters::rejection_message`). Patchbay never retries on Default. Resuming Auto launches with the current choice.

#### Agent preset compaction

Set compaction overrides in the agent preset's command; role assignments and `AutoRun.agents` let plan, implement, review, fix and merge use different presets. `context::decorate_agent` preserves Claude's `--settings` and Codex `-c` overrides when adding the briefing; `context::codex_review_command` also keeps the compaction override in native reviews. Claude's `-c` means `--continue`, not a configuration override.

- Claude (POSIX shell): `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE=60 claude`. Patchbay recognises the leading variable assignment. If a Claude settings file sets the same variable under `env`, it can replace the inherited value; use `claude --settings '{"env":{"CLAUDE_AUTOCOMPACT_PCT_OVERRIDE":"60"}}'` for a session override of user/project settings. See [Claude environment precedence](https://code.claude.com/docs/en/env-vars#precedence) and [settings precedence](https://code.claude.com/docs/en/settings#settings-precedence); managed settings still take priority.
- Claude (Windows): Patchbay runs preset commands through `cmd.exe`, so the POSIX assignment and single-quoted JSON above do not work. Save `{"env":{"CLAUDE_AUTOCOMPACT_PCT_OVERRIDE":"60"}}` in a JSON file, then use `claude --settings "C:\agent-presets\compact-60.json"`, replacing the example with the file's absolute path so it works in every worktree.
- Codex (POSIX and Windows): `codex -c model_auto_compact_token_limit=120000` is an example for a model with a 200000-token context window. Choose a token count for the selected model, leaving headroom below its context limit for tool results and output; this number is not a percentage or a universal recommendation. See the [Codex configuration reference](https://learn.chatgpt.com/docs/config-file/config-reference).

For long-lived, resumed plan and implementation sessions, consider an earlier threshold, such as 50–60% of the context window, to reduce input tokens per subsequent turn. Compaction summarizes the transcript and can lose file details; it also rebuilds the cached conversation prefix, so compacting more often is not a cache-retention strategy or a guarantee of lower total cost. See [Claude's prompt cache statistics](https://code.claude.com/docs/en/costs#prompt-cache-statistics).

Leave provider defaults for review, fix and merge unless there is a measured reason to tune them. [Claude's override can only lower the threshold](https://code.claude.com/docs/en/env-vars#variables); values above its default are ignored. For Codex, keep any override safely below the selected model's context window so compaction can run before context is exhausted. These overrides need no dedicated Patchbay setting.

Compaction trims a running conversation. Finished work is handled separately: see stage retirement and task completion in [Chat mode](chat-mode.md).

### Onboarding: shortcuts, tutorial, and hints

`lib/shortcuts.ts` `SHORTCUTS` holds the display copy for every main-window shortcut (scope `global`, `chat` or `rail`), keyed by typed `SHORTCUT_IDS` / `VIEW_SHORTCUT_IDS`. The handlers (`Toolbar`, `UnifiedSearch`, `PlaceSwitcher`, `ChatMode`, `WorkspaceRail`, `TutorialDialog`, `nativeMenus`) own the keys; rail tooltips, Welcome, UnifiedSearch, the tutorial and hints read `shortcutKeys(id)`, so a new or changed shortcut is updated here too. The test refuses duplicate combinations within a scope and checks every named id is covered.

`TutorialDialog` never opens on its own. It opens through the Settings menu / command search (**Tutorial and shortcuts…**, workspace action `tutorial`), Cmd/Ctrl+/ (Shortcuts tab; `isTutorialShortcut` also allows Shift when the layout needs it for `/`, skips when another dialog is open, switches from Flow to Shortcuts, and closes via `Dialog`'s fade-out when Shortcuts is already shown), Welcome's tour link, and a hint's **Learn more**: all dispatch `TUTORIAL_EVENT` with the tab. Its Flow tab presents the Full views and Chat mode as two routes through the same stages, with **Show me** buttons through `rail.ts` (disabled for the active route).

`HintBubble` shows at most one first-use hint (`lib/onboarding.ts` `HINTS`: `rail` in the Full views, `chat` in Chat mode, `places` once `hasOtherPlace` sees another loaded project or non-main, existing worktree), clamped inside the viewport beside its anchor element, layered just below `--z-popover`, and paused while dialogs, menus, search results, footer popovers (or a utility panel for `rail`) are open. Polling stops once no hint can apply. Seen ids and the on/off choice persist in localStorage `patchbay.hints` (defaulting off during `__patchbaySmokeRun` so smoke runs and README captures stay clean); the tutorial's footer toggles tips and shows them again. Keep the Full-view and Chat hints matched when either flow changes.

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
every running agent of the project and the lead's assignments, each worktree's agents in a lane
labelled with its worktree and branch.
The map stays mounted with its viewport and selection and is inert while Agents is open.
An agent card's Terminal button opens the exact recorded session in its role's view through
`revealTerminal`: builders in Build, reviewers and merges in Review, planners in Plan.

Build's top row (`components/BuildTabs.tsx`) holds the terminal tabs, + (Add terminal) and the open
tab's actions: Start and Stop on Stack, Validate and Set up validation on Tests. Chat's drawer and
component pop-outs have no tabs. See [frontend terminals](frontend-terminals.md).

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

An agent whose turn left background work running isn't finished or failed: Auto waits, without prompting or relaunching it, until its verdict, new plan or merge exists or it wakes ([core modules](core-modules.md)).


### Settings drafts and model discovery

`SettingsDialog` owns Save, Cancel, failure feedback, and the discard prompt on implicit dismissal. Each panel owns its draft. `RoleDraft` shares staged settings across role assignments, model pickers, Chat defaults, sub-builders and council controls. The project team's concurrency is saved through the team command. Workspace edits use `saveWorkspaceSettings` to flush a strict save and restore unchanged references on failure. Multi-store saves can succeed in part. Retrying retains edits and applies the remaining changes. Sign-in, hook installation, test notifications and extension approval run immediately.

Provider auth checks precede catalog reads. A failed refresh keeps the last catalog and saved choices. Discovery never sends an inference prompt. The provider handles CLI authentication.

- **Codex** uses `codex debug models` with the CLI's ChatGPT or API-key configuration. Keep visible rows, descriptions, context windows and reported reasoning levels.
- **Antigravity** uses [agy models](https://antigravity.google/docs/cli/reference/) with the signed-in account. Keep each tab-separated ID and name intact, including effort suffixes.
- **Claude** retains named aliases. With an explicit `ANTHROPIC_API_KEY` and no custom base URL, core also pages through the [Models API](https://platform.claude.com/docs/en/api/models/list) for IDs, names, input limits and effort capabilities. It never extracts subscription tokens.
- **Muse** uses [model/list](https://meta-models.github.io/muse-code-sdk/1.4/generated/msp/methods/model-list/) on `muse serve` after the MSP handshake, without starting a session. The CLI uses its configured key or browser login. Rows supply IDs, labels and optional descriptions, context limits and effort variants. Unsupported versions retain manual entry.

Settings → Auto controls usage scheduling and idle sleep prevention for both views.
The shared Auto panel offers a one-time wake and resume choice by default. Its
per-pause decisions take precedence over automatic scheduling.
See [Scheduler](scheduler.md#waking-for-a-usage-reset).

### Changing a running stage

**Change stage** in the shared Auto panel and the lead's `setAutoStage` use `redirectAuto`. Selecting the current stage restarts it. The picker offers Scan, Plan, Build, Validate, Review, Fix and, for branch runs, Merge approval. A direct merge or completion is never a redirect destination. The panel confirms the worktree and interruption. Resume still infers the stage from existing work.

Preflight checks the checkout, running agents, provider integration, goal, plan, findings, and remaining fix budget as applicable. A redirect refuses an executing merge, unanswered agent question, pending stop or overlapping launch. The confirmed stop path parks the run under a new execution ID, moves its linked stories, cancels a scheduled resume and waits for owned work to exit. It keeps the worktree lease and checks the checkout and destination again. If interruption fails the run stays paused with the reason. The successful transition clears obsolete session and approval state while retaining the log, settings, fix count and outstanding validation failures. A redirect to Merge approval waits for the user even on an automatic run. Resume at that gate preserves the approval requirement even when the current review is clean. A pause or schedule change during preflight cancels the redirect before it can interrupt work. For lead-initiated `setAutoStage` and `skipAutoStage`, the lead cites a user message from the current conversation (`leadConsent.ts`, not only the latest turn), shown beside the action in both Auto's log and Chat. Paused and `waitingOnYou` Auto runs (outside the merge approval gate) settle lead `startAuto` requests as `WorkflowState::NeedsUser` (`'needsUser'`, `"needs user"`), not `failed`, keeping their `follow` record so subsequent outcomes reach the lead.

### Plan to Build

Auto also captures the Fix conversation choice on start; older runs default to Continue reviewer. Each review round is a new conversation, whose reviewer may own the next fix (see [Plan handoff](plan-handoff.md#continuing-a-reviewer-into-fix)).

On the transition to implementation, `handoffPlanner` retains the source generation and ownership for Stop while the shared [handoff](plan-handoff.md) prepares Build. A controller resume retains the direct Build request. Stop, Skip and a deliberate stage redirect cancel an unclaimed direct Build by request ID (stopping an owned `handoffPlanner` too), and all but the immediate Stop wait for a cancelled running Builder to exit. A redirect issues a new request only after this check. Unknown delivery pauses the change for inspection. Background runs use their own project and task. Provider-run IDs continue to identify coordinated work. An unresolved dispatch or planner interaction pauses Auto for inspection.

### Interface errors

Keep main-window drivers in `AppDrivers`, a sibling of the visual root boundary. Auto, provider runs and queued prompts must stay mounted across view failures and retries. A failure during driver startup keeps Reload visible because a partially started effect may lack cleanup.

Place view boundaries inside `FileEditor` to preserve unsaved tabs and inside resizable panels to preserve layout. Reset failed views on project or worktree changes. Dialog bodies have their own boundary so the shell stays usable. Prompt hosts also catch failures in the dialog itself and close the failed prompt. An in-flight extension review or credential save still reports its write result, and the failed form cannot retry the write. When a prompt closes or is replaced before a write fails, the main window reports the failure without including credential values.

A dialog failure removes the footer actions with the body. Sessions failures appear inside the open Sessions panel. Floating errors share a scrollable stack. Close clears the associated dialog state, while Dismiss leaves a failed feature unmounted until its scope changes or the window reloads.

Crash recovery waits for the window's editor guard. After approval the main window gives map saves and then the workspace snapshot a shared three seconds, so the snapshot sees updated map fingerprints. If either save fails or the deadline expires, the user must confirm before reloading. Long recovery details scroll independently of the title bar.

Disabling a popover trigger also closes its menu, including Change stage during a pending stop or advance.

### Moving running work

A one-use live mark lets `restoredAuto` preserve status, waits, pause timestamp and pending control flags during a project transfer. Ordinary restart or crash reload still applies the recovery pause. Each workspace window schedules only the projects it holds. See [project windows](component-windows.md#project-windows).

A visible run returning to a background tab may keep driving until the user selects that tab. This exception is scoped to the same run ID and never changes its saved background preference.


### Linked Auto starts

A board or Chat selection shares a worktree, goal and preallocated run ID. The dialog offers New worktree from the project folder. Before publishing the run, Auto checks the saved board for changed content and competing work, then claims the whole selection. The first linked item represents the run in the singular extension event. Resume and stage changes relink all matching stories together. See [Story board](story-board.md).
