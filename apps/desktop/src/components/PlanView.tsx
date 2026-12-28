import { settledSessions } from '../lib/settledSessions'
import { useEffect, useRef, useState } from 'react'
import { Panel, Separator } from 'react-resizable-panels'
import { latestPlan } from '../lib/activity'
import { roleDevice } from '../lib/agentRoles'
import { useClockTick } from '../lib/clock'
import { KIND_COLOR, terminalStatus } from '../lib/display'
import {
  onProposal,
  planContext,
  planRead,
  planTransferPending,
  planWrite,
  proposalApply,
  proposalRead,
} from '../lib/ipc'
import { launchBuild } from '../lib/launchStage'
import { CHAT_DEFAULT_SIZE } from '../lib/panelLayout'
import { nearbyIds, plannersElsewhere, planTerminals } from '../lib/plan'
import { planDrafts } from '../lib/planDrafts'
import { usePlanningSelection, usePlanningTask } from '../lib/planningScope'
import { restartTerminal } from '../lib/sessions'
import { commandProvider } from '../lib/providers'
import { recordPlannerStart } from '../lib/stageRecord'
import { linkStory } from '../lib/stories'
import { activeTaskOf, refreshTasks, seedNewTask, transferProjectDraft } from '../lib/tasks'
import { useStageModel } from '../lib/useStageModel'
import { autoBlocker, workError } from '../lib/workBlocker'
import { worktreeChip } from '../lib/worktreeLabel'
import { emptyTaskWorkspace, useStore } from '../store'
import {
  PLAN_SCOPE,
  plannerSessionId,
  planningTask,
  PROJECT_DRAFT,
  type PlannerProposal,
} from '../types'
import Canvas from './Canvas'
import PersistedGroup from './PersistedGroup'
import { useCollapsed } from '../lib/useCollapsed'
import PlanDocument from './PlanDocument'
import PlanSteps from './PlanSteps'
import PlannerPicker from './PlannerPicker'
import LimitNotice from './LimitNotice'
import ProviderRunsPanel from './ProviderRunsPanel'
import StatusLabel from './status/StatusLabel'
import TerminalControl from './TerminalControl'
import TerminalPane from './TerminalPane'
import WorkFeedback from './WorkFeedback'
import './plan.css'

const EMPTY_PLANNING_WORKSPACE = emptyTaskWorkspace()
const PLAN_TERMINAL_PANEL = 'PlanView-terminal'
const PLAN_SIDE_MIN_SIZE = '280px'

function PlusIcon() {
  return (
    <svg
      className="plan-icon"
      width="12"
      height="12"
      viewBox="0 0 12 12"
      fill="none"
      aria-hidden="true"
    >
      <path
        d="M6 2.25v7.5M2.25 6h7.5"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  )
}

function CloseIcon() {
  return (
    <svg
      className="plan-icon"
      width="10"
      height="10"
      viewBox="0 0 10 10"
      fill="none"
      aria-hidden="true"
    >
      <path
        d="M2.5 2.5 7.5 7.5M7.5 2.5 2.5 7.5"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
      />
    </svg>
  )
}

function ChevronIcon() {
  return (
    <svg
      className="plan-icon"
      width="12"
      height="12"
      viewBox="0 0 12 12"
      fill="none"
      aria-hidden="true"
    >
      <path
        d="M4.5 2.75 7.75 6 4.5 9.25"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

function plannerActivity(sid: string | undefined) {
  const session = sid ? useStore.getState().sessions[sid] : undefined
  return `${sid ?? ''}:${session?.running ? 1 : 0}:${session?.status?.agent?.state ?? ''}:${session?.replies?.length ?? 0}:${session?.activity?.at(-1)?.sequence ?? 0}`
}

export default function PlanView() {
  const project = useStore((s) => s.project)
  const task = usePlanningTask()
  const selectDraft = usePlanningSelection((s) => s.selectDraft)
  const workspace = useStore((s) =>
    task === s.activeTask ? s : (s.taskWorkspaces[task ?? ''] ?? EMPTY_PLANNING_WORKSPACE),
  )
  const nodes = useStore((s) => s.nodes)
  const edges = useStore((s) => s.edges)
  const devices = useStore((s) => s.devices)
  const highlighted = workspace.highlighted
  const startedWith = useStore((s) => s.planStartedWith)
  const sessions = useStore((s) => settledSessions(s.sessions))
  const taskTitle = useStore((s) => activeTaskOf(s)?.title)
  useClockTick()
  const toggleHighlight = (id: string) =>
    project &&
    useStore.getState().patchTask(project.id, task, {
      highlighted: highlighted.includes(id)
        ? highlighted.filter((i) => i !== id)
        : [...highlighted, id],
    })
  const clearHighlights = () =>
    project && useStore.getState().patchTask(project.id, task, { highlighted: [] })
  const activeId = workspace.planActive
  const planStory = workspace.planStory
  const planStoryTerminal = workspace.planStoryTerminal
  const stories = useStore((s) => s.stories)
  const roles = useStore((s) => s.agentRoles)
  const setActiveId = (planActive: string) =>
    project && useStore.getState().patchTask(project.id, task, { planActive })
  const proposalKey = `${project?.id ?? ''}\n${task ?? ''}`
  const [proposalResult, setProposalResult] = useState<{
    key: string
    value: PlannerProposal | null
  }>({ key: '', value: null })
  const proposal = proposalResult.key === proposalKey ? proposalResult.value : null
  // Outline the proposed components on the canvas until the proposal is applied.
  const proposedIds = proposal?.assignments.map((a) => a.componentId).join('\n') ?? ''
  useEffect(() => {
    useStore.getState().setProposedScope(proposedIds ? proposedIds.split('\n') : [])
    return () => useStore.getState().setProposedScope([])
  }, [proposedIds])
  const [proposalBusy, setProposalBusy] = useState(false)
  const [proposalError, setProposalError] = useState('')
  const [contextOpen, setContextOpen] = useState(false)
  const [context, setContext] = useState('Loading planner context…')
  const [pendingTransfer, setPendingTransfer] = useState<{ projectId: string; task: string }>()
  useEffect(() => {
    if (!project || task !== PROJECT_DRAFT) return
    let disposed = false
    void planTransferPending(project.id)
      .then((nextTask) => {
        if (!disposed)
          setPendingTransfer(nextTask ? { projectId: project.id, task: nextTask } : undefined)
      })
      .catch((e) => {
        if (!disposed) setProposalError(String(e))
      })
    return () => {
      disposed = true
    }
  }, [project, task, workspace.simple?.transferTarget])
  const retryTask =
    workspace.simple?.transferTarget ??
    (pendingTransfer?.projectId === project?.id ? pendingTransfer?.task : undefined)
  const [restarting, setRestarting] = useState(false)
  const [implementing, setImplementing] = useState(false)
  const [handoffResult, setHandoffResult] = useState<{ key: string; error?: Error }>()
  const [planLoads, setPlanLoads] = useState(0)
  const [planEditState, setPlanEditState] = useState<{ key: string | null; editing: boolean }>({
    key: null,
    editing: false,
  })
  const [plan, setPlan] = useState('')
  // The file as last read or written, to tell edits apart and notice the planner rewriting it.
  const [planBase, setPlanBase] = useState('')
  const [planLoading, setPlanLoading] = useState(false)
  const [planSaving, setPlanSaving] = useState(false)
  // Keep background/reload read errors separate from save errors so a read never hides a failed save.
  const [readError, setReadError] = useState<{ key: string; message: string } | null>(null)
  const [saveError, setSaveError] = useState<{ key: string; message: string } | null>(null)
  // The planner rewrote the file since it was loaded; the next Save replaces it anyway.
  const [overwrite, setOverwrite] = useState(false)
  // The file is longer than the editor holds, so saving would lose the rest.
  const [planCut, setPlanCut] = useState(false)
  // A save is in flight; a read that finishes meanwhile must not replace the editor's text.
  const saving = useRef(false)
  // Bumped on every edit, reload, and save start/end so an earlier read never overwrites newer state.
  const planMutation = useRef(0)
  const loadedKeyRef = useRef<string | null>(null)
  const inspectorRef = useRef<HTMLElement>(null)
  const terminals = planTerminals(devices)
  const planRole = roleDevice(devices, roles, 'plan')?.id
  // Until a tab is picked, the running planner is shown (whichever flow started it), else the
  // project's plan agent.
  const active =
    terminals.find((t) => t.id === activeId) ??
    terminals.find((t) => sessions[plannerSessionId(t.id, project?.id, task)]?.running) ??
    terminals.find((t) => t.id === planRole) ??
    terminals[0]
  const sid = active ? plannerSessionId(active.id, project?.id, task) : undefined
  // The terminal panel stays mounted and collapses without a planner: react-resizable-panels
  // can't add a panel to a mounted group, and the saved split must keep naming both panels.
  const terminalPanel = useCollapsed(PLAN_TERMINAL_PANEL, !!(active && sid))
  const session = sid ? sessions[sid] : undefined
  const plannerPlan = useStore((s) => latestPlan(sid ? s.sessions[sid] : undefined))
  const records = useStore((s) => s.sessionRecords)
  const tasks = useStore((s) => s.tasks)
  // Planners this scope doesn't show, such as the Chat lead's in another worktree.
  const elsewhere = project
    ? plannersElsewhere(
        records,
        (id) => !!sessions[id]?.running,
        project.id,
        new Set(terminals.map((t) => plannerSessionId(t.id, project.id, task))),
      )
    : []
  const story = active && planStoryTerminal === active.id ? (planStory ?? undefined) : undefined
  const nearby = nearbyIds(highlighted, edges)
  const stale = !!(
    sid &&
    session?.running &&
    startedWith[sid] !== [...highlighted].sort().join(',')
  )
  // Only Claude follows a new briefing when it resumes, and only if its options could be checked.
  const record = records.find((r) => r.id === sid)
  const provider =
    record?.metadata.adapter ?? (active && (active.adapter ?? commandProvider(active.command)))
  const keepsBriefing =
    (!!provider && provider !== 'claude') || !!record?.conversationBriefing?.outdated

  useEffect(() => {
    if (!contextOpen || !project) return
    let disposed = false
    void planContext(useStore.getState().toProject(), highlighted, story, task)
      .then((text) => {
        if (!disposed) setContext(text)
      })
      .catch((e) => {
        if (!disposed) setContext(String(e))
      })
    return () => {
      disposed = true
    }
  }, [contextOpen, project, nodes, edges, highlighted, story, stories, task])

  const projectId = project?.id
  useEffect(() => {
    if (!projectId) return
    let disposed = false
    const load = () =>
      planRead(projectId, task ?? undefined)
        .then(() => proposalRead(projectId, task ?? undefined))
        .then((value) => {
          if (!disposed) {
            setProposalResult({ key: proposalKey, value })
            setProposalError('')
          }
        })
        .catch((e) => {
          if (!disposed) setProposalError(String(e))
        })
    void load()
    // A planner's submission is the only other writer of the pending proposal.
    const unlisten = onProposal((event) => {
      if (event.projectId === projectId && event.task === planningTask(task)) {
        void load()
        if (!planDrafts.has(`${projectId}\n${task ?? ''}`)) setPlanLoads((n) => n + 1)
      }
    })
    return () => {
      disposed = true
      void unlisten.then((stop) => stop())
    }
  }, [projectId, proposalKey, task])

  const applyProposal = async () => {
    if (!projectId || !proposal) return
    const map = useStore.getState().toProject()
    const targetTask = task
    setProposalBusy(true)
    setProposalError('')
    try {
      const ids = await proposalApply(map, targetTask ?? undefined, proposal)
      setProposalResult({ key: proposalKey, value: null })
      useStore.getState().patchTask(projectId, targetTask, {
        highlighted: ids,
        implementationComponents: ids.map((id) => ({ id, visible: true })),
      })
      await refreshTasks(projectId)
      if (useStore.getState().project?.id === projectId) loadPlan()
    } catch (e) {
      if (
        useStore.getState().project?.id === projectId &&
        useStore.getState().activeTask === targetTask
      )
        setProposalError(String(e))
    } finally {
      setProposalBusy(false)
    }
  }
  const planKey = projectId ? `${projectId}\n${task ?? ''}` : null
  // Which worktree a handoff targeted, so switching away hides its error.
  const handoffKey = `${projectId ?? ''}\n${task ?? ''}`
  const handoffError = handoffResult?.key === handoffKey ? handoffResult.error : undefined
  const blockedMessage = useStore(
    () => task !== PROJECT_DRAFT && autoBlocker(projectId, task)?.message,
  )
  const autoHold = blockedMessage ? autoBlocker(projectId, task) : undefined
  // Which plan a finished save belongs to, so a project switch mid-save doesn't show its result.
  const currentKey = useRef(planKey)
  useEffect(() => {
    currentKey.current = planKey
  }, [planKey])
  const planEditing =
    planEditState.key === planKey
      ? planEditState.editing
      : Boolean(planKey && planDrafts.has(planKey))
  const setPlanEditing = (editing: boolean) => setPlanEditState({ key: planKey, editing })
  // Refresh the rendered plan when the active planner finishes work or writes files, unless the
  // user has unsaved edits in `planDrafts`. Tool activity arrives on every call, so the signal
  // settles for a second before it triggers a read.
  const [plannerSignal, setPlannerSignal] = useState(() => plannerActivity(sid))
  useEffect(() => {
    let last = plannerActivity(sid)
    let timer = setTimeout(() => setPlannerSignal(last), 1000)
    const unsubscribe = useStore.subscribe((state, previous) => {
      if (!sid || state.sessions[sid] === previous.sessions[sid]) return
      const signal = plannerActivity(sid)
      if (last === signal) return
      clearTimeout(timer)
      timer = setTimeout(() => setPlannerSignal(signal), 1000)
      last = signal
    })
    return () => {
      unsubscribe()
      clearTimeout(timer)
    }
  }, [sid])
  // The plan the editor holds; edits wait until it matches the current project.
  const [loadedKey, setLoadedKey] = useState<string | null>(null)
  useEffect(() => {
    if (!projectId || !planKey) return
    const draft = planDrafts.get(planKey)
    // A background refresh for the already-loaded scope must not disturb an active draft or save.
    if (loadedKeyRef.current === planKey && (draft || saving.current)) return
    let disposed = false
    const readGen = planMutation.current
    const load = draft
      ? Promise.resolve({ ...draft, cut: false })
      : planRead(projectId, task ?? undefined).then(({ text, cut }) => ({
          text,
          base: text,
          overwrite: false,
          cut,
        }))
    load
      .then((loaded) => {
        if (disposed) return
        setPlanLoading(false)
        // The user edited or saved while the file was read: ignore the stale read.
        if (
          !draft &&
          (planMutation.current !== readGen || planDrafts.has(planKey) || saving.current)
        )
          return
        setPlan(loaded.text)
        setPlanBase(loaded.base)
        setOverwrite(loaded.overwrite)
        setPlanCut(loaded.cut)
        loadedKeyRef.current = planKey
        setLoadedKey(planKey)
        setReadError((prev) => (prev?.key === planKey ? null : prev))
      })
      .catch((e) => {
        if (disposed) return
        setPlanLoading(false)
        if (
          !draft &&
          (planMutation.current !== readGen || planDrafts.has(planKey) || saving.current)
        )
          return
        setReadError({ key: planKey, message: String(e) })
      })
    return () => {
      disposed = true
    }
  }, [projectId, planKey, planLoads, task, plannerSignal])
  // The editor still holds another scope's plan (or none) until this scope's plan loads.
  const planStale = loadedKey !== planKey
  const editPlan = (text: string) => {
    if (!planKey || planStale) return
    planMutation.current += 1
    setPlan(text)
    if (text === planBase && !overwrite) planDrafts.delete(planKey)
    else planDrafts.set(planKey, { text, base: planBase, overwrite })
  }
  const loadPlan = () => {
    if (!planKey || saving.current) return
    planDrafts.delete(planKey)
    planMutation.current += 1
    setPlanLoading(true)
    setReadError((prev) => (prev?.key === planKey ? null : prev))
    setSaveError((prev) => (prev?.key === planKey ? null : prev))
    setPlanLoads((n) => n + 1)
  }

  /** Save the editor's plan; `false` when it wasn't saved (a conflict or an error). */
  const savePlan = async () => {
    if (!projectId || !planKey || planStale) return false
    const key = planKey
    const text = plan
    planMutation.current += 1
    setPlanSaving(true)
    setSaveError((prev) => (prev?.key === key ? null : prev))
    saving.current = true
    try {
      // The backend replaces the file only while it still holds what was loaded, unless the
      // user chose to replace the planner's newer version.
      const saved = await planWrite(projectId, task ?? undefined, text, overwrite ? null : planBase)
      if (!saved) {
        planDrafts.set(key, { text, base: planBase, overwrite: true })
        if (currentKey.current === key) {
          setOverwrite(true)
          setPlanEditing(true)
        }
        return false
      }
      planDrafts.delete(key)
      if (currentKey.current === key) {
        setPlanBase(text)
        setOverwrite(false)
      }
      return true
    } catch (e) {
      if (currentKey.current === key) setSaveError({ key, message: String(e) })
      return false
    } finally {
      planMutation.current += 1
      saving.current = false
      setPlanSaving(false)
    }
  }
  const planReadError = readError?.key === planKey ? readError.message : undefined
  const planSaveError = saveError?.key === planKey ? saveError.message : undefined
  const planFailed = planStale && !!planReadError
  const planBusy = planLoading || planSaving || (planStale && !planFailed)
  const shownPlan = planStale ? '' : plan
  const planEdited = !planStale && plan !== planBase
  const planHint = planStale
    ? planReadError
    : planCut
      ? 'The plan is longer than 64 KiB, so only its start is shown; edit the file itself.'
      : overwrite
        ? 'The planner rewrote the plan since it was loaded. Reload to see it, or Save again to replace it.'
        : (planSaveError ??
          (planEdited ? 'Unsaved changes · saving clears applied assignments' : planReadError))

  const restart = async () => {
    if (!active) return
    setRestarting(true)
    try {
      const requestId = await restartTerminal(PLAN_SCOPE, active.id, task)
      // Only a planner that started is planning.
      if (requestId) recordPlannerStart(projectId, task, active.id, requestId)
    } finally {
      setRestarting(false)
    }
  }

  /** Hand the plan to the active worktree, which is `key` (see `handoffKey`). */
  const implement = async (key = handoffKey) => {
    if (implementing || !active) return
    setImplementing(true)
    setHandoffResult(undefined)
    try {
      await launchBuild('manual', active.id, projectId!, task, 'follow', {
        projectId: projectId!,
        task,
      })
    } catch (e) {
      setHandoffResult({ key, error: workError(e) })
    } finally {
      setImplementing(false)
    }
  }
  const implementLabel = implementing ? 'Starting build…' : 'Implement →'
  const stage = useStageModel()
  const scopeName = task === PROJECT_DRAFT ? 'Draft workspace' : (taskTitle ?? 'Main worktree')
  const scopeSubtitle =
    task === PROJECT_DRAFT
      ? 'Project draft — includes any unassigned legacy shared plan. Transferred when you create a worktree.'
      : 'Belongs to this worktree.'

  return (
    <PersistedGroup layoutId="PlanView-2" orientation="horizontal" className="workspace">
      <Panel id="PlanView-canvas" defaultSize={`${100 - CHAT_DEFAULT_SIZE}`} minSize="30">
        <Canvas />
      </Panel>
      <Separator className="separator" />
      <Panel
        id="PlanView-side"
        defaultSize={`${CHAT_DEFAULT_SIZE}`}
        // The inspector's controls need about 280px; a percentage alone squeezes them in narrow
        // windows.
        minSize={PLAN_SIDE_MIN_SIZE}
      >
        <div className="plan-dock">
          <PersistedGroup layoutId="PlanView-side" orientation="vertical">
            <Panel id="PlanView-inspector" defaultSize="45" minSize="15">
              <aside className="plan-inspector" ref={inspectorRef}>
                <LimitNotice stages={['plan']} />
                <ProviderRunsPanel kind="scan" />

                <section className="plan-card plan-header-card">
                  <div className="plan-segmented" role="group" aria-label="Planning scope">
                    <button
                      type="button"
                      className="plan-segment"
                      data-scope="worktree"
                      aria-pressed={task !== PROJECT_DRAFT}
                      title={taskTitle ?? 'Main worktree'}
                      onClick={() => selectDraft(false)}
                    >
                      This worktree
                    </button>
                    <button
                      type="button"
                      className="plan-segment"
                      data-scope="draft"
                      aria-pressed={task === PROJECT_DRAFT}
                      onClick={() => selectDraft(true)}
                    >
                      Project draft
                    </button>
                  </div>
                  {planStory && (
                    <div className="plan-story-chip">
                      <span className="plan-story-label">Story</span>
                      <span className="plan-story-title">
                        {stories.find((s) => s.id === planStory)?.title ?? planStory}
                      </span>
                      <button
                        type="button"
                        className="plan-chip-remove"
                        aria-label="Dismiss story"
                        title="Dismiss story"
                        onClick={() =>
                          projectId &&
                          useStore.getState().patchTask(projectId, task, {
                            planStory: null,
                            planStoryTerminal: null,
                          })
                        }
                      >
                        <CloseIcon />
                      </button>
                    </div>
                  )}
                  <div className="plan-header-overflow">
                    <span className="plan-scope-name" title={scopeName}>
                      {scopeName}
                    </span>
                    <button
                      type="button"
                      className="plan-new-worktree"
                      title={
                        task === PROJECT_DRAFT
                          ? 'Transfer this draft and its history into a new worktree. Finish or stop its planner first.'
                          : 'Create a new worktree'
                      }
                      onClick={() =>
                        seedNewTask(
                          (created, pid) => {
                            if (planStory) void linkStory(pid, planStory, created.id)
                          },
                          { copyPlan: task === PROJECT_DRAFT, components: highlighted },
                        )
                      }
                    >
                      <PlusIcon />
                      <span>New worktree</span>
                    </button>
                  </div>
                </section>

                <div className="plan-action-block">
                  <div className="plan-implement">
                    {task === PROJECT_DRAFT ? (
                      retryTask ? (
                        <button
                          type="button"
                          className="primary plan-primary-btn"
                          disabled={implementing}
                          onClick={async () => {
                            setImplementing(true)
                            try {
                              await transferProjectDraft(projectId!, retryTask)
                              setPendingTransfer(undefined)
                              setHandoffResult(undefined)
                              useStore.getState().setActiveTask(retryTask)
                            } catch (e) {
                              setHandoffResult({ key: handoffKey, error: workError(e) })
                            } finally {
                              setImplementing(false)
                            }
                          }}
                        >
                          Retry transfer to worktree
                        </button>
                      ) : (
                        <p className="plan-draft-hint">
                          Create a worktree to build this project draft.
                        </p>
                      )
                    ) : (
                      <button
                        type="button"
                        className={
                          stage?.state.step === 'planReady'
                            ? 'primary plan-primary-btn'
                            : 'plan-primary-btn'
                        }
                        disabled={implementing || proposalBusy || !!autoHold || !active}
                        onClick={() => void implement()}
                      >
                        {implementing
                          ? implementLabel
                          : `Implement in ${taskTitle ?? 'main worktree'} →`}
                      </button>
                    )}
                  </div>
                  {autoHold && <WorkFeedback error={autoHold} />}
                  {handoffError && handoffError.message !== autoHold?.message && (
                    <WorkFeedback error={handoffError} />
                  )}
                  {elsewhere.map((planner) => (
                    <p className="plan-elsewhere" role="status" key={planner.id}>
                      <span className="plan-elsewhere-dot" aria-hidden="true" />
                      <span className="plan-elsewhere-text">
                        {planner.name} is planning in {worktreeChip(tasks, planner.task).label}
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          selectDraft(false)
                          useStore.getState().setActiveTask(planner.task)
                        }}
                      >
                        Show
                      </button>
                    </p>
                  ))}
                </div>

                <section className="plan-card plan-focus-card" aria-label="Focus">
                  <div className="plan-section-header">
                    <h3 className="plan-section-heading">Focus</h3>
                    <button
                      type="button"
                      className="plan-text-btn"
                      disabled={highlighted.length === 0}
                      onClick={clearHighlights}
                    >
                      Clear
                    </button>
                  </div>
                  <p className="plan-focus-summary">
                    {highlighted.length
                      ? `${highlighted.length} ${highlighted.length === 1 ? 'component' : 'components'} · ${nearby.size} nearby`
                      : 'Whole project — click components to focus the plan.'}
                  </p>
                  {highlighted.length > 0 && (
                    <div className="plan-focus-chips">
                      {highlighted.map((id) => {
                        const node = nodes.find((n) => n.id === id)
                        if (!node) return null
                        return (
                          <span key={id} className="plan-focus-chip">
                            <span
                              className="kind-dot"
                              style={{ background: KIND_COLOR[node.data.kind] }}
                            />
                            <span className="plan-focus-chip-name">{node.data.name}</span>
                            <button
                              type="button"
                              className="plan-chip-remove"
                              onClick={() => toggleHighlight(id)}
                              aria-label={`Remove ${node.data.name} from planner scope`}
                              title={`Remove ${node.data.name}`}
                            >
                              <CloseIcon />
                            </button>
                          </span>
                        )
                      })}
                    </div>
                  )}
                </section>

                {proposal && (
                  <section className="plan-card proposed-scope" aria-label="Proposed scope">
                    <div className="plan-section-header">
                      <h3 className="plan-section-heading">Proposed scope</h3>
                      <span className="plan-badge">
                        {proposal.assignments.length}{' '}
                        {proposal.assignments.length === 1 ? 'component' : 'components'}
                      </span>
                    </div>
                    {proposal.assignments.length > 0 && (
                      <dl className="plan-assignments">
                        {proposal.assignments.map((entry) => (
                          <div className="plan-assignment" key={entry.componentId}>
                            <dt>
                              {nodes.find((n) => n.id === entry.componentId)?.data.name ??
                                entry.componentId}
                            </dt>
                            <dd>{entry.assignment}</dd>
                          </div>
                        ))}
                      </dl>
                    )}
                    {proposal.plan.trim() && (
                      <div className="plan-proposal-plan">
                        <PlanDocument value={proposal.plan} readOnly />
                      </div>
                    )}
                    <div className="plan-proposal-footer">
                      <button
                        type="button"
                        className="primary plan-primary-btn"
                        disabled={proposalBusy || task === PROJECT_DRAFT}
                        onClick={() => void applyProposal()}
                      >
                        {proposalBusy ? 'Applying…' : 'Apply selection'}
                      </button>
                      <p className="plan-proposal-hint">
                        Saves this plan and assignments to the active worktree and selects its
                        components.
                      </p>
                    </div>
                  </section>
                )}
                {proposalError && <p className="plan-error-banner">{proposalError}</p>}

                {plannerPlan?.length ? (
                  <div className="plan-card plan-checklist-card">
                    <h3 className="plan-section-heading">Planner progress</h3>
                    <PlanSteps plan={plannerPlan} label="Planner steps" />
                  </div>
                ) : null}

                <section className="plan-card plan-file" aria-label="Saved plan">
                  <PlanDocument
                    title="Saved plan"
                    subtitle={scopeSubtitle}
                    value={shownPlan}
                    onChange={editPlan}
                    editable
                    editing={planEditing}
                    onEditingChange={(editing) => {
                      // The shown plan may predate the planner's latest write (reads settle for a
                      // second), so editing without a draft starts from a fresh read; the editor
                      // stays disabled until it lands, keeping edits based on the current file.
                      if (editing && planKey && !planDrafts.has(planKey) && !saving.current)
                        loadPlan()
                      setPlanEditing(editing)
                    }}
                    busy={planBusy}
                    readOnly={planCut || planStale}
                    fitRef={inspectorRef}
                    edited={planEdited}
                    overwrite={overwrite}
                    hint={planHint}
                    emptyText="No plan yet. Ask the planner, or write one."
                    onClear={() => editPlan('')}
                    onReload={loadPlan}
                    onSave={() => void savePlan()}
                  />
                </section>

                <details
                  className="plan-disclosure plan-context"
                  open={contextOpen}
                  onToggle={(e) => setContextOpen(e.currentTarget.open)}
                >
                  <summary className="plan-disclosure-summary">
                    <span className="plan-chevron" aria-hidden="true">
                      <ChevronIcon />
                    </span>
                    <span className="plan-section-heading">Planner context</span>
                  </summary>
                  <div className="plan-disclosure-body">
                    <pre className="plan-context-pre">{context}</pre>
                  </div>
                </details>
              </aside>
            </Panel>

            <Separator
              className={`separator horizontal ${active && sid ? '' : 'hidden'}`}
              disabled={!(active && sid)}
            />
            <Panel id={PLAN_TERMINAL_PANEL} defaultSize="55" minSize="20" {...terminalPanel.props}>
              {active && sid && (
                <div className="terminal-dock planner-terminal">
                  <div className="tabs">
                    <PlannerPicker
                      terminals={terminals}
                      activeId={active.id}
                      task={task}
                      onPick={setActiveId}
                    />
                    <span className="spacer" />
                    <span className="tab-actions">
                      <StatusLabel status={terminalStatus(active.kind, session)} />
                      <TerminalControl
                        kind={active.kind}
                        componentId={PLAN_SCOPE}
                        terminalId={active.id}
                        sid={sid}
                        session={session}
                        task={task}
                        restarting={restarting}
                        onRestart={restart}
                      />
                    </span>
                  </div>
                  {stale && (
                    <div className="planner-stale" role="status">
                      <span className="planner-stale-dot" aria-hidden="true" />
                      <span className="planner-stale-text">
                        {keepsBriefing
                          ? 'Highlights changed — start a new conversation to apply; a restart keeps the earlier briefing'
                          : 'Highlights changed — restart to apply'}
                      </span>
                      {!keepsBriefing && (
                        <button
                          type="button"
                          className="planner-stale-action"
                          disabled={restarting}
                          onClick={() => void restart()}
                        >
                          {restarting ? 'Restarting…' : 'Restart'}
                        </button>
                      )}
                    </div>
                  )}
                  <TerminalPane key={sid} componentId={PLAN_SCOPE} terminal={active} task={task} />
                </div>
              )}
            </Panel>
          </PersistedGroup>
        </div>
      </Panel>
    </PersistedGroup>
  )
}
