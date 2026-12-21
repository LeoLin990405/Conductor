/**
 * orchestrator/async-job-plane.mjs — Non-blocking Async Job Plane & Auto-Wakeup Controller (v12.0)
 *
 * Extracted from supervisor-chat.mjs: manages background worker jobs (`activeJobs`),
 * live job context blocks, job history aggregation, cancel/extend/cancelAll controls,
 * and automatic completion/stall wakeup orchestration with circuit-breaker safety.
 */

import crypto from 'node:crypto'

import { sanitizeDecisionHarnessConfig } from '../decision/index.mjs'
import { extractReadableOutput, formatModelIdentity, getFleetHosts, getLocalHostId } from '../runtime/index.mjs'
import {
  buildWakeupJobExcerpt,
  collectThreadJobsHistory as collectThreadJobsHistoryFromStore,
  formatCleanWakeupWorkerLabel,
  syncThreadPinnedWorktree
} from './chat-store.mjs'
import { invalidateStickySessionRoute, isQuotaDepletionError } from './dispatch-planner.mjs'
import { formatActiveBackgroundJobsBlock, parseSaWorkerCommandSpec } from './freehand-runtime.mjs'
import {
  buildAsyncWakeupPromptAndFact,
  buildAutoWakeupBreakerMessage,
  buildEndOfRunManifestBlock,
  findUnansweredAttention,
  runWakeupSupervisionCheck
} from './wakeup-supervision.mjs'

export function createAsyncJobPlane({
  getThreads,
  setThreads,
  isStopped,
  getSnapshot,
  persistAndNotify,
  recordThreadEvent,
  superAgent,
  resolvePolicyForWorktree,
  resolveWorktreeInfo,
  isThreadAutoContinueEnabled,
  enqueueThreadBrainTurn,
  getEventScheduler,
  getRunTurnInBackground,
  onTriggerWakeup,
  activeAborts,
  activeJobs,
  consecutiveWakeupsByThread,
  consecutiveFailedWakeupsByThread,
  DEFAULT_MAX_CONSECUTIVE_AUTO_WAKEUPS,
  MAX_CONSECUTIVE_FAILED_WAKEUPS,
  SUPERVISOR_BRAINS,
  fetchImpl
}) {
  function getRunningJobsForThread(threadId) {
    const out = []
    for (const job of activeJobs.values()) {
      if (job.threadId === threadId && job.status === 'running') {
        out.push(job)
      }
    }
    return out
  }

  function buildLiveJobsContextBlock(threadId, { excludeJobId = null } = {}) {
    const eventScheduler = getEventScheduler?.()
    const liveJobs = getRunningJobsForThread(threadId).map((j) => {
      const trackedAliveAt =
        typeof eventScheduler?.getJobLastAliveAt === 'function' ? eventScheduler.getJobLastAliveAt(j.id) : null
      return trackedAliveAt ? { ...j, lastAliveAt: trackedAliveAt } : j
    })
    return formatActiveBackgroundJobsBlock(liveJobs, { nowMs: Date.now(), excludeJobId })
  }

  function collectThreadJobsHistory(th, limit = 24) {
    return collectThreadJobsHistoryFromStore(th, th?.id ? getRunningJobsForThread(th.id) : [], limit)
  }

  function triggerAsyncJobWakeup(job, res, eventMeta = null) {
    const isStallWakeup = Boolean(job?._stalledTerminated || eventMeta?.kind === 'job.stalled')
    if (isStopped() || !job || (job.status === 'cancelled' && !isStallWakeup)) return
    const threads = getThreads()
    const th = threads.find((t) => t.id === job.threadId)
    if (!th) return

    const pInit = job.pill || {}
    const jobQuotaDepleted = isQuotaDepletionError(pInit.error || '') || isQuotaDepletionError(pInit.output || '')
    if (job.status === 'failed' || isStallWakeup || eventMeta?.eventKind === 'job.empty_exit' || jobQuotaDepleted) {
      invalidateStickySessionRoute(th, {
        role: parseSaWorkerCommandSpec(job.act?.command || '')?.role || 'implement',
        agentId: pInit.agentId || job.act?._resolvedAgent || null,
        vendor: jobQuotaDepleted ? pInit.vendor || null : null,
        reason: isStallWakeup
          ? 'job_stalled'
          : eventMeta?.eventKind === 'job.empty_exit'
            ? 'job_empty_exit'
            : jobQuotaDepleted
              ? 'quota_depleted'
              : 'job_failed'
      })
    }

    // 1. Attention Pinning: never overwrite or auto-push past an unanswered decision card.
    const openAttention = findUnansweredAttention(th)
    if (openAttention) {
      persistAndNotify()
      return
    }

    // 2. Respect per-thread "仅汇报等我拍板" (autoContinueOnWakeup === false)
    const p = job.pill || {}
    const sec = Math.round(Number(p.elapsedMs || 0) / 1000)
    const cleanOutputText = extractReadableOutput(String(p.output || ''))
    if (!isThreadAutoContinueEnabled(th)) {
      const now = Date.now()
      const reportMsg = {
        id: `m_a_${now.toString(36)}_${crypto.randomBytes(2).toString('hex')}`,
        role: 'assistant',
        status: job.status === 'done' ? 'done' : 'error',
        engine: 'freehand',
        isAsyncWakeup: true,
        wakeupJobId: job.id,
        wakeupJobTitle: p.title || '后台任务',
        wakeupJobStatus: job.status,
        wakeupWorkerLabel: formatCleanWakeupWorkerLabel(p.agentLabel || p.agentId || 'worker', p.agentId, p.modelUsed),
        wakeupElapsedSec: sec,
        worktreePath: job.worktreeInfo?.path || th.worktreePath || null,
        worktreeName: job.worktreeInfo?.displayName || th.worktreeName || '',
        intro: '',
        content: [
          `后台任务 **${p.title || job.id}** 已${job.status === 'done' ? '完成' : '异常结束'}（耗时 ${sec}s，当前为「仅汇报」模式，已暂停自动继续派发）。`,
          p.outputFilePath ? `- 已落盘：\`${p.outputFilePath}\`` : null,
          p.digestPath ? `- 摘要：\`${p.digestPath}\`` : null,
          p.error ? `- 错误：${p.error}` : null,
          cleanOutputText ? `\n${cleanOutputText.slice(0, 1200)}` : null
        ]
          .filter(Boolean)
          .join('\n'),
        delegations: [],
        meter: null,
        diffStat: '',
        error: job.status === 'done' ? null : p.error || null,
        createdAt: now,
        finishedAt: now
      }
      th.messages.push(reportMsg)
      th.updatedAt = now
      persistAndNotify()
      return
    }

    // 3. Consecutive Auto-Wakeup Circuit Breaker
    const livePolicy = superAgent?.getSnapshot?.()?.policy || {}
    const configuredLimit =
      th.unlimitedAutoWakeups === true
        ? 0
        : livePolicy?.maxConsecutiveAutoWakeups !== undefined
          ? Number(livePolicy.maxConsecutiveAutoWakeups)
          : DEFAULT_MAX_CONSECUTIVE_AUTO_WAKEUPS
    const wakeCount = (consecutiveWakeupsByThread.get(th.id) || 0) + 1
    consecutiveWakeupsByThread.set(th.id, wakeCount)
    const failCount = job.status === 'done' ? 0 : (consecutiveFailedWakeupsByThread.get(th.id) || 0) + 1
    consecutiveFailedWakeupsByThread.set(th.id, failCount)

    const autopilotActive = Boolean(th.autopilotConfirmedAt)
    const hitFailureCap = failCount >= MAX_CONSECUTIVE_FAILED_WAKEUPS
    const hitHealthyCap = !autopilotActive && configuredLimit > 0 && wakeCount > configuredLimit
    if (hitFailureCap || hitHealthyCap) {
      const now = Date.now()
      const pauseMsg = buildAutoWakeupBreakerMessage({
        now,
        job,
        sec,
        hitFailureCap,
        failCount,
        configuredLimit,
        defaultLimit: DEFAULT_MAX_CONSECUTIVE_AUTO_WAKEUPS,
        workerLabel: formatCleanWakeupWorkerLabel(p.agentLabel, p.agentId, p.modelUsed),
        excerpt: buildWakeupJobExcerpt(p, 360),
        worktreePath: job.worktreeInfo?.path || th.worktreePath || null,
        worktreeName: job.worktreeInfo?.displayName || th.worktreeName || ''
      })
      th.messages.push(pauseMsg)
      th.updatedAt = now
      recordThreadEvent(th.id, {
        turnId: pauseMsg.id,
        worktreePath: pauseMsg.worktreePath,
        worktreeName: pauseMsg.worktreeName,
        type: 'attention.asked',
        payload: { question: pauseMsg.attention.question, breaker: true, wakeCount, failCount, configuredLimit }
      })
      persistAndNotify()
      return
    }

    enqueueThreadBrainTurn(th.id, async () => {
      if (isStopped()) return
      const liveThreads = getThreads()
      const liveThread = liveThreads.find((t) => t.id === job.threadId)
      if (!liveThread) return
      if (findUnansweredAttention(liveThread)) {
        persistAndNotify()
        return
      }
      const saSnap = superAgent?.getSnapshot?.() || { roster: [], worktrees: [] }
      syncThreadPinnedWorktree(liveThread, saSnap)

      // Gate 2: SystemOne Async Progress Supervision (strictly OFF | SHADOW — advisory telemetry only).
      const supPolicy = resolvePolicyForWorktree(saSnap.policy || livePolicy || {}, {
        displayName: job.worktreeInfo?.displayName || liveThread.worktreeName || '',
        path: job.worktreeInfo?.path || liveThread.worktreePath || ''
      })
      const supHarnessCfg = sanitizeDecisionHarnessConfig(supPolicy?.decisionHarness)
      if (wakeCount >= 2 && supHarnessCfg.supervision !== 'off') {
        await runWakeupSupervisionCheck({
          liveThread,
          job,
          res,
          supPolicy,
          supHarnessCfg,
          wakeCount,
          fetchImpl,
          recordThreadEvent
        })
      }
      const worktreeInfo = resolveWorktreeInfo(liveThread.worktreeSelector, '', saSnap, {
        fallbackPath: liveThread.worktreePath || job.worktreeInfo?.path,
        fallbackName: liveThread.worktreeName || job.worktreeInfo?.displayName
      })
      const brain = SUPERVISOR_BRAINS.find((b) => b.id === liveThread.brainId) || SUPERVISOR_BRAINS[0]
      const liveFleetHosts = getFleetHosts()
      const hostId = liveThread.targetHost || getLocalHostId()
      const hostMeta =
        hostId === 'auto'
          ? { id: 'auto', label: '机队自动选机' }
          : liveFleetHosts.find((h) => h.id === hostId) || liveFleetHosts[0]

      const now = Date.now()
      const remainingActiveJobs = getRunningJobsForThread(liveThread.id).filter((j) => j.id !== job.id)
      const liveSiblingJobsBlock = buildLiveJobsContextBlock(liveThread.id, { excludeJobId: job.id })
      const endOfRunManifestBlock =
        remainingActiveJobs.length === 0 ? buildEndOfRunManifestBlock(liveThread, { completedJob: job }) : ''
      const { effectiveJobStatus, wakeupPrompt, wakeupFact } = buildAsyncWakeupPromptAndFact({
        job,
        res,
        eventMeta,
        isStallWakeup,
        liveThread,
        liveSiblingJobsBlock,
        endOfRunManifestBlock,
        extractReadableFn: extractReadableOutput,
        formatModelIdentityFn: formatModelIdentity,
        formatCleanWakeupWorkerLabelFn: formatCleanWakeupWorkerLabel
      })

      const wakeupMsg = {
        id: `m_a_${now.toString(36)}_${crypto.randomBytes(2).toString('hex')}`,
        role: 'assistant',
        status: 'thinking',
        engine: 'freehand',
        isAsyncWakeup: true,
        wakeupJobId: job.id,
        wakeupJobTitle: p.title || '后台任务',
        wakeupJobStatus: effectiveJobStatus,
        wakeupWorkerLabel: formatCleanWakeupWorkerLabel(p.agentLabel, p.agentId, p.modelUsed),
        wakeupElapsedSec: sec,
        _wakeupFact: wakeupFact,
        brainId: brain.id,
        brainLabel: brain.label,
        targetHost: hostId,
        targetHostLabel: hostMeta.label,
        worktreePath: worktreeInfo.path,
        worktreeName: worktreeInfo.displayName,
        intro: `后台任务「${p.title || job.id}」已${job.status === 'done' ? '完成' : '异常结束'}，主管正在整理汇报…`,
        content: '',
        delegations: [],
        meter: null,
        diffStat: '',
        error: null,
        createdAt: now,
        finishedAt: null
      }

      liveThread.messages.push(wakeupMsg)
      liveThread.updatedAt = now
      setThreads([liveThread, ...getThreads().filter((t) => t.id !== liveThread.id)])

      const ac = new AbortController()
      activeAborts.set(liveThread.id, ac)
      recordThreadEvent(liveThread.id, {
        turnId: wakeupMsg.id,
        worktreePath: worktreeInfo.path,
        worktreeName: worktreeInfo.displayName,
        type: 'turn.started',
        payload: {
          userText: `${isStallWakeup ? '[停滞自愈唤醒]' : '[异步完成唤醒]'} ${p.title || job.id}`,
          brainId: brain.id,
          targetHost: hostId,
          mode: isStallWakeup ? 'stall_wakeup' : 'async_wakeup',
          wakeupJobId: job.id
        }
      })
      persistAndNotify()

      const runTurn = getRunTurnInBackground()
      await runTurn(liveThread, wakeupPrompt, wakeupMsg, {
        worktreeInfo,
        brainId: brain.id,
        targetHost: hostId,
        signal: ac.signal
      })
    })
  }

  function spawnAsyncBackgroundJob(entry, runOneEntryFn, { thread, assistantMsg, worktreeInfo, brainId, targetHost, ws }) {
    const jobId = `job_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`
    const jobAc = new AbortController()
    const eventScheduler = getEventScheduler()
    const startsWaitingLock = Boolean((entry.scratchWaitGates && entry.scratchWaitGates.length > 0) || entry.pill?.waitingLock)
    entry.pill.jobId = jobId
    entry.pill.async = true
    if (startsWaitingLock) {
      entry.pill.waitingLock = true
      entry.pill.activityState = 'queued'
    }
    const job = {
      id: jobId,
      threadId: thread.id,
      turnId: assistantMsg.id,
      pillKey: entry.pill.key,
      pill: entry.pill,
      act: entry.act,
      meta: entry.meta,
      worktreeInfo,
      brainId,
      targetHost,
      ws,
      status: 'running',
      phase: startsWaitingLock ? 'queued' : 'running',
      waitingLock: startsWaitingLock,
      startedAt: Date.now(),
      finishedAt: null,
      abortController: jobAc,
      extender: null
    }
    activeJobs.set(jobId, job)
    eventScheduler.registerJob(job)
    persistAndNotify()

    void (async () => {
      let settledRes = null
      try {
        const out = await runOneEntryFn({
          ...entry,
          jobSignal: jobAc.signal,
          onSpawned: () => {
            eventScheduler.markJobSpawned?.(jobId)
          },
          onExtender: (ext) => {
            job.extender = ext
          }
        })
        settledRes = out?.res || { ok: false, exitCode: -1, error: 'unknown' }
        job.status = settledRes.ok ? 'done' : settledRes.cancelled || jobAc.signal.aborted ? 'cancelled' : 'failed'
      } catch (err) {
        const isCancelled = jobAc.signal.aborted
        job.status = isCancelled ? 'cancelled' : 'failed'
        entry.pill.status = isCancelled ? 'cancelled' : 'failed'
        entry.pill.error = String(err?.message || err).slice(0, 240)
        entry.pill.finishedAt = Date.now()
        settledRes = { ok: false, cancelled: isCancelled, exitCode: -1, error: entry.pill.error }
      } finally {
        job.finishedAt = Date.now()
        activeJobs.delete(jobId)
        const settledEvent = eventScheduler.handleJobSettled(job, settledRes)
        persistAndNotify()
        if (job.status !== 'cancelled' && !job._stalledTerminated && !isStopped()) {
          if (typeof onTriggerWakeup === 'function') {
            onTriggerWakeup(job, settledRes, settledEvent)
          } else {
            triggerAsyncJobWakeup(job, settledRes, settledEvent)
          }
        }
      }
    })()

    return job
  }

  function cancelJob(jobId) {
    const job = activeJobs.get(jobId)
    if (!job) {
      return { ok: false, error: '该后台任务已结束或不存在', snapshot: getSnapshot() }
    }
    job.status = 'cancelled'
    job.abortController.abort()
    activeJobs.delete(jobId)
    if (job.pill) {
      job.pill.status = 'cancelled'
      job.pill.error = '用户手动停止此后台任务'
      job.pill.finishedAt = Date.now()
    }
    recordThreadEvent(job.threadId, {
      turnId: job.turnId,
      worktreePath: job.worktreeInfo?.path || null,
      worktreeName: job.worktreeInfo?.displayName || '',
      type: 'step.cancelled',
      payload: {
        pillKey: job.pillKey,
        jobId: job.id,
        title: job.pill?.title || '',
        agentId: job.pill?.agentId || '',
        agentLabel: job.pill?.agentLabel || '',
        error: '用户手动停止此后台任务'
      }
    })
    persistAndNotify()
    return { ok: true, jobId, threadId: job.threadId, snapshot: getSnapshot(job.threadId) }
  }

  function extendJob(jobId, extraSec = 900) {
    const job = activeJobs.get(jobId)
    if (!job || typeof job.extender?.extend !== 'function') {
      return { ok: false, error: '该后台任务暂不可续时或已结束', snapshot: getSnapshot(job?.threadId || null) }
    }
    const res = job.extender.extend(extraSec)
    if (res?.ok && job.pill) {
      job.pill.maxSec = res.maxSec || job.pill.maxSec
      job.pill.extendedSec = Number(job.pill.extendedSec || 0) + Number(res.addedSec || extraSec)
      job.pill.activityState = 'active'
      job.pill.idleMs = 0
      persistAndNotify()
    }
    return { ...res, jobId, threadId: job.threadId, snapshot: getSnapshot(job.threadId) }
  }

  function cancelAllJobs(threadId = null) {
    const threads = getThreads()
    const targetTid = threadId || threads[0]?.id || null
    const cancelledIds = []
    for (const job of Array.from(activeJobs.values())) {
      if (targetTid && job.threadId !== targetTid) continue
      job.status = 'cancelled'
      try {
        job.abortController.abort()
      } catch {
        // ignore
      }
      activeJobs.delete(job.id)
      if (job.pill) {
        job.pill.status = 'cancelled'
        job.pill.error = '用户一键停止全部后台任务'
        job.pill.finishedAt = Date.now()
      }
      cancelledIds.push(job.id)
    }
    if (cancelledIds.length > 0) persistAndNotify()
    return { ok: true, cancelledCount: cancelledIds.length, cancelledIds, snapshot: getSnapshot(targetTid) }
  }

  return {
    getRunningJobsForThread,
    buildLiveJobsContextBlock,
    collectThreadJobsHistory,
    triggerAsyncJobWakeup,
    spawnAsyncBackgroundJob,
    cancelJob,
    extendJob,
    cancelAllJobs
  }
}
