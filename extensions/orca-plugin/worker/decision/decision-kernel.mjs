/**
 * worker/decision/decision-kernel.mjs — Unified Decision Plane Kernel (v12.7.0)
 *
 * Layer 1 (`decision -> []`, pure Node.js ESM, zero runtime dependencies):
 *   Consolidates FuguNano posteriors, Model Radar capability cards (`avoidRoles` + role scores),
 *   Tier 3 external benchmark weak-Beta priors, Jev 4D budget routing, Router ECE calibration,
 *   SystemOne/Nemotron backends, and 5-Gate feedback into ONE coherent decision pipeline:
 *
 *     1. `buildDecisionEvidenceSnapshot()` — Unified read-only evidence view (Tier 1 + Tier 2 + Tier 3 + Calibration)
 *     2. `decideDispatch()`                — Single dispatch pipeline with **P1 Hard Priority**:
 *                                            Human-explicit FuguNano `trusted` rules ALWAYS win (unless quota-depleted,
 *                                            infra-cooled, or vendor-excluded), emitting non-blocking advisories when
 *                                            Arena `avoidRoles` or calibration drift flags the trusted model.
 *     3. `recordDecisionOutcome()`         — Unified feedback bus (real verified / warmstart / 5-Gate / /probe / DET)
 *     4. `runUnifiedSelfCalibration()`     — One-pass calibration & tuning report (Router ECE temperatures + Gate thresholds + Shadow telemetry)
 */

import crypto from 'node:crypto'

import { buildExternalPriorMap, lookupExternalBenchmarkPrior } from './benchmark-priors.mjs'
import { normalizeBudgetUtilityConfig, routeWithBudgetUtility } from './budget-router.mjs'
import { getAgentCostProfile, runDecisionModel } from './decision-backend.mjs'
import { calibrateGateThresholds } from './edd-evaluator.mjs'
import {
  DEFAULT_EXPERIENCE_PATH,
  DEFAULT_PLAYBOOK_PATH,
  computeShadowTelemetry,
  recordRoutingExperience,
  recommendForRole,
  summarizeComboStats
} from './experience-ledger.mjs'
import { sanitizeCatalogForDisplay } from './model-radar.mjs'
import { WARMSTART_SCORING_VERSION, WARMSTART_SUITE_VERSION, isValidWarmstartCache } from './warmstart-suite.mjs'
import { DEFAULT_PAIR_EXPERIENCE_PATH, recordPairExperience } from './playbook-distiller.mjs'
import {
  buildCalibrationPolicyProposal,
  computeRouterCalibration,
  formatCalibrationReportMarkdown,
  resolveCalibrationTemperature,
  scaleConfidenceByTemperature
} from './router-calibration.mjs'

export const DECISION_KERNEL_VERSION = 'v12.7.0-unified-p1'

function makeDecisionId() {
  return `dec_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`
}

function extractFiniteConfidence(val) {
  if (val === null || val === undefined || val === '') return null
  const n = Number(val)
  if (!Number.isFinite(n) || n < 0 || n > 1) return null
  return n
}

export function isRosterAgentModelIneligible(agent, ineligibleModelKeys, explicitModel = '') {
  if (!agent?.id || !ineligibleModelKeys || ineligibleModelKeys.size === 0) return false
  const launchedModel =
    agent.kind === 'direct-bridge' && agent.bridgeUrl
      ? agent.bridgeModel || agent.model || agent.id
      : explicitModel || agent.model || ''
  const effectiveModel = String(launchedModel).trim().toLowerCase()
  if (!effectiveModel) return false
  return ineligibleModelKeys.has(`${String(agent.id).trim().toLowerCase()}:${effectiveModel}`)
}

/**
 * Collect lowercase `agentId:modelId` keys for all catalog entries whose lifecycle is ineligible
 * (`dismissedAt`, `dismissed`, `deprecated`, or `skipped`) so neither capability cards NOR historical
 * experience entries can steer automated routing onto retired/dismissed models.
 */
export function collectIneligibleCatalogModelKeys(modelCatalog = null) {
  const ineligible = new Set()
  if (!modelCatalog || typeof modelCatalog !== 'object') return ineligible
  const rawModels = modelCatalog.models && typeof modelCatalog.models === 'object' ? modelCatalog.models : {}
  for (const [k, m] of Object.entries(rawModels)) {
    if (!m || typeof m !== 'object') continue
    const isBlocked = Boolean(m.dismissedAt) || ['dismissed', 'deprecated', 'skipped'].includes(m.status)
    if (!isBlocked) continue
    const aid = String(m.agentId || '').trim().toLowerCase()
    const mid = String(m.modelId || '').trim().toLowerCase()
    if (aid && mid) ineligible.add(`${aid}:${mid}`)
    const cleanKey = String(k || '').trim().toLowerCase()
    if (cleanKey.includes(':')) ineligible.add(cleanKey)
  }
  return ineligible
}

/**
 * Extract verified Tier 2 capability card signals (role score, `recommendedRoles`, `avoidRoles`, latency)
 * from a sanitized `model-catalog.json` snapshot, indexed by `agentId` (and `agentId:modelId`).
 */
export function extractModelCatalogSignals(modelCatalog = null) {
  const byAgent = Object.create(null)
  const byKey = Object.create(null)
  if (!modelCatalog || typeof modelCatalog !== 'object') return { byAgent, byKey }

  const sanitized = sanitizeCatalogForDisplay(modelCatalog)
  const rawModels = modelCatalog.models && typeof modelCatalog.models === 'object' ? modelCatalog.models : {}
  for (const [k, m] of Object.entries(sanitized.models || {})) {
    if (!m || !m.agentId) continue
    const rawM = rawModels[k] || m
    // P1-3: Never allow dismissed, skipped, or deprecated catalog models to influence live routing!
    if (
      m.dismissedAt ||
      rawM.dismissedAt ||
      ['dismissed', 'deprecated', 'skipped'].includes(m.status) ||
      ['dismissed', 'deprecated', 'skipped'].includes(rawM.status)
    ) {
      continue
    }
    const arenaCard = m.benchmark?.card && m.benchmark.card.benchmarkValid !== false ? m.benchmark.card : null
    const wsHolder = isValidWarmstartCache(rawM.warmstart, {
      suiteVersion: WARMSTART_SUITE_VERSION,
      scoringVersion: WARMSTART_SCORING_VERSION
    })
      ? rawM.warmstart
      : isValidWarmstartCache(rawM.benchmark, {
            suiteVersion: WARMSTART_SUITE_VERSION,
            scoringVersion: WARMSTART_SCORING_VERSION
          })
        ? rawM.benchmark
        : null
    const warmstartCard = wsHolder?.card && wsHolder.card.benchmarkValid === true ? wsHolder.card : null
    const card =
      arenaCard && warmstartCard
        ? Number(warmstartCard.evaluatedAt || 0) > Number(arenaCard.evaluatedAt || 0)
          ? warmstartCard
          : arenaCard
        : arenaCard || warmstartCard || null
    const signal = {
      key: m.key || `${m.agentId}:${m.modelId || ''}`,
      agentId: m.agentId,
      modelId: m.modelId || '',
      vendor: m.vendor || 'unknown',
      hasVerifiedCard: Boolean(card),
      overallScore: card ? Number(card.overallScore || 0) : null,
      roleScores: card?.roleScores && typeof card.roleScores === 'object' ? card.roleScores : {},
      recommendedRoles: Array.isArray(card?.recommendedRoles)
        ? card.recommendedRoles
        : Array.isArray(m.prior?.recommendedRoles)
          ? m.prior.recommendedRoles
          : [],
      avoidRoles: Array.isArray(card?.avoidRoles) ? card.avoidRoles : [],
      avgLatencySec: card ? Number(card.avgLatencySec || 0) : null,
      verdict: card?.verdict || null
    }
    byKey[signal.key] = signal
    const prev = byAgent[m.agentId]
    // Prefer verified cards over unverified priors, and higher overallScore if multiple models share an agentId
    if (
      !prev ||
      (signal.hasVerifiedCard && !prev.hasVerifiedCard) ||
      (signal.hasVerifiedCard === prev.hasVerifiedCard && Number(signal.overallScore ?? -1) > Number(prev.overallScore ?? -1))
    ) {
      byAgent[m.agentId] = signal
    }
  }
  return { byAgent, byKey }
}

/**
 * Layer A: Build the single unified read-only Evidence Snapshot combining:
 *   - Tier 1: FuguNano combo stats & human-trusted / candidate rules
 *   - Tier 2: Model Radar / Warm-Start verified capability cards (`avoidRoles` + role scores)
 *   - Tier 3: External benchmark weak-Beta priors (SWE-bench / LiveCodeBench / Terminal-Bench / BFCL)
 *   - Calibration: active `calibrationTemperatures` map from `routing-policy.json`
 */
export function buildDecisionEvidenceSnapshot({
  role = 'implement',
  repo = '',
  roster = [],
  entries = [],
  modelCatalog = null,
  externalPriors = null,
  calibrationTemperatures = null,
  livePolicy = null,
  now = Date.now()
} = {}) {
  const cleanRole = String(role || 'implement').trim().toLowerCase()
  const tier1Stats = summarizeComboStats(entries, { role: cleanRole, repo, now })
  const tier2Catalog = extractModelCatalogSignals(modelCatalog)
  const tier3Priors = buildExternalPriorMap(roster, externalPriors ? { priors: externalPriors } : {})
  const effectiveCalibration =
    calibrationTemperatures && typeof calibrationTemperatures === 'object'
      ? calibrationTemperatures
      : livePolicy?.calibrationTemperatures && typeof livePolicy.calibrationTemperatures === 'object'
        ? livePolicy.calibrationTemperatures
        : null

  return {
    version: DECISION_KERNEL_VERSION,
    builtAt: now,
    role: cleanRole,
    repo,
    tier1Count: Array.isArray(entries) ? entries.length : 0,
    tier1Stats,
    tier2Catalog,
    tier3Priors,
    calibrationTemperatures: effectiveCalibration
  }
}

/**
 * Compute a bounded, explainable composite bonus/penalty from Tier 2 (Model Radar / Warm-Start card)
 * and Tier 3 (External Benchmark weak-Beta prior) for a candidate `(agentId, modelId, role)`.
 * Used ONLY when no human `trusted` rule locks the decision (P1 Hard Priority).
 */
export function computeEvidenceAdjustment({
  agentId = '',
  modelId = '',
  role = 'implement',
  evidenceSnapshot = null
} = {}) {
  const cleanRole = String(role || 'implement').trim().toLowerCase()
  let delta = 0
  const reasons = []
  let avoidedByArena = false

  const t2ByKey = evidenceSnapshot?.tier2Catalog?.byKey || {}
  const t2ByAgent = evidenceSnapshot?.tier2Catalog?.byAgent || {}
  const cleanModel = String(modelId || '').trim()
  const exactCard = cleanModel ? t2ByKey[`${agentId}:${cleanModel}`] || null : null
  const agentFallback = t2ByAgent[agentId] || null
  // Only fall back to active agent-level card when no concrete modelId was specified, when it matches the exact modelId,
  // or when modelId is a family shorthand alias (e.g. `sonnet` -> `claude-sonnet-4-6`); never leak concrete Model A onto Model B!
  const isShorthandAlias =
    Boolean(cleanModel && agentFallback?.modelId) &&
    /^(?:sonnet|opus|haiku|pro|flash|auto|default)$/i.test(cleanModel) &&
    agentFallback.modelId.toLowerCase().includes(cleanModel.toLowerCase())
  const card =
    exactCard || (!cleanModel || !agentFallback?.modelId || agentFallback.modelId === cleanModel || isShorthandAlias ? agentFallback : null)
  if (card?.hasVerifiedCard) {
    if (card.avoidRoles.includes(cleanRole)) {
      avoidedByArena = true
      delta -= 0.35
      reasons.push(`arena_avoid_role(${cleanRole})`)
    } else if (card.recommendedRoles.includes(cleanRole)) {
      delta += 0.14
      reasons.push(`arena_recommended_role(${cleanRole})`)
    }
    const rs = card.roleScores?.[cleanRole]
    if (rs && Number.isFinite(Number(rs.score))) {
      const normalized = (Number(rs.score) - 65) / 250 // bounded ~[-0.26, +0.14]
      delta += Math.max(-0.2, Math.min(0.14, normalized))
      reasons.push(`arena_role_score(${rs.score})`)
    }
  }

  // Tier 3 weak-Beta prior: gentle tie-breaker weighted down as Tier 1 real evidence grows
  const t3 =
    evidenceSnapshot?.tier3Priors?.[agentId]?.[cleanRole] ||
    lookupExternalBenchmarkPrior({ agentId, modelId, role: cleanRole })
  const tier1Samples = (evidenceSnapshot?.tier1Stats || [])
    .filter((s) => s.agentId === agentId)
    .reduce((acc, s) => acc + Number(s.realRuns || 0), 0)
  const priorFade = 1 / (1 + tier1Samples / 4) // fades smoothly as real verified samples accumulate
  if (t3?.matched) {
    const priorDelta = (t3.roleScore - 0.72) * 0.28 * priorFade
    delta += priorDelta
    if (Math.abs(priorDelta) >= 0.01) {
      reasons.push(`ext_prior(${t3.family}:${Math.round(t3.roleScore * 100)}%)`)
    }
  }

  return {
    delta: Number(delta.toFixed(4)),
    avoidedByArena,
    reasons,
    tier2Card: card,
    tier3Prior: t3
  }
}

/**
 * Layer B: Single Unified Dispatch Kernel (`decideDispatch`).
 *
 * Replaces the 4 fragmented scoring calls in `dispatch-planner.mjs` with one unified pipeline:
 *   1. Builds `evidenceSnapshot` (Tier 1 FuguNano + Tier 2 Model Catalog + Tier 3 External Priors + Calibration).
 *   2. Resolves FuguNano `learnedRec` (`trusted` / `candidate` / empirical posterior).
 *   3. Evaluates `decisionRunner` (local-bandit / nemotron-api / local-http) AND `routeWithBudgetUtility`
 *      with live `calibrationTemperatures` wired directly into confidence calibration!
 *   4. Applies **P1 Hard Priority**:
 *        - If a human-explicit FuguNano `trusted` rule exists and is healthy/available, it ALWAYS wins;
 *          if `model-catalog.json` flags that model in `avoidRoles`, emits a non-blocking advisory warning
 *          (`trusted_rule_avoid_role_warning`) instead of silently overriding the user!
 *        - Otherwise fuses Tier 2 `avoidRoles` / `roleScores` + Tier 3 weak-Beta priors + Jev 4D utility
 *          + calibrated confidence into one authoritative `decision` object.
 */
export async function decideDispatch({
  role = 'implement',
  repo = '',
  features = null,
  stepPrompt = '',
  roster = [],
  entries = [],
  livePolicy = {},
  learningMode = 'prefill',
  experiencePath = DEFAULT_EXPERIENCE_PATH,
  playbookPath = DEFAULT_PLAYBOOK_PATH,
  modelCatalog = null,
  externalPriors = null,
  calibrationTemperatures = null,
  memfwHints = [],
  excludeVendors = [],
  recentVendors = [],
  recentInfraFailures = {},
  budgetUtility = null,
  forcedEffort = '',
  recommendForRoleFn = recommendForRole,
  decisionRunner = runDecisionModel,
  fetchImpl = globalThis.fetch,
  now = Date.now()
} = {}) {
  const decisionId = makeDecisionId()
  const cleanRole = String(role || 'implement').trim().toLowerCase()
  const effectiveCalibration =
    calibrationTemperatures && typeof calibrationTemperatures === 'object'
      ? calibrationTemperatures
      : livePolicy?.calibrationTemperatures && typeof livePolicy.calibrationTemperatures === 'object'
        ? livePolicy.calibrationTemperatures
        : null

  const ineligibleModelKeys = collectIneligibleCatalogModelKeys(modelCatalog)
  const automatedRoster =
    ineligibleModelKeys.size > 0
      ? (Array.isArray(roster) ? roster : []).filter((a) => !isRosterAgentModelIneligible(a, ineligibleModelKeys))
      : Array.isArray(roster)
        ? roster
        : []
  const activeEntries =
    ineligibleModelKeys.size > 0
      ? (Array.isArray(entries) ? entries : []).filter((e) => {
          if (!e || !e.agentId || !e.model) return true
          return !ineligibleModelKeys.has(`${String(e.agentId).trim().toLowerCase()}:${String(e.model).trim().toLowerCase()}`)
        })
      : Array.isArray(entries)
        ? entries
        : []

  const evidenceSnapshot = buildDecisionEvidenceSnapshot({
    role: cleanRole,
    repo,
    roster,
    entries: activeEntries,
    modelCatalog,
    externalPriors,
    calibrationTemperatures: effectiveCalibration,
    livePolicy,
    now
  })

  const excludeSet = new Set((excludeVendors || []).map((v) => String(v || '').trim().toLowerCase()).filter(Boolean))
  const isExcludedAgent = (a) => {
    if (!a || excludeSet.size === 0) return false
    for (const field of [a.vendor, a.id, a.orcaAgent, a.quotaKey]) {
      const clean = String(field || '').trim().toLowerCase()
      if (clean && excludeSet.has(clean)) return true
    }
    return false
  }
  const learnedRec = recommendForRoleFn({
    role: cleanRole,
    repo,
    roster: (roster || []).filter((a) => !a?.disabledByPolicy && !isExcludedAgent(a)),
    ledger: activeEntries,
    trustedOnly: learningMode === 'auto_trusted',
    ledgerPath: experiencePath,
    playbookPath
  })

  const trustedRule = learnedRec?.status === 'trusted' ? learnedRec : null
  const advisories = []

  // P1 Hard Priority check: if human-locked trusted rule hits Arena `avoidRoles`, NEVER override silently — emit advisory!
  if (trustedRule) {
    const adj = computeEvidenceAdjustment({
      agentId: trustedRule.agentId,
      modelId: trustedRule.model || '',
      role: cleanRole,
      evidenceSnapshot
    })
    if (adj.avoidedByArena) {
      advisories.push({
        code: 'trusted_rule_avoid_role_warning',
        severity: 'warn',
        agentId: trustedRule.agentId,
        modelId: trustedRule.model || '',
        role: cleanRole,
        message: `当前角色 ${cleanRole} 命中人工锁定 Trusted 规则 (${trustedRule.agentId})，按 P1 原则继续优先执行；但近期模型评测将其标为慎用角色，建议视情况复核或更新规则。`
      })
    }
  }

  // Filter Arena `avoidRoles` soft-penalty for non-trusted automated selection:
  // If there are healthy non-avoided alternatives on the roster, pass avoided info into unified scoring.
  const decision = await decisionRunner({
    backend: livePolicy.decisionBackend || 'local-bandit',
    endpoint: livePolicy.decisionEndpoint || '',
    model: livePolicy.decisionModel || undefined,
    confidenceThreshold: livePolicy.decisionConfidenceThreshold,
    role: cleanRole,
    repo,
    stepPrompt,
    features,
    roster: trustedRule ? roster : automatedRoster,
    entries: activeEntries,
    trustedRule,
    memfwHints,
    excludeVendors,
    recentVendors,
    recentInfraFailures,
    fetchImpl
  })

  const effectiveUtilityRaw = budgetUtility ?? livePolicy?.budgetUtility ?? null
  const utilityCfg = normalizeBudgetUtilityConfig(effectiveUtilityRaw)

  // Wire `calibrationTemperatures` directly into Jev 4D budget routing!
  const budgetDecision = routeWithBudgetUtility({
    role: cleanRole,
    repo,
    stepPrompt,
    features,
    stepPrompt,
    roster: trustedRule ? roster : automatedRoster,
    entries: activeEntries,
    trustedRule,
    memfwHints,
    excludeVendors,
    recentVendors,
    recentInfraFailures,
    budgetUtility: effectiveUtilityRaw,
    forcedEffort,
    calibrationTemperatures: effectiveCalibration
  })

  // Apply unified Tier 2 (Arena roleScores / avoidRoles) + Tier 3 (External Priors) re-ranking when NOT locked by P1 trustedRule
  // and NOT using an external LLM decision backend (`nemotron-api` / `local-http`).
  let unifiedChosen = null
  let evidenceRerankApplied = false
  const isLocalEngine = !decision?.engine || decision.engine === 'local-bandit'
  const candidatePool =
    effectiveUtilityRaw && Array.isArray(budgetDecision?.ranked) && budgetDecision.ranked.length > 0
      ? budgetDecision.ranked
      : Array.isArray(decision?.probabilities) && decision.probabilities.length > 0
        ? decision.probabilities
        : Array.isArray(decision?.ranked)
          ? decision.ranked
          : []

  const hasAnyTier2Card = Object.values(evidenceSnapshot.tier2Catalog?.byAgent || {}).some((c) => c?.hasVerifiedCard)
  const allowTier3Rerank = Boolean(externalPriors) && Array.isArray(entries) && entries.length === 0

  if (!trustedRule && isLocalEngine && candidatePool.length > 0 && (hasAnyTier2Card || allowTier3Rerank)) {
    const scored = candidatePool
      .map((arm) => {
        const adj = computeEvidenceAdjustment({
          agentId: arm.agentId,
          modelId: arm.model || '',
          role: cleanRole,
          evidenceSnapshot
        })
        const baseUtility = Number(arm.utility ?? arm.score ?? arm.probability ?? 0.5)
        return {
          arm,
          adj,
          fusedScore: Number((baseUtility + adj.delta).toFixed(4))
        }
      })
      .sort((a, b) => b.fusedScore - a.fusedScore)

    const top = scored[0]
    if (top?.arm) {
      const topCard = top.adj.tier2Card
      const baselineTop = candidatePool[0]
      const baselineAdj = baselineTop
        ? computeEvidenceAdjustment({
            agentId: baselineTop.agentId,
            modelId: baselineTop.model || '',
            role: cleanRole,
            evidenceSnapshot
          })
        : null
      // Re-rank when Tier 2 verified card or explicit Tier 3 cold-start prior actually moves the top arm
      if (
        (hasAnyTier2Card || topCard?.hasVerifiedCard || top.adj.reasons.length > 0) &&
        (top.arm.agentId !== baselineTop?.agentId || (baselineAdj?.avoidedByArena && scored.length > 1))
      ) {
        unifiedChosen = top.arm
        evidenceRerankApplied = true
        if (baselineTop && baselineTop.agentId !== top.arm.agentId && baselineAdj?.avoidedByArena) {
          advisories.push({
            code: 'arena_avoid_role_rerouted',
            severity: 'info',
            fromAgentId: baselineTop.agentId,
            toAgentId: top.arm.agentId,
            role: cleanRole,
            message: `模型能力卡提示 ${baselineTop.agentId} 在 ${cleanRole} 角色表现较弱，统一决策内核已自动优选 ${top.arm.agentId}。`
          })
        }
      }
    }
  }

  const trustedAgentOnRoster = trustedRule
    ? (roster || []).find(
        (a) =>
          a &&
          a.id === trustedRule.agentId &&
          a.available !== false &&
          !a.depleted &&
          !a.disabledByPolicy &&
          !isExcludedAgent(a) &&
          !(recentInfraFailures && recentInfraFailures[a.id])
      ) || null
    : null
  const p1TrustedActive = Boolean(trustedRule && trustedAgentOnRoster)

  // P2-4: Distinguish explicit non-lowConfidence confirmation requests (e.g. SystemOne `needs_confirm >= 0.65`)
  // from confirmations triggered solely by pre-calibration lowConfidence so calibration can both tighten AND relax consistently.
  const explicitModelConfirm = Boolean(
    (decision?.needsConfirmProb !== null &&
      decision?.needsConfirmProb !== undefined &&
      Number.isFinite(Number(decision.needsConfirmProb)) &&
      Number(decision.needsConfirmProb) >= 0.65) ||
      (decision?.shouldAskConfirm === true && decision?.lowConfidence === false && features?.riskLevel !== 'high')
  )

  let effectiveDecision
  if (p1TrustedActive && isLocalEngine) {
    const trustedCost = getAgentCostProfile(trustedAgentOnRoster.id)
    const trustedRef = {
      agentId: trustedAgentOnRoster.id,
      vendor: trustedAgentOnRoster.vendor || trustedRule.vendor || '',
      model: trustedRule.model || trustedAgentOnRoster.model || '',
      effort: trustedRule.effort || decision?.chosen?.effort || 'auto',
      context: trustedRule.context || decision?.chosen?.context || 'auto',
      costTier: trustedCost?.tier || 'standard',
      unitCost: trustedCost?.unitCost ?? null
    }
    // P2-10: Human locking determines routing priority, NEVER fabricates, floors, or misattributes prediction confidence!
    // Preserve genuine prediction confidence ONLY when the underlying decision model also predicted the trusted agent;
    // otherwise keep `null` so another agent's prediction confidence never pollutes calibration.
    const decisionMatchesTrusted =
      Boolean(decision?.chosen?.agentId) &&
      String(decision.chosen.agentId).trim().toLowerCase() === String(trustedAgentOnRoster.id).trim().toLowerCase()
    const rawConf = decisionMatchesTrusted
      ? extractFiniteConfidence(decision?.rawConfidence) ?? extractFiniteConfidence(decision?.confidence)
      : null
    const armTemp = effectiveCalibration ? resolveCalibrationTemperature(effectiveCalibration, trustedRef) : 1.0
    const calibratedConf =
      rawConf !== null
        ? armTemp !== 1.0
          ? Number(scaleConfidenceByTemperature(rawConf, armTemp).toFixed(4))
          : rawConf
        : null
    const nextLowConf =
      armTemp !== 1.0 && calibratedConf !== null
        ? calibratedConf < Number(livePolicy?.decisionConfidenceThreshold || 0.72)
        : false
    effectiveDecision = {
      ...(decision || {}),
      engine: decision?.engine || 'local-bandit',
      chosen: trustedRef,
      confidence: calibratedConf,
      rawConfidence: rawConf,
      calibrationTemperature: armTemp,
      lowConfidence: nextLowConf,
      shouldAskConfirm: Boolean(explicitModelConfirm || nextLowConf || features?.riskLevel === 'high'),
      p1TrustedLocked: true,
      budgetRouting: budgetDecision
    }
  } else if (!p1TrustedActive && evidenceRerankApplied && unifiedChosen) {
    // P2-5 + P2-9a: Start from genuine uncalibrated raw confidence of the active engine ONLY
    // (never fall back to budgetDecision when budget routing is disabled, and never fabricate 0.72 when null!)
    const rawConf = effectiveUtilityRaw
      ? extractFiniteConfidence(budgetDecision?.rawConfidence) ??
        extractFiniteConfidence(decision?.rawConfidence) ??
        extractFiniteConfidence(decision?.confidence)
      : extractFiniteConfidence(decision?.rawConfidence) ?? extractFiniteConfidence(decision?.confidence)
    const armTemp = effectiveCalibration
      ? resolveCalibrationTemperature(effectiveCalibration, unifiedChosen)
      : 1.0
    const calibratedConf =
      rawConf !== null
        ? armTemp !== 1.0
          ? Number(scaleConfidenceByTemperature(rawConf, armTemp).toFixed(4))
          : rawConf
        : null
    const threshold = Number(livePolicy?.decisionConfidenceThreshold || 0.72)
    const nextLowConf = calibratedConf !== null ? calibratedConf < threshold : Boolean(decision?.lowConfidence)
    effectiveDecision = {
      ...(decision || {}),
      engine: 'unified-decision-kernel',
      chosen: {
        agentId: unifiedChosen.agentId,
        vendor: unifiedChosen.vendor,
        model: unifiedChosen.model,
        effort: unifiedChosen.effort || decision?.chosen?.effort || 'auto',
        context: decision?.chosen?.context || 'auto',
        costTier: unifiedChosen.costTier || decision?.chosen?.costTier || 'standard',
        unitCost: unifiedChosen.effectiveCost ?? decision?.chosen?.unitCost ?? null
      },
      confidence: calibratedConf,
      rawConfidence: rawConf,
      calibrationTemperature: armTemp,
      lowConfidence: nextLowConf,
      shouldAskConfirm: Boolean(explicitModelConfirm || nextLowConf || features?.riskLevel === 'high'),
      budgetRouting: budgetDecision
    }
  } else if (effectiveUtilityRaw && budgetDecision?.chosen && isLocalEngine) {
    const budgetRawConf = extractFiniteConfidence(budgetDecision.rawConfidence) ?? extractFiniteConfidence(budgetDecision.confidence)
    const budgetConf = extractFiniteConfidence(budgetDecision.confidence)
    effectiveDecision = {
      ...(decision || {}),
      engine: 'jev-budget-router',
      chosen: {
        agentId: budgetDecision.chosen.agentId,
        vendor: budgetDecision.chosen.vendor,
        model: budgetDecision.chosen.model,
        effort: budgetDecision.chosen.effort,
        context: decision?.chosen?.context || 'auto',
        costTier: budgetDecision.chosen.costTier,
        unitCost: budgetDecision.chosen.effectiveCost
      },
      confidence: budgetConf,
      rawConfidence: budgetRawConf,
      calibrationTemperature: budgetDecision.calibrationTemperature ?? 1.0,
      lowConfidence: budgetDecision.lowConfidence,
      shouldAskConfirm: Boolean(explicitModelConfirm || budgetDecision.lowConfidence || features?.riskLevel === 'high'),
      budgetRouting: budgetDecision
    }
  } else if (decision) {
    const chosenRef = decision.chosen || null
    const armTemp = effectiveCalibration && chosenRef ? resolveCalibrationTemperature(effectiveCalibration, chosenRef) : 1.0
    const rawConf = extractFiniteConfidence(decision.rawConfidence) ?? extractFiniteConfidence(decision.confidence)
    const calibratedConf =
      rawConf !== null
        ? armTemp !== 1.0
          ? Number(scaleConfidenceByTemperature(rawConf, armTemp).toFixed(4))
          : rawConf
        : null
    const threshold = Number(livePolicy?.decisionConfidenceThreshold || 0.72)
    const nextLowConf =
      calibratedConf !== null && armTemp !== 1.0 ? calibratedConf < threshold : Boolean(decision.lowConfidence)
    // P2-4: Recompute shouldAskConfirm cleanly after calibration (allowing T<1 to relax low-conf-only flags while preserving explicit model confirmations!)
    const nextShouldAskConfirm =
      calibratedConf !== null && armTemp !== 1.0
        ? Boolean(explicitModelConfirm || nextLowConf || features?.riskLevel === 'high')
        : Boolean(decision.shouldAskConfirm)
    effectiveDecision = {
      ...decision,
      confidence: calibratedConf,
      rawConfidence: rawConf,
      calibrationTemperature: armTemp,
      lowConfidence: nextLowConf,
      shouldAskConfirm: nextShouldAskConfirm,
      budgetRouting: budgetDecision
    }
  } else {
    effectiveDecision = decision
  }

  // P1-3 final automated guard: never allow automated routing to emit a dismissed/deprecated model (including agent.model default)!
  if (!p1TrustedActive && effectiveDecision?.chosen?.agentId && ineligibleModelKeys.size > 0) {
    const rosterEntry = (roster || []).find((a) => a && a.id === effectiveDecision.chosen.agentId)
    const effectiveModel = String(effectiveDecision.chosen.model || rosterEntry?.model || '').trim()
    if (effectiveModel && ineligibleModelKeys.has(`${String(effectiveDecision.chosen.agentId).trim().toLowerCase()}:${effectiveModel.toLowerCase()}`)) {
      const rosterModelEligible =
        rosterEntry?.model && !ineligibleModelKeys.has(`${rosterEntry.id.toLowerCase()}:${String(rosterEntry.model).toLowerCase()}`)
      if (rosterModelEligible) {
        effectiveDecision = {
          ...effectiveDecision,
          chosen: {
            ...effectiveDecision.chosen,
            model: rosterEntry.model
          }
        }
      } else {
        effectiveDecision = {
          ...effectiveDecision,
          chosen: null,
          lowConfidence: true,
          shouldAskConfirm: true,
          fallbackReason: 'catalog_model_ineligible'
        }
      }
    }
  }

  return {
    decisionId,
    decision: effectiveDecision,
    learnedRec,
    budgetDecision,
    utilityCfg,
    advisories,
    evidenceMeta: {
      version: DECISION_KERNEL_VERSION,
      tier1Count: evidenceSnapshot.tier1Count,
      hasCalibration: Boolean(effectiveCalibration && Object.keys(effectiveCalibration).length > 0),
      evidenceRerankApplied,
      p1TrustedLocked: Boolean(trustedRule)
    }
  }
}

/**
 * Layer C: Unified Feedback Bus (`recordDecisionOutcome`).
 * Normalizes real verified outcomes, Warm-Start benchmark outcomes, pair review outcomes,
 * and 5-Gate verdicts through one consistent entrypoint.
 */
export function recordDecisionOutcome(
  outcome = {},
  {
    ledgerPath = DEFAULT_EXPERIENCE_PATH,
    pairLedgerPath = DEFAULT_PAIR_EXPERIENCE_PATH
  } = {}
) {
  if (!outcome || typeof outcome !== 'object') return { ok: false, error: 'invalid_outcome' }
  const kind = String(outcome.kind || 'dispatch').trim().toLowerCase()

  if (kind === 'pair') {
    return recordPairExperience(outcome, { pairLedgerPath })
  }

  if (kind === 'dispatch' || kind === 'warmstart' || kind === 'arena' || kind === 'probe') {
    const evidenceTier =
      outcome.evidenceTier ||
      (kind === 'warmstart' || kind === 'arena' ? 'warmstart_benchmark' : 'real_verified')
    return recordRoutingExperience(
      {
        ...outcome,
        evidenceTier
      },
      { ledgerPath }
    )
  }

  // Gate / DET audit outcomes return structured telemetry summary without polluting model capability posteriors
  return {
    ok: true,
    kind,
    recordedAt: Number(outcome.ts) || Date.now(),
    gateId: outcome.gateId || null,
    verdict: outcome.verdict || null
  }
}

/**
 * Layer C: Unified Self-Calibration Loop (`runUnifiedSelfCalibration`).
 * Evaluates in one pass:
 *   1. Router ECE / Brier calibration + `calibrationTemperatures` policy proposal (human-gated)
 *   2. 5-Gate threshold calibration (when `judgeRecords` are provided)
 *   3. FuguNano shadow-mode agreement telemetry
 */
export function runUnifiedSelfCalibration({
  entries = [],
  judgeRecords = [],
  numBins = 10,
  minArmSamples = 10,
  eceDriftThreshold = 0.08
} = {}) {
  const calInput = []
  let excludedWithoutConfidenceCount = 0
  let excludedMismatchedAgentCount = 0
  for (const e of Array.isArray(entries) ? entries : []) {
    if (!e || !e.agentId || !e.verifierStatus || e.verifierStatus === 'pending') continue
    // P2-9b: Never attribute an overridden or mismatched executed agent's outcome to another agent's prediction!
    const predictedAgent = String(e.decisionScore?.chosenAgentId || '').trim().toLowerCase()
    const executedAgent = String(e.agentId || '').trim().toLowerCase()
    if (e.userOverrode === true || (predictedAgent && predictedAgent !== executedAgent)) {
      excludedMismatchedAgentCount += 1
      continue
    }
    // P2-9: Never fabricate prediction-time confidence from observed outcomes!
    // Exclude records lacking a genuine finite [0, 1] prediction-time confidence and report their count.
    const rawConf = e.decisionScore?.rawConfidence ?? e.decisionScore?.confidence
    const conf = typeof rawConf === 'number' || (typeof rawConf === 'string' && rawConf.trim() !== '') ? Number(rawConf) : NaN
    if (!Number.isFinite(conf) || conf < 0 || conf > 1) {
      excludedWithoutConfidenceCount += 1
      continue
    }
    calInput.push({
      agentId: e.agentId,
      model: e.model || '',
      effort: e.effort || 'auto',
      confidence: conf,
      verifiedPass: e.verifierStatus === 'verified_pass' || e.verifierStatus === 'repaired_pass',
      approved: e.verifierStatus === 'verified_pass'
    })
  }

  const routerCalibration = computeRouterCalibration(calInput, { numBins, minArmSamples, eceDriftThreshold })
  const policyProposal = buildCalibrationPolicyProposal(calInput, { numBins, minArmSamples, eceDriftThreshold })
  const shadowTelemetry = computeShadowTelemetry(entries)

  const gateCalibrations = Object.create(null)
  const gates = ['contextReadiness', 'guard', 'supervision', 'grounding', 'memoryGate']
  for (const g of gates) {
    const recs = (Array.isArray(judgeRecords) ? judgeRecords : []).filter((r) => r && r.gate === g)
    if (recs.length > 0) {
      gateCalibrations[g] = calibrateGateThresholds(recs, { gate: g })
    }
  }

  const markdown = [
    `## 🎛️ Conductor Unified Decision Self-Calibration (${DECISION_KERNEL_VERSION})`,
    `- **样本统计**：有效决策样本 ${calInput.length} 条（剔除无预测置信度 ${excludedWithoutConfidenceCount} 条 / 剔除改派或预测不一致 ${excludedMismatchedAgentCount} 条） | 全局 ECE \`${routerCalibration.ece.toFixed(4)}\` | Brier \`${routerCalibration.brierScore.toFixed(4)}\` | 漂移臂数 ${routerCalibration.driftAlerts.length}`,
    '',
    formatCalibrationReportMarkdown(routerCalibration),
    ...(policyProposal?.markdown ? ['', policyProposal.markdown] : [])
  ].join('\n')

  return {
    ok: true,
    version: DECISION_KERNEL_VERSION,
    evaluatedAt: Date.now(),
    sampleCount: calInput.length,
    excludedWithoutConfidenceCount,
    excludedMismatchedAgentCount,
    routerCalibration,
    policyProposal,
    shadowTelemetry,
    gateCalibrations,
    markdown
  }
}
