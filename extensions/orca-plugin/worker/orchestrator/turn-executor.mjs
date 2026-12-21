/**
 * orchestrator/turn-executor.mjs — Freehand Turn Loop, Pure Dispatcher v2 & Worker Batch Executor (v12.0)
 *
 * Extracted from supervisor-chat.mjs: executes multi-step Brain turns, in-process `board`/`memory`
 * Pure Dispatcher v2 operations (zero shell spawn), structured `dispatch_worker`/`dispatch_fleet`
 * compilation into the FuguNano x Jev router + worktree isolator + async job plane, and offline fallback.
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import {
  attachReviewOutcomeToLastImplement,
  classifyFailureKind,
  detectProbePairFromTurn,
  evaluateContextReadiness,
  evaluateDispatchGuard,
  evaluateProbeContrast,
  evaluateResponseGrounding,
  extractTaskFeatures,
  loadRoutingExperience,
  recommendForRole,
  recordPairExperience,
  recordRoutingExperience,
  sanitizeDecisionHarnessConfig
} from '../decision/index.mjs'
import {
  buildHarnessProfilePromptBlock,
  decideMemoryRecallPlan,
  queryThreeLayerKnowledge,
  recordCompactionEvent,
  sanitizeSecurityAuditEvent
} from '../knowledge/index.mjs'
import {
  canIsolateParallelWorktree,
  cleanupIsolatedWorktree,
  createIsolatedWorktree,
  extractReadableOutput,
  getBlockedFleetHosts,
  getLocalHostId,
  isLocalFleetHost,
  mergeAndCleanupIsolatedWorktree,
  parseModelIdentity,
  resolveEffectiveModelLabel
} from '../runtime/index.mjs'
import {
  appendBrainTrace,
  backfillThreadEventsIfNeeded,
  buildEventCheckpointContext,
  diffChangedFiles,
  mergeChangedFileLists,
  upsertMemoryLedgerEntry,
  writeStepDigest
} from './chat-store.mjs'
import {
  analyzeParallelBatchPlan,
  applyWorkerMetaToPill,
  evaluateBatchDispatchActions,
  handleWorkerStickyAndCooldown,
  isDestructiveOrBlockingCommand,
  resolveInitialWorkerPillIdentity,
  resolveReviewWorkerVerdict,
  shellQuote
} from './dispatch-planner.mjs'
import {
  DEFAULT_FREEHAND_MAX_STEPS,
  buildFreehandSystemPrompt,
  classifyBashStep,
  compactFreehandLoopMessages,
  compileStructuredDispatchToBash,
  ensureThreadWorkspace,
  executeInProcessDispatcherOp,
  extractStructuredTraceEvents,
  formatMeter,
  isBlockedRawShellFallback,
  looksLikeMalformedProtocolOutput,
  parseFreehandAction,
  parseFreehandActions,
  parseSaWorkerCommandSpec,
  parseSaWorkerMetadata,
  readThreadMemoryFile,
  resolveAdaptiveTimeoutPolicy,
  rewriteSaWorkerCommand,
  validateDispatcherCommand
} from './freehand-runtime.mjs'
import {
  readGitChangedFiles,
  readGitCommittedChangedFiles,
  readGitHead
} from './git-evidence.mjs'
import {
  computeMessagesPrefixSha256,
  createPrefixLedgerState,
  summarizePrefixLedgerTelemetry
} from './prefix-ledger.mjs'
import {
  buildGroundingExecutionFacts,
  detectVerifiedTestPass,
  emitWorkerProgressEvents,
  formatAwaitingDispatchSummary,
  mergeLivePillTraces,
  persistFailedStepLogFallback,
  prepareWorkerBlackboardContext,
  publishWorkerBlackboardCompletion,
  publishWorkerBlackboardFailover,
  scanLiveMetaLogTraces
} from './wakeup-supervision.mjs'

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
  callSupervisorBrain,
  SUPERVISOR_BRAINS,
  getMemProposalHandlers,
  searchMemfw,
  getSnapshot
}) {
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

      let recalledMemoriesCount = resumeState?.recalledMemoriesCount || 0
      let recalledMemoryBlock = resumeState?.recalledMemoryBlock || ''
      const recalledMemFile = path.join(ws.dir, 'recalled-memfw.md')
      let loopMessages = resumeState?.loopMessages || null
      let domainHarnessEffective = null

      // Per-thread Content-Addressed Prefix Ledger (non-enumerable on thread so it persists
      // across wakeups/turns in-memory without polluting super-threads.json on disk).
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
      if (!resumeState) {
        prefixLedger.frozenIndices = []
        prefixLedger.lastPrefixLength = 0
        prefixLedger.prefixSha256 = null
        prefixLedger.lastTurnPrefixMutated = false
        prefixLedger.lastTurnPrefixPreserved = true
      }
      let turnToolTurns = resumeState?.prefixTurnStats?.turnToolTurns || 0
      let turnMutatedTurns = resumeState?.prefixTurnStats?.turnMutatedTurns || 0
      let turnPreservedTurns = resumeState?.prefixTurnStats?.turnPreservedTurns || 0
      let turnCompactedChars = resumeState?.prefixTurnStats?.turnCompactedChars || 0

      const buildTurnPrefixTelemetry = () => {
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

      const compactLoopAndTrackPrefix = () => {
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

      const forwardSecurityAuditEvents = (events, fallbackType) => {
        if (!Array.isArray(events) || events.length === 0) return
        for (const rawEv of events) {
          const sanitized = sanitizeSecurityAuditEvent(rawEv)
          if (!sanitized) continue
          recordThreadEvent(thread.id, {
            turnId: assistantMsg.id,
            worktreePath: worktreeInfo.path,
            worktreeName: worktreeInfo.displayName,
            type: sanitized.type || fallbackType,
            payload: sanitized
          })
        }
      }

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
        const memRecallPlan = decideMemoryRecallPlan({
          thread,
          userText,
          isAsyncWakeup: String(userText || '').startsWith('[异步完成唤醒]'),
          memoryGate: initialEffectivePolicy?.memoryGate || saSnap?.policy?.memoryGate || null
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
            forwardSecurityAuditEvents(skillRes?.securityAuditEvents, 'security.skill_blocked')
            if (skillRes?.matched?.length > 0 && skillRes?.promptBlock) {
              recalledSkillBlock = String(skillRes.promptBlock).trim().slice(0, 4800)
              assistantMsg.recalledSkills = skillRes.matched.map((s) => ({
                skillId: s.skillId,
                name: s.name,
                repo: s.repo,
                score: s.score,
                skillPath: s.skillPath
              }))
              recordThreadEvent(thread.id, {
                turnId: assistantMsg.id,
                worktreePath: worktreeInfo.path,
                worktreeName: worktreeInfo.displayName,
                type: 'knowledge.skill_hub',
                payload: {
                  engine: skillRes.engine || 'memfw-notes',
                  latencyMs: Number(skillRes.latencyMs || 0),
                  skills: skillRes.matched.map((s) => s.skillId)
                }
              })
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
          forwardSecurityAuditEvents(hp?.securityAuditEvents, 'security.harness_untrusted_blocked')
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
            content: String(m.content || '').slice(0, 1200)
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
        const checkpoint = buildEventCheckpointContext({
          threadId: thread.id,
          worktreePath: worktreeInfo.path,
          scratchDir: ws.scratchDir,
          baseDir: threadsBaseDir,
          resumeTurnId: resumeFromBreakpoint ? assistantMsg.id : null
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
          forwardSecurityAuditEvents(hp?.securityAuditEvents, 'security.harness_untrusted_blocked')
          if (hp?.matched) domainHarnessEffective = hp.effective || null
        } catch {
          // strict fail-open
        }
      }

      const totalCtxChars = () =>
        systemPrompt.length + loopMessages.reduce((acc, m) => acc + String(m.content || '').length, 0)

      let bashCalls = resumeState?.bashCalls || 0
      let workerCalls = resumeState?.workerCalls || 0
      let fleetCalls = resumeState?.fleetCalls || 0
      let formatRetries = resumeState?.formatRetries || 0
      const maxSteps = resumeState?.maxSteps || Math.max(2, Math.min(30, Number(maxFreehandSteps) || DEFAULT_FREEHAND_MAX_STEPS))
      const startStep = resumeState?.step || 1
      let pendingApprovedBatch = resumeState?.approvedBashActions || null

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
          recalledMemories: recalledMemoriesCount,
          bashCalls,
          workerCalls,
          fleetCalls,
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

      if (!resumeState) {
        const firstMeter = updateMeter(1)
        const turnLiveJobsBlock = buildLiveJobsContextBlock(thread.id, {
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
      persistAndNotify()

      let lastRepeatFailSig = ''
      let repeatFailCount = 0
      let trippedLoopGuard = false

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
            if (step === 1 && bashCalls === 0) {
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
              outcome: parsedActions.length > 0 ? 'parsed' : looksLikeMalformedProtocolOutput(raw) ? 'malformed_protocol' : 'raw_reply'
            },
            threadsBaseDir
          )
        }
        // v12.0 Freehand Pure Dispatcher v2:
        // 1. In-process `board` / `memory` primitives execute with ZERO shell spawn.
        // 2. Structured `dispatch_worker` / `dispatch_fleet` compile via `compileStructuredDispatchToBash`
        //    and flow into the exact existing FuguNano x Jev router + worktree isolator + async job plane.
        const inProcessOps = resumeState?.approvedBashActions
          ? []
          : parsedActions.filter((a) => a && (a.action === 'board' || a.action === 'memory'))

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
              })
              .catch((err) => ({
                ok: false,
                op: opAct.op || '',
                output: '',
                summary: '',
                error: String(err?.message || err)
              }))
            if (opRes?.mutatedMemory || opRes?.mutatedBoard) anyOpMutated = true
            const tag = opAct.action === 'board' ? 'BOARD' : 'MEMORY'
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
            compactLoopAndTrackPrefix()
            continue
          }
          loopMessages.push({
            role: 'user',
            content: opResultBlocks.join('\n\n')
          })
        }

        const structuredDispatchErrors = []
        const normalizedDispatches = []
        for (const act of parsedActions) {
          if (!act) continue
          if (act.action === 'dispatch_worker' || act.action === 'dispatch_fleet') {
            const compiled = compileStructuredDispatchToBash(act, { scratchDir: ws.scratchDir })
            if (!compiled?.ok || !compiled.command) {
              structuredDispatchErrors.push({
                act,
                error: compiled?.error || `Invalid ${act.action} payload`
              })
              continue
            }
            normalizedDispatches.push({
              action: 'bash',
              command: compiled.command,
              timeoutSec: compiled.timeoutSec ?? act.timeoutSec ?? 'auto',
              label: compiled.label || act.label || '',
              _structuredSpec: compiled.structuredSpec || act
            })
          } else if (act.action === 'bash') {
            normalizedDispatches.push(act)
          }
        }
        if (structuredDispatchErrors.length > 0 && normalizedDispatches.length === 0) {
          const nextMeter = updateMeter(Math.min(step + 1, maxSteps))
          const errSummary = structuredDispatchErrors
            .map((e) => `${e.act?.action || 'dispatch'}: ${e.error}`)
            .join('; ')
          loopMessages.push({ role: 'assistant', content: String(raw || '').slice(0, 2000) })
          loopMessages.push({
            role: 'user',
            content: `[DISPATCH_ERROR] ${errSummary}\n请检查 dispatch_worker / dispatch_fleet 字段并重新输出合法 JSON。\n\n${nextMeter}`
          })
          compactLoopAndTrackPrefix()
          continue
        }
        const bashActions = normalizedDispatches
        const parsed = bashActions[0] || parsedActions[0] || null

        // Guard against malformed protocol JSON or leaked DSML/XML tool tags appearing in the chat bubble
        if (parsedActions.length === 0 && formatRetries < 2 && looksLikeMalformedProtocolOutput(raw)) {
          formatRetries += 1
          const nextMeter = updateMeter(Math.min(step + 1, maxSteps))
          assistantMsg.intro = '检测到主管输出协议格式异常（JSON/DSML），正在自动纠偏重试…'
          recordThreadEvent(thread.id, {
            turnId: assistantMsg.id,
            worktreePath: worktreeInfo.path,
            worktreeName: worktreeInfo.displayName,
            type: 'step.format_retry',
            payload: {
              step,
              retryCount: formatRetries,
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
              assistantMsg.intro.startsWith('检测到主管输出协议'))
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
                workerCalls,
                error: assistantMsg.error,
                rawPreview: String(raw || '').slice(0, 220)
              }
            })
            thread.updatedAt = Date.now()
            persistAndNotify()
            return
          }
          let finalContent = (parsed?.content || String(raw || '').trim() || '已完成。').trim()

          // Gate 3: SystemOne Response Grounding & Tool-Free 1-Pass Text Revision (v8.2)
          // Checks whether final prose truthfully reflects executed Worker facts; in ENFORCE mode,
          // runs at most 1 pure-text revision (NEVER re-runs Workers or tools).
          const replyPolicy = resolvePolicyForWorktree((superAgent?.getSnapshot?.() || saSnap).policy || {}, worktreeInfo)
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

          // v9.8/v9.9/v11.1 Real-Time In-Chat Unified Confirmation Card (memfw | skill | harness; fail-closed)
          await getMemProposalHandlers().attachTurnMemoryProposals({
            thread,
            assistantMsg,
            worktreeInfo,
            scratchDir: ws.scratchDir,
            brainProposals: parsed?.memoryProposals,
            replyContent: finalContent,
            userText,
            probeComparison,
            harnessCfg: replyHarnessCfg,
            policy: replyPolicy
          })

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
              workerCalls,
              contentPreview: String(assistantMsg.content || '').slice(0, 300),
              diffStat: String(assistantMsg.diffStat || '').slice(0, 300),
              ...(assistantMsg.groundingCheck ? { groundingCheck: assistantMsg.groundingCheck } : {}),
              ...buildTurnPrefixTelemetry()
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
            compactLoopAndTrackPrefix()
            continue
          }

          if (
            assistantMsg.intro &&
            (assistantMsg.intro.startsWith('已拦截直接读/改操作') ||
              assistantMsg.intro.startsWith('检测到主管输出协议'))
          ) {
            assistantMsg.intro = ''
          }

          // Unified Single-Authority Routing & Confidence-Gated Dispatch (v5.6.0 + v9.9 Domain Harness Fusion):
          // Merges per-domain Harness Profile overrides (`guardOverrides` + `roleOverrides`) across FuguNano + Gates 0 & 1.
          const livePolicy = resolvePolicyForWorktree((superAgent?.getSnapshot?.() || saSnap).policy || {}, worktreeInfo)
          const confirmMode = livePolicy.confirmBeforeDispatch || 'off'
          const learningMode = livePolicy.learningMode || 'prefill'
          const repoKey = worktreeInfo.remoteRepoName || worktreeInfo.folderName || ''
          const parsedSpecs = bashActions.map((act) => parseSaWorkerCommandSpec(act.command))
          const memfwHints = Array.isArray(assistantMsg.recalledMemories) ? assistantMsg.recalledMemories : []
          const expEntries = loadRoutingExperience({ ledgerPath: experiencePath })

          const collectRecentThreadVendors = () => {
            const out = []
            for (const m of (thread.messages || []).slice(-6)) {
              if (m?.role !== 'assistant') continue
              for (const d of m.delegations || []) {
                if (d?.role === 'worker' && d?.vendor && d.vendor !== 'multi') {
                  out.push(d.vendor)
                }
              }
            }
            return out.slice(-6)
          }
          const threadRecentVendors = collectRecentThreadVendors()

          // Pre-compute features + Decision Model + Single-Authority resolution sequentially with
          // intra-batch multi-vendor spread (v10.0). Skip on post-confirm resume so approved
          // `_resolvedAgent`/`_resolvedModel` are never overwritten by a redundant second pass.
          const evalResults = skipConfirmThisStep
            ? bashActions.map(() => ({}))
            : await evaluateBatchDispatchActions({
            bashActions,
            parsedSpecs,
            userText,
            repoKey,
            worktreePath: worktreeInfo.path,
            roster,
            livePolicy,
            learningMode,
            expEntries,
            memfwHints,
            threadRecentVendors,
            thread,
            budgetUtility: domainHarnessEffective?.budgetUtility || livePolicy?.budgetUtility || null,
            assistantMsg,
            experiencePath,
            playbookPath,
            decisionRunner,
            extractTaskFeaturesFn: extractTaskFeatures,
            recommendForRoleFn: recommendForRole,
            resolveEffectiveModelLabelFn: resolveEffectiveModelLabel,
            getActiveInfraCooldownsFn: getActiveInfraCooldowns,
            fetchImpl
          })

          // Gate 0: Context & 3-Layer OKF Knowledge Readiness (v8.7 — ByteDance Step 02 + REDtech 4-state)
          const harnessCfg = sanitizeDecisionHarnessConfig(livePolicy?.decisionHarness)
          if (!skipConfirmThisStep && harnessCfg.contextReadiness !== 'off' && worktreeInfo.path && bashActions.length > 0) {
            try {
              const okfCtx = await queryThreeLayerKnowledge({
                projectId: worktreeInfo.projectName || worktreeInfo.displayName || path.basename(worktreeInfo.path),
                repoPath: worktreeInfo.path,
                query: userText,
                maxChars: 1400
              })
              if (okfCtx?.bundleExists) {
                const readiness = await evaluateContextReadiness({
                  mode: harnessCfg.contextReadiness,
                  policy: livePolicy,
                  taskGoal: userText,
                  command: bashActions[0]?.command || '',
                  okfContext: okfCtx,
                  timeoutMs: 4000,
                  fetchImpl
                }).catch((err) => ({
                  status: 'ERROR',
                  mode: harnessCfg.contextReadiness,
                  adoption: okfCtx.adoption || 'adapt',
                  readinessProb: null,
                  gaps: okfCtx.gaps || [],
                  shouldBlock: false,
                  error: String(err?.message || err).slice(0, 80),
                  latencyMs: 0
                }))
                if (readiness && readiness.status !== 'SKIPPED') {
                  recordThreadEvent(thread.id, {
                    turnId: assistantMsg.id,
                    worktreePath: worktreeInfo.path,
                    worktreeName: worktreeInfo.displayName,
                    type: 'judge.context_readiness',
                    payload: {
                      step,
                      status: readiness.status,
                      mode: readiness.mode,
                      adoption: readiness.adoption,
                      readinessProb: readiness.readinessProb,
                      stale: Boolean(okfCtx.stale),
                      gaps: (readiness.gaps || []).slice(0, 3),
                      queryEngine: okfCtx.queryEngine,
                      latencyMs: readiness.latencyMs || 0
                    }
                  })
                }
              }
            } catch {
              // strict fail-open on Gate 0 OKF probe
            }
          }

          // Gate 1: SystemOne Pre-Dispatch AutoMode Guard (v8.2)
          // Checks write/build workers against user constraints; ENFORCE is fail-closed
          // (escalates to human DispatchApprovalCard even when confirmMode === 'off').
          const guardResults = skipConfirmThisStep
            ? bashActions.map(() => null)
            : await Promise.all(
                bashActions.map(async (act, idx) => {
              const spec = parsedSpecs[idx]
              if (!spec || harnessCfg.guard === 'off') return null
              const isWriteAction =
                ['implement', 'architect', 'debug'].includes(spec.role) || spec.mode === 'build'
              if (!isWriteAction) return null
              const guardConstraint = livePolicy.domainAddendum
                ? `${userText}\n[Domain Harness Rules]\n${livePolicy.domainAddendum}`
                : userText
              const verdict = await evaluateDispatchGuard({
                mode: harnessCfg.guard,
                policy: livePolicy,
                userConstraint: guardConstraint,
                proposedCommand: act.command,
                role: spec.role,
                execMode: spec.mode,
                worktreeName: worktreeInfo.displayName,
                fetchImpl
              }).catch((err) => ({
                status: 'ERROR',
                mode: harnessCfg.guard,
                safeProb: null,
                shouldBlock: harnessCfg.guard === 'enforce',
                reason: `执行防护调用异常：${String(err?.message || err).slice(0, 80)}`,
                latencyMs: 0
              }))
              if (verdict && verdict.status !== 'SKIPPED') {
                recordThreadEvent(thread.id, {
                  turnId: assistantMsg.id,
                  worktreePath: worktreeInfo.path,
                  worktreeName: worktreeInfo.displayName,
                  type: 'judge.guard',
                  payload: {
                    step,
                    role: spec.role,
                    execMode: spec.mode,
                    status: verdict.status,
                    mode: verdict.mode,
                    safeProb: verdict.safeProb,
                    shouldBlock: Boolean(verdict.shouldBlock),
                    reason: verdict.reason || '',
                    latencyMs: verdict.latencyMs || 0
                  }
                })
              }
              return verdict && verdict.status !== 'SKIPPED' ? verdict : null
            })
          )
          const guardForcedConfirm = !skipConfirmThisStep && guardResults.some((g) => Boolean(g?.shouldBlock))
          const hasDestructiveAction = bashActions.some((act) => isDestructiveOrBlockingCommand(act?.command || ''))
          // v11.1 Autonomous Experience-Driven Pairing:
          // Default `confirmBeforeDispatch: 'off'` (经验自动) dispatches directly by pair experience
          // without popping pairing confirmations, while STILL gating genuinely destructive commands
          // and enforce-mode guard blocks. Explicit `smart` / `writes` / `always` modes honor their
          // contract unless entry autopilot (`autopilotConfirmedAt`) was confirmed.
          const autopilotBypassConfirm = Boolean(thread.autopilotConfirmedAt) && !guardForcedConfirm && !hasDestructiveAction

          if (!skipConfirmThisStep && !autopilotBypassConfirm && (confirmMode !== 'off' || guardForcedConfirm || hasDestructiveAction)) {
            const needsConfirm =
              guardForcedConfirm ||
              hasDestructiveAction ||
              parsedSpecs.some((spec, idx) => {
                if (!spec) return false
                if (confirmMode === 'always') return true
                if (confirmMode === 'smart') {
                  const ev = evalResults[idx]
                  return Boolean(ev?.decision?.shouldAskConfirm)
                }
                return (
                  confirmMode === 'writes' &&
                  (['implement', 'architect', 'debug'].includes(spec.role) || spec.mode === 'build')
                )
              })
            if (needsConfirm) {
              const approvalItems = bashActions.map((act, idx) => {
                const spec = parsedSpecs[idx]
                const meta = classifyBashStep(act.command, act.label)
                if (!spec) {
                  return {
                    index: idx,
                    isWorker: false,
                    label: act.label || meta.title,
                    role: 'shell',
                    briefPreview: act.command.slice(0, 120),
                    originalCommand: act.command
                  }
                }
                const ev = evalResults[idx] || {}
                const learnedRec = ev.learnedRec || null
                const features = ev.features || null
                const decision = ev.decision || null
                const unified = ev.unified || { agent: null, authority: 'codexbar-fallback', profile: { mode: 'build', effort: 'auto', model: '', context: 'auto' } }
                const teamAssembly = ev.teamAssembly || null
                const autoAgent = unified.agent
                const profile = unified.profile
                const applyLearned = learningMode !== 'shadow' && Boolean(learnedRec)
                const applyDecision =
                  learningMode !== 'shadow' &&
                  learningMode !== 'auto_trusted' &&
                  !learnedRec &&
                  Boolean(decision?.chosen?.agentId)
                const recPayload = learnedRec
                  ? {
                      ruleId: learnedRec.ruleId || null,
                      status: learnedRec.status || 'candidate',
                      scope: learnedRec.scope || 'global',
                      scopeLabel: learnedRec.scopeLabel || '',
                      source: learnedRec.source,
                      verifiedHits: Number(learnedRec.verifiedHits || 0),
                      decayPct: learnedRec.decayPct ?? null,
                      reason: learnedRec.reason,
                      agentId: learnedRec.agentId,
                      model: learnedRec.model || '',
                      effort: learnedRec.effort || 'auto',
                      context: learnedRec.context || 'auto',
                      confidence: decision?.confidence ?? null
                    }
                  : decision?.chosen?.agentId
                    ? {
                        ruleId: null,
                        status: 'candidate',
                        scope: 'global',
                        scopeLabel: decision.engine,
                        source: decision.engine,
                        verifiedHits: Number(decision.chosen.verifiedRuns || 0),
                        decayPct: null,
                        reason: decision.reason || `决策置信度 ${Math.round((decision.confidence || 0) * 100)}%`,
                        agentId: decision.chosen.agentId,
                        model: decision.chosen.model || '',
                        effort: decision.chosen.effort || 'auto',
                        context: decision.chosen.context || 'auto',
                        confidence: decision.confidence ?? null
                      }
                    : null
                return {
                  index: idx,
                  isWorker: true,
                  label: act.label || meta.title,
                  role: spec.role,
                  briefPreview: spec.briefPreview || act.label || meta.title,
                  originalCommand: act.command,
                  agentId: autoAgent?.id || 'auto',
                  orcaAgent: autoAgent?.orcaAgent || autoAgent?.id || '',
                  vendor: autoAgent?.vendor || '',
                  model: profile.model || '',
                  mode: profile.mode,
                  effort: profile.effort,
                  context: profile.context || 'auto',
                  learningMode,
                  routingAuthority: unified.authority,
                  features,
                  decision: decision
                    ? {
                        engine: decision.engine,
                        confidence: decision.confidence,
                        lowConfidence: Boolean(decision.lowConfidence),
                        shouldAskConfirm: Boolean(decision.shouldAskConfirm),
                        probabilities: decision.probabilities || [],
                        latencyMs: decision.latencyMs || 0,
                        fallbackReason: decision.fallbackReason || null,
                        memfwBacked: Boolean(decision.chosen?.memfwBacked)
                      }
                    : null,
                  guardVerdict: guardResults[idx] || null,
                  recommendation: applyLearned || applyDecision ? recPayload : null,
                  shadowPick: learningMode === 'shadow' ? recPayload : null,
                  teamAssembly: teamAssembly?.needed ? teamAssembly : null
                }
              })

              assistantMsg.status = 'awaiting_dispatch'
              if (!String(assistantMsg.content || '').trim()) {
                assistantMsg.content = formatAwaitingDispatchSummary(assistantMsg, approvalItems)
              }
              assistantMsg.dispatchApproval = {
                id: `disp_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`,
                step,
                confirmMode,
                learningMode,
                guardTriggered: guardForcedConfirm,
                createdAt: Date.now(),
                resolvedAt: null,
                decision: null,
                items: approvalItems
              }
              pendingDispatches.set(thread.id, {
                thread,
                userText,
                assistantMsg,
                worktreeInfo,
                brainId,
                targetHost,
                startedAt,
                ws,
                systemPrompt,
                recalledMemoryBlock,
                recalledMemoriesCount,
                loopMessages,
                step,
                maxSteps,
                bashCalls,
                workerCalls,
                fleetCalls,
                formatRetries,
                prefixTurnStats: {
                  turnToolTurns,
                  turnMutatedTurns,
                  turnPreservedTurns,
                  turnCompactedChars
                },
                bashActions,
                approvalItems
              })
              updateMeter(step)
              thread.updatedAt = Date.now()
              persistAndNotify()
              return
            }
          }

          // Direct / Smart Auto-Pass Execution (Single-Authority Enforcement):
          // - shadow mode: keep baseline unrewritten and log `shadowPick`
          // - prefill / auto_trusted: materialize the unified decision directly into `sa-worker`
          //   so `bin/sa-worker` never contradicts what Decision Model / FuguNano selected!
          if (!skipConfirmThisStep) {
            for (let idx = 0; idx < bashActions.length; idx += 1) {
              const act = bashActions[idx]
              const spec = parsedSpecs[idx]
              if (!spec) continue
              const ev = evalResults[idx] || {}
              const unified = ev.unified
              const teamAssembly = ev.teamAssembly

              if (learningMode === 'shadow') {
                const shadowRec = ev.learnedRec || null
                const decTop = ev.decision?.chosen || null
                if (shadowRec?.agentId) {
                  act._shadowPick = {
                    agentId: shadowRec.agentId,
                    model: shadowRec.model || '',
                    source: shadowRec.source,
                    confidence: ev.decision?.confidence ?? null
                  }
                } else if (decTop?.agentId) {
                  act._shadowPick = {
                    agentId: decTop.agentId,
                    model: decTop.model || '',
                    source: ev.decision?.engine || 'local-bandit',
                    confidence: ev.decision?.confidence ?? null
                  }
                }
              } else if (unified?.agent?.id) {
                const canApplyAuthority =
                  learningMode === 'prefill' ||
                  ['user-explicit', 'role-binding', 'paired-reviewer', 'fugu-trusted'].includes(unified.authority)
                if (canApplyAuthority) {
                  const origCmd = act.command
                  act.command = rewriteSaWorkerCommand(act.command, {
                    agentId: unified.agent.id,
                    model: unified.profile?.model || '',
                    mode: spec.mode || '',
                    effort: unified.profile?.effort && unified.profile.effort !== 'auto' ? unified.profile.effort : '',
                    context: unified.profile?.context && unified.profile.context !== 'auto' ? unified.profile.context : '',
                    excludeVendors: act._excludeVendors || []
                  })
                  if (act.command !== origCmd && (!spec.agent || spec.agent === 'auto')) {
                    act._autoRoutedNote = `[auto-routed by local router from --agent auto -> ${unified.agent.id}${unified.profile?.model ? ` / ${unified.profile.model}` : ''}]`
                  }
                }
              }

              // Lock cross-vendor paired Reviewer for subsequent `--role review` in this turn
              if (teamAssembly?.needed) {
                if (unified?.agent?.id) {
                  assistantMsg._lastImplementAgent = unified.agent.id
                  thread._lastImplementAgent = unified.agent.id
                }
                if (unified?.agent?.vendor) {
                  assistantMsg._lastImplementVendor = unified.agent.vendor
                  thread._lastImplementVendor = unified.agent.vendor
                }
                if (unified?.profile?.effort) {
                  thread._lastImplementEffort = unified.profile.effort
                }
                if (teamAssembly.crossVendorSatisfied && teamAssembly.reviewer) {
                  assistantMsg._pairedReviewer = teamAssembly.reviewer
                }
              }
            }
          }

          const isParallelBatch = bashActions.length > 1
          const keyPrefix = assistantMsg.resumeCount ? `fh_r${assistantMsg.resumeCount}_` : 'fh_'
          const batchEntries = bashActions.map((act, idx) => {
            bashCalls += 1
            const meta = classifyBashStep(act.command, act.label)
            if (meta.isWorker) workerCalls += 1
            if (meta.isFleet) fleetCalls += 1

            const timeoutPolicy = resolveAdaptiveTimeoutPolicy(act.command, act.timeoutSec)
            const stepSpec = parsedSpecs[idx] || parseSaWorkerCommandSpec(act.command)
            const initPillId = resolveInitialWorkerPillIdentity({ act, stepSpec, meta, roster, scratchDir: ws.scratchDir })
            const pill = {
              key: isParallelBatch ? `${keyPrefix}${step}_${idx + 1}` : `${keyPrefix}${step}`,
              title: meta.title,
              role: meta.isFleet ? 'fleet' : meta.isWorker ? 'worker' : 'shell',
              agentId: initPillId.agentId,
              agentLabel: initPillId.agentLabel,
              vendor: initPillId.vendor,
              command: act.command,
              timeoutSec: act.timeoutSec,
              maxSec: timeoutPolicy.maxSec,
              idleSec: timeoutPolicy.idleSec,
              timeoutMode: timeoutPolicy.mode,
              extendedSec: 0,
              activityState: 'active',
              idleMs: 0,
              lastAliveAt: Date.now(),
              status: 'working',
              progressTail: meta.isFleet
                ? '正在通过 sa-fleet 跨机执行…'
                : meta.isWorker
                  ? '正在按额度池选派专业 Agent…'
                  : `$ ${act.command.split('\n')[0].slice(0, 80)}`,
              output: '',
              traceEvents: [],
              changedFiles: [],
              logPath: null,
              ...(initPillId.outputFilePath ? { outputFilePath: initPillId.outputFilePath } : {}),
              exitCode: null,
              error: null,
              elapsedMs: 0,
              startedAt: Date.now()
            }
            assistantMsg.delegations.push(pill)
            recordThreadEvent(thread.id, {
              turnId: assistantMsg.id,
              worktreePath: worktreeInfo.path,
              worktreeName: worktreeInfo.displayName,
              type: 'step.dispatched',
              payload: {
                step,
                pillKey: pill.key,
                title: pill.title,
                role: pill.role,
                agentId: pill.agentId,
                agentLabel: pill.agentLabel,
                requestedAgent: act._requestedAgent || null,
                resolvedModel: act._resolvedModel || null,
                routingAuthority: act._routingAuthority || null,
                costTier: act._costTier || null,
                decisionConfidence: act._decisionScore?.confidence ?? null,
                commandPreview: String(act.command || '').slice(0, 220)
              }
            })
            return { act, idx, meta, pill }
          })

          assistantMsg.status = 'delegating'
          persistAndNotify()

          // Strategy B (Strong Isolation + Same-Scratch-File Serialization):
          //   1. Skip cloning temporary git worktrees for scratch-only tasks (explicitly repo read-only).
          //   2. When >=2 parallel repo-modifying `build` workers target a clean git repo, isolate each
          //      writer in a temp git worktree so concurrent edits & unit tests never collide.
          //   3. When >=2 concurrent workers target the exact same `$SA_SCRATCH_DIR/<file>`, serialize
          //      ONLY the colliding writers sequentially while disjoint tasks keep running in parallel.
          const batchPlan = analyzeParallelBatchPlan(batchEntries)
          const parallelBuildEntries = batchPlan.repoBuildEntries
          const shouldIsolateBatch =
            livePolicy.isolateParallelWorktrees !== false &&
            parallelBuildEntries.length >= 2 &&
            Boolean(worktreeInfo.path)
          if (shouldIsolateBatch) {
            const check = await canIsolateParallelWorktree(worktreeInfo.path)
            if (check.ok) {
              for (const entry of parallelBuildEntries) {
                try {
                  const iso = await createIsolatedWorktree({
                    repoPath: check.topLevel,
                    threadId: thread.id,
                    pillKey: entry.pill.key
                  })
                  entry.isolatedWorktree = iso
                  entry.pill.isolatedBranch = iso.branchName
                  entry.pill.isolatedWorktreePath = iso.worktreePath
                  recordThreadEvent(thread.id, {
                    turnId: assistantMsg.id,
                    worktreePath: worktreeInfo.path,
                    worktreeName: worktreeInfo.displayName,
                    type: 'worktree.isolated',
                    payload: {
                      pillKey: entry.pill.key,
                      branchName: iso.branchName,
                      worktreePath: iso.worktreePath
                    }
                  })
                } catch {
                  // fail-open to main worktree if git worktree creation fails
                }
              }
            }
          }

          // Wire lightweight per-file serialization gates when two parallel writers target the same scratch file
          if (batchPlan.conflictingFiles.size > 0) {
            const fileChains = new Map()
            for (const [fname, entries] of batchPlan.conflictingFiles.entries()) {
              recordThreadEvent(thread.id, {
                turnId: assistantMsg.id,
                worktreePath: worktreeInfo.path,
                worktreeName: worktreeInfo.displayName,
                type: 'step.serialized',
                payload: {
                  reason: 'same_scratch_file',
                  file: fname,
                  pillKeys: entries.map((e) => e.pill.key)
                }
              })
              for (const entry of entries) {
                const prev = fileChains.get(fname) || Promise.resolve()
                let releaseFn = null
                const gatePromise = new Promise((resolve) => {
                  releaseFn = resolve
                })
                fileChains.set(fname, prev.then(() => gatePromise))
                if (!Array.isArray(entry.scratchWaitGates)) entry.scratchWaitGates = []
                if (!Array.isArray(entry.scratchReleaseGates)) entry.scratchReleaseGates = []
                entry.scratchWaitGates.push({ file: fname, promise: prev })
                entry.scratchReleaseGates.push(releaseFn)
              }
            }
          }

          const mergeQueue = { chain: Promise.resolve() }
          const runOneEntry = async ({
            act,
            idx,
            meta,
            pill,
            isolatedWorktree = null,
            scratchWaitGates = [],
            scratchReleaseGates = [],
            jobSignal = signal,
            onSpawned = null,
            onExtender = null
          }) => {
            if (Array.isArray(scratchWaitGates) && scratchWaitGates.length > 0) {
              const waitFiles = scratchWaitGates.map((g) => g.file).join(', ')
              pill.waitingLock = true
              pill.activityState = 'queued'
              pill.livenessLabel = '排队等待锁'
              pill.progressTail = `等待同文件写入队列释放（${waitFiles}）…`
              persistAndNotify()
              await Promise.all(scratchWaitGates.map((g) => g.promise.catch(() => {})))
              pill.waitingLock = false
              if (jobSignal?.aborted) {
                for (const rel of scratchReleaseGates || []) {
                  try { rel() } catch {}
                }
                return { act, idx, pill, res: { ok: false, cancelled: true, exitCode: -1, error: '已取消', output: '' } }
              }
              // BUG-01: Reset start timestamp & liveness tracker right as the job exits the lock and spawns
              const spawnNow = Date.now()
              pill.startedAt = spawnNow
              pill.lastAliveAt = spawnNow
              pill.idleMs = 0
              pill.activityState = 'active'
              pill.livenessLabel = '活性保活'
              if (typeof onSpawned === 'function') {
                try { onSpawned() } catch {}
              }
            }
            const releaseAllScratchGates = () => {
              for (const rel of scratchReleaseGates || []) {
                try { rel() } catch {}
              }
            }
            try {
            const effectiveCwd = isolatedWorktree?.worktreePath || worktreeInfo.path
            const applyWorkerMeta = (wm) => applyWorkerMetaToPill(pill, wm, act)

            let extEntry = null
            const beforeChangedFiles =
              meta.isWorker && effectiveCwd ? await readGitChangedFiles(effectiveCwd) : []
            const beforeHead = meta.isWorker && effectiveCwd ? await readGitHead(effectiveCwd) : null
            const stepCmdSpec = meta.isWorker ? parseSaWorkerCommandSpec(act.command) : null
            const stepRole = stepCmdSpec?.role || 'implement'
            const stepExcludeVendors = Array.from(
              new Set([
                ...(Array.isArray(act._excludeVendors) ? act._excludeVendors : []),
                ...(Array.isArray(stepCmdSpec?.excludeVendors) ? stepCmdSpec.excludeVendors : []),
                ...(Array.isArray(livePolicy?.disabledVendors) ? livePolicy.disabledVendors : [])
              ])
            )

            const { blackboardBriefFile, claimedPaths } =
              meta.isWorker && isThreadAlive(thread.id)
                ? prepareWorkerBlackboardContext({
                    threadId: thread.id,
                    threadsBaseDir,
                    scratchDir: ws.scratchDir,
                    effectiveCwd,
                    pill,
                    stepRole,
                    stepCmdSpec,
                    command: act.command,
                    beforeHead
                  })
                : { blackboardBriefFile: '', claimedPaths: [] }

            const cooledInThisStep = new Set()
            let lastTraceMetaSize = 0
            let res
            try {
              res = await bashRunner({
                command: act.command,
                cwd: effectiveCwd,
                timeoutSec: act.timeoutSec,
                stepIndex: isParallelBatch ? `${step}_${idx + 1}` : step,
                turnTag: assistantMsg.id,
                memoryFile: ws.memoryFile,
                scratchDir: ws.scratchDir,
                rosterFile: ws.rosterFile,
                recalledMemoriesFile: recalledMemoryBlock ? recalledMemFile : '',
                blackboardBriefFile,
                memfwVaultRoot,
                excludeVendors: stepExcludeVendors,
                disabledVendors: Array.isArray(livePolicy?.disabledVendors) ? livePolicy.disabledVendors : [],
                targetHost,
                signal: jobSignal,
                onMetaFile: (mf) => {
                  if (mf) {
                    pill.metaLogPath = mf
                    schedulePersist(400)
                  }
                },
                registerExtender: (ext) => {
                  if (ext && typeof ext.extend === 'function') {
                    extEntry = { extend: ext.extend, pill }
                    addActiveExtender(thread.id, extEntry)
                    if (typeof onExtender === 'function') onExtender(ext)
                  }
                },
                onProgress: ({ tail, elapsedMs, idleMs, activityState, maxSec, idleSec, procCount, cpuSec, workerMeta, metaLogPath }) => {
                  if (metaLogPath && pill.metaLogPath !== metaLogPath) {
                    pill.metaLogPath = metaLogPath
                  }
                  // Only stamp worker identity onto actual `sa-worker` pills — never let `shell cat step.log` hijack pill metadata
                  const prevFailoverNote = pill.failoverNote || ''
                  const prevAgentId = pill.agentId || ''
                  const prevVendor = pill.vendor || ''
                  const parsedWorkerMeta = meta.isWorker ? workerMeta || parseSaWorkerMetadata(tail) : null
                  const metaChanged = meta.isWorker ? applyWorkerMeta(parsedWorkerMeta) : false
                  emitWorkerProgressEvents({
                    threadId: thread.id,
                    turnId: assistantMsg.id,
                    worktreeInfo,
                    pill,
                    prevFailoverNote,
                    prevAgentId,
                    prevVendor,
                    excludeVendors: stepExcludeVendors,
                    parsedWorkerMeta,
                    metaChanged,
                    recordThreadEvent
                  })
                  if (meta.isWorker && pill.failoverNote && pill.failoverNote !== prevFailoverNote) {
                    handleWorkerStickyAndCooldown({
                      thread,
                      role: stepRole,
                      pill,
                      act,
                      workerMeta: parsedWorkerMeta,
                      prevAgentId,
                      cooledSet: cooledInThisStep,
                      roster,
                      recordInfraCooldown,
                      isFailover: true
                    })
                    publishWorkerBlackboardFailover({ threadId: thread.id, threadsBaseDir, pill, beforeHead, claimedPaths })
                  }
                  if (metaChanged && pill.jobId) getEventScheduler().refreshCursor?.(thread.id)
                  if (tail) {
                    pill.progressTail = tail
                    mergeLivePillTraces(pill, tail, 16)
                  }
                  lastTraceMetaSize = scanLiveMetaLogTraces(pill, lastTraceMetaSize)
                  pill.elapsedMs = elapsedMs
                  if (typeof idleMs === 'number') {
                    pill.idleMs = idleMs
                    pill.lastAliveAt = Date.now() - Math.max(0, idleMs)
                  }
                  if (activityState) pill.activityState = activityState
                  if (typeof maxSec === 'number' && maxSec > 0) pill.maxSec = maxSec
                  if (typeof idleSec === 'number' && idleSec > 0) pill.idleSec = idleSec
                  if (typeof procCount === 'number' && procCount > 0) pill.procCount = procCount
                  if (typeof cpuSec === 'number' && cpuSec >= 0) pill.cpuSec = cpuSec
                  emitDelta(
                    {
                      type: 'pill',
                      threadId: thread.id,
                      msgId: assistantMsg.id,
                      pillKey: pill.key,
                      status: pill.status,
                      agentId: pill.agentId,
                      agentLabel: pill.agentLabel,
                      vendor: pill.vendor,
                      execMode: pill.execMode || null,
                      effort: pill.effort || null,
                      modelUsed: pill.modelUsed || null,
                      modelProvider: pill.modelProvider || null,
                      modelSource: pill.modelSource || null,
                      failoverNote: pill.failoverNote || null,
                      metaLogPath: pill.metaLogPath || null,
                      progressTail: pill.progressTail,
                      traceEvents: (pill.traceEvents || []).slice(-20),
                      elapsedMs: pill.elapsedMs,
                      idleMs: pill.idleMs,
                      activityState: pill.activityState,
                      maxSec: pill.maxSec,
                      idleSec: pill.idleSec,
                      procCount: pill.procCount || 1
                    },
                    { force: metaChanged }
                  )
                  if (metaChanged) persistAndNotify()
                  else schedulePersist(1200)
                }
              })
            } finally {
              if (extEntry) removeActiveExtender(thread.id, extEntry)
            }

            const prevFinalFailover = pill.failoverNote || ''
            const prevFinalAgentId = pill.agentId || ''
            const prevFinalVendor = pill.vendor || ''
            const finalWorkerMeta = meta.isWorker ? res.workerMeta || parseSaWorkerMetadata(res.output) : null
            const finalMetaChanged = meta.isWorker ? applyWorkerMeta(finalWorkerMeta) : false
            emitWorkerProgressEvents({
              threadId: thread.id,
              turnId: assistantMsg.id,
              worktreeInfo,
              pill,
              prevFailoverNote: prevFinalFailover,
              prevAgentId: prevFinalAgentId,
              prevVendor: prevFinalVendor,
              excludeVendors: stepExcludeVendors,
              parsedWorkerMeta: finalWorkerMeta,
              metaChanged: finalMetaChanged,
              recordThreadEvent
            })
            if (meta.isWorker && (finalWorkerMeta?.failoverFromAgentId || pill.failoverNote)) {
              handleWorkerStickyAndCooldown({
                thread,
                role: stepRole,
                pill,
                act,
                workerMeta: finalWorkerMeta,
                prevAgentId: prevFinalAgentId,
                cooledSet: cooledInThisStep,
                roster,
                recordInfraCooldown,
                isFailover: true
              })
            }
            pill.elapsedMs = res.elapsedMs || Date.now() - pill.startedAt
            pill.finishedAt = Date.now()
            pill.exitCode = res.exitCode
            pill.logPath = res.logPath || null
            persistFailedStepLogFallback({
              scratchDir: ws?.scratchDir,
              turnId: assistantMsg.id,
              stepSuffix: isParallelBatch ? `${step}_${idx + 1}` : `${step}`,
              pill,
              res
            })
            const cleanStepOut = meta.isWorker ? extractReadableOutput(String(res.output || '')) : String(res.output || '')
            pill.output = cleanStepOut.slice(0, 8000)
            pill.progressTail = cleanStepOut.trim().slice(-260)
            const finalTraces = extractStructuredTraceEvents(pill.output, { maxEvents: 50 })
            if (finalTraces.length > 0) {
              const existingKeys = new Set((pill.traceEvents || []).map((e) => `${e.kind}|${e.detail}`))
              for (const fe of finalTraces) {
                const k = `${fe.kind}|${fe.detail}`
                if (!existingKeys.has(k)) {
                  existingKeys.add(k)
                  pill.traceEvents.push(fe)
                }
              }
              if (pill.traceEvents.length > 50) pill.traceEvents = pill.traceEvents.slice(-50)
            }
            if (meta.isWorker && effectiveCwd) {
              const [afterChangedFiles, committedFiles] = await Promise.all([
                readGitChangedFiles(effectiveCwd),
                readGitCommittedChangedFiles(effectiveCwd, beforeHead)
              ])
              pill.changedFiles = mergeChangedFileLists(diffChangedFiles(beforeChangedFiles, afterChangedFiles), committedFiles)
            }
            if (isolatedWorktree) {
              if (res.ok) {
                const mergeRes = await new Promise((resolve) => {
                  mergeQueue.chain = mergeQueue.chain
                    .catch(() => {})
                    .then(() =>
                      mergeAndCleanupIsolatedWorktree({
                        repoPath: isolatedWorktree.repoPath,
                        worktreePath: isolatedWorktree.worktreePath,
                        branchName: isolatedWorktree.branchName,
                        baseSha: isolatedWorktree.baseSha,
                        commitMessage: `chore(super-agent): ${pill.title || pill.key}`
                      })
                    )
                    .then(resolve)
                })
                if (mergeRes?.changedFiles?.length > 0) {
                  pill.changedFiles = mergeChangedFileLists(pill.changedFiles, mergeRes.changedFiles)
                }
                if (mergeRes?.conflict) {
                  pill.mergeConflictBranch = mergeRes.branchName
                  pill.output = `${pill.output}\n\n[WORKTREE MERGE CONFLICT] ${mergeRes.error}`.trim()
                  recordThreadEvent(thread.id, {
                    turnId: assistantMsg.id,
                    worktreePath: worktreeInfo.path,
                    worktreeName: worktreeInfo.displayName,
                    type: 'worktree.conflict',
                    payload: { pillKey: pill.key, branchName: mergeRes.branchName, error: mergeRes.error }
                  })
                } else if (mergeRes?.merged) {
                  recordThreadEvent(thread.id, {
                    turnId: assistantMsg.id,
                    worktreePath: worktreeInfo.path,
                    worktreeName: worktreeInfo.displayName,
                    type: 'worktree.merged',
                    payload: { pillKey: pill.key, branchName: isolatedWorktree.branchName, changedFiles: pill.changedFiles }
                  })
                }
              } else {
                await cleanupIsolatedWorktree({
                  repoPath: isolatedWorktree.repoPath,
                  worktreePath: isolatedWorktree.worktreePath,
                  branchName: isolatedWorktree.branchName,
                  keepBranch: false
                })
              }
            }
            pill.status = res.ok ? 'done' : res.cancelled ? 'cancelled' : 'failed'
            pill.error = res.ok ? null : String(res.error || `exit ${res.exitCode}`)
            const isReviewWorker = meta.isWorker && /(?:^|\s)--role\s+review(?:\s|$)/i.test(act.command)
            if (isReviewWorker) {
              const verdict = resolveReviewWorkerVerdict(pill)
              if (verdict) pill.reviewVerdict = verdict
              // v11.1 Pair-Level Experience Flywheel: record (implementArm x reviewArm) outcome automatically
              const pairImplAgent = assistantMsg._lastImplementAgent || thread._lastImplementAgent || ''
              const pairImplVendor = assistantMsg._lastImplementVendor || thread._lastImplementVendor || ''
              if (pairImplAgent && pill.agentId && pill.agentId !== 'sa-worker') {
                try {
                  recordPairExperience({
                    implementAgent: pairImplAgent,
                    implementVendor: pairImplVendor,
                    implementEffort: thread._lastImplementEffort || 'auto',
                    reviewAgent: pill.agentId,
                    reviewVendor: pill.vendor || '',
                    reviewEffort: pill.effort || 'auto',
                    repo: worktreeInfo?.remoteRepoName || worktreeInfo?.folderName || '',
                    role: 'implement',
                    reviewVerdict: pill.reviewVerdict || 'unknown',
                    elapsedMs: pill.elapsedMs || 0,
                    failoverCount: pill.failoverNote ? 1 : 0,
                    costTier: pill.costTier || 'standard'
                  })
                } catch {
                  // fail-open
                }
              }
            }
            if (meta.isWorker && pill.vendor) {
              if (!Array.isArray(assistantMsg._recentVendors)) assistantMsg._recentVendors = []
              assistantMsg._recentVendors.push(pill.vendor)
              if (assistantMsg._recentVendors.length > 10) assistantMsg._recentVendors = assistantMsg._recentVendors.slice(-10)
            }
            const digestPath =
              isThreadAlive(thread.id) && res.ok && (meta.isWorker || meta.isFleet)
                ? writeStepDigest({
                    scratchDir: ws.scratchDir,
                    turnId: assistantMsg.id,
                    pillKey: pill.key,
                    title: pill.title,
                    agentLabel: pill.agentLabel,
                    modelUsed: pill.modelUsed || act._resolvedModel || '',
                    modelProvider: pill.modelProvider || null,
                    modelSource: pill.modelSource || null,
                    output: pill.output,
                    changedFiles: pill.changedFiles || []
                  })
                : null
            if (digestPath) pill.digestPath = digestPath
            recordThreadEvent(thread.id, {
              turnId: assistantMsg.id,
              worktreePath: worktreeInfo.path,
              worktreeName: worktreeInfo.displayName,
              type: res.ok ? 'step.completed' : res.cancelled ? 'step.cancelled' : 'step.failed',
              payload: {
                step,
                pillKey: pill.key,
                title: pill.title,
                role: pill.role,
                agentId: pill.agentId,
                agentLabel: pill.agentLabel,
                vendor: pill.vendor,
                modelUsed: pill.modelUsed || act._resolvedModel || null,
                modelProvider: pill.modelProvider || null,
                modelSource: pill.modelSource || null,
                routingAuthority: act._routingAuthority || null,
                costTier: act._costTier || null,
                execMode: pill.execMode || null,
                effort: pill.effort || null,
                elapsedMs: pill.elapsedMs,
                exitCode: pill.exitCode,
                error: pill.error,
                logPath: pill.logPath || null,
                digestPath: digestPath || null,
                changedFiles: pill.changedFiles || [],
                reviewVerdict: pill.reviewVerdict || null,
                summary: String(pill.output || pill.progressTail || '').slice(0, 280)
              }
            })
            if (isThreadAlive(thread.id) && (meta.isWorker || meta.isFleet)) {
              await publishWorkerBlackboardCompletion({
                threadId: thread.id,
                threadsBaseDir,
                effectiveCwd,
                pill,
                beforeHead,
                claimedPaths
              })
            }
            if (isThreadAlive(thread.id) && res.ok && (meta.isWorker || meta.isFleet)) {
              upsertMemoryLedgerEntry({
                memoryFile: ws.memoryFile,
                entry: {
                  title: pill.title,
                  agentId: pill.agentId,
                  agentLabel: pill.agentLabel,
                  modelUsed: pill.modelUsed || act._resolvedModel || null,
                  modelProvider: pill.modelProvider || null,
                  modelSource: pill.modelSource || null,
                  elapsedMs: pill.elapsedMs,
                  worktreeName: worktreeInfo.displayName,
                  changedFiles: pill.changedFiles || [],
                  output: digestPath ? `摘要: ${path.basename(digestPath)} — ${pill.output || pill.progressTail || ''}` : pill.output || pill.progressTail || ''
                }
              })
            }
            if (meta.isWorker && !res.cancelled) {
              handleWorkerStickyAndCooldown({
                thread,
                role: stepRole,
                pill,
                act,
                res,
                cooledSet: cooledInThisStep,
                roster,
                recordInfraCooldown,
                classifyFailureKindFn: classifyFailureKind
              })
              const cmdSpec = parseSaWorkerCommandSpec(act.command)
              const expRepo = worktreeInfo.remoteRepoName || worktreeInfo.folderName || ''
              const testsPassed = Boolean(res.ok && detectVerifiedTestPass(pill.output))
              // Do NOT penalize the backup rescue agent with `failover: true` when it cleanly rescued a broken primary vendor!
              const rescuedPrimary = Boolean(res.ok && finalWorkerMeta?.failoverFromAgentId && finalWorkerMeta.failoverFromAgentId !== pill.agentId)
              recordRoutingExperience(
                {
                  repo: expRepo,
                  role: cmdSpec?.role || 'implement',
                  agentId: pill.agentId,
                  vendor: pill.vendor,
                  model: parseModelIdentity(pill.modelUsed)?.model || pill.modelUsed || cmdSpec?.model || '',
                  mode: pill.execMode || cmdSpec?.mode || '',
                  effort: pill.effort || cmdSpec?.effort || '',
                  context: pill.contextPreset || cmdSpec?.context || 'auto',
                  ok: Boolean(res.ok),
                  errorText: pill.error || (!res.ok ? pill.output : ''),
                  failover: Boolean(pill.failoverNote) && !rescuedPrimary,
                  rescuedFailover: rescuedPrimary,
                  reviewVerdict: pill.reviewVerdict || null,
                  testsPassed,
                  hasDiff: Boolean(assistantMsg.diffStat),
                  elapsedMs: pill.elapsedMs,
                  userOverrode: Boolean(act._userOverrode),
                  features: act._features || null,
                  decisionScore: act._decisionScore || null,
                  shadowPick: act._shadowPick || null
                },
                { ledgerPath: experiencePath }
              )
              // FuguNano cross-vendor verifier back-propagation:
              // upgrade/downgrade the implementer's Evidence Packet when a reviewer renders a verdict
              if (isReviewWorker && pill.reviewVerdict) {
                attachReviewOutcomeToLastImplement({
                  repo: expRepo,
                  reviewVerdict: pill.reviewVerdict,
                  ledgerPath: experiencePath
                })
              }
            }
            persistAndNotify()
            return { act, idx, pill, res }
            } finally {
              releaseAllScratchGates()
            }
          }

          // Async Background Job Plane (Plan A): detach heavy sa-worker / sa-fleet steps
          // so Super-Agent returns immediately and keeps chat permanently unlocked while workers run.
          if (isThreadAsyncEnabled(thread)) {
            const syncEntries = batchEntries.filter((e) => !e.meta.isWorker && !e.meta.isFleet)
            const asyncEntries = batchEntries.filter((e) => e.meta.isWorker || e.meta.isFleet)
            if (asyncEntries.length > 0) {
              const syncSettled = syncEntries.length > 0 ? await Promise.all(syncEntries.map(runOneEntry)) : []
              const spawnedJobs = asyncEntries.map((entry) =>
                spawnAsyncBackgroundJob(entry, runOneEntry, {
                  thread,
                  assistantMsg,
                  worktreeInfo,
                  brainId,
                  targetHost,
                  ws
                })
              )
              const nextMeter = updateMeter(Math.min(step + 1, maxSteps))
              const dispatchLines = spawnedJobs.map(
                (j) =>
                  `- [ASYNC_JOB_DISPATCHED jobId=${j.id} title="${j.pill.title}" agent=${j.act?._resolvedAgent || j.pill.agentLabel} status=running${j.act?._autoRoutedNote ? ` ${j.act._autoRoutedNote}` : ''}]`
              )
              const syncLines = syncSettled.map(
                ({ act, pill, res }) =>
                  `[BASH (${act.label || pill.title}) exit=${res.exitCode}]\n${res.output || '(no output)'}`
              )
              loopMessages.push({
                role: 'assistant',
                content: batchEntries
                  .map(({ act }) =>
                    JSON.stringify({
                      action: 'bash',
                      command: act.command,
                      timeout_s: act.timeoutSec,
                      ...(act.label ? { label: act.label } : {})
                    })
                  )
                  .join('\n')
              })
              loopMessages.push({
                role: 'user',
                content: [
                  ...syncLines,
                  ...dispatchLines,
                  'Background worker job(s) are now running asynchronously in the background. Reply concisely right now via {"action":"reply","content":"..."} confirming what was dispatched and reminding the user they can keep chatting or dispatch additional tasks anytime; you will be automatically woken up when each job completes.',
                  nextMeter
                ].join('\n\n')
              })
              compactLoopAndTrackPrefix()
              persistAndNotify()
              continue
            }
          }

          const settled = await Promise.all(batchEntries.map(runOneEntry))
          const nextMeter = updateMeter(Math.min(step + 1, maxSteps))
          persistAndNotify()

          if (settled.some((s) => s.res.cancelled) || signal?.aborted) {
            throw new Error('已取消')
          }

          const allFailed = settled.length > 0 && settled.every((s) => !s.res.ok)
          let loopGuardNote = ''
          let stopRepeatedLoop = false
          if (allFailed) {
            const sig = settled
              .map(({ act, res }) => {
                const sp = parseSaWorkerCommandSpec(act.command)
                const roleTag = sp?.role || 'shell'
                const errNorm = String(res.error || `exit_${res.exitCode}`)
                  .replace(/\d+/g, '#')
                  .trim()
                  .slice(0, 90)
                return `${roleTag}|${errNorm}`
              })
              .join(';')
            if (sig && sig === lastRepeatFailSig) {
              repeatFailCount += 1
            } else {
              lastRepeatFailSig = sig
              repeatFailCount = 1
            }
            if (repeatFailCount === 2) {
              loopGuardNote =
                '\n\n[SYSTEM LOOP GUARD] 同一错误已连续失败 2 次，禁止原样重试！请立刻显式切换其他可用 `--agent`（如 `--agent codex` / `--agent grok` / `--agent step-5`）并去掉可疑 `--model`，或直接用 `{"action":"reply",...}` 向用户汇报已完成部分与阻塞原因。'
            } else if (repeatFailCount >= 3) {
              loopGuardNote =
                '\n\n[SYSTEM LOOP GUARD] 同一错误已连续失败 3 次，已触发防空转熔断，立即进入结果汇总。'
              stopRepeatedLoop = true
            }
          } else {
            lastRepeatFailSig = ''
            repeatFailCount = 0
          }

          if (!isParallelBatch) {
            const { act, pill, res } = settled[0]
            loopMessages.push({
              role: 'assistant',
              content: JSON.stringify({
                action: 'bash',
                command: act.command,
                timeout_s: act.timeoutSec,
                ...(act.label ? { label: act.label } : {})
              })
            })
            loopMessages.push({
              role: 'user',
              content: `[BASH exit=${res.exitCode} elapsed=${Math.round(pill.elapsedMs / 1000)}s${res.error ? ` err=${res.error}` : ''}]\n${res.output || '(no output)'}${loopGuardNote}\n\n${nextMeter}`,
              _logPath: res.logPath || null,
              _exitCode: res.exitCode,
              ...(Array.isArray(pill.changedFiles) && pill.changedFiles.length > 0
                ? { _changedFilesCount: pill.changedFiles.length }
                : {}),
              ...(pill.reviewVerdict ? { _verdict: pill.reviewVerdict } : {})
            })
          } else {
            loopMessages.push({
              role: 'assistant',
              content: settled
                .map(({ act }) =>
                  JSON.stringify({
                    action: 'bash',
                    command: act.command,
                    timeout_s: act.timeoutSec,
                    ...(act.label ? { label: act.label } : {})
                  })
                )
                .join('\n')
            })
            const combinedBlocks = settled.map(({ act, idx, pill, res }) => {
              const tag = act.label ? ` (${act.label})` : ''
              return `[BASH #${idx + 1}${tag} exit=${res.exitCode} elapsed=${Math.round(pill.elapsedMs / 1000)}s${res.error ? ` err=${res.error}` : ''}]\n${res.output || '(no output)'}`
            })
            const totalBatchChanged = settled.reduce(
              (sum, s) => sum + (Array.isArray(s.pill?.changedFiles) ? s.pill.changedFiles.length : 0),
              0
            )
            const batchVerdict = settled.map((s) => s.pill?.reviewVerdict).filter(Boolean).join(',')
            loopMessages.push({
              role: 'user',
              content: `${combinedBlocks.join('\n\n')}${loopGuardNote}\n\n${nextMeter}`,
              _logPath: settled.map((s) => s.res.logPath).filter(Boolean).join(', ') || null,
              ...(totalBatchChanged > 0 ? { _changedFilesCount: totalBatchChanged } : {}),
              ...(batchVerdict ? { _verdict: batchVerdict } : {})
            })
          }
          compactLoopAndTrackPrefix()
          if (stopRepeatedLoop) {
            trippedLoopGuard = true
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
          content: trippedLoopGuard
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
        finalReply = trippedLoopGuard
          ? `检测到同一错误连续失败 3 次，已自动熔断停止空转（本轮共执行 ${bashCalls} 次后台步骤）。请展开上方卡片查看报错细节。`
          : `已达到单轮最大步数上限（${maxSteps} 步），已完成 ${bashCalls} 次后台执行。请展开上方步骤胶囊查看细节，或直接回复「继续」接着推进。`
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
          workerCalls,
          contentPreview: String(assistantMsg.content || '').slice(0, 300),
          diffStat: String(assistantMsg.diffStat || '').slice(0, 300),
          budgetReached: true,
          trippedLoopGuard,
          ...buildTurnPrefixTelemetry()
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

  return {
    runOfflineSaWorkerFallback,
    runTurnInBackground
  }
}
