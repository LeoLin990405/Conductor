/**
 * event-scheduler.mjs — Event-Store-Driven Wakeup Scheduler & Liveness Engine (Conductor v10.0).
 *
 * Replaces wall-clock timeout / manual `+15m` extension thinking with a true event-driven
 * lifecycle backed by each thread's `events.jsonl` + durable `scheduler-cursor.json`:
 *
 *   1. Event-Driven Supersede (`job.superseded`):
 *      Dispatching a replacement worker for the same stream (`--output-file` or stream ID)
 *      automatically emits `job.superseded` and cancels the older running worker (zero zombies).
 *   2. Process-Tree & Scratch Liveness (`evaluateJobLiveness`):
 *      Monitors `procCount > 1` (active subagents), CPU delta, stdout delta, and scratch file
 *      growth. Alive workers auto-extend silently without wall-clock kills or manual `+15m`.
 *      Truly idle workers (0 subagents + 0 CPU + 0 output/file growth for `stallThresholdMs`,
 *      default 90s) emit `job.stalled` and wake Super-Agent automatically (Policy A: up to
 *      `maxAutoRetries` cross-vendor retries, then escalate to human AttentionCard).
 *   3. Semantic Empty-Exit Guard (`detectEmptyWorkerExit`):
 *      Detects exit=0 "intro stub" exits (e.g. 134B "我先并行核对…") and emits `job.empty_exit`
 *      so Super-Agent immediately switches vendor instead of treating it as real progress.
 *   4. Thread Cancel Linkage (`thread.cancelled`) & Restart Orphan Recovery (`job.interrupted_on_restart`):
 *      Cancelling a thread stops all its background jobs; plugin restart scans `events.jsonl`
 *      for unclosed dispatches and records durable recovery markers in `scheduler-cursor.json`.
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { readThreadEvents } from './chat-store.mjs'

export const DEFAULT_STALL_THRESHOLD_MS = 300_000
export const DEFAULT_LIVENESS_POLL_MS = 10_000
export const DEFAULT_MAX_AUTO_RETRIES = 2

const INTRO_STUB_RE = /^(?:这是只读|我先|我将|先并行|开始|正在|好的|收到|let me|i will|i'll|starting|checking)/i
const SUBSTANTIVE_MARKERS_RE = /(?:^|\n)(?:#{1,4}\s|\|\s*---|\`\`\`|-\s+\*\*|\d+\.\s+\*\*|\/[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+|[a-z0-9_.-]+\.(?:py|mjs|js|ts|tsx|md|json):\d+)/m

function safeThreadDir(threadId, threadsBaseDir) {
  const safeId = String(threadId || 'default').replace(/[^a-zA-Z0-9._-]/g, '_')
  return path.join(threadsBaseDir, safeId)
}

function writeJsonAtomicPrivate(filePath, data) {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 })
    const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
    fs.renameSync(tmp, filePath)
    return true
  } catch {
    return false
  }
}

/**
 * Extract a normalized stream key from `--output-file` path or worker title so retries/re-dispatches
 * match and automatically supersede stale running workers for the same stream.
 */
export function extractStreamKey({ outputFilePath = '', title = '', command = '' } = {}) {
  const rawOut = String(outputFilePath || '').trim()
  if (rawOut) {
    const base = path.basename(rawOut).toLowerCase()
    // Normalize retry suffixes like `memfw-s2b.md` -> `file:memfw-s2`
    const norm = base.replace(/\.md$/i, '').replace(/([_-]s?\d+)[a-z]$/i, '$1')
    if (norm) return `file:${norm}`
  }
  const cmdOut = String(command || '').match(/--output-file\s+(?:"([^"]+)"|'([^']+)'|(\S+))/)
  if (cmdOut) {
    const extracted = (cmdOut[1] || cmdOut[2] || cmdOut[3] || '').trim()
    if (extracted) return extractStreamKey({ outputFilePath: extracted })
  }
  const cleanTitle = String(title || '').trim()
  const zhStream = cleanTitle.match(/产线\s*([0-9]+)/)
  if (zhStream) return `stream:line-${zhStream[1]}`
  const enStream = cleanTitle.match(/\b(?:stream|probe|lane)[-_ ]?([a-z0-9]+)\b/i)
  if (enStream) return `stream:${enStream[1].toLowerCase()}`
  return cleanTitle ? `title:${cleanTitle.toLowerCase().slice(0, 48)}` : ''
}

/**
 * Detect semantic empty-exit stubs (exit=0 but only a short intro sentence or tiny output file).
 */
export function detectEmptyWorkerExit({ output = '', outputFilePath = '', exitCode = 0, elapsedMs = 0 } = {}) {
  if (Number(exitCode) !== 0) {
    return { isEmpty: false, reason: null, outputBytes: 0 }
  }
  const cleanOut = String(output || '').trim()
  let fileBytes = null
  let fileText = ''
  if (outputFilePath) {
    try {
      if (fs.existsSync(outputFilePath)) {
        const st = fs.statSync(outputFilePath)
        fileBytes = Number(st.size || 0)
        if (fileBytes > 0 && fileBytes < 4096) {
          fileText = fs.readFileSync(outputFilePath, 'utf8').trim()
        }
      } else {
        fileBytes = 0
      }
    } catch {
      fileBytes = null
    }
  }

  if (fileBytes !== null) {
    if (fileBytes === 0 && cleanOut.length < 220 && !SUBSTANTIVE_MARKERS_RE.test(cleanOut)) {
      return {
        isEmpty: true,
        reason: `产物文件 ${path.basename(outputFilePath)} 为空且无实质输出（疑似空转退出）`,
        outputBytes: 0
      }
    }
    if (
      fileBytes > 0 &&
      fileBytes < 200 &&
      !SUBSTANTIVE_MARKERS_RE.test(fileText) &&
      (INTRO_STUB_RE.test(fileText) || (elapsedMs > 0 && elapsedMs < 90_000 && fileBytes < 160))
    ) {
      return {
        isEmpty: true,
        reason: `产物文件 ${path.basename(outputFilePath)} 仅 ${fileBytes}B 且仅为开场白（疑似空转退出）`,
        outputBytes: fileBytes
      }
    }
  }

  if (
    fileBytes === null &&
    cleanOut.length > 0 &&
    cleanOut.length < 180 &&
    INTRO_STUB_RE.test(cleanOut) &&
    !SUBSTANTIVE_MARKERS_RE.test(cleanOut)
  ) {
    return {
      isEmpty: true,
      reason: `Worker 仅输出 ${cleanOut.length} 字开场白即退出（疑似空转退出）`,
      outputBytes: Buffer.byteLength(cleanOut, 'utf8')
    }
  }

  return {
    isEmpty: false,
    reason: null,
    outputBytes: fileBytes !== null ? fileBytes : Buffer.byteLength(cleanOut, 'utf8')
  }
}

/**
 * Measure ONLY this job's own artifact & worktree activity (outputFilePath, logPath,
 * digestPath, and worktree `.git/index`/`HEAD`) — NEVER scans sibling files in a shared
 * `scratchDir`, which previously synchronized silence clocks across unrelated workers.
 */
export function probeScratchActivity(
  _scratchDir,
  outputFilePath = '',
  { logPath = '', digestPath = '', worktreePath = '' } = {}
) {
  let totalBytes = 0
  let maxMtimeMs = 0
  const statOwn = (filePath) => {
    if (!filePath) return
    try {
      const st = fs.statSync(filePath)
      totalBytes += Number(st.size || 0)
      maxMtimeMs = Math.max(maxMtimeMs, Number(st.mtimeMs || 0))
    } catch {
      // ignore missing file
    }
  }
  statOwn(outputFilePath)
  statOwn(logPath)
  statOwn(digestPath)
  if (worktreePath) {
    statOwn(path.join(worktreePath, '.git', 'index'))
    statOwn(path.join(worktreePath, '.git', 'HEAD'))
  }
  return { totalBytes, maxMtimeMs }
}

/**
 * Evaluate live process-tree + output + scratch liveness for a running background job.
 */
export function evaluateJobLiveness({
  job,
  tracker,
  nowMs = Date.now(),
  stallThresholdMs = DEFAULT_STALL_THRESHOLD_MS,
  autoExtendRatio = 0.72,
  scratchProbeFn = probeScratchActivity
}) {
  const p = job?.pill || {}
  const procCount = Math.max(1, Number(p.procCount || 1))
  const cpuSec = Number(p.cpuSec || 0)
  const outSig = `${String(p.output || '').length}:${String(p.progressTail || '')}`
  const scratch = scratchProbeFn(job?.ws?.scratchDir || '', p.outputFilePath || '', {
    logPath: p.logPath || '',
    digestPath: p.digestPath || '',
    worktreePath: job?.worktreeInfo?.path || ''
  })

  const hasSubagents = procCount > 1
  const cpuMoved = cpuSec > Number(tracker.lastCpuSec || 0) + 0.05
  const outMoved = outSig !== tracker.lastOutSig
  const scratchMoved =
    scratch.totalBytes !== Number(tracker.lastScratchBytes || 0) ||
    scratch.maxMtimeMs > Number(tracker.lastScratchMtimeMs || 0) + 50

  tracker.lastCpuSec = Math.max(Number(tracker.lastCpuSec || 0), cpuSec)
  tracker.lastOutSig = outSig
  tracker.lastScratchBytes = scratch.totalBytes
  tracker.lastScratchMtimeMs = scratch.maxMtimeMs

  const alive = hasSubagents || cpuMoved || outMoved || scratchMoved
  let autoExtended = false

  if (alive) {
    tracker.lastAliveAt = nowMs
    tracker.stallEmitted = false
    p.activityState = 'active'
    p.idleMs = 0
    p.livenessLabel = hasSubagents ? `活跃 · ${procCount} 子进程` : '活性保活'

    // Silently auto-extend underlying subprocess ceiling while genuinely alive (eliminates manual +15m)
    const elapsedSec = Math.max(0, (nowMs - Number(job.startedAt || nowMs)) / 1000)
    const maxSec = Number(p.maxSec || 1800)
    if (
      typeof job.extender?.extend === 'function' &&
      maxSec > 0 &&
      elapsedSec >= maxSec * autoExtendRatio &&
      nowMs - Number(tracker.lastAutoExtendAt || 0) >= 60_000
    ) {
      try {
        const ext = job.extender.extend(900)
        if (ext?.ok) {
          p.maxSec = ext.maxSec || maxSec + 900
          p.extendedSec = Number(p.extendedSec || 0) + Number(ext.addedSec || 900)
          tracker.lastAutoExtendAt = nowMs
          autoExtended = true
        }
      } catch {
        // non-fatal
      }
    }
    return { alive: true, stalled: false, silentMs: 0, autoExtended, procCount }
  }

  const silentMs = Math.max(0, nowMs - Number(tracker.lastAliveAt || job.startedAt || nowMs))
  p.idleMs = silentMs
  p.activityState = silentMs >= stallThresholdMs * 0.5 ? 'idle_warn' : 'waiting'
  p.livenessLabel = silentMs >= 20_000 ? `静默 ${Math.round(silentMs / 1000)}s` : '等待响应'

  if (silentMs >= stallThresholdMs && !tracker.stallEmitted) {
    tracker.stallEmitted = true
    return { alive: false, stalled: true, silentMs, autoExtended: false, procCount }
  }

  return { alive: false, stalled: false, silentMs, autoExtended: false, procCount }
}

/**
 * Startup recovery: scan each thread's `events.jsonl` for dispatched worker jobs that have no
 * matching terminal event (`step.completed`, `step.cancelled`, `job.superseded`,
 * `job.interrupted_on_restart`, `thread.cancelled`) and record explicit restart markers.
 */
export function recoverOrphanedJobsFromEvents(threads = [], { threadsBaseDir, recordThreadEvent } = {}) {
  const recoveredByThread = {}
  for (const th of threads || []) {
    if (!th?.id) continue
    const evSnap = readThreadEvents(th.id, { baseDir: threadsBaseDir, limit: 400 })
    const events = Array.isArray(evSnap?.events) ? evSnap.events : []
    if (events.length === 0) continue

    const openDispatches = new Map()
    for (const ev of events) {
      const p = ev?.payload || {}
      const key = p.jobId || (ev.turnId && p.pillKey ? `${ev.turnId}:${p.pillKey}` : null)
      if (ev.type === 'step.dispatched' && p.role === 'worker' && key) {
        openDispatches.set(key, {
          key,
          jobId: p.jobId || null,
          pillKey: p.pillKey || null,
          turnId: ev.turnId || null,
          title: p.title || '后台任务',
          agentId: p.agentId || '',
          dispatchedAt: ev.ts || null
        })
      } else if (
        ['step.completed', 'step.cancelled', 'job.superseded', 'job.interrupted_on_restart'].includes(ev.type) &&
        key
      ) {
        openDispatches.delete(key)
      } else if (ev.type === 'thread.cancelled') {
        openDispatches.clear()
      }
    }

    if (openDispatches.size > 0) {
      const orphans = Array.from(openDispatches.values())
      recoveredByThread[th.id] = orphans
      for (const orph of orphans) {
        recordThreadEvent?.(th.id, {
          turnId: orph.turnId,
          worktreePath: th.worktreePath || null,
          worktreeName: th.worktreeName || '',
          type: 'job.interrupted_on_restart',
          payload: {
            jobId: orph.jobId,
            pillKey: orph.pillKey,
            title: orph.title,
            agentId: orph.agentId,
            reason: '检测到上次重启前未收口的后台任务，已记入事件恢复队列'
          }
        })
      }
      writeJsonAtomicPrivate(path.join(safeThreadDir(th.id, threadsBaseDir), 'scheduler-cursor.json'), {
        threadId: th.id,
        updatedAt: Date.now(),
        lastSeq: Number(evSnap.total || events.length),
        interruptedJobs: orphans
      })
    }
  }
  return recoveredByThread
}

/**
 * Create the durable Event-Store-Driven Scheduler attached to `supervisor-chat.mjs`.
 */
export function createEventDrivenScheduler({
  activeJobs,
  threadsBaseDir,
  recordThreadEvent,
  persistAndNotify,
  isThreadAlive = null,
  onStallWakeup = null,
  stallThresholdMs = DEFAULT_STALL_THRESHOLD_MS,
  pollIntervalMs = DEFAULT_LIVENESS_POLL_MS,
  maxAutoRetries = DEFAULT_MAX_AUTO_RETRIES,
  scratchProbeFn = probeScratchActivity
}) {
  const trackers = new Map() // jobId -> liveness tracker
  const retriesByStream = new Map() // `${threadId}::${streamKey}` -> { count, lastVendor, updatedAt }
  let stopped = false

  function persistCursor(threadId) {
    if (!threadId || !threadsBaseDir) return
    if (typeof isThreadAlive === 'function' && !isThreadAlive(threadId)) return
    const dir = safeThreadDir(threadId, threadsBaseDir)
    if (!fs.existsSync(dir)) return
    const liveIds = []
    for (const j of activeJobs.values()) {
      if (j.threadId === threadId && j.status === 'running') {
        liveIds.push({
          jobId: j.id,
          streamKey: j.streamKey || '',
          title: j.pill?.title || '',
          agentId: j.pill?.agentId || '',
          startedAt: j.startedAt
        })
      }
    }
    writeJsonAtomicPrivate(path.join(safeThreadDir(threadId, threadsBaseDir), 'scheduler-cursor.json'), {
      threadId,
      updatedAt: Date.now(),
      activeJobs: liveIds
    })
  }

  /**
   * Automatically emit `job.superseded` and abort any older running job targeting the same stream.
   */
  function supersedeMatchingJobs({ threadId, streamKey, excludeJobId = null, reason = '新派发同产线任务已接管，自动回收旧任务' } = {}) {
    if (!threadId || !streamKey) return []
    const superseded = []
    for (const oldJob of Array.from(activeJobs.values())) {
      if (oldJob.threadId !== threadId || oldJob.id === excludeJobId || oldJob.status !== 'running') continue
      const oldKey = oldJob.streamKey || extractStreamKey({
        outputFilePath: oldJob.pill?.outputFilePath || '',
        title: oldJob.pill?.title || '',
        command: oldJob.act?.command || ''
      })
      if (!oldKey || oldKey !== streamKey) continue

      oldJob.status = 'cancelled'
      oldJob._supersededBy = excludeJobId || 'replacement'
      try {
        oldJob.abortController?.abort()
      } catch {
        // ignore
      }
      activeJobs.delete(oldJob.id)
      trackers.delete(oldJob.id)
      if (oldJob.pill) {
        oldJob.pill.status = 'cancelled'
        oldJob.pill.error = reason
        oldJob.pill.livenessLabel = '已被新派发替代'
        oldJob.pill.finishedAt = Date.now()
      }
      recordThreadEvent(threadId, {
        turnId: oldJob.turnId,
        worktreePath: oldJob.worktreeInfo?.path || null,
        worktreeName: oldJob.worktreeInfo?.displayName || '',
        type: 'job.superseded',
        payload: {
          jobId: oldJob.id,
          pillKey: oldJob.pillKey,
          streamKey,
          supersededBy: excludeJobId || null,
          title: oldJob.pill?.title || '',
          agentId: oldJob.pill?.agentId || '',
          reason
        }
      })
      superseded.push(oldJob.id)
    }
    if (superseded.length > 0) {
      persistCursor(threadId)
      persistAndNotify?.()
    }
    return superseded
  }

  function registerJob(job) {
    if (!job?.id) return { supersededIds: [] }
    const streamKey = extractStreamKey({
      outputFilePath: job.pill?.outputFilePath || '',
      title: job.pill?.title || '',
      command: job.act?.command || ''
    })
    job.streamKey = streamKey
    const supersededIds = streamKey
      ? supersedeMatchingJobs({ threadId: job.threadId, streamKey, excludeJobId: job.id })
      : []

    const now = Date.now()
    if (job.pill) {
      job.pill.livenessLabel = '活性保活'
    }
    trackers.set(job.id, {
      jobId: job.id,
      threadId: job.threadId,
      streamKey,
      lastAliveAt: now,
      lastCpuSec: Number(job.pill?.cpuSec || 0),
      lastOutSig: `${String(job.pill?.output || '').length}:${String(job.pill?.progressTail || '')}`,
      lastScratchBytes: 0,
      lastScratchMtimeMs: 0,
      lastAutoExtendAt: 0,
      stallEmitted: false
    })
    persistCursor(job.threadId)
    return { streamKey, supersededIds }
  }

  function nextStreamRetryState(threadId, streamKey, vendor) {
    const k = `${threadId}::${streamKey || 'default'}`
    const prev = retriesByStream.get(k) || { count: 0, vendors: [] }
    const nextCount = prev.count + 1
    const vendors = vendor ? Array.from(new Set([...prev.vendors, vendor])) : prev.vendors
    retriesByStream.set(k, { count: nextCount, vendors, updatedAt: Date.now() })
    return {
      retryCount: nextCount,
      maxRetries: maxAutoRetries,
      autoRetry: nextCount <= maxAutoRetries,
      escalateToHuman: nextCount > maxAutoRetries,
      excludeVendors: vendors
    }
  }

  function clearStreamRetryState(threadId, streamKey) {
    if (!threadId || !streamKey) return
    retriesByStream.delete(`${threadId}::${streamKey}`)
  }

  function handleJobSettled(job, settledRes) {
    trackers.delete(job.id)
    persistCursor(job.threadId)

    const p = job.pill || {}
    const elapsedMs = Math.max(0, (job.finishedAt || Date.now()) - (job.startedAt || Date.now()))
    const emptyCheck =
      job.status === 'done'
        ? detectEmptyWorkerExit({
            output: p.output || '',
            outputFilePath: p.outputFilePath || '',
            exitCode: settledRes?.exitCode ?? 0,
            elapsedMs
          })
        : { isEmpty: false, reason: null, outputBytes: 0 }

    if (emptyCheck.isEmpty) {
      const retryInfo = nextStreamRetryState(job.threadId, job.streamKey, p.vendor || '')
      p.emptyExitDetected = true
      p.livenessLabel = '空转退出'
      recordThreadEvent(job.threadId, {
        turnId: job.turnId,
        worktreePath: job.worktreeInfo?.path || null,
        worktreeName: job.worktreeInfo?.displayName || '',
        type: 'job.empty_exit',
        payload: {
          jobId: job.id,
          pillKey: job.pillKey,
          streamKey: job.streamKey || '',
          title: p.title || '',
          agentId: p.agentId || '',
          vendor: p.vendor || '',
          outputBytes: emptyCheck.outputBytes,
          reason: emptyCheck.reason,
          retryCount: retryInfo.retryCount,
          autoRetry: retryInfo.autoRetry
        }
      })
      return {
        eventKind: 'job.empty_exit',
        isEmptyExit: true,
        emptyReason: emptyCheck.reason,
        ...retryInfo
      }
    }

    if (job.status === 'done') {
      clearStreamRetryState(job.threadId, job.streamKey)
    }
    return {
      eventKind: job.status === 'done' ? 'job.completed' : 'job.failed',
      isEmptyExit: false,
      emptyReason: null,
      retryCount: 0,
      maxRetries: maxAutoRetries,
      autoRetry: false,
      escalateToHuman: false,
      excludeVendors: []
    }
  }

  function handleThreadCancelled(threadId, reason = '用户取消对话，联动停止全部后台任务') {
    const cancelledIds = []
    for (const job of Array.from(activeJobs.values())) {
      if (threadId && job.threadId !== threadId) continue
      job.status = 'cancelled'
      try {
        job.abortController?.abort()
      } catch {
        // ignore
      }
      activeJobs.delete(job.id)
      trackers.delete(job.id)
      if (job.pill) {
        job.pill.status = 'cancelled'
        job.pill.error = reason
        job.pill.livenessLabel = '已停止'
        job.pill.finishedAt = Date.now()
      }
      cancelledIds.push(job.id)
    }
    if (threadId && cancelledIds.length > 0) {
      recordThreadEvent(threadId, {
        turnId: null,
        worktreePath: null,
        worktreeName: '',
        type: 'thread.cancelled',
        payload: { cancelledCount: cancelledIds.length, cancelledIds, reason }
      })
      persistCursor(threadId)
    }
    return cancelledIds
  }

  function tickLiveness(nowMs = Date.now()) {
    if (stopped) return []
    const stalledEvents = []
    let anyChanged = false

    for (const job of Array.from(activeJobs.values())) {
      if (!job || job.status !== 'running') continue
      const tracker = trackers.get(job.id)
      if (!tracker) continue
      const prevLabel = job.pill?.livenessLabel || ''
      const res = evaluateJobLiveness({
        job,
        tracker,
        nowMs,
        stallThresholdMs,
        scratchProbeFn
      })
      if (res.autoExtended) {
        anyChanged = true
        recordThreadEvent(job.threadId, {
          turnId: job.turnId,
          worktreePath: job.worktreeInfo?.path || null,
          worktreeName: job.worktreeInfo?.displayName || '',
          type: 'job.alive_extended',
          payload: {
            jobId: job.id,
            title: job.pill?.title || '',
            procCount: res.procCount,
            newMaxSec: job.pill?.maxSec || null
          }
        })
      }
      if ((job.pill?.livenessLabel || '') !== prevLabel) anyChanged = true

      if (res.stalled) {
        anyChanged = true
        const retryInfo = nextStreamRetryState(job.threadId, job.streamKey, job.pill?.vendor || '')
        const silentSec = Math.round(res.silentMs / 1000)
        const stallReason = `进程树连续 ${silentSec}s 无 CPU、无活跃子进程且无输出/文件增量（触发 job.stalled 事件）`

        recordThreadEvent(job.threadId, {
          turnId: job.turnId,
          worktreePath: job.worktreeInfo?.path || null,
          worktreeName: job.worktreeInfo?.displayName || '',
          type: 'job.stalled',
          payload: {
            jobId: job.id,
            pillKey: job.pillKey,
            streamKey: job.streamKey || '',
            title: job.pill?.title || '',
            agentId: job.pill?.agentId || '',
            vendor: job.pill?.vendor || '',
            silentSec,
            retryCount: retryInfo.retryCount,
            autoRetry: retryInfo.autoRetry
          }
        })

        // Policy A: Auto-supersede & abort the stalled worker, then wake Super-Agent to switch vendor (up to 2x)
        job.status = 'cancelled'
        job._stalledTerminated = true
        try {
          job.abortController?.abort()
        } catch {
          // ignore
        }
        activeJobs.delete(job.id)
        trackers.delete(job.id)
        if (job.pill) {
          job.pill.status = 'failed'
          job.pill.error = stallReason
          job.pill.livenessLabel = '停滞已回收'
          job.pill.finishedAt = nowMs
        }
        recordThreadEvent(job.threadId, {
          turnId: job.turnId,
          worktreePath: job.worktreeInfo?.path || null,
          worktreeName: job.worktreeInfo?.displayName || '',
          type: 'job.superseded',
          payload: {
            jobId: job.id,
            pillKey: job.pillKey,
            streamKey: job.streamKey || '',
            title: job.pill?.title || '',
            reason: stallReason
          }
        })
        persistCursor(job.threadId)

        const ev = {
          kind: 'job.stalled',
          job,
          silentSec,
          reason: stallReason,
          ...retryInfo
        }
        stalledEvents.push(ev)
        if (typeof onStallWakeup === 'function') {
          void onStallWakeup(ev)
        }
      }
    }

    if (anyChanged) persistAndNotify?.()
    return stalledEvents
  }

  const timer =
    pollIntervalMs > 0
      ? setInterval(() => {
          try {
            tickLiveness()
          } catch {
            // non-fatal
          }
        }, pollIntervalMs)
      : null
  if (timer && typeof timer.unref === 'function') timer.unref()

  function stop() {
    stopped = true
    if (timer) clearInterval(timer)
    trackers.clear()
  }

  return {
    registerJob,
    supersedeMatchingJobs,
    handleJobSettled,
    handleThreadCancelled,
    tickLiveness,
    stop
  }
}
