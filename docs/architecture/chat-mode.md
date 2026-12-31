### Chat mode (opt-in)

The rail's **Chat mode** toggle (`chatMode`) opens the project's open conversation beside Navigation's read-only map or story board. Earlier conversations are kept in [Chat history](#chat-history).

### One lead per project

A project has one open Chat conversation (others wait in [Chat history](#chat-history)) and one lead, both in the project folder (`chatTeams.ts` `LEAD_HOME_TASK`, core `initialize` refuses any other worktree). The worktree picker only moves the focus (`activeTask`): Work status, Changes and Auto follow it, while the timeline, composer, agent picker, terminal drawer, questions and **Clear lead context** stay on the conversation (`chatHome.ts` `simpleOf`/`autoOf` read the project folder's saved state wherever the focus is). Chat is mounted per project (`App.tsx` keys it by the project folder's `simpleKey`), and its thread model, work commands (`useChatModeWorkflow` runs them under the conversation's key against the project folder) and their results never read the focus, so a worktree or branch switch leaves Chat as it was; `controlWork` refuses only a changed project or project folder. Only the lead talks in the timeline (`leadThread.ts`): the user's messages and the lead's replies. Chat shows no stage narration, plan, review, merge or next-step cards; the lead reports each stage and summarizes its result (its briefing requires this). Questions and approvals from other agents carry a chip with their role, worktree and branch (`worktreeLabel.ts` `worktreeChip`). Other agents' own replies stay in their terminals and the Agents view; the lead relays them, naming the worktree and branch (its briefing requires this). The terminal drawer belongs to the conversation too: Terminal on a block or an Agents card, and a notification's View, open it under the project folder's key, showing an agent outside the conversation there rather than a block. Drafts saved per worktree by earlier builds fold into the conversation's draft when they load (`simpleUi.ts` `foldWorktreeDrafts`).

Closing the lead's terminal tile (`sessions.ts` `removeTaskTerminal`) stops it but keeps its session record, so the next message resumes the same conversation; so does the project folder's Chat agent while it has no team. Sessions disables **Forget** for the lead and a queued replacement. Use **New conversation** to replace the lead. A lead whose record is gone is rebuilt from the team's saved preset by the next message (core `continue_lead`), including one a pending replacement was about to restart: the replacement driver waits for that message, and the composer stays usable. The picker names that preset meanwhile.

The lead's stages and Auto take `worktree: <task id>` (`agent team` lists the open `worktrees` with branch and linked story, and every session in them). `worktreesNotAdded` beside it holds the `path` and `branch` of the repo's other worktrees, which have no id yet (the main checkout, the open checkout, and bare and missing worktrees are left out). When the user asks for one, the lead runs `agent worktree-add --path <path> [--title <title>]` (`Action::WorktreeAdd`, `chat.rs` `add_lead_worktree`; the project's lead only). It attaches through `tasks::attach`, returns the task with its id, and sends `BRANCHES_CHANGED_EVENT` so the main window re-reads the list and the picker shows it. A failed listing is reported as `worktreesError` instead of looking like no worktrees. `chatTeams.ts` `requestTeam` gives each request the team as seen from that worktree, so `leadStages`, councils and `leadAuto` launch there; core keeps one stage at a time per worktree (`stage_active`). Results name their worktree (`stageWhere`), and so do the notes about stages the user starts from the regular views, which always go to the project's lead. Teams saved per worktree by earlier builds are stopped once their work settles (`retireWorktreeLeads`), releasing their worktree; Chat shows only their questions, as cards; their replies stay in their terminals and the Agents view, like any other agent's. Each worktree's stage model (driving the Auto panel's strip and view actions) sees only the lead's requests for it (`focusTeam`, by `requestWorktree`), and the lead's status only where its latest stage or Auto request works; the project's agent team starts with the first message and stays always-on (individual cards, worktree lanes, and **Stop team…** live on the Agents canvas); a worktree's own lead from an earlier build drives that worktree's stage model until it retires, and while it is still running or paused Chat's status tray shows Pause/Continue and **Stop work…** controls for it. A paused or stopped lead halts only the stage models of worktrees it has requests in. The lead can't scope another team's lead (`Coordinate`), and a session is matched as a team's lead before any team's scope. A request whose worktree isn't open fails if it hadn't started (after `taskList` confirms it, since the store's list can lag), and otherwise settles from its saved run; pauseAuto, resumeAuto and stopAuto with `request` show under the run they control. A finished plan names the worktree's plan file beside `$PATCHBAY_PLAN_FILE` (`leadPlanFile`). Finishing the project folder's task confirms only its own merges. While the lead has work in other worktrees it is refused with `LEAD_BUSY_ELSEWHERE` and not recorded, so the caller's retry decides it once that work settles. A lead `startAuto` can set every Auto dialog setting except automatic merge: goal or story, effort, agents, `merge` (`destinationBranch`, `cleanup`), Advanced `overrides` in full, `stage`, `autonomous`, `background` and `resumeOnUsageReset` (see [views and Auto](views-and-auto.md)).

The side views share the focus. Chat alone has an **All work** toggle (`workFocus.ts`, in memory per project; Navigation ignores it), shown on the Map and Changes, the views it changes: the Map highlights every open worktree's components with a badge per worktree and pulses their agents' activity, and Changes lists each open worktree, named once with its Auto stage, above the focused worktree's files. Picking a worktree there keeps Changes open on it. Stories marks the stories the lead runs and counts them either way. A story's **Focus work** or a map badge moves the focus. The transcript stays the project's one conversation whichever worktree is in focus. Agents always shows the whole project: the lead, then each worktree's agents in a lane labelled with its worktree and branch, with the focused worktree's cards tinted. The last Full view stays saved. Rail view buttons and Cmd/Ctrl+1–4 leave Chat for the requested Full view; Cmd/Ctrl+5 toggles Chat mode like the rail's Chat mode button (`rail.ts` `toggleChatMode`). Shortcut copy and Chat's first-use hint follow [Onboarding](views-and-auto.md#onboarding-shortcuts-tutorial-and-hints). Story Plan and notification View stay in Chat. `revealTerminal` selects the related worktree/session and scrolls to that agent's latest block without changing views. Chat uses independent `App-simple` / `App-simple-open` panel sizing; old Navigation layouts gain a collapsed chat slot through `simplePanelLayout`. Chat has no hide control: the panel opens with Chat mode, and a restored layout that shuts it opens it again (`App.tsx`, `useCollapsed`'s `onDragShut`). A drag that shuts it reopens it once the pointer is released, and Chat stays mounted until then, so its dialogs and menus survive.

`lib/simple.ts::thread` projects a chronological timeline, grouping consecutive prompts and replies under plain agent headers. `sections` groups stage attempts, collapsing older steps to role, summary and time while the latest stays expanded; revealing a session opens its section. `lib/simpleFlow.ts::flow` scripts planning, build, review, fix and merge narration and prompts from sessions, actions, artifacts and Auto state. Chat shows no stage strip. `lib/stageModel.ts::stageModel` (computed for the active worktree by `useStageModel` from the one artifact reader, `WorktreeReaderContext`, mounted in `App.tsx` whenever Chat, the Plan or Review view or the Auto panel is visible) still drives Chat's status and work controls, the Plan and Review views' primary action, and the Auto panel's Plan → Build → Review → Merge strip (`StageStrip`), which appears only in the Auto panel. For that strip, `chatStepper` projects the step `chatStatus` picks onto the four stages (fix counts as a pass inside Review; a review verdict's issue count sets its note; an active run in place drops Merge): a stage waiting for your go is `ready` (accent), one waiting because of a problem (issues, no verdict) is `attention` (amber), and a paused or failed Auto run, or a paused or stopped team, marks the stage in progress `stopped`/`failed` with Auto's reason as its note. A note shows beside its stage when the stage is `ready`, `attention`, `stopped` or `failed`; other notes, such as scan and validate, are hover tooltips and visually hidden text for screen readers. While Auto's run is current (`autoCurrent`: in progress, or ended with no launch or prompt outside it since), the Auto panel's strip is `autoStepper(run)`: scan and validate are notes on Plan and Build, Fix is a pass inside Review, the merge gate is a ready Merge, and any other wait for you is attention; a stopped run hands the worktree back, and work after an ended run replaces it with `stageModel`'s `stepper`. With Auto running, the composer points to Pause work in the ••• menu. Simple calls no model. Agents' final messages come directly from Stop hook `last_assistant_message`, capped at `agent_hooks::REPLY_LIMIT` (16 KiB) on a UTF-8 character boundary. `Tracker` accepts replies under its generation, journal sequence, conversation and turn checks, retaining the newest 20 and emitting `TerminalEvent::Reply` while the process runs; each event names the sequence of the run's previous reply (`previous` ↔ `TerminalEvent` `previous`, null for the first). `Snapshot.replies` restores this window. Session lists carry only `lastReply`; `sessions.ts` remembers per session how far this window's replies are complete (`replySnapshots`), extends that with a live reply whose `previous` is the covered one, and reads a snapshot (`fetchReplies`, through `sessionFromSnapshot`, the one snapshot→`SessionState` conversion, which takes a listing's `interrupted` only for the run it lists) only when `lastReply` is past it. Session protocol 11 added replies, 12 their `previous`, and 13 explicit forced prompts (this checkout already used 10 for activity/prompts); the retirement handshake handles older services.

`TaskWorkspace.simple` holds `{ startedMs, log }`, including the project-folder workspace keyed by `''`. Prompt entries retain exact transmitted text, mentions, session and generation; only prompts and entries that start or resume a run (plan, implement, review, fix, merge, resume) may claim it, never Auto controls. A launch's entry goes through `simpleActions.ts` `logLaunch` with its launch request id (`startTerminal` resolves to it once the session started, the handoffs return it beside the session id, reviewers carry theirs, and resume and merge pass their own): `launchedRun` claims the run of the record whose latest `requestIds` entry is that request, from the store's records, else the service's list (applied to the store when newer), and otherwise no run; no clock is compared, so a stopped, pre-launch or later run is never claimed. Chat resumes log their claim before reconciling and then persist the replies already held. `SimpleState.version` (`SIMPLE_VERSION`) marks logs saved by this scheme; restoring an older one gives each run-less claiming entry the run of its session's next entry naming one, in `boundedSimpleLog`'s order, else none (`restoredSimple`). The conversation log retains the latest 200 prompts and actions per worktree; older ones leave text-free workflow facts in `retainedWorkflow`, as clearing does, so run claims and stage boundaries survive (`boundedSimple`, with legacy runs assigned before bounding). Reply text has a separate limit of 16 KiB per reply and 128 KiB per chat (`boundedSimpleLog`, which orders the log by time and journal identity first). The shared session reply cache keeps 20 replies and caps oversized text at 32,768 UTF-16 code units per reply, above the service's normal limit. For chats that have never been cleared, no cursors are persisted: a reply evicted by the budget is older than every retained one, so re-adding it after a restart (from a snapshot's last 20) trims it again and `logSimple` leaves the log unchanged; `thread` applies the same bound to the replies it merges. `simpleReplies.ts` persists replies during ingestion even while Chat is unmounted, deduplicating by session/generation/sequence; reconciliation repeats it for a shown session only when its key (run, reply sequences and receiving chats, `persistChangedReplies`) changed since the last pass. Scoped planner replies enter only their worktree. Historical shared planner replies enter only conversations that used that run (`ownsPlanner`: a claiming entry with that exact generation; an entry without one claims no run), and only such a run shows in a chat's thread or takes over its recipient with an input wait (`thread`'s `foreign`, passed to `selectRecipient`); another chat's run is no agent of this one in `flow`. `flow` takes the thread and recipient its caller already computed. A provider-confirmed `idle` without a turn ends an agent's work unless this chat launched or prompted that run and its turn hasn't begun; reviewers follow `review.ts` `reviewerBusy`, the rule `reviewWorktreeBusy` uses. `restoredSimple` validates reply identities. Build accepts the current worktree’s plan, including in the main checkout. Project drafts transfer into a new worktree through Plan. Story linkage happens before Build; `implementPlannerPlan` and `fixReviewFindings` use `presentation: 'stay'`.

`PlanText.savedMs` mirrors `plans::Plan.saved_ms`, from file mtime. Proposals expose their submission time too. Only plans saved after this conversation's latest planner start or the fresh task's creation time appear as current in the timeline. Earlier plans appear in a collapsed disclosure. `useSimpleData` refreshes disk artifacts on Git changes, proposals, related sessions' starts/exits/turn ends and focus, discarding obsolete requests. `changeGroups` supplies Changes and the shared left diff. Regular and lead-started reviews reuse reviewer slots after the previous generations have settled. A changed generation or active turn cancels slot reuse.

In Chat, ask the lead to plan, build, review, fix, or merge. Navigation's Plan, Build, and Review views provide their own stage controls, including **Fix in Build** for review findings. Stage launches the lead made carry `origin: 'lead'` in the log (`launchOrigin`, or `byLead` in older logs). When the lead owns the current stage's result and is still working, has a non-passive message pending or sending, or has an active request for that stage's agent or council lane, the strip shows the lead's status note or **Lead deciding** if it has no note. The fallback clears when the lead returns to its prompt with nothing pending. A later launch from a regular view for the same agent takes the decision back.

`simpleUi.ts` holds drafts, structured mentions, one queued message, a chat-only Changes tab flag, diff selection, transient terminal drawer state (`closed`, `user`, `input`), and non-persisted composer errors/limit-try state per worktree. Chat's header holds the current chat's title as a History toggle button (with `⌘K` / `Ctrl+K` and an unread dot), a **New chat** icon button, and the `•••` chat menu (**Clear lead context** and Stop `<role>`). The agent team stays always-on once started with the first message: Chat's composer has no Team switch, and **Continue**, **Stop team…**, and **Agent settings** live as symbol buttons in the Agents canvas's compact toolbar beneath the tabs (shared by Chat and Full Navigation), showing team state only when paused, stopped, or restoring context, with no idle Ready label, Open Sessions button, Undo banner, or Dismissed list. Chat has no Auto control, because Chat is one conversation per project while Auto runs per worktree: the rail's Auto mode panel shows, sets up, pauses, resumes and stops the focused worktree's run, and the lead starts and controls Auto on request. A work command's result rows in the tray carry a dismiss ×; when every target succeeded, the row clears itself after a few seconds. Directly above the composer sits one unified status tray (`ChatStatusTray.tsx`) gathering coordination alerts, per-message unconfirmed-delivery notices (composer and each uncertain team message kept separate so each resolves only itself), usage-limit/exhaustion warnings, hook notices, leftover work, queued prompts, composer problem states, post-restart resume/refusal rows, and clear-undo rows — each with a 2px leading edge, at most two inline buttons, an overflow `•••` menu, and a spring-expanded `+N more` disclosure when 2+ rows are active (with one persistent visually hidden live region owning alert/status announcements so expand/collapse and priority changes never re-read alerts, and `REVEAL_TRAY_ROW_EVENT` auto-expansion when a recovery action targets a collapsed row). The Chat panel is bounded like a split view's inspector (`panelLayout.ts` `CHAT_MIN_WIDTH` 28rem, room for the composer's controls, and `CHAT_MAX_WIDTH` 48.5rem, the 46rem column plus the thread's padding), so the text column always fills the panel and moves with the divider; `useCollapsed`/`openPanel` convert those bounds to percentages of the group's width (`panelBoundPercent`) and clamp remembered or default sizes to them before resizing, and restored wider layouts clamp to it. The composer (`SimpleComposer.tsx`) is a rounded card aligned with the centered 46rem thread column: an auto-growing editor with inline mentions (no resize handle; paste/Shift+Enter hints live in the `/` command menu footer), a bottom-left row with the lead picker pill (`ChatAgentPicker.tsx`, opening an anchored popover; because it lives inside the composer, it is hidden whenever the terminal drawer or History covers the composer) and **Terminal** icon button (accessible name View/Hide `<role>` terminal), and a bottom-right circular primary button (`composerSendAction`) that morphs between ↑ **Send**, **Queue** (`⌥↵` / right-click / long-press offers **Send now** when forceable, with an adjacent ■ **Interrupt** button whenever a turn can be interrupted while a draft is typed), and ■ **Stop** (interrupt when draft is empty). Normal resting/working status strings are hidden via `normalStatus()`; startup progress stays quiet beside the send button while problem states surface in the tray. In both the live thread and Chat history, lead replies appear in left-aligned neutral bubbles and failed turns retain their alert styling. User prompts appear in right-aligned blue bubbles without a "You" label (stripping legacy `[Quick task]` prefixes on saved prompts for display via `displayPromptText`); timestamp, copy, and Terminal appear on message hover/`:focus-within` while the latest block's live status stays visible. An empty chat shows a centered prompt with example starters (picking one confirms before replacing an existing draft); a lead that has started but not yet talked counts as empty, and its status-only block (Idle, Starting…) is hidden there unless it is working, waiting for input, or exited with a failure (or pending questions/errors are shown). Both composer and drawer controls use `selectRecipient`, following the current step and giving input waits priority. The resizable drawer (`ChatTerminalPanel`, sliding up/down) hosts exactly that session's `TerminalPane` in the composer's place: the composer stays mounted but `hidden`, so its draft and errors survive, and the drawer's own × closes it, returning focus to the composer (Escape stays with the program). Its maximize toggle (`terminalMaximized`, not persisted, cleared whenever the drawer closes) hides the thread, status tray, and coordination alerts so the terminal fills Chat below its header. The drawer stays put while messages scroll, switches as the recipient changes, and starts closed; opening it through Terminal or View focuses the terminal, while input waits open it without taking focus. Input requests show the hook message and open the drawer; ending a request closes only a drawer opened for input. View of a planner run no chat claims pins it in the drawer (`terminalSession.pinned`) until closed, a new input wait, or its record being forgotten; a drawer whose record is gone reads as closed. There are no stage tabs, per-agent terminal cards or disclosure overrides. The timeline follows new items unless the user has scrolled up. `useSimpleData` computes `changeGroups` and its file references once for the chat-only Changes tab, diff and Chat, and supplies their shared worktree scope; App's `SimpleChanges` chooses the default file, the newest hook-reported write still listed, only in Chat; `SimpleDiff` keeps Map / Stories / Changes visible above the diff. Finding references and the latest hook-reported `Edited …` link select that tab. Full Navigation never shows it.

Prompt delivery uses hook-confirmed readiness and generation checks (`simpleComposer.ts::promptReady` / `deliverPrompt`, `session::prompt_ready`). Enter sends (or starts/queues), Shift+Enter adds a newline, and Enter picks a mention while autocomplete is open. Installed hooks gate new/resumed agents. Sessions whose hooks confirm the turn (`authoritative`: working, asking, or a submission not yet acknowledged) queue by default; an unconfirmed state, such as after Esc, never queues, since no hook may report its end; `simpleQueue.ts::followQueuedPrompts` delivers once at a ready prompt even after switching worktrees. Queued messages append with a blank line, can be canceled back to the draft or sent now, and return to drafts on restart, exit or a failed/uncertain write without retrying. Send anyway (protocol 13 `force`) also accepts a hook-confirmed `working` turn, never `needsInput`, a Codex permission request still in its automatic-review grace (`AgentReport.approval_pending` ↔ `approvalPending`) or an agent without authoritative status, since the pasted Enter would answer a dialog; the service enforces this (`session::prompt_forceable`, mirrored by `simpleComposer.ts` `forceable`) along with the authority and generation checks. Codex either steers a forced message into the running turn, which then stops under the same turn identity, or starts a new turn with it; the forced submission remembers that turn (`previousTurnId`), and its Stop counts as ready only after `FORCED_SETTLE_MS` with no new turn, which `simpleQueue.ts` re-checks on a timer since no later hook arrives. During an input wait the composer offers Answer in terminal, which opens the drawer. **Interrupt** (`simpleComposer.ts` `interruptible` / `interruptSession`, `terminal_interrupt` ↔ `terminalInterrupt`, session protocol 28 `Request::Interrupt`) ends the recipient's turn without stopping its process: under the same authority and generation checks as a prompt, the service writes Esc and, once it is written, `Tracker::on_interrupt` reports a hook-confirmed idle prompt. Hooks of that turn still in flight are ignored, but an approval it asks for afterwards (at once), a tool it starts afterwards, or any report past the settle window, shows Esc only closed provider UI and reopens the turn (`outlived_interrupt`). Claude puts a prompt interrupted before any report back in its input, so the service then clears it with Ctrl+C. A typed Esc still leaves only a guess, so Interrupt is also how a `Not confirmed ready` agent becomes sendable again; agents whose hooks haven't reported in the run are refused. A startup that reports no ready prompt offers Retry connection and Restart agent beside the kept draft. An uncertain write keeps the session’s submission stamp so readiness still waits for hook evidence. An unconfirmed delivery settles by itself once the agent's prompt hook names that message in a turn begun after it was written (`deliveryConfirmed`, `unconfirmed.previousTurnId`), never while its send is still in flight; settling it, or **Mark sent**, also settles the lead notes it carried (`unconfirmed.noteIds`, `settleLeadNotes`). **Retry delivery** keeps the draft for an explicit send. Both buttons clear the matching submission stamp so the composer and queue can use the latest hook status. `sendToSession` shares claim/write/release, submission stamps, prompt logging and reply persistence. Drafts, structured mentions and unconfirmed delivery reservations persist in local chat storage without dirtying the map. Removing a worktree drops its draft entries; closing a project keeps them for when it reopens. Queued messages restore as drafts after app restart; an interrupted submission requires explicit delivery resolution before another send. Composer authority is released after writing unless a visible terminal owns it. The shared terminal registry preserves scrollback across drawer, Full and pop-out hosts.

A provider's own question tool (Claude `AskUserQuestion`, Codex `request_user_input` in Plan mode and `request_user_input_async` elsewhere, whose questions carry `title` and plain-string options; all reported as `AskUserQuestion`) carries every question, header and option to `AgentReport.questions` (↔ `types.ts` `UserQuestion`), and `ChatQuestion` shows them. Its `PreToolUse` hook journals the status first, then calls the bridge's `AskUser` (only the agent's own running conversation, once its conversation is reported) and waits up to `agent_hooks::ANSWER_WAIT`; the hook timeout for `PreToolUse` is `QUESTION_HOOK_TIMEOUT`, and an install with the older short timeout reads as not installed. The desktop offers it through `agent_questions::Questions` (`patchbay://agent-question`/`-closed`) only for sessions Chat shows (`agent_questions_watch`, from `ChatMode`); others return at once. A `ChatQuestion` card on screen claims its question (`lib/agentQuestions.ts`) within `CLAIM_WAIT`, else the hook returns nothing and the provider's menu asks in the terminal. Releases wait a tick so a remount keeps them. Send answer gives one answer per question (chosen labels joined, plus Other text); Answer in terminal, leaving Chat, a newer question from the session or the deadline hand it back to the menu. Claude receives the answers as the tool's `updatedInput.answers`; Codex accepts no replacement input, so its call is declined with the answers as the reason. An unanswered asynchronous Codex question stays queued in its terminal while the turn works on. Nothing is typed into the terminal. A call Chat can't show in full (more than `QUESTION_LIMIT` or blank questions) goes straight to the menu. Whenever the reporter leaves a question or approval to the provider's own menu, it appends the reason (no bridge, the bridge's refusal such as a conversation mismatch, or Chat not answering) to `ask.log` in the session's journal folder (`agent_hooks::note_unasked`).

Tool approvals use the same relay. The reporter journals a `PermissionRequest`, then offers it as `AskUser { permission: true }` with one question (tool as header; command, file, URL or description as text; `agent_hooks::ALLOW` / `DENY` ↔ `agentQuestions.ts` `PERMISSION_ALLOW` / `PERMISSION_DENY`). `ChatQuestion` shows Allow, Deny (with an optional reason) and Answer in terminal; the hook returns the provider's `decision.behavior`, any answer but Allow denying with the user's text as `message`. Once answered it journals `PermissionDecided`, which `status` reads as `working`, since no provider hook ends the wait before the tool finishes. `ExitPlanMode`, question tools and subagents are never offered, and Codex keeps its approvals when `config.toml` names an `approvals_reviewer` other than `user`: in the `profile` the file selects (its `<profile>.config.toml`, then its table), else at the top level, and in any profile table when the file selects none, since the command line may. `PermissionRequest` shares the long hook timeout, so installs with the short one read as not installed. `ChatMode` shows the lead's and running sub-builders' requests (`withOfferedQuestions` adds a held question whose session reports no input wait, as Codex does through its review grace, unless its hooks confirm the turn was interrupted or the agent ended). A denial reaches the hook as `Deny` or `Deny: <reason>`, so no reason reads as approval. Antigravity sends no hook for its terminal confirmations, so its `PreToolUse` predicts them (`agent_hooks/antigravity.rs` `confirmation`): in its `auto` mode, a `run_command` with `BypassSandbox` and a write outside every `workspacePaths` folder and the conversation's artifact folder. Processes launched with automatic approval skip prediction and still relay questions. Prediction is skipped on Windows — neither `BypassSandbox` commands nor writes outside the workspace — since Windows has no `auto` mode (Antigravity 1.5.22's changelog), so any confirmation there reads as the input wait below. The bypass prediction is also skipped for a command that a `command(<prefix>)` rule in `deny` of `~/.gemini/antigravity-cli/settings.json` `permissions` matches (`Rules::denies`), unless an `allow` or `ask` rule there also matches it, any rule in `~/.gemini/config/config.json` or `~/.gemini/config/projects/*.json` names it (project rules take precedence and the session's project can't be told), or the command holds shell syntax (`SHELL_SYNTAX`). An `allow` rule never skips it: whether it skips the confirmation is unchecked. The reporter journals such a call as a `PermissionRequest` whose message names the command or file, and offers it like any approval. Allow answers `{"decision":"auto_approve"}`, which skips the confirmation (`allow` would only hand the call back to it), and a denial answers `deny` with the same reason. When Chat doesn't answer, the input wait stays until the user answers in the terminal. Confirmations the prediction misses, such as those from stricter modes, read as an input wait (`status.rs` `TERMINAL_CONFIRM_MESSAGE`, not authoritative and not `approvalPending`) once an Antigravity command or write has gone `TERMINAL_CONFIRM_QUIET_MS` with neither its `PostToolUse` nor terminal text. Typing, or the tool finishing, ends that wait. Like every provider's approvals, these show only in Chat. The regular views show the input wait and the terminal.

The `@` popup lists matching components first, then epics, features and stories in board order (`MentionCandidate`). Selected references appear once as inline, removable capsules in a flat ProseMirror document. Each occupies one editor position. `mentionDocument.ts` converts between these positions and UTF-16 token offsets in existing drafts and queued prompts. Only autocomplete creates a reference. Typed or pasted text stays literal. A story pick stores `storyToken` (`@` and a title slug) and a `Mention` with `kind: 'story'`; it never changes the highlight or scope, and `componentMentions` keeps story ids out of logged and scope mentions. `transmittedText` still strips component tokens, replaces each intact story token with `[<Kind> <id>: <title>]`, and appends one `Referenced from the story board:` block (ancestry, saved status, description and acceptance criteria), so planners and sub-builders get the item too, not only the lead. Saved drafts without `kind` restore as component mentions. Full views have no composer, so story mentions are Chat-only.

The lead reads the board with `agent stories [--id]`, which returns items in board order, the next unstarted story, and the planner’s Story section when given an id. Stories show their saved stage and parents show Active or Closed. The lead answers “what’s next?” from `next` and offers Plan or Auto. The lead proposes stories only when asked. Once the user agrees, it creates the hierarchy and acceptance criteria with `agent story-create` and reports the ids. It uses `agent story-update` to edit or reprioritize items on request and to record manual status changes when asked or when work happened outside Patchbay. These edits use the same board store as the regular editor and appear on its next five-second refresh. Only the authenticated Chat lead and planners can use the two editing commands. `startPlan` takes `story` in place of `goal` (a `goal` beside it reaches the planner as its plan request), and `startAuto` an optional `story`; the id must exist when the request is made, only those two actions take one, and Auto takes one only in a worktree, which its story is linked to, unless the request sets `newWorktree` (`true` or `{ branch?, base? }`, only with a story). Then `lib/leadAuto.ts` creates a worktree for the story with `tasks.ts` `createBackgroundTask`, which never switches the user to it, on a free branch named after the story (`freeBranch`, which also skips branches reserved for worktrees still being created, so concurrent starts never pick the same name) off `base`, else the request's merge destination, else the default merge destination (`defaultMergeDestination`; a new worktree never inherits the lead worktree's last merge settings, and an explicit base means git never checks out a remote branch of that name). It starts Auto there with `background` forced on and `autonomous` and `resumeOnUsageReset` defaulting on. The request is saved `running` with `{ task: null, story, branch }` before anything is created, and the rest runs detached, so neither creating the worktree nor Auto's wait for its setup holds up the provider-run tick: create the worktree (or, after a restart, reuse the one made for that branch), save its task, link the story so `next` skips it, then start Auto. If any step fails, the request fails, names the branch when the worktree exists, and the story returns to the backlog; it never waits for a retry, which would create another worktree. The story's text is Auto's goal even beside a requested `goal`. A lead `startAuto` stays `running` with its run's `{ task, runId?, story?, branch? }` until `settleLeadAuto` sees that run end Done, wait at the merge gate, fail or stop, wait on the user, or be replaced (`autoOutcome`); that result wakes the lead. The saved `runId` is the run's first (`ownershipId ?? runId` when the start or an adoption reads it back), which its `ownershipId` keeps, so a resume (including a usage, scheduled or autonomous one) or a stop is still that run, and only a new run replaces it. Without a `runId`, `settleLeadAuto` adopts the worktree's run, or resumes the detached start after a restart interrupted it. Only pauses that resume by themselves keep it running: a usage or scheduled resume (`resumeTrigger`) and an autonomous restart; every other pause counts as waiting on the user. A pause that Continue Auto moves on (`autoSettings.ts` `canContinueAuto`, the one rule Chat's Continue Auto and Continue work, the Auto panel's Resume and the lead's `resumeAuto` share; the user can retry a failed run with Resume and the lead uses a separate `retryAuto` request) tells the lead to ask the user whether to resume and to send `resumeAuto` for that request only once they agree; an agent's question and the merge gate stay the user's. A user pause or input wait ends with `FOLLOWED`. These requests, failed runs and merge approval waits all settle with a `follow` record (`{ task, ownershipId, runId, story?, branch? }`; core keeps it opaque and accepts it only on a settled `startAuto`). `followLeadAuto` finds the run by its `ownershipId`, which every resume, skip and stop keeps. It adds a passive note for each outcome (`autoOutcome`) the lead has not heard under that `runId`: the run ends, reaches the merge gate, or pauses for the user again, so a pause after a resume is noted even when its text repeats (that text still ends with `FOLLOWED`, so following goes on); an outcome already noted under the same `runId` is not noted again. A replaced or removed run is noted once, only while the lead last heard that the run waits on the user, since an ended run's worktree may be cleaned up. A confirmed stop still under way (`auto.ts` `autoStopping`) is no outcome yet; one that failed or was restored, leaving `stopPending`, tells the lead to tell the user, never to resume it. A restart restores the merge gate as a `needsUser` pause that keeps `MERGE_APPROVAL_REASON` (`autoSettings.ts`), which still counts as waiting for merge approval. Note ids are `auto-<request hash>-<report hash>`, short whatever the request id's length (core caps message ids at 80 characters), and core keeps one message per id, so overlapping refreshes never note the same outcome twice. The notes are passive, so the lead asks the user about a new pause only once something next wakes it. Requests settled before follow records were saved are followed through their story's `autoRunId` (matched against the run's `runId` or its `ownershipId`), to its end, with one note: the `auto-<request>` id older builds sent or a hashed id this build sends (`legacyNoted`), whichever came first. `pauseAuto`, `resumeAuto` and `stopAuto` take an optional `request`, a `startAuto` request id, to control that request's worktree (`leadAutoTask`) instead of the lead's. They run through `chatWork.ts` `leadAutoControl`, the same guarded calls as the user's Pause, Continue and Stop work: awaited, refused (and reported to the lead as failed) when the run's status doesn't allow them, never resuming a run whose Stop is pending, and credited to the lead (`pauseKind: 'lead'`, `PAUSED_BY_LEAD`, `STOPPED_BY_LEAD`), so the lead never hears that the user paused its run. The Auto panel, the Auto dialog, Chat's ••• menu and the lead all log their Auto start, pause, resume and stop in the worktree's chat the same way (`stageRecord.ts` `recordAutoControl`), and an Auto run the user starts, from Chat or the regular views, is noted to the project's lead like a stage the user launched; the lead's own runs are announced by its workflow. The lead's backlog rule starts `next` this way up to a concurrency limit (3 unless the user says otherwise) and starts another as each result arrives; it never merges. Delivery confirmation (`sentFromDraft`) compares only the message before its story references, since the lead may change a story's status as soon as it is sent.

The component mention popup floats over the line holding the `@`, anchored at that character
rather than the moving caret (the editor measures the anchor with `coordsAtPos`; `placeMention`
puts it above the line, else below, else on the roomier side with its height capped, inside the
composer). It keeps focus in the editor and exposes its selected option through
combobox/listbox semantics; moving the pointer over an option selects it. Up and Down wrap the selection, Escape dismisses the current query,
and changing the query reopens it. Tab completes the selected option like Enter, except that a command is
filled in with a trailing space (`completedCommand`) without running, so `/compact` can take instructions; Enter runs it. Shift+Enter and IME composition retain their input behavior.

`useChatFollow` accepts typed reply markers and owns layout-change detection. The first visit and a new
history or conversation boundary follow the latest content with zero unread replies. Within a
window, switching projects restores each conversation’s anchor and counts new replies received
while away. Closing the project forgets its reading position. A shown panel renders immediately.
Chat finishes finite entrance animations on mount so existing entries do not fade in again. Scrolling away preserves the visible message anchor
when older history reconciles or a stage folds. **Jump to latest** floats over the bottom
of the conversation while following is off. It sits outside the scroller, keeping the thread,
status tray and composer in place as it appears and disappears. It counts unseen replies received
since that scope was opened; restored history and duplicate replies add no unread count. Jumping
or scrolling to the bottom clears the count and resumes following, including content resizing.
The jump scrolls smoothly (instantly under reduced motion); scroll events on the way down don't
count as leaving the bottom until it lands, the reader scrolls, or a second passes. Auto-follow
stays instant so streaming replies never lag.
`chatNavigation::chatReplyId` supplies the same session/generation/sequence identity to reply
markers and rendered message anchors.

Prompt and reply metadata show a local timestamp with the full date in its tooltip and copy the
saved message source. Markdown renders semantic tables and validated HTTP(S) links through the
desktop opener; local, unsafe and malformed links remain text. Table cells wrap only between words,
at hyphens or after separators in long paths, and a table wider than its container scrolls horizontally.
Code copying preserves the fenced source bytes, including whitespace and line endings. Unsupported
blocks remain plain text, and copy/open failures show actionable feedback.

A finished reply folds its turn's work beneath its timestamp under "Worked for X · N actions" (`ChatActions`): its rows, its condensed middle and its final plan. Its steps come from `activity.ts` `replyTurn` (the reply's turn from the session's retained `replies` of the same generation, then that turn's retained steps) and its counts and plan from `turnProgress`; the length runs from the earlier of the prompt that started it and its first step (`turnLength`). Replies that window no longer holds, earlier runs and turnless providers show only "Worked for X", when a prompt dates it. "Thought for" is not shown: providers report no reasoning through hooks. A working agent's latest block adds the minutes since its turn began (`TurnTimer`, on the shared clock), counted from the earlier of the prompt and the turn's first retained step (`turnStartMs`), since answering a permission request resets the agent's state time.

Pasting or dropping images into the composer saves each through `save_chat_attachment` (`attachments::save`: PNG, JPEG, GIF or WebP by their leading bytes, at most 10 MB, checked before the body is copied, written atomically under a fresh name in the plans folder's `attachments/`, where images older than 30 days are pruned on the next save) and inserts an `Image: <path>` line at the live caret, replacing any selection. A paste that also carries plain text (spreadsheets, documents) pastes the text instead. The main window turns off Tauri's native file drop (`dragDropEnabled: false`) so the page receives dropped files; `main.tsx` stops a file dropped elsewhere from replacing the app. Chat leads, planners and root agents are handed the plans folder and merge agents the repo's git directory, so they read the image by that path. Reviewers keep their minimal grants (their worktree and the reviews folder, which `resume_roots` re-derives), so a Claude reviewer or team sub-builder asks to read the image, which Chat shows as an approval; Codex's sandboxes allow reading it. Send and Send anyway wait while an image is saving; a failed save shows an error and leaves the draft alone. The path is ordinary draft text, so queueing, restore and persistence need nothing extra.

Tool activity remains mirrored through `HookEvent.{tool,target,file_target}`, `status::Activity` and `types.ts::Activity`. Explicit file targets alone link to diffs or pulse map components; command previews and patch bodies are never paths. The newest 50 accepted tool events are retained per generation, merged by sequence in `activity.ts`, and scoped to the selected worktree. While its agent works, the latest block names the current step (`activity.ts` `activityLabel`: a verb and the command, file or query, files relative to the agent's folder) and, from two steps, the turn's retained steps (`turnSteps`) as grouped rows (`actionRows`: consecutive steps of one kind merge into "Explored 6 files (a, b, +4)", "Ran (git status -sb)", "Edited 2 files (…)"; the last row of a working turn reads as running). A turn of more than six rows keeps three at each end and folds the middle into "… N more actions (x reads, y edits, z commands: k failed)" (`condensedRows`), clicking it lists every retained step; a shorter turn with uncounted older steps shows "… N earlier actions (…)" above its rows. Those counts come from core's per-turn progress (`status::TurnProgress`: every accepted `PreToolUse` of an identified turn counted by `ActivityKind`, never capped, `PostToolUseFailure` counted as failed unless the user interrupted the tool (Claude `is_interrupt` ↔ `HookEvent.interrupt`), newest 20 turns, kept oldest first when a snapshot merges with live events (`hydrateProgress`; live events through `addProgress`) per generation, `TerminalEvent::Progress` and `Snapshot.progress`, protocol 34) minus the shown rows' steps, so steps older than the 50-step window still count. The agent's own plan (Claude `TodoWrite` `todos`, Codex `update_plan` `plan`, parsed in `agent_hooks::plan_steps`, at most 30 steps of 200 characters) shows below through the shared `PlanSteps` checklist (`components/PlanSteps.tsx`, wrapped by `ChatPlan` and also shown for the active planner in the Plan view via `latestPlan`): a `"done of total steps"` header with a progress bar, current step, wrapping step items, and shared SVG status markers (also used by Chat action rows: pulsing ring while running, filled dot when done). Whether Codex sends `update_plan` through its PreToolUse hook is unverified; without it, Codex shows rows and counts but no checklist. Agents tab cards show the plan summary on one line (`planSummary`) and the newest grouped rows (`agentSnippet`), and the details panel the same `ChatActions` as Chat (from one step, since it has no status line naming it). The latest Chat block reads steps and progress only while the agent's state is working, so a queued prompt's start never shows the finished turn's rows, plan or failures. Each `Progress` event carries its turn's whole plan, so the service's event ring counts it by the plan's size (`session::event_size`). Chat's Auto button keeps the existing Light settings, hook checks and ownership controls; Auto stages drive the flow. Chat offers no next-step buttons: the user asks the lead, while the Review view and Auto panel keep theirs (`simpleFlow.ts` prompt). This is a deliberate difference from the regular views: an Auto run waiting at its merge gate is approved from the Auto panel, since the lead never approves merges for the user.

`npm run smoke:simple` runs disposable fake agents through prompt, reply, plan, new worktree, Build, Review, Fix, conflict check and Merge while Chat stays open. It also checks drawer following, input waits and saved replies. See [Simple verification](../simple-verification.md) for checks requiring a real interactive desktop and provider.

Equal-time timeline items have deterministic ordering. A history boundary (`clearedSimple`) hides pre-boundary replies while keeping the underlying plan and Build eligibility.

Clearing visible history (a lead context reset's handoff, or merge cleanup below) goes through `clearedSimple`. `SimpleState.clearBoundary` retains a timestamp and per-session generation/sequence watermarks. `retainedWorkflow` contains text-free launch, prompt and workflow facts used by ownership, planning boundaries, merge routing and available actions. Restoration, bounded history, rendering, ingestion, reconciliation and draft handoff honor that boundary, so snapshots cannot replay removed text. Drafts, queued prompts, terminals, running agents and provider context, Auto, files and plans are preserved. Provider transcripts and terminal history remain accessible.

A successful merge into `main` automatically clears the source worktree's visible Chat history
using the same boundary. The global merge-cleanup watcher waits for confirmed Git integration
and a finished merge turn, including completed Auto runs. A persisted `chatCleared` marker keeps
polling and restart recovery from clearing later messages. Other projects and worktrees are
unaffected. Terminal sessions, provider conversations, drafts and the checkout remain intact.
The existing **Merge complete** confirmation still controls branch/worktree deletion and
returning the original checkout to the destination branch. Chat clears whether the merged
branch/worktree is kept or deleted. Merges into other destination branches leave Chat history intact.

The project folder's Chat also starts over when its checkout returns to `main` or `master` from another branch, whether merge cleanup switched it or someone ran `git switch` (`mainBranchReset.ts`). `SimpleState.branch` keeps the last-seen branch, so a switch made while the app was closed is noticed on the first worktree read after restoration. Detached heads, such as during a rebase, are ignored. The reset clears history with the boundary above and sets `workflowResetMs`. Unlike a plain clear, `thread`, `flow`, `pendingLaunch`, `planningStarted` and `stageModel` then ignore stage records, launches, finished Auto runs and review verdicts from before it, unless their agent is still running or replied after it (a reviewer running at the reset keeps the verdict it writes after it), so Chat and the Plan and Review views show Plan again. A finished Auto run is dropped. The persisted `branchReset` retries the rest until done: it empties `_worktree_main.md` once no main planner from before the reset is mid-turn, leaving a plan saved since the reset, stops the old branch's stage agents (`@task`, `@review`, `@merge`) that are idle at a prompt in the project folder, leaving the lead and its sub-builders, and gives the lead a fresh conversation, unless merge cleanup owns that: an unaborted merge of the same branch into `main` started since the previous reset. Merge cleanup only treats `main` as ending a task (`mergeEndsTask`), so in a `master` repo the return itself always resets the lead. A failed step backs off on a timer, from 2 seconds up to a minute, instead of retrying on every session update.

Deleting the work ends its chat. After **Delete worktree and branch**, **Return to `main` and delete
feature branch**, or the worktree picker's **Remove worktree** and **Forget only** succeed,
`chat::retire_task` removes the team with its checkpoint, saved context, messages and worktree lease,
and stops its unfinished rounds. The desktop closes and forgets the team's agent terminals, including
isolated sub-builders, whose worktrees stay because they can hold unintegrated commits. `forgetTeamChat`
resets the worktree's Chat log, workflow facts, draft and queued message. No replacement lead starts;
the next message launches one. A cleanup that fails with the worktree still in place changes none of
this, so it can be retried. Returning to `main` closes only the chat's stage agents; shared planners
and Map agents in that folder stay.

The lead uses `startMerge` to merge from Chat. If the source has uncommitted changes, the request returns their list so the lead can retry with that exact list for confirmation in Chat. The Review view offers **Commit and merge** with the same source checks. See [Worktrees](worktrees.md).

Plan, Build, Fix, Review and Merge launches share `lib/stageRecord.ts::recordStageLaunch`. The Plan and Review views use `lib/launchStage.ts`, and the lead, councils and Auto record their own starts. Planners started outside Chat's composer (the
Plan view, a terminal's Start, scan findings, a story's Plan in Full mode) go through
`recordPlannerStart`; a project draft has no worktree chat. Each logs an action entry in its worktree's
chat with its `origin` (`chat`, `manual`, `lead` or `auto`; older logs' `byLead` restores as `lead`,
and anything else without one as `chat`), plus the merge request and Auto run id. Review and merge
launches in the shown worktree become the Review view's current agent. Regular-view launches also retire the earlier stage and tell the worktree's lead; the lead's own stages and Auto's do neither, and
retiring never stops an agent Auto launched, even after its run ended. Build, Fix, Review and Merge
launches, the lead's stages and councils included, refuse while the worktree's Auto run is running
or waiting on you (`refuseWhileAutoRuns`; stop Auto or let it finish), since competing stages would
break it. A paused run hands the worktree back: Resume infers its stage from what was done meanwhile.
Planning, which touches no code, is never refused. A merge checks both its source and its destination worktree. Worktrees map to chats by
task, and git's main worktree is the project folder whatever its path. A restart records planning only when its planner actually started, and story planning
records the same way in Chat and Full mode. A recording failure never reports a started launch as
failed. The Review view never offers Auto's merge gate as its own Merge. Chat shows the worktree’s merge-gate error above the timeline. **Auto mode** opens the Auto panel for merge approval and run controls. A
worktree Patchbay has no task for (one created outside it) has no chat, so its reviews and merges run
unrecorded. Auto records
a launch only after confirming it still owns the run, and a failed record never fails the run.
`manualAfterAuto` ignores Auto's own entries.

Every stage already launches a fresh conversation, so finishing work retires agents rather than
clearing them. A finished turn alone proves nothing, because an agent may have stopped to ask a
question. After a review, fix or merge launch from the regular views, `stageRetire.ts` stops earlier build, fix and review agents logged in this worktree's chat.
It keeps any agent that is not in an authoritative `review` state, has a pending approval or queued
prompt, was prompted since that state, belongs to another chat, or is the lead, and does nothing
while Auto owns the worktree.
Stopped agents keep their conversations, so messaging one resumes it.

The task itself finishes on a confirmed merge into `main` (whether the worktree is kept or deleted;
`CleanupJob.task` captures the source task id before deletion), or when
an Auto run in place reaches `done`. A merge agent's finish is a passive notice, so it does not give
the lead a turn that would count as moving on. The cleanup choice is final immediately: `contextPending` on
the job, or `taskDoneAtMs` on the run, keeps retrying `completeTeamTask` across restarts. Its
`completeTask` control carries a stable `task-done-<id>`, recorded in `Team.finished.tasks`, so each
completion is decided once. For a worktree task, `completeTeamTask` sends `completeTask` with
`worktree` to the project team (while still completing any non-stopped legacy per-worktree team):
core settles an active `startMerge` for that worktree (queueing its passive `workflow-<id>`
confirmation note), moves that worktree's settled rounds, information requests and workflow requests
(including `newWorktree` Auto runs and their controls) created/run at or before `sinceMs` into
`Team.finished`, skips anything newer than `sinceMs`, and neither resets the project lead's
conversation nor checks `LEAD_BUSY_ELSEWHERE`. For the project folder's own task (or an older per-worktree team), a lead
that is busy, has had a turn since the merge or run finished, or has active rounds or open requests
keeps its conversation. Otherwise the completion queues a fresh
conversation or joins one already pending; without a lead session it clears the task at once.
Stopped teams stay stopped; paused teams keep the reset queued until **Continue work** or the user's next message. Once the
replacement is confirmed, the checkpoint's goal, decisions, remaining work and validation, the saved
context, plan copy and retained briefing are cleared. Waiting lead messages from finished work are
settled, and `Team.finished` keeps settled rounds and requests out of recovery text while durable
records retain them. A failed replacement changes nothing.

The composer subscribes to provider usage and the shared clock. Only after the person sends to its recipient while that recipient’s provider (`chat.ts` `recipientProvider`, which the limit notice reads too) has a spent window does it show every unexpired window at or above 100% for that provider; until then, the usage rail and notifications are the only places a spent window appears. A reset of every spent window clears the attempt, so a later exhaustion waits for another send, and changing the recipient to another provider hides the warnings. Before the first agent starts there is no recipient and no warning. Each warning names the provider, window, reset time and countdown. Warnings expire at reset and do not depend on notification preferences or Auto thresholds, and do not disable Send or terminal access. Missing data stays unknown.

### Chat history

A project keeps many saved chats, one open at a time, so it still has one lead. The **History** button in the Chat header (`ChatHistory.tsx`) replaces the conversation with the History view, as a maximized terminal does (`SimpleUi.history`, not saved; it closes a user-opened terminal drawer while keeping any active agent input drawer ready to return on close, and shows an attention bar when an agent needs input). It lists them newest first by title (the user's name, else `shortTitle` of the first message), with the open one marked: **New chat**, rename (✎) and delete (×, not the open one). Choosing another chat previews its saved transcript read-only (`savedItems`); **Continue this chat** opens it. ← or Escape goes back from a preview to the list, then to the conversation. Chats never change while the lead's replacement is pending or an action is in flight, and not before a team exists. Worktrees, open sub-builders, assignments, held requests, Auto runs and workflow facts belong to the project, not a chat: the open chat's lead reports on open work and unread results, while starting a **New chat**, **Clear lead context**, or **Switch lead** archives settled rounds and requests to `Team.finished` and clears the checkpoint, saved plan copy, saved conversation and retained briefing (the plan file stays on disk). A reopened chat keeps its fallback transcript when its provider conversation is unavailable. Regular views have no conversation, so Chat history exists only in Chat.

`lib/chatHistory.ts` owns the saved document (`SavedChat`: id, optional title, times, the lead that last held it with its provider conversation, its prompts and lead replies bounded by `boundedSimpleLog` and prompt text caps, its task results, and `archivedFor` marks: every delivered task result as `task:<id>`, never dropped and derived from saved `files` entries when missing, plus the last 64 handoff and clear marks). Core stores it whole per project (`chat_history.rs`, `chat_history_read`/`chat_history_write`), beside `orchestration.json`. `chat_history_read` returns `{ document, revision }` (the SHA-256 hex digest of the stored bytes, or empty when absent), and `chat_history_write` takes `chats.lock` and writes only when the stored revision still matches; `updateChats` re-reads and reapplies `change` up to five times on a mismatch before rejecting. At most `CHAT_LIMIT` (30) chats are kept. To stay under core's 8 MiB cap, `withinDocumentLimit` first cuts saved task reports to 256-character excerpts (`shortened`) one chat at a time, least recently used first and the active one last; `savedItems` shows their full text from the run's job, or the excerpt without it. Only then are more chats dropped; the least recently used goes first, never the one opening, empty chats are never saved, and an unreadable or newer-version file refuses writes instead of wiping stored history. `SimpleState.chatId` names the open chat (restored by `restoredSimple`). Its saved messages show read-only above the live conversation (`savedItems`, prefixed with `SAVED_ITEM_PREFIX` so `ChatModeTimeline` never attaches live status to them); they never return to `SimpleState.log`, whose clear boundary and workflow facts the regular views read.

Every clear of the project folder's conversation saves it first (`archiveChat`, the visible prompts, lead replies and task results from `liveEntries`, idempotent per mark across all chats):

- `applyTeamHandoff` (serialized per team, re-reading store state after awaiting the save), for Clear lead context, `/clear`, **New chat**, opening a chat, Switch lead and task completion, saves with `Handoff.previous` (the lead before the replacement, captured before reconcile overwrites `team.lead`). Because the backend already replaced the lead, a failed save reports a warning toast and history-menu alert without wedging the handoff. Afterwards `chatId` is the opened chat (`Handoff.chat`) or a new id.
- A return to main (`mainBranchReset.ts`) and a merge into `main` from the project folder (`mergeCleanup.ts` `completeMergeChat`) save through `saveProjectChat`, best effort: a failed save shows the same toast and alert, and finishing a branch never waits on Chat history.

Clear lead context runs immediately without a confirmation dialog (recoverable because the cleared chat is archived to History) and surfaces a **"Context cleared — Reopen previous chat"** undo row in `ChatStatusTray` that calls `openSavedChat`. Opening a saved chat (`openSavedChat`) sends `Control::OpenChat`: a durable replacement like Clear lead context (`clearHistory`, `chat`), resuming the chat's provider conversation (`Reset.conversation`) in the slot that held it, or the current lead's slot when the provider matches; with neither it starts fresh. `replace_lead` sends `Request::ResumeConversation` (protocol 33), which validates interactive-agent eligibility and credentials before stopping the slot's current generation and resumes the given conversation unpinned (capture follows a renamed conversation), recording `Reset.resumed` from `ChatResume::Resumed`; missing provider history is refused before the request id is recorded, so `replace_lead` falls back to `ResetConversation` under the same id. `savedContext` (the chat's last 20 messages) becomes the team's saved conversation when a switch is queued, is left untouched by `continue_lead` while a `clear_history` reset is pending, and is cleared in `reconcile` when the conversation resumed or a fresh chat started—so only a fresh fallback receives it. Unlike a clear, switching chats keeps held requests and defers `CompleteTask`. The handoff line says whether the chat's own conversation resumed. `resolveChat` loads saved history when the cache is empty so `continuationContext` puts the open chat's saved messages first even after a restart.

Chat history (`ChatHistory.tsx`) also shows unread badges (`SavedChat.unread`: count and last time) as a dot on the History button and a count on each chat row when a background quick-task result lands in a non-open chat; opening the chat clears its badge. Pressing `Cmd/Ctrl+K` in Chat (outside terminals and open dialogs) opens the History view (or leaves a preview) focused on a type-to-filter list (`ArrowUp`/`ArrowDown` + `Enter` previews the selected chat; its **Continue this chat** button takes focus, so a second `Enter` opens it through `openSavedChat`, respecting the same disabled states).

### Quick tasks

Chat reads archived task rounds after the first coordination poll and carries settled rounds
forward when they leave the active list. `taskRuns` combines them for result cards, saved
history and Task labels, preferring active copies. When a running or paused round disappears,
its task identities remain available during the archive read. The archived round replaces that
temporary copy and supplies the final result. Retry and scheduling use active runs only.

One-off jobs that aren't feature work — code questions, screenshots, clips, PDFs, spreadsheets and exports — go through `WorkflowAction::StartTask`, without stages, planning, review or a checkpoint. This is **Chat-only by design**: regular views have no persistent lead.

An explicit request to run a task, or to do something in a separate worktree, also goes to `startTask`, code changes included, with no story proposal or stages. For a separate worktree the lead requests `createWorktree` first and passes the returned id as `worktree`. Requests that name a stage (plan, build, review, fix, merge, Auto) still use it, and board items go through `startAuto` or `startPlan` to keep their story link. The lead checks for agents already changing code in an existing worktree first, since tasks skip the scope checks below. Afterwards it offers a review or merge against the worktree's base without starting either.

- **Gating exemption and preset:** `startTask` delegates a shared assignment with `ResultKind::Task`, exempt from `sub_builders_enabled` (Sub-builders off by default), the team concurrency limit, shared code-scope reservations, and checkpoint requirements. It runs in the project folder or the worktree named by `settings.worktree`. `driveLeadRequests` picks `settings.preset`, else the global **Quick tasks** role (`agentRoles.task` in Settings → Agent roles, excluded from Auto stages), else the lead's own preset, checked with `requireTeamPreset`. `chatIdentity` labels these agents **Task** (`roleKey: 'task'`) from the saved `task` job alone, so the label holds after they finish, a restart or a lead reset, and before the team loads. Chat (the tray's waiting assignments included), the Agents canvas, Build tiles, notifications, the Sessions panel and the worktree picker's issue chips all use it, since their launch scope alone reads Sub-builder. They appear in the Agents canvas lane of their worktree and ask questions/approvals through Chat's existing `askers` chips.
- **Outputs folder and reporting:** Core creates `<git-common-dir>/patchbay/outputs/<request-id>/` (`orchestration::outputs_dir`), sets `PATCHBAY_OUTPUTS` in the task worker's environment, and grants it via `--add-dir` (plus `existing_outputs_root` on resume) so generated files never dirty the repo. Task workers receive a dedicated task briefing (including iOS simulator `xcrun simctl io booted screenshot|recordVideo` hints) and finish via `agent team-report --summary <text> [--output <path>]...`. Core validates every `--output` as an existing regular absolute file (rejecting missing or invalid paths) and records `Job.outputs` and `Job.reported_ms`.
- **Task responses:** Completed tasks with outputs or a text-only summary appear as one chronological reply per task, independent of the lead’s relay. `leadThread.ts` places the `files` item at `reportedMs` and respects `clearBoundary`. It splits live and saved lead groups at task report times so later turns stay below the output, including on timestamp ties. History also orders task reports before simultaneous prompts and replies before grouping turns. `ChatModeTimeline.tsx` includes it in `useChatFollow` reply markers and `data-chat-entry` anchors. Saved chats keep paths and summary only, and may shorten the summary (see [Chat history](#chat-history)). Live Chat and History use `ChatFiles.tsx` (wrapped in `ChatMediaProvider`) to show the summary once and the files in reported order. Markdown uses the ordinary reply renderer, plain text wraps, and CSV, JSON and logs use monospace. Text beyond 40 lines or 4,000 characters expands in place. Two or more consecutive available media outputs (images, videos, PDFs) bundle into a compact grid (`groupOutputFiles`) supporting `←`/`→`/`Home`/`End` navigation inline; opening any image, video, or PDF opens a shared lightbox (`ChatMediaLightbox`) with `←`/`→`/`Home`/`End` and Previous/Next navigation across every media output in the chat. Other files appear as filename links. Each file’s disclosure offers Copy path and, for available files, Open, Reveal and macOS Quick Look.
- **Output validation and asset scope:** `chat_output_files(projectId, paths)` checks canonical paths against trusted roots, task worktrees, the outputs folder and persisted `Job.outputs`. It verifies image signatures, returns complete text up to 64 KiB and grants only validated files to the initially empty asset protocol scope. Oversized text falls back to a file link. Quick Look remains restricted to previously allowed paths.
- **Cross-chat routing:** Completed task results go to the `chatId` that asked. If that chat is open, they show in the timeline; otherwise `routeCompletedTaskResults` appends their paths and summary to that `SavedChat` (`appendTaskResultToChat`) and increments `SavedChat.unread`, once per task however often the poll offers it. A failed save is retried on the next poll and shows one warning toast plus the History alert until the message changes or a write succeeds. Reads never clear it. A conversation cleared without being saved has its own alert (`ChatHistoryErrors.lostChat`), shown ahead of the others until a later conversation is saved. A toast about a project that isn’t in front names it. Meanwhile the lead's instructions tell it to mention the completion in one line.

### Models

The lead launches with Chat's own model for its preset and Sub-builders and quick tasks with their role's ([Models per role](views-and-auto.md#models-per-role)). `syncTeamCatalog` sends the choices with the roles, and core stores them as `Team.agent_models` and applies them as it creates each round and, when a choice changes, to assignments not launched yet, so the lead never picks models. A running lead keeps its model, New chat and recovery included, until it is picked again in the lead picker: choosing the current preset restarts it when the saved model differs, after the usual confirmation.

### Usage limits

When a reset is known, Chat and the regular views offer **Wake and resume**, **Resume without
waking** and **Stay paused**. A scheduled resume prompts the existing conversation, restores
an exited one or retries the original job. A manual stop cancels it. A resumed stage tells
the lead which session continued. The driver reports uncertain prompt delivery for manual
follow-up. An agent added by hand can resume its own conversation even without a backup.

`AgentReport.limitStoppedMs` records a turn ended by a usage limit: Codex's `task_complete` with
`usage_limit_exceeded` (read by `agent_context::CodexReader`, accepted only at or after the current
turn's prompt), Claude's `StopFailure` with `rate_limit` or `billing_error`, or Antigravity's
`Stop` error classified as `rate_limit` or `billing_error`. Non-bootstrap `StopFailure` turns also
preserve `AgentReport.message` and emit a `Reply { failed: true }` so failed turns stay visible in
the timeline (and surface as "Turn failed" in `terminalStatus`). The next turn clears it. The agent
reads Idle, and lead replacement stays allowed (including when a `ChatStartup::Pending` bootstrap
turn fails with an error, limit, or model rejection: `chat::bootstrap_failed` ↔ `chat.ts::bootstrapFailed`). Coordination is held
(`chat::limit_held`) for 15 minutes and for as long as the subscription has a spent window, then
retries, so a brief rate limit does not stall a team. OpenRouter profiles and local models
(`PATCHBAY_LOCAL_MODEL`) spend no subscription window, so only the 15-minute hold applies to them. Held messages never hold the user's prompt, which
can start the next turn at any time. A queued prompt waits for **Send now** or Send. `ChatLimitNotice`
names the reset and offers **Continue with** each other preset. It and **Retry with…** disable presets
whose own subscription is exhausted. Backups come first, in the order and with the models of the [backup policy](scheduler.md#backup-agents). A limited sub-builder fails with that
reason, and **Retry with…** reruns its assignment on another agent while keeping the lead's requested
`preset` for idempotent delegation.

`lib/limitSwitch.ts` covers the lead and every stage agent Auto doesn't own, whether started from Chat, the regular views or the lead. `limitedWork` finds them through the worktree's stage log and provider jobs; an agent added by hand has no recorded task, so it is never offered a backup, and neither is a stage another has followed. `useLimitedWork` feeds the same notice to Chat's tray (all worktrees) and Plan, Implementation and Review (the active one). `continueStage` stops the old agent, then starts the stage through its usual launch function with `takeover` (matched model and `Continuation`). A review replacement keeps its lane and round; a stopped reviewer of an earlier round (`SimpleEntry.round`), or one recorded without a round, is superseded like any other stage. A council member has no timeline entry, so `councilEntry` reads what it was asked from its run; `members[].replacing` names the stopped launch until a backup runs, and a cancelled review (`councilRun.cancelled`) offers none. Members not yet launched are excluded as backups. Presets chosen for reviewers beside it are reserved (`useLimits.reserved`) until they run, so two that stop together get different backups. A merge replacement (also Auto's) takes the checkouts as the stopped agent left them: `merges::prepare` accepts its commit of the confirmed source changes, its edits and its unfinished merge of the same source commit, and refuses any other operation or a confirmed edit that became a deletion. It is also refused while Auto runs in the destination. A planner that saved its plan after it was last asked for something is done, like a reviewer with findings or a finished merge. A planner started by hand is replaced only when Chat's log holds every prompt it was given (`plannerPrompts`): its status report has only the start of the latest one. That request is recorded as the new launch's `goal`, so a second backup gets it too. One started with a goal or story also passes on Chat's later prompts. Any planner last prompted in its terminal is left to the user, even if it saved a plan.

A team's failed job has its own tray row; other limited provider jobs (scans, coordinated builds without a team) use the limit notice. **Retry with…** in Chat and on the Agents canvas goes through `retryJobOnAgent`: a job stopped at its limit is handed over by `continueStage`, with the policy's backups listed first, and any other failure uses `retryOnAgent`. Both rows, and the recipient's, show why a switch failed.

In `auto` mode `followLimits`, in the main window, answers each stop once (`limitKey`: session, generation, stop time). It checks again after reading usage and sign-in that automatic mode is still on and the stop is unanswered, and `switchWork` checks again before and after it stops the agent. Stops from before the app started only ask. So does one whose agent the user stopped, also while it waited for its reset, and a job they stopped or discarded is only handed over when they retry it, also when stopping it ended its team's round. Only a running agent waits for its reset; one that exited goes to a backup. `finishWait` reads usage again first: a reset moved within `waitMinutes` extends the wait, and a later one is judged as a new stop. After the reset prompt the stop stays pending until the agent's next turn clears its mark; without one in 30 seconds the user decides. `settleLeadStage` waits while a switch is possible; afterwards the lead's request points at the new session. Otherwise the request fails, naming the limit, and tells the lead not to start its own replacement. The lead's reviews and councils replace their own members (`council.ts`, `reviewerBackup`): the stop stays busy until the backup's launch is saved, which records the switch, or fails to start, which leaves it to the user. Turning automatic mode off cancels the backup policy's temporary waits and preserves explicit resume choices. `switchPending`, which `settleLeadStage` uses, also requires that `limitedWork` still covers the stage. A replaced lead takes the coordination handoff, and the user sends their last message again.

### Persistent lead and coordinated sub-builders

`reviewGate.ts` `reviewBase` supplies Chat's changes reader with the same base as Review: a valid
saved review choice takes precedence; otherwise the default merge destination branch is used even
without a checkout, followed by the available task/review defaults. Reviews Chat's next-step
prompt and the lead start put the default merge destination first, ahead of the saved choice, so
the review they start can clear the merge they lead to. Destination
checkout metadata is needed separately for conflict checks and direct merges, never for choosing
the review base. Finding selections made during a comparison reload resolve through
`changeNav::resolveChangeSelection` when files arrive, preserving explicit component choices and
the requested line.

Chat root launches retain `SessionSpec.purpose = chat` (`ordinary` is the legacy default).
`context::chat_session_spec` supplies a dedicated persistent-lead briefing: saved plans,
assignments and conversation context are reference material until the user asks for work.
Ordinary implementation/planning launches keep their existing handoff behavior. Restarts,
resumes and conversation resets retain the launch purpose.

The briefing ends with `## Lead role` (`chat::LEAD_ROLE_HEADING`): `chat::lead_instructions`, the
structured coordination instructions. When Antigravity's `SessionStart` hook truncates a briefing
above `ANTIGRAVITY_BRIEFING_LIMIT` (256 KiB), it reserves space for `## Lead role` at the end and
`context::decorate_agent` leaves `briefing_inlined` false so recovery still knows the full briefing
was not inlined. A handoff repeats them only for a lead whose standing
instructions lack them. Core checks for `LEAD_ROLE_HEADING` and `LEAD_CONTRACT_MARKER`
("This role replaces any earlier role instructions or mode notes in this conversation.").
The session summary carries this result in `leadRoleBriefed`. For a full record, `chat::role_briefed` requires `SessionSpec::briefing_inlined`, which the
launch sets only when it injected the briefing's full text. An adopted conversation, an older
briefing, a Codex or Antigravity briefing too long to inline, and a command
Patchbay could not decorate (shell operators or `--`, a wrapper or local-model launcher, an
unsupported Codex subcommand) all get the full role; a lead briefed with its role gets a one-line
pointer instead. A replacement lead's briefing carries the role, a note and (for forgotten-lead
recovery, not Switch lead) any non-empty checkpoint fields at launch, for input that reaches it
first; its full handoff arrives with its first message, current when delivered, omitting empty
sections. A lead delivery puts a pending handoff ahead of the messages that piled up during
the replacement.
A forgotten lead is rebuilt by the next message (`continue_lead`), from the saved preset under a
`chat-recovery-` terminal, even while work is paused. Clear lead context, New chat and opening a
chat still queue for it, and picking another agent takes over a change waiting that way, or one
whose launch failed without leaving a session. A pick launches even while work is paused. Until a
lead exists, the team's work under way still settles but nothing new starts
(`awaitsForgottenLead`). The next message also runs a new conversation that paused or stopped work
holds for a retained lead, once that lead has exited or has no turn to protect (`continue_lead`,
mirrored by `chat.ts` `awaitsMessage`): the composer stays usable, the status tray says what the
message will do, and the team stays paused. A busy lead is never interrupted. Starting a new chat
or opening a saved chat returns any queued prompt to the draft, and sending while a held replacement
waits bypasses the queue. A lead resumed by hand while its replacement is queued or failed keeps
that replacement (`reconcile` adopts its generation). Closing the lead's tile keeps its record and is saved with the run it
showed (`SimpleState.closedLeads`), so reconcile leaves that tile closed until the lead runs again;
a lead that exits by itself keeps its tile and output.

The lead answers questions directly, reads project files and runs read-only commands. It delegates
changes to `startTask` or, when enabled, code sub-builders, then checks the result. If delegation
fails, it explains the blocker. The role instructs the lead never to edit project files. Regular
views have no persistent lead.

For an explicitly grouped Auto run the lead sends one `startAuto` with `stories`, an ordered nonempty array of distinct story IDs, and an existing or new worktree. The singular `story` still supports parents. Only one form may be supplied. Imported content anywhere in the selection restricts autonomy and requires merge approval. The launch and follow records retain the group while the request has one outcome. Worktree summaries expose all linked `stories` plus the first `story`.

The empty Chat offers a draft starter for queuing Auto runs. On request the lead starts a plan,
a stage or Auto runs covering plan, build, review and merge. It starts named board stories by their
own `story` id with `newWorktree: true` in the order given, and uses the backlog rule (`next`) only
when asked to work through the board. For other queued items it requests `createWorktree` per item
and passes the id as `worktree`, `goal`, `background: true`, `resumeOnUsageReset: true`, and
`merge.destinationBranch` set to the returned `base` when it is a local branch (not `HEAD`) to
`startAuto`. `leadAuto.ts`'s `prepare` defaults `background: true` whenever the target worktree is
off screen and `background` is omitted (overriding an earlier run's `background: false`, while
preserving an explicit `background: false`), and defaults `resumeOnUsageReset: true` when no earlier
run exists and the run is off screen or backgrounded (unless explicitly set or imported from a
tracker). Existing-worktree `startAuto` launches run detached from the project poll, like story
`newWorktree` launches, so waiting for worktree setup never blocks polling; the request saves
`starting: true` and a pre-allocated `plannedRunId` before starting (and new-worktree launches also
save `plannedRunId`) so restarts retry or adopt only the run this request started, never a
user-started run. Busy-worktree start errors move an unstarted `startAuto` request from `running`
back to `waiting` in core for retry (or holding when work pauses) with bounded messages and
merge-agent guidance via the shared `requestFailure` helper.
`pauseAuto`, `stopAuto` and `resumeAuto` acting on a start that has not settled yet record
`pendingControl` on the request under a per-request lock shared with `launch` and `settleLeadAuto`
(re-reading the latest request instead of overwriting stale JSON or stripping `pendingControl` on
transient read failures) so `launch` (and restart recovery) cancels or pauses it instead of
starting it anyway. By default it runs up to three at once and starts
another when one settles. After a user pause or stop it asks before starting more. The lead omits `merge.mode` to follow the user's local
Auto setting (approval by default), or requests `ask` for a specific run. It cannot request
automatic merging, inherit it from a previous run or approve a waiting merge. Direct
`startMerge` still requires separate consent.

Reconciliation retires pending legacy `mode-*` notes. An older lead receives the current role
through recovery or a passive `role-update-*` note. A saved `workflow: true` forces one update
even with a current briefing because the conversation may still contain an old mode instruction;
recovery delivers the full role in the handoff (even in an uncompacted conversation with unchanged
open work) without queuing a duplicate `role-update-*` note, and reconciliation checks for any
undelivered (`Pending`, `Sending` or `Uncertain`) `role-update-*` note or full-role handoff before
queuing another. `retired_workflow` stays set until `record_lead_deliveries` confirms delivery of a
message carrying `LEAD_CONTRACT_MARKER`, so repeated recoveries before the user's next message
keep the role update intact. Core then omits the flag on save. Old workspace settings are ignored
and backups drop the key.

The lead reads `team.autoWorktreeCleanup` from the catalog, changes it with `setWorktreeCleanup`
only on request and hears each cleanup decision in a passive note (see [Worktrees](worktrees.md)).
When enabled, the lead leaves cleanup after `startMerge` to Patchbay without asking for deletion approval.

A new lead launched with the current role, without an
earlier goal and not adopted paused, starts with `recovery: false`, so the user's first message is
its first turn; adopted conversations, older briefings and every restart, resume, compaction or
replacement still receive the handoff. The team's retained `originalBriefing` ends before the role.

Before starting or reconnecting a lead, the composer and status tray share
`useComposerProviders`. Send waits for provider inference and the hook check. If launch succeeds
but refreshing the session list fails, Chat keeps the terminal and selection for recovery.

Session protocol 24 bootstraps each Codex chat process with one internal CLI prompt requesting
only “Ready”, without tools, edits, commits or delegation. The stored launch and resume commands
exclude that prompt; the PTY appends it once per process, including resumed and reset conversations.
Antigravity chat processes take the same prompt after `-i`, since Antigravity reports nothing until
its first prompt and a resumed conversation sends no `SessionStart`.
A new OpenCode chat process takes it through `--prompt`. OpenCode ignores `--prompt` with `--session`,
so a resumed one has no bootstrap and becomes ready from its plugin's `resume` report. `status::InputWait`
holds that report until the terminal shows its prompt's cursor (10 seconds at most), because OpenCode
drops text typed while it loads.
Claude and Muse chat leads need no bootstrap (Muse emits `SessionStart` on startup in echo captures; verify interactively once signed in). Codex, Antigravity and new OpenCode processes start with generation-bound
`chatStartup: pending`; only an accepted successful `Stop` from one of them with a current turn identity
changes it to `ready`.
Stale hooks, status files, interrupts and process exit cannot establish readiness. The bootstrap
reply stays in the terminal and is suppressed from Chat reply history. Snapshots and started/status
events carry readiness to the UI. Composer readiness, forced sends, coordinator delivery and the
session service's final prompt gate all wait for startup to finish. The 30-second composer timeout
reports that readiness could not be confirmed and leaves the user's message unsent.

Protocol 38 retains failed turn messages. A startup failure appears even in an empty Chat,
in terminal status and on the Agents canvas. A usage limit without a provider message gets a
fallback explanation. The timeline omits the timestamp if neither the report nor the session
has one. Later failed turns remain visible in saved chats, but `savedContext` excludes them
when reconstructing lead dialogue without a provider conversation.

Antigravity tracks parallel commands and writes by tool call ID. Inferring an approval from
terminal silence leaves the outstanding calls intact. A tool completion clears its own wait,
and a completion without an ID clears only an anonymous wait.

Protocol 25 promotes retained legacy leads to the Chat launch purpose when Chat resumes them
or reconstructs a conversation after missing history. Both paths run the same startup exchange;
ordinary session resumes keep their original purpose. A running legacy lead without readiness
must be stopped once, then reconnected by sending again. Its saved history remains available.

Chat, Agents and both live and finished Build tiles share `chatRoleKey` and `ROLE_LABELS`.
The lead appears as Lead. Messaging adds a team scope without changing an agent's launch role,
including Planner, Reviewer, Builder and Merge, even when a merge session is reused.
Worker assignments and worker sessions read as Sub-builder unless a quick task job identifies
them as Task. Jobs match within the project by session ID or, when absent, by the request ID
recorded as the worker terminal ID. Headers, the drawer and the composer use `chatIdentity`'s
`title` (role · provider · preset), omitting a preset named after its provider. Opening a
Sub-builder terminal changes the drawer identity while the composer continues to address its recipient.
Build view terminal tiles share those role labels and include the component name when available; when `chatRoleKey` returns `agent` for a non-chat session, `tileLabel` (`taskTerminals.ts`) falls back to `sessionRole` so `Dependencies`, `Stack`, `Scan` and `Extension` keep their specific labels.

The project folder has the one persistent chat team. Its saved `selectedAgent` becomes its lead when
coordination is initialized; existing conversations migrate paused, preserving their history and
recipient without launching sub-builders. **Switch lead** queues an explicit durable provider-conversation
replacement that stops the current lead at once, even mid-turn (after an inline confirmation) or
while work is paused; a queued prompt for that lead returns as a draft. Without a team (coordination couldn't start, or waits for a project-folder Auto run) it starts a fresh agent of the chosen preset as the recipient instead, like a first start. The picker and composer call the conversation's partner the lead, and another agent picked to talk to an agent; the lead popover notes that switching also starts a fresh conversation while sub-builders keep running. **Clear lead context** runs immediately without a dialog, archiving the chat to History and showing an undo tray row to reopen it, while resetting provider context and replacing visible
history with a concise handoff. On confirmation, **New chat**, **Clear lead context** (`/clear`)
and **Switch lead** move settled rounds, information requests and workflow requests to `Team.finished`
and clear the checkpoint, saved plan copy, saved conversation and retained briefing (which
`retain_briefing` never refills afterwards); open work (running, unintegrated, unanswered) and
pending unread messages stay, and held requests follow the existing `drop_held` behavior. Unless rounds or requests are active,
the replacement's handoff is passive, like every recovery handoff (`deliver_at`): it travels with the user's next message
and starts no turn. Pending send/workflow actions and an existing reset
disable clearing. Failed replacement preserves history. Typing `/` at the
start of an empty composer lists its commands (`simpleComposer.ts` `COMPOSER_COMMANDS`); picking one
runs it. `/clear` is offered only while the lead is selected and triggers the same immediate clear;
nothing is typed into the lead's terminal. Typed to any other agent, it is refused rather than
passed to that agent's provider: open its terminal to clear it there. `/compact` (optionally with
summary instructions) compacts only the lead once a team exists (before one, the running
recipient), only a Claude one, since Codex reports no compaction, and is offered only at a ready
prompt. A command error shows only its message, never Agent settings or Retry connection, and
`/clear` followed by text is refused rather than reaching the provider. It is sent trimmed, never queued or sent with Send now (it waits for a ready prompt and
an empty queue, so it never merges with other messages), and without the lead notes a prompt would
carry (the provider would read them as instructions). Its `Submission.compact` returns the prompt
once a compaction reported after it finishes, after `COMPACT_SETTLE_MS` with none under way (Claude
reports none for a failed or empty one), or after `COMPACT_MAX_MS` with one still under way (an
interrupted one reports no end).

`orchestration::chat` stores teams alongside provider runs in the private task store, independently
of `SimpleState`. A team owns a worktree, logical lead, session generation and observed provider
conversation, checkpoint, sub-builder presets, limit, rounds, message sequence and reset journal.
Chat-owned implementation rounds attach that lead as their coordinator; they never launch a second
coordinator. Sub-builders use the existing task worktree preparation and integration journal. Assignments
explicitly choose `resultKind: report | code`. A report completes through `team-report`; code needs
a clean committed HEAD submitted with `team-result`, serial integration and a fresh checkpoint
before `team-finish`. A process exit or final reply alone is never success. Report worktrees inspect
the recorded committed baseline even when the target contains local changes. Code delegation
refuses dirty targets without committing or stashing user changes. Dependencies wait for submitted
reports or integrated code, and launch reservations enforce the team-wide sub-builder limit (default two,
excluding the lead).
Retrying a round ID requires the same execution mode (shared or isolated) and target worktree.
Changing either requires a new round ID.

The authenticated `agent team*` CLI derives membership from persisted session and task identities,
including isolated sub-builder tasks. Session protocol 21 returns the authenticated process generation;
reused command capabilities rotate on resume so a superseded process cannot act through a new
incarnation in the same session slot. The current lead generation owns delegation, checkpointing,
integration and finishing. Sub-builders can submit only their assignment and message only their lead.
The lead routes dependencies between sub-builders. The desktop's typed team commands expose pause,
resume, stop, retry, sub-builder settings, new-lead selection, side messages and explicit delivery recovery.
Auto, chat and manual provider runs share exclusive target ownership; stopping a team releases its
target without deleting results or worktrees.
The Agents tab shows the team's work status, per-card and per-lane Stop controls (`stopAgents.ts`), **Stop team…** (with confirmation), **Continue** when paused or stopped (Chat's tray offers it too for a stopped team), and **Agent settings**; retry uses the failed or stopped assignment's inline action. Manual plan handoffs cannot
adopt chat-owned coordinators.
Stopping an active assignment from its card or lane runs `Control::Cancel` (`chat.rs`, worker termination in `src-tauri/src/chat_teams.rs`): it marks the assignment failed, `discarded` and `stopped`, cascades to pending dependents, settles the round once nothing else is active (`give_up_dependents`, shared with an agent the lead closes), and tells the lead passively (`"Stopped by you"`). An `integrating` assignment can't be stopped, since its merge may have landed or stopped on a conflict, so its card offers no Stop. A lane stop stops every card even when one fails, then reports each failure; stopping Auto marks only its agents still running. Stopped assignments stay visible on the canvas showing **Stopped** with **Retry work** (which reopens a settled round unless the team is stopped; `ensure_retry_allowed` refuses a dependent until its given-up dependency is retried, and reopening once Auto or another round holds the worktree) and **Dismiss** in details; non-job sessions stopped from the canvas also remain visible via `useStoppedCards` until dismissed or restarted.
If a failed assignment blocks Continue work, the refusal names it, **Open retry** focuses its retry
button or opens Agents while that assignment's worktree is active, and **Discard job** gives up on it
(`Control::Discard`, also in the alert's menu and the assignment's details). Discarding marks
only that assignment (`Job.discarded`), stops its agent once the discard is saved, keeps its session,
worktree and commits, and tells the lead passively. Other failed assignments in the round still need a
Retry or Discard; once none does and nothing is under way, the round stops (`settle_round`) and holds
back neither Continue work nor Auto. It is refused, with the agent left running, while other
assignments in the round are unfinished: retry, or use Stop work. Messages still queued for a discarded
assignment are no longer delivered, new ones are refused, and a result it submits late is kept and told
to the lead passively, since it can't be integrated. Assignments given up on (discarded, closed, or failed
in a stopped round) are no longer shown or counted (`useTeamWork`); one whose session still runs shows as
an ordinary agent. Dismiss only hides a card and never unblocks work.
A Build, Review, Fix or Merge the user starts from Navigation's stage buttons is told to the lead once
(`chatTeams.ts` `noteLead` → `Control::Note`, a `patchbay` inbox message keyed by the launch's
request), so the lead neither repeats that work nor ignores its result. The note and the finish
notice of the sessions it names (`Team.noted_agents`) are `passive` messages: `deliver` never starts
a lead turn for them, since the Auto panel and views already report that work, and sends them with the lead's
next coordination batch, or after the user's own words in their next prompt to the lead
(`sendToSession` appends `leadNotes` and settles them with `Control::NotesDelivered`).
`leadDeliveryPending` ignores them so they never hold the user's prompt. Noted work that exits, or stops a turn after the note (`noted_since`), before any reconcile pass saw it working is settled passively too, so the session's later work wakes the lead again.

`watchProviderRuns` continues to refresh and drive all open projects while Chat is unmounted or a
different worktree is selected. Core reserves each delivery before transport and batches pending
messages in sequence at a hook-confirmed ready prompt. It checks session generation, approval state,
authority and the last delivered ready turn. It never forces an automated message. A lost submission
reply stays uncertain until explicitly marked delivered or retried. Explicit results, failures and native input
waits notify the lead. Sub-builder conversations remain available through Sessions; Chat shows one lead
conversation. Failed and input-waiting sub-builders, coordination errors and unconfirmed deliveries raise
alert lines above the composer with their recovery actions (Retry work and Agent settings, View sub-builder
terminal, Mark delivered or Retry delivery). A failed lead workflow request is not an alert: its result is
written for the lead, which receives it and reports it. Only an `uncertain` request, whose start was never
confirmed, raises a fixed notice with Open Sessions.

**Agents** sits beside Map / Stories in Navigation and beside Map / Stories / Changes in Chat, and shows every worktree's agents (see One lead per project)
(`AgentCanvas` has its own React Flow store and preserves the map's viewport).
`chatAgents.ts` `chatAgentCards` lists the team's undismissed
assignments and every other running agent of this chat. `assignmentRecord` (`displayJob` in
`chatIdentity.ts`) matches a job to a session in the same project by `sessionId` when recorded, or
else by `requestId` against a `WORKER_SCOPE` record's `terminalId` regardless of `job.state`. The
assignment keeps its card and role and shows Starting once the session runs. The recorded session ID
takes precedence as soon as the run refreshes.
`agentSnippet` picks each card's line (input
wait, failure, recent steps, summary, instructions, last reply) and `agentLayout` places the lead at
the top left. Worktree columns start directly below it and extend right in one row. Each column
reserves room for a spine so stacking agents leaves the other columns in place. On mount,
`laneOrder` puts the project folder first, then other worktrees in order of appearance. New columns
append on the right until the canvas unmounts. Empty columns close up and returning worktrees
append again. Agents in each lane stack in workflow order (planner,
builder, sub-builders, reviewer, merge, other agents, finished work last). An agent's lane comes from
`attention.ts` `recordWorktree`: reviewers and merge agents are placed by the folder they run in, so a
merge agent sits under its destination. `agentViewport` anchors the graph at
full zoom in the graph area below the tabs, toolbar and notices. The header stays outside React Flow and wraps the tabs below the controls when space is tight. A fixed left inset keeps the first
column and its spine clear of the zoom controls at full size and when fitted. Pan right or down to reach extra columns
or tall stacks, or use **Fit View** (`agentFitToggle`): it zooms out as far as `AGENT_MIN_ZOOM` to
show every card with the lead still at the top left, and a second click returns to the anchor.
While Agents is open, a new card triggers the same fit even after a pan or with details open.
The fit leaves room for the details panel and canvas insets, while the minimap dodges or hides via `agentMinimapOffset`. Attaching a session to a job, changing status,
moving lanes and removing cards do not trigger a fit. Keyboard focus on a card outside the canvas
insets, or behind the open details, pans just far enough to show
it (`agentReveal`) and, like a manual pan, stops automatic framing. The lead is joined to each agent whose work
it started (`leadStageRun.ts` `leadLaunches`: its assignments, adopted sessions, stage and review
agents, and the workflow agents of worktrees its Auto runs work in). A reviewer is linked by its
session's newest recorded launch instead (`leadReview`: council members, and the `review` entries in
the worktrees' chat logs, whose `autoRunId` is the Auto run's lasting ownership id; earlier builds
logged the id of the time, so Auto reviews logged since the lead's current run in the worktree started, by
its first log entry, count too). That record
outlives the request, the Auto run and a restart, so the lead's reviewers keep their line, and a
review the user starts in the same slot or worktree has none; without one, the rule above applies.
Lines are computed layout-coordinate
paths that end exactly on card edges without crossing cards, crossing labels, or overlapping: one
shared stem/bus wiring edge drawn once (taking a role color only when every linked agent shares that
role, otherwise neutral), plus for a single-agent lane a
straight vertical branch from the bus into the card's top near its right corner (leaving most of the
card width for the label), and for a stacked lane one straight spine edge on its left side (in the lane's
shared role color or neutral) with per-agent horizontal
stubs into each card's left edge in its role color. Every line renders a solid base with square caps
and layers flowing dashes on top only along the segments that lead to working agents (the bus as far
as the furthest working lane on each side, a spine as far as its lowest working card; unless motion
is reduced); finished work fades its
branch (and its spine or wiring once all linked work they serve is finished, or everything when the
lead has ended) as a solid faded line without dashes. Agents started outside the team
have no line. Only the team's own lead takes the lead row. Its card stays, receded, after its session
ends while the team is running or paused, so the team keeps its shape; the tab's count leaves it out. Cards subscribe to their own sessions; the graph rebuilds only
when membership or job state changes. After the initial framing, the view glides back to the
anchor when the header height changes or details close, unless motion is reduced (instant).
Opening details suspends automatic return to the anchor so the chosen card can slide clear of the panel.
Restoring focus when details close skips the keyboard pan. Clicks within one pixel of the
press leave framing active.
Panning or zooming via the canvas, zoom buttons or minimap suspends framing, as does Fit
View while zoomed out, until **Fit View** returns to the anchor or another agent joins.
Both canvases pan on two-finger scroll and zoom on pinch
(`canvasGestures`). The minimap and
its toggle are `CanvasMinimap`, sharing the Map's saved preference. In Agents the minimap moves
from the bottom right to below the header if it would cover a card or lane label. It hides temporarily if
neither position is clear. It stays in place while hovered, dragged or scrolled. Cards and minimap nodes use the
role colors of Chat's agent headers. The tab's label
counts unfinished agents and flagged items, with the breakdown in its accessible name. Terminal
opens the session in Chat's drawer. Outside Chat, it opens in its role's
view (Build, Review or Plan). Chat shows no other terminals: its dock holds only extension views, as in Navigation, and launches started
from Chat tile in Build with a **View in Build** toast (`announceLaunch`). Selecting a card opens details: steps or
the last reply, and for assignments the instructions, summary, report, retry and settings actions.
At the top right opposite the tabs, the compact toolbar (`AgentCanvas.tsx` `TeamStatus`) holds symbol buttons for
**Continue** (when paused or stopped), **Stop team…** (when running or paused), and **Agent
settings**, prefixing an inline status indicator (`chatAgents.ts` `teamStatusIndicator`) only when
paused, stopped, or restoring context, with transient restart and error notices stacked below it.
Dismissing a failed, stopped, or completed assignment, from its card or details, hides its current
result from the canvas, count and alerts (with no Undo banner or Dismissed/Restore list). The
worktree's chat UI persists dismissals locally, pruned to the team's current results. Retried work
appears again, and coordination retains its results.
Chat-owned round results appear on the Agents canvas. Other provider run controls stay in Plan
or Build. **View sub-builder terminal** opens the exact project session
without changing the composer recipient. Messages and queued prompts take their recipient's workflow
stage, so messaging a build agent after a merge resumes the build flow. A team's lead has no stage:
`thread` leaves its session and prompts out of stage selection (`SimpleSnapshot.lead`), unless that
run was launched for a stage and then adopted as lead. The lead sets the status itself instead.
Continue work resumes previously launched rounds and rounds paused by restart. Unlaunched queued
rounds otherwise stay paused and are included in the lead's recovery handoff.
The global **Sub-builders** role, chosen in the **Sub-builders** section of Settings → Agent roles
(`ChatWorkerSettings.tsx`, a dropdown checklist; it is not repeated under Role defaults), gates both
Chat and the regular flow. It defaults to Off, so Chat delegation is opt-in. While it is Off, or
names no installed preset, Chat rejects new delegations and the lead uses stages. Existing rounds
continue, and the lead records the checks that ran instead of starting a verifying worker. The role
is the one preset list: catalog synchronization (`chatTeams.ts` `syncTeamWorkers`) sets the lead
team's `workers`, which isolated rounds draw on, to the role's installed presets, and leaves them
alone while the role is empty. The same section's **Concurrent sub-builders** (1–8) is the only
per-team setting and saves as it changes. Both go through `updateTeamSettings`, one at a time per
team, each keeping the other field from the latest cached team. A hint names chosen presets Chat's
lead can't start (no provider adapter or hook profile). Pause work, Continue work (Start work once stopped) and Stop work live in the chat
menu, which lists only the ones that apply.
Lead messaging and its inbox remain available while sub-builder scheduling is paused or stopped.

The lead requests progress, findings, blockers and dependencies from existing agents with
`agent team-ask --id <request-id> --to <assignment-or-session-id> --text <question>`.
`team.informationRequests` tracks questions and responses durably. Busy recipients receive questions
at their next ready prompt and answer with `agent team-reply --id <request-id> --text <response>`.
Requests and replies deduplicate by ID and authenticate the recipient’s membership and generation.
The lead may address an assigned worker by session ID or assignment ID. Both route to the
assignment, which keeps its reporting rights even when the lead also coordinates the session's
scope. Generated inbox IDs have room for prefixes on full-length (80-character) request IDs.
Exited or superseded recipients produce a durable failure notice without launching a replacement sub-builder.
Questions to discarded assignments or agents whose replies would authenticate to another
team are refused. Pending questions are retired on failure or reply. Their generated
`ask-<id>` message IDs remain reserved for as long as the request exists.
Delivery checks team ownership and the original generation
again so a replacement session cannot receive a stale question before reconciliation.
The lead synthesizes reported results and validation for the user and follows up on outstanding requests.

Provider-native compaction remains in control of context size. An observed compaction, provider
conversation change or lead generation change schedules one recovery update at a ready prompt. Core
records the conversation, compaction timestamp and SHA-256 hash of the last delivered handoff
(`Team.last_handoff`, promoted from `Team.pending_handoff` on delivery, `NotesDelivered` or
`ResolveDelivery`). Adopting a fresh lead’s first conversation ID binds any pre-ID handoff record to it. On relaunch or **Continue work** into the same
uncompacted conversation, `deliver_at` sends nothing when open work is unchanged, and
otherwise sends only open work and `RESUME_RULE`. Compaction and new conversations still
receive the full handoff (omitting empty sections), and `deliver_at` waits on any `Sending` or
`Uncertain` lead delivery rather than replacing its pending record, while replacing any undelivered
`Pending` handoff instead of queuing a second one. Delivered messages and full transcripts are never
replayed. New lead presets receive
these instructions in their briefing too. Recovery updates exceeding the inbox message limit use
an abbreviated checkpoint and recent round counts, with an instruction to inspect `agent team`
before continuing; complete checkpoint text, assignments and results remain in durable storage.

Conversation replacement persists its request identity and launch template before stopping a ready
superseded lead or starting the replacement. A busy lead queues the reset; new launches and lead
delivery wait while running sub-builders may still submit results. Reconciliation rebinds membership to
the replacement generation before delivery resumes. The visible transcript clears only after a
confirmed replacement, and retains a concise handoff with an idempotent application marker. Failed
or interrupted replacement preserves history and retries the same request identity after explicit
Resume. Unfinished coordination restores paused after app restart, including uncertain deliveries;
A restart (`Restoring::Interrupted`, the first reconcile of a project) pauses a running team with the restart notice only when it cut off work: rounds, questions or requests under way, a message sending or of uncertain delivery, a message that would start the lead's turn (passive notes wait for the next turn anyway), or a lead replacement mid-launch (`chat::interrupted`). The desktop's `Restored` tracks the restart pause (`paused`) and the first Chat pass (`chats`) separately: whichever command runs first (`provider_runs`, `provider_run_create`, `chat_teams`, or `chat_team_initialize`) performs the restart pause once and marks `paused` as soon as `reconcile_at` succeeds, so a subsequent `chat::reconcile` failure does not pause the project again on retry, and the first successful `chat_teams` pass after a restart (or driver takeover) still defers `replace_lead` and `deliver`. A replacement still queued cut nothing off, so the driver finishes it after the restart. An idle team keeps running (its rounds too) and still hands off with its next message; a lead that exited with the restart (sessions stop on quit by default) comes back with that message through `continue_lead`, as for any exited lead. Stop clears the restart notice (`RESTART_NOTICE`) from the team and its rounds; other errors, such as Block reasons, remain. On the frontend, `teamAutoResume.ts` (`watchTeamAutoResume`, mounted in `AppWorkspace` so it runs in both Chat and Full Navigation) tries `continueTeam` once per team and restart notice using `teamAutoResumeBlocker` (which additionally blocks on uncertain deliveries, uncertain requests, and failed lead replacements). When auto-resume succeeds, it shows a visible resumed notice in Chat's status tray (**Show agents** / **Dismiss**), a matching line in `AgentCanvas` `TeamStatus`, an in-app Notification Center entry, and an OS notification (`sendTeamNotification`); when refused, it keeps the team paused and offers **Continue** / **Stop team…** in both Chat's tray and `AgentCanvas`.
Session protocol 23 retains protocol 22’s generation-bound resets for existing leads by session ID and generation inside the service, retaining
their private environment, original launch options and recoverable briefing without exposing those
settings in session summaries. Retried reset identities launch only once, and stale generations
cannot replace a newer process. A paused team can resume a queued replacement even if its old lead
session has been removed, provided the replacement has a saved launch template or retained session.

Coordination is polled once per project, and settled messages and rounds move to an archive; see [Provider runs](provider-runs.md).

`npm run check` covers team handoffs, history boundaries, background worktree routing and existing
chat behavior. `node scripts/smoke-all.mjs chat-team chat-controls` exercises real session transport
with disposable fake providers, authenticated report/code results, existing-agent information requests,
chat-menu controls, Clear lead context, exact resume, forgotten sessions and missing provider history.
The chat-team harness quits and relaunches the desktop to verify preserved drafts, history, responses,
stop decisions and reconnection without a duplicate lead. Core regression tests also cover ownership, dependencies, sub-builder
limits, stale generations, duplicate commands, compaction and reset races.

`chat_continue` resolves a worktree’s durable lead through core `continue_lead`, returning the session,
generation and `connected | resumed | reconstructed` outcome. Send connects to live work, resumes
its exact provider ID, or automatically reconstructs only a confirmed unavailable conversation ID or
provider history. Authentication, access and configuration failures are structured and actionable;
transport uncertainty retains the durable launch identity. Recovery uses the same saved agent preset,
retained original briefing, current plan, checkpoint, assignments/results, workflow requests, outstanding
information requests and bounded recent saved messages. Visible-history boundaries exclude cleared
messages from that context. Reconstruction reuses the replacement journal with history clearing disabled
and adds a small notice. Team membership reconciles before delivery; pending user messages wait for
recovery/inbox delivery and a later ready prompt. Service-level submission reservations serialize pastes
and prevent two clients from consuming the same ready prompt. Explicit pause/stop decisions survive
recovery. Intentional agent switching and conversation clearing remain separate actions.

### Lead status

`agent team-status --step <step> [--note <text>]` (`Command::Status` ↔ `Team.status`, steps mirroring
`SimpleStep`, pinned by paired `LEAD_STEPS`/`SIMPLE_STEPS` tests; notes up to 200 characters)
records where the lead says the work stands. `simpleFlow.ts` `chatStatus` uses it for the stage model
(and Auto panel's strip) unless Auto is running, a confirmed merge makes the derived step `merged`, or a stage was
launched from Navigation after it was set (launches logged with `origin: 'lead'` or `'auto'`, `launchOrigin`,
don't count); a team without a status uses the step `flow` derives. A completed task's replacement lead starts at `idle`.

### Lead-started stages

The lead uses the same stage artifacts as Full view, so either surface can
continue the work. Chat leads launch with `PATCHBAY_PLAN_FILE` (the project folder's plan; a worktree's sits beside it) so they can read each
plan. `startPlan` (`{ goal, components? }`) launches the plan role's planner with
`Kickoff::PlanRequest` and the goal in a `Plan request` briefing section, refuses a planner slot
already running, and completes only if a plan was saved after it started. Named components no
longer on the map are dropped; none left keeps the worktree's highlighted ones (or a story's).
`startMerge` (`{ instruction, destination?, commitSource?, mergeAnyway?, agent?, model? }`) runs `startMerge` from the team's worktree with
the merge role, to the named or default destination, refusing a destination where a merge agent
already runs. Uncommitted changes fail the request with their list until
the lead retries with the exact entries and the user confirms in Chat. A confirmed merge settles passively, and task
completion settles a merge still starting or running, so neither counts as lead work; the launch
then treats its rejected `running` update as done. Plan and merge requests without an agent preset
for their role fail with "Choose an agent for the … role first". Any other outcome
wakes the lead. Chat also shows questions from the agents of running lead stages, of reviewers the lead started, and of the Auto runs of the focused worktree, the project folder and every run the lead started or follows.
`startBuild` and `startFix` (`leadStages.ts`)
call `implementPlannerPlan` and `fixReviewFindings` for the team's worktree, which may not be the
one on screen. They pass the team id to launch a single agent within the worktree the team already owns. Their requests
stay `running` until the agent ends a turn or exits, and that result wakes the lead. `startFix` also
refuses while any reviewer of the worktree may still be writing, and may [continue the reviewer](plan-handoff.md#continuing-a-reviewer-into-fix); the fix entry shows which. `startReview` (`{ base?, focus? }`)
runs through `council.ts` with the review role's presets and the branch's last review base or merge destination. It requires provider sign-in. Status hooks are optional. One reviewer has no lane; several get one each, as `startReviewAgents` does. Findings go to
the regular review files, each launch is logged with `recordStageLaunch`, and the reviewer's finish is
a passive note because the workflow result carries the verdict and an excerpt to the lead. A
reviewer that ends its turn without findings for the round, exits, or disappears fails its member,
and Settings can cancel the review. Only one plan, build, fix, review, council or merge can be active per team.
`report` sub-builders remain available for investigation. The lead keeps earlier stage agents available for follow-up.

### Lead review councils

Agent roles settings persist `settings.reviewCouncil` independently of Review assignments:
`{ enabled, members: presetIds[], concurrency }` (off by default, concurrency 2, range 1–8).
Members are picked from a dropdown checklist labelled with each preset's provider and model. They
use the models chosen for Review.
An enabled council needs at least two available distinct presets. Each preset retains its own
provider, model and authentication. The settings explain the additional model usage.

Catalog synchronization exposes effective council settings to the persistent lead; missing
presets disable new councils without blocking other team workflows. The lead requests
`startCouncilReview` with `{ base: branchName, focus?: reviewFocus }`. Core validates opt-in, deduplicates request IDs,
rejects overlapping council requests and snapshots the selected presets and settings in the
durable workflow request. Desktop drives the existing review sessions with one shared round
and a lane per preset, limiting simultaneous reviewers. It saves launch intent and request IDs
before launching, reconciles lost replies, and never relaunches uncertain members on restart.
Queued members interrupted by restart become explicit failures requiring a fresh council.

`WorkflowRequest.councilRun` retains member progress after the final `result` becomes the
lead-facing report. Completion is delivered through the existing durable team inbox. The lead
consolidates duplicates with attribution and explains disagreements. Missing verdicts, failed
members, newer review rounds, changed HEAD/worktree contents, uncovered files and truncated
reports prevent a complete council result. Each member's reviewer records every lane of the round (`ReviewRequest.lanes`), so until all of them have written, a round missing a queued or failed member reads with no verdict and no reviewed HEAD, never Clean. Once a member launched, a newer latest round fails the members still queued, unless that round's reviewers are all this council's launched members (a member resumed after its tree changed writes a round of its own). Council results authorize neither fixes nor merges.
Settings show active lead and council reviews with cancellation controls and allow a fresh full council after failure. Completed reviews and failed ordinary lead reviews stay out of settings. Individual reports remain available in Review. Settled reports and their HEAD/coverage sidecars are also archived under the originating request before lanes are reused; the final inbox result points to that archive. Council scheduling runs while desktop team
reconciliation runs, like other lead workflow requests.

The stage model (and Auto panel's strip) reports the live merge outcome; Chat's timeline doesn't, and the lead hears of a confirmed merge with its next message (a passive note, since a lead turn would count as new work after the merge). The original merge request scopes the outcome check to the branches involved.

Legacy merge sessions without a saved request retain paths but cannot establish the original
branch pair; their status stays unavailable instead of substituting current checkout branches.

Chat's Changes pane shares Review's sticky worktree context header, refresh/retry feedback,
aggregate line totals, and component cards. Cards show kind colors, file counts, line totals,
and active-task validation chips (except for project files). Component names remain labels.
Review and Chat render component cards through the shared `ChangeGroupCard`.
Groups start expanded; collapsing one preserves the open diff. File stepping and navigation
counts include only expanded groups; selection resolution and aggregate totals retain all files. Local collapse resets when the conversation worktree changes. Map / Stories / Changes tabs, finding
line links and file stepping retain their existing chat behavior. Recent commits live in the rail's Git panel; a commit chosen there opens in Changes (see [Worktrees](worktrees.md)).

The Changes and Agents tabs are mutually exclusive. Chat opens each worktree on **Agents** until
another tab is chosen there (`simpleUi.ts` `agentsShown`: an unset `agents` flag means Agents in
Chat and Map in Navigation; choosing Map or Stories sets it false). The selected tab survives Chat
toggles, view switches and switching worktrees or projects for the rest of the session; it is not
saved, so a fresh launch opens on Agents again. Switching away clears only the file diff selection,
so Changes reopens on the newest write. Full Navigation shares the Agents selection but keeps the
Map as its default, a deliberate difference. Changes is available only in Chat.

### Work controls

Chat has no Auto handoff: the lead starts Auto on request, and the rail's Auto mode panel sets
up and controls the focused worktree's run, as in the regular views.

The agent team stays on once started; stop controls live on the Agents canvas (`AgentCanvas.tsx`, `stopAgents.ts`, shared by Chat and Full Navigation): a hover/focus/selected **Stop** button on each active card (no confirmation; `Control::Cancel` for jobs, `stopTerminal` for the lead or other agents, `stopAuto` for Auto agents), a hover/focus **Stop** button on each worktree lane label with an anchored confirmation popover (deduping Auto stops per worktree), and **Stop team…** in the canvas status bar (reusing `StopTeamDialog` and `controlWork('stop', ...)`). While an earlier build's per-worktree team is still running or paused before `retireWorktreeLeads` stops it, Chat's status tray shows Pause/Continue and **Stop work…** controls naming that worktree.
Stopping Chat coordination ends the team's scheduling, its owned Sub-builder processes and the
agents of the lead's running stages (`chat_teams.rs` `stage_sessions`: a plan, build, fix or
merge's saved `sessionId`, a review's or council's running reviewers). Each stage whose agents
Stop cut short, or whose reviewers hadn't all launched, fails with `STOPPED_BY_USER` as a passive
note, so the lead hears of it with its next message rather than taking a turn; a stage whose agent
had already finished settles from its real outcome: one whose turn ended since its launch
(`turn_ended_since`, mirroring `agentTurnEnded`: a `review` report, not `idle`, with no output
since a self-reported one) is left running at its prompt. The stages are read from the team as Stop left
it, and the sessions listed again, so a launch saved meanwhile is included. Any other request still
launching (`starting`: a stage, Auto run or sub-builder; not `pauseAuto`/`stopAuto`/`closeAgent`) fails at once,
and the launch that finishes afterwards stops what it started (`startLeadStage` unless it sees the
request running or completed, the council's `save` likewise, `startLeadAuto`'s `stopAuto`). A
lead Auto start in a new worktree, which stays `running` without a `runId`, reads the team again
before creating the worktree and before starting Auto: stopped work fails the request instead, and
a Stop seen once Auto started stops that run. Every stop is tried, and any that failed are
reported once the rest are done. The lead terminal keeps running and has its own stop control.

The lead closes one stalled or finished agent with `closeAgent` (`{ session, reason, userAsked? }`,
`lib/leadClose.ts`). It stops only the process, as Stop in Sessions does: the session, worktree,
commits and uncommitted changes stay, and a merge left half done is kept rather than aborted. The
desktop checks whose agent it is (`leadStarted`): a chat round's job or a review or council member
whose `requestId` is still the session's newest, the agent of a running stage, or a launch logged
with origin `lead` for the session's current generation, in any worktree's log. An agent the user
started, restarted or had the lead adopt (`team-coordinate`) is the user's, and closing it needs
`userAsked: true`, the lead's statement that the user asked. Core refuses the
lead's own session, and an unfinished Auto run's agents, including its provider runs' scanners,
Builder and sub-builders, are always refused in favour of `pauseAuto` or `stopAuto`. A running stage whose turn had ended settles from its real outcome before the stop.
Otherwise `settleLeadStage` takes the reason once the process has exited: a build or fix fails,
while a plan or merge still completes if it was saved or landed. That result is passive, since the
close's own result wakes the lead. While the close is `starting`, `driveLeadRequests` leaves the
stage to it. A failed stop fails the close and leaves the stage running, so a replacement never
overlaps a live agent. A closed reviewer fails as an early exit while the others go on. When the close
completes, core fails the assignment the session still ran, if it hadn't reported, and discards it with any that
needed its result (`settle_closed_assignment`). The rest of the round goes on, and the round stops when
they finish, so closed work never blocks Continue work; this also settles one whose agent had already
ended. A session launched again since is left alone. An “Agent closed” notice names the agent, its worktree and the
reason. The regular views have no lead; the user has Stop in Sessions there.

Paused or stopped work starts nothing by itself. Whenever a team leaves Running (Pause, Stop, a
setup block, a failed integration or lead replacement, or a restart's `restore`/`reconcile`),
its `queued` and `waiting` requests become `held` (core `hold_requests`; a worktree's lead from an
earlier build fails them quietly instead, since only the project's lead shows Leftover work), and a start under way
then that comes back `waiting` is held too. `driveLeadRequests` never claims a held request, core
refuses `starting` claims and new lead requests (`Command::Request`, `WORK_HELD`) unless the team
is running, and the lead's briefing tells it to ask the user to choose Continue work or Start
work. The lead's `pauseAuto`, `stopAuto`, `cancelAutoResume`, `closeAgent` and `setWorktreeCleanup` are exempt (`WorkflowAction::halts` ↔
`HALTING_ACTIONS`): they are never held and run while work is paused or stopped. Requesting held
work again under its id is refused (`REQUEST_HELD`). While work is paused or stopped
`driveLeadRequests` still settles stages, reviews and Auto runs already under way, but launches
nothing: `settleLeadAuto` leaves an interrupted Auto start (no saved `runId`) until work runs, but
adopts a run that already started in any state. Continuing leaves held requests held: Chat
lists them above the composer as **Leftover work** (`ChatLeftoverWork.tsx`), each with Resume and
Discard. Resume continues work first if needed (`chatWork.ts` `resumeHeld`, with Continue work's
checks) and then queues them again (`Control::ReleaseHeld`; a stage is refused while another runs
in its worktree). `releasableHeld` applies that rule first, so Resume continues nothing when no
chosen request can queue, and Resume all queues one stage per worktree and leaves the rest held. Discard fails them with a passive note (`Control::DiscardHeld`). Clearing the conversation or
finishing the task drops them quietly (`drop_held`), so Leftover work never carries them into the
new conversation. Resume continues work through Continue work's own path (`continueTeam`), and
says so if the requests then stay held. A recovery
handoff (after a relaunch, compaction, restart, Clear lead context or Continue work) starts a lead
turn only while the team runs and has work to follow (`team_active`, which ignores held
requests); otherwise it waits, passive, for the user's next message. Its text (`RESUME_RULE`) and
the lead's checkpoint seed (`initializeTeam`) say it is context, not a request. A run the user
stopped or paused ends the lead's backlog loop rather than freeing a slot. Regular views have no
lead, so held requests exist only in Chat. At confirmation the worktree and captured run or
team identity are checked again. Each target gets its own result, and a refused continuation
can point to a failed assignment, the relevant Auto run, or a lead-state refresh.

Lead reviews, councils, lead stages and Chat's next-step prompt wait while an agent's background work runs, unless the stage's result already exists; messages still reach its prompt ([core modules](core-modules.md)).

Chat Changes uses the same worktree-specific Undo and Delete actions as Review. See [Discarding a change](data-flow.md#discarding-a-change). Settings → Agent roles stages Chat agent, model, council and sub-builder choices until Save. Direct controls in the Chat composer still apply immediately.

### Auto wake offers

Chat and the regular views use the same Auto panel, Attention entry and notification for a
usage pause. The user can authorize wakes per pause or in Settings → Auto. The lead's automatic usage resume
option grants no power permissions. The same preference covers individual agents in the limit tray. Each unanswered offer counts once as needs-input attention, including the Chat lead.
See [Scheduler](scheduler.md#waking-for-a-usage-reset).

### Lead control of Auto

`agent team` returns `team.autoCatalog` when there are Auto runs or autonomous redirection is enabled. Each entry names the task (null for the project folder), branch, current execution and stable ownership IDs, stage, blockers, tracked sessions, fix budget, review summary and schedules. The catalog is a snapshot. The desktop checks the live worktree and run before acting. Use the current `runId` with each new control and choose either `request` for a tracked start or `worktree` for a specific task. An old request cannot control a replacement run.

For `setAutoStage` and `skipAutoStage` the lead cites a user message from this conversation (not only the latest turn or generation; checked by `leadConsent.ts`, including active reopened saved chats after `clearBoundary`). The desktop checks the quoted text against Chat history. The lead interprets the intent. The workspace toggle in Settings → Agent roles defaults off. When enabled, `setAutoStage` can use `autonomous: true` on a running or interruption-paused autonomous run without a scheduled resume. Imported stories and user pauses stay protected. The lead cannot change the toggle. Stage changes appear in the Auto log and the worktree history. Chat also shows the change in the project conversation with the branch name.

`retryAuto` retries a failed run through Resume. A usage pause supports `resumeAuto` with an installed `device`. Both preserve the existing authentication, hook and worktree checks. The lead cannot resume through a merge approval wait or an unanswered agent question. A retry or redirect keeps the original request informed of subsequent outcomes through its saved ownership ID.

### Build history

Chat uses the shared [Build handoff](plan-handoff.md). The lead remains separate. The implementation action takes its outcome from the matching Builder launch notice and its time from the launch snapshot when available. Reconciliation checks visible and retained workflow actions. It deduplicates Build by launch request even when the first snapshot was missing, and by destination generation when available. Planner replies stay with their original session and Build uses a separate task-root terminal.

### Lead role, settings validation, output, consent, stage overrides, readiness, and edit safety

- **Short role pointer & handoff dedup**: `Service::summaries()` sets `Record.role_briefed` before stripping `briefing_backup: None` so leads whose standing instructions already hold the current role receive `ROLE_POINTER` instead of repeating `INSTRUCTIONS`, while missing `leadRoleBriefed` from an older `patchbay-sessiond` safely falls back to the full role. First conversation ID adoption (`adopted_first`) no longer sets `t.recovery = true`; `HandoffRecord.generation` and matching pending handoffs prevent duplicate handoffs with or without a conversation ID.
- **Strict per-action settings schema**: `crates/patchbay-core/src/orchestration/chat_settings.rs` owns one declarative key/type schema per `WorkflowAction`. `Command::Request` checks duplicate request IDs first so saved requests still replay, then rejects unknown keys and wrong types naming valid keys for the action. `closeAgent` rejects legacy `userAsked` in favor of `instruction`.
- **Compact `agent team` output & worker isolation**: `crates/patchbay-core/src/orchestration/chat_view.rs` returns a compact default summary (`agentRoles`, `council`, `allowAutonomous`, checkpoint excerpt, open requests/rounds/questions/messages, live sessions and stopped problem sessions tied to unfinished assignments, open requests, or unfinished Auto runs, `problemSessionsNotShown` counting other problems, open worktrees including `main` with advisory `stages`, where requests for the project folder omit `worktree`, Auto runs, and `inspectHint`). CLI flags `--full`, `--request`, `--round`, `--session`, `--worktree`, and `--section` return targeted details and reject conflicting combinations. Mutating `agent team-*` commands return short receipts. Workers see only their own assignment, messages, and questions addressed to their assignment or session ID, and cannot request `--full` or other items.
- **Unified consent citations**: `apps/desktop/src/lib/leadConsent.ts` verifies `instruction` against any user prompt in the current conversation (after `clearBoundary`, across lead generations, and including the active reopened `SavedChat` from `chatHistory`). When older prompts have been trimmed past the 200-entry log limit (`retainedWorkflow`), a missed citation tells the lead that older messages are no longer kept for citation and to ask the user to repeat it. Answers given on the lead's question cards count too: `logLeadAnswers` (`leadAnswers.ts`) logs each as a `prompt` entry with the `question` it answers, which Chat shows above it and the citation includes. Tool approvals, other agents' questions and answers typed into a terminal are not logged. It governs `setAutoStage` (unless `autonomous: true` is allowed), `skipAutoStage`, `closeAgent` on user-started agents, every `startMerge`, `startAuto` with `merge.cleanup: "delete"` (an earlier run's `delete` is never inherited), and `setWorktreeCleanup`. The cited excerpt (`cited`) is logged beside the action and rendered in `ChatModeTimeline` (and Auto's run reason).
- **Merge confirmation**. Clean merges can cite earlier standing permission when its conditions hold. For `mergeAnyway: true` or non-empty `commitSource`, the driver checks the live conversation first and loads saved chat history only on a miss (leaving the request pending and notifying the user once if that read fails), verifies the citation, and runs read-only merge preflight checks (`leadStages.ts` `preflightLeadMerge`, collecting all blockers together and bounding oversized change lists) before showing **Merge** and **Don't merge** in Chat. Uncommitted files appear as a count with a bounded, scrollable list and a short live-region announcement (`LeadConfirmRows.tsx`). The request stays queued or waiting while other requests proceed, and a newer stage request in that worktree supersedes an unanswered confirmation (failing it with a passive note). Approval and the verified citation stay in memory for this request and branch pair (preserved across chat switches and dropped quietly on New chat or task completion). On restart a pending request asks again. Declining fails the request and tells the lead to wait for a new user request. Launch checks still verify the branches, review gate, Auto ownership and exact changes. Regular views already ask directly in `MergeAgentDialog`.
- **Per-stage agent/model overrides**: `startPlan`, `startBuild`, `startFix`, and `startMerge` accept optional `agent` and `model`; `startReview` and `startCouncilReview` accept optional `reviewers` (`(string | {agent, model?})[]`). Each reviewer needs a distinct preset because its ID identifies the lane. Planner models are saved per project and worktree, including inactive layouts. `leadStageAgents.ts` resolves them for that launch only without mutating global `agentRoles`/`agentModels`, includes the label in start notes and settled results, and preserves one-off models across resume (`launch_command` / `metadata.model`) and restart (`TerminalSpec.modelOverride`, `TaskWorkspace.planModels`, `CouncilRun.members[].preset`).
- **Advisory stage availability & `needsUser`**: `crates/patchbay-core/src/orchestration/chat_stages.rs` attaches per-worktree `stages` (`canStart`, `reason`, `nextStep`) to `agent team` summaries. The summary shares request checks for held work and active stages. A reviewer blocks stages by the same agent-state rules as `reviewerBusy` in `review.ts`, so one idle at its prompt after its turn doesn't. `startFix` stays available after a clean verdict while Review holds diff comments for the reviewed commit. Merge readiness prefers the open checkout, then main or master, and excludes the source. Launches repeat their own live checks. User-dependent pauses and `waitingOnYou` Auto runs (outside merge approval) settle as `WorkflowState::NeedsUser` (`'needsUser'`, `"needs user"`). Usage resets, scheduled resumes and autonomous restarts keep working without user input.
- **Lead edit detection & optional read-only lead**: `git::worktree_fingerprint` / `git_worktree_fingerprint` snapshots `HEAD`, Git status, and the size and modification time of dirty files. `leadEditGuard.ts` retains an idle baseline and compares it after a turn, including turns discovered through activity between polls. It reads the baseline again only after a watcher signal (`recordGitChange`), a recorded write, an integration or another agent's finished work, and always right before a prompt; reads of one project never overlap. Active agents, Auto, graph actions, integrations and Patchbay file or Git actions in the project folder (`projectWrites.ts`; those in other worktrees don't count) can explain a change. Unexplained changes get a neutral notice in `ChatStatusTray`, a timeline line and a Git refresh. A lead edit hook targeting the project always triggers a notice and passive reminder, even with other writers. Portable setting `readOnlyLead` (off by default, Settings → Agent roles) sets `PATCHBAY_READ_ONLY_LEAD=1` on launch and restart. `ChatResume` carries the current setting so the service can also apply or remove restrictions on resume, updating the restart fingerprint so a later Restart still recognizes the launch. The `PreToolUse` guard checks each simple command, including those in groups, substitutions, `find -exec`, wrappers such as `env` and `xargs`, `-c` scripts and heredocs fed to a shell. It is best effort: variables, aliases and scripts on disk can hide a command. Provider support varies. Claude uses `--disallowedTools Edit,Write,NotebookEdit` + `PreToolUse` guard (`native`), OpenCode local-model launches deny `edit`/`write`/`patch` in inline config (`native`), Codex uses `PreToolUse` guard (`hook`, keeping `patchbay-cli agent` connected to the localhost TCP bridge; live `codex -s read-only` bridge check pending), Antigravity uses `PreToolUse` guard (`hook`), Muse stores `read_only_lead` in `LaunchRecord` (`hook`), and custom commands report `unsupported` while turn detection still runs.

### Auto validation in Chat

When automatic merge pauses for missing checks, the Auto panel in Chat’s rail offers
Retry validation and Continue without these checks. Chat and lead activity name the checks accepted for that revision.
The lead catalog includes check IDs and outcomes, incomplete IDs and the override flag.
Check error details stay in the Auto panel. Merge approval prompts, Chat status errors
and the lead’s merge approval outcome name incomplete checks.

### Numbered findings, Fix selection, and Chat links

The lead reports review findings by their 1-based `#N` numbers matching Patchbay's Review view (`council.ts::roundExcerpt`, `patchbay-cli agent review-findings [--worktree <task>]`), and `startFix` accepts optional `{ findings?: number[], skip?: number[], notes?: Record<string, string>, worktree?: string }`, writing to the shared core `FixSelection` while preserving diff line comments for the reviewed commit. Chat's Changes diff (`SimpleDiff.tsx`) shares inline diff-line commenting with Review (`DiffView.tsx` / `WindowedDiff.tsx`).

Chat messages and user prompts (`Markdown.tsx`, `SimpleAgent.tsx`, reused in `ChatHistory.tsx`) linkify Markdown links, `<https://...>` autolinks, and bare `http(s)` URLs via `lib/links.ts`, show the destination URL in `title`, guard `auxclick`, and render inline project file paths as clickable buttons calling `openInEditor` against the active project/worktree roots.

Review, its agent drawer and Chat share pending selection edits. Initial loading precedes editing, and Fix waits for queued saves. A failed save keeps the draft visible for retry. Reset clears finding choices and preserves diff comments. The lead checks refusals before saving a new scope. Numbered summaries are capped at 8,000 characters. The CLI defaults to the launch task. Chat file links retain the originating session's project-folder or worktree identity, and emphasis preserves web links.

The team catalog remembers Auto sessions through stage changes. Their individual finishes never message the lead. Stage and run results still do.
