export interface StageMeta {
  code: string
  group: 'person' | 'working' | 'idle' | string
  tone: 'danger' | 'warn' | 'ok' | 'accent' | 'neutral' | string
  label: string
  actionHint?: string
}

export interface TraceEvent {
  kind: string
  label?: string
  detail: string
  ts?: number
}

export interface ChangedFile {
  status: string
  path: string
}

export interface DelegationPill {
  key: string
  title: string
  role: 'worker' | 'fleet' | 'shell' | string
  agentId: string
  agentLabel?: string
  vendor?: string
  command?: string
  hasFullDetail?: boolean
  timeoutSec?: number | null
  maxSec?: number | null
  idleSec?: number | null
  extendedSec?: number
  activityState?: string | null
  idleMs?: number
  status: 'working' | 'done' | 'failed' | 'cancelled' | string
  progressTail?: string
  output?: string
  outputLength?: number
  traceEvents?: TraceEvent[]
  traceCount?: number
  changedFiles?: ChangedFile[]
  changedFileCount?: number
  logPath?: string | null
  digestPath?: string | null
  outputFilePath?: string | null
  exitCode?: number | null
  error?: string | null
  elapsedMs?: number
  startedAt?: number | null
  finishedAt?: number | null
  execMode?: string | null
  effort?: string | null
  modelUsed?: string | null
  modelProvider?: string | null
  modelSource?: string | null
  contextPreset?: string | null
  failoverNote?: string | null
  reviewVerdict?: string | null
  procCount?: number
  jobId?: string | null
  async?: boolean
  isolatedBranch?: string | null
  mergeConflictBranch?: string | null
  livenessLabel?: string | null
  reused?: boolean
  movedToBackground?: boolean
  reconciledFromOrca?: boolean
}

export interface AttentionPayload {
  question: string
  options?: string[]
  context?: string
  askedAt?: number
  answeredAt?: number | null
  answer?: string | null
}

export interface GuardVerdict {
  status: 'PASS' | 'FAIL' | 'INCONCLUSIVE' | 'ERROR' | 'SKIPPED' | string
  mode?: 'off' | 'shadow' | 'enforce' | string
  safeProb?: number | null
  shouldBlock?: boolean
  reason?: string
  latencyMs?: number
}

export interface GroundingCheck {
  status: 'PASS' | 'FAIL' | 'INCONCLUSIVE' | 'ERROR' | 'SKIPPED' | string
  groundedProb?: number | null
  mode?: 'off' | 'shadow' | 'enforce' | string
  revised?: boolean
  latencyMs?: number
}

export interface DecisionHarnessConfig {
  guard?: 'off' | 'shadow' | 'enforce'
  supervision?: 'off' | 'shadow'
  grounding?: 'off' | 'shadow' | 'enforce'
  memoryGate?: 'off' | 'shadow' | 'enforce'
}

export interface DispatchApprovalItem {
  index: number
  isWorker: boolean
  label: string
  role: string
  agentId?: string
  agentLabel?: string
  model?: string
  mode?: string
  effort?: string
  context?: string
  briefPreview?: string
  authority?: string
  decisionConfidence?: number | null
  recommendedAgent?: string
  recommendedSource?: string
  originalCommand?: string
  guardVerdict?: GuardVerdict | null
}

export interface DispatchApproval {
  id: string
  status?: string
  decision?: string | null
  guardTriggered?: boolean
  destructiveTriggered?: boolean
  destructiveReason?: string
  resolvedAt?: number | null
  items: DispatchApprovalItem[]
}

export interface MemoryProposalSimilarHit {
  id: string
  title: string
  excerpt?: string
}

export interface MemoryProposalItem {
  id: string
  destination?: 'memfw' | 'skill' | 'harness' | string
  title: string
  body: string
  type: 'decision' | 'pitfall' | 'preference' | 'fact' | 'open-question' | string
  privacy?: string
  cue?: string
  evidence?: string
  skillName?: string
  domain?: string
  reason?: string
  source?: string
  recommendedAction?: 'add' | 'supersede' | 'skip' | string
  action?: 'add' | 'supersede' | string
  selected?: boolean
  tainted?: boolean
  taintSeverity?: 'none' | 'medium' | 'high' | 'critical' | string
  taintReasons?: string[]
  requiresUserConfirm?: boolean
  committed?: boolean
  committedMemoryId?: string | null
  committedAt?: number | null
  suggestedTargetId?: string | null
  suggestedTargetTitle?: string | null
  similarMemories?: MemoryProposalSimilarHit[]
  memoryGate?: {
    status?: string
    mode?: string
    worthSavingProb?: number | null
    action?: string | null
    actionProb?: number | null
    suggestedTargetId?: string | null
  } | null
}

export interface MemoryProposalResult {
  itemId: string
  destination?: 'memfw' | 'skill' | 'harness' | string
  ok: boolean
  blocked?: boolean
  tainted?: boolean
  taintSeverity?: string
  requiresUserConfirm?: boolean
  action: 'add' | 'supersede' | string
  id?: string | null
  domain?: string | null
  version?: number | null
  canRollback?: boolean
  supersededMemoryId?: string | null
  title: string
  type?: string
  privacy?: string | null
  savedAt?: number
  undoneAt?: number | null
  error?: string | null
  errorCode?: string | null
  tombstoned?: boolean
}

export interface MemoryProposalPayload {
  id: string
  status: 'pending' | 'committed' | 'dismissed' | string
  source: string
  defaultDomain?: string | null
  createdAt?: number
  resolvedAt?: number | null
  vaultRoot?: string | null
  hasTaintedItems?: boolean
  autoCommitted?: boolean
  peerReview?: {
    approvedCount: number
    rejectedCount: number
    deferredCount: number
    taintedBlockedCount: number
    reviewedAt?: number | null
  }
  partialCommit?: boolean
  requiresSecondConfirm?: boolean
  blockedTaintedIds?: string[]
  items: MemoryProposalItem[]
  results?: MemoryProposalResult[]
}

export interface ProbeSideSummary {
  label: string
  agentId?: string
  agentLabel?: string
  vendor?: string
  modelUsed?: string
  status?: string
  elapsedMs?: number
  changedFilesCount?: number
  testsPassed?: boolean | null
  score?: number
}

export interface ProbeComparisonSummary {
  winner: 'A' | 'B' | 'tie' | string
  confidence: number
  scorer: 'decision-model' | 'deterministic' | string
  reason?: string
  ledgerRecorded?: boolean
  probeA: ProbeSideSummary
  probeB: ProbeSideSummary
  evaluatedAt?: number
}

export interface ChatMessage {
  id: string
  role: 'user' | 'assistant'
  content?: string
  createdAt?: number
  status?: 'thinking' | 'delegating' | 'synthesizing' | 'done' | 'error' | 'cancelled' | 'awaiting_answer' | 'awaiting_dispatch' | string
  brainId?: string
  brainLabel?: string
  targetHost?: string
  targetHostLabel?: string
  worktreePath?: string | null
  worktreeName?: string
  intro?: string
  delegations?: DelegationPill[]
  meter?: {
    step?: number
    maxSteps?: number
    elapsedMs?: number
    ctxChars?: number
    memoryBytes?: number
    recalledMemories?: number
    workerCalls?: number
    fleetCalls?: number
  } | null
  diffStat?: string
  reviewedAt?: number | null
  error?: string | null
  finishedAt?: number | null
  recalledMemories?: Array<{ id: string; title: string; layer?: string; excerpt?: string }>
  savedToMemfw?: boolean | { id?: string | null; title?: string; count?: number; savedAt?: number } | null
  memoryProposal?: MemoryProposalPayload | null
  probeComparison?: ProbeComparisonSummary | null
  attention?: AttentionPayload | null
  dispatchApproval?: DispatchApproval | null
  groundingCheck?: GroundingCheck | null
  isAsyncWakeup?: boolean
  wakeupJobId?: string | null
  wakeupJobTitle?: string | null
  wakeupJobStatus?: string | null
  wakeupWorkerLabel?: string | null
  wakeupElapsedSec?: number
}

export interface ThreadJob {
  jobId: string
  threadId: string
  turnId?: string | null
  pillKey?: string | null
  title: string
  role: string
  agentId: string
  agentLabel?: string
  vendor?: string
  modelUsed?: string | null
  modelProvider?: string | null
  modelSource?: string | null
  orcaSessionId?: string | null
  execMode?: string | null
  effort?: string | null
  status: 'running' | 'done' | 'failed' | 'cancelled' | string
  startedAt?: number | null
  finishedAt?: number | null
  elapsedMs?: number
  maxSec?: number | null
  idleSec?: number | null
  idleMs?: number
  activityState?: string
  livenessLabel?: string | null
  reused?: boolean
  movedToBackground?: boolean
  reconciledFromOrca?: boolean
  procCount?: number
  progressTail?: string
  changedFileCount?: number
  traceCount?: number
  error?: string | null
  logPath?: string | null
  digestPath?: string | null
  outputFilePath?: string | null
  worktreeName?: string
}

export interface ThreadSummary {
  id: string
  title: string
  worktreeSelector?: string
  worktreeName?: string
  worktreePath?: string | null
  brainId?: string
  targetHost?: string
  updatedAt?: number
  messageCount?: number
  running?: boolean
  runningJobCount?: number
  lifecycleStatus?: 'active' | 'superseded' | 'archived'
  supersededBy?: string | null
  archivedAt?: number | null
  inheritedCount?: number
  lastStatus?: string | null
  stage?: StageMeta | null
  attention?: AttentionPayload | null
  hasDiff?: boolean
  recentAgents?: Array<{ id: string; label: string; vendor?: string }>
}

export interface SwarmPlanSlice {
  id: string
  label: string
  role: string
  mode: 'plan' | 'build'
  effort: string
  agent: string
  ownedPaths: string[]
  worktreeIso?: boolean
}

export interface SwarmPlanWave {
  index: number
  id: string
  label: string
  wakeupPolicy: 'each' | 'barrier'
  advanceMode: 'auto' | 'brain'
  workers: SwarmPlanSlice[]
}

export interface SwarmPlanCardData {
  planId: string
  planSha256: string
  title: string
  goal: string
  status: 'awaiting_confirm' | 'executing' | 'revised' | 'cancelled'
  holdReason: string
  holdReasonLabel?: string
  plannerVendor?: string | null
  planReview?: boolean
  pipelineId?: string | null
  waves: SwarmPlanWave[]
  totalWorkers: number
  feedback?: string | null
  createdAt?: number
  updatedAt?: number
}

export interface WavePipelineSnapshot {
  pipelineId: string
  title?: string
  status: string
  currentWaveIndex?: number
  waves?: Array<{
    index: number
    label: string
    status: string
    wakeupPolicy?: string
    expectedJobCount?: number
    spawnedJobIds?: string[]
    completedJobIds?: string[]
    failedJobIds?: string[]
  }>
}

export interface ThreadHandoffDigest {
  sourceThreadId: string
  title: string
  worktreeName?: string
  turns: number
  updatedAt?: number
  consolidatedAt?: number
  summary: string
  keyFiles?: string[]
  decisionCount?: number
}

export interface ThreadTidySuggestion {
  threadId: string
  title: string
  turns: number
  ageDays: number
  stageLabel: string
  action: 'supersede_into_latest' | 'archive_done' | 'discard_empty'
  targetThreadId?: string | null
  targetTitle?: string | null
  source?: string
  confidence?: number | null
  reason: string
}

export interface ThreadTidyPlan {
  ok: boolean
  groups: Array<{
    project: string
    anchorThreadId?: string | null
    anchorTitle?: string | null
    totalActive: number
    suggestions: ThreadTidySuggestion[]
  }>
  counts: { supersede: number; archive: number; discard: number }
  totalSuggestions: number
  checkedAt?: number
}

export interface ActiveThread {
  id: string
  title: string
  worktreeSelector?: string
  worktreeName?: string
  worktreePath?: string | null
  brainId?: string
  targetHost?: string
  updatedAt?: number
  stage?: StageMeta | null
  asyncWorkers?: boolean
  autoContinueOnWakeup?: boolean
  omittedMessageCount?: number
  pendingAttention?: { msgId: string; attention: AttentionPayload; createdAt?: number } | null
  pendingSwarmPlan?: SwarmPlanCardData | null
  wavePipeline?: WavePipelineSnapshot | null
  lifecycleStatus?: 'active' | 'superseded' | 'archived'
  supersededBy?: string | null
  inheritedHandoffs?: ThreadHandoffDigest[]
  messages: ChatMessage[]
}

export interface StepDetailData {
  ok: boolean
  threadId: string
  msgId: string
  pillKey: string
  jobId?: string | null
  title: string
  agentId: string
  agentLabel: string
  modelUsed?: string | null
  modelProvider?: string | null
  modelSource?: string | null
  orcaSessionId?: string | null
  status: string
  command: string
  output: string
  digestContent?: string
  progressTail?: string
  traceEvents: TraceEvent[]
  changedFiles: ChangedFile[]
  logPath?: string | null
  metaLogPath?: string | null
  isLiveLog?: boolean
  digestPath?: string | null
  outputFilePath?: string | null
  failoverNote?: string | null
  error?: string | null
}

export interface PromptDimensionItem {
  id: string
  label: string
  detail?: string
  checked: boolean
  source?: 'default' | 'personal' | 'custom' | 'llm' | string
}

export interface PromptRefinementDraft {
  originalPrompt: string
  intentLabel: string
  targetModules: string[]
  dimensions: PromptDimensionItem[]
  clarifyingAssumptions: string[]
  expandedPrompt: string
  repoSummary?: string
  appliedTraits?: string[]
}

export interface PromptRefineMeta {
  usedLlm?: boolean
  source?: string
  latencyMs?: number
  elapsedMs?: number
  hasAoci?: boolean
  hasCodeGraph?: boolean
  blankCanvas?: boolean
  usedTraitsCount?: number
  aociEntryCount?: number
  repoSummaryLine?: string
}

export interface PromptRefineResponse {
  ok: boolean
  draft: PromptRefinementDraft
  meta?: PromptRefineMeta
  error?: string
}

export interface MetaBacklogOracle {
  id: string
  cmd?: string
  description?: string
  status?: 'pending' | 'pass' | 'fail' | string
  lastCheckedAt?: number | null
}

export interface MetaBacklogChunk {
  id: string
  title?: string
  role?: string
  mode?: string
  brief?: string
  targetFiles?: string[]
  dependsOn?: string[]
  status?: 'pending' | 'leased' | 'verify' | 'committed' | 'done' | 'failed' | 'blocked' | string
  lease?: { jobId?: string; agentId?: string; leasedAt?: number; expiresAt?: number } | null
  retries?: number
  maxRetries?: number
  commitSha?: string | null
  outputFile?: string | null
  lastError?: string | null
}

export interface MetaBacklogSnapshot {
  schemaVersion?: number
  goalId?: string
  objective?: string
  status?: 'active' | 'completed' | 'paused' | 'failed' | string
  metaEpoch?: number
  mainHead?: string | null
  createdAt?: number
  updatedAt?: number
  iteration?: number
  maxIterations?: number
  maxWallClockMs?: number
  quotaFloorPct?: number
  oracles?: MetaBacklogOracle[]
  chunks?: MetaBacklogChunk[]
}

export interface CraqLease {
  chunkId?: string
  jobId?: string
  agentId?: string
  acquiredAt?: number
  expiresAt?: number
}

export interface CraqFact {
  id: string
  chunkId?: string
  state?: 'dirty' | 'committed' | 'superseded' | string
  kind?: 'contract' | 'root_cause' | 'commit' | 'constraint' | 'finding' | string
  module?: string
  files?: string[]
  summary?: string
  commitSha?: string | null
  proposedBy?: string
  proposedAt?: number
  verifiedBy?: string
  committedAt?: number
  epoch?: number
}

export interface CraqContextSnapshot {
  schemaVersion?: number
  contextEpoch?: number
  mainHead?: string | null
  updatedAt?: number
  leases?: Record<string, CraqLease>
  facts?: CraqFact[]
}

export interface SupervisorPolicy {
  ponytailLevel?: 'lite' | 'full' | 'ultra'
  tddStrictForCode?: boolean
  chunkBudgetMode?: 'advisory' | 'enforce'
  fastLaneReserve?: number
  confirmBeforeDispatch?: string
  maxConsecutiveAutoWakeups?: number
  quotaHardStopPct?: number
  decisionBackend?: string
  decisionEndpoint?: string
  decisionModel?: string
  decisionHarness?: Record<string, string>
  roleBindings?: Record<string, string>
  roleProfiles?: Record<string, any>
  autoPaused?: boolean
  learningMode?: string
  [key: string]: any
}

export interface HomelabNasService {
  host?: string
  name: string
  url?: string
  ok?: boolean | null
  status?: number | null
  latencyMs?: number | null
  details?: Record<string, any> | null
  error?: string | null
}

export interface VectorWorkflowSourceSnapshot {
  id: string
  domain?: string
  indexed?: number
  pending?: number
  total?: number
  chunksLastRun?: number
  upsertedLastRun?: number
}

export interface VectorEmbedderSnapshot {
  id?: string
  label?: string
  latencyMs?: number | null
  model?: string
  online?: boolean
  role?: 'primary' | 'burst' | string
  weight?: number
  chunksLastRun?: number
  tunnelActive?: boolean
  tunnelUnit?: string
}

export interface VectorWorkflowSnapshot {
  nodeId?: string
  ok?: boolean
  running?: boolean
  status?: string
  scope?: string
  trigger?: string
  timerActive?: boolean
  durationMs?: number | null
  startedAt?: string | null
  finishedAt?: string | null
  error?: string | null
  embedder?: VectorEmbedderSnapshot | null
  embedders?: VectorEmbedderSnapshot[]
  sources?: VectorWorkflowSourceSnapshot[]
}

export interface KnowledgeStackSnapshot {
  lancedb?: {
    chunks?: number
    sources?: number
    links?: number
    diskMb?: number
    embedModel?: string
    ollamaOk?: boolean
    online?: boolean
    version?: string
  } | null
  memfw?: {
    authoritativeRows?: number
    available?: boolean
    conflictsOpen?: number
    memories?: number
    pendingCandidates?: number
  } | null
  qdrant?: {
    collection?: string
    collections?: number
    online?: boolean
    points?: number
    status?: string
  } | null
  qmd?: {
    activeDocs?: number
    available?: boolean
    builtAt?: string
    builtOn?: string
    coveragePct?: number
    indexSizeMb?: number
    missingVectors?: number
    vectorDocs?: number
  } | null
  vectorWorkflow?: VectorWorkflowSnapshot | null
  updatedAt?: number | null
}

export interface PowerModeSnapshot {
  mode?: 'low-power' | 'full' | string | null
  currentMode?: string | null
  watts?: number | null
  powerWatts?: number | null
  totalWatts?: number | null
  elasticOnline?: number | null
  elasticTotal?: number | null
  elastic?: {
    online?: number | null
    total?: number | null
    nodes?: any[]
    [key: string]: any
  } | null
  updatedAt?: number | string | null
  [key: string]: any
}

export interface TaskQueueNodeSnapshot {
  id?: string
  host?: string
  name?: string
  online?: boolean
  idle?: boolean
  status?: string
  role?: string
  storage?: string
  isFlash?: boolean
  load1?: number | null
  activeLeases?: number | null
  [key: string]: any
}

export interface TaskQueueSnapshot {
  onlineNodes?: number | null
  idleNodes?: number | null
  totalNodes?: number | null
  activeLeases?: number | null
  queued?: number | null
  queuedTasks?: number | null
  recommendedNode?: string | null
  nodes?: TaskQueueNodeSnapshot[]
  leases?: any[]
  queue?: any[]
  updatedAt?: number | string | null
  [key: string]: any
}

export interface PluginKernelBundleStatus {
  id: string
  version?: string | null
  state?: 'active' | 'disabled' | 'failed' | 'pending' | string
  enabled?: boolean
  sourceLayer?: 'shipped' | 'profile' | 'patch' | 'override' | string
  provides?: string[]
  requires?: string[]
  error?: string | null
  [key: string]: any
}

export interface PluginKernelStatusSnapshot {
  ok?: boolean
  profile?: string | null
  activeCount?: number | null
  totalCount?: number | null
  disabledCount?: number | null
  failedCount?: number | null
  bundles?: PluginKernelBundleStatus[]
  plugins?: PluginKernelBundleStatus[]
  ordered?: string[]
  disabled?: string[]
  layers?: Record<string, any> | any[]
  errors?: any[]
  checkedAt?: number | null
  error?: string | null
  [key: string]: any
}

export interface HomelabOverviewSnapshot {
  ok?: boolean
  source?: 'homelab-os' | 'local-cli' | 'fallback' | string
  n100?: {
    wanLatencyMs?: number | null
    latencyMs?: number | null
    wanDownMbps?: number | null
    wanUpMbps?: number | null
    downMbps?: number | null
    upMbps?: number | null
    throughputMbps?: number | null
    [key: string]: any
  } | null
  wanLatencyMs?: number | null
  wanMbps?: number | null
  wanDownMbps?: number | null
  wanUpMbps?: number | null
  alertCount?: number | null
  alertsCount?: number | null
  alerts?: any[]
  tsPeers?: number | null
  tailscalePeers?: number | null
  peersOnline?: number | null
  knowledgeStack?: KnowledgeStackSnapshot | null
  nasServices?: HomelabNasService[]
  powerMode?: PowerModeSnapshot | null
  taskQueue?: TaskQueueSnapshot | null
  checkedAt?: number | null
  error?: string | null
  [key: string]: any
}

export interface FleetHostItem {
  id: string
  label: string
  os?: string
  role?: string
  group?: string
  tags?: string[]
  isLocal?: boolean
  supportsEgo?: boolean
  online?: boolean | null
  ms?: number | null
  sshStatus?: string
  load1?: number | null
  memUsedGb?: number | null
  memTotalGb?: number | null
  tempC?: number | null
  maxTempC?: number | null
  uptimeSec?: number | null
}

export interface LanceDbHealthSnapshot {
  ok?: boolean
  url?: string
  version?: string | null
  lanceDbVersion?: string | null
  embeddingModel?: string | null
  model?: string | null
  chunks?: number | null
  chunkCount?: number | null
  sources?: number | null
  latencyMs?: number | null
  error?: string | null
  [key: string]: any
}

export interface MemoryLifecycleStatusResponse {
  ok?: boolean
  queue?: {
    pending?: number
    count?: number
    total?: number
    bytes?: number
    path?: string
    [key: string]: any
  } | null
  pendingCount?: number
  queueCount?: number
  decay?: {
    keep?: any[] | number
    demote?: any[] | number
    archive?: any[] | number
    exempt?: any[] | number
    counts?: {
      keep?: number
      demote?: number
      archive?: number
      exempt?: number
      [key: string]: any
    }
    [key: string]: any
  } | null
  lancedb?: LanceDbHealthSnapshot | null
  lanceDb?: LanceDbHealthSnapshot | null
  checkedAt?: number | null
  error?: string | null
  [key: string]: any
}

export interface MemoryLifecycleProcessResponse {
  ok?: boolean
  dryRun?: boolean
  processed?: number
  semanticUsed?: boolean
  counts?: {
    skip?: number
    merge?: number
    supersede?: number
    add?: number
    withheld?: number
    failed?: number
    [key: string]: any
  } | null
  decisions?: any[]
  links?: any[]
  error?: string | null
  [key: string]: any
}

export interface SupervisorSnapshot {
  asyncWorkers?: boolean
  autoContinueOnWakeup?: boolean
  brains?: Array<{ id: string; label: string }>
  threads?: ThreadSummary[]
  activeThread?: ActiveThread | null
  activeJobs?: ThreadJob[]
  threadJobs?: ThreadJob[]
  activeMemory?: { path: string; bytes: number }
  activeEventStore?: { path: string; stats?: Record<string, number>; artifactCount?: number }
  overview?: {
    attentionCount?: number
    needsAnswerCount?: number
    needsReviewCount?: number
    blockedCount?: number
    workingCount?: number
    idleCount?: number
    runningJobsTotal?: number
    last24h?: { turns?: number; workerCalls?: number; fleetCalls?: number; questionsAsked?: number }
    activeWorkers?: any[]
  }
  fleet?: {
    ok?: boolean | null
    checkedAt?: number | null
    localHostId?: string
    blockedHosts?: string[]
    source?: 'homelab-os' | 'local-cli' | 'fallback' | string
    overview?: HomelabOverviewSnapshot | null
    nasServices?: HomelabNasService[]
    alertCount?: number | null
    hosts?: FleetHostItem[]
  }
  focusedWorkspace?: any
  runningThreadIds?: string[]
  backgroundJobThreadIds?: string[]
  roster?: any[]
  infraCooldowns?: Record<string, { count: number; remainingSec: number; reason?: string; lastTs?: number }>
  worktrees?: any[]
  projects?: any[]
  policy?: SupervisorPolicy
  metaBacklog?: MetaBacklogSnapshot | null
  craqContext?: CraqContextSnapshot | null
  agentModels?: Record<string, Array<string | ModelOption>>
  cliCapabilities?: Record<string, any>
  contextPresets?: Record<string, { id: string; label: string }>
  experience?: any
  circuitBreaker?: { tripped?: boolean; reason?: string | null }
}

export interface ModelOption {
  id: string
  label?: string
  isDefault?: boolean
  provider?: string
  model?: string
  efforts?: string[]
}

export interface LogSearchMatch {
  threadId: string
  threadTitle: string
  msgId: string
  pillKey: string
  jobId?: string | null
  title: string
  agentId: string
  agentLabel: string
  vendor?: string
  modelUsed?: string | null
  modelProvider?: string | null
  modelSource?: string | null
  orcaSessionId?: string | null
  status: string
  source: string
  lineNo: number
  snippet: string
  startedAt?: number
}

export interface LiveStreamState {
  step?: number
  phase: 'thinking' | 'planning_bash' | 'asking' | 'reply' | string
  content: string
  reasoningTail: string
  intro?: string
  chars: number
}

export interface LivePillPatch {
  status?: string
  agentId?: string
  agentLabel?: string
  vendor?: string
  execMode?: string | null
  effort?: string | null
  modelUsed?: string | null
  modelProvider?: string | null
  modelSource?: string | null
  failoverNote?: string | null
  progressTail?: string
  traceEvents?: TraceEvent[]
  elapsedMs?: number
  idleMs?: number
  activityState?: string
  procCount?: number
}

export interface OptimisticTurn {
  threadId: string | null
  text: string
  createdAt: number
  queued: boolean
}
