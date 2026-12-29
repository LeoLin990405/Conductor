/**
 * orchestrator/async-job-plane.mjs — Non-blocking Async Job Plane & Auto-Wakeup Controller (v12.0)
 *
 * Extracted from supervisor-chat.mjs: manages background worker jobs (`activeJobs`),
 * live job context blocks, job history aggregation, cancel/extend/cancelAll controls,
 * and automatic completion/stall wakeup orchestration with circuit-breaker safety.
 */

import crypto from 'node:crypto'
import path from 'node:path'

import { sanitizeDecisionHarnessConfig } from '../decision/index.mjs'
import { extractReadableOutput, formatModelIdentity, getFleetHosts, getLocalHostId } from '../runtime/index.mjs'
import {
  buildBarrierConsolidatedWakeupPrompt,
  buildBarrierWakeupFact,
  createBatchWakeupBarrierStore
} from './batch-wakeup-barrier.mjs'
import {
  buildWakeupJobExcerpt,
  collectThreadJobsHistory as collectThreadJobsHistoryFromStore,
  formatCleanWakeupWorkerLabel,
  syncThreadPinnedWorktree
} from './chat-store.mjs'
import { invalidateStickySessionRoute, isQuotaDepletionError } from './dispatch-planner.mjs'
import { formatActiveBackgroundJobsBlock, parseSaWorkerCommandSpec } from './freehand-runtime.mjs'
import { readBestDiskEvidence } from './git-evidence.mjs'
import {
  buildAsyncWakeupPromptAndFact,
  buildAutoWakeupBreakerMessage,
  buildEndOfRunManifestBlock,
  buildReadOnlyWakeupGuardLine,
  findUnansweredAttention,
  hasActiveReadOnlyUserConstraint,
  hasMutatingWorkerSpec,
  runWakeupSupervisionCheck
} from './wakeup-supervision.mjs'
import { handleMidRunHandoffRelay } from './midrun-handoff.mjs'
import { formatGoalLedgerContextBlock } from './goal-autopilot.mjs'
import { formatMetaBacklogL0Summary, loadMetaBacklog, saveMetaBacklog } from './meta-backlog-store.mjs'
import { harvestCompletionBatch } from './sq-cq-loop.mjs'
import {
  commitFactTail,
  loadCraqContextStore,
  releaseFileLeases,
  saveCraqContextStore,
  writeCraqManifestFile
} from './craq-context-store.mjs'
import {
  buildDetachedStragglerRebaseGuard,
  evaluateBarrierStragglerDetach,
  evaluateSoftBudgetWarning
} from './lane-scheduler.mjs'
import { handlePlannerJobCompletion } from './plan-compiler.mjs'
import {
  advanceWavePipelineOnSettlement,
  cancelWavePipeline,
  degradeWaveToBrainWakeup,
  formatPendingWavesPromptBlock,
  hasPendingWaves,
  recordWaveDispatchResult
} from './wave-pipeline.mjs'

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
  getDispatchAutoWave = null,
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
  const batchBarriers = createBatchWakeupBarrierStore()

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

  function settleJobIn3fsControlPlane({ th, job, res, isStallWakeup, worktreeInfo, now }) {
    const p = job?.pill || {}
    const scratchDir =
      job?.ws?.scratchDir || th?._scratchDir || (p.outputFilePath ? path.dirname(p.outputFilePath) : '') || (p.logPath ? path.dirname(p.logPath) : '')
    if (!scratchDir) return ''
    const notes = []
    try {
      const craqStore = loadCraqContextStore(scratchDir)
      let craqMutated = releaseFileLeases(craqStore, { chunkId: job?.act?._chunkId || p.key || '', jobId: job?.id || '' }).released.length > 0
      const isReviewJob = p.workerRole === 'review' || /(?:^|\s)--role\s+review(?:\s|$)/i.test(String(job?.act?.command || ''))
      const rv = String(p.reviewVerdict || '').trim().toLowerCase()
      const tailVerdict = rv === 'approved' || rv === 'approve' ? 'APPROVE' : rv === 'changes_requested' ? 'CHANGES_REQUESTED' : rv === 'rejected' || rv === 'reject' ? 'REJECT' : ''
      if (isReviewJob && tailVerdict) {
        const targetCid = String(job?.act?._targetChunkId || job?.act?._chunkId || '').trim()
        const cids = targetCid ? [targetCid] : Array.from(new Set((craqStore.facts || []).filter((f) => f?.state === 'dirty' && f.chunkId).map((f) => f.chunkId)))
        const promotedIds = []
        let lastAction = 'noop'
        for (const cid of cids) {
          const tailRes = commitFactTail(craqStore, { chunkId: cid, verifiedBy: p.agentId || 'reviewer', verdict: tailVerdict, nowMs: now })
          if (tailRes.ok) { craqMutated = true; lastAction = tailRes.action; promotedIds.push(...tailRes.updatedFactIds) }
        }
        if (promotedIds.length > 0) {
          recordThreadEvent(th.id, {
            turnId: job.turnId || null, worktreePath: worktreeInfo?.path || th.worktreePath || null, worktreeName: worktreeInfo?.displayName || th.worktreeName || '',
            type: 'craq.tail_committed',
            payload: { jobId: job.id, verdict: tailVerdict, action: lastAction, contextEpoch: craqStore.contextEpoch, updatedFactIds: promotedIds }
          })
          notes.push(`[CRAQ Tail ${lastAction.toUpperCase()} · verdict=${tailVerdict} · contextEpoch=${craqStore.contextEpoch} · facts=${promotedIds.length}]`)
        }
      }
      if (craqMutated) saveCraqContextStore(craqStore, scratchDir, { nowMs: now })

      const backlog = loadMetaBacklog(scratchDir)
      if (backlog && backlog.status === 'active') {
        const compChunkId = job?.act?._chunkId || undefined
        const chunkKnown = Boolean(compChunkId && (backlog.chunks || []).some((c) => c?.id === compChunkId))
        const alreadyExhausted =
          Number(backlog.iteration || 0) >= Math.max(1, Number(backlog.maxIterations || 24)) ||
          (Number(backlog.maxWallClockMs || 0) > 0 && now - Number(backlog.createdAt || now) >= Number(backlog.maxWallClockMs))
        if (alreadyExhausted && !chunkKnown) {
          backlog.status = 'failed'
          saveMetaBacklog(scratchDir, backlog, { nowMs: now, force: true })
          th.metaBacklog = backlog
          recordThreadEvent(th.id, {
            turnId: job.turnId || null, worktreePath: worktreeInfo?.path || th.worktreePath || null, worktreeName: worktreeInfo?.displayName || th.worktreeName || '',
            type: 'sqcq.backlog_retired',
            payload: { goalId: backlog.goalId || '', reason: 'exhausted_unrelated_job', jobId: job.id }
          })
        } else {
          const comp = {
            chunkId: compChunkId, jobId: job.id,
            status: isStallWakeup ? 'stalled' : job.status || (res?.ok ? 'done' : 'failed'),
            ...(tailVerdict ? { verdict: tailVerdict } : {}),
            ...(p.outputFilePath ? { outputFile: p.outputFilePath } : {}),
            ...(p.error ? { error: p.error } : {})
          }
          const cq = harvestCompletionBatch({ backlog, completions: [comp], nowMs: now })
          if (cq.action === 'halt_circuit_breaker' && (cq.reason === 'max_iterations_reached' || cq.reason === 'max_wall_clock_reached')) {
            backlog.status = 'failed'
          }
          saveMetaBacklog(scratchDir, backlog, { nowMs: now })
          th.metaBacklog = backlog
          recordThreadEvent(th.id, {
            turnId: job.turnId || null, worktreePath: worktreeInfo?.path || th.worktreePath || null, worktreeName: worktreeInfo?.displayName || th.worktreeName || '',
            type: 'sqcq.harvested',
            payload: { jobId: job.id, action: cq.action, reason: cq.reason, readyCount: cq.nextReadyChunks?.length || 0, summary: cq.summary }
          })
          writeCraqManifestFile(craqStore, scratchDir, { backlogL0: formatMetaBacklogL0Summary(backlog), role: 'implement', nowMs: now })
          notes.push(`[3FS CQ HARVEST] ${cq.summary}`)
        }
      } else if (craqMutated) {
        writeCraqManifestFile(craqStore, scratchDir, { role: 'implement', nowMs: now })
      }
    } catch { /* strict fail-open on 3FS CQ / CRAQ settlement */ }
    return notes.join('\n')
  }

  function proceedWithWakeup({ th, job, res, eventMeta = null, isStallWakeup = false, barrierRelease = null }) {
    // 1. Attention Pinning: never overwrite or auto-push past an unanswered decision card.
    const openAttention = findUnansweredAttention(th)
    if (openAttention) {
      persistAndNotify()
      return
    }

    const p = job.pill || {}
    const sec = Math.round(Number(p.elapsedMs || 0) / 1000)
    const cleanOutputText = extractReadableOutput(String(p.output || ''))
    const barrierEntries = barrierRelease?.entries || null
    const barrierId = barrierRelease ? job.batchBarrierId || barrierRelease.barrier?.barrierId || '' : ''
    const barrierAnyDone = Array.isArray(barrierEntries) && barrierEntries.some((e) => e.status === 'done')
    const barrierAllDone =
      Array.isArray(barrierEntries) && barrierEntries.length > 0 && barrierEntries.every((e) => e.status === 'done')
    const barrierTotalSec = Array.isArray(barrierEntries)
      ? barrierEntries.reduce((sum, e) => sum + Math.max(0, Math.round(Number(e.elapsedSec || 0))), 0)
      : sec

    // 2. Respect per-thread "仅汇报等我拍板" (autoContinueOnWakeup === false)
    if (!isThreadAutoContinueEnabled(th)) {
      const now = Date.now()
      const reportMsg = barrierEntries
        ? {
            id: `m_a_${now.toString(36)}_${crypto.randomBytes(2).toString('hex')}`,
            role: 'assistant',
            status: barrierAnyDone || barrierAllDone ? 'done' : 'error',
            engine: 'freehand',
            isAsyncWakeup: true,
            wakeupJobId: job.id,
            wakeupBarrierId: barrierId,
            wakeupBatchCount: barrierEntries.length,
            wakeupJobTitle: `批量任务 (${barrierEntries.length} 个子任务)`,
            wakeupJobStatus: barrierAllDone ? 'done' : barrierAnyDone ? 'partial' : 'failed',
            wakeupWorkerLabel: barrierEntries.map((e) => e.agentLabel || 'worker').join(', ').slice(0, 120),
            wakeupElapsedSec: barrierTotalSec,
            worktreePath: job.worktreeInfo?.path || th.worktreePath || null,
            worktreeName: job.worktreeInfo?.displayName || th.worktreeName || '',
            intro: '',
            content: buildBarrierConsolidatedWakeupPrompt({
              entries: barrierEntries,
              detachedStragglers: barrierRelease?.detachedStragglers || [],
              threadId: th.id,
              barrierId
            }),
            delegations: [],
            meter: null,
            diffStat: '',
            error: barrierAllDone ? null : barrierEntries.find((e) => e.error)?.error || null,
            createdAt: now,
            finishedAt: now
          }
        : {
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
    // Partial barrier failures MUST NOT reset the failed-wakeup streak; only all-done barriers do.
    const wakeupSucceeded = barrierEntries ? barrierAllDone : job.status === 'done'
    const failCount = wakeupSucceeded ? 0 : (consecutiveFailedWakeupsByThread.get(th.id) || 0) + 1
    consecutiveFailedWakeupsByThread.set(th.id, failCount)

    const autopilotActive = Boolean(th.autopilotConfirmedAt)
    // Preserve explicit configured policy limits (never silently inflate low configured caps)
    const effectiveHealthyLimit = configuredLimit
    const hitFailureCap = failCount >= MAX_CONSECUTIVE_FAILED_WAKEUPS
    const hitHealthyCap = !autopilotActive && effectiveHealthyLimit > 0 && wakeCount > effectiveHealthyLimit
    if (hitFailureCap || hitHealthyCap) {
      const now = Date.now()
      const pauseMsg = buildAutoWakeupBreakerMessage({
        now,
        job,
        sec: barrierEntries ? barrierTotalSec : sec,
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

      // v13.3.0 Planner-Dispatcher Separation: if this completed job belongs to an active
      // `dispatch_planner` session (authoring or cross-vendor plan review), run deterministic
      // validation, cross-vendor plan review, or compile directly into Wave 1 with zero Brain wait.
      if (liveThread.activePlanSession?.status === 'active' && liveThread.activePlanSession.activeJobId === job.id) {
        const planScratchDir =
          liveThread.activePlanSession.planJsonPath
            ? path.dirname(liveThread.activePlanSession.planJsonPath)
            : p.outputFilePath
              ? path.dirname(p.outputFilePath)
              : ''
        const planOutText = readBestDiskEvidence(
          extractReadableOutput(res?.output || ''),
          { outputFilePath: p.outputFilePath || '', digestPath: p.digestPath || '', logPath: p.logPath || '' },
          24000
        )
        const planStep = await handlePlannerJobCompletion({
          liveThread,
          job,
          res,
          outputText: planOutText,
          worktreeInfo,
          brain,
          hostId,
          scratchDir: planScratchDir,
          dispatchAutoWaveFn: typeof getDispatchAutoWave === 'function' ? getDispatchAutoWave() : null,
          hasActiveReadOnlyUserConstraintFn: hasActiveReadOnlyUserConstraint,
          hasMutatingWorkerSpecFn: hasMutatingWorkerSpec,
          activeAborts,
          setThreads,
          getThreads,
          recordThreadEvent,
          persistAndNotify,
          confirmPolicy: supPolicy?.swarmPlanConfirmPolicy || 'smart',
          policy: supPolicy,
          now
        })
        if (planStep?.handled) return
      }

      // v13.5.0 Mid-Run Checkpoint Handoff (Layer B): when an individual worker is interrupted
      // by timeout, stall watchdog, or quota exhaustion, persist a structured checkpoint handoff
      // and relay automatically to a different healthy vendor (capped at 2 relays).
      if (!barrierEntries && !job.cancelled && (isStallWakeup || job.status === 'error' || job.status === 'failed')) {
        const handoffScratchDir = p.outputFilePath
          ? path.dirname(p.outputFilePath)
          : p.logPath
            ? path.dirname(p.logPath)
            : ''
        const relayRes = await handleMidRunHandoffRelay({
          liveThread,
          job,
          res,
          isStallWakeup,
          worktreeInfo,
          brain,
          hostId,
          policy: supPolicy,
          scratchDir: handoffScratchDir,
          parseCommandSpecFn: parseSaWorkerCommandSpec,
          dispatchAutoWaveFn: typeof getDispatchAutoWave === 'function' ? getDispatchAutoWave() : null,
          activeAborts,
          setThreads,
          getThreads,
          recordThreadEvent,
          persistAndNotify,
          now
        })
        if (relayRes?.handled) return
      }

      // v12.5.0 First-Class Multi-Wave Pipeline advancement:
      // Settle ONLY completions whose immutable `(pipelineId, waveIndex, dispatchAttemptId)` matches
      // the active wave attempt. For `each` waves, membership tracking waits for every owned job.
      let waveAdv = { handled: false, action: 'none' }
      const eventOwnership = barrierRelease?.barrier?.pipelineOwnership || job.pipelineOwnership || null
      if (liveThread.wavePipeline?.status === 'running' && eventOwnership) {
        const settledStatus = barrierEntries
          ? barrierAllDone
            ? 'done'
            : barrierAnyDone
              ? 'partial'
              : 'failed'
          : isStallWakeup
            ? 'failed'
            : job.status || 'done'
        const settledAllDone = barrierEntries ? barrierAllDone : !isStallWakeup && job.status === 'done'
        waveAdv = advanceWavePipelineOnSettlement(liveThread, {
          ownership: eventOwnership,
          requireOwnership: true,
          jobId: job.id,
          status: settledStatus,
          barrierId,
          allDone: settledAllDone,
          settledSummary: barrierEntries
            ? `${barrierEntries.length} workers (${barrierAllDone ? 'all done' : 'partial/failed'})`
            : `${p.title || job.id} (${settledStatus})`,
          now
        })
        if (waveAdv.handled && waveAdv.action !== 'wave_still_running') {
          recordThreadEvent(liveThread.id, {
            turnId: job.turnId || null,
            worktreePath: worktreeInfo.path,
            worktreeName: worktreeInfo.displayName,
            type: 'wave.settled',
            payload: {
              pipelineId: waveAdv.pipeline?.pipelineId || null,
              settledWaveIndex: waveAdv.settledWave?.index ?? null,
              settledWaveLabel: waveAdv.settledWave?.label || '',
              settledStatus: waveAdv.settledWave?.status || settledStatus,
              nextAction: waveAdv.action,
              nextWaveIndex: waveAdv.nextWave?.index ?? null,
              nextWaveLabel: waveAdv.nextWave?.label || null
            }
          })
        }
      }

      // Auto-advance static wave directly via normal `dispatchBashBatch` (zero Brain wait, full safety gates!)
      if (waveAdv.action === 'auto_dispatch_next_wave' && waveAdv.nextWave) {
        const nextWaveHasWrites = hasMutatingWorkerSpec(waveAdv.nextWave.workers || [])
        const attemptOwnership = waveAdv.nextOwnership || null
        const dispatchAutoWaveFn = typeof getDispatchAutoWave === 'function' ? getDispatchAutoWave() : null
        if (nextWaveHasWrites && hasActiveReadOnlyUserConstraint(liveThread)) {
          degradeWaveToBrainWakeup(liveThread, waveAdv.nextWave.index, {
            ownership: attemptOwnership,
            reason: 'read_only_user_constraint_requires_brain_confirmation',
            now
          })
          recordThreadEvent(liveThread.id, {
            turnId: job.turnId || null,
            worktreePath: worktreeInfo.path,
            worktreeName: worktreeInfo.displayName,
            type: 'wave.auto_dispatch_degraded',
            payload: {
              pipelineId: waveAdv.pipeline?.pipelineId || null,
              waveIndex: waveAdv.nextWave.index,
              waveLabel: waveAdv.nextWave.label,
              reason: 'read_only_user_constraint_requires_brain_confirmation'
            }
          })
          waveAdv = { ...waveAdv, action: 'wake_brain_for_next_wave' }
        } else if (typeof dispatchAutoWaveFn === 'function') {
          const autoMsg = {
            id: `m_a_${now.toString(36)}_${crypto.randomBytes(2).toString('hex')}`,
            role: 'assistant',
            status: 'thinking',
            engine: 'freehand',
            isAsyncWakeup: true,
            wakeupJobId: job.id,
            ...(barrierId ? { wakeupBarrierId: barrierId, wakeupBatchCount: barrierEntries.length } : {}),
            wakeupJobTitle: `自动推进 Wave ${waveAdv.nextWave.index + 1} · ${waveAdv.nextWave.label}`,
            wakeupJobStatus: 'done',
            wakeupWorkerLabel: waveAdv.nextWave.label,
            wakeupElapsedSec: barrierEntries ? barrierTotalSec : sec,
            worktreePath: worktreeInfo.path,
            worktreeName: worktreeInfo.displayName,
            intro: `Wave ${(waveAdv.settledWave?.index ?? 0) + 1} 已完成，正在自动派发下一波 Wave ${waveAdv.nextWave.index + 1}（${waveAdv.nextWave.label}）…`,
            content: '',
            delegations: [],
            meter: null,
            diffStat: '',
            error: null,
            createdAt: now,
            finishedAt: null
          }
          liveThread.messages.push(autoMsg)
          liveThread.updatedAt = now
          setThreads([liveThread, ...getThreads().filter((t) => t.id !== liveThread.id)])
          const ac = new AbortController()
          activeAborts.set(liveThread.id, ac)
          recordThreadEvent(liveThread.id, {
            turnId: autoMsg.id,
            worktreePath: worktreeInfo.path,
            worktreeName: worktreeInfo.displayName,
            type: 'wave.auto_dispatch_attempted',
            payload: {
              pipelineId: waveAdv.pipeline?.pipelineId || null,
              waveIndex: waveAdv.nextWave.index,
              waveLabel: waveAdv.nextWave.label,
              dispatchAttemptId: attemptOwnership?.dispatchAttemptId || null,
              workerCount: waveAdv.nextWave.workers.length,
              wakeupPolicy: waveAdv.nextWave.wakeupPolicy
            }
          })
          persistAndNotify()
          const findSpawnedForAttempt = () => {
            if (!attemptOwnership) return []
            return Array.from(activeJobs.values()).filter(
              (j) =>
                j.threadId === liveThread.id &&
                j.pipelineOwnership?.pipelineId === attemptOwnership.pipelineId &&
                j.pipelineOwnership?.waveIndex === attemptOwnership.waveIndex &&
                j.pipelineOwnership?.dispatchAttemptId === attemptOwnership.dispatchAttemptId
            )
          }
          try {
            const autoRes = await dispatchAutoWaveFn({
              thread: liveThread,
              wave: waveAdv.nextWave,
              settledWave: waveAdv.settledWave,
              pipelineOwnership: attemptOwnership,
              assistantMsg: autoMsg,
              worktreeInfo,
              brain,
              hostId,
              signal: ac.signal
            })
            if (autoRes?.awaitingApproval) {
              recordThreadEvent(liveThread.id, {
                turnId: autoMsg.id,
                worktreePath: worktreeInfo.path,
                worktreeName: worktreeInfo.displayName,
                type: 'wave.auto_dispatch_awaiting_approval',
                payload: {
                  pipelineId: waveAdv.pipeline?.pipelineId || null,
                  waveIndex: waveAdv.nextWave.index,
                  waveLabel: waveAdv.nextWave.label,
                  dispatchAttemptId: attemptOwnership?.dispatchAttemptId || null
                }
              })
              return
            }
            const confirmedSpawnedIds =
              Array.isArray(autoRes?.spawnedJobIds) && autoRes.spawnedJobIds.length > 0
                ? autoRes.spawnedJobIds
                : findSpawnedForAttempt().map((j) => j.id)
            if (autoRes?.ok && autoRes?.dispatched && confirmedSpawnedIds.length > 0) {
              recordThreadEvent(liveThread.id, {
                turnId: autoMsg.id,
                worktreePath: worktreeInfo.path,
                worktreeName: worktreeInfo.displayName,
                type: autoRes.partialFailure ? 'wave.auto_dispatch_partial_failure' : 'wave.auto_dispatched',
                payload: {
                  pipelineId: waveAdv.pipeline?.pipelineId || null,
                  waveIndex: waveAdv.nextWave.index,
                  waveLabel: waveAdv.nextWave.label,
                  dispatchAttemptId: attemptOwnership?.dispatchAttemptId || null,
                  expectedCount: autoRes.expectedCount ?? waveAdv.nextWave.workers.length,
                  spawnedCount: confirmedSpawnedIds.length,
                  preSpawnFailedCount: autoRes.preSpawnFailedCount || 0,
                  spawnedJobIds: confirmedSpawnedIds,
                  wakeupPolicy: waveAdv.nextWave.wakeupPolicy
                }
              })
              return
            }
            const alreadyStarted = findSpawnedForAttempt()
            if (alreadyStarted.length > 0) {
              // Workers already launched before failure: reconcile state instead of duplicate-dispatching!
              recordWaveDispatchResult(liveThread, attemptOwnership, {
                barrierId: alreadyStarted.find((j) => j.batchBarrierId)?.batchBarrierId || null,
                expectedCount: waveAdv.nextWave.workers.length,
                spawnedJobIds: alreadyStarted.map((j) => j.id),
                preSpawnFailedCount: Math.max(1, waveAdv.nextWave.workers.length - alreadyStarted.length)
              })
              autoMsg.status = 'done'
              autoMsg.intro = ''
              autoMsg.content = `Wave ${waveAdv.nextWave.index + 1}（${waveAdv.nextWave.label}）已启动 ${alreadyStarted.length}/${waveAdv.nextWave.workers.length} 个后台任务（部分启动异常：${autoRes?.error || 'partial_dispatch_error'}），将待已启动任务结束后统一唤醒处理。`
              autoMsg.finishedAt = Date.now()
              recordThreadEvent(liveThread.id, {
                turnId: autoMsg.id,
                worktreePath: worktreeInfo.path,
                worktreeName: worktreeInfo.displayName,
                type: 'wave.auto_dispatch_partial_failure',
                payload: {
                  pipelineId: waveAdv.pipeline?.pipelineId || null,
                  waveIndex: waveAdv.nextWave.index,
                  spawnedCount: alreadyStarted.length,
                  expectedCount: waveAdv.nextWave.workers.length,
                  error: autoRes?.error || 'partial_dispatch_error'
                }
              })
              persistAndNotify()
              return
            }
            // Zero jobs spawned: degrade cleanly to Brain wakeup
            liveThread.messages = liveThread.messages.filter((m) => m.id !== autoMsg.id)
            degradeWaveToBrainWakeup(liveThread, waveAdv.nextWave.index, {
              ownership: attemptOwnership,
              reason: autoRes?.error || 'auto_dispatch_failed',
              now: Date.now()
            })
            recordThreadEvent(liveThread.id, {
              turnId: job.turnId || null,
              worktreePath: worktreeInfo.path,
              worktreeName: worktreeInfo.displayName,
              type: 'wave.auto_dispatch_failed',
              payload: {
                pipelineId: waveAdv.pipeline?.pipelineId || null,
                waveIndex: waveAdv.nextWave.index,
                waveLabel: waveAdv.nextWave.label,
                error: autoRes?.error || 'auto_dispatch_failed'
              }
            })
            waveAdv = { ...waveAdv, action: 'wake_brain_for_next_wave' }
          } catch (err) {
            const errMsg = String(err?.message || err).slice(0, 140)
            const alreadyStarted = findSpawnedForAttempt()
            if (alreadyStarted.length > 0) {
              // Throw happened AFTER jobs were spawned: keep wave running & reconcile instead of duplicate dispatch!
              recordWaveDispatchResult(liveThread, attemptOwnership, {
                barrierId: alreadyStarted.find((j) => j.batchBarrierId)?.batchBarrierId || null,
                expectedCount: waveAdv.nextWave.workers.length,
                spawnedJobIds: alreadyStarted.map((j) => j.id),
                preSpawnFailedCount: Math.max(1, waveAdv.nextWave.workers.length - alreadyStarted.length)
              })
              autoMsg.status = 'done'
              autoMsg.intro = ''
              autoMsg.content = `Wave ${waveAdv.nextWave.index + 1}（${waveAdv.nextWave.label}）已有 ${alreadyStarted.length} 个后台任务运行中（派发收尾异常：${errMsg}），避免重复派发，待完成后统一唤醒。`
              autoMsg.finishedAt = Date.now()
              recordThreadEvent(liveThread.id, {
                turnId: autoMsg.id,
                worktreePath: worktreeInfo.path,
                worktreeName: worktreeInfo.displayName,
                type: 'wave.auto_dispatch_partial_failure',
                payload: {
                  pipelineId: waveAdv.pipeline?.pipelineId || null,
                  waveIndex: waveAdv.nextWave.index,
                  spawnedCount: alreadyStarted.length,
                  expectedCount: waveAdv.nextWave.workers.length,
                  error: errMsg
                }
              })
              persistAndNotify()
              return
            }
            liveThread.messages = liveThread.messages.filter((m) => m.id !== autoMsg.id)
            degradeWaveToBrainWakeup(liveThread, waveAdv.nextWave.index, {
              ownership: attemptOwnership,
              reason: errMsg,
              now: Date.now()
            })
            recordThreadEvent(liveThread.id, {
              turnId: job.turnId || null,
              worktreePath: worktreeInfo.path,
              worktreeName: worktreeInfo.displayName,
              type: 'wave.auto_dispatch_failed',
              payload: {
                pipelineId: waveAdv.pipeline?.pipelineId || null,
                waveIndex: waveAdv.nextWave.index,
                waveLabel: waveAdv.nextWave.label,
                error: errMsg
              }
            })
            waveAdv = { ...waveAdv, action: 'wake_brain_for_next_wave' }
          } finally {
            if (activeAborts.get(liveThread.id) === ac) {
              activeAborts.delete(liveThread.id)
            }
          }
        } else {
          degradeWaveToBrainWakeup(liveThread, waveAdv.nextWave.index, {
            ownership: attemptOwnership,
            reason: 'auto_wave_runner_unavailable',
            now
          })
          recordThreadEvent(liveThread.id, {
            turnId: job.turnId || null,
            worktreePath: worktreeInfo.path,
            worktreeName: worktreeInfo.displayName,
            type: 'wave.auto_dispatch_degraded',
            payload: {
              pipelineId: waveAdv.pipeline?.pipelineId || null,
              waveIndex: waveAdv.nextWave.index,
              waveLabel: waveAdv.nextWave.label,
              reason: 'auto_wave_runner_unavailable'
            }
          })
          waveAdv = { ...waveAdv, action: 'wake_brain_for_next_wave' }
        }
      }

      // Strictly separate authorized next-wave directive (`awaiting_brain`) from informational queue visibility
      const authorizedNextWave =
        waveAdv.action === 'wake_brain_for_next_wave' && waveAdv.nextWave?.status === 'awaiting_brain'
      const pendingWavesDirective = authorizedNextWave
        ? formatPendingWavesPromptBlock(liveThread, {
            settledWave: waveAdv.settledWave,
            nextWave: waveAdv.nextWave,
            authorized: true
          })
        : ''
      const pendingWavesStatusNote =
        !pendingWavesDirective && hasPendingWaves(liveThread)
          ? formatPendingWavesPromptBlock(liveThread, { authorized: false })
          : ''
      const endOfRunManifestBlock =
        remainingActiveJobs.length === 0 && !pendingWavesDirective && !pendingWavesStatusNote
          ? buildEndOfRunManifestBlock(liveThread, { completedJob: job })
          : ''

      const goalAutopilotBlock =
        remainingActiveJobs.length === 0 && !pendingWavesDirective && !pendingWavesStatusNote
          ? formatGoalLedgerContextBlock(liveThread, { scratchDir: job?.ws?.scratchDir || liveThread?._scratchDir || '' })
          : ''
      const cqCraqBlock = settleJobIn3fsControlPlane({
        th: liveThread,
        job,
        res,
        isStallWakeup,
        worktreeInfo,
        now
      })

      let effectiveJobStatus
      let wakeupPrompt
      let wakeupFact
      if (barrierEntries) {
        const consolidated = buildBarrierConsolidatedWakeupPrompt({
          entries: barrierEntries,
          detachedStragglers: barrierRelease?.detachedStragglers || [],
          threadId: liveThread.id,
          barrierId
        })
        const builtFact = buildBarrierWakeupFact({ entries: barrierEntries, barrierId })
        effectiveJobStatus = builtFact.effectiveStatus
        wakeupFact = builtFact.wakeupFact
        const barrierReadOnlyGuardLine = buildReadOnlyWakeupGuardLine(liveThread, p, effectiveJobStatus)
        wakeupPrompt = [
          consolidated,
          barrierReadOnlyGuardLine,
          liveSiblingJobsBlock || null,
          pendingWavesDirective || pendingWavesStatusNote || endOfRunManifestBlock || null,
          cqCraqBlock || null,
          goalAutopilotBlock || null
        ]
          .filter(Boolean)
          .join('\n\n')
      } else {
        const single = buildAsyncWakeupPromptAndFact({
          job,
          res,
          eventMeta,
          isStallWakeup,
          liveThread,
          liveSiblingJobsBlock,
          endOfRunManifestBlock,
          pendingWavesBlock: pendingWavesDirective,
          pendingWavesStatusNote,
          extractReadableFn: extractReadableOutput,
          formatModelIdentityFn: formatModelIdentity,
          formatCleanWakeupWorkerLabelFn: formatCleanWakeupWorkerLabel
        })
        effectiveJobStatus = single.effectiveJobStatus
        const rebaseGuard = buildDetachedStragglerRebaseGuard(job)
        wakeupPrompt = [single.wakeupPrompt, rebaseGuard || null, cqCraqBlock || null, goalAutopilotBlock || null].filter(Boolean).join('\n\n')
        wakeupFact = single.wakeupFact
      }

      const wakeupMsg = {
        id: `m_a_${now.toString(36)}_${crypto.randomBytes(2).toString('hex')}`,
        role: 'assistant',
        status: 'thinking',
        engine: 'freehand',
        isAsyncWakeup: true,
        wakeupJobId: job.id,
        ...(barrierId ? { wakeupBarrierId: barrierId, wakeupBatchCount: barrierEntries.length } : {}),
        wakeupJobTitle: barrierEntries ? `批量任务 (${barrierEntries.length} 个子任务)` : p.title || '后台任务',
        wakeupJobStatus: effectiveJobStatus,
        wakeupWorkerLabel: barrierEntries
          ? barrierEntries.map((e) => e.agentLabel || 'worker').join(', ').slice(0, 120)
          : formatCleanWakeupWorkerLabel(p.agentLabel, p.agentId, p.modelUsed),
        wakeupElapsedSec: barrierEntries ? barrierTotalSec : sec,
        _wakeupFact: wakeupFact,
        brainId: brain.id,
        brainLabel: brain.label,
        targetHost: hostId,
        targetHostLabel: hostMeta.label,
        worktreePath: worktreeInfo.path,
        worktreeName: worktreeInfo.displayName,
        intro: barrierEntries
          ? barrierRelease?.detachedStragglers?.length
            ? `批量快任务（${barrierEntries.length} 个）已完成，${barrierRelease.detachedStragglers.length} 个慢尾任务已转后台续跑，主管正在先行推进…`
            : `批量后台任务（${barrierEntries.length} 个子任务）已全员结束，主管正在汇总结果…`
          : `后台任务「${p.title || job.id}」已${job.status === 'done' ? '完成' : '异常结束'}，主管正在整理汇报…`,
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
          userText: barrierEntries
            ? barrierRelease?.detachedStragglers?.length
              ? `[异步完成唤醒][批量部分放行·慢尾已转后台] (${barrierEntries.length} 个已完成 / ${barrierRelease.detachedStragglers.length} 个后台续跑)`
              : `[异步完成唤醒][批量全员完成] (${barrierEntries.length} 个子任务)`
            : `${isStallWakeup ? '[停滞自愈唤醒]' : '[异步完成唤醒]'} ${p.title || job.id}`,
          brainId: brain.id,
          targetHost: hostId,
          mode: barrierEntries ? 'batch_barrier_wakeup' : isStallWakeup ? 'stall_wakeup' : 'async_wakeup',
          wakeupJobId: job.id,
          ...(barrierId ? { barrierId } : {})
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

  function registerBatchBarrier(opts = {}) {
    return batchBarriers.registerBatchBarrier(opts)
  }

  function getThreadActiveBarriers(threadId) {
    return batchBarriers.getThreadActiveBarriers(threadId)
  }

  function clearThreadBarriers(threadId) {
    return batchBarriers.clearThreadBarriers(threadId)
  }

  function dropJobFromBarrier(opts = {}) {
    const dropRes = batchBarriers.dropJobFromBarrier(opts)
    if (dropRes.handled && dropRes.ready && !isStopped()) {
      const tid = dropRes.barrier?.threadId || ''
      const th = tid ? getThreads().find((t) => t.id === tid) : null
      if (th) {
        recordThreadEvent(th.id, {
          turnId: dropRes.barrier?.turnId || null,
          worktreePath: dropRes.barrier?.worktreePath || th.worktreePath || null,
          worktreeName: th.worktreeName || '',
          type: 'batch.barrier_released',
          payload: {
            barrierId: dropRes.barrier.barrierId,
            triggerJobId: opts.jobId || null,
            releasedByDrop: true,
            settledCount: dropRes.settledCount,
            expectedCount: dropRes.expectedCount,
            statuses: dropRes.entries.map((e) => ({ jobId: e.jobId, status: e.status }))
          }
        })
        const hasNonCancelled = dropRes.entries.some((e) => e.status !== 'cancelled')
        if (hasNonCancelled && opts.suppressWakeup !== true) {
          const syntheticJob = {
            id: opts.jobId || dropRes.entries.at(-1)?.jobId || 'batch_barrier',
            threadId: th.id,
            turnId: dropRes.barrier?.turnId || null,
            batchBarrierId: dropRes.barrier.barrierId,
            ...(dropRes.barrier?.pipelineOwnership ? { pipelineOwnership: dropRes.barrier.pipelineOwnership } : {}),
            status: opts.status === 'failed' ? 'failed' : 'cancelled',
            worktreeInfo: dropRes.barrier?.worktreePath
              ? { path: dropRes.barrier.worktreePath, displayName: th.worktreeName || '' }
              : null,
            pill: {
              title: opts.title || opts.jobId || '批量任务',
              agentLabel: opts.agentLabel || 'worker',
              modelUsed: opts.modelUsed || '',
              elapsedMs: Number(opts.elapsedSec || 0) * 1000
            }
          }
          proceedWithWakeup({
            th,
            job: syntheticJob,
            res: { ok: false, cancelled: opts.status !== 'failed', exitCode: -1, error: opts.error || opts.reason || 'cancelled' },
            eventMeta: { kind: 'batch.barrier_released_after_drop' },
            isStallWakeup: false,
            barrierRelease: dropRes
          })
        } else {
          persistAndNotify()
        }
      }
    }
    return dropRes
  }

  function failPreSpawnJobInBarrier(opts = {}) {
    const failRes = batchBarriers.failPreSpawnJobInBarrier(opts)
    if (failRes.handled && failRes.ready && !isStopped()) {
      const tid = failRes.barrier?.threadId || ''
      const th = tid ? getThreads().find((t) => t.id === tid) : null
      if (th) {
        recordThreadEvent(th.id, {
          turnId: failRes.barrier?.turnId || null,
          worktreePath: failRes.barrier?.worktreePath || th.worktreePath || null,
          worktreeName: th.worktreeName || '',
          type: 'batch.barrier_released',
          payload: {
            barrierId: failRes.barrier.barrierId,
            triggerJobId: opts.jobId || null,
            releasedByPreSpawnFailure: true,
            allPreSpawnFailed: opts.liveSpawnedCount === 0,
            settledCount: failRes.settledCount,
            expectedCount: failRes.expectedCount,
            statuses: failRes.entries.map((e) => ({ jobId: e.jobId, status: e.status }))
          }
        })
        const shouldWake =
          opts.suppressWakeup !== true &&
          (opts.liveSpawnedCount === undefined || Number(opts.liveSpawnedCount) > 0)
        if (shouldWake) {
          const syntheticJob = {
            id: opts.jobId || failRes.entries.at(-1)?.jobId || 'batch_barrier',
            threadId: th.id,
            turnId: failRes.barrier?.turnId || null,
            batchBarrierId: failRes.barrier.barrierId,
            ...(failRes.barrier?.pipelineOwnership ? { pipelineOwnership: failRes.barrier.pipelineOwnership } : {}),
            status: 'failed',
            worktreeInfo: failRes.barrier?.worktreePath
              ? { path: failRes.barrier.worktreePath, displayName: th.worktreeName || '' }
              : null,
            pill: {
              title: opts.title || opts.jobId || '批量任务',
              agentLabel: opts.agentLabel || 'worker',
              modelUsed: opts.modelUsed || '',
              elapsedMs: Number(opts.elapsedSec || 0) * 1000,
              error: opts.error || opts.reason || 'pre_spawn_failed'
            }
          }
          proceedWithWakeup({
            th,
            job: syntheticJob,
            res: { ok: false, exitCode: -1, error: opts.error || opts.reason || 'pre_spawn_failed' },
            eventMeta: { kind: 'batch.barrier_released_after_pre_spawn_failure' },
            isStallWakeup: false,
            barrierRelease: failRes
          })
        } else {
          persistAndNotify()
        }
      }
    }
    return failRes
  }

  function handleCancelledBarrierDrop(job, reason = 'cancelled') {
    if (!job?.batchBarrierId) return null
    const p = job.pill || {}
    return dropJobFromBarrier({
      barrierId: job.batchBarrierId,
      jobId: job.id,
      title: p.title || job.id,
      agentLabel: formatCleanWakeupWorkerLabel(p.agentLabel || p.agentId || 'worker', p.agentId, p.modelUsed),
      modelUsed: p.modelUsed ? formatModelIdentity(p.modelUsed) : '',
      elapsedSec: Math.round(Number(p.elapsedMs || 0) / 1000),
      reason
    })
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

    let barrierRelease = null
    if (job.batchBarrierId) {
      const barSec = Math.round(Number(pInit.elapsedMs || 0) / 1000)
      const barRes = batchBarriers.recordBarrierJobSettlement({
        barrierId: job.batchBarrierId,
        jobId: job.id,
        status: isStallWakeup ? 'stalled' : job.status,
        title: pInit.title || job.id,
        agentLabel: formatCleanWakeupWorkerLabel(pInit.agentLabel || pInit.agentId || 'worker', pInit.agentId, pInit.modelUsed),
        modelUsed: pInit.modelUsed ? formatModelIdentity(pInit.modelUsed) : '',
        elapsedSec: barSec,
        outputFilePath: pInit.outputFilePath || null,
        digestPath: pInit.digestPath || null,
        logPath: pInit.logPath || null,
        error: pInit.error || res?.error || null,
        excerpt: buildWakeupJobExcerpt(pInit, 480),
        isStallWakeup
      })
      if (!barRes.handled) {
        persistAndNotify()
        return
      }
      if (!barRes.ready) {
        recordThreadEvent(th.id, {
          turnId: job.turnId || null,
          worktreePath: job.worktreeInfo?.path || th.worktreePath || null,
          worktreeName: job.worktreeInfo?.displayName || th.worktreeName || '',
          type: 'batch.barrier_waiting',
          payload: {
            barrierId: job.batchBarrierId,
            jobId: job.id,
            status: isStallWakeup ? 'stalled' : job.status,
            settledCount: barRes.settledCount,
            expectedCount: barRes.expectedCount,
            remainingCount: barRes.remainingCount
          }
        })
        persistAndNotify()
        return
      }
      barrierRelease = barRes
      recordThreadEvent(th.id, {
        turnId: job.turnId || null,
        worktreePath: job.worktreeInfo?.path || th.worktreePath || null,
        worktreeName: job.worktreeInfo?.displayName || th.worktreeName || '',
        type: 'batch.barrier_released',
        payload: {
          barrierId: job.batchBarrierId,
          triggerJobId: job.id,
          settledCount: barRes.settledCount,
          expectedCount: barRes.expectedCount,
          statuses: barRes.entries.map((e) => ({ jobId: e.jobId, status: e.status }))
        }
      })
    }

    proceedWithWakeup({ th, job, res, eventMeta, isStallWakeup, barrierRelease })
  }

  function spawnAsyncBackgroundJob(
    entry,
    runOneEntryFn,
    { thread, assistantMsg, worktreeInfo, brainId, targetHost, ws, jobId: presetJobId = null, batchBarrierId = null, pipelineOwnership = null }
  ) {
    const jobId = presetJobId || `job_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`
    const jobAc = new AbortController()
    const eventScheduler = getEventScheduler()
    const startsWaitingLock = Boolean((entry.scratchWaitGates && entry.scratchWaitGates.length > 0) || entry.pill?.waitingLock)
    entry.pill.jobId = jobId
    entry.pill.async = true
    if (batchBarrierId) entry.pill.batchBarrierId = batchBarrierId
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
      ...(batchBarrierId ? { batchBarrierId } : {}),
      ...(pipelineOwnership ? { pipelineOwnership: Object.freeze({ ...pipelineOwnership }) } : {}),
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
        } else if (job.status === 'cancelled' && job.batchBarrierId && !isStopped()) {
          handleCancelledBarrierDrop(job, settledRes?.error || 'cancelled')
        }
      }
    })()

    return job
  }

  spawnAsyncBackgroundJob.registerBatchBarrier = registerBatchBarrier
  spawnAsyncBackgroundJob.failPreSpawnJobInBarrier = failPreSpawnJobInBarrier
  spawnAsyncBackgroundJob.dropJobFromBarrier = dropJobFromBarrier
  spawnAsyncBackgroundJob.clearThreadBarriers = clearThreadBarriers
  spawnAsyncBackgroundJob.getThreadActiveBarriers = getThreadActiveBarriers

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
    if (job.ws?.scratchDir) {
      try {
        const craq = loadCraqContextStore(job.ws.scratchDir)
        const rel = releaseFileLeases(craq, { chunkId: job.act?._chunkId || job.pillKey || '', jobId: job.id })
        if (rel.released.length > 0) saveCraqContextStore(craq, job.ws.scratchDir)
      } catch { /* fail-open */ }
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
    if (job.batchBarrierId) {
      handleCancelledBarrierDrop(job, '用户手动停止此后台任务')
    }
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
    const affectedThreads = new Set()
    if (targetTid) affectedThreads.add(targetTid)
    for (const job of Array.from(activeJobs.values())) {
      if (targetTid && job.threadId !== targetTid) continue
      if (job.threadId) affectedThreads.add(job.threadId)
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
    for (const tid of affectedThreads) {
      batchBarriers.clearThreadBarriers(tid)
      const th = threads.find((t) => t.id === tid)
      if (th) cancelWavePipeline(th, 'user_cancelled_all_jobs')
    }
    if (cancelledIds.length > 0) persistAndNotify()
    return { ok: true, cancelledCount: cancelledIds.length, cancelledIds, snapshot: getSnapshot(targetTid) }
  }

  function scanStragglers(nowMs = Date.now(), { stragglerPolicy = undefined } = {}) {
    if (isStopped()) return { warnings: 0, detachedBarriers: 0 }
    const threads = getThreads()
    let warnings = 0
    let detachedBarriers = 0
    let dirty = false

    // 1. One-shot soft time budget warnings for long-running active jobs
    for (const job of Array.from(activeJobs.values())) {
      if (!job || job.status !== 'running' || job._softBudgetWarned) continue
      const chk = evaluateSoftBudgetWarning({ job, nowMs })
      if (!chk.exceeded) continue
      job._softBudgetWarned = true
      if (job.pill) {
        job.pill.softBudgetExceeded = true
        job.pill.softBudgetSec = chk.softBudgetSec
      }
      warnings += 1
      dirty = true
      recordThreadEvent(job.threadId, {
        turnId: job.turnId || null,
        worktreePath: job.worktreeInfo?.path || null,
        worktreeName: job.worktreeInfo?.displayName || '',
        type: 'job.straggler_warning',
        payload: {
          jobId: job.id,
          role: chk.role,
          lane: chk.lane,
          elapsedSec: chk.elapsedSec,
          softBudgetSec: chk.softBudgetSec,
          agentId: job.pill?.agentId || '',
          title: job.pill?.title || job.id
        }
      })
    }

    // 2. Non-destructive Barrier Straggler Detach: release settled fast siblings early
    for (const snap of batchBarriers.getAllActiveBarriers()) {
      const evalRes = evaluateBarrierStragglerDetach({
        barrier: snap,
        activeJobs,
        nowMs,
        ...(stragglerPolicy ? { policy: stragglerPolicy } : {})
      })
      if (!evalRes.shouldDetach) continue
      const stragglerInfos = evalRes.detachedJobIds.map((jid) => {
        const j = activeJobs.get(jid)
        const p = j?.pill || {}
        return {
          jobId: jid,
          title: p.title || jid,
          agentLabel: formatCleanWakeupWorkerLabel(p.agentLabel || p.agentId || 'worker', p.agentId, p.modelUsed),
          modelUsed: p.modelUsed ? formatModelIdentity(p.modelUsed) : '',
          elapsedSec: j ? Math.max(0, Math.round((nowMs - Number(j.startedAt || nowMs)) / 1000)) : 0
        }
      })
      const detachRes = batchBarriers.detachStragglersFromBarrier({
        barrierId: snap.barrierId,
        stragglerJobIds: evalRes.detachedJobIds,
        stragglerInfos,
        reason: evalRes.reason,
        nowMs
      })
      if (!detachRes.handled) continue
      for (const jid of evalRes.detachedJobIds) {
        const j = activeJobs.get(jid)
        if (!j) continue
        j.batchBarrierId = null
        j.detachedFromBarrierId = snap.barrierId
        j.detachedAt = nowMs
        j.requiresRebaseBeforeMerge = true
        if (j.pill) {
          j.pill.batchBarrierId = null
          j.pill.detachedStraggler = true
        }
      }
      const th = threads.find((t) => t.id === snap.threadId)
      if (!th) continue
      detachedBarriers += 1
      dirty = true
      recordThreadEvent(th.id, {
        turnId: snap.turnId || null,
        worktreePath: snap.worktreePath || th.worktreePath || null,
        worktreeName: th.worktreeName || '',
        type: 'batch.barrier_straggler_detached',
        payload: {
          barrierId: snap.barrierId,
          reason: evalRes.reason,
          settledJobIds: detachRes.entries.map((e) => e.jobId),
          detachedJobIds: evalRes.detachedJobIds,
          settledMedianSec: evalRes.settledMedianSec,
          waitSinceFirstSettledSec: evalRes.waitSinceFirstSettledSec
        }
      })
      if (detachRes.ready && detachRes.entries.length > 0) {
        const lead = detachRes.entries[0]
        const syntheticJob = {
          id: lead.jobId,
          threadId: th.id,
          turnId: snap.turnId || null,
          batchBarrierId: snap.barrierId,
          ...(snap.pipelineOwnership ? { pipelineOwnership: snap.pipelineOwnership } : {}),
          status: detachRes.entries.every((e) => e.status === 'done') ? 'done' : 'failed',
          worktreeInfo: snap.worktreePath ? { path: snap.worktreePath, displayName: th.worktreeName || '' } : null,
          pill: {
            title: lead.title || '批量快任务先行放行',
            agentLabel: lead.agentLabel || 'worker',
            modelUsed: lead.modelUsed || '',
            elapsedMs: Number(lead.elapsedSec || 0) * 1000
          }
        }
        proceedWithWakeup({
          th,
          job: syntheticJob,
          res: { ok: syntheticJob.status === 'done', exitCode: syntheticJob.status === 'done' ? 0 : 1, output: '' },
          eventMeta: { kind: 'batch.barrier_straggler_detached', reason: evalRes.reason },
          isStallWakeup: false,
          barrierRelease: detachRes
        })
      }
    }

    if (dirty && detachedBarriers === 0) persistAndNotify()
    return { warnings, detachedBarriers }
  }

  return {
    getRunningJobsForThread,
    buildLiveJobsContextBlock,
    collectThreadJobsHistory,
    triggerAsyncJobWakeup,
    spawnAsyncBackgroundJob,
    scanStragglers,
    cancelJob,
    extendJob,
    cancelAllJobs,
    registerBatchBarrier,
    failPreSpawnJobInBarrier,
    dropJobFromBarrier,
    clearThreadBarriers,
    getThreadActiveBarriers
  }
}
