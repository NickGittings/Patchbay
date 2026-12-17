import { hasVisibleTerminal } from './terminals'
import { authorityHolds } from './terminalAuthority'
import type { SessionState, Story } from '../types'
import { useStore } from '../store'
import {
  terminalAttach,
  terminalDetach,
  terminalInterrupt,
  terminalPrompt,
  sessionResume,
} from './ipc'
import { logSimple } from './simpleActions'
import { launchFailure, warnAfterResume } from './reservedWorktree'
import { leadNotes, settleLeadNotes } from './chatTeams'
import { persistReplies } from './simpleReplies'
import type { SimpleStage } from './simple'
import { simpleKey, useSimpleUi, type Mention, type SimpleUi } from './simpleUi'
import { sessionReportedHooks, type HooksCheck } from './agentHooks'
import { bootstrapFailed } from './chat'
import { providerLabel } from './providers'

/** Opens the lead's context reset confirmation; it never reaches a terminal. */
export const CLEAR_COMMAND = '/clear'
/** The provider's own compaction, typed into the selected agent's terminal. */
export const COMPACT_COMMAND = '/compact'
/** Commands the composer runs itself, offered when the draft starts with `/`. */
export const COMPOSER_COMMANDS = [
  { command: CLEAR_COMMAND, label: 'Clear lead context' },
  { command: COMPACT_COMMAND, label: 'Compact the lead’s context' },
] as const
export type ComposerCommand = (typeof COMPOSER_COMMANDS)[number]['command']

/**
 * The command a draft consists of, else `undefined`: `/clear` (anything after it is refused, never
 * sent) or `/compact` followed by summary instructions.
 */
export function composerCommand(draft: string): ComposerCommand | undefined {
  const text = draft.trim()
  // `/clear` with anything after it is still the composer's: it never reaches a provider.
  if (text.startsWith(CLEAR_COMMAND) && /^(\s|$)/.test(text.slice(CLEAR_COMMAND.length)))
    return CLEAR_COMMAND
  if (text.startsWith(COMPACT_COMMAND) && /^(\s|$)/.test(text.slice(COMPACT_COMMAND.length)))
    return COMPACT_COMMAND
  return undefined
}

/** Whether a command controls the provider/composer rather than sending a user task message. */
export const isControlCommand = (cmd: ComposerCommand | undefined) =>
  cmd === CLEAR_COMMAND || cmd === COMPACT_COMMAND

/** The commands matching a draft that is still being typed as one, else none. */
export function commandCandidates(draft: string, caret: number) {
  const typed = draft.slice(0, caret)
  if (!/^\/[a-z]*$/.test(typed) || draft.slice(caret).trim()) return []
  return COMPOSER_COMMANDS.filter((c) => c.command.startsWith(typed))
}

/** The draft Tab leaves for a command: filled in with room for arguments, and not run. */
export const completedCommand = (command: ComposerCommand) => `${command} `

const KIND_NAMES: Record<Story['kind'], string> = {
  epic: 'Epic',
  feature: 'Feature',
  story: 'Story',
}

/** The composer token for a story: `@` and a short slug of its title, else its id. */
export function storyToken(story: Pick<Story, 'id' | 'title'>) {
  const slug = Array.from(
    story.title
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, '-')
      .replace(/^-+|-+$/g, ''),
  )
    // Code points, so a cut never splits a surrogate pair.
    .slice(0, 40)
    .join('')
    .replace(/-+$/, '')
  return `@${slug || story.id}`
}

/** The ids of mentioned map components, which scope the work; stories travel as text. */
export const componentMentions = (mentions: readonly Mention[]) =>
  mentions.filter((m) => m.kind !== 'story').map((m) => m.id)

const storyLabel = (id: string, stories: readonly Story[]) => {
  const item = stories.find((s) => s.id === id)
  return item ? `[${KIND_NAMES[item.kind]} ${item.id}: ${item.title}]` : `[Story ${id}]`
}

/** What any agent needs of a referenced board item: where it sits, its status and its criteria. */
function storyReference(item: Story, stories: readonly Story[]) {
  const path: string[] = []
  for (
    let parent = stories.find((s) => s.id === item.parent);
    parent && path.length < 3;
    parent = stories.find((s) => s.id === parent!.parent)
  )
    path.unshift(parent.title)
  return [
    `- ${KIND_NAMES[item.kind]} ${item.id}: ${item.title} (${item.status}${path.length ? `; in ${path.join(' → ')}` : ''})`,
    ...(item.description.trim() ? [`  ${item.description.trim().replace(/\n/g, '\n  ')}`] : []),
    ...item.acceptance.map((a) => `  - [ ] ${a}`),
  ].join('\n')
}

/**
 * Only tokens selected through autocomplete change; literal @text stays byte-for-byte. Component
 * tokens are removed (they scope the work), and story tokens name their item, whose details follow
 * the message once.
 */
export function transmittedText(
  draft: string,
  mentions: readonly Mention[],
  stories: readonly Story[] = [],
  details = true,
) {
  // Replacing from the end keeps every earlier range valid against the original draft.
  const valid = mentions
    .filter((m) => draft.slice(m.start, m.end) === m.token)
    .sort((a, b) => a.start - b.start)
  let text = draft
  for (const m of [...valid].reverse())
    text =
      text.slice(0, m.start) +
      (m.kind === 'story' ? storyLabel(m.id, stories) : '') +
      text.slice(m.end)
  const referenced = [...new Set(valid.filter((m) => m.kind === 'story').map((m) => m.id))]
  const items = details ? referenced.flatMap((id) => stories.filter((s) => s.id === id)) : []
  if (!items.length) return text
  return `${text.trimEnd()}${REFERENCES}${items.map((item) => storyReference(item, stories)).join('\n')}`
}
const REFERENCES = '\n\nReferenced from the story board:\n'

/**
 * Whether `sent` was transmitted from this draft. A story's details can change once it's sent (the
 * lead may plan it at once), so only the message before its references must still match.
 */
export function sentFromDraft(
  sent: string,
  draft: string,
  mentions: readonly Mention[],
  stories: readonly Story[] = [],
) {
  if (sent === transmittedText(draft, mentions, stories)) return true
  const body = transmittedText(draft, mentions, stories, false)
  return mentions.some((m) => m.kind === 'story') && sent.startsWith(body.trimEnd() + REFERENCES)
}
/** Preserve structured token identity across edits; overlapping edits turn it back into literal text. */
export function editedMentions(
  before: string,
  after: string,
  mentions: readonly Mention[],
): Mention[] {
  let start = 0
  while (start < before.length && start < after.length && before[start] === after[start]) start++
  let end = before.length,
    afterEnd = after.length
  while (end > start && afterEnd > start && before[end - 1] === after[afterEnd - 1]) {
    end--
    afterEnd--
  }
  const delta = after.length - before.length
  return mentions.flatMap((m) =>
    m.end === start && delta > 0 && /\S/.test(after[start] ?? '')
      ? []
      : m.end <= start
        ? [m]
        : m.start >= end
          ? [{ ...m, start: m.start + delta, end: m.end + delta }]
          : [],
  )
}
/**
 * Mirrors the service's `prompt_ready`: only a hook-confirmed end of turn. Quiet output can't
 * tell a ready prompt from a permission dialog, so sessions without status hooks never qualify.
 */
export interface Submission {
  atMs: number
  /**
   * The turn a forced send landed in. Codex either steers the message into that turn, which
   * then stops under the same identity, or starts a new turn with it once that one stops.
   */
  previousTurnId?: string
  /**
   * A `/compact`, which may end without a turn's Stop: the compaction finishing after it was
   * typed also returns the prompt, and so does `COMPACT_SETTLE_MS` passing with none under way
   * (Claude reports none for a failed or empty one), or `COMPACT_MAX_MS` passing with one still
   * reported as under way (an interrupted one reports no end).
   */
  compact?: boolean
}
/**
 * How long a stopped turn that took a forced message must stay stopped before it counts as
 * ready: a new turn carrying the message starts well inside this.
 */
export const FORCED_SETTLE_MS = 3000
/** When a forced submission's still-stopped turn counts as ready, else `undefined`. */
export function forcedSettleAt(session: SessionState | undefined, submitted?: number | Submission) {
  const agent = session?.status?.agent
  if (
    typeof submitted !== 'object' ||
    !submitted.previousTurnId ||
    !agent ||
    agent.turnId !== submitted.previousTurnId ||
    !['idle', 'review'].includes(agent.state) ||
    agent.sinceMs <= submitted.atMs
  )
    return undefined
  return agent.sinceMs + FORCED_SETTLE_MS
}
/**
 * How long an idle agent given a `/compact` that reports no compaction is waited on: a reported
 * compaction starts well inside this.
 */
export const COMPACT_SETTLE_MS = 5000
/** The longest a compaction reported as under way holds the prompt: an interrupted one never ends. */
export const COMPACT_MAX_MS = 5 * 60_000
/** When an unanswered `/compact` stops holding the prompt, else `undefined` (nothing to wait for). */
export function compactSettleAt(
  session: SessionState | undefined,
  submitted?: number | Submission,
  now = Date.now(),
) {
  if (typeof submitted !== 'object' || !submitted.compact) return undefined
  const at =
    submitted.atMs +
    (session?.status?.context?.compaction === 'compacting' ? COMPACT_MAX_MS : COMPACT_SETTLE_MS)
  return now < at ? at : undefined
}
export function promptReady(
  session: SessionState | undefined,
  submitted?: number | Submission,
  now = Date.now(),
) {
  if (
    !session?.running ||
    session.disconnected ||
    session.interrupted ||
    session.chatStartup === 'pending'
  )
    return false
  const agent = session.status?.agent
  const context = session.status?.context
  return (
    !!agent?.authoritative &&
    ['idle', 'review'].includes(agent.state) &&
    (submitted === undefined ||
      (typeof submitted === 'object' &&
        !!submitted.compact &&
        (context?.compaction === 'compacting'
          ? now >= submitted.atMs + COMPACT_MAX_MS
          : (context?.lastCompactionMs ?? 0) > submitted.atMs ||
            now >= submitted.atMs + COMPACT_SETTLE_MS)) ||
      (agent.sinceMs > (typeof submitted === 'number' ? submitted : submitted.atMs) &&
        (typeof submitted === 'number' ||
          !submitted.previousTurnId ||
          (!!agent.turnId &&
            (agent.turnId !== submitted.previousTurnId ||
              now >= agent.sinceMs + FORCED_SETTLE_MS)))))
  )
}
/**
 * Mirrors the service's `prompt_forceable`. Claude's asynchronous permission reports cannot
 * rule out a dialog even while working. Only Codex's blocking hooks can qualify, outside an
 * approval's automatic-review grace and with a turn identity to track the forced message.
 */
export function forceable(session: SessionState | undefined) {
  if (
    !session?.running ||
    session.disconnected ||
    session.interrupted ||
    session.chatStartup === 'pending'
  )
    return false
  const agent = session.status?.agent
  return (
    !!agent?.authoritative &&
    agent.provider === 'codex' &&
    !!agent.turnId &&
    agent.state === 'working' &&
    !agent.approvalPending
  )
}
/**
 * Whether Chat's Interrupt can end the agent's turn: a supported provider process whose hooks
 * reported in this run and that isn't at a confirmed ready prompt. The service ends the turn with
 * Esc and confirms the prompt as ready, which a typed Esc never does.
 */
export function interruptible(session: SessionState | undefined, ready: boolean) {
  return (
    !!session?.running &&
    !ready &&
    !session.disconnected &&
    !session.interrupted &&
    session.chatStartup !== 'pending' &&
    (sessionReportedHooks(session) || !!session.status?.agent?.authoritative)
  )
}
/**
 * Run `act` under this window's terminal authority for `sid`, which the service requires of every
 * write, prompt and interrupt. Authority is handed back unless a terminal here still shows it.
 * Work nobody asked for in this window passes `take: false`, so it never takes over a terminal
 * someone is using elsewhere.
 */
export async function withTerminalAuthority<T>(
  sid: string,
  act: () => Promise<T>,
  { take = true }: { take?: boolean } = {},
) {
  await claimAuthority(sid, take)
  try {
    return await act()
  } finally {
    await releaseAuthority(sid).catch(() => {})
  }
}
/** `take: false` gains authority only while no viewer holds it, never from another window. */
async function claimAuthority(sid: string, take = true) {
  authorityHolds.set(sid, (authorityHolds.get(sid) ?? 0) + 1)
  try {
    await terminalAttach(sid, take)
  } catch (error) {
    await releaseAuthority(sid).catch(() => {})
    throw error
  }
}
async function releaseAuthority(sid: string) {
  const left = (authorityHolds.get(sid) ?? 1) - 1
  if (left > 0) return void authorityHolds.set(sid, left)
  authorityHolds.delete(sid)
  if (!hasVisibleTerminal(sid)) await terminalDetach(sid)
}
/** Interrupt one process generation's turn under this window's terminal authority. */
export const interruptSession = (sid: string, generation: number, checkTurn?: () => void) =>
  withTerminalAuthority(sid, async () => {
    checkTurn?.()
    await terminalInterrupt(sid, generation)
  })
/**
 * Whether the agent's hooks confirm a message whose delivery reply was lost: its process reports
 * a prompt beginning as that message does, in a turn begun after the message was written. An
 * earlier turn's prompt may read the same, and its report carries over, so the same turn (or a
 * message stored without one) confirms nothing. The prompt may run on into notes sent after the
 * message (`leadNotes`).
 */
const normalizeLines = (text: string) => text.replace(/\r\n?/g, '\n').trim()

export function deliveryConfirmed(
  message: { generation: number; text: string; atMs: number; previousTurnId?: string | null },
  session: SessionState | undefined,
) {
  const agent = session?.status?.agent
  const prompt = agent?.prompt ? normalizeLines(agent.prompt) : ''
  const expected = normalizeLines(message.text)
  return (
    !!prompt &&
    !!expected &&
    !!agent?.authoritative &&
    session?.generation === message.generation &&
    message.previousTurnId !== undefined &&
    !!agent.turnId &&
    agent.turnId !== message.previousTurnId &&
    agent.sinceMs >= message.atMs &&
    (expected.startsWith(prompt) || prompt.startsWith(expected))
  )
}
/** Why chat may ask for status hooks beside the composer: missing, unreadable, or never possible. */
export type HooksNotice = 'missing' | 'failed' | 'unsupported'
/** Composer status strings matched by severity and tray-action logic. */
export const COMPOSER_STATUS = {
  disconnected: 'Session service disconnected',
  startingLeadPrefix: 'Starting Lead',
  startupFailed: 'Lead startup failed',
  waitingForPrompt: 'Waiting for ready prompt…',
  ready: 'Ready',
  unsupportedAgent: 'Chat can’t message this agent',
  checkingHooks: 'Checking agent status integration…',
  needsHooks: 'Chat needs agent status integration',
  sendToStart: 'Send to start or resume',
  answerInTerminal: 'Answer in terminal',
  working: 'Agent is working',
  interruptToSend: 'Not confirmed ready: Interrupt to send',
  waitingForAgent: 'Waiting for the agent',
  pauseAuto: 'Pause Auto in the Auto mode panel to resume manual coding',
  sendToReconnect: 'Send to reconnect',
  readyToStart: 'Ready to start chat',
  chooseAgent: 'Choose an available Chat agent in Settings',
  connecting: 'Connecting…',
  restoringContext: 'Restoring context…',
} as const
/**
 * The composer's primary action and status for a nonempty draft. Agents whose hooks confirm the
 * turn (working, asking for input, or a submission not yet acknowledged) queue until their next
 * ready prompt; an unconfirmed state, such as after Esc, may never report one, so it doesn't. A hook-confirmed ready prompt is sendable whatever the
 * installed-hooks check says, since a session's login shell may point the provider at another
 * configuration; that check refuses only starting or resuming an agent, which could never report
 * a ready prompt without hooks.
 */
export function composerStatus({
  pending,
  connected,
  provider,
  installed,
  session,
  ready,
}: {
  pending: boolean
  connected: boolean
  /** The agent's provider; `null` for none Chat can message, `undefined` while unknown. */
  provider: import('../types').AgentProvider | null | undefined
  installed: HooksCheck | undefined
  session: SessionState | undefined
  /** `promptReady` for the session. */
  ready: boolean
}): { label: string; sendable: boolean; action: 'send' | 'queue' | 'none'; notice?: HooksNotice } {
  if (!connected || (session?.running && (session.disconnected || session.interrupted)))
    return { label: COMPOSER_STATUS.disconnected, sendable: false, action: 'none' }
  const running = !!session?.running
  const agent = session?.status?.agent
  const reporting = sessionReportedHooks(session) || (running && !!agent?.authoritative)
  const notice = reporting
    ? undefined
    : installed === false
      ? 'missing'
      : installed === 'failed'
        ? 'failed'
        : undefined
  if (running && session.chatStartup === 'pending') {
    if (notice)
      return { label: COMPOSER_STATUS.needsHooks, sendable: false, action: 'none', notice }
    if (bootstrapFailed(session))
      return { label: COMPOSER_STATUS.startupFailed, sendable: false, action: 'none' }
    return {
      label: `${COMPOSER_STATUS.startingLeadPrefix} · ${providerLabel(provider ?? 'codex')}…`,
      sendable: false,
      action: 'none',
    }
  }
  if (pending) return { label: COMPOSER_STATUS.waitingForPrompt, sendable: false, action: 'none' }
  if (running && ready) return { label: COMPOSER_STATUS.ready, sendable: true, action: 'send' }
  if (provider === null)
    return {
      label: COMPOSER_STATUS.unsupportedAgent,
      sendable: false,
      action: 'none',
      notice: 'unsupported',
    }
  if (!running) {
    if (provider === undefined || installed === undefined)
      return { label: COMPOSER_STATUS.checkingHooks, sendable: false, action: 'none' }
    if (installed !== true)
      return { label: COMPOSER_STATUS.needsHooks, sendable: false, action: 'none', notice }
    return { label: COMPOSER_STATUS.sendToStart, sendable: true, action: 'send' }
  }
  // Only a hook-confirmed turn reports its end; Esc or an answered prompt leaves no hook to wait on.
  const queueable = !!agent?.authoritative && agent.state !== 'ended'
  return {
    label:
      agent?.state === 'needsInput'
        ? COMPOSER_STATUS.answerInTerminal
        : queueable
          ? COMPOSER_STATUS.working
          : !reporting && installed === false
            ? COMPOSER_STATUS.needsHooks
            : agent
              ? COMPOSER_STATUS.interruptToSend
              : COMPOSER_STATUS.waitingForAgent,
    sendable: queueable,
    action: queueable ? 'queue' : 'none',
    notice,
  }
}
export interface SendContext {
  projectId: string
  task: string | null
  recipient: string
  generation: number
}
export interface SendPort {
  current: () => SendContext | undefined
  session: () => SessionState | undefined
  claim: () => Promise<void>
  /** Pastes and submits `text` in one acknowledged service request. */
  write: (text: string) => Promise<void>
  release: () => Promise<void>
  now?: () => number
  /** The submit time while a send is in flight, delivered or uncertain. Undefined on refusal. */
  onSubmit?: (atMs: number | undefined) => void
}
const sending = new Set<string>()
const deliveryListeners = new Set<() => void>()
export const isSending = (sid: string) => sending.has(sid)
export function followDeliveries(listener: () => void) {
  deliveryListeners.add(listener)
  return () => {
    deliveryListeners.delete(listener)
  }
}
/** One send per session, with scope and readiness checked around the claim. */
export async function deliverPrompt(
  context: SendContext,
  text: string,
  port: SendPort,
  submittedMs?: number | Submission,
  { force = false }: { force?: boolean } = {},
) {
  if (sending.has(context.recipient))
    throw new Error('A message is already pending for this session')
  const current = () => {
    const c = port.current()
    if (
      !c ||
      c.projectId !== context.projectId ||
      c.task !== context.task ||
      c.recipient !== context.recipient ||
      c.generation !== context.generation
    )
      throw new Error('The worktree or recipient changed. Your draft was kept.')
    if (force && !forceable(port.session()) && !promptReady(port.session(), submittedMs))
      throw new Error(
        'The agent is not confirmed working, or is waiting for an answer. Your draft was kept.',
      )
    if (!force && !promptReady(port.session(), submittedMs))
      throw new Error('The agent is not at a ready prompt. Your draft was kept.')
  }
  sending.add(context.recipient)
  let claimed = false
  try {
    current()
    await port.claim()
    claimed = true
    current()
    port.onSubmit?.(port.now?.() ?? Date.now())
    try {
      await port.write(text)
    } catch (error) {
      const failure = error as { uncertain?: boolean } | null | undefined
      if (!failure?.uncertain) port.onSubmit?.(undefined)
      throw error
    }
  } finally {
    if (claimed) await port.release().catch(() => {})
    sending.delete(context.recipient)
    // Let the caller clear its sent draft before background queues attempt another delivery.
    setTimeout(() => {
      for (const listener of deliveryListeners) listener()
    }, 0)
  }
}

/** Resume must succeed before the composer claims the run or attempts message delivery. */
export async function resumeRecipient(sid: string, requestId: string, claim: () => Promise<void>) {
  // The person's own message resumes it, like a manual launch.
  await sessionResume(sid, requestId, true).catch((e) => {
    throw launchFailure(e)
  })
  void warnAfterResume(sid)
  await claim()
}

/** Startup is a bounded wait, cancelled immediately when its captured scope or process changes. */
export async function waitForPrompt(
  context: SendContext,
  port: Pick<SendPort, 'current' | 'session' | 'now'> & {
    wait?: (ms: number) => Promise<void>
    /** The agent's provider; `null` for none Chat can message, which never report a prompt. */
    provider?: import('../types').AgentProvider | null
    /** Startup coordination may consume the first ready turn before the user's draft. */
    allowWorking?: boolean
  },
) {
  const now = port.now ?? Date.now
  const began = now()
  for (;;) {
    const current = port.current()
    const session = port.session()
    if (
      !current ||
      current.projectId !== context.projectId ||
      current.task !== context.task ||
      current.recipient !== context.recipient ||
      current.generation !== context.generation ||
      !session?.running
    )
      throw new Error('The worktree or session changed. Your draft was kept.')
    if (session.status?.agent?.state === 'needsInput')
      throw new Error('The agent needs input in its terminal.')
    if (bootstrapFailed(session)) {
      const reason = session.status?.modelRejected ?? session.status?.agent?.message
      throw new Error(
        reason
          ? `Lead startup failed: ${reason}`
          : 'Lead startup failed. Check its terminal or restart the agent.',
      )
    }
    if (promptReady(session)) return
    if (
      port.allowWorking &&
      session.chatStartup !== 'pending' &&
      session.status?.agent?.authoritative &&
      session.status.agent.state === 'working'
    )
      return
    // The composer adds hook advice from installed state: `authoritative` can't tell an Esc apart.
    if (now() - began >= 30000)
      throw new Error(
        session.chatStartup === 'pending'
          ? 'Couldn’t confirm Lead readiness. Your message hasn’t been sent.'
          : port.provider === null
            ? 'No ready prompt after 30 seconds. Chat can message only Claude, Codex, Antigravity and Muse agents, and OpenCode local models; open the terminal to continue.'
            : 'No ready prompt after 30 seconds. Retry, or restart the agent.',
      )
    await (port.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))))(
      100,
    )
  }
}

const submitted = new Map<string, Submission & { generation: number }>()
export function lastSubmission(sid: string, generation: number | undefined) {
  const stamp = submitted.get(sid)
  return stamp?.generation === generation ? stamp : undefined
}

/** Release the readiness gate for the specific attempt the user resolved. */
export function clearUnconfirmedSubmission({
  sessionId,
  generation,
  atMs,
}: Pick<NonNullable<SimpleUi['unconfirmed']>, 'sessionId' | 'generation' | 'atMs'>) {
  if (lastSubmission(sessionId, generation)?.atMs === atMs) submitted.delete(sessionId)
}

/**
 * Resolve an unconfirmed composer message as sent: logs the prompt, settles its lead notes,
 * clears the submission stamp when resolved manually, and clears the draft if it still matches.
 */
export function resolveUnconfirmedSent(
  scopeKey: string,
  projectId: string,
  task: string | null,
  manual = false,
) {
  const message = useSimpleUi.getState().worktrees[scopeKey]?.unconfirmed
  if (!message || !projectId || isSending(message.sessionId)) return false
  logSimple(projectId, task, {
    kind: 'prompt',
    sessionId: message.sessionId,
    generation: message.generation,
    text: message.text,
    stage: message.stage,
    mentions: message.mentions,
    atMs: message.atMs,
  })
  void settleLeadNotes(projectId, task, message.noteIds ?? [])
  const latest = useSimpleUi.getState().worktrees[scopeKey]
  const matches =
    !!latest &&
    sentFromDraft(message.text, latest.draft, latest.mentions, useStore.getState().stories)
  if (manual) clearUnconfirmedSubmission(message)
  useSimpleUi.getState().patch(scopeKey, {
    unconfirmed: undefined,
    ...(manual ? { composerError: undefined } : {}),
    ...(matches ? { draft: '', mentions: [] } : {}),
  })
  return true
}

/** Clear an unconfirmed composer reservation while keeping the draft for an explicit retry. */
export function resolveUnconfirmedRetry(scopeKey: string) {
  const message = useSimpleUi.getState().worktrees[scopeKey]?.unconfirmed
  if (!message || isSending(message.sessionId)) return false
  clearUnconfirmedSubmission(message)
  useSimpleUi.getState().patch(scopeKey, { unconfirmed: undefined, composerError: undefined })
  return true
}

/** Shared delivery for the composer and background queues, including chats no longer selected. */
export async function sendToSession({
  projectId,
  task,
  sid,
  generation,
  text,
  mentions,
  stage,
  force = false,
  current,
}: {
  projectId: string
  task: string | null
  sid: string
  generation: number
  text: string
  mentions: string[]
  stage: SimpleStage
  force?: boolean
  current?: () => SendContext | undefined
}) {
  const key = simpleKey(projectId, task)
  if (useSimpleUi.getState().worktrees[key]?.unconfirmed)
    throw new Error(
      'The previous message delivery is unconfirmed. Inspect the terminal and resolve it before sending again.',
    )
  const captured = { projectId, task, recipient: sid, generation }
  const previousSubmission = lastSubmission(sid, generation)
  await deliverPrompt(
    captured,
    text,
    {
      current:
        current ??
        (() => ({ ...captured, generation: useStore.getState().sessions[sid]?.generation ?? -1 })),
      session: () => useStore.getState().sessions[sid],
      claim: () => claimAuthority(sid),
      write: async (message) => {
        // Work started from the regular views reaches the lead here, after the user's own words.
        // A control command takes none: the provider would read them as its arguments.
        const notes = isControlCommand(composerCommand(message))
          ? { text: '', ids: [] }
          : leadNotes(projectId, task, sid)
        useSimpleUi.getState().patch(key, {
          unconfirmed: {
            sessionId: sid,
            generation,
            text: message,
            stage,
            mentions,
            // deliverPrompt stamped this submission immediately before calling write.
            atMs: lastSubmission(sid, generation)!.atMs,
            previousTurnId: useStore.getState().sessions[sid]?.status?.agent?.turnId ?? null,
            noteIds: notes.ids,
          },
        })
        try {
          await terminalPrompt(
            sid,
            generation,
            notes.text ? `${message}\n\n${notes.text}` : message,
            force,
          )
          useSimpleUi.getState().patch(key, { unconfirmed: undefined })
          void settleLeadNotes(projectId, task, notes.ids)
        } catch (error) {
          const failure = error as { uncertain?: boolean } | null | undefined
          if (!failure?.uncertain) useSimpleUi.getState().patch(key, { unconfirmed: undefined })
          throw error
        }
      },
      onSubmit: (atMs) => {
        if (atMs === undefined) {
          if (previousSubmission) submitted.set(sid, previousSubmission)
          else submitted.delete(sid)
        } else {
          const session = useStore.getState().sessions[sid]
          submitted.set(sid, {
            generation,
            atMs,
            ...(composerCommand(text) === COMPACT_COMMAND ? { compact: true } : {}),
            previousTurnId:
              force && !promptReady(session, lastSubmission(sid, generation))
                ? (session?.status?.agent?.turnId ?? undefined)
                : undefined,
          })
        }
      },
      release: () => releaseAuthority(sid),
    },
    lastSubmission(sid, generation),
    { force },
  )
  logSimple(projectId, task, {
    kind: 'prompt',
    stage,
    sessionId: sid,
    generation,
    atMs: lastSubmission(sid, generation)?.atMs,
    text,
    mentions,
  })
  persistReplies(sid, generation, useStore.getState().sessions[sid]?.replies ?? [])
}

/** Status labels that describe a normal resting or working state and stay hidden in the composer. */
const NORMAL_STATUSES: ReadonlySet<string> = new Set([
  COMPOSER_STATUS.ready,
  COMPOSER_STATUS.working,
  COMPOSER_STATUS.sendToStart,
  COMPOSER_STATUS.readyToStart,
  COMPOSER_STATUS.sendToReconnect,
])

/** Status labels for transient startup or connection progress, kept quiet beside the send button. */
const INFO_STATUSES: ReadonlySet<string> = new Set([
  COMPOSER_STATUS.waitingForPrompt,
  COMPOSER_STATUS.checkingHooks,
  COMPOSER_STATUS.connecting,
  COMPOSER_STATUS.restoringContext,
  COMPOSER_STATUS.waitingForAgent,
])

/** Whether a composer status string represents a normal state that should stay hidden. */
export function normalStatus(label: string | undefined): boolean {
  return !label || NORMAL_STATUSES.has(label)
}

/**
 * Severity of a non-normal composer status string:
 * - `'normal'`: hidden resting/working state
 * - `'info'`: transient startup or connection progress
 * - `'warning'`: user action needed (e.g. input wait, hooks setup, Auto active, interrupt needed)
 * - `'error'`: hard connectivity failure
 */
export function composerStatusSeverity(
  label: string | undefined,
): 'normal' | 'info' | 'warning' | 'error' {
  if (normalStatus(label)) return 'normal'
  if (label === COMPOSER_STATUS.disconnected || label === COMPOSER_STATUS.startupFailed)
    return 'error'
  if (label?.startsWith(COMPOSER_STATUS.startingLeadPrefix) || (label && INFO_STATUSES.has(label)))
    return 'info'
  return 'warning'
}

/** Composer status when Auto owns the worktree or no recipient session exists yet. */
export function idleComposerStatus({
  autoActive,
  hasTeam,
  hasProject,
  hasPreset,
  pending,
  connected,
  provider,
  installed,
}: {
  autoActive: boolean
  hasTeam: boolean
  hasProject: boolean
  hasPreset: boolean
  pending: boolean
  connected: boolean
  /** Selected preset's provider when starting or reconnecting; `null` for unsupported. */
  provider?: import('../types').AgentProvider | null
  installed?: HooksCheck
}): { label: string; sendable: boolean; action: 'send' | 'queue' | 'none'; notice?: HooksNotice } {
  if (autoActive)
    return { label: COMPOSER_STATUS.pauseAuto, sendable: false, action: 'none', notice: undefined }
  if (!hasTeam && !(hasProject && hasPreset))
    return {
      label: COMPOSER_STATUS.chooseAgent,
      sendable: false,
      action: 'none',
      notice: undefined,
    }
  if (hasProject && (hasTeam || hasPreset)) {
    if (provider === null)
      return {
        label: COMPOSER_STATUS.unsupportedAgent,
        sendable: false,
        action: 'none',
        notice: 'unsupported',
      }
    if (installed === false || installed === 'failed')
      return {
        label: COMPOSER_STATUS.needsHooks,
        sendable: false,
        action: 'none',
        notice: installed === false ? 'missing' : 'failed',
      }
    if (provider !== undefined && installed === undefined)
      return {
        label: COMPOSER_STATUS.checkingHooks,
        sendable: false,
        action: 'none',
        notice: undefined,
      }
  }
  return {
    label: hasTeam ? COMPOSER_STATUS.sendToReconnect : COMPOSER_STATUS.readyToStart,
    sendable: !pending && hasProject && connected && (hasTeam || hasPreset),
    action: 'none' as const,
    notice: undefined,
  }
}

export type ComposerSendMode = 'send' | 'queue' | 'stop'

/**
 * Primary circular composer button mode and disabled state:
 * - Draft present, agent working → `queue` (unless the draft is a control command like `/clear`).
 * - Draft present, agent ready → `send`.
 * - Empty draft, agent working and interruptible → `stop`.
 * - Otherwise → disabled `send`.
 */
export function composerSendAction({
  hasDraft,
  sendable,
  action,
  command,
  canInterrupt,
  pending,
  unconfirmed,
  attaching,
}: {
  hasDraft: boolean
  sendable: boolean
  action: 'send' | 'queue' | 'none'
  command: ComposerCommand | undefined
  canInterrupt: boolean
  pending: boolean
  unconfirmed: boolean
  attaching: boolean
}): { mode: ComposerSendMode; disabled: boolean } {
  if (!hasDraft) {
    if (canInterrupt) return { mode: 'stop', disabled: pending }
    return { mode: 'send', disabled: true }
  }
  const disabled = unconfirmed || !sendable || attaching
  if (action === 'queue' && !isControlCommand(command)) return { mode: 'queue', disabled }
  return { mode: 'send', disabled }
}

/** The image files among pasted or dropped items, in order. */
export function imageFiles(files: Iterable<File> | ArrayLike<File> | null | undefined): File[] {
  return Array.from(files ?? []).filter((f) => f.type.startsWith('image/'))
}

/**
 * Insert one `Image: <path>` line per saved image at the caret, on lines of their own, so the
 * agent reads each file by its path. Returns the draft and the caret after the inserted lines.
 */
export function withImages(draft: string, caret: number, paths: readonly string[]) {
  if (!paths.length) return { draft, caret }
  const at = Math.max(0, Math.min(caret, draft.length))
  const before = draft.slice(0, at)
  const after = draft.slice(at)
  const lines = paths.map((p) => `Image: ${p}`).join('\n')
  const lead = before && !before.endsWith('\n') ? '\n' : ''
  const trail = after && !after.startsWith('\n') ? '\n' : ''
  const inserted = lead + lines + trail
  return { draft: before + inserted + after, caret: at + lead.length + lines.length }
}
