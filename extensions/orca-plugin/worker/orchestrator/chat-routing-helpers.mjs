/**
 * orchestrator/chat-routing-helpers.mjs — Thin compatibility barrel + Delta Coalescer (v12.0)
 *
 * Re-exports modular orchestrator helpers split into:
 *   - ./git-evidence.mjs
 *   - ./brain-transport.mjs
 *   - ./dispatch-planner.mjs
 *   - ./wakeup-supervision.mjs
 *
 * Keeps `createDeltaCoalescer` directly here so existing transport/throttle contracts remain intact.
 */

export {
  diffChangedFiles,
  extractCandidateRepoPaths,
  isWorkbenchArtifactPath,
  mergeChangedFileLists,
  readBestDiskEvidence,
  readGitChangedFiles,
  readGitCommittedChangedFiles,
  readGitDiffStat,
  readGitHead,
  sliceReportExcerpt
} from './git-evidence.mjs'

export {
  callSupervisorBrain,
  readOpenAiSseStream
} from './brain-transport.mjs'

export {
  USER_AGENT_MENTION_PATTERNS,
  analyzeParallelBatchPlan,
  applyApprovedDispatchOverrides,
  applyWorkerMetaToPill,
  buildHiddenWorkerHandoff,
  createPromptRefinerAndBoardHandlers,
  evaluateBatchDispatchActions,
  extractExplicitDispatchHint,
  extractReviewVerdict,
  formatHiddenHandoffBlock,
  handleWorkerStickyAndCooldown,
  invalidateStickySessionRoute,
  isDestructiveOrBlockingCommand,
  isQuotaDepletionError,
  lookupRosterEntry,
  matchUserExplicitAgent,
  recordHiddenWorkerHandoff,
  redactHandoffText,
  resolveInitialWorkerPillIdentity,
  resolveReviewWorkerVerdict,
  resolveSubstantiveTaskGoal,
  resolveUnifiedWorkerDispatch,
  resolveWorktreeInfo,
  shellQuote
} from './dispatch-planner.mjs'

export {
  FREEHAND_ORCHESTRATE_COMMANDS,
  buildAsyncWakeupPromptAndFact,
  buildAutoWakeupBreakerMessage,
  buildEndOfRunManifestBlock,
  buildGroundingExecutionFacts,
  buildReadOnlyWakeupGuardLine,
  buildThreadSummary,
  buildThreadsOverview,
  collectGroundingFacts,
  detectVerifiedTestPass,
  discoverFreehandSlashCommands,
  emitWorkerProgressEvents,
  findUnansweredAttention,
  formatAwaitingDispatchSummary,
  markThreadInProgressMessagesCancelled,
  mergeLivePillTraces,
  persistFailedStepLogFallback,
  prepareWorkerBlackboardContext,
  publishWorkerBlackboardCompletion,
  publishWorkerBlackboardFailover,
  resolveChatSlashPreflight,
  resolveFreehandSlashPreflight,
  runWakeupSupervisionCheck,
  scanLiveMetaLogTraces
} from './wakeup-supervision.mjs'

export function createDeltaCoalescer({
  onDelta = null,
  isStopped = () => false,
  streamMinGapMs = 140,
  otherMinGapMs = 220
} = {}) {
  const lastAtByChannel = new Map()
  const pendingByChannel = new Map()

  const deliver = (channel, payload) => {
    if (isStopped() || typeof onDelta !== 'function' || !payload) return
    const now = Date.now()
    lastAtByChannel.set(channel, now)
    if (lastAtByChannel.size > 128) {
      for (const [k, ts] of lastAtByChannel.entries()) {
        if (now - ts > 60_000 && !pendingByChannel.has(k)) lastAtByChannel.delete(k)
      }
    }
    try {
      onDelta(payload)
    } catch {
      // ignore
    }
  }

  const emit = (payload, { force = false } = {}) => {
    if (isStopped() || typeof onDelta !== 'function' || !payload) return
    const channel = `${payload.type || 'delta'}:${payload.threadId || ''}:${payload.msgId || ''}:${payload.pillKey || ''}`
    const minGapMs = payload.type === 'stream' ? streamMinGapMs : otherMinGapMs
    const now = Date.now()
    const prevAt = lastAtByChannel.get(channel) || 0
    const elapsed = now - prevAt

    if (force || (elapsed >= minGapMs && !pendingByChannel.has(channel))) {
      const pending = pendingByChannel.get(channel)
      if (pending) {
        if (pending.timer) clearTimeout(pending.timer)
        pendingByChannel.delete(channel)
      }
      deliver(channel, payload)
      return
    }

    const existing = pendingByChannel.get(channel)
    if (existing) {
      existing.payload = payload
      return
    }
    const waitMs = Math.max(10, minGapMs - Math.max(0, elapsed))
    const entry = { payload, timer: null }
    entry.timer = setTimeout(() => {
      const cur = pendingByChannel.get(channel)
      if (!cur) return
      pendingByChannel.delete(channel)
      deliver(channel, cur.payload)
    }, waitMs)
    entry.timer.unref?.()
    pendingByChannel.set(channel, entry)
  }

  const stop = () => {
    for (const pending of pendingByChannel.values()) {
      if (pending?.timer) clearTimeout(pending.timer)
    }
    pendingByChannel.clear()
  }

  return { emit, stop, pendingCount: () => pendingByChannel.size }
}

