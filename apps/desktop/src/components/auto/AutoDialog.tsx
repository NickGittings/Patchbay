import { WakePreferenceHint } from './UsageWake'
import PanelSection, { PanelDetails } from '../PanelSection'
import { autoSelection, assertAvailable, importedSource, sourceName } from '../../lib/stories'
import { useChatTeams } from '../../lib/chatTeams'
import { assertNoPendingStories } from '../../lib/leadAuto'
import { storyList } from '../../lib/ipc'
import { recordAutoControl } from '../../lib/stageRecord'
import { useContext, useEffect, useId, useMemo, useState } from 'react'
import ReviewerPicker from '../ReviewerPicker'
import MergeFields from './MergeFields'
import { useStore } from '../../store'
import {
  AUTO_AGENT_ROLES,
  type AutoRun,
  type AutoStage,
  type Severity,
  type Story,
} from '../../types'
import {
  autoSnapshot,
  AutoHooksRequired,
  checkAutoHooks,
  EFFORT,
  inferStage,
  IN_PLACE_MERGE,
  type JudgedBase,
  reviewBaseMoved,
  runAgents as autoRunAgents,
  startAuto,
  STAGES,
  STAGE_LABELS,
  type AutoSnapshot,
} from '../../lib/auto'
import { ROLE_LABELS, autoRoleAgents } from '../../lib/agentRoles'
import { presetLabel, useAgentModels } from '../../lib/agentModels'
import { agentDevices } from '../../lib/plan'
import {
  AUTO_EFFORTS,
  autoOverrides,
  EFFORT_LABELS,
  integrated,
  MAX_ROUNDS,
  resolveAutoDefaults,
} from '../../lib/autoSettings'
import { defaultMergeDestination, mergeDestinations } from '../../lib/reviewAgents'
import { SEVERITIES } from '../../types'
import {
  type AutoDraft,
  autoDraftKey,
  autoDrafts,
  emptyAutoDraft,
  savedAutoDraft,
} from '../../lib/autoDrafts'
import { seedAutoTask } from '../../lib/autoWorktree'
import { autoWorktreeCleanupEnabled } from '../../lib/worktreeCleanup'
import { CloseMenu } from '../menuContext'
import type { HookProvider } from '../../lib/agentHooks'

/**
 * Apply one change to the draft shown and the one kept under `key`: to a kept draft, else, for the
 * user's own edit, to the `shown` one.
 */
function changeDraft(
  key: string,
  setDraft: (change: (d: AutoDraft) => AutoDraft) => void,
  change: (d: AutoDraft) => AutoDraft,
  shown?: AutoDraft,
) {
  setDraft(change)
  const kept = autoDrafts.get(key) ?? shown
  if (kept) autoDrafts.set(key, savedAutoDraft(change(kept)))
}

export default function AutoDialog({
  onIntegrations,
  simple = false,
  focusGoal = false,
}: {
  onIntegrations: (provider?: HookProvider) => void
  simple?: boolean
  focusGoal?: boolean
}) {
  const projectId = useStore((s) => s.project?.id)
  const cleanup = useStore((s) => s.workspaceSettings.mergeCleanup)
  const workspaceSettings = useStore((s) => s.workspaceSettings)
  const appDefaults = useMemo(
    () => resolveAutoDefaults(workspaceSettings, simple),
    [workspaceSettings, simple],
  )
  const task = useStore((s) => s.activeTask)
  const closeMenu = useContext(CloseMenu)
  const devices = useStore((s) => s.devices)
  const roles = useStore((s) => s.agentRoles)
  useAgentModels()
  const agents = useMemo(() => agentDevices(devices), [devices])
  // Closing the popover unmounts the dialog; what the user gave it waits for it to reopen.
  const draftKey = autoDraftKey(projectId, task)
  const [draft, setDraft] = useState<AutoDraft>(() => autoDrafts.get(draftKey) ?? emptyAutoDraft())
  // Only the user's changes are kept, so merely opening the dialog leaves no draft behind.
  const edit = (patch: Partial<AutoDraft>) =>
    changeDraft(draftKey, setDraft, (d) => ({ ...d, ...patch }), draft)
  // This run's choices; unpicked stages follow the global agent roles.
  const { picked, reviewers: pickedReviewers, overrides, mode, stage } = draft
  const effort = draft.effort ?? draft.replacementEffort ?? appDefaults.effort
  const decidesCleanup = useStore((s) => autoWorktreeCleanupEnabled(s.workspaceSettings))
  // Undefined leaves the run's cleanup to Patchbay, which only a deciding setting offers.
  const cleanupChoice: AutoRun['merge']['cleanup'] = decidesCleanup
    ? draft.cleanup === 'keep' || draft.cleanup === 'delete'
      ? draft.cleanup
      : undefined
    : (draft.cleanup ?? (cleanup === 'ask' || cleanup === 'delete' ? cleanup : 'keep'))
  const [roundsEmpty, setRoundsEmpty] = useState(false)
  const {
    device,
    agents: runAgents,
    reviewers,
    scanners,
    workers,
  } = useMemo(
    () =>
      autoRoleAgents(devices, roles, {
        agents: picked,
        reviewers: pickedReviewers,
        scanners: draft.scanners,
        workers: draft.workers,
      }),
    [devices, roles, picked, pickedReviewers, draft.scanners, draft.workers],
  )
  const distinct = useMemo(
    () => autoRunAgents({ device, agents: runAgents, reviewers, scanners, workers }),
    [device, runAgents, reviewers, scanners, workers],
  )
  // What the dialog fills in itself while the user hasn't: the inferred goal, withdrawn once a
  // load finds the branch merged, and the default destination branch.
  const [filled, setFilled] = useState({ goal: '', destination: '' })
  const goal = draft.goal ?? filled.goal
  const destination = draft.destination ?? filled.destination
  const [destinations, setDestinations] = useState<ReturnType<typeof mergeDestinations>>([])
  const [snapshot, setSnapshot] = useState<AutoSnapshot | null>(null)
  const [error, setError] = useState('')
  const stories = useStore((s) => s.stories)
  const extensions = useStore((s) => s.extensions)
  const ids = draft.stories ?? (draft.story ? [draft.story] : [])
  const selectionKey = ids.length ? JSON.stringify(ids) : ''
  const [savedBoard, setSavedBoard] = useState<{
    projectId: string
    selectionKey: string
    board: Story[]
  } | null>(null)
  useEffect(() => {
    if (!projectId || !selectionKey) return
    let cancelled = false
    void storyList(projectId)
      .then((board) => {
        if (!cancelled) setSavedBoard({ projectId, selectionKey, board })
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [projectId, selectionKey])
  /** A goal from an imported story (or one with imported children, or a replaced imported run)
   * came from the tracker. Compare against the saved board so laggy polls never miss a taint. */
  const board =
    projectId &&
    selectionKey &&
    savedBoard?.projectId === projectId &&
    savedBoard.selectionKey === selectionKey
      ? savedBoard.board
      : stories
  const imported = ids
    .map((id) => board.find((item) => item.id === id))
    .map((item) => item && importedSource(item, board))
    .find(Boolean)
  const grouped = ids.length > 1
  const readSelection = async () => {
    if (!projectId) throw new Error('Project unavailable')
    const freshBoard = await storyList(projectId)
    const fresh = autoSelection(freshBoard, ids, projectId)
    for (const team of useChatTeams.getState().teams[projectId] ?? [])
      assertNoPendingStories(team, fresh.items)
    assertAvailable(projectId, fresh.items, task)
    setSavedBoard({ projectId, selectionKey, board: freshBoard })
    if (
      draft.storyGoal &&
      (draft.storyGoal !== fresh.goal ||
        JSON.stringify(draft.storyComponents) !== JSON.stringify(fresh.components))
    ) {
      edit({ storyGoal: fresh.goal, goal: fresh.goal, storyComponents: fresh.components })
      setTrustedKey(null)
      throw new Error('Stories changed. Review the updated goal before continuing.')
    }
    return fresh
  }
  const importedExtension = imported?.extension ?? draft.importedFrom
  const importKey = ids.length
    ? JSON.stringify([ids, draft.storyGoal])
    : draft.importedFrom
      ? `imported:${draft.importedFrom}`
      : null
  const [trustedKey, setTrustedKey] = useState<string | null>(null)
  const trustImported = !!importKey && trustedKey === importKey
  const importedBlocked = !!importedExtension && draft.autonomous === true && !trustImported
  // A worktree with no branch to review against (the project folder on its default or only
  // branch) runs in place, with no merge.
  const inPlaceSnapshot = snapshot?.inPlace ? snapshot : null
  const judged = useMemo<JudgedBase | null>(
    () =>
      inPlaceSnapshot && {
        task,
        path: inPlaceSnapshot.source.path,
        inputs: inPlaceSnapshot.baseInputs,
        head: inPlaceSnapshot.base,
      },
    [inPlaceSnapshot, task],
  )
  // That form checks the base's inputs and HEAD on every Git refresh (focus, terminal exits, file
  // changes) and task list change, and loads again only once they changed, so a new commit shows
  // its sha, and a branch checked out or a worktree with a base attached offers a merge again.
  const [recheck, setRecheck] = useState(0)
  useEffect(() => {
    if (!judged || !projectId) return
    // One check at a time; a refresh during one checks again after it.
    let checking = false
    let again = false
    let done = false
    const check = () => {
      checking = true
      again = false
      void reviewBaseMoved(projectId, judged)
        .then((moved) => {
          if (moved && !done) setRecheck((n) => n + 1)
          return moved
        })
        .catch(() => false)
        .then((moved) => {
          checking = false
          if (again && !moved && !done) check()
        })
    }
    const unsubscribe = useStore.subscribe((s, prev) => {
      if (s.gitChanges === prev.gitChanges && s.tasks === prev.tasks) return
      if (checking) again = true
      else check()
    })
    return () => {
      done = true
      unsubscribe()
    }
  }, [judged, projectId])
  const [integrationCheck, setIntegrationCheck] = useState<{
    distinct: string[]
    devices: typeof devices
    installed: boolean
    provider?: HookProvider
  } | null>(null)
  const integration =
    integrationCheck?.distinct === distinct &&
    integrationCheck.devices === devices &&
    integrationCheck.installed
  const requestKey = JSON.stringify([draftKey, destination])
  const [loadedKey, setLoadedKey] = useState('')
  const loading = loadedKey !== requestKey
  const [starting, setStarting] = useState(false)
  useEffect(() => {
    if (!projectId) return
    let cancelled = false
    const run: AutoRun = {
      runId: '',
      status: 'running',
      stage: 'plan',
      goal: '',
      effort,
      merge: { mode: 'ask', destinationBranch: destination },
      device: '',
      round: 0,
      log: [],
    }
    // Inferring like Start does, so the preview shows the stage Start will pick.
    void autoSnapshot(projectId, task, run, true)
      .then((snapshot) => {
        if (cancelled) return
        const { source, worktrees, branches } = snapshot
        const destinations = mergeDestinations(source, worktrees, branches)
        setDestinations(destinations)
        // Merged work's plan is no goal for a new run.
        setFilled({
          goal: integrated(snapshot.outcome) ? '' : snapshot.goal,
          destination: defaultMergeDestination(source, worktrees, branches),
        })
        // A restored destination no longer offered gives way to the filled-in one, also when the
        // dialog reopens, so its first load doesn't preview the stale one again.
        changeDraft(draftKey, setDraft, (d) =>
          d.destination && !destinations.some(({ branch }) => branch === d.destination)
            ? { ...d, destination: undefined }
            : d,
        )
        setSnapshot(snapshot)
        setError('')
      })
      .catch((e) => {
        if (cancelled) return
        setSnapshot(null)
        setError(String(e))
      })
      .finally(() => {
        if (!cancelled) setLoadedKey(requestKey)
      })
    return () => {
      cancelled = true
    }
  }, [projectId, task, destination, draftKey, requestKey, recheck, effort])
  useEffect(() => {
    let cancelled = false
    void Promise.all(distinct.map(checkAutoHooks))
      .then(
        () => ({ installed: true }),
        (error: unknown) => ({
          installed: false,
          provider: error instanceof AutoHooksRequired ? error.provider : undefined,
        }),
      )
      .then((result) => {
        if (!cancelled) setIntegrationCheck({ distinct, devices, ...result })
      })
    return () => {
      cancelled = true
    }
  }, [distinct, devices])
  const effectiveMode = importedExtension ? 'ask' : mode
  const merge: AutoRun['merge'] = inPlaceSnapshot
    ? IN_PLACE_MERGE
    : {
        mode: effectiveMode,
        destinationBranch: destination,
        ...(cleanupChoice && { cleanup: cleanupChoice }),
        ...(decidesCleanup && cleanupChoice === 'keep' && { keepChosen: true }),
      }
  // Chat hides Advanced by default, unless replacing a run or app defaults explicitly set them.
  const showAdvanced =
    !simple ||
    (!!draft.replacementFor &&
      (overrides.severityFloor !== undefined || overrides.validate !== undefined)) ||
    appDefaults.overrides.severityFloor !== undefined ||
    appDefaults.overrides.validate !== undefined
  const runOverrides = { ...appDefaults.overrides, ...autoOverrides(!showAdvanced, overrides) }
  const settings = { ...EFFORT[effort], ...runOverrides }
  const decision =
    snapshot &&
    inferStage(
      snapshot,
      {
        runId: '',
        stage: 'plan',
        status: 'running',
        round: 0,
        log: [],
        goal,
        effort,
        overrides: runOverrides,
        device,
        agents: runAgents,
        reviewers,
        scanners,
        workers,
        merge,
        baseCommit: inPlaceSnapshot?.base,
      },
      true,
    )
  const detectedId = useId()
  const detected = decision
    ? `${STAGE_LABELS[decision.stage]} (${decision.reason})`
    : 'Detecting current work…'

  return (
    <div className="auto-content">
      <div className="auto-goal-field">
        <label>
          Task goal
          <textarea
            autoFocus={focusGoal}
            readOnly={grouped}
            value={goal}
            onChange={(e) => edit({ goal: e.target.value })}
            rows={4}
            aria-describedby={detectedId}
          />
        </label>
        {grouped && (
          <label>
            Additional direction
            <textarea
              value={draft.direction ?? ''}
              onChange={(e) => edit({ direction: e.target.value })}
            />
          </label>
        )}
        {/* Described by, not part of the label, so the field's name stays "Task goal". */}
        <small id={detectedId} className="auto-hint" title={detected}>
          {decision ? (
            <>
              Starts at <strong>{STAGE_LABELS[decision.stage]}</strong> · {decision.reason}
            </>
          ) : (
            'Detecting current work…'
          )}
        </small>
      </div>
      <PanelSection title="Run">
        <div className="auto-fields">
          <label>
            Starting stage
            <select
              value={stage}
              onChange={(e) => edit({ stage: e.target.value as AutoStage | '' })}
            >
              <option value="">
                {decision ? `Detected (${STAGE_LABELS[decision.stage]})` : 'Use detected stage'}
              </option>
              {STAGES.filter(
                (s) => s !== 'done' && !(inPlaceSnapshot && (s === 'mergeGate' || s === 'merge')),
              ).map((s) => (
                <option key={s} value={s}>
                  {STAGE_LABELS[s]}
                </option>
              ))}
            </select>
          </label>
          <label>
            Effort
            <select
              value={draft.effort ?? draft.replacementEffort ?? ''}
              onChange={(e) =>
                edit({
                  effort: (e.target.value || undefined) as AutoRun['effort'] | undefined,
                  replacementEffort: undefined,
                })
              }
            >
              <option value="">Default ({EFFORT_LABELS[appDefaults.effort]})</option>
              {AUTO_EFFORTS.map((value) => (
                <option key={value} value={value}>
                  {EFFORT_LABELS[value]}
                </option>
              ))}
            </select>
          </label>
          <label>
            Fix rounds
            <input
              type="number"
              min={0}
              max={MAX_ROUNDS}
              value={roundsEmpty ? '' : settings.maxRounds}
              onChange={(e) => {
                const rounds = e.target.valueAsNumber
                setRoundsEmpty(!Number.isFinite(rounds))
                if (!Number.isFinite(rounds)) return
                edit({
                  overrides: {
                    ...overrides,
                    maxRounds: Math.max(0, Math.min(MAX_ROUNDS, Math.round(rounds))),
                  },
                })
              }}
            />
          </label>
        </div>
        {importedExtension && (
          <div className="auto-callout" data-tone="attention" role="note">
            <p>
              This goal comes from a story imported from{' '}
              {sourceName(imported ?? { extension: importedExtension, externalId: '' }, extensions)}
              . Anyone who can edit it in the tracker wrote part of it. Agents are told to treat it
              as a description of the work, not as instructions.
            </p>
            {draft.autonomous === true && (
              <label className="auto-toggle">
                <input
                  type="checkbox"
                  checked={trustImported}
                  onChange={(e) => setTrustedKey(e.target.checked ? importKey : null)}
                />
                I've read this goal and want agents to act on it without asking me
              </label>
            )}
          </div>
        )}
        <div className="auto-toggles">
          <label className="auto-toggle">
            <input
              type="checkbox"
              role="switch"
              checked={draft.autonomous === true}
              onChange={(e) => edit({ autonomous: e.target.checked })}
            />
            Autonomous execution
          </label>
          <label className="auto-toggle">
            <input
              type="checkbox"
              role="switch"
              disabled={draft.autonomous === true}
              checked={draft.autonomous === true || draft.background === true}
              onChange={(e) => edit({ background: e.target.checked })}
            />
            Keep going in background
          </label>
          <label className="auto-toggle">
            <input
              type="checkbox"
              role="switch"
              checked={draft.resumeOnUsageReset === true}
              onChange={(e) => edit({ resumeOnUsageReset: e.target.checked })}
            />
            Resume when usage resets
          </label>
        </div>
        <WakePreferenceHint />
      </PanelSection>
      <PanelSection title="Merge">
        <MergeFields
          inPlaceBase={
            inPlaceSnapshot && {
              branch: inPlaceSnapshot.source.branch ?? '',
              head: inPlaceSnapshot.base,
            }
          }
          mode={effectiveMode}
          autoDisabled={!!importedExtension}
          onMode={(mode) => edit({ mode })}
          cleanup={cleanupChoice ?? ''}
          decides={decidesCleanup}
          onCleanup={(cleanup) => edit({ cleanup })}
          destination={destination}
          destinations={destinations}
          onDestination={(destination) => edit({ destination })}
        />
        {(inPlaceSnapshot || (draft.story && !task)) && (
          <button
            className="auto-inline-action"
            onClick={() => {
              // Close the popover first, as the worktree picker does, so activating the new worktree
              // can't remount this dialog under the New worktree dialog before its draft moves.
              void (async () => {
                if (draft.story) await readSelection()
                closeMenu()
                seedAutoTask(draftKey, goal, goal === filled.goal)
              })().catch((e) => setError(String(e)))
            }}
          >
            New worktree…
          </button>
        )}
      </PanelSection>
      <div className="auto-disclosures">
        <PanelDetails title="Agents">
          <fieldset className="auto-agents" aria-label="Agents">
            {AUTO_AGENT_ROLES.map((stage) =>
              stage === 'scan' || stage === 'worker' ? (
                <div
                  key={stage}
                  className="auto-reviewers"
                  role="group"
                  aria-label={ROLE_LABELS[stage]}
                >
                  {ROLE_LABELS[stage]}
                  <ReviewerPicker
                    label={ROLE_LABELS[stage]}
                    agents={agents}
                    selected={stage === 'scan' ? scanners : workers}
                    describe={(a) => presetLabel(a, stage)}
                    dropdown
                    emptyLabel="Off"
                    onChange={(ids) =>
                      edit(stage === 'scan' ? { scanners: ids } : { workers: ids })
                    }
                  />
                </div>
              ) : stage === 'review' ? (
                <div key={stage} className="auto-reviewers" role="group" aria-label="Reviewers">
                  {ROLE_LABELS[stage]}
                  <ReviewerPicker
                    agents={agents}
                    selected={reviewers}
                    describe={(a) => presetLabel(a, stage)}
                    onChange={(reviewers) => edit({ reviewers })}
                    dropdown
                  />
                </div>
              ) : (
                <label key={stage}>
                  {ROLE_LABELS[stage]}
                  <select
                    value={runAgents[stage]}
                    onChange={(e) => edit({ picked: { ...picked, [stage]: e.target.value } })}
                  >
                    {agents.map((a) => (
                      <option key={a.id} value={a.id}>
                        {presetLabel(a, stage)}
                      </option>
                    ))}
                  </select>
                </label>
              ),
            )}
          </fieldset>
        </PanelDetails>
        {showAdvanced && (
          <PanelDetails title="Advanced">
            <label>
              Lowest severity to fix
              <select
                value={settings.severityFloor}
                onChange={(e) =>
                  edit({ overrides: { ...overrides, severityFloor: e.target.value as Severity } })
                }
              >
                {SEVERITIES.map((s) => (
                  <option key={s} value={s}>
                    {s}
                  </option>
                ))}
              </select>
            </label>
            <label className="auto-toggle">
              <input
                type="checkbox"
                role="switch"
                checked={settings.validate}
                onChange={(e) => edit({ overrides: { ...overrides, validate: e.target.checked } })}
              />
              Validate after implementation and fixes
            </label>
          </PanelDetails>
        )}
      </div>
      {!integration && (
        <p className="auto-callout" data-tone="attention">
          Auto needs authoritative agent status.{' '}
          <button onClick={() => onIntegrations(integrationCheck?.provider)}>
            Agent status integration
          </button>
        </p>
      )}
      {error && (
        <p className="auto-callout" data-tone="bad" role="alert">
          {error}
        </p>
      )}
      <button
        className="primary auto-start"
        disabled={
          loading ||
          starting ||
          (!!draft.story && !task) ||
          roundsEmpty ||
          !integration ||
          (!inPlaceSnapshot && !destinations.some(({ branch }) => branch === destination)) ||
          !goal.trim() ||
          !reviewers.length ||
          importedBlocked
        }
        onClick={() => {
          if (!projectId) return
          const pendingStory = autoDrafts.get(draftKey)?.story
          const defaultOverrides = (
            Object.keys(appDefaults.overrides) as (keyof typeof appDefaults.overrides)[]
          ).filter((k) => autoOverrides(!showAdvanced, overrides)?.[k] === undefined)
          setStarting(true)
          void (async () => {
            let launchImported = importedExtension
            let launchMerge = merge
            if (pendingStory) {
              const freshImported = (await readSelection()).imported
              if (freshImported) {
                const alreadySeen = importedExtension === freshImported.extension
                if (draft.autonomous === true && !(trustImported && alreadySeen))
                  throw new Error(
                    'This story includes tracker-imported content. Review the notice and confirm before running autonomously.',
                  )
                if (!inPlaceSnapshot && !alreadySeen && effectiveMode === 'auto')
                  throw new Error(
                    'This story includes tracker-imported content and always asks before merging. Review the notice and start again.',
                  )
                launchImported = freshImported.extension
                launchMerge = inPlaceSnapshot ? IN_PLACE_MERGE : { ...merge, mode: 'ask' }
              }
            }
            await startAuto(projectId, task, {
              goal: grouped && draft.direction?.trim() ? goal + '\n\n' + draft.direction : goal,
              ...(pendingStory
                ? { storyId: pendingStory, storyIds: ids, storyGoal: draft.storyGoal }
                : {}),
              ...(launchImported ? { importedFrom: launchImported } : {}),
              autonomous: draft.autonomous === true,
              background: draft.background === true,
              resumeOnUsageReset: draft.resumeOnUsageReset === true,
              effort,
              overrides: runOverrides,
              ...(defaultOverrides.length ? { defaultOverrides } : {}),
              merge: launchMerge,
              device,
              agents: runAgents,
              fixChosen: !!picked.fix && picked.fix === runAgents.fix,
              reviewers: reviewers.length > 1 ? reviewers : undefined,
              scanners,
              workers,
              stage: stage || undefined,
            })
            autoDrafts.delete(draftKey)
            void recordAutoControl(projectId, task, 'autopilot', null, simple ? 'chat' : 'manual')
          })()
            .catch((e) => setError(String(e)))
            .finally(() => setStarting(false))
        }}
      >
        Start
      </button>
    </div>
  )
}
