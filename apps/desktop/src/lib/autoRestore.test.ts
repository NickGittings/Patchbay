import { expect, test } from 'vitest'
import { restoredAuto } from './autoRestore'

const saved = {
  runId: 'r',
  status: 'running',
  stage: 'fix',
  goal: 'Goal',
  effort: 'standard',
  merge: { mode: 'ask', destinationBranch: 'main' },
  device: 'claude',
  round: 1,
  log: [],
  sessionId: 's',
  sessionOwned: true,
  sessionStartedMs: 1000,
  sessionBrief: {
    sessionId: 's',
    auto: { goal: 'Goal', fixFloor: 'medium', effortNote: 'Note', commit: true },
  },
}

test('a restored run keeps a complete brief and owns only a session with a start time', () => {
  expect(restoredAuto(saved)).toMatchObject({
    status: 'paused',
    sessionOwned: true,
    sessionBrief: saved.sessionBrief,
  })
  expect(restoredAuto({ ...saved, sessionStartedMs: undefined })?.sessionOwned).toBe(false)
})

test('a brief the backend could not read is dropped', () => {
  const { effortNote: _, ...partial } = saved.sessionBrief.auto
  for (const auto of [
    partial,
    { ...saved.sessionBrief.auto, commit: 'yes' },
    { ...partial, fixFloor: 'odd' },
  ])
    expect(
      restoredAuto({ ...saved, sessionBrief: { sessionId: 's', auto } })?.sessionBrief,
    ).toBeUndefined()
  expect(
    restoredAuto({ ...saved, sessionBrief: { ...saved.sessionBrief, kickoff: { kind: 'other' } } })
      ?.sessionBrief,
  ).toBeUndefined()
})

test('a restored budget wait remains explicit while failed fixes cannot accept findings', () => {
  expect(restoredAuto({ ...saved, waitingFor: 'fixBudget' })?.waitingFor).toBe('fixBudget')
  expect(restoredAuto({ ...saved, waitingFor: 'unknown' })?.waitingFor).toBeUndefined()
  expect(restoredAuto({ ...saved, status: 'failed' })?.waitingFor).toBeUndefined()
})

test('a restored wait on an agent’s question stays marked, but not on a pause the user made', () => {
  const asked = { ...saved, waitingFor: 'agentInput' }
  // A live wait may have been answered while the app was closed.
  expect(restoredAuto({ ...asked, status: 'waitingOnYou' })?.waitingFor).toBeUndefined()
  expect(restoredAuto({ ...asked, status: 'paused', pauseKind: 'needsUser' })?.waitingFor).toBe(
    'agentInput',
  )
  expect(
    restoredAuto({ ...asked, status: 'paused', pauseKind: 'user' })?.waitingFor,
  ).toBeUndefined()
  expect(restoredAuto({ ...asked, status: 'stopped' })?.waitingFor).toBeUndefined()
})

test('per-stage agents survive a restore, and older runs keep their single preset', () => {
  expect(restoredAuto(saved)?.agents).toBeUndefined()
  expect(
    restoredAuto({
      ...saved,
      agents: { plan: 'claude', implement: 'codex', fix: '', merge: 7, other: 'x' },
    })?.agents,
  ).toEqual({ plan: 'claude', implement: 'codex' })
  expect(restoredAuto({ ...saved, agents: ['codex'] })?.agents).toBeUndefined()
})

test('parallel reviewers and their sessions survive a restore', () => {
  const restored = restoredAuto({
    ...saved,
    reviewers: ['claude', 'codex', 'codex', 3],
    laneSessions: [
      { sessionId: 'lane', startedMs: 5, turnSince: 8, observedWorking: true },
      { sessionId: 7 },
      { sessionId: 'x', requestId: 'r' },
      { sessionId: 'y', requestId: 9 },
    ],
  })
  expect(restored?.reviewers).toEqual(['claude', 'codex'])
  expect(restored?.laneSessions).toEqual([
    { sessionId: 'lane', startedMs: 5, turnSince: 8, observedWorking: true },
    { sessionId: 'x', startedMs: undefined, requestId: 'r' },
    { sessionId: 'y', startedMs: undefined },
  ])
})

test("an in-place run's Start commit survives restore; anything else is dropped", () => {
  const sha = 'a'.repeat(40)
  expect(restoredAuto({ ...saved, baseCommit: sha })?.baseCommit).toBe(sha)
  for (const baseCommit of [undefined, 'main', 'abc', 1, `${sha}\n`])
    expect(restoredAuto({ ...saved, baseCommit })).not.toHaveProperty('baseCommit')
})

test('background permission survives restore and only literal true enables it', () => {
  expect(restoredAuto({ ...saved, background: true })).toMatchObject({
    background: true,
    status: 'paused',
    pauseKind: 'restored',
    pausedMs: expect.any(Number),
  })
  for (const background of [undefined, false, 'true', 1])
    expect(restoredAuto({ ...saved, background })?.background).toBe(false)
})

test.each(['user', 'needsUser'] as const)(
  'restore preserves a %s pause and its reason',
  (pauseKind) => {
    expect(
      restoredAuto({ ...saved, status: 'paused', pauseKind, pausedMs: 1, reason: 'Wait for me' }),
    ).toMatchObject({
      status: 'paused',
      pauseKind,
      pausedMs: 1,
      reason: 'Wait for me',
    })
  },
)

test.each(['restored', 'inactive', 'interrupted'] as const)(
  'restore preserves the pause timestamp after a %s pause',
  (pauseKind) => {
    expect(restoredAuto({ ...saved, status: 'paused', pauseKind, pausedMs: 1 })).toMatchObject({
      status: 'paused',
      pauseKind: 'restored',
      pausedMs: 1,
    })
  },
)

test('legacy pauses and pending user input cannot become auto-resumable on restart', () => {
  for (const pauseKind of [undefined, 'unknown'])
    expect(restoredAuto({ ...saved, status: 'paused', pauseKind })?.pauseKind).toBe('user')
  expect(restoredAuto({ ...saved, status: 'waitingOnYou' })?.pauseKind).toBe('needsUser')
})

test.each(['done', 'stopped', 'failed'] as const)(
  'finished %s runs keep no pause state',
  (status) => {
    expect(restoredAuto({ ...saved, status, pauseKind: 'interrupted', pausedMs: 1 })).toMatchObject(
      {
        status,
        pauseKind: undefined,
        pausedMs: undefined,
      },
    )
  },
)

test('restore gives new and legacy pauses a timestamp and ignores invalid saved timestamps', () => {
  const before = Date.now()
  for (const pausedMs of [undefined, NaN, Infinity, 'old']) {
    const result = restoredAuto({ ...saved, status: 'paused', pausedMs })
    expect(result?.pausedMs).toBeGreaterThanOrEqual(before)
  }
  // A running run's leftover pause fields do not date its new restoration pause.
  expect(restoredAuto({ ...saved, pausedMs: 1 })?.pausedMs).toBeGreaterThanOrEqual(before)
})

test.each([true, false, undefined])('restore preserves planner ownership (%s)', (plannerTurn) => {
  expect(restoredAuto({ ...saved, stage: 'implement', plannerTurn })?.plannerTurn).toBe(plannerTurn)
})

test('a coordinated launch identity survives restart before its result is confirmed', () => {
  expect(
    restoredAuto({ ...saved, stage: 'implement', implementationLaunch: 'reserved' }),
  ).toMatchObject({ stage: 'implement', status: 'paused', implementationLaunch: 'reserved' })
  expect(restoredAuto({ ...saved, implementationLaunch: 42 })?.implementationLaunch).toBeUndefined()
})

test('explicit schedules survive restart only with compatible pause metadata', () => {
  const scheduled = {
    ...saved,
    status: 'paused',
    pauseKind: 'scheduled',
    resumeTrigger: { kind: 'time', atMs: 1000 },
  }
  expect(restoredAuto(scheduled)).toMatchObject({
    pauseKind: 'scheduled',
    resumeTrigger: scheduled.resumeTrigger,
  })
  for (const patch of [
    { status: 'running' },
    { pauseKind: 'needsUser' },
    { pauseKind: 'user' },
    { status: 'stopped' },
    { resumeTrigger: { kind: 'time', atMs: NaN } },
  ])
    expect(restoredAuto({ ...scheduled, ...patch })?.resumeTrigger).toBeUndefined()
  const usage = {
    ...saved,
    status: 'paused',
    pauseKind: 'usage',
    resumeOnUsageReset: true,
    usageWait: { providers: ['codex'], atMs: 1000 },
    resumeTrigger: { kind: 'usage', atMs: 1000 },
  }
  expect(restoredAuto(usage)).toMatchObject({
    pauseKind: 'usage',
    resumeTrigger: usage.resumeTrigger,
  })
  const once = { ...usage, resumeOnUsageReset: false, usageChoice: { wakeId: 'a'.repeat(32) } }
  expect(restoredAuto(once)).toMatchObject({
    usageChoice: once.usageChoice,
    resumeTrigger: usage.resumeTrigger,
  })
  expect(
    restoredAuto({ ...once, usageChoice: { wakeId: 'invalid' } })?.resumeTrigger,
  ).toBeUndefined()
  expect(restoredAuto({ ...usage, usageChoice: 'stay' })?.resumeTrigger).toBeUndefined()
  expect(restoredAuto({ ...once, usageChoice: 'resume' })?.resumeTrigger).toEqual(
    usage.resumeTrigger,
  )
  expect(
    restoredAuto({
      ...once,
      usageChoice: { wakeId: 'a'.repeat(32), extra: 'ignored' },
    })?.usageChoice,
  ).toEqual({ wakeId: 'a'.repeat(32) })
  expect(
    restoredAuto({
      ...saved,
      status: 'paused',
      pauseKind: 'usage',
      limitedProviders: [],
    }),
  ).toMatchObject({ pauseKind: 'user', limitedProviders: undefined })
  const antigravityUsage = {
    ...usage,
    usageWait: {
      providers: ['antigravity'],
      atMs: 1000,
      windows: [{ provider: 'antigravity', key: 'weekly' }],
    },
  }
  expect(restoredAuto(antigravityUsage)).toMatchObject({
    pauseKind: 'usage',
    usageWait: antigravityUsage.usageWait,
    resumeTrigger: usage.resumeTrigger,
  })
  expect(restoredAuto({ ...usage, resumeOnUsageReset: false })?.resumeTrigger).toBeUndefined()
  expect(
    restoredAuto({ ...usage, usageWait: { providers: ['invalid'], atMs: 1000 } })?.resumeTrigger,
  ).toBeUndefined()
})

test('only active autonomous runs request startup continuation', () => {
  expect(restoredAuto({ ...saved, autonomous: true })).toMatchObject({
    status: 'paused',
    pauseKind: 'restored',
    restartPending: true,
    autonomous: true,
  })
  for (const status of ['paused', 'waitingOnYou', 'failed', 'done', 'stopped'])
    expect(restoredAuto({ ...saved, autonomous: true, status })?.restartPending).toBe(false)
  for (const autonomous of [undefined, false, 'true', 1])
    expect(restoredAuto({ ...saved, autonomous })?.restartPending).toBe(false)
  expect(
    restoredAuto({
      ...saved,
      autonomous: true,
      status: 'paused',
      pauseKind: 'restored',
      restartPending: true,
    })?.restartPending,
  ).toBe(true)
})

test('recovery reservations, validation identity and autonomous briefs survive restart', () => {
  const recovery = {
    stage: 'plan',
    mark: 'artifact',
    attempts: 2,
    action: 'relaunch',
    atMs: 123,
    pending: true,
    reason: 'No plan',
  }
  expect(
    restoredAuto({
      ...saved,
      autonomous: true,
      recovery,
      validationHead: 'validated',
      sessionBrief: {
        ...saved.sessionBrief,
        auto: { ...saved.sessionBrief.auto, autonomous: true },
      },
    }),
  ).toMatchObject({
    recovery,
    validationHead: 'validated',
    sessionBrief: { auto: { autonomous: true } },
  })
  for (const patch of [{ attempts: -1 }, { attempts: 4 }, { stage: 'other' }, { mark: 7 }])
    expect(
      restoredAuto({ ...saved, recovery: { ...recovery, ...patch } })?.recovery,
    ).toBeUndefined()
})

test('an autonomous run with a future schedule waits for that schedule after restart', () => {
  const trigger = { kind: 'time', atMs: Date.now() + 3600000 }
  expect(
    restoredAuto({
      ...saved,
      autonomous: true,
      status: 'paused',
      pauseKind: 'scheduled',
      resumeTrigger: trigger,
    }),
  ).toMatchObject({
    restartPending: false,
    resumeTrigger: trigger,
    pauseKind: 'scheduled',
  })
})

test('cleanup choices survive restoration and unnamed ones stay unnamed', () => {
  expect(restoredAuto(saved)?.merge.cleanup).toBeUndefined()
  for (const cleanup of ['ask', 'keep', 'delete']) {
    expect(restoredAuto({ ...saved, merge: { ...saved.merge, cleanup } })?.merge.cleanup).toBe(
      cleanup,
    )
  }
  expect(
    restoredAuto({ ...saved, merge: { ...saved.merge, cleanup: 'invalid' } })?.merge.cleanup,
  ).toBeUndefined()
})

test('a restored run keeps its Fix conversation choices and drops damaged ones', () => {
  const fix = { continueReview: false, fixChosen: true }
  expect(restoredAuto({ ...saved, ...fix })).toMatchObject(fix)
  const damaged = restoredAuto({ ...saved, continueReview: 'no', fixChosen: 1 })
  expect(damaged?.continueReview).toBeUndefined()
  expect(damaged?.fixChosen).toBeUndefined()
})

test('a restored Build keeps its request and the planner it accepted', () => {
  const planner = { sessionId: 'planner', startedMs: 5, requestId: 'q', generation: 3, owned: true }
  const build = { stage: 'implement', buildRequest: 'b' }
  const restored = restoredAuto({ ...saved, ...build, handoffPlanner: planner })
  expect(restored).toMatchObject({ ...build, handoffPlanner: planner })
  expect(restoredAuto(JSON.parse(JSON.stringify(restored)))).toMatchObject({
    ...build,
    handoffPlanner: planner,
  })
  // Nothing identifies the generation Auto started, so it may not stop it.
  expect(
    restoredAuto({ ...saved, ...build, handoffPlanner: { sessionId: 'planner', owned: true } })
      ?.handoffPlanner?.owned,
  ).toBe(false)
  const damaged = restoredAuto({
    ...saved,
    ...build,
    buildRequest: 7,
    handoffPlanner: { owned: true },
  })
  expect(damaged?.buildRequest).toBeUndefined()
  expect(damaged?.handoffPlanner).toBeUndefined()
})

test('restore keeps the validation override and only well-formed check results', () => {
  const check = { id: 'a:x', status: 'notRun', title: 'A: X', detail: 'offline' }
  expect(
    restoredAuto({
      ...saved,
      validationChecks: [
        null,
        check,
        { id: 2, status: 'passed' },
        { id: 'b:y', status: 'unknown' },
      ],
      validationOverridden: true,
    }),
  ).toMatchObject({ validationChecks: [check], validationOverridden: true })
})

test('restore drops an override without usable check results', () => {
  for (const validationChecks of [undefined, {}, [], [null]]) {
    expect(
      restoredAuto({ ...saved, validationChecks, validationOverridden: true })
        ?.validationOverridden,
    ).toBeUndefined()
  }
})

test('restores which overrides came from app defaults', () => {
  expect(
    restoredAuto({ ...saved, overrides: { maxRounds: 3 }, defaultOverrides: ['maxRounds'] })
      ?.defaultOverrides,
  ).toEqual(['maxRounds'])
})

test('live transfers preserve running state while a restart pauses', () => {
  expect(restoredAuto(saved, true)?.status).toBe('running')
  expect(restoredAuto(saved)?.status).toBe('paused')
})

test('live transfers preserve usageWait.keep, backup and taskDoneAtMs', () => {
  const backup = {
    agents: { review: { device: 'codex', preset: 'codex', startedMs: 1 } },
    tried: ['claude'],
  }
  const usagePaused = {
    ...saved,
    status: 'paused',
    pauseKind: 'usage',
    usageWait: { providers: ['claude'], atMs: 1000, keep: true },
    backup,
  }
  expect(restoredAuto(usagePaused, true)).toMatchObject({
    status: 'paused',
    pauseKind: 'usage',
    usageWait: { providers: ['claude'], atMs: 1000, keep: true },
    backup,
  })
  expect(restoredAuto(usagePaused)?.usageWait?.keep).toBeUndefined()
  expect(restoredAuto({ ...saved, status: 'done', taskDoneAtMs: 555 }, true)?.taskDoneAtMs).toBe(
    555,
  )
})

test('restore and live transfer force merge.mode to ask for imported tracker runs', () => {
  const autoImported = {
    ...saved,
    importedFrom: 'patchbay.github-issues',
    merge: { mode: 'auto', destinationBranch: 'main' },
  }
  expect(restoredAuto(autoImported)).toMatchObject({
    importedFrom: 'patchbay.github-issues',
    merge: { mode: 'ask', destinationBranch: 'main' },
  })
  expect(restoredAuto(autoImported, true)).toMatchObject({
    importedFrom: 'patchbay.github-issues',
    merge: { mode: 'ask', destinationBranch: 'main' },
  })
  expect(
    restoredAuto({ ...saved, merge: { mode: 'auto', destinationBranch: 'main' } })?.merge.mode,
  ).toBe('auto')
})
