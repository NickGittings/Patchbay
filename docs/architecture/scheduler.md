### Scheduler

The scheduler supports **Keep going in background**, opt-in **Resume when usage resets**,
one-time **Resume at** schedules for paused Auto runs, and restart continuation for active
**Autonomous execution** runs. Recurring schedules, delayed initial starts,
standalone agent scheduling and queueing are not implemented. The Chat lead's backlog runs (`startAuto` with `newWorktree`, see [Chat mode](chat-mode.md)) are the only way stories follow one another, and they need the lead's team running: a restart that interrupted the team's work pauses the team until `teamAutoResume` (or the user, if blocked) continues it, while the runs already started keep their own restart continuation.
`AutoRun.background` is per-run workspace UI state, restored by `restoredAuto`, never map data or
`dirty`. `driveable` allows an active worktree, or a background or autonomous run whose project remains open in
`projectOrder`. The main window's existing `followAuto` drives every open project. It still needs
the app running. A native wake registration never runs Auto itself.

Auto passes project/worktree targets to planner and review handoffs. Background and autonomous runs and Simple
mode use `presentation: 'stay'`; foreground Full mode follows the new agent into Build.
`addRootTerminal(device, target)` adds a terminal to that workspace without selecting it. Auto's
project-wide planner uses the requested worktree's highlights. A project has one Auto planner turn,
acquired immediately before launching or adopting a planner and held until implementation has
accepted the shared plan. `AutoRun.plannerTurn` persists ownership across Resume and restart;
snapshot reads never reserve a turn. Other runs stay Running with "Waiting for the planner",
including while the owner is paused, and continue when it releases the turn. A run that never
acquired a planner holds no turn.

`AutoRun.pauseKind` distinguishes `user`, `restored`, `inactive`, `interrupted` and `needsUser`;
`pausedMs` records when the pause began. Pause defaults to `user`; transient validation and Git
failures use `interrupted`. Launch errors become `failed`, including an unconfirmed launch during
a disconnect, so reconnect never retries a possibly running agent. Invalid configuration, branch
changes and competing agents pause as `needsUser`. Default execution also pauses on
broken/superseded review rounds and unreadable artifacts; autonomous execution uses bounded
recovery for owned interruptions and missing artifacts (see [Auto](views-and-auto.md)). Attention includes `needsUser` pauses and unanswered usage wake offers. Service
disconnection defers new launches until reconciliation reconnects. Completed stage transitions and
validation results still save during a disconnect, so driving continues from the completed work. Resume clears pause metadata; restore preserves an existing
pause timestamp.
Restore preserves `user`/`needsUser` pauses (legacy unclassified pauses count as user), turns active
runs and resumable pauses into `restored`, and keeps input/approval waits as `needsUser`. The scheduler resumes only explicit `usage` and `scheduled` pauses with a persisted trigger;
ordinary restored, inactive and interrupted runs still require manual Resume unless an active
autonomous run requested startup continuation. `restoredAuto` records `restartPending` only for
previously Running autonomous runs (or their unconsumed restoration request). The same controller
reconciles session ownership, branch, authentication and hooks before Resume; a replacement session
blocks instead of being adopted. Future time schedules take precedence; overdue triggers execute
once through the scheduled path. Explicit pauses, blocked pauses, failed runs and manual merge
waits never acquire startup continuation. Cancelling a schedule leaves its autonomous run paused.

The Git watcher remains attached to each project's selected worktree (`task_activate` →
`ProjectAccess.task_root`). Auto reads worktrees, branch status and findings directly every five
seconds, independent of the UI's Git badges. `background`, `autonomous`, recovery bookkeeping, `pauseKind` and `pausedMs` are frontend workspace
fields; the optional autonomous flag also travels in the Rust↔TS Auto briefing. `smoke:auto` exercises the
full background plan/build/validate/review/merge path while another worktree remains selected.

### Scheduled resume

`AutoRun.resumeOnUsageReset` defaults to false. The existing launch usage gate records a `usage`
pause and structured `usageWait` (required providers and latest blocking reset). Opted-in runs
also record `resumeTrigger: { kind: 'usage', atMs }`. Before resuming, usage is refreshed; all
blocking provider windows must clear. Extended reset deadlines update both the pending trigger and saved usage wait. A limit reset can lower usage without moving the window's reset time, so the trigger also fires early once `usageClearedSince` (`lib/usage.ts`) sees each window that caused the wait (`usageWait.windows`, recorded at the pause) present and unexpired in a reading observed after `pausedMs`, with its provider under the limit (and under the pause threshold while Auto is gated). A missing reading or window, one from before the pause, or a wait saved without its windows waits for `atMs`.
Missing or expired windows retain the existing allow-through behavior. The launch gate does not
cover scan/worker launches.

A limit reached mid-turn (`AgentReport.limitStoppedMs`, or a provider job that failed on one) also
records a `usage` pause with `limitedProviders`, unless the merge or the reviewer's findings already
finished. Auto stops its limited sessions so Resume relaunches the stage, and fills `usageWait` when
the reset is known. **Continue with another agent** (`resumeAutoWithAgent`) checks the chosen preset's
sign-in and status hooks, moves every stage, reviewer, scanner and worker on the limited providers to
it, and resumes. If that resume fails, the original agents and reset trigger return. Resume retries
limited provider jobs.

Resume after a mid-turn limit returns to the interrupted Build, Fix or approved Merge (`interruptedStage`): partial changes would otherwise read as finished work and go to review. The fix takes its round again.

### Backup agents

`workspaceSettings.agentBackups` (`lib/backupSettings.ts`, edited in Settings → Agent roles → Backups) is one policy for every role: `mode` (`ask` by default, `auto`, `off`), an optional preset `order`, `waitMinutes`, and per-provider `models` by strength. `lib/agentBackups.ts` decides. Without an order it offers presets on other subscriptions in preset order; local models and pay-per-use profiles need a custom order. A backup must be under **Switch or pause at** (`pausePercent`, while `gateAuto` is on) and have no spent window.

The backup's model is the one chosen for its role, else the provider's model of the same strength as the stopped one (`matchedModel`), else its preset's default. Strength comes from the user's correction, or a model name that states it; list order never decides. The match travels as `TerminalSpec.backupModel`, so a later role choice still wins.

In `auto` mode, `applyBackups` handles a mid-turn limit before Auto pauses. It relaunches the same stage on the backup, retries limited provider jobs, or replaces only the unfinished reviewers in their lanes of the same round. `AutoRun.backup` maps this stage's presets to their stand-ins and lists those already tried; it clears when the stage changes, so the next stage uses the run's own agents. `backupBeforeLaunch` makes the same decision at the launch gate. A reset within `waitMinutes` pauses with `usageWait.keep`: the agent stays open and is prompted on after the reset. When several agents stop together, those without a near reset move first and only the rest are waited for; reviewers get different backups, while provider jobs can share one. A planner that already saved a new plan is not replaced: the run goes on to Build. With no usable backup the run pauses as in the other modes. `backup` and `keep` are not restored after an app restart; the user then chooses. If one replacement reviewer fails to start, those already started are stopped before the run pauses. A switch goes ahead while the run waits for your input: another reviewer's question stays open, and a replaced agent's own wait ends. A backup that can't start leaves the usual usage pause, with the reason, so its reset and the choice of another agent remain.

`stoppedPreset` finds which preset ran out, resolving stand-ins through `AutoRun.backup`. The Auto panel's backup button and `resumeAutoWithAgent` share it: the offer excludes the round's other reviewers, and their stand-ins survive the change. When a stand-in is what ran out, the chosen agent replaces it for this stage only, and takes over a `continuation` whose launch was still held; the run's own agents change only when they ran out themselves. Resume goes back to the interrupted stage; a review interrupted after validation isn't validated again unless the work changed. Resuming on the same preset, or retrying its limited provider jobs, also carries a `Continuation`, so the new session knows whose partial changes it finds.

Agents outside Auto are handled by `lib/limitSwitch.ts` (see [Chat mode](chat-mode.md#usage-limits)).

Paused runs without a needs-user issue can choose a future local date/time. This records a
`scheduled` pause and a `time` trigger, replacing a pending usage trigger. Only one trigger exists
per run. At the chosen time the normal launch gate still applies; if usage blocks again, the
usage preferences below determine whether another automatic wait is created.

Triggers are workspace UI state, restored only alongside compatible pause metadata. Legacy runs
receive no schedules. Due triggers execute once on reopening or waking when the project remains
open, the service has reconciled, and foreground/background permission allows work. The main
window controller serializes scheduled resume with normal driving, checks every five seconds and
on focus/reconnect, and reuses Resume's ownership, branch, hook and session checks. Native wake uses the same usage trigger.

Manual Resume, Pause, Stop and Skip cancel the pending trigger. Cancelling a schedule leaves the
run paused. Async checks verify the run still matches before acting. Authentication failures
require manual attention without opening a setup dialog; other resume failures also cancel the
trigger and explain the issue. Scheduling does not grant merge approval or answer input prompts.
The Auto panel (in Chat too) displays the date/time/timezone, edit/cancel controls and
app/background requirements; the run activity log records scheduling and resume actions.

### Waking for a usage reset

Settings → Auto stores `autoWake` alongside `autoKeepAwake` in workspace settings.
The wake preference stays local and is excluded from settings backups. Saving publishes
the preference to the scheduler only after the workspace write succeeds.

- **Ask every time** (`ask`, also the fallback for missing or invalid values) offers a
  choice while honoring the run's recurring reset preference.
- **Always wake and resume** (`always`) explicitly authorizes usage-based automatic
  resume even for runs with the recurring option off. Once all required reset times
  are known, `followAuto` gives each unanswered future wait its own wake ID and usage
  trigger. This includes open pauses when the preference changes and restored waits.
  A failed wake leaves the trigger in place. No helper installation runs in the background.
- **Never wake** (`never`) suppresses offers and uses the recurring option for new waits.
  Switching to it removes existing computer wakes and preserves scheduled resumes.
  Cancelling one wake in Settings likewise records a resume without waking. Cancel
  schedule or Stay paused in the Auto panel cancels both. Stay paused can also veto
  a pending automatic resume before a provider supplies a deadline.

Other preference changes leave answered pauses and existing registrations alone.
Restoration keeps their original IDs. Global settings never grant background execution,
answer input requests or bypass the ordinary checks above.

The shared Auto panel and Attention use `offersUsageWake` for a usage pause with a future
deadline and no answer. A notification targets that pause, including its timestamp. A later
provider reading can supply a missing reset. For a mid-turn stop, wait for known deadlines
for all limited providers. The latest blocking deadline wins. An extended wait retains the
answer. An early clear still goes through the normal scheduled resume checks.

`AutoRun.usageChoice` is workspace state for one pause. Stay cancels the trigger, resume
sets a usage trigger, and wake sets the same trigger plus a random registration ID. These
choices preserve the run's recurring `resumeOnUsageReset` preference. A new pause clears
the choice. Explicit time schedules do not request a wake. Keep awake while plugged in
remains a separate opt-in idle sleep inhibitor, including during eligible scheduled waits.

Outside Auto, `followLimits` applies the same preference to agents with a known reset.
Always applies only to stops since launch. A backup gets first chance until it fails or waits.
An explicit answer replaces that wait. Never still allows scheduling a resume without waking.
The workspace saves the answer, spent windows, deadline and optional wake ID per stop.
Quitting removes the OS registration. Reopening restores future wakes with the same IDs
and checks overdue schedules once the service and team are ready. Paused teams wait.
Fresh readings can clear a wait early or extend its deadline. Stops more than seven days
overdue expire. These schedules do not extend Keep awake while plugged in.

The main window's `followAutoWake` serializes complete snapshots of future wake requests
across open projects. Restore, focus, suspended timers and changed deadlines reconcile the
snapshots. A cancellation during OS authorization sends a follow-up snapshot. The desktop
adapter locks and journals its own registrations under the workspace home, retries failed
cancellations, and requests cleanup on quit. Registration failures retain the normal usage
trigger. The Auto panel shows per-run status and retry, while Settings → Auto
lists future requests by project, worktree and local reset time and offers recovery
for cleanup errors after a run disappears. The service check queries Task Scheduler
on Windows and the system manager and systemd-run on Linux. It cannot predict whether
the OS will authorize a particular registration.

The macOS 13+ app bundles PatchbayWake and a launch daemon plist. Release packaging
uses the app's Apple signing identity for the bridge and daemon. The bridge checks its
parent's signature. Both ends of the privileged XPC connection check signing identity.
Only a user-initiated request may register the daemon via SMAppService.
Use **Set up wake helper** in Auto settings before the first unattended wake and
approve it in Login Items if requested. The daemon
limits operations to user-scoped, one-time IOKit wake events and never launches work.
Windows uses an interactive limited Task Scheduler task with WakeToRun. Linux requests a
transient systemd system timer with WakeSystem. Both run fixed no-op actions. A successful
registration cannot guarantee a wake under every hardware, lid, battery or OS power policy.

### Lead scheduling

`scheduleAutoResume` takes a future Unix timestamp in milliseconds (`atMs`) for an eligible paused Auto run. `cancelAutoResume` removes a pending trigger even while coordination is paused. `setAutoUsageResume` takes `enabled` and preserves an explicit one-time choice. The lead uses the same scheduling functions as the Auto panel. Scheduled execution still requires Patchbay open and the worktree eligible to run. A stage redirect cancels the current trigger and keeps the future usage-reset preference.

### Multiple windows

WakeManager combines per-window deadlines before reconciling the OS journal. PowerManager requests an assertion while any window needs it. Closing a project window transfers demand to main until its next sync. Each workspace window consumes the combined wake report by wake ID.
