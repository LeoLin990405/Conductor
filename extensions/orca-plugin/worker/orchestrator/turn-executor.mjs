/**
 * orchestrator/turn-executor.mjs — Freehand Turn Loop, Pure Dispatcher v2 & Offline Fallback (v12.2)
 *
 * Delegates cohesive sub-pipelines to sibling modules while preserving 100% of exports:
 *   - `./turn-context-builder.mjs`  (pre-turn context assembly, Sigma memory gate, Skill Hub,
 *                                    Harness Profile + security audit forwarding, prefix telemetry)
 *   - `./turn-step-dispatcher.mjs`  (parallel batch planning, Gate 0/1, awaiting_dispatch card,
 *                                    Strategy B isolated worktrees, async job handoff, experience recording)
 */

import fs from 'node:fs'

import {
  detectProbePairFromTurn,
  evaluateProbeContrast,
  evaluateResponseGrounding,
  sanitizeDecisionHarnessConfig
} from '../decision/index.mjs'
import {
  EVENT_DISTILL_ORIGIN,
  extractEventDrivenMemoryCandidates,
  extractMarkdownSuggestedMemoryProposals,
  makeEventLessonSignature,
  mergeEventDrivenMemoryProposals
} from '../knowledge/index.mjs'
import {
  extractReadableOutput,
  getBlockedFleetHosts,
  getLocalHostId,
  isLocalFleetHost
} from '../runtime/index.mjs'
import { appendBrainTrace, readThreadEvents } from './chat-store.mjs'
import { shellQuote } from './dispatch-planner.mjs'
import {
  DEFAULT_FREEHAND_MAX_STEPS,
  buildFreehandSystemPrompt,
  compileStructuredDispatchToBash,
  ensureThreadWorkspace,
  executeInProcessDispatcherOp,
  isBlockedRawShellFallback,
  looksLikeMalformedProtocolOutput,
  parseFreehandAction,
  parseFreehandActions,
  readThreadMemoryFile,
  validateDispatcherCommand
} from './freehand-runtime.mjs'
import { maybeContinueGoalOnReply } from './goal-autopilot.mjs'
import { countActiveThreadDelegations, maybeSuppressAutonomousAskAsync } from './peer-review-loop.mjs'
import { attachPlannerSessionOnDispatch } from './plan-compiler.mjs'
import {
  appendInitialMeterToLoopMessages,
  assembleTurnContext,
  buildTurnPrefixTelemetrySnapshot,
  createTurnMeterUpdater,
  createTurnPrefixTracker,
  enforceGhostDispatchGate,
  ensureThreadPrefixLedger,
  finalizeHostAsyncDispatchTurn,
  forwardSecurityAuditEvents
} from './turn-context-builder.mjs'
import {
  applySingleAuthorityBatchRewrites,
  buildDispatchApprovalItems,
  collectRecentThreadVendors,
  createTurnStepDispatcher
} from './turn-step-dispatcher.mjs'
import {
  attachWavePipelineToThread,
  createAutoWaveDispatcher,
  degradeWaveToBrainWakeup,
  makeWaveOwnership,
  markAwaitingWaveRunning,
  markWaveAwaitingApproval
} from './wave-pipeline.mjs'
import {
  buildGroundingExecutionFacts,
  hasActiveReadOnlyUserConstraint,
  hasMutatingWorkerSpec
} from './wakeup-supervision.mjs'

export {
  appendInitialMeterToLoopMessages,
  assembleTurnContext,
  buildTurnPrefixTelemetrySnapshot,
  createTurnMeterUpdater,
  createTurnPrefixTracker,
  ensureThreadPrefixLedger,
  forwardSecurityAuditEvents
} from './turn-context-builder.mjs'

export {
  applySingleAuthorityBatchRewrites,
  buildDispatchApprovalItems,
  collectRecentThreadVendors,
  createTurnStepDispatcher
} from './turn-step-dispatcher.mjs'

export function createTurnExecutor({
  threadsBaseDir,
  superAgent,
  fetchImpl,
  headlessRunner,
  bashRunner,
  maxFreehandSteps = DEFAULT_FREEHAND_MAX_STEPS,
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
  pureDispatcherStrict = false,
  resolvePolicyForWorktree,
  activeAborts,
  recordInfraCooldown,
  getActiveInfraCooldowns,
  isThreadAsyncEnabled,
  isThreadAlive,
  buildLiveJobsContextBlock,
  recordThreadEvent,
  pendingDispatches,
  addActiveExtender,
  removeActiveExtender,
  emitDelta,
  persistAndNotify,
  notifyLive,
  schedulePersist,
  getEventScheduler,
  spawnAsyncBackgroundJob,
  registerBatchBarrier = null,
  failPreSpawnJobInBarrier = null,
  dropJobFromBarrier = null,
  callSupervisorBrain,
  SUPERVISOR_BRAINS,
  getMemProposalHandlers,
  searchMemfw,
  getSnapshot
}) {
  const stepDispatcher = createTurnStepDispatcher({
    threadsBaseDir,
    superAgent,
    fetchImpl,
    bashRunner,
    memfwVaultRoot,
    experiencePath,
    playbookPath,
    decisionRunner,
    resolvePolicyForWorktree,
    recordInfraCooldown,
    getActiveInfraCooldowns,
    isThreadAsyncEnabled,
    isThreadAlive,
    recordThreadEvent,
    pendingDispatches,
    addActiveExtender,
    removeActiveExtender,
    emitDelta,
    persistAndNotify,
    schedulePersist,
    getEventScheduler,
    spawnAsyncBackgroundJob,
    registerBatchBarrier,
    failPreSpawnJobInBarrier,
    dropJobFromBarrier
  })

  async function runOfflineSaWorkerFallback(
    thread,
    userText,
    assistantMsg,
    { worktreeInfo, targetHost = null, ws, roster, signal, startedAt }
  ) {
    const resolvedHost = targetHost || getLocalHostId()
    const isReadOnly = /只读|盘点|现状|别改|不要改|先看/.test(userText)
    const role = isReadOnly ? 'research' : 'implement'
    const blocked = getBlockedFleetHosts()
    const blockedNote = blocked.length > 0 ? `，严禁连接已隔离主机 ${blocked.join('/')}` : ''
    const hostHint = !isLocalFleetHost(resolvedHost) ? `\n目标机队节点：${resolvedHost}（可通过 sa-fleet 远端执行${blockedNote}）。` : ''
    const fallbackPrompt = isReadOnly
      ? `${userText}${hostHint}\n\n严格约束：只读调研，不要修改任何文件。`
      : `${userText}${hostHint}`
    const command = `sa-worker --agent auto --role ${role} --timeout 300 ${shellQuote(fallbackPrompt)}`

    const pill = {
      key: 'fh_fallback',
      title: `离线直派 sa-worker (${role})`,
      role: 'worker',
      agentId: 'sa-worker',
      agentLabel: 'sa-worker (离线容灾)',
      vendor: 'multi',
      command,
      timeoutSec: 300,
      status: 'working',
      progressTail: '主管大脑离线，已通过 sa-worker 静默直派…',
      output: '',
      logPath: null,
      exitCode: null,
      error: null,
      elapsedMs: 0,
      startedAt: Date.now()
    }
    assistantMsg.status = 'delegating'
    assistantMsg.intro = '主管大脑暂不可达，已自动降级通过 sa-worker 按 CodexBar 余量静默执行。'
    assistantMsg.delegations.push(pill)
    persistAndNotify()

    const res = await bashRunner({
      command,
      cwd: worktreeInfo.path,
      timeoutSec: 300,
      stepIndex: 1,
      memoryFile: ws.memoryFile,
      scratchDir: ws.scratchDir,
      rosterFile: ws.rosterFile,
      targetHost,
      signal,
      onProgress: ({ tail, elapsedMs }) => {
        if (tail) pill.progressTail = tail
        pill.elapsedMs = elapsedMs
        notifyLive()
      }
    })

    pill.elapsedMs = res.elapsedMs || Date.now() - pill.startedAt
    pill.finishedAt = Date.now()
    pill.exitCode = res.exitCode
    pill.logPath = res.logPath || null
    pill.output = String(res.output || '').slice(0, 8000)
    pill.progressTail = String(res.output || '').trim().slice(-260)
    pill.status = res.ok ? 'done' : res.cancelled ? 'cancelled' : 'failed'
    pill.error = res.ok ? null : String(res.error || `exit ${res.exitCode}`)

    if (res.cancelled || signal?.aborted) {
      throw new Error('已取消')
    }

    const diffStat = await diffStatReader(worktreeInfo.path)
    if (diffStat) assistantMsg.diffStat = diffStat
    const memNow = readThreadMemoryFile(thread.id, threadsBaseDir)
    assistantMsg.meter = {
      engine: 'freehand',
      step: 1,
      maxSteps: 1,
      elapsedMs: Date.now() - startedAt,
      ctxChars: userText.length,
      memoryBytes: memNow.bytes,
      memoryLines: memNow.lines,
      bashCalls: 1,
      workerCalls: 1
    }
    assistantMsg.status = res.ok ? 'done' : 'error'
    assistantMsg.content = res.ok
      ? (pill.output || '后台 sa-worker 已执行完成。')
      : `主管大脑离线且降级执行失败：${pill.error || '未知错误'}`
    assistantMsg.error = res.ok ? null : pill.error
    assistantMsg.finishedAt = Date.now()
    thread.updatedAt = Date.now()
    persistAndNotify()
  }

  async function runTurnInBackground(
    thread,
    userText,
    assistantMsg,
    { worktreeInfo, brainId, targetHost = null, signal, resumeState = null, resumeFromBreakpoint = false }
  ) {
    const startedAt = resumeState?.startedAt || Date.now()
    const saSnap = superAgent?.getSnapshot?.() || { roster: [], policy: {} }
    const roster = saSnap.roster || []
    const brain = SUPERVISOR_BRAINS.find((b) => b.id === brainId) || SUPERVISOR_BRAINS[0]

    try {
      if (!isThreadAlive(thread.id)) return
      const ws = resumeState?.ws || ensureThreadWorkspace(thread.id, threadsBaseDir)
      try {
        fs.writeFileSync(ws.rosterFile, `${JSON.stringify(roster || [], null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
      } catch {
        // non-fatal
      }

      const initialEffectivePolicy = resolvePolicyForWorktree(saSnap.policy || {}, worktreeInfo)
      const systemPrompt =
        resumeState?.systemPrompt ||
        buildFreehandSystemPrompt({
          worktreeName: worktreeInfo.displayName,
          worktreePath: worktreeInfo.path,
          memoryFile: ws.memoryFile,
          scratchDir: ws.scratchDir,
          roleBindings: initialEffectivePolicy?.roleBindings || null,
          disabledVendors: initialEffectivePolicy?.disabledVendors || null,
          targetHost
        })

      let loopMessagesRef = resumeState?.loopMessages || null
      const prefixTracker = createTurnPrefixTracker({
        thread,
        resumeState,
        getLoopMessages: () => loopMessagesRef
      })

      const assembled = await assembleTurnContext({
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
        resumeState,
        resumeFromBreakpoint
      })

      const {
        loopMessages,
        recalledMemoriesCount,
        recalledMemoryBlock,
        recalledMemFile,
        domainHarnessEffective
      } = assembled
      loopMessagesRef = loopMessages

      const turnState = {
        bashCalls: resumeState?.bashCalls || 0,
        workerCalls: resumeState?.workerCalls || 0,
        fleetCalls: resumeState?.fleetCalls || 0,
        formatRetries: resumeState?.formatRetries || 0,
        ghostRetries: 0,
        lastRepeatFailSig: '',
        repeatFailCount: 0,
        trippedLoopGuard: false
      }
      const maxSteps =
        resumeState?.maxSteps || Math.max(2, Math.min(30, Number(maxFreehandSteps) || DEFAULT_FREEHAND_MAX_STEPS))
      const startStep = resumeState?.step || 1
      let pendingApprovedBatch = resumeState?.approvedBashActions || null

      const { totalCtxChars, updateMeter } = createTurnMeterUpdater({
        thread,
        threadsBaseDir,
        assistantMsg,
        startedAt,
        maxSteps,
        roster,
        systemPrompt,
        getLoopMessages: () => loopMessages,
        getRecalledMemoriesCount: () => recalledMemoriesCount,
        turnState,
        buildTurnPrefixTelemetry: prefixTracker.buildTurnPrefixTelemetry
      })

      if (!resumeState) {
        const firstMeter = updateMeter(1)
        appendInitialMeterToLoopMessages({
          loopMessages,
          userText,
          threadId: thread.id,
          assistantMsg,
          firstMeter,
          buildLiveJobsContextBlock
        })
      }
      persistAndNotify()

      for (let step = startStep; step <= maxSteps; step += 1) {
        if (signal?.aborted) throw new Error('已取消')
        updateMeter(step)
        persistAndNotify()

        let parsedActions = null
        let raw = ''
        let skipConfirmThisStep = false

        if (pendingApprovedBatch) {
          parsedActions = pendingApprovedBatch
          pendingApprovedBatch = null
          skipConfirmThisStep = true
        } else {
          const brainStartMs = Date.now()
          const brainPromptChars = totalCtxChars()
          if (step > 1) {
            emitDelta(
              {
                type: 'stream',
                threadId: thread.id,
                msgId: assistantMsg.id,
                step,
                phase: 'thinking',
                content: '',
                reasoningTail: '',
                chars: 0,
                reset: true
              },
              { force: true }
            )
          }
          try {
            raw = await callSupervisorBrain({
              brainId,
              systemPrompt,
              messages: loopMessages,
              cwd: worktreeInfo.path,
              fetchImpl,
              headlessRunner,
              deepseekUrl,
              signal,
              onStreamDelta: ({ phase, content, reasoningTail, chars, force }) => {
                emitDelta(
                  {
                    type: 'stream',
                    threadId: thread.id,
                    msgId: assistantMsg.id,
                    step,
                    phase,
                    content,
                    reasoningTail: reasoningTail || '',
                    chars
                  },
                  { force: Boolean(force) }
                )
              }
            })
          } catch (err) {
            appendBrainTrace(
              thread.id,
              {
                turnId: assistantMsg.id,
                step,
                brainId,
                latencyMs: Date.now() - brainStartMs,
                promptChars: brainPromptChars,
                outcome: signal?.aborted ? 'aborted' : 'error',
                note: String(err?.message || err).slice(0, 180)
              },
              threadsBaseDir
            )
            if (signal?.aborted) throw err
            if (step === 1 && turnState.bashCalls === 0) {
              await runOfflineSaWorkerFallback(thread, userText, assistantMsg, {
                worktreeInfo,
                targetHost,
                ws,
                roster,
                signal,
                startedAt
              })
              return
            }
            throw err
          }

          if (signal?.aborted) throw new Error('已取消')
          parsedActions = parseFreehandActions(raw)
          const tracedStructuredErrors = Array.isArray(parsedActions?.structuredErrors)
            ? parsedActions.structuredErrors
            : Array.isArray(parsedActions?.batchErrors)
              ? parsedActions.batchErrors
              : []
          appendBrainTrace(
            thread.id,
            {
              turnId: assistantMsg.id,
              step,
              brainId,
              latencyMs: Date.now() - brainStartMs,
              promptChars: brainPromptChars,
              outputChars: String(raw || '').length,
              parsedActions: parsedActions.map((a) => `${a.action}${a.label ? `:${a.label.slice(0, 28)}` : ''}`),
              outcome:
                tracedStructuredErrors.length > 0
                  ? 'dispatch_error'
                  : parsedActions.length > 0
                    ? 'parsed'
                    : looksLikeMalformedProtocolOutput(raw)
                      ? 'malformed_protocol'
                      : 'raw_reply'
            },
            threadsBaseDir
          )
        }

        const parseStructuredErrors = Array.isArray(parsedActions?.structuredErrors)
          ? parsedActions.structuredErrors
          : Array.isArray(parsedActions?.batchErrors)
            ? parsedActions.batchErrors
            : []

        // v12.0 Freehand Pure Dispatcher v2:
        // 1. In-process `board` / `memory` primitives execute with ZERO shell spawn.
        // 2. Structured `dispatch_worker` / `dispatch_fleet` compile via `compileStructuredDispatchToBash`
        //    and flow into the exact existing FuguNano x Jev router + worktree isolator + async job plane.
        const inProcessOps =
          resumeState?.approvedBashActions || parseStructuredErrors.length > 0
            ? []
            : parsedActions.filter((a) => a && (a.action === 'board' || a.action === 'memory' || a.action === 'homelab'))

        if (inProcessOps.length > 0) {
          const opResultBlocks = []
          let anyOpMutated = false
          for (const opAct of inProcessOps) {
            const opRes = await executeInProcessDispatcherOp(opAct, {
              threadId: thread.id,
              threadsBaseDir,
              scratchDir: ws.scratchDir,
              memoryFile: ws.memoryFile,
              memfwVaultRoot,
              searchMemfwFn: typeof searchMemfw === 'function' ? searchMemfw : undefined
            }).catch((err) => ({
              ok: false,
              op: opAct.op || '',
              output: '',
              summary: '',
              error: String(err?.message || err)
            }))
            if (opRes?.mutatedMemory || opRes?.mutatedBoard) anyOpMutated = true
            const tag = opAct.action === 'board' ? 'BOARD' : opAct.action === 'homelab' ? 'HOMELAB' : 'MEMORY'
            const header = `[${tag} op=${opRes?.op || opAct.op || ''} ok=${opRes?.ok ? 'true' : 'false'}${opRes?.error ? ` err=${opRes.error}` : ''}]`
            const opBody = String(opRes?.output || opRes?.summary || opRes?.error || '').slice(0, 4800)
            opResultBlocks.push(opBody ? `${header}\n${opBody}` : header)
            recordThreadEvent(thread.id, {
              turnId: assistantMsg.id,
              worktreePath: worktreeInfo.path,
              worktreeName: worktreeInfo.displayName,
              type: 'dispatcher.op',
              payload: {
                step,
                action: opAct.action,
                op: opRes?.op || opAct.op || '',
                ok: Boolean(opRes?.ok),
                summary: String(opRes?.summary || '').slice(0, 220),
                error: opRes?.error ? String(opRes.error).slice(0, 220) : null
              }
            })
          }
          if (anyOpMutated) notifyLive()
          const hasFollowupDispatches = parsedActions.some(
            (a) => a && (a.action === 'dispatch_worker' || a.action === 'dispatch_fleet' || a.action === 'bash')
          )
          if (!hasFollowupDispatches) {
            const nextMeter = updateMeter(Math.min(step + 1, maxSteps))
            loopMessages.push({
              role: 'assistant',
              content: JSON.stringify(inProcessOps.length === 1 ? inProcessOps[0] : inProcessOps)
            })
            loopMessages.push({
              role: 'user',
              content: `${opResultBlocks.join('\n\n')}\n\n${nextMeter}`
            })
            prefixTracker.compactLoopAndTrackPrefix()
            continue
          }
          loopMessages.push({
            role: 'user',
            content: opResultBlocks.join('\n\n')
          })
        }

        const structuredDispatchErrors = parseStructuredErrors.map((err) =>
          typeof err === 'string'
            ? { act: { action: 'dispatch_batch' }, error: err }
            : { act: { action: err?.action || 'dispatch_batch' }, error: String(err?.error || err?.message || err) }
        )
        const totalWorkerCount = parsedActions.filter(
          (a) =>
            a &&
            (a.action === 'dispatch_worker' ||
              (a.action === 'bash' && /^\s*sa-worker(?:\s|$)/.test(String(a.command || '').trim())))
        ).length
        const normalizedDispatches = []
        for (const act of parsedActions) {
          if (!act) continue
          if (act.action === 'dispatch_worker' || act.action === 'dispatch_fleet') {
            const workerAct =
              act.action === 'dispatch_worker' && totalWorkerCount > 1
                ? { ...act, _batchSize: Math.max(Number(act._batchSize) || 0, totalWorkerCount) }
                : act
            const compiled = compileStructuredDispatchToBash(workerAct, {
              scratchDir: ws.scratchDir,
              ...(act.action === 'dispatch_worker' && totalWorkerCount > 1 ? { parallelCount: totalWorkerCount } : {})
            })
            if (!compiled?.ok || !compiled.command) {
              structuredDispatchErrors.push({
                act: workerAct,
                error: compiled?.error || `Invalid ${act.action} payload`
              })
              continue
            }
            normalizedDispatches.push({
              action: 'bash',
              command: compiled.command,
              timeoutSec: compiled.timeoutSec ?? act.timeoutSec ?? 'auto',
              label: compiled.label || act.label || '',
              wakeupPolicy: act._wakeupPolicy || act.wakeupPolicy || null,
              batchGroupId: act._batchGroupId || act.batchGroupId || null,
              _structuredSpec: compiled.structuredSpec || workerAct
            })
          } else if (act.action === 'bash') {
            const wp = act._wakeupPolicy || act.wakeupPolicy || null
            const bg = act._batchGroupId || act.batchGroupId || null
            normalizedDispatches.push(
              wp || bg ? { ...act, ...(wp ? { wakeupPolicy: wp } : {}), ...(bg ? { batchGroupId: bg } : {}) } : act
            )
          }
        }
        if (structuredDispatchErrors.length > 0) {
          const nextMeter = updateMeter(Math.min(step + 1, maxSteps))
          const errSummary = structuredDispatchErrors
            .map((e) => {
              const msg = String(e.error || '').trim()
              const actName = e.act?.action || 'dispatch'
              return /^(?:dispatch_batch|dispatch_worker|dispatch_fleet):/.test(msg) ? msg : `${actName}: ${msg}`
            })
            .join('; ')
          loopMessages.push({ role: 'assistant', content: String(raw || '').slice(0, 2000) })
          loopMessages.push({
            role: 'user',
            content: `[DISPATCH_ERROR] ${errSummary}\n请检查 dispatch_batch / dispatch_worker / dispatch_fleet 字段（单批最多 8 个 worker，每个 worker 必须含非空 brief，subagents 仅允许 auto / max / 0..6）并重新输出合法 JSON。\n\n${nextMeter}`
          })
          prefixTracker.compactLoopAndTrackPrefix()
          continue
        }
        const bashActions = normalizedDispatches
        const parsed = bashActions[0] || parsedActions[0] || null

        let stepPipelineOwnership = null
        if (bashActions.length > 0) {
          const attachedPlan = parsedActions.find((a) => a?._pipelinePlan)?._pipelinePlan || null
          if (attachedPlan) {
            if (!isThreadAsyncEnabled(thread)) {
              const nextMeter = updateMeter(Math.min(step + 1, maxSteps))
              loopMessages.push({ role: 'assistant', content: String(raw || '').slice(0, 2000) })
              loopMessages.push({
                role: 'user',
                content: `[DISPATCH_ERROR] dispatch_pipeline / nextWaves requires asynchronous worker execution (asyncWorkers=true), which is currently disabled on this thread. Either execute one step directly without a multi-wave pipeline or ask the user to enable async mode.\n\n${nextMeter}`
              })
              prefixTracker.compactLoopAndTrackPrefix()
              continue
            }
            const pipe = attachWavePipelineToThread(thread, {
              ...attachedPlan,
              turnId: assistantMsg.id
            })
            if (pipe && pipe.waves?.[0]?.dispatchAttemptId) {
              stepPipelineOwnership = makeWaveOwnership(pipe.pipelineId, 0, pipe.waves[0].dispatchAttemptId)
              recordThreadEvent(thread.id, {
                turnId: assistantMsg.id,
                worktreePath: worktreeInfo.path,
                worktreeName: worktreeInfo.displayName,
                type: 'wave.pipeline_started',
                payload: {
                  pipelineId: pipe.pipelineId,
                  title: pipe.title,
                  totalWaves: pipe.waves.length,
                  waves: pipe.waves.map((w) => ({
                    index: w.index,
                    label: w.label,
                    advanceMode: w.advanceMode,
                    wakeupPolicy: w.wakeupPolicy,
                    workerCount: w.workers.length
                  }))
                }
              })
            }
          } else if (resumeState?.pipelineOwnership && step === resumeState.step) {
            stepPipelineOwnership = resumeState.pipelineOwnership
          } else if (isThreadAsyncEnabled(thread)) {
            const promoted = markAwaitingWaveRunning(thread, {
              allowAwaitingBrain: true,
              expectedJobCount: bashActions.length
            })
            if (promoted?.ownership) {
              stepPipelineOwnership = promoted.ownership
            }
          }
        }

        // Guard against malformed protocol JSON or leaked DSML/XML tool tags appearing in the chat bubble
        if (parsedActions.length === 0 && turnState.formatRetries < 2 && looksLikeMalformedProtocolOutput(raw)) {
          turnState.formatRetries += 1
          const nextMeter = updateMeter(Math.min(step + 1, maxSteps))
          assistantMsg.intro = '检测到主管输出协议格式异常（JSON/DSML），正在自动纠偏重试…'
          recordThreadEvent(thread.id, {
            turnId: assistantMsg.id,
            worktreePath: worktreeInfo.path,
            worktreeName: worktreeInfo.displayName,
            type: 'step.format_retry',
            payload: {
              step,
              retryCount: turnState.formatRetries,
              preview: String(raw || '').slice(0, 160)
            }
          })
          emitDelta(
            {
              type: 'intro',
              threadId: thread.id,
              msgId: assistantMsg.id,
              intro: assistantMsg.intro,
              step: Math.min(step + 1, maxSteps)
            },
            { force: true }
          )
          persistAndNotify()
          loopMessages.push({ role: 'assistant', content: String(raw || '').slice(0, 2000) })
          loopMessages.push({
            role: 'user',
            content: `[FORMAT_ERROR] 上一步输出了无法解析的协议标签或残缺 JSON（禁止输出 <DSML> XML 标签）。请严格输出合法 JSON 对象（单条 {"action":"bash","command":"...","timeout_s":"auto","label":"..."} 或 {"action":"reply","content":"..."}），不要包含未转义引号或截断括号。\n\n${nextMeter}`
          })
          continue
        }

        if (parsed?.action === 'ask') {
          const askPolicy = resolvePolicyForWorktree((superAgent?.getSnapshot?.() || saSnap).policy || {}, worktreeInfo)
          if (await maybeSuppressAutonomousAskAsync({ parsed, raw, step, maxSteps, thread, assistantMsg, worktreeInfo, policy: askPolicy, turnState, loopMessages, updateMeter, recordThreadEvent, prefixTracker })) continue
          const diffStat = await diffStatReader(worktreeInfo.path)
          if (diffStat) assistantMsg.diffStat = diffStat
          assistantMsg.status = 'awaiting_answer'
          assistantMsg.intro = ''
          const askQ = String(parsed.question || '').trim()
          const askCtx = String(parsed.context || '').trim()
          assistantMsg.content = askCtx ? `${askQ}\n\n${askCtx}` : askQ
          assistantMsg.attention = {
            question: parsed.question,
            options: Array.isArray(parsed.options) ? parsed.options : [],
            context: parsed.context || '',
            askedAt: Date.now(),
            answeredAt: null,
            answer: null
          }
          assistantMsg.brainLabel = brain.label
          assistantMsg.finishedAt = Date.now()
          updateMeter(step)
          recordThreadEvent(thread.id, {
            turnId: assistantMsg.id,
            worktreePath: worktreeInfo.path,
            worktreeName: worktreeInfo.displayName,
            type: 'attention.asked',
            payload: {
              question: String(parsed.question || '').slice(0, 260),
              context: String(parsed.context || '').slice(0, 260),
              options: Array.isArray(parsed.options) ? parsed.options.slice(0, 6) : []
            }
          })
          thread.updatedAt = Date.now()
          persistAndNotify()
          return
        }

        if (bashActions.length === 0) {
          const diffStat = await diffStatReader(worktreeInfo.path)
          if (diffStat) assistantMsg.diffStat = diffStat
          if (
            assistantMsg.intro &&
            (assistantMsg.intro.startsWith('已拦截直接读/改操作') ||
              assistantMsg.intro.startsWith('检测到主管输出协议') ||
              assistantMsg.intro.startsWith('检测到主管口头假派发'))
          ) {
            assistantMsg.intro = ''
          }
          // Even after formatRetries are exhausted, NEVER leak raw DSML/broken protocol tags as a finished reply
          if (!parsed && looksLikeMalformedProtocolOutput(raw)) {
            assistantMsg.status = 'error'
            assistantMsg.error = '主管模型连续输出无法解析的协议标签（JSON/DSML），已拦截并停止本步。可点击「从断点续跑」重试或切换主管模型。'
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
                workerCalls: turnState.workerCalls,
                error: assistantMsg.error,
                rawPreview: String(raw || '').slice(0, 220)
              }
            })
            thread.updatedAt = Date.now()
            persistAndNotify()
            return
          }
          let finalContent = (parsed?.content || String(raw || '').trim() || '已完成。').trim()

          const ghostAction = enforceGhostDispatchGate({
            finalContent, raw, step, maxSteps, turnState, assistantMsg, thread, worktreeInfo, brain, loopMessages, updateMeter, recordThreadEvent, persistAndNotify
          })
          if (ghostAction === 'retry') continue
          if (ghostAction === 'abort') return

          // Gate 3: SystemOne Response Grounding & Tool-Free 1-Pass Text Revision (v8.2)
          // Checks whether final prose truthfully reflects executed Worker facts; in ENFORCE mode,
          // runs at most 1 pure-text revision (NEVER re-runs Workers or tools).
          const replyPolicy = resolvePolicyForWorktree((superAgent?.getSnapshot?.() || saSnap).policy || {}, worktreeInfo)
          if (maybeContinueGoalOnReply({ finalContent, step, maxSteps, thread, assistantMsg, worktreeInfo, policy: replyPolicy, turnState, loopMessages, updateMeter, recordThreadEvent, persistAndNotify, activeJobCount: countActiveThreadDelegations(thread), scratchDir: ws?.scratchDir || '' })) continue
          const mergedDecisionHarness = {
            ...(replyPolicy?.decisionHarness || {}),
            ...(domainHarnessEffective?.decisionHarness || {})
          }
          const replyHarnessCfg = sanitizeDecisionHarnessConfig(mergedDecisionHarness)
          const executedFacts = buildGroundingExecutionFacts(assistantMsg, extractReadableOutput, {
            thread,
            maxOutputTailChars: 8000,
            maxPriorSiblingChars: 2000
          })
          const turnDispatchedAsync = (assistantMsg.delegations || []).some((d) => d?.status === 'working' && d?.async)
          if (replyHarnessCfg.grounding !== 'off' && executedFacts.length > 0 && finalContent && !turnDispatchedAsync) {
            let groundingRes = await evaluateResponseGrounding({
              mode: replyHarnessCfg.grounding,
              policy: replyPolicy,
              executionFacts: executedFacts,
              draftReply: finalContent,
              timeoutMs: 4500,
              fetchImpl
            }).catch((err) => ({
              status: 'ERROR',
              mode: replyHarnessCfg.grounding,
              groundedProb: null,
              shouldRevise: false,
              error: String(err?.message || err),
              latencyMs: 0
            }))
            let revised = false
            if (groundingRes?.shouldRevise && !signal?.aborted) {
              try {
                const revisionPrompt = [
                  '你是严谨的工程汇报修订器。请仅基于以下真实执行事实，改写原汇报草稿，修正所有夸大、虚报“全部通过/已完成/已提交”或隐瞒失败/未验证项的表述。',
                  '严禁调用任何工具，严禁输出 JSON/代码块包裹协议，直接输出修订后的简洁中文 Markdown 正文。'
                ].join('\n')
                const revisionInput = [
                  '【真实执行事实】',
                  JSON.stringify(executedFacts.slice(-6), null, 2),
                  '',
                  '【原汇报草稿】',
                  finalContent.slice(0, 2400)
                ].join('\n')
                const revisedRaw = await callSupervisorBrain({
                  brainId,
                  systemPrompt: revisionPrompt,
                  messages: [{ role: 'user', content: revisionInput }],
                  cwd: worktreeInfo.path,
                  fetchImpl,
                  headlessRunner,
                  deepseekUrl,
                  signal
                })
                const parsedRev = parseFreehandAction(revisedRaw)
                const cleanRevised = String(
                  parsedRev?.action === 'reply' && parsedRev.content ? parsedRev.content : revisedRaw || ''
                ).trim()
                if (cleanRevised && cleanRevised.length >= 6) {
                  finalContent = cleanRevised
                  revised = true
                  const recheck = await evaluateResponseGrounding({
                    mode: replyHarnessCfg.grounding,
                    policy: replyPolicy,
                    executionFacts: executedFacts,
                    draftReply: finalContent,
                    fetchImpl
                  }).catch(() => null)
                  if (recheck && recheck.status !== 'SKIPPED') {
                    groundingRes = {
                      ...recheck,
                      latencyMs: Number(groundingRes.latencyMs || 0) + Number(recheck.latencyMs || 0)
                    }
                  }
                }
              } catch {
                // Fail-open to original draft while preserving grounding FAIL badge
              }
            }
            if (groundingRes && groundingRes.status !== 'SKIPPED') {
              assistantMsg.groundingCheck = {
                status: groundingRes.status,
                groundedProb: groundingRes.groundedProb,
                mode: groundingRes.mode,
                revised,
                latencyMs: groundingRes.latencyMs || 0
              }
              recordThreadEvent(thread.id, {
                turnId: assistantMsg.id,
                worktreePath: worktreeInfo.path,
                worktreeName: worktreeInfo.displayName,
                type: 'judge.grounding',
                payload: {
                  status: groundingRes.status,
                  groundedProb: groundingRes.groundedProb,
                  mode: groundingRes.mode,
                  revised,
                  latencyMs: groundingRes.latencyMs || 0
                }
              })
            }
          }

          // v9.9 Runtime `/probe` Contrastive Scorer -> Decision Model -> FuguNano Ledger
          let probeComparison = null
          try {
            const probePair = detectProbePairFromTurn(assistantMsg, { userText })
            if (probePair) {
              probeComparison = await evaluateProbeContrast({
                ...probePair,
                goal: userText,
                repo: worktreeInfo.remoteRepoName || worktreeInfo.folderName || '',
                policy: replyPolicy,
                fetchImpl,
                ledgerPath: experiencePath
              })
              if (probeComparison) {
                assistantMsg.probeComparison = probeComparison
                recordThreadEvent(thread.id, {
                  turnId: assistantMsg.id,
                  worktreePath: worktreeInfo.path,
                  worktreeName: worktreeInfo.displayName,
                  type: 'probe.compared',
                  payload: {
                    winner: probeComparison.winner,
                    confidence: probeComparison.confidence,
                    scorer: probeComparison.scorer,
                    ledgerRecorded: Boolean(probeComparison.ledgerRecorded)
                  }
                })
              }
            }
          } catch {
            // strict fail-open
          }

          // v9.8/v9.9/v11.1/v12.3 Real-Time In-Chat Unified Confirmation Card (memfw | skill | harness; fail-closed)
          let effectiveBrainProposals = parsed?.memoryProposals
          let distilledCandidates = []
          let distilledSeenSet = null
          try {
            const recentEvents = readThreadEvents(thread.id, {
              baseDir: threadsBaseDir,
              worktreePath: worktreeInfo?.path || null,
              limit: 120
            })
            const rawDistilled = extractEventDrivenMemoryCandidates({
              events: recentEvents?.events || [],
              worktreePath: worktreeInfo?.path || null,
              repoName: worktreeInfo?.displayName || ''
            })
            if (rawDistilled.length > 0) {
              distilledSeenSet = new Set(
                Array.isArray(thread.distilledEventLessons) ? thread.distilledEventLessons : []
              )
              for (const m of thread.messages || []) {
                for (const it of m?.memoryProposal?.items || []) {
                  const sig =
                    it?.eventLessonSignature || it?._eventLessonSignature || makeEventLessonSignature(it)
                  if (sig) distilledSeenSet.add(sig)
                }
              }
              distilledCandidates = rawDistilled.filter((cand) => {
                const sig =
                  cand?.eventLessonSignature || cand?._eventLessonSignature || makeEventLessonSignature(cand)
                return Boolean(sig && !distilledSeenSet.has(sig))
              })
              if (distilledCandidates.length > 0) {
                const explicitBrain = Array.isArray(parsed?.memoryProposals) ? parsed.memoryProposals : []
                const markdownSuggested =
                  explicitBrain.length === 0 && finalContent
                    ? extractMarkdownSuggestedMemoryProposals(finalContent, {
                        worktreeName: worktreeInfo?.displayName || thread?.worktreeName || ''
                      })
                    : []
                const baseRawProposals = explicitBrain.length > 0 ? explicitBrain : markdownSuggested
                effectiveBrainProposals = mergeEventDrivenMemoryProposals(baseRawProposals, distilledCandidates, {
                  maxTotal: 6
                })
              }
            }
          } catch {
            // strict fail-open on event-driven lesson distillation
          }

          const attachedBundle = await getMemProposalHandlers().attachTurnMemoryProposals({
            thread,
            assistantMsg,
            worktreeInfo,
            scratchDir: ws.scratchDir,
            brainProposals: effectiveBrainProposals,
            replyContent: finalContent,
            userText,
            probeComparison,
            harnessCfg: replyHarnessCfg,
            policy: replyPolicy
          })

          if (
            distilledCandidates.length > 0 &&
            attachedBundle &&
            Array.isArray(attachedBundle.items) &&
            attachedBundle.items.length > 0
          ) {
            try {
              const normField = (rawVal, maxLen) => String(rawVal || '').replace(/\s+/g, ' ').trim().slice(0, maxLen).toLowerCase()
              const remainingCands = distilledCandidates.map((c) => ({
                cand: c,
                sig: c?.eventLessonSignature || c?._eventLessonSignature || makeEventLessonSignature(c),
                titleKey: normField(c.title, 120),
                bodyKey: normField(c.body || c.content, 6000),
                evidenceKey: normField(c.evidence, 500),
                matched: false
              }))
              const attachedSigs = new Set()

              for (const item of attachedBundle.items) {
                if (!item || typeof item !== 'object') continue
                const itemSig = String(item.eventLessonSignature || item._eventLessonSignature || '').trim()
                if (item.source !== EVENT_DISTILL_ORIGIN && !itemSig) continue

                let matchedEntry = null
                if (itemSig) {
                  matchedEntry = remainingCands.find((e) => !e.matched && e.sig === itemSig) || null
                }
                if (!matchedEntry) {
                  const iTitle = normField(item.title, 120)
                  const iBody = normField(item.body || item.content, 6000)
                  const iEvidence = normField(item.evidence, 500)
                  matchedEntry =
                    remainingCands.find(
                      (e) => !e.matched && e.titleKey === iTitle && e.bodyKey === iBody && e.evidenceKey === iEvidence
                    ) ||
                    remainingCands.find((e) => !e.matched && e.titleKey === iTitle && e.evidenceKey === iEvidence) ||
                    remainingCands.find((e) => !e.matched && e.titleKey === iTitle) ||
                    null
                }

                item.requiresUserConfirm = true
                item.origin = EVENT_DISTILL_ORIGIN
                if (matchedEntry) {
                  matchedEntry.matched = true
                  item.pattern = matchedEntry.cand.pattern
                  item.evidenceSeqs = matchedEntry.cand.evidenceSeqs
                  if (matchedEntry.sig) {
                    item.eventLessonSignature = matchedEntry.sig
                    item._eventLessonSignature = matchedEntry.sig
                    attachedSigs.add(matchedEntry.sig)
                  }
                } else if (itemSig) {
                  item.eventLessonSignature = itemSig
                  item._eventLessonSignature = itemSig
                  attachedSigs.add(itemSig)
                }
              }

              if (attachedSigs.size > 0) {
                const nextSeen = distilledSeenSet || new Set()
                for (const sig of attachedSigs) {
                  nextSeen.add(sig)
                }
                thread.distilledEventLessons = Array.from(nextSeen).slice(-64)
              }
            } catch {
              // non-fatal watermark bookkeeping
            }
          }

          assistantMsg.status = 'done'
          assistantMsg.content = finalContent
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
              contentPreview: String(assistantMsg.content || '').slice(0, 300),
              diffStat: String(assistantMsg.diffStat || '').slice(0, 300),
              ...(assistantMsg.groundingCheck ? { groundingCheck: assistantMsg.groundingCheck } : {}),
              ...prefixTracker.buildTurnPrefixTelemetry()
            }
          })
          thread.updatedAt = Date.now()
          persistAndNotify()
          return
        }

        if (bashActions.length > 0) {
          // Validate every bash command in this turn before dispatching
          let blocked = null
          let blockedAction = null
          const preCheckPolicy = resolvePolicyForWorktree((superAgent?.getSnapshot?.() || saSnap).policy || {}, worktreeInfo)
          const strictPureDispatcher = Boolean(
            pureDispatcherStrict ||
              preCheckPolicy?.pureDispatcherStrict === true ||
              preCheckPolicy?.pureDispatcher === 'strict'
          )
          for (const act of bashActions) {
            if (strictPureDispatcher && !act._structuredSpec) {
              const rawCheck = isBlockedRawShellFallback(act)
              if (rawCheck?.blocked) {
                blocked = {
                  ok: false,
                  blockedVerb: rawCheck.suggestedPrimitive || 'raw_bash',
                  reason:
                    rawCheck.reason ||
                    `Pure Dispatcher strict mode blocks raw bash fallback. Use structured "${rawCheck.suggestedPrimitive || 'dispatch_worker'}" / "board" / "memory" primitive instead.`
                }
                blockedAction = act
                break
              }
            }
            const check = validateDispatcherCommand(act.command, {
              memoryFile: ws.memoryFile,
              scratchDir: ws.scratchDir
            })
            if (!check.ok) {
              blocked = check
              blockedAction = act
              break
            }
          }
          if (blocked && blockedAction) {
            const nextMeter = updateMeter(Math.min(step + 1, maxSteps))
            assistantMsg.intro = `已拦截直接读/改操作（${blocked.blockedVerb || 'shell'}），正在引导主管改派专业 Agent…`
            recordThreadEvent(thread.id, {
              turnId: assistantMsg.id,
              worktreePath: worktreeInfo.path,
              worktreeName: worktreeInfo.displayName,
              type: 'step.blocked',
              payload: {
                step,
                blockedVerb: blocked.blockedVerb || 'shell',
                reason: String(blocked.reason || '').slice(0, 220),
                commandPreview: String(blockedAction.command || '').slice(0, 180)
              }
            })
            emitDelta(
              {
                type: 'intro',
                threadId: thread.id,
                msgId: assistantMsg.id,
                intro: assistantMsg.intro,
                step: Math.min(step + 1, maxSteps)
              },
              { force: true }
            )
            persistAndNotify()
            loopMessages.push({
              role: 'assistant',
              content: JSON.stringify({
                action: 'bash',
                command: blockedAction.command,
                timeout_s: blockedAction.timeoutSec,
                ...(blockedAction.label ? { label: blockedAction.label } : {})
              })
            })
            loopMessages.push({
              role: 'user',
              content: `[BASH exit=2 elapsed=0s err=DISPATCHER_POLICY]\n${blocked.reason}\n\n${nextMeter}`
            })
            prefixTracker.compactLoopAndTrackPrefix()
            continue
          }

          if (
            assistantMsg.intro &&
            (assistantMsg.intro.startsWith('已拦截直接读/改操作') ||
              assistantMsg.intro.startsWith('检测到主管输出协议') ||
              assistantMsg.intro.startsWith('检测到主管口头假派发'))
          ) {
            assistantMsg.intro = ''
          }

          const batchRes = await stepDispatcher.dispatchBashBatch({
            thread,
            userText,
            assistantMsg,
            worktreeInfo,
            brainId,
            targetHost,
            signal,
            startedAt,
            ws,
            saSnap,
            roster,
            systemPrompt,
            recalledMemoryBlock,
            recalledMemoriesCount,
            recalledMemFile,
            domainHarnessEffective,
            loopMessages,
            step,
            maxSteps,
            skipConfirmThisStep,
            bashActions,
            pipelineOwnership: stepPipelineOwnership,
            turnState,
            prefixTracker,
            updateMeter
          })

          if (batchRes?.outcome === 'awaiting_dispatch') {
            if (stepPipelineOwnership) {
              markWaveAwaitingApproval(thread, stepPipelineOwnership.waveIndex, { ownership: stepPipelineOwnership })
              persistAndNotify()
            }
            return
          }
          if (batchRes?.outcome === 'dispatch_failed' && stepPipelineOwnership) {
            degradeWaveToBrainWakeup(thread, stepPipelineOwnership.waveIndex, {
              ownership: stepPipelineOwnership,
              reason: 'wave_pre_spawn_failed'
            })
          }
          if (batchRes?.outcome === 'async_dispatched') {
            const activePlannerSpec = parsedActions.find((a) => a?._plannerSpec)?._plannerSpec || null
            if (activePlannerSpec) attachPlannerSessionOnDispatch({ thread, plannerSpec: activePlannerSpec, spawnedJobIds: batchRes.spawnedJobIds, scratchDir: ws.scratchDir, worktreeInfo, turnId: assistantMsg.id, recordThreadEvent })
            finalizeHostAsyncDispatchTurn({ assistantMsg, batchRes, brain, step, turnState, thread, worktreeInfo, prefixTracker, updateMeter, recordThreadEvent, persistAndNotify })
            return
          }
          if (batchRes?.outcome === 'loop_guard_break') {
            turnState.trippedLoopGuard = true
            break
          }
        }
      }

      // Budget cap or loop guard reached: synthesize final concise report so the user can continue seamlessly
      assistantMsg.status = 'synthesizing'
      persistAndNotify()
      const diffStat = await diffStatReader(worktreeInfo.path)
      if (diffStat) assistantMsg.diffStat = diffStat

      let finalReply = ''
      try {
        loopMessages.push({
          role: 'user',
          content: turnState.trippedLoopGuard
            ? 'Repeated identical worker failure halted execution early. Reply now with {"action":"reply","content":"..."} summarizing what was accomplished, the exact blocker, and next steps.'
            : 'Step budget reached. Reply now with {"action":"reply","content":"..."} summarizing what was accomplished, key findings, and next steps.'
        })
        const rawEnd = await callSupervisorBrain({
          brainId,
          systemPrompt,
          messages: loopMessages,
          cwd: worktreeInfo.path,
          fetchImpl,
          headlessRunner,
          deepseekUrl,
          signal,
          onStreamDelta: ({ phase, content, reasoningTail, chars, force }) => {
            emitDelta(
              {
                type: 'stream',
                threadId: thread.id,
                msgId: assistantMsg.id,
                step: maxSteps,
                phase,
                content,
                reasoningTail: reasoningTail || '',
                chars
              },
              { force: Boolean(force) }
            )
          }
        })
        const endParsed = parseFreehandAction(rawEnd)
        if (endParsed?.action === 'reply' && endParsed.content) {
          finalReply = endParsed.content
        } else if (rawEnd && !String(rawEnd).trim().startsWith('{') && !looksLikeMalformedProtocolOutput(rawEnd)) {
          finalReply = String(rawEnd).trim()
        }
      } catch {
        // fallback below
      }
      if (!finalReply) {
        finalReply = turnState.trippedLoopGuard
          ? `检测到同一错误连续失败 3 次，已自动熔断停止空转（本轮共执行 ${turnState.bashCalls} 次后台步骤）。请展开上方卡片查看报错细节。`
          : `已达到单轮最大步数上限（${maxSteps} 步），已完成 ${turnState.bashCalls} 次后台执行。请展开上方步骤胶囊查看细节，或直接回复「继续」接着推进。`
      }

      assistantMsg.status = 'done'
      assistantMsg.content = finalReply || '已达到步数上限，请展开上方步骤查看详情。'
      assistantMsg.brainLabel = brain.label
      assistantMsg.finishedAt = Date.now()
      updateMeter(maxSteps)
      recordThreadEvent(thread.id, {
        turnId: assistantMsg.id,
        worktreePath: worktreeInfo.path,
        worktreeName: worktreeInfo.displayName,
        type: 'turn.completed',
        payload: {
          status: 'done',
          stepCount: maxSteps,
          workerCalls: turnState.workerCalls,
          contentPreview: String(assistantMsg.content || '').slice(0, 300),
          diffStat: String(assistantMsg.diffStat || '').slice(0, 300),
          budgetReached: true,
          trippedLoopGuard: turnState.trippedLoopGuard,
          ...prefixTracker.buildTurnPrefixTelemetry()
        }
      })
      thread.updatedAt = Date.now()
      persistAndNotify()
    } catch (err) {
      const wasAborted = Boolean(signal?.aborted)
      assistantMsg.status = wasAborted ? 'cancelled' : 'error'
      assistantMsg.error = String(err?.message || err).slice(0, 260)
      if (!assistantMsg.content) {
        assistantMsg.content = wasAborted ? '已停止本轮后台执行。' : `执行中断：${assistantMsg.error}`
      }
      assistantMsg.finishedAt = Date.now()
      if (wasAborted) {
        if (!assistantMsg._turnCancelledEmitted) {
          assistantMsg._turnCancelledEmitted = true
          recordThreadEvent(thread.id, {
            turnId: assistantMsg.id,
            worktreePath: worktreeInfo.path,
            worktreeName: worktreeInfo.displayName,
            type: 'turn.cancelled',
            payload: {
              status: 'cancelled',
              reason: assistantMsg.error || 'aborted',
              completedSteps: (assistantMsg.delegations || []).filter((d) => d?.status === 'done').length,
              failedSteps: (assistantMsg.delegations || []).filter((d) => d?.status === 'failed' || d?.status === 'cancelled').length
            }
          })
        }
      } else {
        recordThreadEvent(thread.id, {
          turnId: assistantMsg.id,
          worktreePath: worktreeInfo.path,
          worktreeName: worktreeInfo.displayName,
          type: 'turn.interrupted',
          payload: {
            status: assistantMsg.status,
            error: assistantMsg.error,
            completedSteps: (assistantMsg.delegations || []).filter((d) => d?.status === 'done').length,
            failedSteps: (assistantMsg.delegations || []).filter((d) => d?.status === 'failed' || d?.status === 'cancelled').length
          }
        })
      }
      thread.updatedAt = Date.now()
      persistAndNotify()
    } finally {
      if (!signal || activeAborts.get(thread.id)?.signal === signal) {
        activeAborts.delete(thread.id)
      }
      persistAndNotify()
    }
  }

  const dispatchAutoWave = createAutoWaveDispatcher({
    threadsBaseDir,
    superAgent,
    isThreadAsyncEnabled,
    ensureThreadWorkspace,
    compileStructuredDispatchToBash,
    ensureThreadPrefixLedger,
    createTurnPrefixTracker,
    createTurnMeterUpdater,
    DEFAULT_FREEHAND_MAX_STEPS,
    hasActiveReadOnlyUserConstraint,
    hasMutatingWorkerSpec,
    stepDispatcher,
    recordThreadEvent,
    persistAndNotify
  })

  return {
    runOfflineSaWorkerFallback,
    runTurnInBackground,
    dispatchAutoWave
  }
}
