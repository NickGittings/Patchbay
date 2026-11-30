import { useState } from 'react'
import { useStore } from '../store'
import { autoRun, mergeNow, resumeAuto } from '../lib/auto'
import { simpleStageOf } from '../lib/simple'
import { logSimple } from '../lib/simpleActions'
import { recordAutoControl } from '../lib/stageRecord'
import { roleDevices } from '../lib/agentRoles'
import {
  launchBuild,
  launchFix,
  launchReview,
  planningAgent,
  taskOfWorktree,
} from '../lib/launchStage'
import { defaultMergeDestination, reviewBase, reviewRecordForFix } from '../lib/reviewGate'
import type { FlowAction, StepPrompt } from '../lib/simpleFlow'
import type { useSimpleData } from '../lib/useSimpleData'
import { workError } from '../lib/workBlocker'
import MergeAgentDialog from './MergeAgentDialog'
import WorkFeedback from './WorkFeedback'

/**
 * What comes next for the focused worktree, as the Review view and the stage strip see it, with
 * its actions as buttons: Chat's own route to Fix, Review again, Merge, Build and Continue Auto
 * beside asking the lead. Merge opens the same merge dialog, with the same review gate, as Review.
 */
export default function ChatFlowPrompt({
  prompt,
  reader,
  focusComposer,
}: {
  prompt: StepPrompt
  reader: ReturnType<typeof useSimpleData>
  focusComposer: () => void
}) {
  const [busy, setBusy] = useState<FlowAction>()
  const [error, setError] = useState<Error>()
  const [merging, setMerging] = useState(false)
  const { source, worktrees, branches } = reader
  // Retrying the merge status is the merge result's own control.
  const actions = prompt.actions.filter((a) => a.action !== 'retryMergeStatus')
  if (!actions.length || !source) return null
  const run = (action: FlowAction, fn: () => Promise<unknown>) => {
    setBusy(action)
    setError(undefined)
    void fn()
      .catch((e) => setError(workError(e)))
      .finally(() => setBusy(undefined))
  }
  const act = (action: FlowAction) => {
    const s = useStore.getState()
    const projectId = s.project?.id
    if (!projectId) return
    const task = s.activeTask
    switch (action) {
      case 'plan':
        return focusComposer()
      case 'checkMerge':
      case 'merge':
        return setMerging(true)
      // Narrated as the Auto panel's Resume and Merge now are.
      case 'resumeAuto':
        return run(action, async () => {
          const auto = autoRun(projectId, task)
          await resumeAuto(projectId, task)
          void recordAutoControl(projectId, task, 'resumeAuto', auto, 'chat')
        })
      case 'mergeApproval':
        return run(action, async () => {
          const auto = autoRun(projectId, task)
          await mergeNow(projectId, task)
          logSimple(projectId, task, {
            kind: 'action',
            action,
            stage: simpleStageOf(auto?.stage),
            sessionId: auto?.sessionId,
          })
        })
      case 'fix':
        return run(action, async () => {
          const record = reviewRecordForFix(s.sessionRecords, projectId, source)
          if (!record) throw new Error('Review this branch in this worktree before fixing it.')
          await launchFix('chat', record, 'stay')
        })
      case 'review':
        return run(action, async () => {
          // Against the branch Chat's Merge goes into, so the review it starts can clear that merge.
          const base = reviewBase(source, s.tasks, worktrees, branches, {
            destination: defaultMergeDestination(source, worktrees, branches),
            saved: reader.findings?.findings?.base,
          })
          if (!base) throw new Error('Choose a review base in the Review view first.')
          const devices = roleDevices(s.devices, s.agentRoles, 'review')
          await launchReview(
            'chat',
            s.toProject(),
            taskOfWorktree(source, projectId),
            { worktree: source.path, branch: source.branch!, base },
            devices,
          )
        })
      case 'build':
        return run(action, async () => {
          const planner = planningAgent(projectId, task)
          if (!planner) throw new Error('Choose an agent for the plan role first.')
          await launchBuild('chat', planner, projectId, task, 'stay')
        })
    }
  }
  return (
    <div className="simple-prompt chat-flow-prompt" role="group" aria-label="Next step">
      <p>{prompt.text}</p>
      <div className="row">
        {actions.map(({ action, label }, i) => (
          <button
            key={action}
            className={i === 0 ? 'primary' : undefined}
            disabled={!!busy}
            onClick={() => act(action)}
          >
            {busy === action ? 'Starting…' : label}
          </button>
        ))}
      </div>
      {error && <WorkFeedback error={error} />}
      {merging && (
        <MergeAgentDialog
          source={source}
          worktrees={worktrees}
          branches={branches}
          origin="chat"
          close={() => setMerging(false)}
          launched={() => setMerging(false)}
        />
      )}
    </div>
  )
}
