// Mirrors patchbay-core's serde types.

/** Built-in detector and preset provenance; mirrors core `model::BUILTIN_SOURCE`. */
export const BUILTIN_SOURCE = 'builtin'
/** Mirrors the reserved recipient in core's chat orchestration. */
export const LEAD_RECIPIENT = 'lead'
export const SET_AUTO_STAGE = 'setAutoStage'
export const SKIP_AUTO_STAGE = 'skipAutoStage'
export const RETRY_AUTO = 'retryAuto'
export const SCHEDULE_AUTO_RESUME = 'scheduleAutoResume'
export const CANCEL_AUTO_RESUME = 'cancelAutoResume'
export const SET_AUTO_USAGE_RESUME = 'setAutoUsageResume'
export const CREATE_WORKTREE = 'createWorktree'
export type WorkflowAction =
  | 'startAgent'
  | 'startTask'
  | 'startPlan'
  | 'startBuild'
  | 'startReview'
  | 'startFix'
  | 'startMerge'
  | 'startCouncilReview'
  | 'startAuto'
  | 'pauseAuto'
  | 'resumeAuto'
  | typeof SET_AUTO_STAGE
  | typeof SKIP_AUTO_STAGE
  | typeof RETRY_AUTO
  | typeof SCHEDULE_AUTO_RESUME
  | typeof CANCEL_AUTO_RESUME
  | typeof SET_AUTO_USAGE_RESUME
  | typeof CREATE_WORKTREE
  | 'stopAuto'
  | 'closeAgent'
  | 'setWorktreeCleanup'
  /** Saved by another Patchbay build (core's `#[serde(other)]` fallback); never run. */
  | 'unknown'
export type WorkflowState =
  | 'queued'
  | 'waiting'
  | 'starting'
  /** Left over when work paused or stopped: waits for the user to resume or discard it. */
  | 'held'
  | 'running'
  | 'completed'
  | 'uncertain'
  | 'failed'
  /** An Auto run paused or waits for the user, rather than failing. */
  | 'needsUser'
  | 'unknown'
export type OwnerKind = 'chat' | 'auto' | 'unknown'

export const SCAN_SCOPE = '@scan'
export const COORDINATOR_SCOPE = '@coordinator'
export const WORKER_SCOPE = '@worker'
export const PLAN_SCOPE = '@plan'
export const PROJECT_DRAFT = '_project_draft'
export const MAIN_PLANNING_TASK = '_worktree_main'
export type PlanningScope = { kind: 'projectDraft' } | { kind: 'worktree'; task: string | null }
export const planningScope = (task: string | null): PlanningScope =>
  task === PROJECT_DRAFT ? { kind: 'projectDraft' } : { kind: 'worktree', task }
export const planningTask = (task?: string | null) => task ?? MAIN_PLANNING_TASK
export const plannerChatTask = (task?: string | null) =>
  task === MAIN_PLANNING_TASK ? null : (task ?? null)

export const TASK_ROOT_SCOPE = '@task'
export const MERGE_SCOPE = '@merge'
export const REVIEW_SCOPE = '@review'
/** Mirrors `model::MAP_SCOPE`: the agents that propose the map's dependencies and stack. */
export const MAP_SCOPE = '@map'
/** Mirrors `link_proposals::MAP_TERMINAL`, the one detection terminal of a project. */
export const MAP_AGENT_TERMINAL = 'detect'
/** Mirrors `stack_proposals::STACK_TERMINAL`: stack detection, beside it at `MAP_SCOPE`. */
export const STACK_AGENT_TERMINAL = 'stack'
/**
 * A fresh agent's first task, `context::Kickoff`. A fix names the review session; the backend
 * reads its recorded worktree and branch, and refuses once that branch isn't checked out there.
 * Without one, it starts a former fix terminal again from the branch its own record keeps. `plan`
 * prompts an Auto planner; `planStory` plans the backend-owned Story section.
 */
export type Kickoff =
  | { kind: 'implementPlan' }
  | { kind: 'fixFindings'; reviewSession?: string }
  | { kind: 'plan' }
  | { kind: 'planStory' }
  | { kind: 'planRequest' }

export const isReviewAgentScope = (scope: string) => scope === MERGE_SCOPE || scope === REVIEW_SCOPE

export const isReservedScope = (scope: string) =>
  scope === SCAN_SCOPE ||
  scope === COORDINATOR_SCOPE ||
  scope === WORKER_SCOPE ||
  scope === PLAN_SCOPE ||
  scope === TASK_ROOT_SCOPE ||
  scope === MAP_SCOPE ||
  isReviewAgentScope(scope)

/** Scopes rendered in their own panels instead of Navigation's dock. */
export const showsInBuild = (scope: string) => scope !== PLAN_SCOPE && !isReviewAgentScope(scope)

export const sessionView = (scope: string): View | null =>
  isReviewAgentScope(scope) ? 'review' : scope === PLAN_SCOPE ? 'plan' : null

/** A whole-branch merge between existing worktrees of the project repository. */
export interface MergeRequest {
  /** Automatic merge is pinned to the commit that passed review. */
  expectedSourceHead?: string
  /** Uncommitted source changes the user agreed the merge agent should commit first. */
  commitSource?: string[]
  source: string
  sourceBranch: string
  destination: string
  destinationBranch: string
}
export interface ReviewRequest {
  focus?: string
  worktree: string
  branch: string
  base: string
  /** The reviewer's preset id when several review at once; each gets its own session and file. */
  lane?: string
  /** Shared by reviewers launched together, whose findings combine. */
  round?: string
  /**
   * Every lane of a round whose reviewers launch one after another (a council), so it reads
   * incomplete, never clean, until each has written.
   */
  lanes?: string[]
}

export type Severity = 'critical' | 'high' | 'medium' | 'low'
/** Most severe first. */
export const SEVERITIES: Severity[] = ['critical', 'high', 'medium', 'low']
export interface Verdict {
  clean: boolean
  counts: Record<Severity, number>
}
export type MergeOutcome = 'merged' | 'alreadyIntegrated' | 'inProgress' | 'dirty' | 'notMerged'
export interface AutoBrief {
  autonomous?: boolean
  goal: string
  fixFloor: Severity | null
  effortNote: string
  commit: boolean
  /** The extension that imported this goal's story; the backend writes it as untrusted. */
  importedFrom?: string | null
}
/** The jobs an agent preset can be assigned to globally in workspace settings. */
export type AgentRole =
  'scan' | 'plan' | 'implement' | 'worker' | 'review' | 'fix' | 'merge' | 'task'
export const AGENT_ROLES: AgentRole[] = [
  'plan',
  'implement',
  'review',
  'fix',
  'merge',
  'task',
  'scan',
  'worker',
]
/** Roles that belong to Auto's pipeline (excludes Chat-only roles such as Quick tasks). */
export const AUTO_AGENT_ROLES: AgentRole[] = [
  'plan',
  'implement',
  'review',
  'fix',
  'merge',
  'scan',
  'worker',
]
export type ChatOutputKind = 'image' | 'video' | 'pdf' | 'text' | 'other'
export interface ChatOutputFile {
  path: string
  assetPath?: string
  name: string
  extension: string
  exists: boolean
  size: number | null
  kind: ChatOutputKind
  preview?: string
}
/** Preset ids per role; only `review` uses more than its first entry. */
export type AgentRoles = Partial<Record<AgentRole, string[]>>
export interface EffortSettings {
  maxRounds: number
  severityFloor: Severity
  validate: boolean
}
export type AutoStage =
  'scan' | 'plan' | 'implement' | 'validate' | 'review' | 'fix' | 'mergeGate' | 'merge' | 'done'
/**
 * How the backend's refusals of an action start while another action or a stopping environment
 * holds its lane (`actions.rs` `ACTION_RUNNING`, `ENVIRONMENT_STOPPING`).
 */
export const ACTION_BUSY = [
  'Another environment start or validation is',
  'An environment is still stopping',
] as const
/** The service's refusal of a launch into a session slot whose terminal still runs (`session.rs`). */
export const TERMINAL_RUNNING = 'Terminal is already running; reconnect instead'
/** The start of the refusal of an automated launch into a merge agent's reserved worktree. */
export const WORKTREE_BUSY = 'This worktree is reserved'
/** The same refusal from a session service built before manual launches skipped it. */
export const LEGACY_WORKTREE_BUSY = 'An exclusive session requires an unused worktree'
/**
 * A session Auto tracks. Auto owns one it launched while its process generation is the one it
 * launched: its start time, else (when that couldn't be read) its launch request is still its
 * record's latest.
 */
export interface AutoLaunch {
  sessionId: string
  startedMs?: number
  requestId?: string
  /** The reviewer's lane in Auto's review round (its preset id); `null` for a single reviewer. */
  lane?: string | null
  turnSince?: number
  observedWorking?: boolean
}
export interface AutoRun {
  /** The Fix conversation setting when the run started; absent continues the reviewer. */
  continueReview?: boolean
  /** The run or Agent roles named a Fix agent when it started, rather than defaulting to a reviewer. */
  fixChosen?: boolean
  /** Stable through Resume until its Builder is tracked and given up, or it can't be delivered. */
  buildRequest?: string
  handoffPlanner?: AutoLaunch & { generation?: number; owned: boolean }
  /** Resolve routine decisions and recover while this project is open. */
  autonomous?: boolean
  /** Startup continuation, cleared before resuming; never overrides an explicit pause. */
  restartPending?: boolean
  recovery?: {
    stage: AutoStage
    mark: string
    attempts: number
    action?: string
    atMs?: number
    pending?: boolean
    reason: string
  }
  runId: string
  /** Stable worktree lease across controller resumes; new runs get a new identity. */
  ownershipId?: string
  status: 'running' | 'paused' | 'waitingOnYou' | 'stopped' | 'done' | 'failed'
  /** A confirmed Stop is in progress or failed; its agents may still be running. */
  stopPending?: boolean
  /** Allow this run to launch work while another worktree or project tab is selected. */
  background?: boolean
  /** Opt in to scheduling a continuation when the launch usage gate blocks. */
  resumeOnUsageReset?: boolean
  /** Local to this usage pause. Only an explicit wake choice owns an OS registration. */
  usageChoice?: 'stay' | 'resume' | { wakeId: string }
  /** One persisted, one-time continuation; executed only while Patchbay is open. */
  resumeTrigger?: { kind: 'time' | 'usage'; atMs: number }
  usageWait?: {
    providers: UsageProvider[]
    atMs: number
    /** The stopped agent stays open, to be prompted on after the reset. */
    keep?: boolean
    /** The windows that caused the wait; without them it never ends before `atMs`. */
    windows?: UsageWaitWindow[]
  }
  /** Backups standing in for this stage's presets; the next stage uses the run's own again. */
  backup?: {
    agents: Record<string, Takeover & { device: string }>
    /** Presets that ran out in this stage, never tried twice in it. */
    tried: string[]
  }
  /** Providers whose agents stopped at a limit mid-turn, known even without a reset time. */
  limitedProviders?: UsageProvider[]
  /** `lead`: the Chat lead paused it, like `user` a deliberate pause nothing resumes by itself. */
  pauseKind?:
    'user' | 'lead' | 'restored' | 'inactive' | 'interrupted' | 'needsUser' | 'usage' | 'scheduled'
  pausedMs?: number
  stage: AutoStage
  goal: string
  /** The extension that imported the story this goal came from: its text is the tracker's. */
  importedFrom?: string
  /** Extension review checks active when the run started; they make validation run. */
  reviewChecks?: string[]
  /** A finished fix owes the project's failed validation another run. */
  revalidate?: boolean
  effort: 'light' | 'standard' | 'thorough'
  overrides?: Partial<EffortSettings>
  /** Override keys copied from app-wide defaults rather than chosen for this run. */
  defaultOverrides?: (keyof EffortSettings)[]
  merge: {
    mode: 'ask' | 'auto'
    destinationBranch: string
    cleanup?: MergeCleanup
    /** `cleanup: keep` was picked while Auto decided cleanup, not saved as the old default. */
    keepChosen?: boolean
  }
  /** The preset for any stage `agents` leaves unset (and every stage of older runs). */
  device: string
  /** The preset each agent stage launches. */
  agents?: Partial<Record<AgentRole, string>>
  /** Presets that review together when there are several; `agents.review` reviews alone. */
  scanners?: string[]
  workers?: string[]
  scanRound?: string
  implementationRun?: string
  /** Provider run identity reserved before accepting and launching a coordinated plan. */
  implementationLaunch?: string
  reviewers?: string[]
  /** Reviewers launched beside the tracked session (see `AutoLaunch`). */
  laneSessions?: AutoLaunch[]
  /** The branch the run works on; Auto never judges another branch checked out in its worktree. */
  branch?: string
  /**
   * The HEAD at Start of a run working in place, on a worktree with no branch to review against
   * (the project folder on its default or only branch): every review compares against it, and the
   * run ends after a clean review instead of merging.
   */
  baseCommit?: string
  /** When a run in place finished, until its lead has been told the task is complete. */
  taskDoneAtMs?: number
  round: number
  sessionId?: string
  /** Auto may stop only a session it launched, in the recorded process generation. */
  sessionOwned?: boolean
  /** The tracked session's launch request and review lane, as in `AutoLaunch`. */
  sessionRequestId?: string
  sessionLane?: string | null
  /** The review round Auto launched; a later round in the findings was started by someone else. */
  reviewRound?: string
  /** The reviewer whose prompt the current input wait opens. */
  inputSessionId?: string
  turnSince?: number
  launchAtMs?: number
  observedWorking?: boolean
  sessionStartedMs?: number
  /**
   * What Auto launched its tracked session with, sent again on every later start of that session
   * so its briefing, and with it Restart's fingerprint, stays the same.
   */
  sessionBrief?: { sessionId: string; auto: AutoBrief; kickoff?: Kickoff }
  /** Fingerprint of this worktree's plan and proposal when the planner launched. */
  planMark?: string
  /** Acquired for this worktree’s planner; kept until implementation starts. */
  plannerTurn?: boolean
  log: { atMs: number; text: string }[]
  reason?: string
  /** Why the approval wait couldn't check the merge status; it keeps retrying meanwhile. */
  gateError?: string
  waitingFor?: 'agentInput' | 'fixBudget'
  validation?: ActionReport[]
  validationChecks?: ReviewCheckResult[]
  /** Accepted missing checks for validationHead and validationMark only. */
  validationOverridden?: boolean
  reviewedHead?: string
  validationFindings?: string
  validationMark?: string
  validationHead?: string
}

export type DiffSide = 'old' | 'new'

export interface FindingItem {
  index: number
  reviewer: string | null
  severity: Severity
  title: string
  body: string
}

export interface FindingChoice {
  index: number
  skip: boolean
  note: string
}

export interface DiffComment {
  id: string
  path: string
  side: DiffSide
  line: number
  text: string
  code?: string
}

export interface FixSelection {
  commit: string
  round: string
  findings: FindingChoice[]
  comments: DiffComment[]
}

export interface ReviewFindings {
  verdict: Verdict | null
  text: string
  modifiedMs: number
  reviewedHead: string | null
  /** The base branch of the findings `text` shows. */
  base: string
  /**
   * The latest round: `reviewers`, `verdict` and `reviewedHead` describe it, while `text` may show
   * an earlier round's findings until one of its reviewers writes. Empty before rounds.
   */
  round: string
  /** When the review attempt started; later changes weren't reviewed. */
  startedMs: number
  /** Files in the branch's worktree changed after the attempt started, or couldn't be checked. */
  editedSinceStart: boolean
  /**
   * A native Codex reviewer left out untracked files present at launch or now. The findings stay
   * current, but Auto won't merge them without asking.
   */
  uncovered: boolean
  truncated: boolean
  /** Each reviewer of the round; one entry for a single reviewer. */
  reviewers: ReviewerStatus[]
  /** Numbered findings extracted from `text`, shared across Review and Chat lead. */
  items?: FindingItem[]
  /** Reports in `text` that aren't clean but tag no findings; Fix always covers them. */
  untagged?: number
}
export interface ReviewerStatus {
  lane: string | null
  /** It wrote findings since its attempt started. */
  finished: boolean
  verdict: Verdict | null
  /** Launch could not be confirmed; cleared by fresh findings. */
  error?: string | null
  /** A lane the round expects that no reviewer has started yet, such as a council's queued member. */
  pending?: boolean
}

/** Reserved id for changed files under the project root that no component contains. */
export const PROJECT_SCOPE = '@project'
export type View = 'navigation' | 'plan' | 'implementation' | 'review'

export type ComponentKind =
  'frontend' | 'backend' | 'service' | 'library' | 'database' | 'app' | 'other'

export const COMPONENT_KINDS: ComponentKind[] = [
  'frontend',
  'backend',
  'service',
  'library',
  'database',
  'app',
  'other',
]

export type TerminalKind = 'shell' | 'task' | 'agent'
export type TerminalAction = 'development' | 'validation'

/** `model::Continuation`: an agent that stopped at its usage limit, whose work another continues. */
export interface Continuation {
  agent: string
  stage: string
  sinceMs?: number
}
/** What a backup's launch carries besides its preset. */
export type Takeover = Pick<TerminalSpec, 'backupModel' | 'continuation'>
export interface TerminalSpec {
  id: string
  name: string
  /** Empty for an interactive shell. */
  command: string
  kind: TerminalKind
  /** Output text that means a service is ready (`model::TerminalSpec::ready_when`). */
  adapter?: AgentProvider
  readyWhen?: string
  /**
   * Runs in the terminal's folder before it stops, for work that outlives its process such as
   * detached containers (`model::TerminalSpec::stop_command`).
   */
  stopCommand?: string
  action?: TerminalAction
  /**
   * The preset this terminal was made from (`model::TerminalSpec::device`). A preset in
   * config.json (local model, custom preset, agent profile) supplies the command at launch.
   */
  device?: string
  /** The model chosen for its role (`model::TerminalSpec::model`); absent keeps the command's. */
  model?: string
  /** True when `model` is a one-off lead override that restarts must preserve. Frontend only. */
  modelOverride?: boolean
  /**
   * The model matched to a backup agent (`model::TerminalSpec::backup_model`), used while its role
   * has no chosen one.
   */
  backupModel?: string
  /** The stopped agent this launch takes over from; launch payloads only. */
  continuation?: Continuation
  /** The role a root agent was added for; frontend only. Each launch takes that role's model. */
  role?: AgentRole
}

export interface DetectionProvenance {
  detector: string
  packageIdentity?: string
}
export type MapIssueKind = 'missing' | 'locked' | 'unreadable'
export interface MapIssue {
  componentId: string
  kind: MapIssueKind
  message: string
}
export type ReconciliationChange =
  | { kind: 'addComponent'; component: Component }
  | { kind: 'addLink'; link: Link }
  | { kind: 'removeLink'; linkId: string }
  | { kind: 'removeComponent'; componentId: string }
  | { kind: 'moveComponent'; componentId: string; path: string }
export interface ReconciliationProposal {
  id: string
  selected: boolean
  description: string
  change: ReconciliationChange
}
export interface ReconciliationPreview {
  id: string
  accessRevision: number
  issues: MapIssue[]
  proposals: ReconciliationProposal[]
}
export interface MapEdit {
  project: Project
  lease: string | null
}

export interface Component {
  detection?: DetectionProvenance
  id: string
  name: string
  kind: ComponentKind
  /** Folder relative to the project root; "." is the root. */
  path: string
  notes: string
  terminals: TerminalSpec[]
  position: { x: number; y: number }
}

/** `source` depends on `target`. */
export interface Link {
  detection?: DetectionProvenance
  id: string
  source: string
  target: string
  label?: string | null
}

/** Mirrors `link_proposals::ProposedLink`: a dependency a detection agent proposes. */
export interface ProposedLink {
  source: string
  target: string
  label?: string | null
  reason: string
}

/**
 * Mirrors `link_proposals::Pending`; `skipped` were already on the map when submitted. `id` is
 * unique per submission.
 */
export interface PendingLinks {
  id: string
  sessionId: string
  submittedMs: number
  links: ProposedLink[]
  skipped: ProposedLink[]
}

/**
 * Mirrors `stack_proposals::ProposedTerminal`: an existing terminal by `terminal` with an
 * optional replacement `command`, or a new one with `name` and `command`.
 */
export interface ProposedStackTerminal {
  component: string
  terminal?: string | null
  name?: string | null
  command?: string | null
  readyWhen: string
  /** Absent when the agent left it out, which keeps the terminal's; empty clears it. */
  stopCommand?: string
  reason: string
}

/** Mirrors `stack_proposals::IsolatedResource`: something parallel instances keep apart. */
export interface IsolatedResource {
  name: string
  kind: string
  approach: string
  evidence: string
}

/** Mirrors `stack_proposals::Isolation`. */
export interface Isolation {
  parallelSafe: boolean
  resources: IsolatedResource[]
  blockers: { name: string; reason: string }[]
}

/**
 * Mirrors `stack_proposals::Pending`: how to run and test the project, as run & test detection
 * proposed it. `id` is unique per submission. Version 1 submissions have no checks or isolation.
 * `componentIds` narrowed the checks (empty: the whole map); `auto` ones are applied without
 * review because an agent triggered the detection.
 */
export interface PendingStack {
  id: string
  sessionId: string
  submittedMs: number
  version?: number
  stackId?: string | null
  name: string
  orderedStartup: boolean
  terminals: ProposedStackTerminal[]
  checks?: ProposedCheck[]
  missingChecks?: MissingCheck[]
  worktreeSetup?: { command: string; reason: string } | null
  isolation?: Isolation | null
  componentIds?: string[]
  auto?: boolean
}

/** What a rescan or Add repo… put on the map: new components and their links, with final ids. */
export interface Added {
  components: Component[]
  links: Link[]
}

/** Mirrors `model::Instances`: run & test detection's verdict on parallel instances. */
export interface Instances {
  parallelSafe: boolean
  notes?: string
  /** Detection was applied or declined, so agents don't trigger it again. */
  detected?: boolean
}

export interface Project {
  worktreeSetup?: { command: string }
  instances?: Instances
  projectId?: string
  schemaVersion: number
  name: string
  root: string
  components: Component[]
  links: Link[]
  groups?: ComponentGroup[]
}

export interface ComponentGroup {
  id: string
  name: string
  componentIds: string[]
  orderedStartup: boolean
  readinessTimeoutSeconds: number
}

/** Mirrors `validation_proposals::ProposedCheck`: a one-shot check for a component. */
export interface ProposedCheck {
  component: string
  path: string
  terminal?: string | null
  name?: string | null
  command: string
  reason: string
}
/** Mirrors `validation_proposals::MissingCheck`. */
export interface MissingCheck {
  component: string
  reason: string
}
/** Mirrors `validation_proposals::Pending`, left by the retired validation discovery agent. */
export interface PendingValidation {
  id: string
  sessionId: string
  submittedMs: number
  componentIds: string[]
  terminals: ProposedCheck[]
  missing: MissingCheck[]
}
export type ActionRequest =
  | { kind: 'validateSelected'; componentIds: string[] }
  | { kind: 'startGroup'; groupId: string }
  | { kind: 'validateAffected'; componentId: string }
  | { kind: 'validateChanged'; componentIds: string[] }

export interface ActionPlan {
  request: ActionRequest
  stages: string[][]
  skipped: string[]
  sessions: string[]
  /** The task whose worktree the terminals run in (`ActionPlan::task`). */
  task: string | null
}

export interface ReviewCheckResult {
  id: string
  status: 'passed' | 'failed' | 'notRun'
  title?: string
  detail?: string
}

export interface ActionReport {
  plan: ActionPlan
  results: {
    sessionId: string
    outcome: 'started' | 'reused' | 'passed' | 'failed' | 'stopped' | 'cancelled'
    exitCode: number | null
    /** Why it failed without an exit code (a validator that timed out). */
    message?: string
  }[]
  /** What a start stopped in other checkouts to run here, in words (`ActionReport::moved`). */
  moved?: string
  /** The container runtime started first, in words (`ActionReport::runtime`). */
  runtime?: string
}

/** What a stack Stop did in the checkout it was asked for (`actions::GroupStop`). */
export interface GroupStop {
  /** Whether any of the stack's terminals were running there. */
  stopped: boolean
  /** The other checkouts the stack still runs in, by name ("main", a task's title). */
  runningIn: string[]
}

/** Uncommitted changes per component, and the repo of components not in the project root's repo. */
export interface GitStatus {
  changes: Record<string, number>
  repos: Record<string, string>
}

/** How the current branch compares with its upstream (`remote::SyncStatus`). */
export interface SyncStatus {
  /** `null` when HEAD is detached. */
  branch: string | null
  /** The remote-tracking branch, such as `origin/main`. */
  upstream: string | null
  /** The configured upstream when its remote-tracking branch is gone (pruned or never fetched). */
  missingUpstream: string | null
  /** The remote fetch uses. */
  remote: string | null
  ahead: number
  behind: number
  /** Unix milliseconds of this checkout's last fetch. */
  lastFetchMs: number | null
  /** Where Push sends the branch, such as `fork/feature`; `null` when it can't. */
  pushTo: string | null
  /** Why Push would be refused. */
  pushRefused: string | null
  /** Commits the push target lacks; `null` when it doesn't exist yet, so Push publishes. */
  unpushed: number | null
  /** Commits on the push target the branch lacks, so a push would be rejected. */
  pushBehind: number
}

/** `remote::SyncAction`. */
export type SyncAction = 'fetch' | 'pull' | 'push'

/** How a file differs from `HEAD` (`git::ChangeKind`). */
export type ChangeKind =
  'modified' | 'added' | 'deleted' | 'renamed' | 'typeChanged' | 'conflicted' | 'untracked'

/** One uncommitted change (`git::ChangedFile`). Paths are relative to the project root. */
export interface ChangedFile {
  path: string
  kind: ChangeKind
  oldPath?: string
  /** Unix milliseconds; absent for deleted files. */
  modifiedMs?: number
  /** Lines added and removed; absent for binary files. */
  added?: number
  removed?: number
}

/** A worktree of the project root's repo (`git::Worktree`). */
export interface Worktree {
  /** Absolute; passed back to select it. */
  path: string
  /** Absent for a detached `HEAD`. */
  branch?: string
  head: string
  main: boolean
  current: boolean
}

/** A file's diff against `HEAD` (`git::FileDiff`). */
export interface FileDiff {
  patch: string
  binary: boolean
  truncated: boolean
}

/** A component that depends on changed components (`git::Affected`). */
export interface Affected {
  id: string
  via: string[]
}

/** Changes per component plus their dependents (`git::Review`). */
export interface Review {
  uncommitted?: Record<string, ChangedFile[]>
  ahead?: boolean
  changes: Record<string, ChangedFile[]>
  affected: Affected[]
}

export interface DeviceManifest {
  modelOverride?: boolean
  id: string
  name: string
  category: string
  description?: string | null
  command: string
  kind: TerminalKind
  adapter?: AgentProvider
  readyWhen?: string
  source: string
  /** The model its role launches it with; frontend only, set by `withModel` before a launch. */
  model?: string
  /** Set on a preset chosen as a backup (`TerminalSpec.backupModel`, `continuation`). */
  backupModel?: string
  continuation?: Continuation
}
/** `agent_models::AgentModel`: a model a provider offers. */
export interface AgentModel {
  description?: string
  contextWindow?: number
  reasoningLevels?: string[]
  builtIn?: boolean
  id: string
  name: string
}

/** `status::ActivityKind`: what a tool does, for grouping a turn's steps. */
export type ActivityKind = 'explore' | 'edit' | 'command' | 'task' | 'other'
/** `status::Activity`; journal sequence is stable across live delivery and hydration. */
export interface Activity {
  sequence: number
  atMs: number
  tool: string
  /** Absent from services before protocol 34; `activityKind` classifies the tool then. */
  kind?: ActivityKind
  fileTarget?: boolean
  target: string | null
  turn: string | null
}
/** `status::PlanStep`: one step of the agent's own plan (`TodoWrite`, `update_plan`). */
export interface PlanStep {
  text: string
  /** What the step reads as while in progress (Claude's `activeForm`). */
  active?: string | null
  status: 'pending' | 'inProgress' | 'completed'
}
/** `status::TurnProgress`: a turn's tool counts by kind (never capped), failures and plan. */
export interface TurnProgress {
  turn: string | null
  counts: Record<ActivityKind, number>
  failed: number
  plan: PlanStep[] | null
}
/** `status::Reply`; scoped to a session process generation. */
export interface Reply {
  sequence: number
  atMs: number
  turn: string | null
  text: string
  failed?: boolean
}
export type TerminalEvent = (
  | {
      type: 'reply'
      sessionId: string
      generation: number
      /** The sequence of the reply this run accepted before this one, null for its first. */
      previous: number | null
      reply: Reply
    }
  | { type: 'activity'; sessionId: string; generation: number; activity: Activity }
  | { type: 'progress'; sessionId: string; generation: number; progress: TurnProgress }
  | {
      type: 'started'
      chatStartup?: 'pending' | 'ready' | null
      sessionId: string
      generation: number
      startedMs: number
      notice: string | null
    }
  | { type: 'output'; sessionId: string; generation: number; seq: number; data: number[] }
  | { type: 'exited'; sessionId: string; generation: number; exitCode: number; exitedMs: number }
  | {
      type: 'status'
      sessionId: string
      generation: number
      status: SessionStatus
      chatStartup?: 'pending' | 'ready' | null
    }
) & { instanceId?: string }

/** `status::AgentState`. */
export type AgentState = 'working' | 'needsInput' | 'review' | 'idle' | 'ended'

/** `status::AgentReport`: what an agent last reported through `PATCHBAY_STATUS_FILE`. */
export interface AgentReport {
  state: AgentState
  /** Unix milliseconds. */
  sinceMs: number
  message: string | null
  prompt: string | null
  provider?: AgentProvider | null
  conversationId?: string | null
  turnId?: string | null
  authoritative?: boolean
  /** A Codex permission request in its automatic-review grace: `working`, but maybe asking. */
  approvalPending?: boolean
  /** Every question of the provider's question tool while it waits (`agent_hooks::UserQuestion`). */
  questions?: UserQuestion[] | null
  /** When a usage or rate limit ended the current turn; cleared by the next turn. */
  limitStoppedMs?: number | null
  /** The turn ended with background work still running, which wakes the agent when it finishes. */
  backgroundWork?: boolean
}

/** Mirrors `agent_hooks::UserQuestion`. */
export interface UserQuestion {
  question: string
  header?: string
  multiSelect: boolean
  options: { label: string; description?: string }[]
}

/** A question offered to Chat while its hook waits (`agent_questions::Pending`). */
export interface AgentQuestion {
  id: string
  projectId: string
  task: string | null
  sessionId: string
  generation: number | null
  questions: UserQuestion[]
  /** A tool approval: its one question (tool as header, subject as text) takes Allow or Deny. */
  permission?: boolean
  /** When the agent's own menu takes over, in Unix milliseconds. */
  deadlineMs: number
}

export interface AgentContext {
  usedTokens: number | null
  windowTokens: number | null
  usedPercent: number | null
  observedMs: number | null
  compaction: 'unknown' | 'idle' | 'compacting'
  lastCompactionMs: number | null
}

/** `status::SessionStatus`: what a running session is doing. */
export interface SessionStatus {
  context?: AgentContext
  lastOutputMs: number | null
  active: boolean
  agent: AgentReport | null
  url: string | null
  ready: boolean
  healthy: boolean | null
  /** The user asked it to stop, so a non-zero exit isn't a failure. */
  stopped: boolean
  /** When a window last showed it to the user (`terminal_seen`), in Unix ms. */
  seenMs: number | null
  /** The provider refused the launched model, in its words; the next turn clears it. */
  modelRejected?: string
}

/** `plans::Plan`: a saved plan for the editor, `cut` when the file is longer than it holds. */
export interface PlanText {
  savedMs?: number | null
  text: string
  cut: boolean
}

export interface Damage {
  file: string
  reason: string
  previousMs: number | null
}
export type Choice = 'restore' | 'setAside'
export interface StartupFailure {
  message: string
  damage: Damage | null
}

/** Mirrors `session::ServiceIssue`: a connection failure the user has to resolve. */
export type ServiceIssue = 'olderServiceBusy' | 'newerService' | 'startupFailed'

export interface TerminalSnapshot {
  chatStartup?: 'pending' | 'ready' | null
  /** Session lists leave `replies` out and name only the latest one's sequence. */
  replies?: Reply[]
  lastReply?: number | null
  activity?: Activity[]
  progress?: TurnProgress[]
  /** Original launch folder for this incarnation; absent in legacy history. */
  launchDirectory?: string | null
  truncated: boolean
  /** Base64. */
  data: string
  end: number
  generation: number
  running: boolean
  exitCode: number | null
  /** Unix milliseconds. */
  startedMs: number
  exitedMs: number | null
  status: SessionStatus
  /** Why an agent's briefing wasn't injected normally, if it wasn't. */
  notice: string | null
}

export interface DirEntry {
  name: string
  path: string
  isDir: boolean
}

export interface SessionState {
  chatStartup?: 'pending' | 'ready' | null
  replies?: Reply[]
  activity?: Activity[]
  /** Per-turn progress of this run, newest 20 turns. */
  progress?: TurnProgress[]
  /** Process incarnation, available even before the start timestamp is hydrated. */
  generation?: number
  disconnected?: boolean
  interrupted?: boolean
  running: boolean
  exitCode?: number
  /** When the current or last run started and ended, in Unix milliseconds. */
  startedMs?: number
  exitedMs?: number
  status?: SessionStatus
  /** Shown above the terminal, since full-screen agents hide the dim output line. */
  notice?: string
}

/** Data carried on each React Flow node. */
export type ComponentData = Omit<Component, 'id' | 'position'> & Record<string, unknown>

let activeProjectId = ''
export const setProjectIdentity = (id: string) => {
  activeProjectId = id
}
/** `model::TASK_SEPARATOR`; task ids are ASCII letters and digits. */
const TASK_SEPARATOR = '@task-'

export interface SessionIdentity {
  projectId: string
  componentId: string
  terminalId: string
  /** The task whose worktree the terminal runs in; `null` for the project's own. */
  task: string | null
}
/** A map whose `version` changes whenever an entry is added, changed or removed. */
class VersionedMap<K, V extends object> extends Map<K, V> {
  version = 0
  override set(key: K, value: V) {
    const current = this.get(key)
    const same =
      current !== undefined &&
      Object.keys(current).length === Object.keys(value).length &&
      Object.entries(value).every(([k, v]) => (current as Record<string, unknown>)[k] === v)
    if (!same) this.version += 1
    return super.set(key, value)
  }
  override delete(key: K) {
    const removed = super.delete(key)
    if (removed) this.version += 1
    return removed
  }
  override clear() {
    if (this.size) this.version += 1
    super.clear()
  }
}

/**
 * What each opaque session id stands for; ids are never parsed. Its `version` tells followers
 * when an identity appeared or changed.
 */
export const sessionMetadata = new VersionedMap<string, SessionIdentity>()

/**
 * Mirrors `model::task_session_id`: the opaque id of a terminal of a project's component, run
 * for `task` when given, so the same terminal can run in several worktrees and projects at once.
 */
export function sessionId(
  componentId: string,
  terminalId: string,
  task?: string | null,
  projectId = activeProjectId,
) {
  if (componentId === PLAN_SCOPE) task = planningTask(task)
  const terminal = task ? `${terminalId}${TASK_SEPARATOR}${task}` : terminalId
  const key = JSON.stringify([projectId, componentId, terminal])
  const known = hashed.get(key)
  if (known) return known
  let a = 0xcbf29ce484222325n
  let b = 0x84222325cbf29ce4n
  for (const value of [projectId, componentId, terminal]) {
    const bytes = new TextEncoder().encode(value)
    const length = new Uint8Array(8)
    new DataView(length.buffer).setBigUint64(0, BigInt(bytes.length), true)
    for (const byte of [...length, ...bytes]) {
      a = BigInt.asUintN(64, (a ^ BigInt(byte)) * 0x100000001b3n)
      b = BigInt.asUintN(64, (b ^ BigInt(byte)) * 0x100000001b3n)
    }
  }
  const id = `s-${a.toString(16).padStart(16, '0')}${b.toString(16).padStart(16, '0')}`
  sessionMetadata.set(id, { projectId, componentId, terminalId, task: task ?? null })
  hashed.set(key, id)
  return id
}

/** Planner sessions carry a worktree or project-draft identity, distinct from legacy sessions. */
export const plannerSessionId = (
  terminalId: string,
  projectId?: string,
  task: string | null = null,
) => sessionId(PLAN_SCOPE, terminalId, planningTask(task), projectId)
/** Ids already hashed: selectors compute them for every terminal on every store change. */
const hashed = new Map<string, string>()

/** A session's project, component, terminal and task, from its recorded metadata. */
export function parseSessionId(sid: string): SessionIdentity {
  return (
    sessionMetadata.get(sid) ?? {
      projectId: activeProjectId,
      componentId: '',
      terminalId: '',
      task: null,
    }
  )
}

/** The task a session belongs to (`null` for the project's own worktree). */
export const sessionTask = (sid: string) => plannerChatTask(parseSessionId(sid).task)

/** `sid` moved to `task`'s scope (or the project's own worktree). */
export function retask(sid: string, task: string | null): string {
  const { projectId, componentId, terminalId } = parseSessionId(sid)
  return sessionId(componentId, terminalId, task, projectId)
}

export interface SessionRecord {
  id: string
  /** Launch request identities retained by the session service. */
  requestIds?: string[]
  /** Whether the session's standing instructions held the current Chat lead role when listed. */
  leadRoleBriefed?: boolean
  /** The fix session that continued this reviewer's conversation, which it can't resume. */
  handedTo?: string | null
  /** Set on a resumed planner; `outdated` when it doesn't follow its latest launch's briefing. */
  conversationBriefing?: {
    original: string
    conversation?: string | null
    outdated: boolean
  } | null
  metadata: {
    projectId: string
    projectRoot: string
    projectName: string
    componentId: string
    terminalId: string
    task?: string | null
    /** Display name captured at launch; absent in older retained records. */
    taskTitle?: string | null
    name: string
    kind: TerminalKind
    adapter: AgentProvider | null
    command?: string
    commandId?: string | null
    extensionId?: string | null
    key?: string | null
    /** The declared `terminalCommands` entry a `terminals.run` launched (`session::DeclaredRun`). */
    declared?: { commandId: string; args: Record<string, string> } | null
    /** The branch a review job covers, or a fix agent's reviewed branch; absent otherwise. */
    branch?: string | null
    fixSelection?: FixSelection
    /** A review job's reviewer lane when several reviewed at once. */
    lane?: string | null
    /** The preset the terminal was linked to at launch (`TerminalSpec::device`). */
    device?: string | null
    /** The model it was launched with; absent is the provider's default (`Metadata::model`). */
    model?: string | null
    conversationId: string | null
    /** Set by the user, so captured resume hints don't replace it. */
    conversationPinned?: boolean
  }
  snapshot: TerminalSnapshot | null
  history: TerminalSnapshot[]
  interrupted: boolean
  /** `dirs`: folders the agent was given besides `cwd`, checked again before resuming. */
  spec: {
    purpose?: 'ordinary' | 'chat'
    cwd: string
    command: string
    resume_command?: string | null
    dirs?: string[]
    merge_source?: string | null
    /** A merge agent's reservation of its worktree against automated launches. */
    exclusive_cwd?: boolean
    /** Launched by the person, so never refused for another session's reservation. */
    manual?: boolean
  }
}
export interface WorkspaceProject {
  id: string
  root: string
  name: string
  savedFingerprint: string
  draft: Project | null
  layout: Record<string, unknown>
}
/**
 * Unread session links survive later batches until viewed or explicitly dismissed. A link that
 * carries its event (`kind`/`atMs`, or an Auto pause's `auto`) also drops out once that event is
 * no longer current (seen, resolved, stopped, resumed) or its project closed.
 */
export interface NotificationToast {
  kind?: import('./lib/notificationHistory').NoticeKind
  heading?: string
  /** A standalone hint shown above any unread session links. */
  notice?: string
  /** History entry for the standalone hint, preserved as session links change. */
  noticeId?: string
  message: string
  sessions: NotificationLink[]
}
export interface NotificationLink {
  sid: string
  /** Owner plus terminal or lane and worktree, so links in one batch stay distinguishable. */
  label: string
  /** The card's heading, such as "Builder finished"; older links fall back to their kind's. */
  heading?: string
  message?: string
  kind?: 'finished' | 'needsInput' | 'failed'
  atMs?: number
  /** Named in the toast only while another project is active. */
  project?: { id: string; name: string }
  /** A usage wake offer, current only while this stop awaits an answer. */
  limit?: string
  /** An Auto run's pause: the link opens its worktree's Auto panel while the pause lasts. */
  auto?: AutoPauseTarget
}
export interface AutoPauseTarget {
  projectId: string
  task: string | null
  /** The run, status, stage and wait the alert was for; a later pause gets a new one. */
  signature: string
}
/** Where toast cards appear; `auto` keeps them clear of the Chat composer. */
export const TOAST_POSITIONS = [
  'auto',
  'top-right',
  'top-left',
  'bottom-right',
  'bottom-left',
] as const
export type ToastPosition = (typeof TOAST_POSITIONS)[number]
export type NotificationType = Exclude<keyof NotificationSettings, 'enabled' | 'toastPosition'>
export interface NotificationSettings {
  autoRuns: boolean
  merged: boolean
  actionProblems: boolean
  teamUpdates: boolean
  confirmations: boolean

  enabled: boolean
  finished: boolean
  needsInput: boolean
  failed: boolean
  usageLimits: boolean
  toastPosition: ToastPosition
}
export const DEFAULT_NOTIFICATIONS: NotificationSettings = {
  enabled: true,
  autoRuns: true,
  merged: true,
  actionProblems: true,
  teamUpdates: false,
  confirmations: false,
  finished: false,
  needsInput: true,
  failed: false,
  usageLimits: false,
  toastPosition: 'auto',
}
export interface WorkspaceDocument {
  settings?: Record<string, unknown> & {
    notifications?: NotificationSettings
    usage?: UsageSettings
  }
  version: number
  projects: WorkspaceProject[]
  activeProject: string | null
  windows: Record<
    string,
    {
      projectId?: string
      componentId?: string
      x?: number
      y?: number
      width?: number
      height?: number
      maximized?: boolean
    }
  >
}
export interface OpenedProject {
  id: string
  fingerprint: string
  project: Project
  detected: boolean
  locked: string[]
}

/** A named piece of work on its own branch and worktree (`tasks::Task`). */
export interface WorktreeSetup {
  command: string
  status: 'preparing' | 'ready' | 'failed' | 'stopped' | 'skipped'
  session?: string | null
  attempt: number
  /** How the last run exited, once it ended. */
  exitCode?: number | null
  /** The last non-empty line a failed run printed. */
  reason?: string | null
  /** The command came in through git and waits for approval (`worktree_setup::needs_approval`). */
  needsApproval?: boolean
}

export interface Task {
  setup?: WorktreeSetup
  id: string
  title: string
  /** Absolute, canonical worktree folder. */
  worktree: string
  /** Absent for a detached `HEAD`. */
  branch?: string
  base?: string
  /** Components the task is about, as the user picked them. */
  components: string[]
  notes: string
  createdMs: number
  /** The worktree no longer exists. */
  missing: boolean
  /** The project is open in this worktree. */
  current: boolean
  /** Mirrors `tasks::Task::instance`: this worktree's `PATCHBAY_INSTANCE` (main is 0). */
  instance?: number
}

/** `tasks::TaskDraft` */
export interface TaskDraft {
  title: string
  branch: string
  base?: string
  components: string[]
}

/** `tasks::TaskPatch` */
export interface TaskPatch {
  title?: string
  notes?: string
  components?: string[]
}

export interface ContextSection {
  /** Who wrote the body when Patchbay didn't: an extension id on the way in. The backend
   * builds the title and writes the body as untrusted data (`context::ContextSection`). */
  source?: string | null
  title: string
  body: string
}
export interface DetectorContribution {
  id: string
  files: string[]
  kind: ComponentKind
  terminals: TerminalSpec[]
}
export interface CommandContribution {
  id: string
  title: string
  run: { command: string; kind: TerminalKind } | null
  when?: string | null
}
export interface MenuContribution {
  command: string
  when?: string | null
}
export const STORY_ITEM_MENU = 'stories/item'
export const STORIES_READ_PERMISSION = 'stories:read'

export type ViewLocation = 'inspector' | 'dock' | 'rail'
export interface ViewContribution {
  id: string
  title: string
  location: ViewLocation
  /** A built-in rail icon for `rail` views, from `extensions::RAIL_ICONS`. */
  icon?: string | null
}
export interface ExtensionManifest {
  name: string
  publisher: string
  version: string
  displayName?: string | null
  engines: { patchbay: string }
  main?: string | null
  activationEvents: string[]
  permissions: string[]
  /** Origins the `network` permission reaches. */
  network: string[]
  /** Project-relative globs `files:write` may write. */
  fileWrites?: string[]
  contributes: {
    devices: DeviceManifest[]
    detectors: DetectorContribution[]
    commands: CommandContribution[]
    menus: Record<string, MenuContribution[]>
    context: { title: string; file: string }[]
    views: ViewContribution[]
    /** Command templates `terminals.run` may launch by id (`extensions::TerminalCommandContribution`). */
    terminalCommands: TerminalCommandContribution[]
    /** Checks Auto runs before review (`extensions::ReviewCheckContribution`). */
    reviewChecks?: { id: string; title: string }[]
    /** Color themes for the theme picker (`extensions::ThemeContribution`). */
    themes?: ThemeContribution[]
  }
}
/** The built-in palette a theme builds on (`extensions::ThemeKind`). */
export type ThemeKind = 'dark' | 'light'
export interface ThemeContribution {
  id: string
  label: string
  kind: ThemeKind
  /** Palette variable names without `--` (`extensions::THEME_COLORS`) to hex colors. */
  colors: Record<string, string>
}
export interface TerminalCommandContribution {
  id: string
  command: string
  args: { name: string; pattern: string }[]
}
export interface Extension {
  id: string
  dir: string
  manifest: ExtensionManifest
  enabled: boolean
  errors: string[]
  /** Extra origins the user approved for `network`, such as an on-premises server. */
  approvedHosts: string[]
  /** Why the person must approve it before it runs; null once approved. */
  approval?: string | null
  /** Digest of the manifest and files checked at load time; verified on approve. */
  approvalDigest?: string | null
}
export interface ExtensionRegistry {
  extensions: Extension[]
  errors: string[]
}
export interface ExtensionBadge {
  text: string
  tone?: 'info' | 'success' | 'warning' | 'error'
  tooltip?: string
}
export interface RuntimeTerminal {
  taskId?: string | null
  projectId?: string
  componentId: string
  terminal: TerminalSpec
  commandId?: string
  extensionId?: string
  /** Names a `terminals.run` session, so repeating the command reuses it. */
  key?: string
  /** What `terminals.run` asked for, so starting the session again asks the same. */
  run?: ExtensionRunCommand
}
/** A declared `terminalCommands` entry (needs `terminals`) or a free-form command (needs
 * `terminals:any`). The backend checks the permission and fills the template. */
export type ExtensionRunCommand =
  { command: string } | { commandId: string; args: Record<string, string> }

/** Subscription snapshots, mirrored from core usage.rs. */
export interface UsageWindow {
  usedPercent: number
  resetsAtMs: number
  windowMinutes: number
}
/** An agent CLI Patchbay integrates with. Mirrors core `adapters::Adapter`'s wire names. */
export type AgentProvider = 'claude' | 'codex' | 'antigravity' | 'muse' | 'opencode'
/** The providers whose usage windows Patchbay reads. */
/** Every provider has a usage slot; one Patchbay can't read yet stays empty. */
export type UsageProvider = AgentProvider

export interface UsageGroup {
  name: string
  fiveHour: UsageWindow | null
  weekly: UsageWindow | null
}

export interface ProviderUsage {
  provider: UsageProvider
  /** With several quota groups, the most used group's window. */
  fiveHour: UsageWindow | null
  weekly: UsageWindow | null
  observedMs: number
  /** Separate quotas within one provider (Antigravity's model groups). */
  groups?: UsageGroup[]
}
export interface StatusLineCapture {
  installed: boolean
  chained: string | null
  source: string
}
export type UsageWaitWindow = { provider: UsageProvider; key: 'fiveHour' | 'weekly' }

/** Mirrors core `usage::Usage`: a key for every provider, so a new one must be decided. */
export type Usage = { [P in AgentProvider]: ProviderUsage | null } & {
  /** Null when Claude's settings can't be read; Claude's error says why. */
  claudeCapture: StatusLineCapture | null
  /** Each provider fails on its own, so one bad configuration never hides another. */
  errors: Partial<Record<AgentProvider, string>>
}
export interface UsageSettings {
  warnPercent: number
  pausePercent: number
  gateAuto: boolean
}
export const DEFAULT_USAGE: UsageSettings = {
  warnPercent: 80,
  pausePercent: 95,
  gateAuto: true,
}

/** Machine-local status-hook setup; installed does not mean provider trust or live reporting. */
export interface AgentIntegration {
  defaultSource: string | null
  provider: AgentProvider
  source: string
  reporter: string
  installed: boolean
  disabled: boolean
  reporterAvailable: boolean
  reportingSessions: number
  guidance: string[]
}

/** Machine-local editor preference; never serialized into patchbay.json. */
export type EditorKind = 'vsCode' | 'cursor' | 'zed' | 'custom'
export interface EditorPreferences {
  fileOpenMode?: 'patchbay' | 'external'
  editor: EditorKind
  executable: string
  arguments: string[]
}
export interface EditorTarget {
  path: string
  line?: number
  column?: number
}
export interface EditorLauncher {
  editor: EditorKind
  executable: string | null
}
export interface FileSearchResult {
  path: string
  name: string
}

export interface ComponentSessionSummary {
  sessionId: string
  terminalId: string
  name: string
  running: boolean
  generation: number
  urls: string[]
}

export interface PlannerProposal {
  savedMs?: number | null
  version: number
  plan: string
  assignments: { componentId: string; assignment: string }[]
}
export interface TaskActivity {
  id: string
  projectId: string
  task: string | null
  initiator: string
  action: { kind: string; groupId?: string; componentId?: string; componentIds?: string[] }
  state: 'running' | 'finished' | 'failed'
  report: ActionReport | null
  error: string | null
  previewUrls: string[]
}

/** Per-user board items, mirrored from `stories.rs`. */
export type StoryKind = 'epic' | 'feature' | 'story'
export type StoryStatus = 'backlog' | 'planned' | 'building' | 'reviewing' | 'merging' | 'done'
export interface Story {
  id: string
  kind: StoryKind
  parent: string | null
  title: string
  description: string
  acceptance: string[]
  components: string[]
  task: string | null
  /** HEAD when this worktree was linked or reopened; old merges do not complete new work. */
  taskHead?: string | null
  /** Only this Auto run may complete the story. */
  autoRunId?: string | null
  status: StoryStatus
  /** Saved status before completion, restored by Reopen. */
  previousStatus?: StoryStatus | null
  /** Integrated HEAD that completed the story; Reopen makes it the merge baseline. */
  completedHead?: string | null
  createdMs: number
  order: number
  /** The tracker item an extension imported this from. */
  source?: StorySource | null
}
/** `stories::StorySource`: matched on extension and external id when re-importing. */
export interface StorySource {
  extension: string
  externalId: string
  url?: string | null
}
/** `stories::ExternalItem`: one tracker item an extension imports. */
export interface ExternalStoryItem {
  externalId: string
  kind: StoryKind
  title: string
  /** Another item's `externalId`, in this batch or imported earlier. */
  parent?: string | null
  description?: string
  acceptance?: string[]
  url?: string | null
}
/** `stories::ImportReport` */
export interface StoryImportReport {
  created: number
  updated: number
  unchanged: number
}
export interface StoryDraft {
  kind: StoryKind
  title: string
  parent?: string | null
  description?: string
  acceptance?: string[]
  components?: string[]
}
/** Use an empty string to clear a parent or task link. */
export type StoryPatch = Partial<
  Pick<Story, 'title' | 'description' | 'acceptance' | 'components' | 'status' | 'order'>
> & {
  parent?: string
  task?: string
  autoRunId?: string
  reopen?: boolean
  /** Apply workflow progress only to the saved story and linkage that produced it. */
  expectedProgress?: Pick<Story, 'status' | 'task' | 'autoRunId'>
}

export type MergeCleanup = 'ask' | 'keep' | 'delete'
