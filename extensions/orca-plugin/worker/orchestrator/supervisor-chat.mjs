/**
 * orchestrator/supervisor-chat.mjs — Freehand Supervisor Chat Assembly Facade (v12.0)
 *
 * Thin orchestration facade preserving 100% of legacy exports & referential identity while
 * delegating heavy domain concerns to focused sibling modules:
 *   - ./turn-executor.mjs    (Brain turn loop, Pure Dispatcher v2, worker batch execution)
 *   - ./async-job-plane.mjs  (non-blocking background job plane & auto-wakeup controller)
 *   - ./thread-lifecycle.mjs (thread CRUD, snapshot, breakpoint resume, attention, memory/scratch)
 *   - ./memfw-bridge.mjs     (memfw recall/save/supersede, cross-app handoff, proposal handlers)
 */

import fs from 'node:fs'
import path from 'node:path'

import {
  DEFAULT_DATASET_PATH,
  DEFAULT_EXPERIENCE_PATH,
  DEFAULT_PLAYBOOK_PATH,
  distillRoutingPlaybookWithLocalQwen,
  exportDecisionTrainingDataset,
  markRuleMemfwSynced,
  probeDecisionEndpoint,
  promoteRoutingRule,
  rejectRoutingRule,
  runDecisionModel
} from '../decision/index.mjs'
import {
  DEFAULT_HARNESS_PROFILES_DIR,
  DEFAULT_MEMFW_VAULT,
  DEFAULT_SKILL_HUB_DIR,
  addMemfwMemory,
  buildSkillHubDispatchContext,
  deleteMemfwMemory,
  getMemfwHandoff,
  getMemfwHealth,
  getRelatedMemfwMemories,
  listMemfwConversations,
  recallHydratedMemories,
  resolveDomainEffectivePolicy,
  showMemfwMemory,
  supersedeMemfwMemory
} from '../knowledge/index.mjs'
import {
  getFleetHosts,
  getLocalHostId,
  probeFleetWithHomelabOs,
  runHeadlessWorker,
  validateFleetHostId
} from '../runtime/index.mjs'
import { createAsyncJobPlane } from './async-job-plane.mjs'
import { buildPlannerWorkerBrief, handlePlannerJobCompletion } from './plan-compiler.mjs'
import { createSwarmPlanConfirmer } from './swarm-plan-gate.mjs'
import { createThreadTidyHandlers } from './thread-consolidation.mjs'
import {
  USER_AGENT_MENTION_PATTERNS,
  analyzeParallelBatchPlan,
  applyApprovedDispatchOverrides,
  buildThreadSummary,
  buildThreadsOverview,
  callSupervisorBrain as callSupervisorBrainHelper,
  createDeltaCoalescer,
  createPromptRefinerAndBoardHandlers,
  findUnansweredAttention,
  isDestructiveOrBlockingCommand,
  matchUserExplicitAgent,
  readGitDiffStat,
  resolveChatSlashPreflight,
  resolveSubstantiveTaskGoal,
  resolveUnifiedWorkerDispatch,
  resolveWorktreeInfo as resolveWorktreeInfoHelper
} from './chat-routing-helpers.mjs'
import {
  DEFAULT_THREADS_PATH,
  MAX_PERSISTED_MSGS_PER_THREAD,
  MAX_PERSISTED_THREADS,
  MAX_TRANSPORT_SNAPSHOT_BYTES,
  appendThreadEvent,
  backfillThreadEventsIfNeeded,
  buildInstantWorkspaceBrief,
  buildWakeupJobExcerpt,
  compactThreadsForDisk,
  diffChangedFiles,
  extractCleanThreadTitle,
  formatCleanWakeupWorkerLabel,
  inferLegacyAnchorWorktree,
  isConcreteWorktreeSelector,
  isWorkbenchArtifactPath,
  loadThreadsSync,
  mergeChangedFileLists,
  normalizeFsPath,
  pruneOrphanThreadDirs,
  saveThreadsSync,
  slimDelegationForTransport,
  slimDispatchApprovalForTransport,
  slimMessageForTransport,
  slimSnapshotForTransport,
  syncThreadPinnedWorktree,
  toPureJson
} from './chat-store.mjs'
import { queryCrossThreadEventsAsync } from './event-index-store.mjs'
import {
  DEFAULT_FREEHAND_MAX_STEPS,
  DEFAULT_THREADS_DIR,
  runFreehandBash
} from './freehand-runtime.mjs'
import {
  consultAdvisor as consultAdvisorHelper,
  listThreadInterrupts,
  resolveInterruptRecord
} from './interrupt-advisor.mjs'
import { createMemfwBridge } from './memfw-bridge.mjs'
import { schedulePostRestartRecovery } from './midrun-handoff.mjs'
import {
  DEFAULT_LIVENESS_POLL_MS,
  DEFAULT_STALL_THRESHOLD_MS,
  createEventDrivenScheduler,
  recoverOrphanedJobsFromEvents
} from './scheduler.mjs'
import { DEEPSEEK_FALLBACK_MODEL, DEEPSEEK_PLANNER_MODEL } from './super-agent.mjs'
import { createThreadLifecycle } from './thread-lifecycle.mjs'
import { createTurnExecutor } from './turn-executor.mjs'
import { cancelWavePipeline, markAwaitingWaveRunning } from './wave-pipeline.mjs'

export {
  DEFAULT_THREADS_PATH,
  MAX_PERSISTED_MSGS_PER_THREAD,
  MAX_PERSISTED_THREADS,
  MAX_TRANSPORT_SNAPSHOT_BYTES,
  USER_AGENT_MENTION_PATTERNS,
  analyzeParallelBatchPlan,
  applyApprovedDispatchOverrides,
  buildInstantWorkspaceBrief,
  buildThreadSummary,
  buildThreadsOverview,
  buildWakeupJobExcerpt,
  compactThreadsForDisk,
  diffChangedFiles,
  extractCleanThreadTitle,
  findUnansweredAttention,
  formatCleanWakeupWorkerLabel,
  inferLegacyAnchorWorktree,
  isConcreteWorktreeSelector,
  isDestructiveOrBlockingCommand,
  isWorkbenchArtifactPath,
  loadThreadsSync,
  matchUserExplicitAgent,
  mergeChangedFileLists,
  resolveSubstantiveTaskGoal,
  resolveUnifiedWorkerDispatch,
  saveThreadsSync,
  slimDelegationForTransport,
  slimDispatchApprovalForTransport,
  slimMessageForTransport,
  slimSnapshotForTransport,
  toPureJson
}

const DEFAULT_BRIDGE_BASE = 'http://127.0.0.1:8093/deepseek/v1/chat/completions'

export const SUPERVISOR_BRAINS = [
  { id: 'deepseek-flash', label: 'DeepSeek V4.1 Flash (快·省)', kind: 'deepseek-http', model: DEEPSEEK_PLANNER_MODEL },
  { id: 'deepseek-v4-pro', label: 'DeepSeek V4 Pro (强推理)', kind: 'deepseek-http', model: DEEPSEEK_FALLBACK_MODEL },
  { id: 'claude', label: 'Claude 主管', kind: 'headless-brain', orcaAgent: 'claude' },
  { id: 'codex', label: 'Codex 主管', kind: 'headless-brain', orcaAgent: 'codex' }
]

function callSupervisorBrain(opts = {}) {
  return callSupervisorBrainHelper({
    deepseekUrl: DEFAULT_BRIDGE_BASE,
    ...opts,
    brains: SUPERVISOR_BRAINS
  })
}

export function createSupervisorChatManager({
  storePath = DEFAULT_THREADS_PATH,
  threadsBaseDir = DEFAULT_THREADS_DIR,
  superAgent,
  getFocusedWorkspace = null,
  onChange = null,
  onDelta = null,
  fetchImpl = globalThis.fetch,
  headlessRunner = runHeadlessWorker,
  bashRunner = runFreehandBash,
  fleetProber = probeFleetWithHomelabOs,
  maxFreehandSteps = DEFAULT_FREEHAND_MAX_STEPS,
  diffStatReader = readGitDiffStat,
  workspaceBriefReader = buildInstantWorkspaceBrief,
  memfwRecaller = undefined,
  skillHubRecaller = undefined,
  memfwVaultRoot = DEFAULT_MEMFW_VAULT,
  memfwBridge = null,
  experiencePath = undefined,
  playbookPath = undefined,
  datasetPath = undefined,
  harnessProfilesDir = undefined,
  skillHubDir = undefined,
  decisionRunner = runDecisionModel,
  decisionProber = probeDecisionEndpoint,
  advisorImpl = null,
  deepseekUrl = DEFAULT_BRIDGE_BASE,
  asyncWorkers = false,
  pureDispatcherStrict = false,
  externalSyncIntervalMs = 2000
} = {}) {
  const isolatedStoreDir =
    storePath && storePath !== DEFAULT_THREADS_PATH ? path.dirname(storePath) : null
  const resolvedHarnessProfilesDir =
    harnessProfilesDir !== undefined
      ? harnessProfilesDir
      : isolatedStoreDir
        ? path.join(isolatedStoreDir, 'harness-profiles')
        : DEFAULT_HARNESS_PROFILES_DIR
  const resolvedSkillHubDir =
    skillHubDir !== undefined
      ? skillHubDir
      : isolatedStoreDir
        ? path.join(isolatedStoreDir, 'skill-hub')
        : DEFAULT_SKILL_HUB_DIR

  function resolvePolicyForWorktree(globalPolicy, wt) {
    try {
      return resolveDomainEffectivePolicy({
        worktreeName: wt?.displayName || wt?.worktreeName || '',
        worktreePath: wt?.path || wt?.worktreePath || '',
        globalPolicy: globalPolicy || {},
        profilesDir: resolvedHarnessProfilesDir
      }).effectivePolicy
    } catch {
      return globalPolicy || {}
    }
  }

  experiencePath =
    experiencePath !== undefined
      ? experiencePath
      : isolatedStoreDir
        ? path.join(isolatedStoreDir, 'routing-experience.jsonl')
        : DEFAULT_EXPERIENCE_PATH
  playbookPath =
    playbookPath !== undefined
      ? playbookPath
      : isolatedStoreDir
        ? path.join(isolatedStoreDir, 'routing-playbook.json')
        : DEFAULT_PLAYBOOK_PATH
  datasetPath =
    datasetPath !== undefined
      ? datasetPath
      : isolatedStoreDir
        ? path.join(isolatedStoreDir, 'fugu-decision-dataset.jsonl')
        : DEFAULT_DATASET_PATH

  const effectiveMemfwRecaller =
    memfwRecaller !== undefined ? memfwRecaller : fetchImpl === globalThis.fetch ? recallHydratedMemories : null
  const effectiveSkillHubRecaller =
    skillHubRecaller !== undefined ? skillHubRecaller : fetchImpl === globalThis.fetch ? buildSkillHubDispatchContext : null
  const bridge = {
    recall: memfwBridge?.recall || recallHydratedMemories,
    show: memfwBridge?.show || showMemfwMemory,
    related: memfwBridge?.related || getRelatedMemfwMemories,
    health: memfwBridge?.health || getMemfwHealth,
    add: memfwBridge?.add || addMemfwMemory,
    supersede: memfwBridge?.supersede || supersedeMemfwMemory,
    delete: memfwBridge?.delete || deleteMemfwMemory,
    listConversations: memfwBridge?.listConversations || listMemfwConversations,
    getHandoff: memfwBridge?.getHandoff || getMemfwHandoff
  }

  function statStoreMtimeMs(filePath) {
    if (!filePath) return 0
    try {
      const st = fs.statSync(filePath)
      return Number(st.mtimeMs || 0)
    } catch {
      return 0
    }
  }

  let threads = loadThreadsSync(storePath)
  let lastStoreMtimeMs = statStoreMtimeMs(storePath)
  const deletedThreadAt = new Map()
  for (const th of threads) {
    backfillThreadEventsIfNeeded(th, threadsBaseDir)
  }
  try {
    pruneOrphanThreadDirs(new Set(threads.map((t) => t.id)), threadsBaseDir)
  } catch {
    // non-fatal startup housekeeping
  }

  const activeAborts = new Map()
  const activeJobs = new Map()
  const threadTurnChains = new Map()
  const consecutiveWakeupsByThread = new Map()
  const consecutiveFailedWakeupsByThread = new Map()
  const recentInfraFailures = new Map()
  const activeExtenders = new Map()
  const pendingDispatches = new Map()
  const DEFAULT_MAX_CONSECUTIVE_AUTO_WAKEUPS = 12
  const MAX_CONSECUTIVE_FAILED_WAKEUPS = 3
  const INFRA_COOLDOWN_WINDOW_MS = 10 * 60 * 1000

  function recordInfraCooldown(agentId, reason = '') {
    const aid = String(agentId || '').trim().toLowerCase()
    if (!aid || aid === 'sa-worker' || aid === 'auto') return
    const now = Date.now()
    const prev = recentInfraFailures.get(aid)
    const count = prev && now - prev.lastTs <= INFRA_COOLDOWN_WINDOW_MS ? prev.count + 1 : 1
    recentInfraFailures.set(aid, { count, lastTs: now, reason: String(reason || '').slice(0, 120) })
  }

  function getActiveInfraCooldowns() {
    const now = Date.now()
    const out = {}
    for (const [aid, info] of recentInfraFailures.entries()) {
      if (now - info.lastTs <= INFRA_COOLDOWN_WINDOW_MS) {
        out[aid] = info.count
      } else {
        recentInfraFailures.delete(aid)
      }
    }
    return out
  }

  function getActiveInfraCooldownDetails() {
    const now = Date.now()
    const out = {}
    for (const [aid, info] of recentInfraFailures.entries()) {
      const elapsed = now - info.lastTs
      if (elapsed <= INFRA_COOLDOWN_WINDOW_MS) {
        out[aid] = {
          count: info.count,
          remainingSec: Math.max(1, Math.ceil((INFRA_COOLDOWN_WINDOW_MS - elapsed) / 1000)),
          reason: info.reason || '',
          lastTs: info.lastTs
        }
      } else {
        recentInfraFailures.delete(aid)
      }
    }
    return out
  }

  function isThreadAsyncEnabled(th) {
    if (th && typeof th.asyncWorkers === 'boolean') return th.asyncWorkers
    return Boolean(asyncWorkers)
  }

  function isThreadAutoContinueEnabled(th) {
    if (th && typeof th.autoContinueOnWakeup === 'boolean') return th.autoContinueOnWakeup
    return true
  }

  let stopped = false

  function isThreadAlive(threadId) {
    return !stopped && Boolean(threadId) && threads.some((t) => t.id === threadId)
  }

  function enqueueThreadBrainTurn(threadId, fn) {
    const prev = threadTurnChains.get(threadId) || Promise.resolve()
    const next = prev
      .catch(() => {})
      .then(() => {
        if (!isThreadAlive(threadId)) return undefined
        return fn()
      })
      .finally(() => {
        if (threadTurnChains.get(threadId) === next) {
          threadTurnChains.delete(threadId)
        }
      })
    threadTurnChains.set(threadId, next)
    return next
  }

  function recordThreadEvent(threadId, ev) {
    if (!isThreadAlive(threadId)) return null
    return appendThreadEvent(threadId, ev, threadsBaseDir)
  }

  function addActiveExtender(threadId, entry) {
    let set = activeExtenders.get(threadId)
    if (!set) {
      set = new Set()
      activeExtenders.set(threadId, set)
    }
    set.add(entry)
  }

  function removeActiveExtender(threadId, entry) {
    const set = activeExtenders.get(threadId)
    if (!set) return
    set.delete(entry)
    if (set.size === 0) activeExtenders.delete(threadId)
  }

  function getLocallyBusyThreadIds() {
    const busy = new Set([...activeAborts.keys(), ...threadTurnChains.keys(), ...pendingDispatches.keys()])
    for (const job of activeJobs.values()) {
      if (job.status === 'running' && job.threadId) {
        busy.add(job.threadId)
      }
    }
    return busy
  }

  function resolveWorktreeInfo(selector, goal, saSnap, { fallbackPath = null, fallbackName = null } = {}) {
    return resolveWorktreeInfoHelper(selector, goal, saSnap, {
      fallbackPath,
      fallbackName,
      focusedWorkspace: typeof getFocusedWorkspace === 'function' ? getFocusedWorkspace() : null
    })
  }

  let persistTimer = null
  let persistDirty = false
  let lastNotifyAt = 0
  const deltaCoalescer = createDeltaCoalescer({ onDelta, isStopped: () => stopped })
  const emitDelta = (payload, opts) => deltaCoalescer.emit(payload, opts)

  let lifecycle = null
  let asyncPlane = null
  let turnExecutor = null
  let memfw = null
  let eventScheduler = null

  function flushPersist() {
    if (persistTimer) {
      clearTimeout(persistTimer)
      persistTimer = null
    }
    if (!persistDirty) return
    persistDirty = false
    lifecycle?.syncExternalThreadsFromDisk({ notify: false })
    try {
      saveThreadsSync(threads, storePath)
      lastStoreMtimeMs = statStoreMtimeMs(storePath)
    } catch {
      // ignore disk errors
    }
  }

  function emitSnapshot() {
    lastNotifyAt = Date.now()
    if (typeof onChange === 'function' && lifecycle) {
      try {
        onChange(lifecycle.getSnapshot())
      } catch {
        // ignore
      }
    }
  }

  function schedulePersist(delayMs = 1200) {
    persistDirty = true
    if (persistTimer) return
    persistTimer = setTimeout(() => {
      persistTimer = null
      flushPersist()
    }, delayMs)
    persistTimer.unref?.()
  }

  function notifyLive() {
    schedulePersist(1200)
    if (Date.now() - lastNotifyAt < 250) return
    emitSnapshot()
  }

  function persistAndNotify() {
    persistDirty = true
    flushPersist()
    emitSnapshot()
  }

  // Thin Policy A stall-wakeup guard wrapper delegating to async-job-plane.mjs
  function triggerAsyncJobWakeup(job, res, eventMeta = null) {
    const isStallWakeup = Boolean(job?._stalledTerminated || eventMeta?.kind === 'job.stalled')
    if (stopped || !job || (job.status === 'cancelled' && !isStallWakeup)) return
    const wakeupPayloadHint = { mode: isStallWakeup ? 'stall_wakeup' : 'async_wakeup' }
    void wakeupPayloadHint
    return asyncPlane.triggerAsyncJobWakeup(job, res, eventMeta)
  }

  // Assemble extracted domain controllers
  asyncPlane = createAsyncJobPlane({
    getThreads: () => threads,
    setThreads: (next) => {
      threads = next
    },
    isStopped: () => stopped,
    getSnapshot: (...args) => lifecycle.getSnapshot(...args),
    persistAndNotify,
    recordThreadEvent,
    superAgent,
    resolvePolicyForWorktree,
    resolveWorktreeInfo,
    isThreadAutoContinueEnabled,
    enqueueThreadBrainTurn,
    getEventScheduler: () => eventScheduler,
    getRunTurnInBackground: () => turnExecutor.runTurnInBackground,
    getDispatchAutoWave: () => turnExecutor.dispatchAutoWave,
    onTriggerWakeup: triggerAsyncJobWakeup,
    activeAborts,
    activeJobs,
    consecutiveWakeupsByThread,
    consecutiveFailedWakeupsByThread,
    DEFAULT_MAX_CONSECUTIVE_AUTO_WAKEUPS,
    MAX_CONSECUTIVE_FAILED_WAKEUPS,
    SUPERVISOR_BRAINS,
    fetchImpl
  })

  lifecycle = createThreadLifecycle({
    getThreads: () => threads,
    setThreads: (next) => {
      threads = next
    },
    isStopped: () => stopped,
    storePath,
    threadsBaseDir,
    superAgent,
    getFocusedWorkspace,
    fleetProber,
    asyncWorkers,
    experiencePath,
    playbookPath,
    bridge,
    memfwVaultRoot,
    SUPERVISOR_BRAINS,
    activeAborts,
    activeJobs,
    threadTurnChains,
    activeExtenders,
    pendingDispatches,
    deletedThreadAt,
    consecutiveWakeupsByThread,
    consecutiveFailedWakeupsByThread,
    statStoreMtimeMs,
    getLastStoreMtimeMs: () => lastStoreMtimeMs,
    setLastStoreMtimeMs: (v) => {
      lastStoreMtimeMs = v
    },
    getLocallyBusyThreadIds,
    isThreadAsyncEnabled,
    isThreadAutoContinueEnabled,
    enqueueThreadBrainTurn,
    getRunningJobsForThread: asyncPlane.getRunningJobsForThread,
    collectThreadJobsHistory: asyncPlane.collectThreadJobsHistory,
    getActiveInfraCooldownDetails,
    resolveWorktreeInfo,
    recordThreadEvent,
    persistAndNotify,
    emitSnapshot,
    schedulePersist,
    getEventScheduler: () => eventScheduler,
    getRunTurnInBackground: () => turnExecutor.runTurnInBackground,
    getSendMessage: () => sendMessage
  })

  memfw = createMemfwBridge({
    getThreads: () => threads,
    getSnapshot: (...args) => lifecycle.getSnapshot(...args),
    persistAndNotify,
    recordThreadEvent,
    superAgent,
    resolvePolicyForWorktree,
    bridge,
    memfwVaultRoot,
    resolvedSkillHubDir,
    resolvedHarnessProfilesDir,
    fetchImpl,
    makeNewThread: lifecycle.makeNewThread,
    writeMemory: lifecycle.writeMemory
  })

  turnExecutor = createTurnExecutor({
    threadsBaseDir,
    superAgent,
    fetchImpl,
    headlessRunner,
    bashRunner,
    maxFreehandSteps,
    diffStatReader,
    workspaceBriefReader,
    effectiveMemfwRecaller,
    effectiveSkillHubRecaller,
    memfwVaultRoot,
    experiencePath,
    playbookPath,
    resolvedHarnessProfilesDir,
    decisionRunner,
    deepseekUrl,
    pureDispatcherStrict,
    resolvePolicyForWorktree,
    activeAborts,
    recordInfraCooldown,
    getActiveInfraCooldowns,
    isThreadAsyncEnabled,
    isThreadAlive,
    buildLiveJobsContextBlock: asyncPlane.buildLiveJobsContextBlock,
    recordThreadEvent,
    pendingDispatches,
    addActiveExtender,
    removeActiveExtender,
    emitDelta,
    persistAndNotify,
    notifyLive,
    schedulePersist,
    getEventScheduler: () => eventScheduler,
    spawnAsyncBackgroundJob: asyncPlane.spawnAsyncBackgroundJob,
    callSupervisorBrain,
    SUPERVISOR_BRAINS,
    getMemProposalHandlers: () => memfw.memProposalHandlers,
    searchMemfw: memfw.searchMemfw,
    getSnapshot: (...args) => lifecycle.getSnapshot(...args)
  })

  // v10.0 Event-Store-Driven Wakeup Scheduler & v13.5.1 Post-Restart Checkpoint Recovery
  try {
    const recoveredOrphans = recoverOrphanedJobsFromEvents(threads, { threadsBaseDir, recordThreadEvent })
    schedulePostRestartRecovery({ recoveredByThread: recoveredOrphans, threads, threadsBaseDir, superAgent, resolvePolicyForWorktree, resolveWorktreeInfo, findUnansweredAttentionFn: findUnansweredAttention, isStopped: () => stopped, enqueueThreadBrainTurn, getRunTurnInBackground: () => turnExecutor?.runTurnInBackground, activeAborts, setThreads: (next) => { threads = next }, getThreads: () => threads, recordThreadEvent, persistAndNotify, SUPERVISOR_BRAINS, getLocalHostIdFn: getLocalHostId })
  } catch {
    // non-fatal startup recovery
  }
  eventScheduler = createEventDrivenScheduler({
    activeJobs,
    threadsBaseDir,
    recordThreadEvent,
    persistAndNotify: () => persistAndNotify(),
    isThreadAlive,
    stallThresholdMs: DEFAULT_STALL_THRESHOLD_MS,
    pollIntervalMs: DEFAULT_LIVENESS_POLL_MS,
    onStallWakeup: (ev) => {
      if (!stopped && ev?.job) {
        triggerAsyncJobWakeup(ev.job, { ok: false, exitCode: 124, error: ev.reason }, ev)
      }
    },
    onTick: (nowMs) => { if (!stopped) asyncPlane?.scanStragglers?.(nowMs) }
  })

  let externalSyncTimer = null
  if (Number(externalSyncIntervalMs) > 0 && storePath) {
    externalSyncTimer = setInterval(() => {
      if (!stopped) lifecycle.syncExternalThreadsFromDisk({ notify: true })
    }, Math.max(250, Number(externalSyncIntervalMs)))
    externalSyncTimer.unref?.()
  }

  async function sendMessage({
    threadId = null,
    text,
    title = null,
    worktreeSelector = null,
    brainId = null,
    targetHost = null,
    newThread = false,
    entryConfirmed = false
  } = {}) {
    const clean = String(text || '').trim()
    if (!clean) throw new Error('请输入指令或问题')

    const validatedHost =
      targetHost !== null && targetHost !== undefined && String(targetHost).trim() !== ''
        ? validateFleetHostId(targetHost, { allowAuto: true })
        : null

    if (superAgent?.refreshEnvironment) {
      await superAgent.refreshEnvironment(false).catch(() => {})
    }

    let thread = newThread ? null : (threadId ? threads.find((t) => t.id === threadId) : threads[0])
    if (!thread) {
      thread = lifecycle.makeNewThread({
        worktreeSelector: worktreeSelector || 'active',
        brainId: brainId || 'deepseek-flash',
        targetHost: validatedHost || getLocalHostId()
      })
    }
    const saSnap = superAgent?.getSnapshot?.() || { roster: [], worktrees: [] }
    syncThreadPinnedWorktree(thread, saSnap)
    const preflightWt = resolveWorktreeInfo(worktreeSelector || thread.worktreeSelector, clean, saSnap, {
      fallbackPath: thread.worktreePath,
      fallbackName: thread.worktreeName
    })

    const slashPlan = resolveChatSlashPreflight({
      text: clean,
      roster: saSnap.roster || [],
      cwd: preflightWt?.path || thread.worktreePath || ''
    })
    if (slashPlan.active && !slashPlan.ok) {
      throw new Error(slashPlan.error || '非法斜杠命令')
    }
    if (slashPlan.controlAction !== 'stop' && !isThreadAsyncEnabled(thread) && activeAborts.has(thread.id)) {
      throw new Error('当前对话正在执行中，请等待完成或先点击「停止」')
    }
    let brainUserText = slashPlan.active && slashPlan.ok ? slashPlan.brainPrompt : clean
    if (slashPlan.active && slashPlan.ok && slashPlan.modifiers?.goal) {
      thread.asyncWorkers = true
      thread.autoContinueOnWakeup = true
      thread.unlimitedAutoWakeups = true
    }
    if (slashPlan.active && slashPlan.ok && slashPlan.modifiers?.skill && effectiveSkillHubRecaller) {
      try {
        const skillQ = slashPlan.modifiers.skillQuery || clean
        const recalled = await effectiveSkillHubRecaller({
          query: skillQ,
          goal: skillQ,
          requireDomainSignal: false,
          limit: 3
        })
        const block = recalled?.promptBlock || recalled?.context || ''
        if (block) {
          brainUserText = `${brainUserText}\n\n${block}`
        }
      } catch {
        // non-fatal when Skill Hub unavailable
      }
    }

    const alreadyPinned = isConcreteWorktreeSelector(thread.worktreeSelector)
    const incomingConcrete = isConcreteWorktreeSelector(worktreeSelector)
    if (incomingConcrete) {
      const nextSel = String(worktreeSelector).trim()
      if (nextSel !== thread.worktreeSelector) {
        thread.worktreeSelector = nextSel
        if (nextSel.startsWith('path:')) {
          thread.worktreePath = normalizeFsPath(nextSel.slice(5))
          thread.worktreeName = ''
        } else if (nextSel.startsWith('id:')) {
          const hit = (saSnap.worktrees || []).find((w) => w.id === nextSel.slice(3))
          thread.worktreePath = hit?.path || null
          thread.worktreeName = hit?.displayName || ''
        }
      }
    } else if (!alreadyPinned && worktreeSelector) {
      thread.worktreeSelector = worktreeSelector
    }

    if (brainId && SUPERVISOR_BRAINS.some((b) => b.id === brainId)) thread.brainId = brainId
    if (validatedHost) thread.targetHost = validatedHost
    else if (!thread.targetHost) thread.targetHost = getLocalHostId()
    thread.engine = 'freehand'
    if (entryConfirmed === true) {
      thread.autopilotConfirmedAt = Date.now()
      thread.unlimitedAutoWakeups = true
    }
    if (thread.messages.length === 0) {
      const cleanTitle = typeof title === 'string' ? title.trim() : ''
      thread.title = cleanTitle ? cleanTitle.slice(0, 64) : extractCleanThreadTitle(clean, { maxChars: 32 })
    }

    const supersededPending = pendingDispatches.get(thread.id) || null
    pendingDispatches.delete(thread.id)
    if (supersededPending?.pipelineOwnership) {
      cancelWavePipeline(thread, 'superseded_by_user_message', { ownership: supersededPending.pipelineOwnership })
    }
    let resolvedAttention = false
    for (let i = thread.messages.length - 1; i >= 0; i -= 1) {
      const prev = thread.messages[i]
      if (!resolvedAttention && prev?.role === 'assistant' && prev.attention && !prev.attention.answeredAt) {
        prev.attention.answeredAt = Date.now()
        prev.attention.answer = clean
        if (prev.status === 'awaiting_answer') prev.status = 'done'
        recordThreadEvent(thread.id, {
          turnId: prev.id,
          worktreePath: prev.worktreePath || thread.worktreePath || null,
          worktreeName: prev.worktreeName || thread.worktreeName || '',
          type: 'attention.answered',
          payload: { answer: clean.slice(0, 260) }
        })
        resolvedAttention = true
      }
      if (
        prev?.role === 'assistant' &&
        (prev.status === 'awaiting_dispatch' || (prev.dispatchApproval && !prev.dispatchApproval.resolvedAt))
      ) {
        if (prev.dispatchApproval && !prev.dispatchApproval.resolvedAt) {
          prev.dispatchApproval.resolvedAt = Date.now()
          prev.dispatchApproval.decision = 'superseded'
          prev.dispatchApproval.status = 'superseded'
        }
        if (prev.status === 'awaiting_dispatch') {
          prev.status = 'cancelled'
          prev.finishedAt = prev.finishedAt || Date.now()
        }
      }
    }

    const worktreeInfo = resolveWorktreeInfo(thread.worktreeSelector, clean, saSnap, {
      fallbackPath: thread.worktreePath,
      fallbackName: thread.worktreeName
    })
    if (worktreeInfo.path) {
      const canonicalSel = worktreeInfo.id
        ? `id:${worktreeInfo.id}`
        : isConcreteWorktreeSelector(worktreeInfo.selector)
          ? worktreeInfo.selector
          : `path:${worktreeInfo.path}`
      thread.worktreeSelector = canonicalSel
      thread.worktreePath = worktreeInfo.path
      thread.worktreeName = worktreeInfo.displayName || thread.worktreeName || ''
    }
    const now = Date.now()
    const liveFleetHosts = getFleetHosts()
    const hostMeta =
      thread.targetHost === 'auto'
        ? { id: 'auto', label: '机队自动选机' }
        : liveFleetHosts.find((h) => h.id === thread.targetHost) || liveFleetHosts[0]

    const userMsg = {
      id: `m_u_${now.toString(36)}`,
      role: 'user',
      content: clean,
      createdAt: now
    }
    const brain = SUPERVISOR_BRAINS.find((b) => b.id === thread.brainId) || SUPERVISOR_BRAINS[0]
    const assistantMsg = {
      id: `m_a_${(now + 1).toString(36)}`,
      role: 'assistant',
      status: 'thinking',
      engine: 'freehand',
      brainId: brain.id,
      brainLabel: brain.label,
      targetHost: thread.targetHost,
      targetHostLabel: hostMeta.label,
      worktreePath: worktreeInfo.path,
      worktreeName: worktreeInfo.displayName,
      intro: '',
      content: '',
      delegations: [],
      meter: null,
      diffStat: '',
      error: null,
      createdAt: now + 1,
      finishedAt: null
    }

    thread.messages.push(userMsg, assistantMsg)
    thread.updatedAt = now
    consecutiveWakeupsByThread.set(thread.id, 0)
    consecutiveFailedWakeupsByThread.set(thread.id, 0)
    threads = [thread, ...threads.filter((t) => t.id !== thread.id)]

    if (slashPlan.active && slashPlan.ok && slashPlan.controlAction === 'stop') {
      const turnRes = lifecycle.cancelTurn(thread.id)
      const jobsRes = asyncPlane.cancelAllJobs(thread.id)
      const stoppedJobs = Array.isArray(jobsRes?.cancelledIds) ? jobsRes.cancelledIds.length : 0
      const replyMd =
        stoppedJobs > 0 || turnRes?.cancelled
          ? `已立即停止本对话执行（取消主管回合：${turnRes?.cancelled ? '是' : '无运行中'}，停止后台 Worker：**${stoppedJobs}** 个）。`
          : '当前对话没有正在运行的主管回合或后台 Worker。'

      assistantMsg.status = 'done'
      assistantMsg.content = replyMd
      assistantMsg.finishedAt = Date.now()
      recordThreadEvent(thread.id, {
        turnId: assistantMsg.id,
        worktreePath: worktreeInfo.path,
        worktreeName: worktreeInfo.displayName,
        type: 'slash.resolved',
        payload: slashPlan.eventPayload
      })
      recordThreadEvent(thread.id, {
        turnId: assistantMsg.id,
        worktreePath: worktreeInfo.path,
        worktreeName: worktreeInfo.displayName,
        type: 'turn.finished',
        payload: { status: 'done', controlAction: 'stop' }
      })
      persistAndNotify()
      return { ok: true, threadId: thread.id, messageId: assistantMsg.id, controlAction: 'stop', snapshot: lifecycle.getSnapshot(thread.id) }
    }

    const startThisTurn = async () => {
      const ac = new AbortController()
      activeAborts.set(thread.id, ac)
      recordThreadEvent(thread.id, {
        turnId: assistantMsg.id,
        worktreePath: worktreeInfo.path,
        worktreeName: worktreeInfo.displayName,
        type: 'turn.started',
        payload: {
          userText: clean.slice(0, 400),
          brainId: thread.brainId,
          targetHost: thread.targetHost,
          mode: 'new'
        }
      })
      if (entryConfirmed === true) {
        recordThreadEvent(thread.id, {
          turnId: assistantMsg.id,
          worktreePath: worktreeInfo.path,
          worktreeName: worktreeInfo.displayName,
          type: 'autopilot.confirmed',
          payload: { confirmedAt: thread.autopilotConfirmedAt }
        })
      }
      if (slashPlan.active && slashPlan.ok) {
        recordThreadEvent(thread.id, {
          turnId: assistantMsg.id,
          worktreePath: worktreeInfo.path,
          worktreeName: worktreeInfo.displayName,
          type: 'slash.resolved',
          payload: slashPlan.eventPayload
        })
      }
      persistAndNotify()

      await turnExecutor.runTurnInBackground(thread, brainUserText, assistantMsg, {
        worktreeInfo,
        brainId: thread.brainId,
        targetHost: thread.targetHost,
        signal: ac.signal
      })
    }

    if (isThreadAsyncEnabled(thread)) {
      persistAndNotify()
      void enqueueThreadBrainTurn(thread.id, startThisTurn)
    } else {
      void startThisTurn()
    }

    return { ok: true, threadId: thread.id, messageId: assistantMsg.id, snapshot: lifecycle.getSnapshot(thread.id) }
  }

  async function confirmDispatch({ threadId, items = [], rememberRole = false } = {}) {
    const pending = pendingDispatches.get(threadId)
    if (!pending) {
      return { ok: false, error: '当前没有待确认的派发配队', snapshot: lifecycle.getSnapshot(threadId) }
    }
    pendingDispatches.delete(threadId)

    const liveSnap = superAgent?.getSnapshot?.() || { roster: [], policy: {} }
    const {
      approvedBashActions,
      roleBindingPatch,
      roleProfilePatch,
      lastImplementVendor,
      pairedReviewer
    } = applyApprovedDispatchOverrides({
      bashActions: pending.bashActions,
      approvalItems: pending.approvalItems,
      items,
      rememberRole,
      roster: liveSnap.roster || [],
      policy: liveSnap.policy || {},
      worktreeInfo: pending.worktreeInfo,
      experiencePath,
      playbookPath
    })
    if (lastImplementVendor) pending.assistantMsg._lastImplementVendor = lastImplementVendor
    if (pairedReviewer) pending.assistantMsg._pairedReviewer = pairedReviewer

    if (
      rememberRole &&
      superAgent?.updateRoutingPolicy &&
      (Object.keys(roleBindingPatch).length > 0 || Object.keys(roleProfilePatch).length > 0)
    ) {
      await superAgent
        .updateRoutingPolicy({ roleBindings: roleBindingPatch, roleProfiles: roleProfilePatch })
        .catch(() => {})
    }

    if (pending.assistantMsg.dispatchApproval) {
      pending.assistantMsg.dispatchApproval.resolvedAt = Date.now()
      pending.assistantMsg.dispatchApproval.decision = 'approved'
      pending.assistantMsg.dispatchApproval.status = 'approved'
    }
    pending.assistantMsg.status = 'delegating'
    if (pending.pipelineOwnership) {
      markAwaitingWaveRunning(pending.thread, { ownership: pending.pipelineOwnership })
    }
    pending.thread.updatedAt = Date.now()

    const startConfirmedTurn = async () => {
      const ac = new AbortController()
      activeAborts.set(pending.thread.id, ac)
      persistAndNotify()

      await turnExecutor.runTurnInBackground(pending.thread, pending.userText, pending.assistantMsg, {
        worktreeInfo: pending.worktreeInfo,
        brainId: pending.brainId,
        targetHost: pending.targetHost,
        signal: ac.signal,
        resumeState: {
          ...pending,
          approvedBashActions
        }
      })
    }

    if (isThreadAsyncEnabled(pending.thread)) {
      persistAndNotify()
      void enqueueThreadBrainTurn(pending.thread.id, startConfirmedTurn)
    } else {
      void startConfirmedTurn()
    }

    return { ok: true, threadId: pending.thread.id, snapshot: lifecycle.getSnapshot(pending.thread.id) }
  }

  function rejectDispatch({ threadId, reason = '' } = {}) {
    const pending = pendingDispatches.get(threadId)
    if (pending) pendingDispatches.delete(threadId)
    const th = (threadId ? threads.find((t) => t.id === threadId) : null) || threads[0]
    if (th && pending?.pipelineOwnership) {
      cancelWavePipeline(th, reason || 'dispatch_rejected', { ownership: pending.pipelineOwnership })
    } else if (th && !pending && th.wavePipeline?.status === 'running') {
      cancelWavePipeline(th, reason || 'dispatch_rejected')
    }
    if (th && Array.isArray(th.messages)) {
      for (let i = th.messages.length - 1; i >= 0; i -= 1) {
        const m = th.messages[i]
        if (m?.role === 'assistant' && (m.status === 'awaiting_dispatch' || (m.dispatchApproval && !m.dispatchApproval.resolvedAt))) {
          if (m.dispatchApproval) {
            m.dispatchApproval.resolvedAt = Date.now()
            m.dispatchApproval.decision = 'rejected'
            m.dispatchApproval.status = 'rejected'
          }
          m.status = 'cancelled'
          m.finishedAt = Date.now()
          m.content = reason ? `已取消派发：${reason}` : '已取消本次派发，可调整指令或配队后继续。'
          if (!m._turnCancelledEmitted) {
            m._turnCancelledEmitted = true
            recordThreadEvent(th.id, {
              turnId: m.id,
              worktreePath: m.worktreePath || th.worktreePath || null,
              worktreeName: m.worktreeName || th.worktreeName || '',
              type: 'turn.cancelled',
              payload: { status: 'cancelled', reason: reason || 'dispatch_rejected' }
            })
          }
          break
        }
      }
      th.updatedAt = Date.now()
      persistAndNotify()
    }
    return { ok: true, threadId: th?.id || threadId, snapshot: lifecycle.getSnapshot(th?.id || threadId) }
  }

  const confirmSwarmPlan = createSwarmPlanConfirmer({ getThreads: () => threads, setThreads: (next) => { threads = next }, getSnapshot: (tid) => lifecycle.getSnapshot(tid), pickBrain: (id) => SUPERVISOR_BRAINS.find((b) => b.id === id) || SUPERVISOR_BRAINS[0], getDispatchAutoWave: () => turnExecutor.dispatchAutoWave, dirname: path.dirname, activeAborts, buildPlannerWorkerBrief, handlePlannerJobCompletion, recordThreadEvent, persistAndNotify, sendMessage })
  const tidyHandlers = createThreadTidyHandlers({ getThreads: () => threads, setThreads: (next) => { threads = next }, getSnapshot: (tid) => lifecycle.getSnapshot(tid), getPolicy: () => superAgent.getSnapshot?.()?.policy || {}, activeAborts, activeJobs, recordThreadEvent, persistAndNotify })

  async function distillExperience() {
    const res = await distillRoutingPlaybookWithLocalQwen({
      ledgerPath: experiencePath,
      playbookPath,
      fetchImpl
    })
    emitSnapshot()
    return { ...res, snapshot: lifecycle.getSnapshot() }
  }

  async function promoteRule(ruleId, { syncToMemfw = true } = {}) {
    const res = promoteRoutingRule(ruleId, { playbookPath, promotedBy: 'human' })
    let memfwSync = { ok: false, skipped: true }
    if (res?.ok && syncToMemfw && res.rule && !res.rule.memfwId) {
      try {
        const r = res.rule
        const scopeLabel = r.scope === 'project' ? r.repo : 'global'
        const combo = [r.agentId, r.model, r.effort && r.effort !== 'auto' ? `effort=${r.effort}` : null, r.context && r.context !== 'auto' ? `ctx=${r.context}` : null]
          .filter(Boolean)
          .join(' / ')
        const title = `[FuguNano 编排规则] ${scopeLabel}/${r.role}: ${r.agentId}${r.model ? `/${r.model}` : ''}`
        const body = [
          `作用域: ${scopeLabel}`,
          `角色: ${r.role}`,
          `已晋升组合 (Trusted): ${combo}`,
          `已验证命中: ${r.verifiedHits || 0} 次`,
          `晋升依据: ${r.reason || '人工确认晋升'}`,
          res.supersededIds?.length ? `已自动替代旧规则: ${res.supersededIds.join(', ')}` : null
        ]
          .filter(Boolean)
          .join('\n')
        const prevSynced = (res.supersededRules || []).find((x) => x?.memfwId && x.memfwId !== 'synced')
        let saved = null
        let mode = 'add'
        if (prevSynced?.memfwId && typeof bridge.supersede === 'function') {
          const supRes = await bridge.supersede({
            memoryId: prevSynced.memfwId,
            title,
            body,
            vaultRoot: memfwVaultRoot,
            dryRun: false
          })
          if (supRes?.ok) {
            saved = supRes
            mode = 'supersede'
          }
        }
        if (!saved) {
          saved = await bridge.add({
            title,
            body,
            type: 'decision',
            epistemic: 'judgment',
            scope: r.role || 'routing',
            source: 'fugunano_rule_promote',
            vaultRoot: memfwVaultRoot,
            dryRun: false
          })
        }
        if (saved?.ok) {
          memfw.invalidateMemfwHealth()
          markRuleMemfwSynced(r.id, saved.id || 'synced', { playbookPath })
          memfwSync = {
            ok: true,
            mode,
            id: saved.id || null,
            supersededMemoryId: mode === 'supersede' ? prevSynced.memfwId : null,
            title: saved.title
          }
        } else {
          memfwSync = { ok: false, error: saved?.error || 'memfw 写入跳过' }
        }
      } catch (err) {
        memfwSync = { ok: false, error: String(err?.message || err) }
      }
    }
    emitSnapshot()
    return { ...res, memfwSync, snapshot: lifecycle.getSnapshot() }
  }

  function rejectRule(ruleId) {
    const res = rejectRoutingRule(ruleId, { playbookPath })
    emitSnapshot()
    return { ...res, snapshot: lifecycle.getSnapshot() }
  }

  function exportDataset() {
    const res = exportDecisionTrainingDataset({ ledgerPath: experiencePath, outPath: datasetPath })
    return { ...res, snapshot: lifecycle.getSnapshot() }
  }

  async function probeDecisionModel() {
    const saSnap = superAgent?.getSnapshot?.() || { roster: [], policy: {} }
    const policy = saSnap.policy || {}
    const res = await decisionProber({
      backend: policy.decisionBackend || 'local-bandit',
      endpoint: policy.decisionEndpoint || '',
      model: policy.decisionModel || undefined,
      confidenceThreshold: policy.decisionConfidenceThreshold,
      roster: saSnap.roster || [],
      fetchImpl
    })
    return { ...res, snapshot: lifecycle.getSnapshot() }
  }

  function stop() {
    stopped = true
    deltaCoalescer.stop()
    if (externalSyncTimer) {
      clearInterval(externalSyncTimer)
      externalSyncTimer = null
    }
    for (const ac of activeAborts.values()) {
      try {
        ac.abort()
      } catch {
        // ignore
      }
    }
    activeAborts.clear()
    for (const job of activeJobs.values()) {
      try {
        job.status = 'cancelled'
        job.abortController.abort()
      } catch {
        // ignore
      }
    }
    eventScheduler.stop()
    activeJobs.clear()
    flushPersist()
  }

  const refinerAndBoardHandlers = createPromptRefinerAndBoardHandlers({
    getThreads: () => threads,
    ensureDefaultThread: lifecycle.ensureDefaultThread,
    superAgent,
    resolveWorktreeInfo,
    threadsBaseDir
  })

  function resolveInterruptThreadId(threadId) {
    if (typeof threadId === 'string' && threadId.trim()) return threadId.trim()
    return threads[0]?.id || lifecycle.ensureDefaultThread().id
  }

  function listInterrupts({ threadId = null, status = null, nowMs } = {}) {
    return listThreadInterrupts({
      threadId: resolveInterruptThreadId(threadId),
      threadsBaseDir,
      status,
      ...(nowMs !== undefined ? { nowMs } : {})
    })
  }

  function resolveInterrupt({ threadId = null, interruptId = '', answer = '', resolvedBy = 'human', note = '', nowMs } = {}) {
    const tid = resolveInterruptThreadId(threadId)
    const res = resolveInterruptRecord({
      threadId: tid,
      threadsBaseDir,
      interruptId,
      answer,
      resolvedBy,
      note,
      ...(nowMs !== undefined ? { nowMs } : {})
    })
    if (res.ok && !res.alreadyResolved && res.interrupt) {
      recordThreadEvent(tid, {
        turnId: res.interrupt.turnId || null,
        type: 'interrupt.resolved',
        payload: {
          interruptId: res.interrupt.id,
          kind: res.interrupt.kind,
          status: res.interrupt.status,
          resolvedBy: res.interrupt.resolvedBy,
          jobId: res.interrupt.jobId || null
        }
      })
      emitSnapshot()
    }
    return res
  }

  async function consultAdvisor({
    threadId = null,
    question = '',
    context = '',
    jobId = null,
    turnId = null,
    confidenceThreshold,
    advisorImpl: callAdvisorImpl = null,
    autoEscalateInterrupt = true,
    resumePayload = null,
    ttlMs,
    nowMs
  } = {}) {
    const tid = resolveInterruptThreadId(threadId)
    const res = await consultAdvisorHelper({
      threadId: tid,
      threadsBaseDir,
      question,
      context,
      jobId,
      turnId,
      ...(confidenceThreshold !== undefined ? { confidenceThreshold } : {}),
      advisorImpl: callAdvisorImpl || advisorImpl || null,
      autoEscalateInterrupt,
      resumePayload,
      ...(ttlMs !== undefined ? { ttlMs } : {}),
      ...(nowMs !== undefined ? { nowMs } : {})
    })
    if (res.ok && res.interruptId) {
      recordThreadEvent(tid, {
        turnId: res.interrupt?.turnId || turnId || null,
        type: 'interrupt.created',
        payload: {
          interruptId: res.interruptId,
          kind: res.interrupt?.kind || 'advisor_escalation',
          jobId: res.interrupt?.jobId || jobId || null,
          confidence: res.confidence,
          escalateToHuman: res.escalateToHuman,
          blackboardIncluded: res.blackboardIncluded
        }
      })
      emitSnapshot()
    }
    return res
  }

  async function queryEventIndex(params = {}) {
    const rawTypes = Array.isArray(params?.types)
      ? params.types
      : typeof params?.types === 'string' && params.types.trim()
        ? params.types.split(',')
        : []
    const types = rawTypes
      .map((t) => String(t || '').trim())
      .filter(Boolean)
      .slice(0, 32)

    const worktreePath =
      typeof params?.worktreePath === 'string' && params.worktreePath.trim()
        ? params.worktreePath.trim().slice(0, 512)
        : null
    const repoQuery =
      typeof params?.repoQuery === 'string' && params.repoQuery.trim()
        ? params.repoQuery.trim().slice(0, 160)
        : null
    const agentId =
      typeof params?.agentId === 'string' && params.agentId.trim()
        ? params.agentId.trim().slice(0, 80)
        : null
    const threadId =
      typeof params?.threadId === 'string' && params.threadId.trim()
        ? params.threadId.trim().slice(0, 128)
        : null

    let sinceTs = null
    if (params?.sinceTs !== undefined && params?.sinceTs !== null && params?.sinceTs !== '' && Number.isFinite(Number(params.sinceTs))) {
      sinceTs = Number(params.sinceTs)
    } else if (
      params?.sinceHours !== undefined &&
      params?.sinceHours !== null &&
      params?.sinceHours !== '' &&
      Number.isFinite(Number(params.sinceHours)) &&
      Number(params.sinceHours) > 0
    ) {
      sinceTs = Date.now() - Math.round(Number(params.sinceHours) * 3600 * 1000)
    }

    const untilTs =
      params?.untilTs !== undefined && params?.untilTs !== null && params?.untilTs !== '' && Number.isFinite(Number(params.untilTs))
        ? Number(params.untilTs)
        : null

    const rawLimit = Number(params?.limit)
    const limit = Number.isFinite(rawLimit) ? Math.min(200, Math.max(1, Math.floor(rawLimit))) : 50
    const persist = params?.persist !== false

    return await queryCrossThreadEventsAsync({
      threadsBaseDir,
      types: types.length > 0 ? types : null,
      worktreePath,
      repoQuery,
      agentId,
      threadId,
      sinceTs,
      untilTs,
      limit,
      persist
    })
  }

  return {
    getSnapshot: lifecycle.getSnapshot,
    listSlashCommands: lifecycle.listSlashCommands,
    makeNewThread: lifecycle.makeNewThread,
    probeFleet: lifecycle.probeFleet,
    sendMessage,
    ...refinerAndBoardHandlers,
    listInterrupts,
    resolveInterrupt,
    consultAdvisor,
    answerAttention: lifecycle.answerAttention,
    dismissAttention: lifecycle.dismissAttention,
    confirmDispatch,
    rejectDispatch,
    confirmSwarmPlan,
    ...tidyHandlers,
    distillExperience,
    promoteRule,
    rejectRule,
    exportDataset,
    probeDecisionModel,
    markReviewed: lifecycle.markReviewed,
    renameThread: lifecycle.renameThread,
    retryLastTurn: lifecycle.retryLastTurn,
    extendTurnTimeout: lifecycle.extendTurnTimeout,
    cancelTurn: lifecycle.cancelTurn,
    cancelJob: asyncPlane.cancelJob,
    cancelAllJobs: asyncPlane.cancelAllJobs,
    extendJob: asyncPlane.extendJob,
    setThreadPrefs: lifecycle.setThreadPrefs,
    readStepDetail: lifecycle.readStepDetail,
    searchStepLogs: lifecycle.searchStepLogs,
    deleteThread: lifecycle.deleteThread,
    readMemory: lifecycle.readMemory,
    writeMemory: lifecycle.writeMemory,
    clearMemory: lifecycle.clearMemory,
    readEvents: lifecycle.readEvents,
    queryEventIndex,
    listThreadScratch: lifecycle.listThreadScratch,
    readThreadScratchFile: lifecycle.readThreadScratchFile,
    deleteThreadScratchItem: lifecycle.deleteThreadScratchItem,
    getMemfwHealthInfo: memfw.getMemfwHealthInfo,
    searchMemfw: memfw.searchMemfw,
    showMemfw: memfw.showMemfw,
    saveToMemfw: memfw.saveToMemfw,
    proposeMemfw: memfw.proposeMemfw,
    confirmMemfwProposal: memfw.confirmMemfwProposal,
    dismissMemfwProposal: memfw.dismissMemfwProposal,
    undoMemfwProposalItem: memfw.undoMemfwProposalItem,
    listCrossAppConversations: memfw.listCrossAppConversations,
    handoffFromMemfw: memfw.handoffFromMemfw,
    findThreadForWorkspace: lifecycle.findThreadForWorkspace,
    syncExternalThreadsFromDisk: lifecycle.syncExternalThreadsFromDisk,
    stop
  }
}
