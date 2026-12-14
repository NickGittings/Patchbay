// Patchbay's status plugin for OpenCode. Patchbay rewrites this file when it launches an
// OpenCode local model; edits are lost. It reports the session's turns, tools, approvals and
// questions to Patchbay's reporter as hook JSON, and hands back answers given in Chat.
import { spawn } from 'node:child_process'

const REPORTER = process.env.PATCHBAY_OPENCODE_REPORTER
const SERVER = process.env.PATCHBAY_OPENCODE_URL
const RESUMED = process.env.PATCHBAY_OPENCODE_SESSION
const GUARDED = process.env.PATCHBAY_SECRET_GUARD === '1'
/** OpenCode retries an unreachable server forever; its fifth retry comes after about 35 s. */
const RETRY_LIMIT = 5
/** The reporter ignores larger input, so a guarded call that size can't be checked. */
const INPUT_LIMIT = 1024 * 1024

const TOOLS = {
  bash: 'Bash',
  read: 'Read',
  write: 'Write',
  edit: 'Edit',
  multiedit: 'MultiEdit',
  apply_patch: 'apply_patch',
  grep: 'Grep',
  glob: 'Glob',
  list: 'LS',
  webfetch: 'WebFetch',
  websearch: 'WebSearch',
  task: 'Task',
  todowrite: 'TodoWrite',
}

// Module state: one OpenCode process shows one conversation, however often the plugin loads.
let api
let root = RESUMED || undefined
let started = false
let turn
/** The model answering the turn, as its server names it. */
let model
let assistant = { id: undefined, texts: new Map() }
/** The user rejected a request in the terminal, which ends the turn unless the model goes on. */
let rejected = false
/** Session id → parent id, or null for a conversation of its own. */
const parents = new Map()
/** Requests waiting for the user, and those already answered somewhere. */
const open = new Set()
const settled = new Set()
const answeredInChat = new Set()
let waiting
let queue = Promise.resolve()

function run(payload, request) {
  return new Promise((resolve, reject) => {
    const child = spawn(REPORTER, ['report-status', 'opencode'], {
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
    })
    // Once answered elsewhere, later events needn't wait for the reporter to close.
    const stop = () => {
      child.kill()
      resolve('')
    }
    if (request) waiting = { request, child, stop }
    let output = ''
    child.stdout.on('data', (data) => (output += data))
    child.stdin.on('error', () => {})
    child.on('error', reject)
    child.on('close', (code) => {
      if (waiting?.child === child) waiting = undefined
      if (code === 0) resolve(output)
      else reject(new Error(`The reporter ended with ${code}`))
    })
    child.stdin.end(payload)
  })
}

/** Report one event at a time, in order. A request holds later events until it is answered. */
function report(event, request) {
  const payload = JSON.stringify(event)
  const result = queue.then(() => (request && settled.has(request) ? '' : run(payload, request)))
  queue = result.catch(() => {})
  return result
}

const send = (name, fields) =>
  report({ hook_event_name: name, session_id: root, turn_id: turn, ...fields })
const notify = (name, fields) => void send(name, fields).catch(() => {})

/** Stop waiting for Chat: the request was answered, or its turn ended. */
function settle(request) {
  open.delete(request)
  settled.add(request)
  if (waiting?.request === request) waiting.stop()
}

function finish(name, fields) {
  for (const request of [...open]) settle(request)
  notify(name, fields)
  turn = undefined
  rejected = false
}

function start(source) {
  started = true
  turn = undefined
  notify('SessionStart', { source })
}

function rootOf(session) {
  let id = session
  for (let depth = 0; depth < 16 && parents.get(id); depth++) id = parents.get(id)
  return id
}

async function parentOf(session) {
  if (!parents.has(session)) {
    const found = await api.get({ url: `/session/${session}` }).catch(() => undefined)
    parents.set(session, found?.data?.parentID ?? null)
  }
  return parents.get(session)
}

/** A tool call in the names and fields Patchbay's reporter reads, without file contents. */
function toolFields(tool, args = {}) {
  const input = {}
  const copy = (to, from) => {
    if (typeof from === 'string') input[to] = from
  }
  copy('command', args.command ?? args.patchText)
  copy('file_path', args.filePath)
  copy('path', args.path)
  copy('pattern', args.pattern)
  copy('glob', args.include)
  copy('url', args.url)
  copy('description', args.description)
  if (Array.isArray(args.todos)) input.todos = args.todos.filter((t) => t?.status !== 'cancelled')
  return { tool_name: TOOLS[tool] ?? tool, tool_input: input }
}

function permissionFields({ permission, patterns, metadata = {} }) {
  const fields = toolFields(permission, {
    command: metadata.command,
    filePath: metadata.filepath,
    url: metadata.url,
  })
  const subject = (patterns ?? []).join(', ')
  if (subject) fields.tool_input.description = subject
  return fields
}

const questionFields = (questions) => ({
  tool_name: 'AskUserQuestion',
  tool_input: {
    questions: questions.map(({ question, header, options, multiple }) => ({
      question,
      header,
      options,
      multiSelect: !!multiple,
    })),
  },
})

/** Chat sends one string per question; several choices arrive joined by commas. */
function questionAnswers(questions, answers) {
  return answers.map((answer, index) => {
    const { multiple, options = [] } = questions[index]
    if (!multiple) return [answer]
    const labels = new Set(options.map((o) => o.label))
    const chosen = answer.split(', ')
    return chosen.every((label) => labels.has(label)) ? chosen : [answer]
  })
}

/** Offer a permission or question to Chat. Without an answer, the terminal's dialog decides. */
function ask(request, name, fields, reply) {
  open.add(request)
  report({ hook_event_name: name, session_id: root, turn_id: turn, ...fields }, request)
    .then(async (output) => {
      if (!output || settled.has(request)) return
      const { url, body } = reply(JSON.parse(output))
      answeredInChat.add(request)
      await api.post({ url, body, headers: { 'Content-Type': 'application/json' } })
    })
    .catch(() => {})
}

/** A request ended: the turn goes on, unless the user rejected it in the terminal. */
function answered({ requestID, sessionID }, refused) {
  const here = open.has(requestID)
  settle(requestID)
  if (!here || !turn || answeredInChat.has(requestID)) return
  if (refused && sessionID === root) rejected = true
  else notify('PermissionDecided')
}

/**
 * End the turn because the local model can't be used at all. Patchbay shows such a failure
 * wherever it waits for the agent, with where to fix it, if the text names the model.
 */
const unusable = (problem) =>
  finish('StopFailure', { message: `${model} at ${SERVER} ${problem}`, error: 'model_not_found' })

function onEvent({ type, properties: p }) {
  const session = p?.sessionID
  switch (type) {
    case 'session.created':
    case 'session.updated':
      parents.set(p.info.id, p.info.parentID ?? null)
      return
    case 'message.updated':
      if (p.info.sessionID !== root || p.info.role !== 'assistant' || p.info.summary) return
      if (p.info.id === assistant.id) return
      assistant = { id: p.info.id, texts: new Map() }
      rejected = false
      return
    case 'message.part.updated':
      if (p.part.type === 'text' && p.part.messageID === assistant.id && !p.part.synthetic)
        assistant.texts.set(p.part.id, p.part.text)
      return
  }
  // Subagents' requests wait for the user too, so they count as the conversation's.
  if (!turn || !session || rootOf(session) !== root) return
  switch (type) {
    case 'permission.asked':
      return ask(p.id, 'PermissionRequest', permissionFields(p), ({ hookSpecificOutput }) => {
        const { behavior, message } = hookSpecificOutput.decision
        return {
          url: `/permission/${p.id}/reply`,
          body: behavior === 'allow' ? { reply: 'once' } : { reply: 'reject', message },
        }
      })
    case 'question.asked':
      return ask(p.id, 'PreToolUse', questionFields(p.questions), (answers) => ({
        url: `/question/${p.id}/reply`,
        body: { answers: questionAnswers(p.questions, answers) },
      }))
    case 'permission.replied':
      return answered(p, p.reply === 'reject')
    case 'question.replied':
      return answered(p, false)
    case 'question.rejected':
      return answered(p, true)
    case 'session.status':
      if (p.status.type === 'retry' && p.status.attempt >= RETRY_LIMIT) {
        unusable(`isn't answering: ${p.status.message}`)
        void api.post({ url: `/session/${root}/abort` }).catch(() => {})
      }
      return
  }
  if (session !== root) return
  if (type === 'session.error') {
    const { name, data } = p.error ?? {}
    if (name === 'MessageAbortedError') return finish('Interrupt')
    const message = data?.message || name || 'OpenCode reported an error'
    // A rejected token, a wrong URL or a model the server doesn't have.
    const refused =
      [401, 403, 404].includes(data?.statusCode) ||
      String(data?.responseBody ?? '').includes('model_not_found')
    return refused
      ? unusable(`refused the request: ${message}`)
      : finish('StopFailure', { message })
  }
  if (type === 'session.idle') {
    const reply = [...assistant.texts.values()].join('\n\n')
    if (rejected) finish('Interrupt')
    else finish('Stop', reply.trim() ? { last_assistant_message: reply } : {})
  }
}

export const PatchbayStatus = async ({ client }) => {
  if (!REPORTER) return {}
  api = client._client
  // A resumed conversation sends nothing until its next prompt.
  if (RESUMED && !started) start('resume')
  return {
    event: async ({ event }) => onEvent(event),
    'chat.message': async ({ sessionID }, { message, parts }) => {
      if (await parentOf(sessionID)) return
      if (!started || sessionID !== root) {
        root = sessionID
        // A start in another conversation must say so, or it reads as a nested run.
        start(started ? 'clear' : 'startup')
      }
      // A message sent during a turn joins it.
      if (turn) return
      turn = message.id
      model = message.model?.modelID
      assistant = { id: undefined, texts: new Map() }
      const prompt = parts
        .filter((part) => part.type === 'text' && !part.synthetic)
        .map((part) => part.text)
        .join('\n')
      notify('UserPromptSubmit', { prompt })
    },
    'tool.execute.before': async ({ tool, sessionID }, { args }) => {
      // Questions report when their dialog opens, and can't read files.
      if (tool === 'question') return
      const own = sessionID === root && !!turn
      if (!GUARDED) {
        if (own) notify('PreToolUse', toolFields(tool, args))
        return
      }
      const fields = { ...toolFields(tool, args), ...(own ? {} : { agent_id: sessionID }) }
      let output
      try {
        if (JSON.stringify(fields).length * 3 > INPUT_LIMIT) throw new Error('Too large to check')
        output = await send('PreToolUse', fields)
      } catch {
        throw new Error("Patchbay couldn't check this call for secret files, so it was blocked.")
      }
      const decision = output ? JSON.parse(output).hookSpecificOutput : undefined
      if (decision?.permissionDecision === 'deny')
        throw new Error(decision.permissionDecisionReason)
    },
    'tool.execute.after': async ({ tool, sessionID, args }) => {
      if (sessionID === root && turn && tool !== 'question')
        notify('PostToolUse', toolFields(tool, args))
    },
  }
}
