import { beforeEach, expect, test, vi } from 'vitest'
vi.mock('./providerAuth', () => ({ checkProviderAuth: vi.fn(async () => ({ state: 'signedIn' })) }))
vi.mock('./ipc', async (original) => ({
  ...(await original<typeof import('./ipc')>()),
  agentModels: vi.fn(),
}))
import { useStore } from '../store'
import {
  MERGE_SCOPE,
  REVIEW_SCOPE,
  type DeviceManifest,
  type SessionRecord,
  type SessionState,
} from '../types'
import {
  listsModels,
  loadModels,
  modelFor,
  ownModel,
  otherModelPresets,
  presetLabel,
  rejectionMessage,
  rejectionText,
  restoredAgentModels,
  retryTerminal,
  sameAgentModels,
  setModel,
  useModelLists,
  validModel,
  withModel,
  modelProvider,
} from './agentModels'
import { agentModels } from './ipc'
import type { ProviderJob } from './orchestration'

const preset = (id: string, patch: Partial<DeviceManifest> = {}): DeviceManifest => ({
  id,
  name: id,
  command: id,
  kind: 'agent',
  category: 'agent',
  source: 'builtin',
  ...patch,
})
const claude = preset('claude', { adapter: 'claude' })
const codex = preset('codex', { adapter: 'codex' })

beforeEach(() => {
  vi.resetAllMocks()
  useStore.setState(useStore.getInitialState())
  useModelLists.setState({}, true)
})

test('restoring keeps valid choices and drops anything malformed', () => {
  expect(
    restoredAgentModels({
      chat: { claude: 'opus' },
      review: { claude: 'has space', codex: 'gpt-5', muse: 3, '': 'x' },
      fix: ['opus'],
      merge: { claude: '--flag' },
      unknown: { claude: 'opus' },
    }),
  ).toEqual({ chat: { claude: 'opus' }, review: { codex: 'gpt-5' } })
  for (const value of [undefined, null, 'opus', ['opus'], 3])
    expect(restoredAgentModels(value)).toEqual({})
})

test('a model id is one plain argument', () => {
  for (const id of ['opus', 'opus[1m]', 'vendor/model:free', 'é'.repeat(200)])
    expect(validModel(id)).toBe(true)
  for (const id of ['', ' ', 'a b', 'a\nb', '-m', 'a"b', '%PATH%', 'x'.repeat(201)])
    expect(validModel(id)).toBe(false)
})

test('each role keeps a choice per preset, so switching away and back restores it', () => {
  setModel('implement', 'claude', 'opus')
  setModel('implement', 'codex', 'gpt-5')
  setModel('review', 'claude', 'haiku')
  expect(modelFor('implement', claude)).toBe('opus')
  expect(modelFor('implement', codex)).toBe('gpt-5')
  expect(modelFor('implement', claude)).toBe('opus')
  expect(modelFor('review', claude)).toBe('haiku')
  expect(modelFor('chat', claude)).toBeUndefined()
  setModel('implement', 'codex', '')
  expect(useStore.getState().workspaceSettings.agentModels).toEqual({
    implement: { claude: 'opus' },
    review: { claude: 'haiku' },
  })
})

test('Default launches a preset exactly as before', () => {
  expect(withModel(claude, 'plan')).toEqual(claude)
  setModel('plan', 'claude', 'opus')
  expect(withModel(claude, 'plan')).toEqual({ ...claude, model: 'opus' })
  // Another role's model never carries over.
  expect(withModel(withModel(claude, 'plan'), 'fix')).toEqual(claude)
})

test('a terminal finds the choice of the preset it was made from', () => {
  setModel('chat', 'claude', 'opus')
  const terminal = { ...claude, id: 'chat-1', device: 'claude' }
  expect(withModel(terminal, 'chat').model).toBe('opus')
})

test('local models and unknown programs have no choice; OpenRouter has no list', () => {
  const local = preset('lm', { command: 'PATCHBAY_LOCAL_MODEL=lm claude', source: 'local' })
  const odd = preset('odd', { command: 'my-agent' })
  for (const p of [local, odd]) {
    setModel('plan', p.id, 'opus')
    expect(modelFor('plan', p)).toBeUndefined()
    expect(listsModels(p)).toBe(false)
  }
  expect(listsModels(claude)).toBe(true)
})

test('labels name the chosen model, else the one in the preset’s command', () => {
  expect(presetLabel(claude, 'plan')).toBe('claude')
  const own = preset('mine', { command: 'claude --model "opus[1m]"', adapter: 'claude' })
  expect(ownModel(own)).toBe('opus[1m]')
  expect(ownModel({ command: 'codex -m gpt-5' })).toBe('gpt-5')
  expect(ownModel({ command: 'claude --model=$MODEL' })).toBeUndefined()
  expect(presetLabel(own, 'plan')).toBe('mine · opus[1m]')
  setModel('plan', 'mine', 'haiku')
  expect(presetLabel(own, 'plan')).toBe('mine · haiku')
})

test('a retry sends the role’s current model, and no terminal when none can apply', () => {
  const run = { kind: 'scan', coordinator: null } as const
  const job = (state: ProviderJob['state'], terminal: object) =>
    ({ id: 'j', state, terminal: { kind: 'agent', ...terminal } }) as ProviderJob
  const known = { id: 'claude', name: 'Claude', command: 'claude', model: 'old' }
  setModel('scan', 'claude', 'opus')
  expect(retryTerminal(run, job('failed', known))).toMatchObject({ id: 'claude', model: 'opus' })
  setModel('scan', 'claude', '')
  expect(retryTerminal(run, job('failed', known))).not.toHaveProperty('model')
  expect(retryTerminal(run, job('launching', known))).toBeUndefined()
  // Core starts a wrapper script but refuses it as a retry's agent, so it relaunches as it was.
  const wrapper = { id: 'odd', name: 'Odd', command: './my-agent.sh' }
  expect(retryTerminal(run, job('failed', wrapper))).toBeUndefined()
})

test('choices compare by content, in any order', () => {
  expect(
    sameAgentModels(
      { chat: { a: 'x', b: 'y' }, plan: { a: 'x' } },
      { plan: { a: 'x' }, chat: { b: 'y', a: 'x' } },
    ),
  ).toBe(true)
  expect(sameAgentModels({ chat: { a: 'x' } }, { chat: { a: 'y' } })).toBe(false)
  expect(sameAgentModels({ chat: { a: 'x' } }, {})).toBe(false)
})

test('a provider’s models are read once, until refreshed, and survive a failed refresh', async () => {
  const models = [{ id: 'gpt-5', name: 'GPT-5' }]
  vi.mocked(agentModels).mockResolvedValueOnce(models)
  await loadModels('codex')
  await loadModels('codex')
  expect(agentModels).toHaveBeenCalledOnce()
  expect(useModelLists.getState().codex).toEqual({ models })
  vi.mocked(agentModels).mockRejectedValueOnce('codex is not installed')
  await loadModels('codex', true)
  expect(useModelLists.getState().codex).toEqual({ models, error: 'codex is not installed' })
})

test('a rejection names the role, model and provider', () => {
  // The same text as core's `adapters::rejection_message`.
  expect(rejectionMessage('Builder', 'x', 'codex', 'The model is not supported.')).toBe(
    "Builder can't use model ‘x’ (Codex): The model is not supported. Choose another in Settings → Agent roles.",
  )
  const record = {
    metadata: { componentId: REVIEW_SCOPE, kind: 'agent', adapter: 'claude', model: 'x' },
    spec: {},
  } as SessionRecord
  const session = { status: { modelRejected: 'It may not exist.' } } as SessionState
  expect(rejectionText(record, session)).toMatch(/^Reviewer can't use model ‘x’ \(Claude\): It may/)
  expect(
    rejectionText(
      { ...record, metadata: { ...record.metadata, componentId: MERGE_SCOPE } },
      session,
    ),
  ).toMatch(/^Merge can't use model ‘x’ \(Claude\): It may/)
  expect(
    rejectionText({ ...record, spec: { purpose: 'chat' } } as unknown as SessionRecord, session),
  ).toMatch(/^Lead can't/)
  expect(rejectionText(record, { status: {} } as SessionState)).toBeUndefined()
  expect(rejectionText(undefined, session)).toBeUndefined()
})

test('a preset behind a wrapper takes only Default, a provider-named script does not', () => {
  const preset = (command: string) => ({ id: 'p', command, adapter: 'claude' as const })
  expect(modelProvider(preset('caffeinate -i claude'))).toBeNull()
  expect(modelProvider(preset('npx @anthropic-ai/claude-code'))).toBeNull()
  expect(modelProvider(preset('./claude.sh'))).toBe('claude')
  expect(modelProvider(preset('claude --append-system-prompt "a; b"'))).toBe('claude')
})

test('-m names a model only for Codex and Muse', () => {
  expect(ownModel({ command: 'codex -m gpt' })).toBe('gpt')
  expect(ownModel({ command: 'muse -mgpt' })).toBe('gpt')
  expect(ownModel({ command: 'python -m aider' })).toBeUndefined()
  expect(ownModel({ command: 'aider --model gpt' })).toBe('gpt')
})

test('a rejection’s remedy fits the lead and a hand-added agent', () => {
  const session = { status: { modelRejected: 'No.' } } as SessionState
  const record = (componentId: string, spec = {}) =>
    ({
      metadata: { componentId, kind: 'agent', adapter: 'claude', model: 'x', name: 'Mine' },
      spec,
    }) as SessionRecord
  expect(rejectionText(record(REVIEW_SCOPE, { purpose: 'chat' }), session)).toMatch(
    /lead picker\.$/,
  )
  expect(rejectionText(record('web'), session)).toBe(
    "Mine can't use model ‘x’ (Claude): No. Change the model in this agent’s command or profile.",
  )
})

test('OpenCode keeps its local model, named as its server names it', () => {
  const command =
    'PATCHBAY_LOCAL_MODEL=lan PATCHBAY_OPENCODE_URL=http://h/v1 opencode --model pb-lan/qwen/coder'
  expect(ownModel({ command })).toBe('qwen/coder')
  expect(modelProvider({ id: 'lan', command, adapter: 'opencode' })).toBeNull()
  expect(rejectionMessage('Builder', 'qwen/coder', 'opencode', 'model not found.')).toBe(
    "Builder can't use model ‘qwen/coder’ (OpenCode): model not found. Start its server, or correct its model or Server URL in Settings → Local models and presets.",
  )
})

test('a signed-out provider reports why without losing the saved model', async () => {
  const { checkProviderAuth } = await import('./providerAuth')
  vi.mocked(checkProviderAuth).mockResolvedValueOnce({
    provider: 'codex',
    state: 'signedOut',
    message: 'Sign in to Codex',
  })
  setModel('chat', 'codex', 'my-model')
  await loadModels('codex', true)
  expect(useModelLists.getState().codex?.error).toBe('Sign in to Codex')
  expect(modelFor('chat', preset('codex'))).toBe('my-model')
})

test('other presets exclude inline and council models while keeping draft choices across reassignment', () => {
  const agents = [claude, codex, preset('muse'), preset('unknown')]
  const draft = { review: { claude: 'opus', codex: 'gpt-5' } }
  expect(otherModelPresets(agents, [claude], ['claude', 'muse'])).toEqual([codex])
  expect(modelFor('review', codex, draft)).toBe('gpt-5')
  expect(otherModelPresets(agents, [codex], ['muse'])).toEqual([claude])
  expect(modelFor('review', claude, draft)).toBe('opus')
  expect(otherModelPresets(agents, [claude, codex], ['muse'])).toEqual([])
  const leadCopy = { ...claude, id: 'lead-claude', device: 'claude' }
  expect(otherModelPresets([leadCopy, codex], [claude])).toEqual([codex])
  expect(otherModelPresets([claude, codex], [leadCopy])).toEqual([codex])
})
