/**
 * orchestrator/batch-wakeup-barrier.mjs — Batch Barrier Wakeup State Machine & Consolidated Prompt (v12.4)
 *
 * Coordinates multi-worker parallel batches dispatched with `wakeupPolicy: "barrier"`:
 *   - Holds intermediate sibling completions so the Brain is NOT woken M separate times.
 *   - Releases EXACTLY ONCE when all expected sibling jobs have settled (done/failed/stalled/cancelled).
 *   - Supports idempotent settlement, safe cancellation drops (zero deadlocks), and full thread cleanup.
 *   - Builds a bounded (<= 4200 chars) consolidated wakeup prompt giving the Brain a unified view of all M workers.
 */

import crypto from 'node:crypto'

export const MAX_BARRIER_WAKEUP_PROMPT_CHARS = 4200

export function createBatchBarrierId() {
  return `bar_${crypto.randomBytes(5).toString('hex')}`
}

export function resolveActionWakeupPolicy(act) {
  const raw =
    act?._wakeupPolicy ??
    act?.wakeupPolicy ??
    act?._structuredSpec?._wakeupPolicy ??
    act?._structuredSpec?.wakeupPolicy ??
    null
  if (typeof raw !== 'string') return null
  const norm = raw.trim().toLowerCase()
  return norm === 'barrier' || norm === 'each' ? norm : null
}

export function resolveActionBatchGroupId(act) {
  const raw =
    act?.batchGroupId ??
    act?._batchGroupId ??
    act?._structuredSpec?.batchGroupId ??
    act?._structuredSpec?._batchGroupId ??
    null
  if (typeof raw !== 'string') return '__default_barrier__'
  const norm = raw.trim()
  return norm || '__default_barrier__'
}

function cleanLine(val, maxChars = 240) {
  const txt = String(val ?? '')
    .replace(/\r?\n+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!txt) return ''
  const limit = Math.max(0, Math.floor(Number(maxChars) || 0))
  if (limit === 0) return ''
  if (txt.length <= limit) return txt
  if (limit === 1) return txt.slice(0, 1)
  return `${txt.slice(0, limit - 1)}…`
}

function cleanPath(val, maxChars = 220) {
  const txt = String(val ?? '').trim()
  if (!txt) return ''
  const limit = Math.max(0, Math.floor(Number(maxChars) || 0))
  if (limit === 0) return ''
  if (txt.length <= limit) return txt
  if (limit === 1) return txt.slice(-1)
  return `…${txt.slice(-(limit - 1))}`
}

function normalizeStatus(status, isStallWakeup = false) {
  if (isStallWakeup) return 'stalled'
  const s = String(status || 'done').trim().toLowerCase()
  if (s === 'done' || s === 'failed' || s === 'cancelled' || s === 'stalled') return s
  if (s === 'error') return 'failed'
  return s || 'done'
}

function snapshotBarrier(barrier) {
  return {
    barrierId: barrier.barrierId,
    threadId: barrier.threadId,
    turnId: barrier.turnId,
    worktreePath: barrier.worktreePath,
    createdAt: barrier.createdAt,
    expectedCount: barrier.expectedCount,
    settledCount: barrier.settled.size,
    remainingCount: Math.max(0, barrier.expectedCount - barrier.settled.size),
    released: barrier.released,
    ...(barrier.pipelineOwnership ? { pipelineOwnership: barrier.pipelineOwnership } : {}),
    jobIds: [...barrier.jobOrder],
    settledJobIds: Array.from(barrier.settled.keys()),
    settledEntries: Array.from(barrier.settled.values()),
    detachedStragglers: Array.isArray(barrier.detachedStragglers) ? [...barrier.detachedStragglers] : []
  }
}

export function createBatchWakeupBarrierStore() {
  const barriers = new Map()
  const barrierIdsByThread = new Map()

  function detachBarrier(barrier) {
    barriers.delete(barrier.barrierId)
    if (barrier.threadId) {
      const set = barrierIdsByThread.get(barrier.threadId)
      if (set) {
        set.delete(barrier.barrierId)
        if (set.size === 0) barrierIdsByThread.delete(barrier.threadId)
      }
    }
  }

  function registerBatchBarrier({
    barrierId = null,
    threadId = '',
    turnId = null,
    jobIds = [],
    worktreePath = null,
    pipelineOwnership = null,
    createdAt = Date.now()
  } = {}) {
    const cleanJobIds = Array.from(
      new Set(
        (Array.isArray(jobIds) ? jobIds : [])
          .map((id) => String(id || '').trim())
          .filter(Boolean)
      )
    )
    if (cleanJobIds.length < 2) {
      return { barrierId: null, expectedCount: 0 }
    }
    const id = String(barrierId || '').trim() || createBatchBarrierId()
    const tid = String(threadId || '').trim()
    const barrier = {
      barrierId: id,
      threadId: tid,
      turnId: turnId || null,
      worktreePath: worktreePath || null,
      ...(pipelineOwnership ? { pipelineOwnership: Object.freeze({ ...pipelineOwnership }) } : {}),
      createdAt: Number(createdAt) || Date.now(),
      expectedJobIds: new Set(cleanJobIds),
      expectedCount: cleanJobIds.length,
      jobOrder: cleanJobIds,
      settled: new Map(),
      detachedStragglers: [],
      released: false
    }
    barriers.set(id, barrier)
    if (tid) {
      let set = barrierIdsByThread.get(tid)
      if (!set) {
        set = new Set()
        barrierIdsByThread.set(tid, set)
      }
      set.add(id)
    }
    return { barrierId: id, expectedCount: cleanJobIds.length }
  }

  function recordBarrierJobSettlement({
    barrierId,
    jobId,
    status = 'done',
    title = '',
    agentLabel = '',
    modelUsed = '',
    elapsedSec = 0,
    outputFilePath = null,
    digestPath = null,
    logPath = null,
    error = null,
    excerpt = '',
    isStallWakeup = false
  } = {}) {
    const bid = String(barrierId || '').trim()
    const jid = String(jobId || '').trim()
    const barrier = bid ? barriers.get(bid) : null
    if (!barrier || barrier.released) {
      return { handled: false, ready: false, alreadySettled: true }
    }
    if (!jid || !barrier.expectedJobIds.has(jid)) {
      return { handled: false, ready: false, alreadySettled: false }
    }
    if (barrier.settled.has(jid)) {
      return { handled: false, ready: false, alreadySettled: true }
    }

    const summary = {
      jobId: jid,
      status: normalizeStatus(status, isStallWakeup),
      title: String(title || jid).trim() || jid,
      agentLabel: String(agentLabel || 'worker').trim() || 'worker',
      modelUsed: String(modelUsed || '').trim(),
      elapsedSec: Number.isFinite(Number(elapsedSec)) ? Math.max(0, Math.round(Number(elapsedSec))) : 0,
      outputFilePath: outputFilePath ? String(outputFilePath).trim() : null,
      digestPath: digestPath ? String(digestPath).trim() : null,
      logPath: logPath ? String(logPath).trim() : null,
      error: error ? String(error).trim() : null,
      excerpt: excerpt ? String(excerpt).trim() : '',
      isStallWakeup: Boolean(isStallWakeup),
      settledAt: Date.now()
    }

    barrier.settled.set(jid, summary)
    const settledCount = barrier.settled.size
    const expectedCount = barrier.expectedCount
    const remainingCount = Math.max(0, expectedCount - settledCount)

    if (remainingCount > 0) {
      return {
        handled: true,
        ready: false,
        alreadySettled: false,
        settledCount,
        expectedCount,
        remainingCount,
        barrier: snapshotBarrier(barrier)
      }
    }

    barrier.released = true
    detachBarrier(barrier)
    const entries = barrier.jobOrder
      .map((id) => barrier.settled.get(id))
      .filter(Boolean)

    return {
      handled: true,
      ready: true,
      alreadySettled: false,
      settledCount,
      expectedCount,
      remainingCount: 0,
      entries,
      barrier: snapshotBarrier(barrier)
    }
  }

  function dropJobFromBarrier({
    barrierId,
    jobId,
    status = 'cancelled',
    reason = 'cancelled',
    title = '',
    agentLabel = '',
    modelUsed = '',
    elapsedSec = 0
  } = {}) {
    const effectiveStatus = status === 'failed' ? 'failed' : 'cancelled'
    const res = recordBarrierJobSettlement({
      barrierId,
      jobId,
      status: effectiveStatus,
      title: title || jobId || (effectiveStatus === 'failed' ? '启动失败任务' : '已取消任务'),
      agentLabel: agentLabel || 'worker',
      modelUsed,
      elapsedSec,
      error: reason || (effectiveStatus === 'failed' ? 'pre_spawn_failed' : 'cancelled'),
      excerpt: ''
    })
    return {
      ...res,
      entries: Array.isArray(res.entries) ? res.entries : [],
      remainingCount: typeof res.remainingCount === 'number' ? res.remainingCount : 0
    }
  }

  function failPreSpawnJobInBarrier({
    barrierId,
    jobId,
    error = 'pre_spawn_failed',
    reason = null,
    title = '',
    agentLabel = '',
    modelUsed = '',
    elapsedSec = 0
  } = {}) {
    const errMsg = String(error || reason || 'pre_spawn_failed').trim() || 'pre_spawn_failed'
    const res = recordBarrierJobSettlement({
      barrierId,
      jobId,
      status: 'failed',
      title: title || jobId || '启动失败任务',
      agentLabel: agentLabel || 'worker',
      modelUsed,
      elapsedSec,
      error: errMsg,
      excerpt: ''
    })
    return {
      ...res,
      entries: Array.isArray(res.entries) ? res.entries : [],
      remainingCount: typeof res.remainingCount === 'number' ? res.remainingCount : 0
    }
  }

  function clearThreadBarriers(threadId) {
    const tid = String(threadId || '').trim()
    if (!tid) return 0
    const set = barrierIdsByThread.get(tid)
    if (!set || set.size === 0) return 0
    let cleared = 0
    for (const bid of Array.from(set)) {
      if (barriers.delete(bid)) cleared += 1
    }
    barrierIdsByThread.delete(tid)
    return cleared
  }

  function getThreadActiveBarriers(threadId) {
    const tid = String(threadId || '').trim()
    if (!tid) return []
    const set = barrierIdsByThread.get(tid)
    if (!set || set.size === 0) return []
    const out = []
    for (const bid of set) {
      const b = barriers.get(bid)
      if (b && !b.released) out.push(snapshotBarrier(b))
    }
    return out
  }

  function getAllActiveBarriers() {
    const out = []
    for (const b of barriers.values()) {
      if (b && !b.released) out.push(snapshotBarrier(b))
    }
    return out
  }

  function detachStragglersFromBarrier({
    barrierId,
    stragglerJobIds = [],
    stragglerInfos = [],
    reason = 'straggler_detached',
    nowMs = Date.now()
  } = {}) {
    const bid = String(barrierId || '').trim()
    const barrier = bid ? barriers.get(bid) : null
    if (!barrier || barrier.released) {
      return { handled: false, ready: false, partialRelease: false, entries: [], detachedStragglers: [] }
    }
    const infoById = new Map(
      (Array.isArray(stragglerInfos) ? stragglerInfos : [])
        .filter((x) => x && x.jobId)
        .map((x) => [String(x.jobId).trim(), x])
    )
    const detached = []
    for (const rawId of Array.isArray(stragglerJobIds) ? stragglerJobIds : []) {
      const jid = String(rawId || '').trim()
      if (!jid || !barrier.expectedJobIds.has(jid) || barrier.settled.has(jid)) continue
      barrier.expectedJobIds.delete(jid)
      const info = infoById.get(jid) || {}
      const entry = {
        jobId: jid,
        title: String(info.title || jid).trim() || jid,
        agentLabel: String(info.agentLabel || 'worker').trim() || 'worker',
        modelUsed: String(info.modelUsed || '').trim(),
        elapsedSec: Number.isFinite(Number(info.elapsedSec)) ? Math.max(0, Math.round(Number(info.elapsedSec))) : 0,
        reason: String(reason || 'straggler_detached'),
        detachedAt: nowMs
      }
      barrier.detachedStragglers.push(entry)
      detached.push(entry)
    }
    if (detached.length === 0) {
      return { handled: false, ready: false, partialRelease: false, entries: [], detachedStragglers: [] }
    }
    barrier.jobOrder = barrier.jobOrder.filter((id) => barrier.expectedJobIds.has(id))
    barrier.expectedCount = barrier.expectedJobIds.size
    const settledCount = barrier.settled.size
    const remainingCount = Math.max(0, barrier.expectedCount - settledCount)
    if (settledCount > 0 && remainingCount === 0) {
      barrier.released = true
      detachBarrier(barrier)
      const entries = barrier.jobOrder.map((id) => barrier.settled.get(id)).filter(Boolean)
      return {
        handled: true,
        ready: true,
        partialRelease: true,
        settledCount,
        expectedCount: barrier.expectedCount,
        remainingCount: 0,
        entries,
        detachedStragglers: [...barrier.detachedStragglers],
        barrier: snapshotBarrier(barrier)
      }
    }
    return {
      handled: true,
      ready: false,
      partialRelease: false,
      settledCount,
      expectedCount: barrier.expectedCount,
      remainingCount,
      entries: [],
      detachedStragglers: [...barrier.detachedStragglers],
      barrier: snapshotBarrier(barrier)
    }
  }

  return {
    registerBatchBarrier,
    recordBarrierJobSettlement,
    dropJobFromBarrier,
    failPreSpawnJobInBarrier,
    detachStragglersFromBarrier,
    clearThreadBarriers,
    getThreadActiveBarriers,
    getAllActiveBarriers
  }
}

export function buildBarrierConsolidatedWakeupPrompt({
  entries = [],
  detachedStragglers = [],
  threadId = '',
  barrierId = '',
  maxChars = MAX_BARRIER_WAKEUP_PROMPT_CHARS
} = {}) {
  const cap = Math.max(400, Math.min(MAX_BARRIER_WAKEUP_PROMPT_CHARS, Number(maxChars) || MAX_BARRIER_WAKEUP_PROMPT_CHARS))
  const list = Array.isArray(entries) ? entries.filter(Boolean) : []
  const detachedList = Array.isArray(detachedStragglers) ? detachedStragglers.filter(Boolean) : []
  const bid = String(barrierId || '').trim() || 'batch'

  let doneCount = 0
  let failedCount = 0
  let cancelledCount = 0
  let stalledCount = 0
  for (const e of list) {
    const st = normalizeStatus(e.status, e.isStallWakeup)
    if (st === 'done') doneCount += 1
    else if (st === 'cancelled') cancelledCount += 1
    else if (st === 'stalled') stalledCount += 1
    else failedCount += 1
  }

  const countsParts = [`done=${doneCount}`, `failed=${failedCount}`, `cancelled=${cancelledCount}`]
  if (stalledCount > 0) countsParts.push(`stalled=${stalledCount}`)
  if (detachedList.length > 0) countsParts.push(`detached_running=${detachedList.length}`)

  const headerTag = detachedList.length > 0 ? '[批量部分放行·慢尾已转后台]' : '[批量全员完成]'
  const header = `[异步完成唤醒]${headerTag} barrierId=${bid}${threadId ? ` thread=${cleanLine(threadId, 48)}` : ''} total=${list.length} (${countsParts.join(', ')})`
  const detachedBlock =
    detachedList.length > 0
      ? `[慢尾后台续跑中（勿重复派发，完后将自动单独唤醒并执行合并前 rebase 门禁）]\n${detachedList
          .slice(0, 6)
          .map((d) => `- ${cleanLine(d.title || d.jobId, 60)} (${cleanLine(d.agentLabel || 'worker', 28)}, 已跑 ${Math.round(Number(d.elapsedSec || 0))}s, jobId=${d.jobId})`)
          .join('\n')}`
      : ''
  const fullFooter =
    detachedList.length > 0
      ? `${detachedBlock}\nInstruction: Fast sibling workers have settled while slow straggler(s) continue independently in the background. Immediately advance/review/merge the completed fast slices above in ONE turn — do NOT duplicate the still-running detached stragglers.`
      : 'Instruction: All sibling workers in this barrier batch have settled. Review every worker status, error, and disk artifact above, then respond in ONE turn (retry failed slices with another agent if needed, dispatch next planned step, ask ONE concrete decision via {"action":"ask",...}, or deliver the consolidated Chinese Markdown summary via {"action":"reply",...}).'
  const shortFooter = 'Instruction: Review all workers above and respond in ONE turn.'

  if (list.length === 0) {
    const emptyPrompt = `${header}\n\n${fullFooter}`
    return emptyPrompt.length <= cap ? emptyPrompt : `${header}\n\n${shortFooter}`.slice(0, cap)
  }

  // Structural newlines for [header, ...blocks, '', footer].join('\n') = list.length + 2
  const newlineOverhead = list.length + 2
  const footer =
    header.length + fullFooter.length + newlineOverhead + list.length * 48 <= cap ? fullFooter : shortFooter
  const totalWorkerBudget = Math.max(0, cap - header.length - footer.length - newlineOverhead)
  const perWorkerTotalCap = Math.max(1, Math.floor(totalWorkerBudget / list.length))
  const baseLineCap = Math.min(140, perWorkerTotalCap)

  // Phase 1 (Mandatory Floor for ALL N workers):
  // Build one guaranteed compact identity+status line per worker FIRST so header + footer + all N base lines fit inside cap.
  const parsedItems = list.map((e, idx) => {
    const st = normalizeStatus(e.status, e.isStallWakeup)
    const rawTitle = String(e.title || e.jobId || `worker-${idx + 1}`).trim() || `worker-${idx + 1}`
    const rawAgent = String(e.agentLabel || 'worker').trim() || 'worker'
    const rawModel = String(e.modelUsed || '').trim()
    const rawWorkerId = rawModel && !rawAgent.includes(rawModel) ? `${rawAgent}/${rawModel}` : rawAgent
    const sec = Number.isFinite(Number(e.elapsedSec)) ? Math.max(0, Math.round(Number(e.elapsedSec))) : 0

    const prefix = `- #${idx + 1} [${st}] `
    const agentCap = Math.max(6, Math.min(34, Math.floor((baseLineCap - prefix.length - 8) * 0.3)))
    const shortAgent = cleanLine(rawWorkerId, agentCap) || 'worker'
    const suffix = ` (${shortAgent}, ${sec}s)`
    let baseLine
    if (prefix.length + suffix.length + 6 <= baseLineCap) {
      const titleCap = Math.max(6, Math.min(72, baseLineCap - prefix.length - suffix.length))
      const shortTitle = cleanLine(rawTitle, titleCap)
      baseLine = `${prefix}${shortTitle}${suffix}`
    } else if (baseLineCap > prefix.length + 2) {
      baseLine = `${prefix}${cleanLine(rawTitle, baseLineCap - prefix.length)}`
    } else {
      baseLine = cleanLine(`${prefix}${rawTitle}`, perWorkerTotalCap)
    }
    if (baseLine.length > perWorkerTotalCap) {
      baseLine = cleanLine(baseLine, perWorkerTotalCap)
    }

    return {
      e,
      st,
      baseLine,
      rawError: cleanLine(e.error || '', 600),
      rawExcerpt: cleanLine(e.excerpt || '', 600),
      rawArtifacts: [
        e.outputFilePath ? ['output', String(e.outputFilePath).trim()] : null,
        e.digestPath ? ['digest', String(e.digestPath).trim()] : null,
        e.logPath ? ['log', String(e.logPath).trim()] : null
      ].filter(Boolean)
    }
  })

  // Phase 2 (Fair Per-Worker Detail Allocation):
  // Divide remaining budget evenly across every worker so tail workers are NEVER dropped.
  const baseLength =
    header.length +
    footer.length +
    newlineOverhead +
    parsedItems.reduce((sum, item) => sum + item.baseLine.length, 0)
  const remainingBudget = Math.max(0, cap - baseLength)
  const perWorkerExtra = Math.floor(remainingBudget / list.length)

  const renderedBlocks = parsedItems.map((item) => {
    let budgetLeft = perWorkerExtra
    const extraLines = []
    const hasArtifacts = item.rawArtifacts.length > 0
    const hasError = item.rawError.length > 0
    const hasExcerpt = item.rawExcerpt.length > 0

    // 1. Artifact paths (tail-preserving cleanPath keeps basenames even on 400-char paths)
    if (hasArtifacts && budgetLeft >= 24) {
      const artLinePrefix = '\n  artifacts: '
      const artShare =
        hasError && hasExcerpt
          ? Math.floor(budgetLeft * 0.42)
          : hasError || hasExcerpt
            ? Math.floor(budgetLeft * 0.55)
            : budgetLeft
      const artBudget = Math.min(budgetLeft, Math.max(24, artShare))
      const usableForPaths = artBudget - artLinePrefix.length
      if (usableForPaths >= 12) {
        const sep = ' | '
        const parts = []
        const count = item.rawArtifacts.length
        const perPathMax = Math.floor((usableForPaths - sep.length * (count - 1)) / count)
        if (perPathMax >= 12) {
          for (const [k, p] of item.rawArtifacts) {
            const valMax = Math.max(6, perPathMax - k.length - 1)
            parts.push(`${k}=${cleanPath(p, valMax)}`)
          }
        } else {
          const [k, p] = item.rawArtifacts[0]
          const valMax = Math.max(6, usableForPaths - k.length - 1)
          parts.push(`${k}=${cleanPath(p, valMax)}`)
        }
        const artLine = `${artLinePrefix}${parts.join(sep)}`
        if (artLine.length <= budgetLeft) {
          extraLines.push(artLine)
          budgetLeft -= artLine.length
        }
      }
    }

    // 2. Error summary (prioritized over excerpt)
    if (hasError && budgetLeft >= 16) {
      const errPrefix = '\n  error: '
      const errShare = hasExcerpt ? Math.floor(budgetLeft * 0.65) : budgetLeft
      const errBudget = Math.min(budgetLeft, Math.max(16, errShare))
      const errTextMax = Math.min(220, errBudget - errPrefix.length)
      if (errTextMax >= 6) {
        const errLine = `${errPrefix}${cleanLine(item.rawError, errTextMax)}`
        if (errLine.length <= budgetLeft) {
          extraLines.push(errLine)
          budgetLeft -= errLine.length
        }
      }
    }

    // 3. Excerpt (uses leftover per-worker budget)
    if (hasExcerpt && budgetLeft >= 24) {
      const exPrefix = '\n  excerpt: '
      const exTextMax = Math.min(360, budgetLeft - exPrefix.length)
      if (exTextMax >= 12) {
        const exLine = `${exPrefix}${cleanLine(item.rawExcerpt, exTextMax)}`
        if (exLine.length <= budgetLeft) {
          extraLines.push(exLine)
          budgetLeft -= exLine.length
        }
      }
    }

    return `${item.baseLine}${extraLines.join('')}`
  })

  return [header, ...renderedBlocks, '', footer].join('\n')
}

export function buildBarrierWakeupFact({ entries = [], barrierId = '' } = {}) {
  const list = Array.isArray(entries) ? entries.filter(Boolean) : []
  const allDone = list.length > 0 && list.every((e) => normalizeStatus(e.status, e.isStallWakeup) === 'done')
  const anyDone = list.some((e) => normalizeStatus(e.status, e.isStallWakeup) === 'done')
  const effectiveStatus = allDone ? 'done' : anyDone ? 'partial' : 'failed'
  const totalSec = list.reduce((sum, e) => sum + Math.max(0, Math.round(Number(e.elapsedSec || 0))), 0)
  const firstOutput = list.find((e) => e.outputFilePath)?.outputFilePath || null
  const firstDigest = list.find((e) => e.digestPath)?.digestPath || null
  const firstLog = list.find((e) => e.logPath)?.logPath || null
  const errors = list.filter((e) => e.error).map((e) => `${e.title || e.jobId}: ${e.error}`)
  return {
    effectiveStatus,
    wakeupFact: {
      title: `批量任务全员完成 (${list.length} 个子任务)`,
      barrierId: barrierId || null,
      worker: list.map((e) => e.agentLabel || 'worker').join(', '),
      elapsedSec: totalSec,
      status: effectiveStatus,
      exitCode: allDone ? 0 : 1,
      error: errors.length > 0 ? errors.join(' | ').slice(0, 400) : null,
      ...(firstOutput ? { outputFile: firstOutput, outputFilePath: firstOutput } : {}),
      ...(firstDigest ? { digestPath: firstDigest } : {}),
      ...(firstLog ? { logPath: firstLog } : {}),
      entries: list.map((e) => ({
        jobId: e.jobId,
        title: e.title,
        status: normalizeStatus(e.status, e.isStallWakeup),
        worker: e.agentLabel,
        model: e.modelUsed || '',
        elapsedSec: e.elapsedSec || 0,
        outputFilePath: e.outputFilePath || null,
        digestPath: e.digestPath || null,
        logPath: e.logPath || null,
        error: e.error || null
      })),
      outputTail: buildBarrierConsolidatedWakeupPrompt({ entries: list, barrierId })
    }
  }
}

export function spawnAsyncBatchWithOptionalBarrier({
  asyncEntries = [],
  isParallelBatch = false,
  runOneEntry,
  spawnAsyncBackgroundJob,
  registerBatchBarrier = null,
  failPreSpawnJobInBarrier = null,
  recordBarrierJobSettlement = null,
  dropJobFromBarrier = null,
  thread,
  assistantMsg,
  worktreeInfo,
  brainId,
  targetHost,
  ws,
  recordThreadEvent = null,
  pipelineOwnership = null
}) {
  const registerFn =
    typeof registerBatchBarrier === 'function'
      ? registerBatchBarrier
      : typeof spawnAsyncBackgroundJob?.registerBatchBarrier === 'function'
        ? spawnAsyncBackgroundJob.registerBatchBarrier
        : null
  const failPreSpawnFn =
    typeof failPreSpawnJobInBarrier === 'function'
      ? failPreSpawnJobInBarrier
      : typeof spawnAsyncBackgroundJob?.failPreSpawnJobInBarrier === 'function'
        ? spawnAsyncBackgroundJob.failPreSpawnJobInBarrier
        : typeof recordBarrierJobSettlement === 'function'
          ? recordBarrierJobSettlement
          : typeof spawnAsyncBackgroundJob?.recordBarrierJobSettlement === 'function'
            ? spawnAsyncBackgroundJob.recordBarrierJobSettlement
            : null
  const dropFn =
    typeof dropJobFromBarrier === 'function'
      ? dropJobFromBarrier
      : typeof spawnAsyncBackgroundJob?.dropJobFromBarrier === 'function'
        ? spawnAsyncBackgroundJob.dropJobFromBarrier
        : null

  // Group barrier-policy entries by batch group ID so separate `dispatch_batch` blocks stay independent
  const barrierGroups = new Map()
  if (isParallelBatch && asyncEntries.length >= 2 && typeof registerFn === 'function') {
    for (const entry of asyncEntries) {
      if (resolveActionWakeupPolicy(entry?.act) !== 'barrier') continue
      const groupKey = resolveActionBatchGroupId(entry?.act)
      let group = barrierGroups.get(groupKey)
      if (!group) {
        group = []
        barrierGroups.set(groupKey, group)
      }
      group.push(entry)
    }
  }

  const nowTag = Date.now().toString(36)
  const barrierAssignByEntry = new Map()
  const barrierIds = []
  const barrierLiveCount = new Map()

  for (const [groupKey, groupEntries] of barrierGroups.entries()) {
    if (groupEntries.length < 2) continue
    const barrierId = createBatchBarrierId()
    const jobIds = []
    for (const entry of groupEntries) {
      const jid = `job_${nowTag}_${crypto.randomBytes(3).toString('hex')}`
      barrierAssignByEntry.set(entry, { barrierId, jobId: jid, groupKey })
      jobIds.push(jid)
    }
    registerFn({
      barrierId,
      threadId: thread.id,
      turnId: assistantMsg.id,
      jobIds,
      worktreePath: worktreeInfo?.path || null,
      ...(pipelineOwnership ? { pipelineOwnership } : {})
    })
    barrierIds.push(barrierId)
    barrierLiveCount.set(barrierId, 0)
    recordThreadEvent?.(thread.id, {
      turnId: assistantMsg.id,
      worktreePath: worktreeInfo?.path || null,
      worktreeName: worktreeInfo?.displayName || '',
      type: 'batch.barrier_registered',
      payload: {
        barrierId,
        ...(groupKey !== '__default_barrier__' ? { batchGroupId: groupKey } : {}),
        expectedCount: jobIds.length,
        jobIds
      }
    })
  }

  const spawnedJobs = []
  const preSpawnFailures = []

  for (let i = 0; i < asyncEntries.length; i += 1) {
    const entry = asyncEntries[i]
    const assign = barrierAssignByEntry.get(entry) || null
    const presetJobId = assign?.jobId || null
    const entryBarrierId = assign?.barrierId || null
    try {
      const job = spawnAsyncBackgroundJob(entry, runOneEntry, {
        thread,
        assistantMsg,
        worktreeInfo,
        brainId,
        targetHost,
        ws,
        ...(presetJobId ? { jobId: presetJobId } : {}),
        ...(entryBarrierId ? { batchBarrierId: entryBarrierId } : {}),
        ...(pipelineOwnership ? { pipelineOwnership } : {})
      })
      if (job && entryBarrierId && !job.batchBarrierId) {
        job.batchBarrierId = entryBarrierId
      }
      if (entryBarrierId) {
        barrierLiveCount.set(entryBarrierId, (barrierLiveCount.get(entryBarrierId) || 0) + 1)
      }
      spawnedJobs.push(job)
    } catch (err) {
      const errMsg = String(err?.message || err || 'pre_spawn_failed').slice(0, 240)
      const title = entry?.pill?.title || entry?.act?.label || presetJobId || `worker-${i + 1}`
      if (entry?.pill) {
        entry.pill.status = 'failed'
        entry.pill.error = errMsg
        entry.pill.finishedAt = Date.now()
      }
      preSpawnFailures.push({
        index: i,
        jobId: presetJobId,
        ...(entryBarrierId ? { barrierId: entryBarrierId } : {}),
        title,
        error: errMsg
      })
      if (entryBarrierId && presetJobId) {
        const liveCount = barrierLiveCount.get(entryBarrierId) || 0
        const failurePayload = {
          barrierId: entryBarrierId,
          jobId: presetJobId,
          status: 'failed',
          title,
          agentLabel: entry?.pill?.agentLabel || entry?.pill?.agentId || 'worker',
          modelUsed: entry?.pill?.modelUsed || '',
          elapsedSec: 0,
          error: errMsg,
          reason: errMsg,
          liveSpawnedCount: liveCount,
          suppressWakeup: liveCount === 0
        }
        if (typeof failPreSpawnFn === 'function') {
          failPreSpawnFn(failurePayload)
        } else if (typeof dropFn === 'function') {
          dropFn(failurePayload)
        }
      }
    }
  }

  return {
    spawnedJobs,
    barrierId: barrierIds[0] || null,
    barrierIds,
    preSpawnFailures,
    allPreSpawnFailed: spawnedJobs.length === 0 && preSpawnFailures.length > 0
  }
}

export function buildAsyncDispatchFeedback({
  batchEntries = [],
  syncSettled = [],
  spawnedJobs = [],
  preSpawnFailures = [],
  nextMeter = ''
} = {}) {
  const assistantContent = batchEntries
    .map(({ act }) =>
      JSON.stringify({
        action: 'bash',
        command: act.command,
        timeout_s: act.timeoutSec,
        ...(act.label ? { label: act.label } : {})
      })
    )
    .join('\n')
  const syncLines = syncSettled.map(
    ({ act, pill, res }) =>
      `[BASH (${act.label || pill.title}) exit=${res.exitCode}]\n${res.output || '(no output)'}`
  )
  const failedLines = preSpawnFailures.map(
    (f) =>
      `- [DISPATCH_FAILED${f.jobId ? ` jobId=${f.jobId}` : ''} title="${f.title}" status=failed error=${JSON.stringify(f.error)}]`
  )
  if (spawnedJobs.length === 0 && preSpawnFailures.length > 0) {
    return {
      outcome: 'dispatch_failed',
      assistantContent,
      userContent: [
        ...syncLines,
        ...failedLines,
        '[DISPATCH_FAILED] All background worker dispatches failed during pre-spawn setup (0 jobs are running in background). Do NOT claim jobs are running; inspect the errors above and retry with adjusted parameters/agent or report the failure concisely via {"action":"reply","content":"..."}.',
        nextMeter
      ]
        .filter(Boolean)
        .join('\n\n')
    }
  }
  const dispatchLines = spawnedJobs.map(
    (j) =>
      `- [ASYNC_JOB_DISPATCHED jobId=${j.id} title="${j.pill.title}" agent=${j.act?._resolvedAgent || j.pill.agentLabel} status=running${j.act?._autoRoutedNote ? ` ${j.act._autoRoutedNote}` : ''}]`
  )
  return {
    outcome: 'async_dispatched',
    assistantContent,
    userContent: [
      ...syncLines,
      ...dispatchLines,
      ...failedLines,
      'Background worker job(s) are now running asynchronously in the background. Reply concisely right now via {"action":"reply","content":"..."} confirming what was dispatched and reminding the user they can keep chatting or dispatch additional tasks anytime; you will be automatically woken up when each job completes.',
      nextMeter
    ]
      .filter(Boolean)
      .join('\n\n')
  }
}
