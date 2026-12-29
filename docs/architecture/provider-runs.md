# Provider runs

Agent roles include optional Scan and Sub-builders selections. Plan and Builder each use a
single preset. With Sub-builders selected, the Builder coordinates their work. With the selection
off, the Builder implements the plan directly. Parallel implementation uses Patchbay provider
runs.

`createProviderRun` gives each job the model its role has for its preset: Scan, Sub-builders, or
Builder for the coordinator ([Models per role](views-and-auto.md#models-per-role)). A job whose
provider refuses the model fails with an error naming both, and Retry uses the current choice. A
retried scanner's or sub-builder's model also reaches the run's unlaunched jobs and later
assignments on that preset. A job on a preset with no known provider has no model choice, so Retry
relaunches it unchanged.

In Plan, enter a scan goal and choose **Scan and plan**. Every selected installed scanner receives
the same goal and scope and investigates without changing source. Reports require an authenticated
`agent scan-report --file <json>` submission containing `references`, `findings`, `uncertainties`,
and `suggestedWork`. A stopped or idle scanner without a report fails. Retry preserves completed
reports; **Continue with available findings** explicitly accepts a partial round. Starting the
planner includes the attributed reports and disagreements. When the goal or a component
differs from the scan, the panel names the change and holds the planner start until it is restored
or rescanned. Starting a planner with the findings marks the scan `planned`
(`orchestration::mark_planned`), after which the panel no longer reports changes, since accepting the
plan moves the scope. Goal, scope, branch, committed revision, local edits and untracked contents are
checked again before handoff.

Accepting a plan with Sub-builders selected starts the Builder in the target checkout.
The target must be clean. The Builder uses these authenticated commands:

- `agent assignments-create --file <json>` takes an array of records with `id`, `instructions`,
  `components`, `dependencies`, and a selected sub-builder `preset`.
- `agent assignments-seal` closes the assignment list.
- `agent assignments` inspects the owning run, job states and results.
- `agent assignment-integrate <id>` merges a submitted result serially into the target.

Assignments have unique IDs and acyclic dependencies. Each sub-builder gets its own task, branch and
worktree, seeded from the latest integrated target HEAD when its prerequisites are integrated.
Independent sub-builders run concurrently. Sub-builders commit and submit
`agent worker-result --commit <HEAD> --summary <text>`. Dirty results, unchanged base revisions,
foreign sessions, unselected presets and assignments outside the selected scope are rejected.
Coordinated implementation requires components in the target repository.

Integration uses merges so sub-builder commits remain ancestors of the target, enabling recovery after
a lost reply. A durable journal precedes each merge. On conflicts, the target stays available for
the Builder to resolve and commit; repeating integration adopts the resolved merge. Validation
and review wait for the sealed assignment list to be completely integrated (`ensure_integrated`);
a paused run still holds them, and the refusal says to resume it or stop it to validate or review
the work as it is. Build shows provider,
assignment, status, report, terminal, commit, and integration result. Sub-builder tasks and branches remain
until the user removes them through the existing task controls.

Auto optionally starts with Scan and reserves the project's planner through plan acceptance. Its
saved state retains scanner and sub-builder selections and the provider-run IDs. Pausing stops new
scheduling while retaining sessions; Stop cancels owned sessions and preserves artifacts. After app
restart, unfinished runs restore paused and reconcile service records before launching anything.
Launch request IDs are stored before spawn, and retries of uncertain launches reuse their IDs.
Session samples taken before a launch cannot fail that launch. Protocol 16 of the session service
added briefings for the three new job roles and a dedicated operation to recover planner scan options
on restart without exposing the launch environment (the current protocol is `session::PROTOCOL`).

Core records live in `<git-common-dir>/patchbay/orchestration.json`, separately from review rounds
and verdicts. The desktop exposes typed run creation, inspection, control and launch IPC. The agent
bridge fixes project, run membership and role from the authenticated session; agents cannot select
another run in command arguments.

One timer per project (`watchProviderRuns`) polls `chat_teams(known)`, which returns
`{ revision, teams, runs }` from one locked read; `teams` and `runs` are null while `known` is
current, so nothing re-renders. `poll::revision` stamps `orchestration.json` (inode, or a content
hash where there are none, with modified time and length). A pass that changed nothing is remembered
in `Restored.idle` with `poll::records_key`, and matching polls skip reconciliation and delivery.
`poll::settled_for_polling` refuses that whenever repeating the pass could still change something,
such as a launch newer than the session sample. The frontend forgets revisions and released Auto
ownership (`forgetCoordination`) when a project closes, state is recovered or the service reconnects.

`archive::compact` moves settled history to `orchestration-archive.jsonl` beside the store: past 25
settled runs per team (or per project for regular runs) down to 20, and past 250 messages per team
down to 200. Undelivered or uncertain messages, and runs with live sessions or open questions, stay.
Quick-task rounds also stay until their matching team requests settle. The requests retain the
owning chat IDs. `archived_task_runs` returns archived task rounds for that project once per run
ID, excluding copies still in the hot store.
It appends and syncs the archive before saving the store, so a crash leaves duplicates, never a loss,
and the hot copy wins. `Store.ledger` keeps archived message digests, run IDs and job IDs for duplicate
checks; it is rebuilt from the archive when missing, as after an older build rewrote the store.
`provider_runs` lists hot runs only; `provider_run_read` (`findProviderRun`) also reads the archive.
Older builds don't show archived items but leave the file alone.

After the first Chat recovery pass, the desktop checks open projects hourly and when the
machine's retention setting changes, even when polling is idle. The default is 30 days.
Zero disables expiry. Saving a shorter period (including leaving Keep forever) requires
confirmation before the setting changes. The dialog previews the current cleanup plan
across open projects, or reports unavailable counts if a project cannot be read.
Previewing neither writes history nor starts legacy expiry clocks.

Messages age from the first pass that sees delivery, including those
still in the hot store. A return to an unsettled state clears the clock. Runs age from
archiving. Legacy entries without a timestamp get a full period on first observation.

Compaction and expiry keep the newest delivered message for sequencing (so dropping a trailing
pending handoff or closed question cannot restart IDs), Auto notes, the latest lead
contract, pending handoffs, unanswered questions and messages involving unfinished jobs.
Expiry leaves hot runs alone, keeps archived runs whose run or job IDs match an Auto run
reference (`scanRound`, `implementationRun`, `implementationLaunch`) in any project layout so
paused Auto work can resume, and keeps archived completed quick-task runs with outputs or a
summary when they belong to the team's active chat (including legacy requests without a chat ID
while a chat is open), still await routing into a saved non-open chat, back a shortened report
in saved chats, or when `chat-history.json` cannot be read. Archived
messages carry their owning project ID (new and newly stamped entries), so expiry in a shared
repository store only touches the cleaning project's messages and leaves other projects and
untagged deleted-team entries alone. Saved chats have their own limit.

Cleanup atomically rewrites the archive before updating the hot store. Permanent tombstones
retain message IDs and digests, run and job IDs and output paths so rebuilding the ledger
still prevents duplicate work and saved chats can open files. Lookups treat removed runs
as missing and commands refuse to reuse their IDs. Unreadable lines and entries with a
hot copy survive the rewrite.

Slow orchestration operations (merges, job launches, lead continuation, lead replacement, delivery,
destructive controls such as Stop/Cancel/Discard/Retry, and retiring a deleted task's team) serialize per
project under a cross-process work lock (`work-<key>.lock`) while releasing `orchestration.lock` around
Git mutations, hooks, cleanliness/revision checks, and session service calls. Integration saves
`JobState::Integrating` and `integration_base` before writing the integration journal and running `git
merge`, then settles on freshly loaded state. It holds a second per-project lock (`merge-<key>.lock`)
throughout, and `load` skips adopting a matching `Integrating` journal only while that lock is held
(`merging`), so concurrent polls do not pause an active merge, and one a crash cut off pauses its run
even while other work holds the work lock; the next write saves that pause. A launch saves its new worker
worktree on the job at once, and is deferred if the job's model changed while it was prepared. Also,
non-restoring reconciles leave `Launching` jobs and resets alone while `work_busy` is true. Polled
`replace_lead` and `deliver` try the work lock and defer when busy.

Only one Patchbay process drives a project's orchestration at a time, enforced by a per-project driver
lock (`driver-<key>.lock`) holding the last driver's per-process token. The desktop acquires and retains
the `Driver` handle in `Restored` for orchestration and Chat commands (returning `DRIVEN_ELSEWHERE` to
any second process, which the watcher keeps in `drivenElsewhere` for a banner) and releases it on
`project_close`; a command that resolved the project before the close can't drive it again, and a project
reopened while one still runs reuses its driver. Filesystems without file locks can't exclude another
process, so every one drives there. Reopening in the same process keeps its restore state; another
process taking over sets `taken_over` so the next drive forgets prior restore state and pauses
interrupted work like a restart.

Run `npm run smoke:providers` from `apps/desktop` for the fake-provider scan, plan, sub-builder,
integration, validation and review flow. `npm run smoke:auto` retains coverage of the single-agent
Auto path. Unit coverage includes ownership, staleness, dependencies, worktree isolation, clean
checks, partial failures, launch reconciliation, cancellation, restoration and merge recovery.

A job whose agent stops at a usage limit fails with that reason during reconcile, whether or not it
was seen working. `Control::Retry` accepts an optional `terminal` that replaces a failed job's agent;
an unconfirmed launch keeps its original agent because it may still be live. A terminal's `backupModel`
stands while its role has no chosen model, so a catalog sync doesn't clear it from a pending job. Unlike a
chosen model, a matched one is not shared with the preset's other jobs (`share_model`).

### Damaged coordination state

When Chat or provider polling fails, the main window checks the repository's
`orchestration.json` and keeps the reason and recovery actions visible across views.
Restoring pauses every running team and run in the snapshot, including idle leads, with
`RECOVERY_NOTICE`. Chat's auto-resume matches only `RESTART_NOTICE`, so restored work and
queued lead replacements wait for the user to resume. Chat and the Agents canvas show the
notice with Continue and Stop.
Pending active messages become uncertain. Before either recovery action the desktop
pauses affected Auto runs, including scheduled resumes, in every open project that shares the
file. Setting the file aside also sets its archive aside, so old round and message IDs don't carry
into the fresh store, and drops the builds those runs tracked, as they no longer exist. Reconciliation adopts sessions
by request ID even for pending jobs. Integration can adopt commits already on the target.

A pending integration journal can supply a missing submission after restore. An invalid
journal pauses only its owning run. Patchbay saves the job's error before setting the
journal aside. Inspect the target branch before integrating again, or retry the job if
its commit is missing. After a changed store is saved, exact journal names for integrated
jobs and stopped or complete runs are swept, and again on the first reconcile after a restart. Invalid journals are preserved.
