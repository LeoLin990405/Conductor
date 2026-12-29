/**
 * orchestrator/turn-context-builder.mjs — Pre-Turn Context Assembly & Prefix Telemetry (v12.2)
 *
 * Extracted from `turn-executor.mjs`:
 *   - Security audit event forwarding (`forwardSecurityAuditEvents`)
 *   - Per-thread Content-Addressed Prefix Ledger setup & telemetry (`ensureThreadPrefixLedger`,
 *     `buildTurnPrefixTelemetrySnapshot`, `createTurnPrefixTracker`)
 *   - Turn meter updater (`createTurnMeterUpdater`)
 *   - Pre-turn context assembly (`assembleTurnContext`): workspace brief, Sigma delayed memory gate
 *     & memfw recall, Skill Hub recall + security audit forwarding, Domain Harness Profile +
 *     security audit forwarding, durable event checkpoint, live jobs block, and initial meter attachment
 */

import fs from 'node:fs'
import path from 'node:path'

import { formatInheritedHandoffsBlock } from './thread-consolidation.mjs'
import {
  classifyDomainKind,
  classifyGoalIntent,
  classifyGrillNeed
} from '../decision/index.mjs'
import {
  buildActiveSkillsHarnessContext,
  buildHarnessProfilePromptBlock,
  decideMemoryRecallPlan,
  entryMatchesBlackboardWorktreeScope,
  readSessionBlackboard,
  recallUnifiedSkills,
  recordCompactionEvent,
  sanitizeSecurityAuditEvent
} from '../knowledge/index.mjs'
import {
  backfillThreadEventsIfNeeded,
  buildEventCheckpointContext
} from './chat-store.mjs'
import {
  compactFreehandLoopMessages,
  formatMeter,
  readThreadMemoryFile
} from './freehand-runtime.mjs'
import {
  computeMessagesPrefixSha256,
  createPrefixLedgerState,
  summarizePrefixLedgerTelemetry
} from './prefix-ledger.mjs'
import { reconcileThreadOrcaSessions } from './orca-session-reconciler.mjs'
import {
  autoSeedGoalBacklog,
  formatMetaBacklogL0Summary,
  loadMetaBacklog
} from './meta-backlog-store.mjs'
import {
  loadCraqContextStore,
  renderThreeTierContextManifest,
  writeCraqManifestFile
} from './craq-context-store.mjs'
import { readGitHead } from './git-evidence.mjs'
import {
  buildGrillInterviewPrompt,
  sanitizePonytailLevel,
  shouldAutoGrillGoal
} from './engineering-playbooks.mjs'

const BLACKBOARD_L1_KIND_RANK = Object.freeze({
  env_fact: 0,
  claim_lock: 1,
  plan_node: 2,
  repo_fact: 3,
  finding: 4
})

function normalizeBoardFsPath(p) {
  const trimmed = String(p || '').trim()
  if (!trimmed) return ''
  const isAbs = trimmed.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(trimmed)
  const normalized = isAbs ? path.resolve(trimmed).replace(/\\/g, '/') : trimmed.replace(/\\/g, '/')
  return normalized.length > 1 ? normalized.replace(/\/+$/, '') : normalized
}

function normalizeWorktreeScopePath(p) {
  const trimmed = String(p || '').trim()
  if (!trimmed) return ''
  const resolved = path.resolve(trimmed).replace(/\\/g, '/')
  return resolved.length > 1 ? resolved.replace(/\/+$/, '') : resolved
}

function isAbsoluteBoardPath(p) {
  return p.startsWith('/') || /^[a-zA-Z]:\//.test(p)
}

function formatBlackboardL1Line(entry, targetWt) {
  const paths = Array.isArray(entry?.paths) ? entry.paths : []
  const displayPaths = []
  for (const rawP of paths) {
    const p = normalizeBoardFsPath(rawP)
    if (!p) continue
    if (targetWt && isAbsoluteBoardPath(p)) {
      if (p === targetWt) displayPaths.push('.')
      else if (p.startsWith(`${targetWt}/`)) displayPaths.push(p.slice(targetWt.length + 1))
      continue
    }
    displayPaths.push(p)
    if (displayPaths.length >= 2) break
  }
  const pathHint = displayPaths.length > 0 ? ` [${displayPaths.slice(0, 2).join(', ')}]` : ''
  const statusTag = entry.status === 'stale' ? '[stale]' : ''
  const summary = String(entry.summary || entry.key || '').replace(/\s+/g, ' ').trim().slice(0, 180)
  return `- ${statusTag}[${entry.kind}] ${entry.key}${pathHint}: ${summary}`
}

/**
 * Compile a repo-scoped, prompt-cache-stable L1 brief from the thread's session blackboard.
 * Strictly fail-open: returns '' if blackboard is missing, corrupt, or has no in-scope entries.
 */
export function buildScopedBlackboardL1Brief({
  threadId,
  baseDir,
  worktreePath = '',
  level = 'L1',
  maxChars = 900
} = {}) {
  try {
    void level
    if (!threadId) return ''
    const board = readSessionBlackboard(threadId, { baseDir })
    const rawEntries = Array.isArray(board?.entries) ? board.entries : []
    if (rawEntries.length === 0) return ''

    const targetWt = normalizeWorktreeScopePath(worktreePath)
    const scoped = rawEntries.filter(
      (e) => e && e.status !== 'resolved' && entryMatchesBlackboardWorktreeScope(e, targetWt)
    )
    if (scoped.length === 0) return ''

    // Canonical deterministic ordering: active before stale, kind rank asc, key asc
    scoped.sort((a, b) => {
      const sa = a.status === 'active' ? 0 : 1
      const sb = b.status === 'active' ? 0 : 1
      if (sa !== sb) return sa - sb
      const ka = BLACKBOARD_L1_KIND_RANK[a.kind] ?? 9
      const kb = BLACKBOARD_L1_KIND_RANK[b.kind] ?? 9
      if (ka !== kb) return ka - kb
      return String(a.key || '').localeCompare(String(b.key || ''))
    })

    const budget = Math.max(80, Number.isFinite(Number(maxChars)) ? Math.floor(Number(maxChars)) : 900)
    const outLines = []
    let len = 0
    for (const entry of scoped) {
      const line = formatBlackboardL1Line(entry, targetWt)
      const cost = (outLines.length > 0 ? 1 : 0) + line.length
      if (len + cost > budget) {
        if (outLines.length === 0 && budget >= 24) {
          outLines.push(`${line.slice(0, budget - 1).trimEnd()}…`)
        }
        break
      }
      outLines.push(line)
      len += cost
    }
    return outLines.join('\n').slice(0, budget)
  } catch {
    return ''
  }
}

const NEGATED_DISPATCH_RE =
  /(?:未|没|没有|并未|尚未|不|无需|暂不|不会|不再|切勿|严禁|禁止)\s*(?:\*{0,2}|`{0,1})\s*(?:自动|并行|同步|异步)?(?:派发|派出|分派|启动)/i

const GHOST_DISPATCH_PATTERNS = Object.freeze([
  /已(?:经)?(?:并行|同步|异步)?派发(?:了)?[\s\S]{0,24}(?:切片|worker|子任务|代理|任务|调研|架构|实现|审查|排障|后台)/i,
  /已(?:经)?(?:在后台|并行|同步|异步)?(?:启动|派出|分派)(?:了)?[\s\S]{0,18}(?:worker|切片|子任务|代理|后台任务)/i,
  /(?:均在|都在|已在|正在)后台(?:跑|运行|执行)[\s\S]{0,40}(?:自动唤醒|汇总汇报|完成后)/i,
  /\b(?:dispatched|launched|spawned)\s+(?:(?:\d+|two|three|four|five)\s+)?(?:(?:parallel|background|async|read-only)\s+)*(?:workers?|slices?|tasks?|agents?)\b/i
])

/**
 * Deterministic Anti-Ghost-Dispatch detector: catches when the brain claims in a plain `reply`
 * that it dispatched background workers/slices while `workerCalls === 0 && fleetCalls === 0`.
 * Carefully ignores negated statements like "我没有自动派发 build worker".
 */
export function detectGhostDispatchReply(
  replyText,
  { workerCalls = 0, fleetCalls = 0, delegationsCount = 0 } = {}
) {
  if (Number(workerCalls) > 0 || Number(fleetCalls) > 0 || Number(delegationsCount) > 0) {
    return { isGhost: false, matchedPhrase: '' }
  }
  const text = String(replyText || '').trim()
  if (!text) return { isGhost: false, matchedPhrase: '' }
  for (const re of GHOST_DISPATCH_PATTERNS) {
    const m = text.match(re)
    if (!m) continue
    const idx = m.index ?? 0
    const prefixWindow = text.slice(Math.max(0, idx - 16), idx + m[0].length)
    if (NEGATED_DISPATCH_RE.test(prefixWindow)) continue
    return { isGhost: true, matchedPhrase: m[0].replace(/\s+/g, ' ').trim().slice(0, 60) }
  }
  return { isGhost: false, matchedPhrase: '' }
}

export function formatHistoryMessageForBrain(msg) {
  const raw = String(msg?.content || '').slice(0, 1200)
  if (msg?.role !== 'assistant') return raw
  const delegations = Array.isArray(msg?.delegations) ? msg.delegations : []
  const delCount = delegations.length
  if (msg?.hostDispatchReceipt === true || (delCount > 0 && /^已(?:经)?(?:并行)?派发/.test(raw.trim()))) {
    const summary = delegations
      .slice(0, 6)
      .map((d) => `${d.title || d.key}(${d.agentLabel || d.agentId || 'worker'}:${d.status || 'done'})`)
      .join('、')
    return `[宿主工具记录：该轮已通过工具真实启动 ${delCount} 个后台任务（${summary || '已记录'}）。新轮次如需派发必须直接调用 dispatch_batch/dispatch_worker 工具，严禁仅在回复里口头声称已派发。]`
  }
  if (delCount <= 0) return raw
  return `[历史工具注记：该轮先通过 dispatch_batch/dispatch_worker 实际派发了 ${delCount} 个任务，再输出如下回复；新轮次如需派发必须先调用工具，严禁只模仿回复文案]\n${raw}`
}

/**
 * Deterministic host-rendered dispatch receipt for `async_dispatched` turns (Pillar 1):
 * eliminates the redundant Step-2 brain call and guarantees 1:1 ground truth between
 * the visible receipt and actually spawned background jobs.
 */
export function buildHostAsyncDispatchReceipt({ assistantMsg, batchRes = null } = {}) {
  const delegations = Array.isArray(assistantMsg?.delegations) ? assistantMsg.delegations : []
  const spawnedIds = new Set(Array.isArray(batchRes?.spawnedJobIds) ? batchRes.spawnedJobIds : [])
  const active = delegations.filter(
    (d) => d && ((d.jobId && spawnedIds.has(d.jobId)) || (d.async && d.status === 'working'))
  )
  const items = active.length > 0 ? active : delegations.slice(-Math.max(1, Number(batchRes?.expectedCount || 1)))
  const count = items.length
  const hasBarrier = Boolean(batchRes?.barrierId)
  const wakeLabel = hasBarrier ? '全部完成后汇总唤醒' : '各切片先完成先汇报'
  const header =
    count > 1
      ? `已并行启动 **${count} 个后台切片**（${wakeLabel}）：`
      : `已启动 **1 个后台任务**（完成后自动唤醒汇报）：`
  const lines = [header, '']
  items.forEach((d, idx) => {
    const who = [d.agentLabel || d.agentId || 'auto', d.modelUsed || ''].filter(Boolean).join(' / ')
    const modeTag = [d.workerRole || d.role || '', d.execMode || ''].filter(Boolean).join(' · ')
    const outFile = d.outputFilePath ? ` → \`${d.outputFilePath.split('/').pop()}\`` : ''
    lines.push(`${idx + 1}. **${d.title || d.key}**（${who}${modeTag ? `，${modeTag}` : ''}）${outFile}`)
  })
  const preFailed = Array.isArray(batchRes?.preSpawnFailures) ? batchRes.preSpawnFailures : []
  if (preFailed.length > 0) {
    lines.push('')
    lines.push(`> ⚠️ 另有 ${preFailed.length} 个切片启动前失败，未进入后台队列。`)
  }
  lines.push('')
  lines.push('可在右侧任务台查看实时轨迹与日志，无需手动轮询。')
  return lines.join('\n')
}

export function buildGhostDispatchCorrectionPrompt(matchedPhrase, nextMeter) {
  return `[GHOST_DISPATCH_REJECTED] 你刚才在 reply 中声称「${matchedPhrase || '已派发后台任务'}」，但本轮实际 workerCalls=0、fleetCalls=0，没有任何 Worker 被真实启动！严禁在 reply 里假装已派发。请立刻调用 dispatch_batch / dispatch_worker 工具（或输出对应 JSON）执行派发；如果确实无需派发，请直接回答内容且不要声称已派发。\n\n${nextMeter}`
}

/**
 * Evaluate Anti-Ghost-Dispatch Gate for a candidate reply; returns `'allow' | 'retry' | 'abort'`.
 * Keeps turn-executor.mjs concise while enforcing deterministic retry & fail-closed behavior.
 */
export function enforceGhostDispatchGate({
  finalContent,
  raw,
  step,
  maxSteps,
  turnState,
  assistantMsg,
  thread,
  worktreeInfo,
  brain,
  loopMessages,
  updateMeter,
  recordThreadEvent,
  persistAndNotify
}) {
  const ghostCheck = detectGhostDispatchReply(finalContent, {
    workerCalls: turnState.workerCalls,
    fleetCalls: turnState.fleetCalls,
    delegationsCount: (assistantMsg.delegations || []).length
  })
  if (!ghostCheck.isGhost) return 'allow'
  recordThreadEvent(thread.id, {
    turnId: assistantMsg.id,
    worktreePath: worktreeInfo.path,
    worktreeName: worktreeInfo.displayName,
    type: 'step.ghost_dispatch_blocked',
    payload: {
      step,
      retryCount: turnState.ghostRetries + 1,
      matchedPhrase: ghostCheck.matchedPhrase,
      preview: finalContent.slice(0, 180)
    }
  })
  if (turnState.ghostRetries < 2 && step < maxSteps) {
    turnState.ghostRetries += 1
    assistantMsg.intro = '检测到主管口头假派发（未实际调用 dispatch_batch），正在强制重试真实派发…'
    loopMessages.push({ role: 'assistant', content: raw || finalContent })
    loopMessages.push({
      role: 'user',
      content: buildGhostDispatchCorrectionPrompt(ghostCheck.matchedPhrase, updateMeter(step + 1))
    })
    persistAndNotify()
    return 'retry'
  }
  assistantMsg.status = 'error'
  assistantMsg.error =
    '主管模型连续声称已派发但未实际调用 dispatch_worker/dispatch_batch，已拦截假派发并停止本轮，请点击「从头重跑」或切换主管模型。'
  assistantMsg.content = ''
  assistantMsg.brainLabel = brain.label
  assistantMsg.finishedAt = Date.now()
  updateMeter(step)
  recordThreadEvent(thread.id, {
    turnId: assistantMsg.id,
    worktreePath: worktreeInfo.path,
    worktreeName: worktreeInfo.displayName,
    type: 'turn.failed',
    payload: {
      stepCount: step,
      workerCalls: 0,
      reason: 'ghost_dispatch_exhausted',
      matchedPhrase: ghostCheck.matchedPhrase
    }
  })
  thread.updatedAt = Date.now()
  persistAndNotify()
  return 'abort'
}

export function finalizeHostAsyncDispatchTurn({
  assistantMsg,
  batchRes,
  brain,
  step,
  turnState,
  thread,
  worktreeInfo,
  prefixTracker,
  updateMeter,
  recordThreadEvent,
  persistAndNotify
}) {
  assistantMsg.content = buildHostAsyncDispatchReceipt({ assistantMsg, batchRes })
  assistantMsg.hostDispatchReceipt = true
  assistantMsg.status = 'done'
  assistantMsg.brainLabel = brain.label
  assistantMsg.finishedAt = Date.now()
  updateMeter(step)
  recordThreadEvent(thread.id, {
    turnId: assistantMsg.id,
    worktreePath: worktreeInfo.path,
    worktreeName: worktreeInfo.displayName,
    type: 'turn.completed',
    payload: {
      status: 'done',
      stepCount: step,
      workerCalls: turnState.workerCalls,
      hostDispatchReceipt: true,
      spawnedJobIds: batchRes?.spawnedJobIds || [],
      contentPreview: assistantMsg.content.slice(0, 320),
      ...prefixTracker.buildTurnPrefixTelemetry()
    }
  })
  thread.updatedAt = Date.now()
  persistAndNotify()
}

export function forwardSecurityAuditEvents({
  events,
  fallbackType,
  threadId,
  turnId,
  worktreeInfo,
  recordThreadEvent
}) {
  if (!Array.isArray(events) || events.length === 0) return
  for (const rawEv of events) {
    const sanitized = sanitizeSecurityAuditEvent(rawEv)
    if (!sanitized) continue
    recordThreadEvent(threadId, {
      turnId,
      worktreePath: worktreeInfo.path,
      worktreeName: worktreeInfo.displayName,
      type: sanitized.type || fallbackType,
      payload: sanitized
    })
  }
}

export function ensureThreadPrefixLedger(thread, { resetForFreshTurn = false } = {}) {
  let prefixLedger = thread._prefixLedger
  if (!prefixLedger || typeof prefixLedger !== 'object') {
    prefixLedger = createPrefixLedgerState()
    Object.defineProperty(thread, '_prefixLedger', {
      value: prefixLedger,
      writable: true,
      enumerable: false,
      configurable: true
    })
  }
  if (resetForFreshTurn) {
    prefixLedger.frozenIndices = []
    prefixLedger.lastPrefixLength = 0
    prefixLedger.prefixSha256 = null
    prefixLedger.lastTurnPrefixMutated = false
    prefixLedger.lastTurnPrefixPreserved = true
  }
  return prefixLedger
}

export function buildTurnPrefixTelemetrySnapshot(
  prefixLedger,
  { loopMessages = null, turnToolTurns = 0, turnMutatedTurns = 0, turnPreservedTurns = 0, turnCompactedChars = 0 } = {}
) {
  const snap = summarizePrefixLedgerTelemetry(prefixLedger)
  const effectiveSha =
    snap.prefixSha256 || (Array.isArray(loopMessages) ? computeMessagesPrefixSha256(loopMessages) : null)
  const turnCacheHitEst =
    turnToolTurns > 0
      ? Number((turnPreservedTurns / turnToolTurns).toFixed(4))
      : snap.prefixCacheHitsEstimate
  return {
    prefixEpoch: snap.prefixEpoch,
    prefixCacheHitsEstimate: turnCacheHitEst,
    prefixMutated: turnMutatedTurns > 0,
    prefixMutatedTurns: turnMutatedTurns,
    prefixPreservedTurns: turnPreservedTurns,
    totalToolTurns: turnToolTurns,
    compactedChars: turnCompactedChars,
    totalCompactedChars: snap.totalCompactedChars,
    prefixSha256: effectiveSha
  }
}

export function createTurnPrefixTracker({ thread, resumeState = null, getLoopMessages }) {
  const prefixLedger = ensureThreadPrefixLedger(thread, { resetForFreshTurn: !resumeState })
  let turnToolTurns = resumeState?.prefixTurnStats?.turnToolTurns || 0
  let turnMutatedTurns = resumeState?.prefixTurnStats?.turnMutatedTurns || 0
  let turnPreservedTurns = resumeState?.prefixTurnStats?.turnPreservedTurns || 0
  let turnCompactedChars = resumeState?.prefixTurnStats?.turnCompactedChars || 0

  const buildTurnPrefixTelemetry = () =>
    buildTurnPrefixTelemetrySnapshot(prefixLedger, {
      loopMessages: typeof getLoopMessages === 'function' ? getLoopMessages() : null,
      turnToolTurns,
      turnMutatedTurns,
      turnPreservedTurns,
      turnCompactedChars
    })

  const compactLoopAndTrackPrefix = () => {
    const loopMessages = typeof getLoopMessages === 'function' ? getLoopMessages() : []
    const cRes = compactFreehandLoopMessages(loopMessages, {
      keepRecentResults: 4,
      strategy: 'epoch_ledger',
      ledgerState: prefixLedger
    })
    if (cRes) {
      turnToolTurns += 1
      if (cRes.prefixMutated) turnMutatedTurns += 1
      else turnPreservedTurns += 1
      if (cRes.compactedChars > 0) turnCompactedChars += cRes.compactedChars
      if (cRes.compacted) {
        recordCompactionEvent(thread, {
          droppedMessages: cRes.compactedCount || 1,
          compactedChars: cRes.compactedChars || 0
        })
      }
    }
    return cRes
  }

  const getTurnStats = () => ({
    turnToolTurns,
    turnMutatedTurns,
    turnPreservedTurns,
    turnCompactedChars
  })

  return {
    prefixLedger,
    buildTurnPrefixTelemetry,
    compactLoopAndTrackPrefix,
    getTurnStats
  }
}

export function createTurnMeterUpdater({
  thread,
  threadsBaseDir,
  assistantMsg,
  startedAt,
  maxSteps,
  roster,
  systemPrompt,
  getLoopMessages,
  getRecalledMemoriesCount,
  turnState,
  buildTurnPrefixTelemetry
}) {
  const totalCtxChars = () => {
    const msgs = typeof getLoopMessages === 'function' ? getLoopMessages() : []
    return systemPrompt.length + (msgs || []).reduce((acc, m) => acc + String(m.content || '').length, 0)
  }

  const updateMeter = (step) => {
    const memNow = readThreadMemoryFile(thread.id, threadsBaseDir)
    const ctxChars = totalCtxChars()
    const elapsedMs = Date.now() - startedAt
    const prefixTelemetry = buildTurnPrefixTelemetry()
    assistantMsg.meter = {
      engine: 'freehand',
      step,
      maxSteps,
      elapsedMs,
      ctxChars,
      memoryBytes: memNow.bytes,
      memoryLines: memNow.lines,
      recalledMemories: typeof getRecalledMemoriesCount === 'function' ? getRecalledMemoriesCount() : 0,
      bashCalls: turnState.bashCalls,
      workerCalls: turnState.workerCalls,
      fleetCalls: turnState.fleetCalls,
      prefixEpoch: prefixTelemetry.prefixEpoch,
      prefixCacheHitsEstimate: prefixTelemetry.prefixCacheHitsEstimate,
      prefixMutated: prefixTelemetry.prefixMutated,
      prefixMutatedTurns: prefixTelemetry.prefixMutatedTurns,
      totalToolTurns: prefixTelemetry.totalToolTurns,
      compactedChars: prefixTelemetry.compactedChars,
      prefixSha256: prefixTelemetry.prefixSha256
    }
    return formatMeter({
      step,
      maxSteps,
      elapsedMs,
      ctxChars,
      memoryBytes: memNow.bytes,
      memoryLines: memNow.lines,
      roster
    })
  }

  return { totalCtxChars, updateMeter }
}

function isSystemOneActivePolicy(policy) {
  if (!policy || typeof policy !== 'object') return false
  const endpoint = String(policy.decisionEndpoint || '').trim()
  const backend = String(policy.decisionBackend || '').trim().toLowerCase()
  return Boolean(endpoint && /\/systemone/i.test(endpoint) && backend !== 'local-bandit')
}

function recordJudgeEvent(recordThreadEvent, thread, { turnId, worktreePath, worktreeName, type, payload }) {
  if (typeof recordThreadEvent !== 'function' || !thread?.id) return
  recordThreadEvent(thread.id, { turnId, worktreePath: worktreePath || null, worktreeName: worktreeName || '', type, payload })
}

/**
 * Auto-seed Meta Backlog on multi-step user requests and materialize the CRAQ L0/L1/L2
 * shared manifest on disk (`<scratchDir>/craq-manifest.md`), returning a grounding block
 * carrying the `SA_CRAQ_MANIFEST_FILE` pointer for zero-middleman parallel workers.
 * Strictly fail-open.
 */
export async function prepareTurnMetaAndCraqContext({
  thread = null,
  userText = '',
  scratchDir = '',
  worktreePath = '',
  worktreeInfo = null,
  turnId = null,
  isAsyncWakeup = false,
  recordThreadEvent = null,
  policy = null,
  semanticGoalKind = null,
  nowMs = Date.now()
} = {}) {
  if (!scratchDir) return { backlog: null, craqStore: null, manifestPath: '', groundingBlock: '' }
  try {
    const mainHead = worktreePath ? (await readGitHead(worktreePath).catch(() => '')) || '' : ''
    let seedRes = null
    if (!isAsyncWakeup && userText) {
      let effectiveGoalKind = semanticGoalKind
      if (effectiveGoalKind === null && isSystemOneActivePolicy(policy)) {
        const goalCls = await classifyGoalIntent({ policy, userMessage: userText }).catch(() => null)
        if (goalCls?.source === 'systemone') {
          effectiveGoalKind = goalCls.kind
          recordJudgeEvent(recordThreadEvent, thread, {
            turnId,
            worktreePath: worktreeInfo?.path || worktreePath || null,
            worktreeName: worktreeInfo?.displayName || thread?.worktreeName || '',
            type: 'judge.goal_intent',
            payload: { kind: goalCls.kind, confidence: goalCls.confidence, latencyMs: goalCls.latencyMs }
          })
        }
      }
      seedRes = autoSeedGoalBacklog({
        thread,
        userText,
        scratchDir,
        mainHead,
        nowMs,
        semanticGoalKind: effectiveGoalKind
      })
      if (seedRes?.seeded && typeof recordThreadEvent === 'function' && thread?.id) {
        recordThreadEvent(thread.id, {
          turnId,
          worktreePath: worktreeInfo?.path || worktreePath || null,
          worktreeName: worktreeInfo?.displayName || thread.worktreeName || '',
          type: 'meta.backlog_seeded',
          payload: {
            goalId: seedRes.backlog?.goalId || '',
            reason: seedRes.reason || '',
            chunkCount: Array.isArray(seedRes.backlog?.chunks) ? seedRes.backlog.chunks.length : 0,
            oracleCount: Array.isArray(seedRes.backlog?.oracles) ? seedRes.backlog.oracles.length : 0
          }
        })
      }
    }
    const backlog = loadMetaBacklog(scratchDir) || seedRes?.backlog || null
    if (backlog && thread && typeof thread === 'object') thread.metaBacklog = backlog
    const craqStore = loadCraqContextStore(scratchDir, { mainHead, nowMs })
    const hasActiveBacklog = Boolean(backlog && backlog.status === 'active')
    const hasCraqState =
      (Array.isArray(craqStore?.facts) && craqStore.facts.length > 0) ||
      (craqStore?.leases && Object.keys(craqStore.leases).length > 0)
    if (!hasActiveBacklog && !hasCraqState) {
      return { backlog, craqStore, manifestPath: '', groundingBlock: '' }
    }
    const backlogL0 = backlog ? formatMetaBacklogL0Summary(backlog) : ''
    const written = writeCraqManifestFile(craqStore, scratchDir, {
      backlogL0,
      role: 'implement',
      baseMainHead: mainHead,
      maxChars: 3200,
      nowMs
    })
    if (thread && typeof thread === 'object') {
      thread._craqManifestPath = written.path
      thread._scratchDir = scratchDir
    }
    const brainManifest = renderThreeTierContextManifest({
      store: craqStore,
      backlogL0,
      role: 'review',
      baseMainHead: mainHead,
      maxChars: 1400,
      nowMs
    })
    const groundingBlock = [
      `[3FS Meta Backlog & CRAQ Shared Context · SA_CRAQ_MANIFEST_FILE=${written.path}]`,
      brainManifest
    ].join('\n')
    return { backlog, craqStore, manifestPath: written.path, groundingBlock }
  } catch {
    return { backlog: null, craqStore: null, manifestPath: '', groundingBlock: '' }
  }
}

export async function assembleTurnContext({
  thread,
  userText,
  assistantMsg,
  worktreeInfo,
  ws,
  saSnap,
  initialEffectivePolicy,
  threadsBaseDir,
  resolvedHarnessProfilesDir,
  workspaceBriefReader,
  effectiveMemfwRecaller,
  effectiveSkillHubRecaller,
  memfwVaultRoot,
  buildLiveJobsContextBlock,
  recordThreadEvent,
  signal,
  resumeState = null,
  resumeFromBreakpoint = false
}) {
  let recalledMemoriesCount = resumeState?.recalledMemoriesCount || 0
  let recalledMemoryBlock = resumeState?.recalledMemoryBlock || ''
  const recalledMemFile = path.join(ws.dir, 'recalled-memfw.md')
  let loopMessages = resumeState?.loopMessages || null
  let domainHarnessEffective = null

  const forwardAudit = (events, fallbackType) =>
    forwardSecurityAuditEvents({
      events,
      fallbackType,
      threadId: thread.id,
      turnId: assistantMsg.id,
      worktreeInfo,
      recordThreadEvent
    })

  if (!loopMessages) {
    const initialMem = readThreadMemoryFile(thread.id, threadsBaseDir)
    let workspaceBrief = ''
    try {
      if (typeof workspaceBriefReader === 'function' && worktreeInfo.path) {
        workspaceBrief = String(workspaceBriefReader(worktreeInfo.path) || '').trim().slice(0, 1800)
      }
    } catch {
      workspaceBrief = ''
    }

    let recalledMemoryItems = []
    const rawUserPrefix = String(userText || '')
    const isAsyncWakeupTurn =
      Boolean(assistantMsg?.isAsyncWakeup) ||
      rawUserPrefix.startsWith('[异步完成唤醒]') ||
      rawUserPrefix.startsWith('[ASYNC_JOB_EVENT') ||
      rawUserPrefix.startsWith('[停滞自愈唤醒]') ||
      rawUserPrefix.startsWith('[MULTI_WAVE_PIPELINE')
    const effectivePolicy = initialEffectivePolicy || saSnap?.policy || {}
    const sysOneActive = isSystemOneActivePolicy(effectivePolicy)
    const rawTextTrimmed = String(userText || '').trim()
    let semanticGoalRes = null
    let semanticGrillRes = null
    let semanticDomainRes = null
    if (sysOneActive && !isAsyncWakeupTurn && rawTextTrimmed && !signal?.aborted) {
      const [gRes, grRes, dRes] = await Promise.all([
        classifyGoalIntent({ policy: effectivePolicy, userMessage: rawTextTrimmed }).catch(() => null),
        classifyGrillNeed({ policy: effectivePolicy, userMessage: rawTextTrimmed }).catch(() => null),
        classifyDomainKind({
          policy: effectivePolicy,
          queryText: `${rawTextTrimmed} ${thread.title || ''}`.trim()
        }).catch(() => null)
      ])
      semanticGoalRes = gRes
      semanticGrillRes = grRes
      semanticDomainRes = dRes
      const judgeCtx = { turnId: assistantMsg.id, worktreePath: worktreeInfo.path, worktreeName: worktreeInfo.displayName }
      if (gRes?.source === 'systemone') {
        recordJudgeEvent(recordThreadEvent, thread, { ...judgeCtx, type: 'judge.goal_intent', payload: { kind: gRes.kind, confidence: gRes.confidence, latencyMs: gRes.latencyMs } })
      }
      if (grRes?.source === 'systemone') {
        recordJudgeEvent(recordThreadEvent, thread, { ...judgeCtx, type: 'judge.grill_need', payload: { needsGrill: grRes.needsGrill, choice: grRes.choice, confidence: grRes.confidence, latencyMs: grRes.latencyMs } })
      }
      if (dRes?.source === 'systemone') {
        recordJudgeEvent(recordThreadEvent, thread, { ...judgeCtx, type: 'judge.domain_kind', payload: { domain: dRes.domain, confidence: dRes.confidence, latencyMs: dRes.latencyMs } })
      }
      if (signal?.aborted) throw new Error('已取消')
    }
    const memRecallPlan = decideMemoryRecallPlan({
      thread,
      userText,
      isAsyncWakeup: isAsyncWakeupTurn,
      memoryGate: effectivePolicy.memoryGate || null
    })
    assistantMsg._memoryGatePlan = memRecallPlan
    if (memRecallPlan.shouldRecall && typeof effectiveMemfwRecaller === 'function' && !signal?.aborted) {
      try {
        const queryStr = `${worktreeInfo.displayName || ''} ${String(userText || '').slice(0, 140)}`.trim()
        const recallPromise = effectiveMemfwRecaller({
          query: queryStr,
          vaultRoot: memfwVaultRoot,
          limit: memRecallPlan.limit || 4,
          hydrateTop: memRecallPlan.hydrateTop || 3
        })
        const recalled = await Promise.race([
          recallPromise,
          new Promise((resolve) => {
            const onAb = () => resolve({ count: 0, items: [], block: '' })
            if (signal) signal.addEventListener('abort', onAb, { once: true })
            const t = setTimeout(() => {
              if (signal) signal.removeEventListener('abort', onAb)
              resolve({ count: 0, items: [], block: '' })
            }, 3200)
            t.unref?.()
          })
        ])
        if (recalled?.count > 0 && recalled?.block) {
          recalledMemoriesCount = recalled.count
          recalledMemoryBlock = String(recalled.block).trim().slice(0, 2200)
          recalledMemoryItems = Array.isArray(recalled.items)
            ? recalled.items.slice(0, 4).map((it) => ({
                id: String(it.id || ''),
                title: String(it.title || it.id || 'memory'),
                layer: String(it.layer || 'current'),
                updatedAt: it.updatedAt || null,
                excerpt: String(it.excerpt || '').slice(0, 280),
                body: String(it.body || '').slice(0, 2200)
              }))
            : []
          assistantMsg.recalledMemories = recalledMemoryItems
          try {
            fs.writeFileSync(recalledMemFile, `${recalledMemoryBlock}\n`, { encoding: 'utf8', mode: 0o600 })
          } catch {
            // ignore
          }
        }
      } catch {
        // strict fail-open
      }
    }
    if (signal?.aborted) throw new Error('已取消')

    let recalledSkillBlock = ''
    if (typeof effectiveSkillHubRecaller === 'function' && !signal?.aborted) {
      try {
        const skillPromise = effectiveSkillHubRecaller({
          goal: String(userText || '').slice(0, 300),
          title: thread.title || '',
          limit: 2,
          maxCharsPerSkill: 2200
        })
        const skillRes = await Promise.race([
          skillPromise,
          new Promise((resolve) => {
            const onAb = () => resolve({ matched: [], promptBlock: '' })
            if (signal) signal.addEventListener('abort', onAb, { once: true })
            const t = setTimeout(() => {
              if (signal) signal.removeEventListener('abort', onAb)
              resolve({ matched: [], promptBlock: '' })
            }, 2500)
            t.unref?.()
          })
        ])
        forwardAudit(skillRes?.securityAuditEvents, 'security.skill_blocked')
        let mergedSkillHits = Array.isArray(skillRes?.matched) ? skillRes.matched : []
        let skillEngine = skillRes?.engine || 'memfw-notes'
        let skillLatencyMs = Number(skillRes?.latencyMs || 0)
        // Unified Stage-1 local recall across Skill Hub (emilkowalski/stylekit) + ~/.agents/skills + ~/.gemini/config/skills
        // Runs only when using the real default recaller so isolated unit tests with stub recallers stay deterministic.
        if (effectiveSkillHubRecaller?.name === 'buildSkillHubDispatchContext') {
          try {
            const semanticDomain = semanticDomainRes?.source === 'systemone' ? semanticDomainRes.domain : null
            const unified = recallUnifiedSkills({
              goal: String(userText || '').slice(0, 360),
              title: thread.title || '',
              limit: 3,
              isFollowUpTurn: Boolean(resumeFromBreakpoint),
              ...(semanticDomain ? { semanticDomain } : {}),
              onSecurityAudit: (ev) => forwardAudit(ev ? [ev] : [], 'security.skill_blocked')
            })
            forwardAudit(unified?.securityAuditEvents, 'security.skill_blocked')
            if (unified?.skills?.length > 0) {
              const idxById = new Map(mergedSkillHits.map((s, i) => [String(s.skillId || '').toLowerCase(), i]))
              for (const u of unified.skills) {
                const key = String(u.skillId || '').toLowerCase()
                if (idxById.has(key)) {
                  const idx = idxById.get(key)
                  mergedSkillHits[idx] = { ...mergedSkillHits[idx], ...u }
                } else {
                  idxById.set(key, mergedSkillHits.length)
                  mergedSkillHits = [...mergedSkillHits, u]
                }
              }
              if (skillEngine === 'skipped_off_domain' || skillEngine === 'empty') skillEngine = 'unified-local'
              skillLatencyMs += Number(unified.latencyMs || 0)
            }
          } catch {
            // strict fail-open
          }
        }
        if (mergedSkillHits.length > 0) {
          const harness = buildActiveSkillsHarnessContext({
            skills: mergedSkillHits,
            scratchDir: ws?.scratchDir || '',
            materialize: Boolean(ws?.scratchDir),
            maxCharsPerSkill: 2200
          })
          if (harness.active) {
            recalledSkillBlock = String(harness.promptBlock || skillRes?.promptBlock || '').trim().slice(0, 4800)
            assistantMsg.recalledSkills = harness.matched.map((s) => ({
              skillId: s.skillId,
              name: s.name,
              repo: s.repo,
              score: s.score,
              skillPath: s.skillPath
            }))
            if (harness.activeSkillsFile) {
              assistantMsg.activeSkillsFile = harness.activeSkillsFile
            }
            recordThreadEvent(thread.id, {
              turnId: assistantMsg.id,
              worktreePath: worktreeInfo.path,
              worktreeName: worktreeInfo.displayName,
              type: 'knowledge.skill_hub',
              payload: {
                engine: skillEngine,
                latencyMs: skillLatencyMs,
                materialized: harness.materialized,
                skills: harness.ids
              }
            })
          }
        }
      } catch {
        // strict fail-open
      }
    }
    if (signal?.aborted) throw new Error('已取消')

    let domainHarnessBlock = ''
    try {
      const hp = buildHarnessProfilePromptBlock({
        worktreeName: worktreeInfo.displayName,
        worktreePath: worktreeInfo.path,
        globalPolicy: saSnap?.policy || {},
        profilesDir: resolvedHarnessProfilesDir
      })
      forwardAudit(hp?.securityAuditEvents, 'security.harness_untrusted_blocked')
      if (hp?.matched) {
        domainHarnessEffective = hp.effective || null
        if (hp.promptBlock) {
          domainHarnessBlock = hp.promptBlock
          recordThreadEvent(thread.id, {
            turnId: assistantMsg.id,
            worktreePath: worktreeInfo.path,
            worktreeName: worktreeInfo.displayName,
            type: 'knowledge.harness_profile',
            payload: {
              domain: hp.domain,
              version: Number(hp.profile?.version || 1),
              appliedKeys: hp.effective?.appliedKeys || []
            }
          })
        }
      }
    } catch {
      // strict fail-open
    }

    const historyMsgs = thread.messages
      .filter((m) => m.id !== assistantMsg.id && (m.role === 'user' || (m.role === 'assistant' && m.content)))
      .slice(-6)
      .map((m) => ({
        role: m.role,
        content: formatHistoryMessageForBrain(m)
      }))

    loopMessages = []
    const groundingParts = []
    if (workspaceBrief) {
      const repoNote =
        worktreeInfo.remoteRepoName &&
        worktreeInfo.folderName &&
        worktreeInfo.remoteRepoName.toLowerCase() !== worktreeInfo.folderName.toLowerCase()
          ? ` | Git origin repo: ${worktreeInfo.remoteRepoName} (folder name differs: ${worktreeInfo.folderName})`
          : worktreeInfo.remoteRepoName
            ? ` | Git origin repo: ${worktreeInfo.remoteRepoName}`
            : ''
      groundingParts.push(`[Workspace Grounding: ${worktreeInfo.displayName} (${worktreeInfo.path})${repoNote}]\n${workspaceBrief}`)
    }
    if (recalledMemoryBlock) {
      groundingParts.push(`[Recalled Long-Term Memories (${recalledMemoriesCount})]\n${recalledMemoryBlock}`)
    }
    if (recalledSkillBlock) {
      groundingParts.push(recalledSkillBlock)
    }
    if (domainHarnessBlock) {
      groundingParts.push(domainHarnessBlock)
    }
    if (initialMem.content.trim()) {
      groundingParts.push(`[Editable Memory File: ${ws.memoryFile}]\n${initialMem.content.trim()}`)
    }
    backfillThreadEventsIfNeeded(thread, threadsBaseDir)
    let blackboardBrief = ''
    try {
      blackboardBrief = buildScopedBlackboardL1Brief({
        threadId: thread.id,
        baseDir: threadsBaseDir,
        worktreePath: worktreeInfo.path,
        level: 'L1',
        maxChars: 900
      })
    } catch {
      blackboardBrief = ''
    }
    const checkpoint = buildEventCheckpointContext({
      threadId: thread.id,
      worktreePath: worktreeInfo.path,
      scratchDir: ws.scratchDir,
      baseDir: threadsBaseDir,
      resumeTurnId: resumeFromBreakpoint ? assistantMsg.id : null,
      blackboardBrief
    })
    if (checkpoint.block) {
      groundingParts.push(checkpoint.block)
    }
    const liveJobsBlock = buildLiveJobsContextBlock(thread.id, {
      excludeJobId: assistantMsg?.isAsyncWakeup ? assistantMsg.wakeupJobId || null : null
    })
    if (liveJobsBlock) {
      groundingParts.push(liveJobsBlock)
    }
    const inheritedBlock = formatInheritedHandoffsBlock(thread)
    if (inheritedBlock) {
      groundingParts.push(inheritedBlock)
    }
    try {
      const orcaRecon = await reconcileThreadOrcaSessions({
        thread,
        worktreePath: worktreeInfo.path,
        scratchDir: ws.scratchDir,
        recordThreadEvent
      })
      thread._lastOrcaWorktreeSessions = orcaRecon.sessions || []
      if (orcaRecon.block) {
        groundingParts.push(orcaRecon.block)
      }
    } catch {
      // strict fail-open
    }
    try {
      const metaCraq = await prepareTurnMetaAndCraqContext({
        thread,
        userText,
        scratchDir: ws.scratchDir,
        worktreePath: worktreeInfo.path,
        worktreeInfo,
        turnId: assistantMsg.id,
        isAsyncWakeup: isAsyncWakeupTurn,
        recordThreadEvent,
        policy: semanticGoalRes ? null : effectivePolicy,
        semanticGoalKind: semanticGoalRes?.source === 'systemone' ? semanticGoalRes.kind : null
      })
      if (metaCraq?.groundingBlock) {
        groundingParts.push(metaCraq.groundingBlock)
      }
    } catch {
      // strict fail-open
    }
    try {
      const ponytailLevel = sanitizePonytailLevel(effectivePolicy.ponytailLevel, 'full')
      const tddStrict = effectivePolicy.tddStrictForCode !== false
      const chunkBudgetMode = effectivePolicy.chunkBudgetMode === 'enforce' ? 'enforce' : 'advisory'
      groundingParts.push(
        `[Discipline v16: ponytail=${ponytailLevel} | tddStrictForCode=${tddStrict} | chunkBudget=${chunkBudgetMode}]`
      )
      const rawText = String(userText || '').trim()
      const explicitGrill = /^\/grill(?:\s|$)/i.test(rawText) || rawText.includes('[FREEHAND_GRILL]')
      const semanticNeedsGrill = semanticGrillRes?.source === 'systemone' ? semanticGrillRes.needsGrill : null
      const autoGrill = !explicitGrill && !isAsyncWakeupTurn && shouldAutoGrillGoal(rawText, { semanticNeedsGrill })
      if (explicitGrill || autoGrill) {
        const cleanGoal = rawText.replace(/^\/grill\s*/i, '').trim()
        groundingParts.push(
          buildGrillInterviewPrompt({
            goalText: cleanGoal,
            contextSummary: workspaceBrief.slice(0, 220)
          })
        )
        recordThreadEvent(thread.id, {
          turnId: assistantMsg.id,
          worktreePath: worktreeInfo.path,
          worktreeName: worktreeInfo.displayName,
          type: 'meta.grill_interview',
          payload: { mode: explicitGrill ? 'explicit' : 'auto', goalPreview: cleanGoal.slice(0, 140) }
        })
      }
    } catch {
      // strict fail-open
    }
    if (groundingParts.length > 0) {
      loopMessages.push({
        role: 'user',
        content: groundingParts.join('\n\n'),
        _isGrounding: true
      })
    }
    for (const hm of historyMsgs) {
      loopMessages.push({ ...hm })
    }
    if (userText && loopMessages.length > 0) {
      const lastMsg = loopMessages[loopMessages.length - 1]
      if (lastMsg?.role === 'user' && !lastMsg._isGrounding && lastMsg.content !== userText) {
        lastMsg.content = userText
      }
    }
  } else {
    try {
      const hp = buildHarnessProfilePromptBlock({
        worktreeName: worktreeInfo.displayName,
        worktreePath: worktreeInfo.path,
        globalPolicy: saSnap?.policy || {},
        profilesDir: resolvedHarnessProfilesDir
      })
      forwardAudit(hp?.securityAuditEvents, 'security.harness_untrusted_blocked')
      if (hp?.matched) domainHarnessEffective = hp.effective || null
    } catch {
      // strict fail-open
    }
  }

  return {
    loopMessages,
    recalledMemoriesCount,
    recalledMemoryBlock,
    recalledMemFile,
    domainHarnessEffective
  }
}

export function appendInitialMeterToLoopMessages({
  loopMessages,
  userText,
  threadId,
  assistantMsg,
  firstMeter,
  buildLiveJobsContextBlock
}) {
  const turnLiveJobsBlock = buildLiveJobsContextBlock(threadId, {
    excludeJobId: assistantMsg?.isAsyncWakeup ? assistantMsg.wakeupJobId || null : null
  })
  const appendLiveAndMeter = (baseText) => {
    const body = String(baseText || '')
    const parts = [body]
    if (turnLiveJobsBlock && !body.includes('[Active Background Jobs')) {
      parts.push(turnLiveJobsBlock)
    }
    parts.push(firstMeter)
    return parts.filter(Boolean).join('\n\n')
  }
  if (
    loopMessages.length > 0 &&
    loopMessages[loopMessages.length - 1].role === 'user' &&
    !loopMessages[loopMessages.length - 1]._isGrounding
  ) {
    loopMessages[loopMessages.length - 1].content = appendLiveAndMeter(loopMessages[loopMessages.length - 1].content)
  } else {
    loopMessages.push({ role: 'user', content: appendLiveAndMeter(userText) })
  }
}
