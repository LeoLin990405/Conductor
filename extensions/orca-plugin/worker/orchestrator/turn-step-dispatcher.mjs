/**
 * orchestrator/turn-step-dispatcher.mjs — Step & Batch Dispatch Pipeline (v12.2 / v14.3)
 * Handles batch routing, OKF/SystemOne gates, Strategy B worktree isolation, dedup guard, and async job handoff.
 */

import crypto from 'node:crypto'
import path from 'node:path'

import {
  attachReviewOutcomeToLastImplement,
  classifyFailureKind,
  evaluateContextReadiness,
  evaluateDispatchGuard,
  evaluateReadOnlyConstraint,
  extractTaskFeatures,
  loadRoutingExperience,
  recommendForRole,
  recordPairExperience,
  recordRoutingExperience,
  resolveActiveSystemOneConfig,
  sanitizeDecisionHarnessConfig
} from '../decision/index.mjs'
import { resolveWriteIntentSemantic } from './shell-command-guard.mjs'
import { queryThreeLayerKnowledge } from '../knowledge/index.mjs'
import {
  canIsolateParallelWorktree,
  cleanupIsolatedWorktree,
  createIsolatedWorktree,
  extractReadableOutput,
  mergeAndCleanupIsolatedWorktree,
  parseModelIdentity,
  resolveEffectiveModelLabel
} from '../runtime/index.mjs'
import { buildAsyncDispatchFeedback, spawnAsyncBatchWithOptionalBarrier } from './batch-wakeup-barrier.mjs'
import { evaluateChunkBudget, formatChunkBudgetRejectionMessage } from './chunk-budget-gate.mjs'
import { buildRolePlaybookBlock } from './engineering-playbooks.mjs'
import {
  acquireFileLeases,
  loadCraqContextStore,
  proposeDirtyFact,
  releaseFileLeases,
  saveCraqContextStore,
  writeCraqManifestFile
} from './craq-context-store.mjs'
import { resolveDuplicateDispatchShortCircuit, resolveNonCollidingOutputFile } from './orca-session-reconciler.mjs'
import { recordWaveDispatchResult } from './wave-pipeline.mjs'
import {
  diffChangedFiles,
  mergeChangedFileLists,
  upsertMemoryLedgerEntry,
  writeStepDigest
} from './chat-store.mjs'
import {
  analyzeParallelBatchPlan,
  applyWorkerMetaToPill,
  detectDestructiveCommandMatch,
  evaluateBatchDispatchActions,
  handleWorkerStickyAndCooldown,
  resolveGuardUserConstraint,
  resolveInitialWorkerPillIdentity,
  resolveReviewWorkerVerdict
} from './dispatch-planner.mjs'
import {
  classifyBashStep,
  extractStructuredTraceEvents,
  parseSaWorkerCommandSpec,
  parseSaWorkerMetadata,
  resolveAdaptiveTimeoutPolicy,
  rewriteSaWorkerCommand
} from './freehand-runtime.mjs'
import {
  readGitChangedFiles,
  readGitCommittedChangedFiles,
  readGitHead
} from './git-evidence.mjs'
import {
  detectVerifiedTestPass,
  emitWorkerProgressEvents,
  formatAwaitingDispatchSummary,
  hasActiveReadOnlyUserConstraint,
  hasMutatingWorkerSpec,
  mergeLivePillTraces,
  persistFailedStepLogFallback,
  prepareWorkerBlackboardContext,
  publishWorkerBlackboardCompletion,
  publishWorkerBlackboardFailover,
  scanLiveMetaLogTraces
} from './wakeup-supervision.mjs'

function rewriteOutputFileArg(command, oldOut, newOut) {
  if (!command || !oldOut || !newOut || oldOut === newOut) return command
  const esc = oldOut.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re = new RegExp(`(--output-file(?:=|\\s+))(['"]?)${esc}\\2(?=\\s|$)`)
  if (re.test(command)) return command.replace(re, `$1$2${newOut}$2`)
  const baseEsc = path.basename(oldOut).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const reBase = new RegExp(`(--output-file(?:=|\\s+))(['"]?)([^\\s'"]*${baseEsc})\\2(?=\\s|$)`)
  return reBase.test(command) ? command.replace(reBase, `$1$2${newOut}$2`) : command
}

export function collectRecentThreadVendors(thread) {
  const out = []
  for (const m of (thread?.messages || []).slice(-6)) {
    if (m?.role !== 'assistant') continue
    for (const d of m.delegations || []) {
      if (d?.role === 'worker' && d?.vendor && d.vendor !== 'multi') {
        out.push(d.vendor)
      }
    }
  }
  return out.slice(-6)
}

export function buildDispatchApprovalItems({
  bashActions,
  parsedSpecs,
  evalResults,
  guardResults,
  learningMode
}) {
  return bashActions.map((act, idx) => {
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
    const unified = ev.unified || {
      agent: null,
      authority: 'codexbar-fallback',
      profile: { mode: 'build', effort: 'auto', model: '', context: 'auto' }
    }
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
          ruleId: learnedRec.ruleId || null, status: learnedRec.status || 'candidate',
          scope: learnedRec.scope || 'global', scopeLabel: learnedRec.scopeLabel || '',
          source: learnedRec.source, verifiedHits: Number(learnedRec.verifiedHits || 0),
          decayPct: learnedRec.decayPct ?? null, reason: learnedRec.reason,
          agentId: learnedRec.agentId, model: learnedRec.model || '',
          effort: learnedRec.effort || 'auto', context: learnedRec.context || 'auto',
          confidence: decision?.confidence ?? null
        }
      : decision?.chosen?.agentId
        ? {
            ruleId: null, status: 'candidate', scope: 'global', scopeLabel: decision.engine,
            source: decision.engine, verifiedHits: Number(decision.chosen.verifiedRuns || 0),
            decayPct: null, reason: decision.reason || `决策置信度 ${Math.round((decision.confidence || 0) * 100)}%`,
            agentId: decision.chosen.agentId, model: decision.chosen.model || '',
            effort: decision.chosen.effort || 'auto', context: decision.chosen.context || 'auto',
            confidence: decision.confidence ?? null
          }
        : null
    return {
      index: idx, isWorker: true, label: act.label || meta.title, role: spec.role,
      briefPreview: spec.briefPreview || act.label || meta.title, originalCommand: act.command,
      agentId: autoAgent?.id || 'auto', orcaAgent: autoAgent?.orcaAgent || autoAgent?.id || '',
      vendor: autoAgent?.vendor || '', model: profile.model || '',
      mode: profile.mode, effort: profile.effort, context: profile.context || 'auto',
      learningMode, routingAuthority: unified.authority,
      ...(unified.blockedReason ? { blockedReason: unified.blockedReason } : {}),
      features,
      decision: decision
        ? {
            engine: decision.engine, confidence: decision.confidence,
            rawConfidence: decision.rawConfidence ?? decision.confidence,
            chosenAgentId: decision.chosen?.agentId || decision.probabilities?.[0]?.agentId || '',
            lowConfidence: Boolean(decision.lowConfidence), shouldAskConfirm: Boolean(decision.shouldAskConfirm),
            probabilities: decision.probabilities || [], latencyMs: decision.latencyMs || 0,
            fallbackReason: decision.fallbackReason || null, memfwBacked: Boolean(decision.chosen?.memfwBacked)
          }
        : null,
      guardVerdict: guardResults[idx] || null,
      recommendation: applyLearned || applyDecision ? recPayload : null,
      shadowPick: learningMode === 'shadow' ? recPayload : null,
      teamAssembly: teamAssembly?.needed ? teamAssembly : null
    }
  })
}

export function applySingleAuthorityBatchRewrites({
  bashActions,
  parsedSpecs,
  evalResults,
  learningMode,
  thread,
  assistantMsg
}) {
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
    } else if (unified?.blockedReason === 'catalog_model_ineligible' && !unified?.agent?.id) {
      act._blockedReason = 'catalog_model_ineligible'
      act.command = `printf '%s\\n' '[sa-worker] error: all candidate models are deprecated or dismissed in model-catalog.json (catalog_model_ineligible)' >&2; exit 1`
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

export function createTurnStepDispatcher({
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
  registerBatchBarrier = null,
  failPreSpawnJobInBarrier = null,
  dropJobFromBarrier = null
}) {
  async function dispatchBashBatch({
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
    pipelineOwnership = null,
    isAutoWave = false,
    turnState,
    prefixTracker,
    updateMeter
  }) {
    // Unified Single-Authority Routing & Confidence-Gated Dispatch (v5.6.0 + v9.9 Domain Harness).
    const livePolicy = resolvePolicyForWorktree((superAgent?.getSnapshot?.() || saSnap).policy || {}, worktreeInfo)
    const confirmMode = livePolicy.confirmBeforeDispatch || 'off'
    const learningMode = livePolicy.learningMode || 'prefill'
    const repoKey = worktreeInfo.remoteRepoName || worktreeInfo.folderName || ''
    const parsedSpecs = bashActions.map((act) => parseSaWorkerCommandSpec(act.command))
    const memfwHints = Array.isArray(assistantMsg.recalledMemories) ? assistantMsg.recalledMemories : []
    const expEntries = loadRoutingExperience({ ledgerPath: experiencePath })
    const threadRecentVendors = collectRecentThreadVendors(thread)

    // Pre-compute features + Decision Model + Single-Authority resolution (skip on post-confirm resume).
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

    // Gate 0: Context & 3-Layer OKF Knowledge Readiness (v8.7)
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

    // Gate 1: SystemOne Pre-Dispatch AutoMode Guard (ENFORCE fail-closed; SHADOW telemetry-only).
    const effectiveUserConstraint = !skipConfirmThisStep
      ? resolveGuardUserConstraint(thread, userText)
      : String(userText || '').trim()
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
              ? `${effectiveUserConstraint}\n[Domain Harness Rules]\n${livePolicy.domainAddendum}`
              : effectiveUserConstraint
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
    const readOnlyEval =
      !skipConfirmThisStep && hasMutatingWorkerSpec(parsedSpecs)
        ? await evaluateReadOnlyConstraint({ policy: livePolicy, userMessage: String(userText || '').trim(), priorConstraint: effectiveUserConstraint, fallbackActive: hasActiveReadOnlyUserConstraint(thread), fetchImpl })
        : { active: false, source: 'skipped', forbidProb: null, latencyMs: 0 }
    if (readOnlyEval.source === 'systemone') {
      recordThreadEvent(thread.id, { turnId: assistantMsg.id, worktreePath: worktreeInfo.path, worktreeName: worktreeInfo.displayName, type: 'judge.readonly_constraint', payload: { step, active: readOnlyEval.active, choice: readOnlyEval.choice, forbidProb: readOnlyEval.forbidProb, confidence: readOnlyEval.confidence, latencyMs: readOnlyEval.latencyMs } })
    }
    const writeIntentSpec = !skipConfirmThisStep && resolveActiveSystemOneConfig(livePolicy).active ? parsedSpecs.find((sp) => hasMutatingWorkerSpec([sp])) : null
    const writeIntentEval = writeIntentSpec
      ? await resolveWriteIntentSemantic({ policy: livePolicy, text: writeIntentSpec.prompt || writeIntentSpec.briefPreview || userText, fallbackIntent: 'repo_write', fetchImpl })
      : null
    if (writeIntentEval?.source === 'systemone') {
      recordThreadEvent(thread.id, { turnId: assistantMsg.id, worktreePath: worktreeInfo.path, worktreeName: worktreeInfo.displayName, type: 'judge.write_intent', payload: { step, intent: writeIntentEval.intent, probs: writeIntentEval.probs, confidence: writeIntentEval.confidence, latencyMs: writeIntentEval.latencyMs } })
    }
    const readOnlyForcedConfirm = Boolean(readOnlyEval.active)
    const guardForcedConfirm = !skipConfirmThisStep && (guardResults.some((g) => Boolean(g?.shouldBlock)) || readOnlyForcedConfirm)
    const destructiveSnippets = bashActions
      .map((act) => detectDestructiveCommandMatch(act?.command || ''))
      .filter(Boolean)
    const hasDestructiveAction = destructiveSnippets.length > 0
    const destructiveReason = hasDestructiveAction
      ? `检测到高危命令片段（${destructiveSnippets[0]}），需人工二次确认`
      : ''
    // v11.1 default confirmBeforeDispatch='off' auto-dispatches; still gates destructive/enforce blocks.
    const hasIneligibleModelBlock = evalResults.some((ev) => ev?.unified?.blockedReason === 'catalog_model_ineligible')
    const autopilotBypassConfirm = Boolean(thread.autopilotConfirmedAt) && !guardForcedConfirm && !hasDestructiveAction && !hasIneligibleModelBlock
    const mustConfirm = guardForcedConfirm || hasDestructiveAction || hasIneligibleModelBlock

    if (!skipConfirmThisStep && !autopilotBypassConfirm && (confirmMode !== 'off' || mustConfirm)) {
      const needsConfirm =
        mustConfirm ||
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
        const approvalItems = buildDispatchApprovalItems({
          bashActions,
          parsedSpecs,
          evalResults,
          guardResults,
          learningMode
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
          readOnlyTriggered: readOnlyForcedConfirm,
          destructiveTriggered: hasDestructiveAction,
          ...(destructiveReason ? { destructiveReason } : {}),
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
          bashCalls: turnState.bashCalls,
          workerCalls: turnState.workerCalls,
          fleetCalls: turnState.fleetCalls,
          formatRetries: turnState.formatRetries,
          prefixTurnStats: prefixTracker.getTurnStats(),
          bashActions,
          ...(pipelineOwnership ? { pipelineOwnership } : {}),
          approvalItems
        })
        updateMeter(step)
        thread.updatedAt = Date.now()
        persistAndNotify()
        return { outcome: 'awaiting_dispatch' }
      }
    }

    // Single-Authority enforcement: shadow keeps baseline unrewritten; prefill/auto_trusted materialize decision.
    if (!skipConfirmThisStep) {
      applySingleAuthorityBatchRewrites({
        bashActions,
        parsedSpecs,
        evalResults,
        learningMode,
        thread,
        assistantMsg
      })
    }

    const isParallelBatch = bashActions.length > 1
    const keyPrefix = assistantMsg.resumeCount ? `fh_r${assistantMsg.resumeCount}_` : 'fh_'
    const batchEntries = bashActions.map((act, idx) => {
      turnState.bashCalls += 1
      const meta = classifyBashStep(act.command, act.label)
      if (meta.isWorker) turnState.workerCalls += 1
      if (meta.isFleet) turnState.fleetCalls += 1

      const timeoutPolicy = resolveAdaptiveTimeoutPolicy(act.command, act.timeoutSec)
      const stepSpec = parsedSpecs[idx] || parseSaWorkerCommandSpec(act.command)
      const initPillId = resolveInitialWorkerPillIdentity({ act, stepSpec, meta, roster, scratchDir: ws.scratchDir })
      const pill = {
        key: isParallelBatch ? `${keyPrefix}${step}_${idx + 1}` : `${keyPrefix}${step}`,
        title: meta.title, role: meta.isFleet ? 'fleet' : meta.isWorker ? 'worker' : 'shell',
        agentId: initPillId.agentId, agentLabel: initPillId.agentLabel, vendor: initPillId.vendor,
        command: act.command, timeoutSec: act.timeoutSec, maxSec: timeoutPolicy.maxSec,
        autoExtendCapSec: timeoutPolicy.autoExtendCapSec, workerRole: timeoutPolicy.role,
        idleSec: timeoutPolicy.idleSec, timeoutMode: timeoutPolicy.mode, extendedSec: 0,
        activityState: 'active', idleMs: 0, lastAliveAt: Date.now(), status: 'working',
        progressTail: meta.isFleet ? '正在通过 sa-fleet 跨机执行…' : meta.isWorker ? '正在按额度池选派专业 Agent…' : `$ ${act.command.split('\n')[0].slice(0, 80)}`,
        output: '', traceEvents: [], changedFiles: [], logPath: null,
        ...(initPillId.outputFilePath ? { outputFilePath: initPillId.outputFilePath } : {}),
        exitCode: null, error: null, elapsedMs: 0, startedAt: Date.now()
      }
      assistantMsg.delegations.push(pill)
      recordThreadEvent(thread.id, {
        turnId: assistantMsg.id, worktreePath: worktreeInfo.path, worktreeName: worktreeInfo.displayName,
        type: 'step.dispatched',
        payload: {
          step, pillKey: pill.key, title: pill.title, role: pill.role,
          agentId: pill.agentId, agentLabel: pill.agentLabel,
          requestedAgent: act._requestedAgent || null, resolvedModel: act._resolvedModel || null,
          routingAuthority: act._routingAuthority || null, costTier: act._costTier || null,
          decisionConfidence: act._decisionScore?.confidence ?? null,
          commandPreview: String(act.command || '').slice(0, 220)
        }
      })
      return { act, idx, meta, pill }
    })

    assistantMsg.status = 'delegating'
    persistAndNotify()

    // Strategy B: isolate parallel repo-modifying build workers in temp git worktrees; serialize same scratch file.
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
      let acquiredLeaseChunkId = ''
      try {
        const effectiveCwd = isolatedWorktree?.worktreePath || worktreeInfo.path
        const applyWorkerMeta = (wm) => applyWorkerMetaToPill(pill, wm, act)

        let extEntry = null
        const beforeChangedFiles =
          meta.isWorker && effectiveCwd ? await readGitChangedFiles(effectiveCwd) : []
        const beforeHead = meta.isWorker && effectiveCwd ? await readGitHead(effectiveCwd) : null
        const stepCmdSpec = meta.isWorker ? parseSaWorkerCommandSpec(act.command) : null
        const dupRes = meta.isWorker ? resolveDuplicateDispatchShortCircuit({ thread, act, pill, spec: stepCmdSpec, scratchDir: ws.scratchDir, worktreeInfo, turnId: assistantMsg.id, recordThreadEvent, persistAndNotify }) : null
        if (dupRes) return { act, idx, pill, res: dupRes }
        const stepRole = stepCmdSpec?.role || 'implement'
        // v14.3.1: prevent outputFile basename collisions across distinct completed tasks
        if (meta.isWorker && stepCmdSpec?.outputFile && ws?.scratchDir) {
          const nonCol = resolveNonCollidingOutputFile({ thread, outputFile: stepCmdSpec.outputFile, scratchDir: ws.scratchDir, pillKey: pill.key })
          if (nonCol.collided && nonCol.outputFile) {
            act.command = rewriteOutputFileArg(act.command, stepCmdSpec.outputFile, nonCol.outputFile)
            pill.command = act.command
            pill.outputFilePath = nonCol.outputFilePath
          }
        }
        // v15/v16: Chunk Budget Gate (advisory/enforce), Role Playbook & CRAQ File Leases
        let leaseFiles = []
        let playbookBlock = ''
        const isMutatingWorker = Boolean(meta.isWorker && stepCmdSpec && (['implement', 'debug', 'worker'].includes(stepRole) || stepCmdSpec.mode === 'build'))
        if (meta.isWorker && stepCmdSpec) {
          const targetFiles = act._structuredSpec?.targetFiles || []
          const briefText = stepCmdSpec.prompt || stepCmdSpec.briefPreview || ''
          playbookBlock = buildRolePlaybookBlock({ role: stepRole, mode: stepCmdSpec.mode, brief: briefText, label: pill.title, targetFiles, ponytailLevel: livePolicy?.ponytailLevel || 'full', tddStrictForCode: livePolicy?.tddStrictForCode !== false })
          if (playbookBlock) { act._playbookBlock = playbookBlock; pill.playbookApplied = true; pill.ponytailLevel = livePolicy?.ponytailLevel || 'full' }
          const budgetEval = evaluateChunkBudget({ role: stepRole, mode: stepCmdSpec.mode, label: pill.title, brief: briefText, command: act.command, targetFiles })
          if (budgetEval.severity !== 'ok') {
            pill.chunkBudgetSeverity = budgetEval.severity
            pill.chunkBudgetAdvisory = formatChunkBudgetRejectionMessage(budgetEval)
            const blocked = livePolicy?.chunkBudgetMode === 'enforce' && budgetEval.severity === 'block'
            recordThreadEvent(thread.id, { turnId: assistantMsg.id, worktreePath: worktreeInfo.path, worktreeName: worktreeInfo.displayName, type: blocked ? 'chunk.budget_blocked' : 'chunk.budget_advisory', payload: { pillKey: pill.key, role: stepRole, severity: budgetEval.severity, violations: budgetEval.violations, suggestedCount: budgetEval.suggestedChunks.length } })
            if (blocked) {
              pill.chunkBudgetBlocked = true; pill.status = 'failed'; pill.exitCode = 2; pill.error = pill.chunkBudgetAdvisory; pill.progressTail = pill.chunkBudgetAdvisory.slice(0, 220); pill.finishedAt = Date.now(); persistAndNotify()
              return { act, idx, pill, res: { ok: false, exitCode: 2, error: pill.chunkBudgetAdvisory, output: `[CHUNK_BUDGET_BLOCKED]\n${pill.chunkBudgetAdvisory}` } }
            }
          }
          leaseFiles = Array.isArray(targetFiles) && targetFiles.length > 0 ? targetFiles : budgetEval.extractedFiles
          if (isMutatingWorker && leaseFiles.length > 0 && ws?.scratchDir) {
            try {
              const craq = loadCraqContextStore(ws.scratchDir, { mainHead: beforeHead || '' })
              const cId = act._chunkId || pill.key
              const leaseRes = acquireFileLeases(craq, { chunkId: cId, jobId: pill.jobId || pill.key, agentId: pill.agentId || 'worker', files: leaseFiles })
              if (leaseRes.ok) { saveCraqContextStore(craq, ws.scratchDir); acquiredLeaseChunkId = cId }
              else { pill.fileLeaseConflicts = leaseRes.conflicts; recordThreadEvent(thread.id, { turnId: assistantMsg.id, worktreePath: worktreeInfo.path, worktreeName: worktreeInfo.displayName, type: 'craq.lease_conflict', payload: { pillKey: pill.key, chunkId: cId, conflicts: leaseRes.conflicts } }) }
            } catch { /* strict fail-open */ }
          }
        }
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
                worktreePath: worktreeInfo.path || effectiveCwd || '',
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
            activeSkillsFile: assistantMsg?.activeSkillsFile || '',
            blackboardBriefFile,
            ...(playbookBlock ? { playbookBlock } : {}),
            parallelL1Count: isParallelBatch ? bashActions.length : 1,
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
            onProgress: ({
              tail,
              elapsedMs,
              idleMs,
              activityState,
              maxSec,
              idleSec,
              procCount,
              rawProcCount,
              activeWorkCount,
              residentMcpCount,
              idleSleepCount,
              idlePollingDetected,
              cpuSec,
              workerMeta,
              metaLogPath
            }) => {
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
                publishWorkerBlackboardFailover({ threadId: thread.id, threadsBaseDir, worktreePath: worktreeInfo.path || effectiveCwd || '', pill, beforeHead, claimedPaths })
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
              if (typeof rawProcCount === 'number' && rawProcCount > 0) pill.rawProcCount = rawProcCount
              if (typeof activeWorkCount === 'number' && activeWorkCount >= 0) pill.activeWorkCount = activeWorkCount
              if (typeof residentMcpCount === 'number' && residentMcpCount >= 0) pill.residentMcpCount = residentMcpCount
              if (typeof idleSleepCount === 'number' && idleSleepCount >= 0) pill.idleSleepCount = idleSleepCount
              if (typeof idlePollingDetected === 'boolean') {
                const becameIdlePolling = idlePollingDetected && !pill._idlePollingEventRecorded
                pill.idlePollingDetected = idlePollingDetected
                if (becameIdlePolling) {
                  pill._idlePollingEventRecorded = true
                  recordThreadEvent(thread.id, {
                    turnId: assistantMsg.id,
                    worktreePath: worktreeInfo.path,
                    worktreeName: worktreeInfo.displayName,
                    type: 'job.idle_polling_detected',
                    payload: {
                      pillKey: pill.key,
                      jobId: pill.jobId || null,
                      title: pill.title || '',
                      agentId: pill.agentId || null,
                      rawProcCount: pill.rawProcCount || pill.procCount || 1,
                      activeWorkCount: pill.activeWorkCount || 0,
                      residentMcpCount: pill.residentMcpCount || 0,
                      idleSleepCount: pill.idleSleepCount || 0
                    }
                  })
                }
              }
              if (typeof cpuSec === 'number' && cpuSec >= 0) pill.cpuSec = cpuSec
              emitDelta(
                {
                  type: 'pill', threadId: thread.id, msgId: assistantMsg.id, pillKey: pill.key, status: pill.status,
                  agentId: pill.agentId, agentLabel: pill.agentLabel, vendor: pill.vendor,
                  execMode: pill.execMode || null, effort: pill.effort || null,
                  modelUsed: pill.modelUsed || null, modelProvider: pill.modelProvider || null,
                  modelSource: pill.modelSource || null, failoverNote: pill.failoverNote || null,
                  metaLogPath: pill.metaLogPath || null, progressTail: pill.progressTail,
                  traceEvents: (pill.traceEvents || []).slice(-20), elapsedMs: pill.elapsedMs,
                  idleMs: pill.idleMs, activityState: pill.activityState, maxSec: pill.maxSec,
                  idleSec: pill.idleSec, procCount: pill.procCount || 1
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
        if (meta.isWorker && effectiveCwd && pill.execMode !== 'plan') {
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
            worktreePath: worktreeInfo.path || effectiveCwd || '',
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
        if (isThreadAlive(thread.id) && res.ok && isMutatingWorker && pill.execMode !== 'plan' && ws?.scratchDir) {
          try {
            const craq = loadCraqContextStore(ws.scratchDir, { mainHead: beforeHead || '' })
            const factFiles = Array.isArray(pill.changedFiles) && pill.changedFiles.length > 0 ? pill.changedFiles : leaseFiles
            proposeDirtyFact(craq, { chunkId: act._chunkId || pill.key, kind: 'commit', module: worktreeInfo?.displayName || '', files: factFiles, summary: `${pill.title}: ${cleanStepOut.replace(/\s+/g, ' ').trim().slice(0, 180)}`, proposedBy: pill.agentId || 'worker' })
            saveCraqContextStore(craq, ws.scratchDir)
            writeCraqManifestFile(craq, ws.scratchDir, { role: 'implement', baseMainHead: beforeHead || '' })
          } catch { /* strict fail-open */ }
        }
        persistAndNotify()
        return { act, idx, pill, res }
      } finally {
        if (acquiredLeaseChunkId && ws?.scratchDir) {
          try { const craq = loadCraqContextStore(ws.scratchDir); releaseFileLeases(craq, { chunkId: acquiredLeaseChunkId, jobId: pill.jobId || pill.key }); saveCraqContextStore(craq, ws.scratchDir) } catch {}
        }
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
        const { spawnedJobs, preSpawnFailures, allPreSpawnFailed } = spawnAsyncBatchWithOptionalBarrier({
          asyncEntries, isParallelBatch, runOneEntry, spawnAsyncBackgroundJob,
          registerBatchBarrier, failPreSpawnJobInBarrier, dropJobFromBarrier,
          thread, assistantMsg, worktreeInfo, brainId, targetHost, ws, recordThreadEvent, pipelineOwnership
        })
        const waveBarrierId = spawnedJobs.find((j) => j?.batchBarrierId)?.batchBarrierId || null
        const spawnedJobIds = spawnedJobs.map((j) => j?.id).filter(Boolean)
        if (pipelineOwnership) recordWaveDispatchResult(thread, pipelineOwnership, { barrierId: waveBarrierId, expectedCount: asyncEntries.length, spawnedJobIds, preSpawnFailedCount: preSpawnFailures.length })
        const nextMeter = updateMeter(Math.min(step + 1, maxSteps))
        const fb = buildAsyncDispatchFeedback({ batchEntries, syncSettled, spawnedJobs, preSpawnFailures, nextMeter })
        loopMessages.push({ role: 'assistant', content: fb.assistantContent })
        loopMessages.push({ role: 'user', content: fb.userContent })
        prefixTracker.compactLoopAndTrackPrefix()
        persistAndNotify()
        return { outcome: allPreSpawnFailed ? 'dispatch_failed' : fb.outcome, spawnedJobIds, expectedCount: asyncEntries.length, preSpawnFailedCount: preSpawnFailures.length, partialFailure: spawnedJobIds.length > 0 && preSpawnFailures.length > 0, barrierId: waveBarrierId, preSpawnFailures }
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
      if (sig && sig === turnState.lastRepeatFailSig) {
        turnState.repeatFailCount += 1
      } else {
        turnState.lastRepeatFailSig = sig
        turnState.repeatFailCount = 1
      }
      if (turnState.repeatFailCount === 2) {
        loopGuardNote =
          '\n\n[SYSTEM LOOP GUARD] 同一错误已连续失败 2 次，禁止原样重试！请立刻显式切换其他可用 `--agent`（如 `--agent codex` / `--agent grok` / `--agent step-5`）并去掉可疑 `--model`，或直接用 `{"action":"reply",...}` 向用户汇报已完成部分与阻塞原因。'
      } else if (turnState.repeatFailCount >= 3) {
        loopGuardNote =
          '\n\n[SYSTEM LOOP GUARD] 同一错误已连续失败 3 次，已触发防空转熔断，立即进入结果汇总。'
        stopRepeatedLoop = true
      }
    } else {
      turnState.lastRepeatFailSig = ''
      turnState.repeatFailCount = 0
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
    prefixTracker.compactLoopAndTrackPrefix()
    if (stopRepeatedLoop) {
      return { outcome: 'loop_guard_break' }
    }
    return { outcome: 'continue' }
  }

  return {
    dispatchBashBatch
  }
}
