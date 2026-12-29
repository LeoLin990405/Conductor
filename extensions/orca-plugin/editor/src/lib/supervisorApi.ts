import { callWorker } from '../../../ui-shared/ipc'
import {
  HomelabOverviewSnapshot,
  LogSearchMatch,
  MemoryLifecycleProcessResponse,
  MemoryLifecycleStatusResponse,
  PluginKernelStatusSnapshot,
  PromptRefineResponse,
  PromptRefinementDraft,
  StepDetailData,
  SupervisorSnapshot
} from './types'

/**
 * Single authoritative registry of Orca worker RPC method names called from the frontend.
 * Every UI component and hook MUST call `supervisorApi.*` rather than raw `callWorker('...')`.
 */
export const RPC_METHODS = {
  // conductor.*
  WORKBENCH_OPEN: 'conductor.workbench.open',
  // super.*
  SUPER_SNAPSHOT: 'super.snapshot',
  SUPER_TOGGLE_PAUSE: 'super.togglePause',
  SUPER_REFRESH_BRIEF: 'super.refreshBrief',
  // sched.*
  SCHED_SNAPSHOT: 'sched.snapshot',
  SCHED_ADD: 'sched.add',
  SCHED_TOGGLE: 'sched.toggle',
  SCHED_DELETE: 'sched.delete',
  SCHED_RUN_NOW: 'sched.runNow',
  SCHED_BLURT_CONFIG: 'sched.blurtConfig',
  SCHED_RETRY_BLURT: 'sched.retryBlurt',
  SCHED_DISMISS_BLURT: 'sched.dismissBlurt',
  // supervisor.* — core session & thread lifecycle
  SNAPSHOT: 'supervisor.snapshot',
  SEND: 'supervisor.send',
  NEW_THREAD: 'supervisor.newThread',
  DELETE_THREAD: 'supervisor.deleteThread',
  RENAME_THREAD: 'supervisor.renameThread',
  RETRY: 'supervisor.retry',
  CANCEL: 'supervisor.cancel',
  CANCEL_JOB: 'supervisor.cancelJob',
  CANCEL_ALL_JOBS: 'supervisor.cancelAllJobs',
  EXTEND_JOB: 'supervisor.extendJob',
  EXTEND_TIMEOUT: 'supervisor.extendTimeout',
  SET_THREAD_PREFS: 'supervisor.setThreadPrefs',
  READ_STEP_DETAIL: 'supervisor.readStepDetail',
  READ_ORCA_SESSION: 'supervisor.readOrcaSession',
  FOCUS_ORCA_TERMINAL: 'supervisor.focusOrcaTerminal',
  OPEN_WORKER_CLI: 'supervisor.openWorkerCli',
  SEARCH_LOGS: 'supervisor.searchLogs',
  MARK_REVIEWED: 'supervisor.markReviewed',
  OPEN_DIFF: 'supervisor.openDiff',
  PROBE_FLEET: 'supervisor.probeFleet',
  HOMELAB_OVERVIEW: 'supervisor.homelabOverview',
  HOMELAB_CALL: 'supervisor.homelabCall',
  KNOWLEDGE_VECTOR_RUN: 'supervisor.knowledgeVectorRun',
  MEMORY_LIFECYCLE_STATUS: 'supervisor.memoryLifecycleStatus',
  MEMORY_LIFECYCLE_PROCESS: 'supervisor.memoryLifecycleProcess',
  MEMORY_HANDOFF_STATUS: 'supervisor.memoryHandoffStatus',
  MEMORY_HANDOFF_RUN: 'supervisor.memoryHandoffRun',
  WATCHDOG_STATUS: 'supervisor.watchdogStatus',
  WATCHDOG_TICK: 'supervisor.watchdogTick',
  PLUGIN_STATUS: 'supervisor.pluginStatus',
  // supervisor.* — attention, HITL interrupts, advisor & dispatch approval
  ANSWER_ATTENTION: 'supervisor.answerAttention',
  DISMISS_ATTENTION: 'supervisor.dismissAttention',
  LIST_INTERRUPTS: 'supervisor.listInterrupts',
  RESOLVE_INTERRUPT: 'supervisor.resolveInterrupt',
  CONSULT_ADVISOR: 'supervisor.consultAdvisor',
  CONFIRM_DISPATCH: 'supervisor.confirmDispatch',
  REJECT_DISPATCH: 'supervisor.rejectDispatch',
  CONFIRM_SWARM_PLAN: 'supervisor.confirmSwarmPlan',
  PLAN_THREAD_TIDY: 'supervisor.planThreadTidy',
  GET_THREAD_TIDY_STATUS: 'supervisor.getThreadTidyStatus',
  APPLY_THREAD_TIDY: 'supervisor.applyThreadTidy',
  RESTORE_THREAD: 'supervisor.restoreThread',
  SAVE_ROLE_BINDINGS: 'supervisor.saveRoleBindings',
  // supervisor.* — prompt refiner & blackboard
  REFINE_PROMPT: 'supervisor.refinePrompt',
  COMMIT_PROMPT_REFINEMENT: 'supervisor.commitPromptRefinement',
  GET_PERSONAL_PROFILE: 'supervisor.getPersonalProfile',
  GET_BLACKBOARD: 'supervisor.getBlackboard',
  GET_REPO_CAPABILITIES: 'supervisor.getRepoCapabilities',
  // supervisor.* — memory, scratch, events, memfw
  READ_MEMORY: 'supervisor.readMemory',
  WRITE_MEMORY: 'supervisor.writeMemory',
  CLEAR_MEMORY: 'supervisor.clearMemory',
  EVENTS: 'supervisor.events',
  QUERY_EVENT_INDEX: 'supervisor.queryEventIndex',
  LIST_SCRATCH: 'supervisor.listScratch',
  READ_SCRATCH: 'supervisor.readScratch',
  DELETE_SCRATCH: 'supervisor.deleteScratch',
  MEMFW_HEALTH: 'supervisor.memfwHealth',
  MEMFW_CONVERSATIONS: 'supervisor.memfwConversations',
  MEMFW_SEARCH: 'supervisor.memfwSearch',
  MEMFW_SHOW: 'supervisor.memfwShow',
  MEMFW_SAVE: 'supervisor.memfwSave',
  MEMFW_HANDOFF: 'supervisor.memfwHandoff',
  MEMFW_PROPOSE: 'supervisor.memfwPropose',
  MEMFW_CONFIRM_PROPOSAL: 'supervisor.memfwConfirmProposal',
  MEMFW_DISMISS_PROPOSAL: 'supervisor.memfwDismissProposal',
  MEMFW_UNDO_ITEM: 'supervisor.memfwUndoItem',
  // supervisor.* — decision engine, FuguNano, EDD, CLI, slash
  DISTILL_EXPERIENCE: 'supervisor.distillExperience',
  PROMOTE_RULE: 'supervisor.promoteRule',
  REJECT_RULE: 'supervisor.rejectRule',
  EXPORT_DECISION_DATASET: 'supervisor.exportDecisionDataset',
  PROBE_DECISION_MODEL: 'supervisor.probeDecisionModel',
  CLI_CAPABILITIES: 'supervisor.cliCapabilities',
  SLASH_COMMANDS: 'supervisor.slashCommands',
  RESOLVE_SLASH: 'supervisor.resolveSlash',
  RUN_EDD_EVAL: 'supervisor.runEddEval',
  // supervisor.* — OKF & feedback / AB regression
  KNOWLEDGE_STATUS: 'supervisor.knowledgeStatus',
  COMPILE_PROJECT_OKF: 'supervisor.compileProjectOkf',
  STAGE_OKF_CANDIDATES: 'supervisor.stageOkfCandidates',
  EXPORT_OKF_GRAPH: 'supervisor.exportOkfGraph',
  CAPTURE_FEEDBACK_CASE: 'supervisor.captureFeedbackCase',
  RUN_AB_REGRESSION: 'supervisor.runAbRegression',
  // supervisor.* — Skill Hub & Harness Profiles
  SKILL_HUB_LIST: 'supervisor.skillHubList',
  SKILL_HUB_READ: 'supervisor.skillHubRead',
  SKILL_HUB_CREATE: 'supervisor.skillHubCreate',
  SKILL_HUB_UPDATE: 'supervisor.skillHubUpdate',
  SKILL_HUB_LEARN: 'supervisor.skillHubLearn',
  SKILL_HUB_REMOVE: 'supervisor.skillHubRemove',
  SKILL_HUB_SYNC: 'supervisor.skillHubSync',
  SKILL_HUB_ADD_PACK: 'supervisor.skillHubAddPack',
  SKILL_HUB_ADD: 'supervisor.skillHubAdd',
  SKILL_HUB_RECALL: 'supervisor.skillHubRecall',
  HARNESS_PROFILE_LIST: 'supervisor.harnessProfileList',
  HARNESS_PROFILE_GET: 'supervisor.harnessProfileGet',
  HARNESS_PROFILE_SAVE: 'supervisor.harnessProfileSave',
  HARNESS_PROFILE_ROLLBACK: 'supervisor.harnessProfileRollback',
  HARNESS_PROFILE_DELETE: 'supervisor.harnessProfileDelete',
  // supervisor.* — Model Radar, Warm-Start & Unified Decision Plane (v12.6.0–v12.7.0)
  MODELS_RADAR_SNAPSHOT: 'supervisor.modelRadarSnapshot',
  MODELS_SCAN_NOW: 'supervisor.modelRadarScan',
  MODELS_RUN_BENCHMARK: 'supervisor.modelRadarBenchmark',
  MODELS_UPDATE_CONFIG: 'supervisor.modelRadarConfig',
  MODELS_DISMISS_MODEL: 'supervisor.modelRadarDismiss',
  MODELS_REQUEUE_MODEL: 'supervisor.modelRadarRequeue',
  MODELS_WARMSTART: 'supervisor.modelRadarWarmstart',
  DECISION_CALIBRATION: 'supervisor.decisionCalibration'
} as const

export interface SnapshotResponse extends SupervisorSnapshot {}

export interface MutationResponse {
  ok?: boolean
  error?: string
  snapshot?: SupervisorSnapshot
  [key: string]: any
}

export interface InterruptRecord {
  id: string
  threadId: string
  jobId: string | null
  turnId: string | null
  kind: string
  status: 'pending' | 'resolved' | 'expired'
  question: string
  options: string[]
  context: string
  resumePayload: Record<string, any> | null
  createdAt: number
  expiresAt: number
  resolvedAt: number | null
  resolution: string | null
  resolvedBy: string | null
  resolvedBySource?: 'rpc_caller' | 'cli_caller' | 'direct' | null
  note?: string
}

export interface ListInterruptsResponse {
  ok: boolean
  threadId?: string
  interrupts: InterruptRecord[]
  pendingCount: number
  totalCount?: number
  error?: string
}

export interface ResolveInterruptResponse {
  ok: boolean
  alreadyResolved?: boolean
  expired?: boolean
  notFound?: boolean
  interrupt?: InterruptRecord
  resumePayload?: Record<string, any> | null
  error?: string
}

export interface ConsultAdvisorResponse {
  ok: boolean
  threadId?: string
  advice?: string
  confidence?: number
  threshold?: number
  escalateToHuman?: boolean
  interruptId?: string | null
  interrupt?: InterruptRecord | null
  blackboardIncluded?: boolean
  error?: string
}

export interface EventIndexQueryParams {
  types?: string[]
  worktreePath?: string
  repoQuery?: string
  agentId?: string
  threadId?: string
  sinceTs?: number
  untilTs?: number
  sinceHours?: number
  limit?: number
  persist?: boolean
}

export interface IndexedThreadEvent {
  seq: number
  ts: number
  threadId: string
  turnId: string | null
  type: string
  worktreePath: string | null
  worktreeName: string
  agentId: string
  vendor: string
  pillKey: string
  title: string
  status: string
  errorPreview: string
  elapsedMs: number | null
}

export interface EventIndexStats {
  byType: Record<string, number>
  byRepo: Record<string, number>
  byAgent: Record<string, number>
  failedSteps: number
  stalledJobs: number
  idlePollingEvents: number
  securityBlocks: number
}

export interface EventIndexQueryResponse {
  ok: boolean
  indexPath: string
  threadsScanned: number
  threadsRebuilt: number
  totalMatched: number
  events: IndexedThreadEvent[]
  stats: EventIndexStats
  error?: string
}

export const supervisorApi = {
  // --- conductor.* ---
  openWorkbench: (input: Record<string, any> = {}) =>
    callWorker<MutationResponse>(RPC_METHODS.WORKBENCH_OPEN, input, 12000),

  // --- super.* ---
  getSuperSnapshot: (input: Record<string, any> = {}) =>
    callWorker<any>(RPC_METHODS.SUPER_SNAPSHOT, input, 15000),
  toggleSuperPause: () => callWorker<MutationResponse>(RPC_METHODS.SUPER_TOGGLE_PAUSE, {}, 10000),
  refreshSuperBrief: (input: Record<string, any> = {}) =>
    callWorker<MutationResponse>(RPC_METHODS.SUPER_REFRESH_BRIEF, input, 15000),

  // --- sched.* ---
  getScheduleSnapshot: () => callWorker<any>(RPC_METHODS.SCHED_SNAPSHOT, {}, 10000),
  addSchedule: (payload: Record<string, any>) => callWorker<MutationResponse>(RPC_METHODS.SCHED_ADD, payload, 10000),
  toggleSchedule: (id: string, enabled: boolean) =>
    callWorker<MutationResponse>(RPC_METHODS.SCHED_TOGGLE, { id, enabled }, 10000),
  deleteSchedule: (id: string) => callWorker<MutationResponse>(RPC_METHODS.SCHED_DELETE, { id }, 10000),
  runScheduleNow: (id: string) => callWorker<MutationResponse>(RPC_METHODS.SCHED_RUN_NOW, { id }, 10000),
  updateBlurtConfig: (payload: Record<string, any>) =>
    callWorker<MutationResponse>(RPC_METHODS.SCHED_BLURT_CONFIG, payload, 10000),
  retryFailedBlurt: (uid: string) => callWorker<MutationResponse>(RPC_METHODS.SCHED_RETRY_BLURT, { uid }, 10000),
  dismissFailedBlurt: (uid: string) =>
    callWorker<MutationResponse>(RPC_METHODS.SCHED_DISMISS_BLURT, { uid }, 10000),

  // --- supervisor.* core session & threads ---
  getSnapshot: (params: { threadId?: string | null; refresh?: boolean } = {}) =>
    callWorker<SupervisorSnapshot>(RPC_METHODS.SNAPSHOT, params, 20000),

  send: (params: {
    threadId?: string | null
    text: string
    worktreeSelector?: string
    brainId?: string
    targetHost?: string
    entryConfirmed?: boolean
    newThread?: boolean
  }) => callWorker<MutationResponse>(RPC_METHODS.SEND, params, 20000),

  newThread: (params: { worktreeSelector?: string; brainId?: string; targetHost?: string }) =>
    callWorker<MutationResponse>(RPC_METHODS.NEW_THREAD, params, 10000),

  deleteThread: (threadId: string) =>
    callWorker<MutationResponse>(RPC_METHODS.DELETE_THREAD, { threadId }, 10000),

  renameThread: (threadId: string, title: string) =>
    callWorker<MutationResponse>(RPC_METHODS.RENAME_THREAD, { threadId, title }, 8000),

  retry: (params: { threadId: string | null; brainId: string; targetHost: string; mode: 'resume' | 'restart' }) =>
    callWorker<MutationResponse>(RPC_METHODS.RETRY, params, 15000),

  cancelTurn: (threadId: string) =>
    callWorker<MutationResponse>(RPC_METHODS.CANCEL, { threadId }, 10000),

  cancelJob: (jobId: string) =>
    callWorker<MutationResponse>(RPC_METHODS.CANCEL_JOB, { jobId }, 10000),

  cancelAllJobs: (threadId: string | null) =>
    callWorker<MutationResponse>(RPC_METHODS.CANCEL_ALL_JOBS, { threadId }, 10000),

  extendJob: (jobId: string, extraSec: number) =>
    callWorker<MutationResponse>(RPC_METHODS.EXTEND_JOB, { jobId, extraSec }, 8000),

  extendTimeout: (threadId: string, extraSec: number) =>
    callWorker<MutationResponse>(RPC_METHODS.EXTEND_TIMEOUT, { threadId, extraSec }, 8000),

  setThreadPrefs: (params: { threadId: string | null; asyncWorkers?: boolean; autoContinueOnWakeup?: boolean }) =>
    callWorker<MutationResponse>(RPC_METHODS.SET_THREAD_PREFS, params, 8000),

  readStepDetail: (params: {
    threadId?: string | null
    msgId?: string | null
    pillKey?: string | null
    jobId?: string | null
  }) => callWorker<StepDetailData>(RPC_METHODS.READ_STEP_DETAIL, params, 12000),

  readOrcaSession: (params: { orcaSessionId: string; limit?: number }) =>
    callWorker<{
      ok: boolean
      error?: string
      orcaSessionId?: string
      kind?: string
      agent?: string
      state?: string
      title?: string
      repo?: string
      workspace?: string
      updatedAt?: number | null
      entries?: Array<{ kind?: string; role?: string; text?: string; [k: string]: any }>
      limited?: boolean
      lastAssistantMessage?: string
      terminalId?: string | null
      canFocusTerminal?: boolean
    }>(RPC_METHODS.READ_ORCA_SESSION, params, 12000),

  focusOrcaTerminal: (terminalId: string) =>
    callWorker<MutationResponse>(RPC_METHODS.FOCUS_ORCA_TERMINAL, { terminalId }, 8000),

  openWorkerCli: (params: {
    worktreePath?: string | null
    logPath?: string | null
    title?: string | null
    running?: boolean
  }) =>
    callWorker<{ ok: boolean; error?: string; terminalId?: string | null; logPath?: string | null }>(
      RPC_METHODS.OPEN_WORKER_CLI,
      params,
      12000
    ),

  searchLogs: (params: { query: string; threadId?: string | null; scope?: 'thread' | 'all'; limit?: number }) =>
    callWorker<{ ok?: boolean; matches?: LogSearchMatch[]; scannedSteps?: number; error?: string }>(
      RPC_METHODS.SEARCH_LOGS,
      params,
      10000
    ),

  markReviewed: (threadId: string | null) =>
    callWorker<MutationResponse>(RPC_METHODS.MARK_REVIEWED, { threadId }, 8000),

  openDiff: (worktreePath: string) =>
    callWorker<MutationResponse>(RPC_METHODS.OPEN_DIFF, { worktreePath }, 10000),

  probeFleet: (params: { force?: boolean; threadId?: string | null } = {}) =>
    callWorker<MutationResponse>(RPC_METHODS.PROBE_FLEET, params, 25000),

  getHomelabOverview: (params: { force?: boolean } = {}) =>
    callWorker<HomelabOverviewSnapshot>(RPC_METHODS.HOMELAB_OVERVIEW, params, 15000),

  callHomelabTool: (params: { tool: string; args?: Record<string, any> }) =>
    callWorker<{ ok?: boolean; tool?: string; data?: any; latencyMs?: number; errorCode?: string; error?: string }>(
      RPC_METHODS.HOMELAB_CALL,
      params,
      15000
    ),

  runKnowledgeVectorWorkflow: (params: {
    pipeline: 'lancedb' | 'memfw' | 'tunnel_reconnect'
    scope?: 'all' | 'memory' | 'knowledge'
  }) =>
    callWorker<{
      ok?: boolean
      pipeline?: string
      scope?: string | null
      skipped?: boolean
      reason?: string | null
      data?: any
      latencyMs?: number
      errorCode?: string | null
      error?: string | null
    }>(RPC_METHODS.KNOWLEDGE_VECTOR_RUN, params, 25000),

  getMemoryLifecycleStatus: (params: { baseDir?: string; threadId?: string | null } = {}) =>
    callWorker<MemoryLifecycleStatusResponse>(RPC_METHODS.MEMORY_LIFECYCLE_STATUS, params, 12000),

  processMemoryLifecycle: (
    params: { dryRun?: boolean; maxBatch?: number; baseDir?: string; threadId?: string | null } = {}
  ) =>
    callWorker<MemoryLifecycleProcessResponse>(
      RPC_METHODS.MEMORY_LIFECYCLE_PROCESS,
      { dryRun: true, ...params },
      20000
    ),

  getMemoryHandoffStatus: () =>
    callWorker<{
      ok: boolean
      handoffDir: string
      queuePending: number
      lastRunAt: number | null
      lastStatusOk: boolean | null
      lastSummary: Record<string, any> | null
      lastError: string | null
    }>(RPC_METHODS.MEMORY_HANDOFF_STATUS, {}, 10000),

  runMemoryHandoff: (params: { dryRun?: boolean; dreamCheck?: boolean } = {}) =>
    callWorker<{
      ok: boolean
      dryRun: boolean
      lastRunAt: number
      summary: Record<string, any>
      error: string | null
    }>(RPC_METHODS.MEMORY_HANDOFF_RUN, params, 30000),

  getWatchdogStatus: () =>
    callWorker<Record<string, any>>(RPC_METHODS.WATCHDOG_STATUS, {}, 12000),

  runWatchdogTick: (params: { dryRun?: boolean; agent?: string } = {}) =>
    callWorker<Record<string, any>>(RPC_METHODS.WATCHDOG_TICK, { dryRun: true, ...params }, 130000),

  getPluginKernelStatus: () =>
    callWorker<PluginKernelStatusSnapshot>(RPC_METHODS.PLUGIN_STATUS, {}, 10000),

  // --- attention & dispatch approval ---
  answerAttention: (params: {
    threadId: string | null
    answer: string
    brainId: string
    targetHost: string
    saveToMemfw: boolean
  }) => callWorker<MutationResponse>(RPC_METHODS.ANSWER_ATTENTION, params, 20000),

  dismissAttention: (params: { threadId: string | null; msgId?: string | null }) =>
    callWorker<MutationResponse>(RPC_METHODS.DISMISS_ATTENTION, params, 10000),

  listInterrupts: (params: { threadId?: string | null; status?: 'pending' | 'resolved' | 'expired' | null } = {}) =>
    callWorker<ListInterruptsResponse>(RPC_METHODS.LIST_INTERRUPTS, params, 10000),

  resolveInterrupt: (params: {
    threadId?: string | null
    interruptId: string
    answer: string
    resolvedBy?: 'human' | 'advisor' | string
    note?: string
  }) => callWorker<ResolveInterruptResponse>(RPC_METHODS.RESOLVE_INTERRUPT, params, 12000),

  consultAdvisor: (params: {
    threadId?: string | null
    question: string
    context?: string
    jobId?: string | null
    turnId?: string | null
    confidenceThreshold?: number
    autoEscalateInterrupt?: boolean
    resumePayload?: Record<string, any> | null
  }) => callWorker<ConsultAdvisorResponse>(RPC_METHODS.CONSULT_ADVISOR, params, 20000),

  confirmDispatch: (params: { threadId: string | null; items: any[]; rememberRole: boolean }) =>
    callWorker<MutationResponse>(RPC_METHODS.CONFIRM_DISPATCH, params, 15000),

  rejectDispatch: (params: { threadId: string | null; reason: string }) =>
    callWorker<MutationResponse>(RPC_METHODS.REJECT_DISPATCH, params, 10000),

  saveRoleBindings: (params: Record<string, any>) =>
    callWorker<MutationResponse>(RPC_METHODS.SAVE_ROLE_BINDINGS, params, 10000),

  // --- prompt refiner & blackboard ---
  refinePrompt: (params: {
    threadId: string | null
    worktreeSelector: string
    rawText: string
    tweakInstruction?: string
    currentDraft?: PromptRefinementDraft
  }) => callWorker<PromptRefineResponse>(RPC_METHODS.REFINE_PROMPT, params, 15000),

  commitPromptRefinement: (params: Record<string, any>) =>
    callWorker<MutationResponse>(RPC_METHODS.COMMIT_PROMPT_REFINEMENT, params, 8000),

  getPersonalProfile: () => callWorker<any>(RPC_METHODS.GET_PERSONAL_PROFILE, {}, 8000),

  getBlackboard: (params: { threadId?: string | null; limit?: number } = {}) =>
    callWorker<any>(RPC_METHODS.GET_BLACKBOARD, params, 8000),

  getRepoCapabilities: (params: { worktreePath?: string } = {}) =>
    callWorker<any>(RPC_METHODS.GET_REPO_CAPABILITIES, params, 8000),

  // --- memory, scratch, events, memfw ---
  readMemory: (threadId: string | null) =>
    callWorker<{ content?: string; path?: string; ok?: boolean; error?: string }>(
      RPC_METHODS.READ_MEMORY,
      { threadId },
      10000
    ),

  writeMemory: (threadId: string | null, content: string) =>
    callWorker<MutationResponse>(RPC_METHODS.WRITE_MEMORY, { threadId, content }, 10000),

  clearMemory: (threadId: string | null) =>
    callWorker<MutationResponse>(RPC_METHODS.CLEAR_MEMORY, { threadId }, 10000),

  getEvents: (params: { threadId: string | null; limit?: number; worktreeOnly?: boolean }) =>
    callWorker<any>(RPC_METHODS.EVENTS, params, 10000),

  queryEventIndex: (params: EventIndexQueryParams = {}): Promise<EventIndexQueryResponse> =>
    callWorker<EventIndexQueryResponse>(RPC_METHODS.QUERY_EVENT_INDEX, params, 12000),

  listScratch: (threadId: string | null) =>
    callWorker<any>(RPC_METHODS.LIST_SCRATCH, { threadId }, 12000),

  readScratch: (threadId: string | null, name: string) =>
    callWorker<any>(RPC_METHODS.READ_SCRATCH, { threadId, name }, 10000),

  deleteScratch: (threadId: string | null, name: string) =>
    callWorker<any>(RPC_METHODS.DELETE_SCRATCH, { threadId, name }, 20000),

  memfwHealth: (force = false) =>
    callWorker<any>(RPC_METHODS.MEMFW_HEALTH, { force }, 8000),

  memfwConversations: (params: { projectHint?: string; limit?: number } = {}) =>
    callWorker<any>(RPC_METHODS.MEMFW_CONVERSATIONS, params, 15000),

  memfwSearch: (params: { query: string; limit?: number }) =>
    callWorker<any>(RPC_METHODS.MEMFW_SEARCH, params, 12000),

  memfwShow: (params: { id: string; includeRelated?: boolean }) =>
    callWorker<any>(RPC_METHODS.MEMFW_SHOW, params, 10000),

  memfwSave: (params: Record<string, any>) =>
    callWorker<MutationResponse>(RPC_METHODS.MEMFW_SAVE, params, 12000),

  memfwHandoff: (params: { sessionId: string; app?: string; project?: string; title?: string }) =>
    callWorker<MutationResponse>(RPC_METHODS.MEMFW_HANDOFF, params, 15000),

  memfwPropose: (params: { threadId: string | null; msgId: string; source?: string }) =>
    callWorker<MutationResponse>(RPC_METHODS.MEMFW_PROPOSE, params, 12000),

  memfwConfirmProposal: (params: {
    threadId: string | null
    msgId: string
    proposalId: string
    items: any[]
    allowTaintedConfirm?: boolean
  }) => callWorker<MutationResponse>(RPC_METHODS.MEMFW_CONFIRM_PROPOSAL, params, 18000),

  memfwDismissProposal: (params: { threadId: string | null; msgId: string; proposalId: string }) =>
    callWorker<MutationResponse>(RPC_METHODS.MEMFW_DISMISS_PROPOSAL, params, 10000),

  memfwUndoItem: (params: { threadId: string | null; msgId: string; proposalId: string; memoryId: string }) =>
    callWorker<MutationResponse>(RPC_METHODS.MEMFW_UNDO_ITEM, params, 12000),

  // --- decision engine, FuguNano, EDD, CLI, slash ---
  distillExperience: () => callWorker<MutationResponse>(RPC_METHODS.DISTILL_EXPERIENCE, {}, 20000),

  promoteRule: (ruleId: string, syncToMemfw = true) =>
    callWorker<MutationResponse>(RPC_METHODS.PROMOTE_RULE, { ruleId, syncToMemfw }, 12000),

  rejectRule: (ruleId: string) =>
    callWorker<MutationResponse>(RPC_METHODS.REJECT_RULE, { ruleId }, 10000),

  exportDecisionDataset: () => callWorker<any>(RPC_METHODS.EXPORT_DECISION_DATASET, {}, 12000),

  probeDecisionModel: () => callWorker<any>(RPC_METHODS.PROBE_DECISION_MODEL, {}, 15000),

  getCliCapabilities: () => callWorker<any>(RPC_METHODS.CLI_CAPABILITIES, {}, 8000),

  getSlashCommands: (params: { threadId?: string | null; worktreePath?: string } = {}) =>
    callWorker<any>(RPC_METHODS.SLASH_COMMANDS, params, 6000),

  resolveSlash: (params: Record<string, any>) =>
    callWorker<any>(RPC_METHODS.RESOLVE_SLASH, params, 8000),

  runEddEval: (params: { mode: 'offline' | 'live' | 'events'; threadId?: string | null; gateMode?: string }) =>
    callWorker<any>(RPC_METHODS.RUN_EDD_EVAL, params, params.mode === 'live' ? 45000 : 12000),

  // --- OKF & feedback / AB regression ---
  getKnowledgeStatus: (params: { projectId: string; repoPath?: string }) =>
    callWorker<any>(RPC_METHODS.KNOWLEDGE_STATUS, params, 8000),

  compileProjectOkf: (params: { projectId: string; projectName: string; repoPath?: string }) =>
    callWorker<any>(RPC_METHODS.COMPILE_PROJECT_OKF, params, 20000),

  stageOkfCandidates: (params: { projectId: string }) =>
    callWorker<any>(RPC_METHODS.STAGE_OKF_CANDIDATES, params, 15000),

  exportOkfGraph: (params: { projectId: string }) =>
    callWorker<any>(RPC_METHODS.EXPORT_OKF_GRAPH, params, 15000),

  captureFeedbackCase: (params: Record<string, any>) =>
    callWorker<any>(RPC_METHODS.CAPTURE_FEEDBACK_CASE, params, 8000),

  runAbRegression: (params: { ruleId?: string | null; usePromptfoo?: boolean }) =>
    callWorker<any>(RPC_METHODS.RUN_AB_REGRESSION, params, 35000),

  // --- Skill Hub & Harness Profiles ---
  skillHubList: (params: { includeDisabled?: boolean } = { includeDisabled: true }) =>
    callWorker<any>(RPC_METHODS.SKILL_HUB_LIST, params, 12000),

  skillHubRead: (params: { skillId: string; file?: string; maxChars?: number }) =>
    callWorker<any>(RPC_METHODS.SKILL_HUB_READ, params, 12000),

  skillHubCreate: (params: { name: string; description?: string; tags?: string[]; content: string }) =>
    callWorker<any>(RPC_METHODS.SKILL_HUB_CREATE, params, 20000),

  skillHubUpdate: (params: {
    skillId: string
    enabled?: boolean
    description?: string
    tags?: string[]
    content?: string
  }) => callWorker<any>(RPC_METHODS.SKILL_HUB_UPDATE, params, params.content ? 20000 : 12000),

  skillHubLearn: (params: {
    name: string
    cue: string
    lesson: string
    evidence: string
    requireEvidence?: boolean
    source?: string
  }) => callWorker<any>(RPC_METHODS.SKILL_HUB_LEARN, params, 20000),

  skillHubRemove: (target: string) =>
    callWorker<any>(RPC_METHODS.SKILL_HUB_REMOVE, { target }, 20000),

  skillHubSync: () => callWorker<any>(RPC_METHODS.SKILL_HUB_SYNC, {}, 65000),

  skillHubAddPack: (params: { repo: string; ref?: string | null }) =>
    callWorker<any>(RPC_METHODS.SKILL_HUB_ADD_PACK, params, 65000),

  skillHubAdd: (params: Record<string, any>) =>
    callWorker<any>(RPC_METHODS.SKILL_HUB_ADD, params, 20000),

  skillHubRecall: (params: Record<string, any>) =>
    callWorker<any>(RPC_METHODS.SKILL_HUB_RECALL, params, 12000),

  harnessProfileList: () => callWorker<any>(RPC_METHODS.HARNESS_PROFILE_LIST, {}, 10000),

  harnessProfileGet: (domain: string) =>
    callWorker<any>(RPC_METHODS.HARNESS_PROFILE_GET, { domain }, 10000),

  harnessProfileSave: (params: {
    domain: string
    systemPromptAddendum?: string
    pinnedSkills?: string[]
    guardOverrides?: Record<string, string> | null
    evidence?: string
  }) => callWorker<any>(RPC_METHODS.HARNESS_PROFILE_SAVE, params, 15000),

  harnessProfileRollback: (domain: string) =>
    callWorker<any>(RPC_METHODS.HARNESS_PROFILE_ROLLBACK, { domain }, 12000),

  harnessProfileDelete: (domain: string) =>
    callWorker<any>(RPC_METHODS.HARNESS_PROFILE_DELETE, { domain }, 12000),

  // --- Model Radar & Idle Benchmark Arena (v12.6.0) ---
  getModelRadarSnapshot: () => callWorker<any>(RPC_METHODS.MODELS_RADAR_SNAPSHOT, {}, 8000),

  scanModelsNow: (params: { force?: boolean } = { force: true }) =>
    callWorker<any>(RPC_METHODS.MODELS_SCAN_NOW, params, 20000),

  runModelBenchmark: (params: { modelKey?: string; force?: boolean; background?: boolean } = {}) =>
    callWorker<any>(RPC_METHODS.MODELS_RUN_BENCHMARK, { background: true, ...params }, 15000),

  updateModelRadarConfig: (params: Record<string, any>) =>
    callWorker<any>(RPC_METHODS.MODELS_UPDATE_CONFIG, params, 8000),

  dismissRadarModel: (modelKey: string) =>
    callWorker<any>(RPC_METHODS.MODELS_DISMISS_MODEL, { modelKey }, 8000),

  requeueRadarModel: (modelKey: string) =>
    callWorker<any>(RPC_METHODS.MODELS_REQUEUE_MODEL, { modelKey }, 8000),

  runModelWarmstart: (
    params: {
      action?: 'start' | 'status' | 'cancel'
      jobId?: string
      mode?: 'fast' | 'full'
      datasetPath?: string
      modelKey?: string
      force?: boolean
      background?: boolean
    } = {}
  ) => callWorker<any>(RPC_METHODS.MODELS_WARMSTART, { background: true, ...params }, 15000),

  getDecisionCalibration: (params: { minArmSamples?: number; eceDriftThreshold?: number } = {}) =>
    callWorker<any>(RPC_METHODS.DECISION_CALIBRATION, params, 12000),

  confirmSwarmPlan: (params: {
    threadId?: string | null
    planId: string
    planSha256: string
    decision: 'approve' | 'revise' | 'cancel'
    feedback?: string
  }) => callWorker<MutationResponse>(RPC_METHODS.CONFIRM_SWARM_PLAN, params, 25000),

  planThreadTidy: () => callWorker<any>(RPC_METHODS.PLAN_THREAD_TIDY, {}, 45000),

  getThreadTidyStatus: () => callWorker<any>(RPC_METHODS.GET_THREAD_TIDY_STATUS, {}, 10000),

  applyThreadTidy: (actions: Array<{ threadId: string; action: string; targetThreadId?: string | null }>, background = true) =>
    callWorker<MutationResponse & { started?: boolean; alreadyRunning?: boolean; status?: any }>(
      RPC_METHODS.APPLY_THREAD_TIDY,
      { actions, background },
      30000
    ),

  restoreThread: (threadId: string) =>
    callWorker<MutationResponse>(RPC_METHODS.RESTORE_THREAD, { threadId }, 10000)
}
