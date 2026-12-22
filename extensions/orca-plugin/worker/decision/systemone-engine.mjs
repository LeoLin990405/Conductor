/**
 * systemone-engine.mjs — Unified SystemOne Routing & 5-Gate Decision Harness
 *
 * Consolidates:
 *   - Pluggable Sakana-Fugu / NVIDIA Nemotron 3.5 Decision Adapter (`local-bandit`, `nemotron-api`, `local-http`)
 *   - Freehand × SystemOne 4-State Decision Harness (Gate 0 `contextReadiness` + Gates 1–4)
 *
 * Security & Honesty invariants:
 * - API keys are read ONLY from environment variables (`DECISION_MODEL_API_KEY`,
 *   `NVIDIA_API_KEY`, `OPENROUTER_API_KEY`) — never stored in policy files or logged.
 * - Strict fail-open on routing (`local-bandit` fallback with explicit `fallbackReason`),
 *   and asymmetric fail-closed on Pre-Dispatch Guard in ENFORCE mode.
 * - Never selects a depleted, unavailable, or hallucinated agent ID.
 * - 4-State Contract (never conflates uncertain or transport error with probability 0):
 *   PASS | FAIL | INCONCLUSIVE | ERROR (plus SKIPPED when gate is off or SystemOne inactive).
 */

import {
  FUGUNANO_ROLE_PRIORS,
  summarizeComboStats
} from './fugunano-learner.mjs'

// ═══════════════════════════════════════════════════════════════════════════════
// Part 1: Pluggable Decision Model & SystemOne Routing Engine
// ═══════════════════════════════════════════════════════════════════════════════

export const VALID_DECISION_BACKENDS = Object.freeze(['local-bandit', 'nemotron-api', 'local-http'])
export const DEFAULT_DECISION_BACKEND = 'local-bandit'
export const DEFAULT_DECISION_MODEL = 'nvidia/nemotron-3.5-decision-8b'
export const DEFAULT_SYSTEMONE_MODEL = 'nvidia/NVIDIA-Nemotron-3.5-Decision-8B-BF16'
export const DEFAULT_LOCAL_DECISION_URL = 'http://127.0.0.1:8094/v1/decide'
export const DEFAULT_LOCAL_SYSTEMONE_URL = 'http://127.0.0.1:8094/v1/systemone'
export const DEFAULT_OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions'
export const DEFAULT_CONFIDENCE_THRESHOLD = 0.72

export function isSystemOneEndpoint(url = '') {
  return /\/systemone(?:\/?$|\?)/i.test(String(url || '').trim())
}

function resolveDecisionApiKey(env = process.env) {
  return (
    env?.DECISION_MODEL_API_KEY ||
    env?.NVIDIA_API_KEY ||
    env?.OPENROUTER_API_KEY ||
    ''
  )
}

function normalizeSystemOneModel(rawModel) {
  const cleanModel = sanitizeDecisionModel(rawModel, DEFAULT_SYSTEMONE_MODEL)
  return cleanModel.toLowerCase() === DEFAULT_DECISION_MODEL.toLowerCase()
    ? DEFAULT_SYSTEMONE_MODEL
    : cleanModel
}

function filterUsableRoster(roster, role, excludeVendors = []) {
  const cleanRole = String(role || '').trim().toLowerCase()
  const excludedSet = new Set(
    (excludeVendors || []).map((v) => String(v || '').trim().toLowerCase()).filter(Boolean)
  )
  return (roster || []).filter((a) => {
    if (!a || !a.id || !a.available || a.depleted) return false
    if (a.cloudOnly && cleanRole !== 'research') return false
    if (excludedSet.has(String(a.vendor || '').trim().toLowerCase())) return false
    return true
  })
}

/**
 * Build a strict NVIDIA Nemotron-3.5-Decision-8B System One request payload
 * (`POST /v1/systemone`) with zero extra top-level keys (`extra="forbid"`).
 * Evaluates candidate agent routing, effort, context budget, and human-confirm gate
 * in a single bidirectional forward pass.
 */
export function buildSystemOneDecisionRequest({
  model = DEFAULT_SYSTEMONE_MODEL,
  role = 'implement',
  repo = '',
  features = {},
  usable = [],
  memfwHints = [],
  bandit = null
} = {}) {
  const effectiveModel = normalizeSystemOneModel(model)
  const posteriorById = new Map((bandit?.probabilities || []).map((p) => [p.agentId, p.probability]))
  const agentCriteria = {}
  const candidateSummary = []

  for (const a of (usable || []).slice(0, 26)) {
    const cost = getAgentCostProfile(a.id)
    const rem = a.remainingPct !== null && a.remainingPct !== undefined ? `${a.remainingPct}%` : 'unknown'
    const post = posteriorById.has(a.id) ? `${Math.round(posteriorById.get(a.id) * 100)}%` : 'n/a'
    const roleMatch = Array.isArray(a.roles) && a.roles.includes(role) ? 'native-role' : 'general'
    agentCriteria[a.id] = `${a.label || a.id} (${a.vendor || 'vendor'}, ${cost.tier} cost=${cost.unitCost}, quota=${rem}, ${roleMatch}, prior=${post})`
    candidateSummary.push({
      id: a.id,
      vendor: a.vendor || '',
      costTier: cost.tier,
      unitCost: cost.unitCost,
      remainingPct: a.remainingPct ?? null,
      roles: Array.isArray(a.roles) ? a.roles.slice(0, 5) : []
    })
  }

  return {
    model: effectiveModel,
    state: {
      role: String(role || 'implement'),
      repo: String(repo || ''),
      features: {
        taskKind: features?.taskKind || 'general',
        scopeSize: features?.scopeSize || 'medium',
        languages: Array.isArray(features?.languages) ? features.languages.slice(0, 4) : [],
        needsCrossFile: Boolean(features?.needsCrossFile),
        riskLevel: features?.riskLevel || 'medium'
      },
      memfwHints: (memfwHints || []).slice(0, 3).map((h) => String(h?.title || h || '').slice(0, 100)).filter(Boolean),
      fuguPosterior: Object.fromEntries(
        (bandit?.probabilities || []).slice(0, 6).map((p) => [p.agentId, Number(p.probability.toFixed(3))])
      ),
      candidates: candidateSummary
    },
    questions: {
      agent: {
        type: 'choice',
        instructions:
          'Choose the best specialist coding agent for this role and task, balancing capability, API cost efficiency (prefer economy tier for small/low-risk chores and flagship only for complex/high-risk architecture or debugging), remaining quota margin, and historical verifier posterior.',
        criteria: agentCriteria
      },
      effort: {
        type: 'choice',
        instructions: 'Choose the appropriate reasoning effort for this task scope and risk.',
        criteria: {
          low: 'Small chores, file moves, docs, or simple localized edits',
          medium: 'Standard feature implementation, unit tests, bug fixes, or routine review',
          high: 'Complex architecture design, cross-file refactoring, or hard debugging'
        }
      },
      context: {
        type: 'choice',
        instructions: 'Choose the appropriate context window budget for this task.',
        criteria: {
          compact: 'Small localized task requiring minimal repository history',
          standard: 'Normal single-module implementation or review',
          large: 'Cross-file, multi-module, or architecture-level task needing wide context'
        }
      },
      needs_confirm: {
        type: 'noul',
        instructions:
          'Should a human confirm this worker dispatch before execution due to high risk, destructive changes, or routing ambiguity?'
      }
    }
  }
}

/**
 * Relative API unit-cost & pricing tier profiles across the 13-agent roster:
 * - `free` (0): local self-hosted inference (e.g. local Qwen4-35B)
 * - `economy` (1–2): high-value domestic / lightweight APIs & plans (GLM, MiniMax, Doubao 2.2, Qwen, DeepSeek, MiMo, Step-5)
 * - `standard` (3–4): mid-tier balanced global models (Grok, Antigravity, Codex default)
 * - `flagship` (6): premium flagship models (Claude Opus/Fable, Codex high) — reserved for high-complexity/high-risk work
 */
export const AGENT_COST_PROFILES = Object.freeze({
  'local-qwen': { tier: 'free', unitCost: 0, label: '本地免费' },
  'glm-53': { tier: 'economy', unitCost: 1, label: '国产经济档' },
  'minimax-m3': { tier: 'economy', unitCost: 1, label: '国产经济档' },
  'mimo-code': { tier: 'economy', unitCost: 1, label: '国产经济档' },
  'doubao-21': { tier: 'economy', unitCost: 1.2, label: '国产经济档' },
  'qwen-code': { tier: 'economy', unitCost: 1.2, label: '国产经济档' },
  dsh: { tier: 'economy', unitCost: 1.5, label: '国产经济档' },
  'kimi-k31': { tier: 'economy', unitCost: 1.8, label: '国产经济档' },
  'step-5': { tier: 'economy', unitCost: 2, label: '国产主力档' },
  grok: { tier: 'standard', unitCost: 3, label: '均衡档' },
  antigravity: { tier: 'standard', unitCost: 3, label: '均衡档' },
  cursor: { tier: 'standard', unitCost: 3.5, label: '均衡档' },
  codex: { tier: 'standard', unitCost: 4, label: '中高端档' },
  claude: { tier: 'flagship', unitCost: 6, label: '旗舰高价档' }
})

export function getAgentCostProfile(agentId = '') {
  const key = String(agentId || '').trim().toLowerCase()
  return AGENT_COST_PROFILES[key] || { tier: 'standard', unitCost: 3, label: '均衡档' }
}

/**
 * Training-free task-feature affinity table (Sakana-Fugu style lightweight prior):
 * biases each agent slightly toward task kinds where its native toolchain excels.
 */
const TASK_KIND_AFFINITY = Object.freeze({
  ui: { claude: 4, codex: 3, cursor: 3, 'step-5': 3, 'glm-53': 3, 'minimax-m3': 2 },
  backend: { codex: 4, claude: 4, dsh: 4, 'step-5': 3, 'glm-53': 3, 'minimax-m3': 3 },
  refactor: { claude: 5, codex: 4, 'step-5': 4, 'glm-53': 3 },
  test: { codex: 5, 'glm-53': 4, 'minimax-m3': 4, dsh: 3, claude: 3 },
  debug: { codex: 5, dsh: 4, 'glm-53': 3, claude: 3 },
  docs: { 'glm-53': 4, 'minimax-m3': 4, 'doubao-21': 4, 'kimi-k31': 4, grok: 3, claude: 2 },
  ops: { 'glm-53': 4, 'minimax-m3': 4, dsh: 4, codex: 4, 'qwen-code': 3, claude: 2 },
  research: { grok: 5, 'doubao-21': 4, 'step-5': 4, 'glm-53': 3, claude: 3 },
  general: { 'glm-53': 3, 'minimax-m3': 3, codex: 2, claude: 2 }
})

export function sanitizeDecisionBackend(raw, fallback = DEFAULT_DECISION_BACKEND) {
  const s = String(raw || '').trim().toLowerCase()
  return VALID_DECISION_BACKENDS.includes(s) ? s : fallback
}

export function sanitizeDecisionEndpoint(raw) {
  const s = String(raw || '').trim()
  if (!s) return ''
  try {
    const u = new URL(s)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return ''
    return u.toString().slice(0, 240)
  } catch {
    return ''
  }
}

export function sanitizeDecisionModel(raw, fallback = DEFAULT_DECISION_MODEL) {
  const s = String(raw || '').trim()
  if (!s) return fallback
  return /^[a-zA-Z0-9._:/-]{2,96}$/.test(s) ? s : fallback
}

export function sanitizeConfidenceThreshold(raw, fallback = DEFAULT_CONFIDENCE_THRESHOLD) {
  const n = Number(raw)
  if (!Number.isFinite(n)) return fallback
  return Math.max(0.4, Math.min(0.95, Number(n.toFixed(2))))
}

function softmax(items, temperature = 12) {
  if (!items.length) return []
  const maxVal = Math.max(...items.map((x) => x.rawScore))
  const exps = items.map((x) => Math.exp((x.rawScore - maxVal) / Math.max(1, temperature)))
  const sum = exps.reduce((a, b) => a + b, 0) || 1
  return items.map((x, idx) => ({
    ...x,
    probability: Number((exps[idx] / sum).toFixed(4))
  }))
}

/**
 * Local Contextual Bandit Decision Engine (< 2ms pure CPU).
 * Combines:
 *   1. FuguNano static role prior + taskKind affinity
 *   2. Decayed verifier posterior (repo + taskKind weighted)
 *   3. Bounded UCB exploration bonus (only for under-sampled healthy agents)
 *   4. CodexBar quota headroom margin + memfw recalled rule boost
 * Returns calibrated option probabilities + explicit confidence score.
 */
export function scoreWithLocalBandit({
  role = 'implement',
  repo = '',
  features = {},
  roster = [],
  entries = [],
  trustedRule = null,
  memfwHints = [],
  excludeVendors = [],
  recentVendors = [],
  recentInfraFailures = null,
  now = Date.now(),
  confidenceThreshold = DEFAULT_CONFIDENCE_THRESHOLD
} = {}) {
  const t0 = Date.now()
  const cleanRole = String(role || 'implement').trim().toLowerCase()
  const taskKind = String(features?.taskKind || 'general').toLowerCase()
  const scopeSize = String(features?.scopeSize || 'medium').toLowerCase()
  const riskLevel = String(features?.riskLevel || 'medium').toLowerCase()
  const effortHint = String(features?.effort || 'auto').toLowerCase()
  const usable = filterUsableRoster(roster, cleanRole, excludeVendors)

  if (usable.length === 0) {
    return {
      engine: 'local-bandit',
      chosen: null,
      probabilities: [],
      confidence: 0,
      lowConfidence: true,
      shouldAskConfirm: true,
      latencyMs: Date.now() - t0,
      fallbackReason: 'no_usable_agents'
    }
  }

  const rankedStats = summarizeComboStats(entries, {
    role: cleanRole,
    repo,
    taskKind,
    now
  })
  const bestStatByAgent = new Map()
  let totalRoleRuns = 0
  for (const s of rankedStats) {
    totalRoleRuns += s.runs || 0
    if (!bestStatByAgent.has(s.agentId)) {
      bestStatByAgent.set(s.agentId, s)
    }
  }

  // Parse structured `[FuguNano 编排规则] <scope>/<role>: <agentId>` memories from memfwHints
  // so general architectural docs mentioning "claude" or "codex" don't cause false-positive boosts.
  const cleanRepoLower = String(repo || '').trim().toLowerCase()
  const memfwRuleBoostByAgent = new Map()
  for (const h of memfwHints || []) {
    const title = String(h?.title || '').trim()
    const m = title.match(/\[FuguNano\s*编排规则\]\s*([^/\s:]+)\/([a-z]+)\s*[:：]\s*([a-zA-Z0-9._-]+)/i)
    if (!m) continue
    const hintScope = m[1].trim().toLowerCase()
    const hintRole = m[2].trim().toLowerCase()
    const hintAgent = m[3].trim().toLowerCase()
    if (hintRole !== cleanRole) continue
    if (hintScope === 'global' || hintScope === '*' || (cleanRepoLower && hintScope === cleanRepoLower)) {
      const weight = hintScope === cleanRepoLower ? 7.5 : 5.0
      memfwRuleBoostByAgent.set(hintAgent, Math.max(memfwRuleBoostByAgent.get(hintAgent) || 0, weight))
    }
  }

  // Determine task complexity tier & whether an abundant economy pool is available
  const isLowComplexity =
    effortHint === 'low' ||
    scopeSize === 'small' ||
    (riskLevel === 'low' && ['docs', 'ops', 'general'].includes(taskKind) && cleanRole !== 'architect' && cleanRole !== 'review')
  const isHighComplexity =
    !isLowComplexity &&
    (cleanRole === 'architect' ||
      cleanRole === 'review' ||
      riskLevel === 'high' ||
      scopeSize === 'large' ||
      ['high', 'xhigh', 'max', 'ultra'].includes(effortHint))
  const hasHighQuotaEconomy = usable.some((a) => {
    const cp = getAgentCostProfile(a.id)
    const pct = a.remainingPct !== null && a.remainingPct !== undefined ? Number(a.remainingPct) : 65
    return (cp.tier === 'free' || cp.tier === 'economy') && pct >= 80
  })

  // Short-term infra cooldown (10 min): any agent that recently hit an infra_error (e.g. missing
  // headless adapter, cyber_policy, auth/rate-limit) is heavily penalized so it cannot loop 10x.
  const INFRA_COOLDOWN_MS = 10 * 60 * 1000
  const recentInfraFailCount = new Map()
  for (const e of entries || []) {
    if (!e || e.ok !== false || e.failureKind !== 'infra_error') continue
    const ts = Number(e.ts || 0)
    if (ts > 0 && now - ts <= INFRA_COOLDOWN_MS) {
      const aid = String(e.agentId || '').trim().toLowerCase()
      if (aid) recentInfraFailCount.set(aid, (recentInfraFailCount.get(aid) || 0) + 1)
    }
  }
  if (recentInfraFailures && typeof recentInfraFailures === 'object') {
    const iter = recentInfraFailures instanceof Map ? recentInfraFailures.entries() : Object.entries(recentInfraFailures)
    for (const [k, v] of iter) {
      const aid = String(k || '').trim().toLowerCase()
      const cnt = typeof v === 'number' ? v : Number(v?.count || 0)
      if (aid && cnt > 0) recentInfraFailCount.set(aid, (recentInfraFailCount.get(aid) || 0) + cnt)
    }
  }

  // Count sliding-window vendor share across recent steps (last 6) so interleaved
  // Claude -> Codex -> Claude -> Codex ping-pong STILL triggers flagship cooldown!
  const recentWindow = Array.isArray(recentVendors) ? recentVendors.slice(-6) : []
  const windowVendorCount = (vendor) => {
    const v = String(vendor || '').trim().toLowerCase()
    if (!v || recentWindow.length === 0) return 0
    return recentWindow.filter((x) => String(x || '').trim().toLowerCase() === v).length
  }

  const scored = usable.map((a) => {
    const costProf = getAgentCostProfile(a.id)
    const rolePrior = FUGUNANO_ROLE_PRIORS[cleanRole]?.[a.id] || 0
    const kindAffinity = TASK_KIND_AFFINITY[taskKind]?.[a.id] || 0
    const stat = bestStatByAgent.get(a.id) || null
    const posteriorScore = stat ? stat.posterior * 32 : 14 // neutral beta prior for unseen agents
    const verifiedBonus = stat ? Math.min(10, stat.verifiedRuns * 3.5) : 0
    const taskMatchBonus = stat && stat.taskKindMatches > 0 ? 4 : 0
    const trustedBoost = trustedRule && trustedRule.agentId === a.id ? 14 : 0
    const memfwBoost = memfwRuleBoostByAgent.get(a.id.toLowerCase()) || 0
    const quotaPct = a.remainingPct !== null && a.remainingPct !== undefined ? Number(a.remainingPct) : 65
    // Stronger quota headroom signal (0..12) so 100%-quota domestic pools naturally offload busy flagships
    const quotaMargin = (Math.max(0, Math.min(100, quotaPct)) / 100) * 12
    // Cost × Complexity alignment: reserve flagship (Claude Opus) for genuinely high-complexity work;
    // steer low/medium routine work to high-value domestic economy / balanced models.
    let costScore = 0
    if (isLowComplexity) {
      if (costProf.tier === 'free' || costProf.tier === 'economy') costScore = 20
      else if (costProf.tier === 'standard') costScore = 6
      else if (costProf.tier === 'flagship') costScore = -24
    } else if (!isHighComplexity) {
      // Medium routine task
      if (costProf.tier === 'economy') costScore = 13
      else if (costProf.tier === 'standard') costScore = 6
      else if (costProf.tier === 'flagship') costScore = -8
    } else {
      // High complexity: reward healthy flagship models rather than letting economy UCB crowd them out
      if (costProf.tier === 'flagship') {
        if (quotaPct >= 50) costScore = 8
        else if (quotaPct < 30 && hasHighQuotaEconomy) costScore = -6
      }
    }
    if (costProf.tier === 'flagship' && quotaPct < 75 && hasHighQuotaEconomy && !isHighComplexity) {
      costScore -= 6
    }

    // Sliding-window vendor cooldown applies across ALL tiers (including economy/free) so no single
    // vendor (flagship or economy) can monopolize consecutive or parallel swarm dispatches
    const vWindowHits = windowVendorCount(a.vendor)
    const streakPenalty =
      vWindowHits >= 2
        ? costProf.tier === 'flagship'
          ? -(vWindowHits >= 3 ? 18 : 10)
          : -(vWindowHits >= 3 ? 16 : 9)
        : 0

    // Bounded UCB exploration bonus: give zero-sample high-quota domestic economy models a real chance
    // to accumulate verified runs instead of being permanently overshadowed by a flagship's history.
    const infraCooldownHits = recentInfraFailCount.get(String(a.id || '').toLowerCase()) || 0
    const infraCooldownPenalty = infraCooldownHits > 0 ? -(32 + Math.min(20, (infraCooldownHits - 1) * 10)) : 0
    const agentRuns = stat ? stat.runs : 0
    let ucbBonus =
      infraCooldownHits > 0
        ? 0
        : totalRoleRuns >= 3
          ? Math.min(4.5, 2.2 * Math.sqrt(Math.log(totalRoleRuns + 1) / (agentRuns + 1)))
          : 0
    if (infraCooldownHits === 0 && agentRuns === 0 && (costProf.tier === 'economy' || costProf.tier === 'free') && quotaPct >= 85) {
      ucbBonus += isHighComplexity ? 3.5 : 8.5
    }
    // Prefer high-context models slightly for large multi-file tasks
    const largeScopeBonus =
      isHighComplexity && scopeSize === 'large' && ['claude', 'step-5', 'codex'].includes(a.id) ? 3 : 0

    const rawScore =
      rolePrior +
      kindAffinity +
      posteriorScore +
      verifiedBonus +
      taskMatchBonus +
      trustedBoost +
      memfwBoost +
      quotaMargin +
      costScore +
      streakPenalty +
      ucbBonus +
      largeScopeBonus +
      infraCooldownPenalty

    // Cap flagship model tier on low/medium complexity so Claude never defaults to Opus for routine tasks
    let pickedModel = (trustedRule?.agentId === a.id && trustedRule.model) || stat?.model || ''
    if (a.id === 'claude' && !isHighComplexity && (!pickedModel || /opus|fable/i.test(pickedModel))) {
      pickedModel = 'sonnet'
    }

    return {
      agentId: a.id,
      label: a.label || a.id,
      vendor: a.vendor || '',
      costTier: costProf.tier,
      costLabel: costProf.label,
      unitCost: costProf.unitCost,
      model: pickedModel,
      effort:
        (trustedRule?.agentId === a.id && trustedRule.effort && trustedRule.effort !== 'auto'
          ? trustedRule.effort
          : stat?.effort && stat.effort !== 'auto' && isHighComplexity
            ? stat.effort
            : isLowComplexity
              ? 'low'
              : isHighComplexity && scopeSize === 'large'
                ? 'high'
                : 'auto'),
      context:
        (trustedRule?.agentId === a.id && trustedRule.context && trustedRule.context !== 'auto'
          ? trustedRule.context
          : stat?.context && stat.context !== 'auto' && isHighComplexity
            ? stat.context
            : isHighComplexity && scopeSize === 'large'
              ? 'large'
              : 'auto'),
      rawScore: Number(rawScore.toFixed(2)),
      verifiedRuns: stat?.verifiedRuns || 0,
      memfwBacked: memfwBoost > 0
    }
  })

  const probs = softmax(scored, 10).sort((a, b) => b.probability - a.probability || b.rawScore - a.rawScore)
  const top = probs[0]
  const runnerUp = probs[1] || null
  // Calibrated confidence combines Top-1 probability margin + verified evidence support
  const margin = runnerUp ? Math.max(0, top.probability - runnerUp.probability) : 0.45
  const evidenceSupport = Math.min(0.28, (top.verifiedRuns || 0) * 0.08 + (trustedRule?.agentId === top.agentId ? 0.2 : 0))
  const confidence = Number(Math.max(0.15, Math.min(0.98, top.probability * 0.65 + margin * 0.55 + evidenceSupport)).toFixed(3))
  const lowConfidence = confidence < confidenceThreshold
  const highRisk = features?.riskLevel === 'high'

  return {
    engine: 'local-bandit',
    chosen: top,
    probabilities: probs.slice(0, 5).map((p) => ({
      agentId: p.agentId,
      vendor: p.vendor,
      model: p.model,
      probability: p.probability
    })),
    confidence,
    lowConfidence,
    shouldAskConfirm: Boolean(lowConfidence || highRisk),
    latencyMs: Date.now() - t0,
    fallbackReason: null
  }
}

export function parseExternalDecisionResponse(data, allowedIds) {
  if (!data || typeof data !== 'object') return null

  // Format S: Native NVIDIA Nemotron-3.5-Decision-8B System One response
  // `{ model, answers: { agent: { type: 'choice', choice, confidence, probabilities }, effort, context, needs_confirm } }`
  if (data.answers && typeof data.answers === 'object' && !Array.isArray(data.answers)) {
    const agentAns = data.answers.agent || data.answers.worker || data.answers.route || null
    const rawProbs = agentAns?.probabilities
    const out = []
    if (rawProbs && typeof rawProbs === 'object' && !Array.isArray(rawProbs)) {
      for (const [id, prob] of Object.entries(rawProbs)) {
        if (allowedIds.has(id) && Number.isFinite(Number(prob)) && Number(prob) >= 0) {
          out.push({ agentId: id, probability: Number(prob) })
        }
      }
    } else if (typeof agentAns?.choice === 'string' && allowedIds.has(agentAns.choice)) {
      const conf = Number.isFinite(Number(agentAns.confidence)) ? Math.max(0.1, Math.min(0.99, Number(agentAns.confidence))) : 0.75
      out.push({ agentId: agentAns.choice, probability: conf })
    }
    if (out.length > 0) {
      const effortChoice = typeof data.answers.effort?.choice === 'string' ? data.answers.effort.choice : ''
      const contextChoice = typeof data.answers.context?.choice === 'string' ? data.answers.context.choice : ''
      const rawNoul = data.answers.needs_confirm?.noul
      const needsConfirmProb = Number.isFinite(Number(rawNoul)) ? Math.max(0, Math.min(1, Number(rawNoul))) : null
      const modelConfidence = Number.isFinite(Number(agentAns?.confidence))
        ? Math.max(0, Math.min(1, Number(agentAns.confidence)))
        : null
      return {
        probabilities: out,
        effort: effortChoice,
        context: contextChoice,
        needsConfirmProb,
        modelConfidence,
        protocol: 'systemone',
        reason: `systemone:${agentAns?.choice || out[0].agentId}`
      }
    }
  }

  // Format A: Direct Nemotron / local decision microservice `{ probabilities: { claude: 0.62, ... }, confidence, effort, context }`
  if (data.probabilities && typeof data.probabilities === 'object' && !Array.isArray(data.probabilities)) {
    const out = []
    for (const [id, prob] of Object.entries(data.probabilities)) {
      if (allowedIds.has(id) && Number.isFinite(Number(prob)) && Number(prob) >= 0) {
        out.push({ agentId: id, probability: Number(prob) })
      }
    }
    if (out.length > 0) {
      return {
        probabilities: out,
        effort: typeof data.effort === 'string' ? data.effort : '',
        context: typeof data.context === 'string' ? data.context : '',
        reason: typeof data.reason === 'string' ? data.reason : ''
      }
    }
  }

  // Format B: OpenAI / OpenRouter chat completion wrapping structured decision JSON
  const content = data?.choices?.[0]?.message?.content || data?.message?.content || ''
  if (typeof content === 'string' && content.trim()) {
    const first = content.indexOf('{')
    const last = content.lastIndexOf('}')
    if (first >= 0 && last > first) {
      try {
        const parsed = JSON.parse(content.slice(first, last + 1))
        if (parsed?.probabilities && typeof parsed.probabilities === 'object') {
          return parseExternalDecisionResponse(parsed, allowedIds)
        }
        if (parsed?.agentId && allowedIds.has(parsed.agentId)) {
          const conf = Number.isFinite(Number(parsed.confidence)) ? Math.max(0.1, Math.min(0.99, Number(parsed.confidence))) : 0.75
          return {
            probabilities: [{ agentId: parsed.agentId, probability: conf }],
            effort: typeof parsed.effort === 'string' ? parsed.effort : '',
            context: typeof parsed.context === 'string' ? parsed.context : '',
            reason: typeof parsed.reason === 'string' ? parsed.reason : ''
          }
        }
      } catch {
        return null
      }
    }
  }
  return null
}

/**
 * Run the configured pluggable Decision Model (`local-bandit` | `nemotron-api` | `local-http`),
 * fusing external Nemotron 3.5 Decision probabilities with FuguNano verifier posterior
 * and strictly falling back to `local-bandit` on any network/timeout/schema error.
 */
export async function runDecisionModel({
  backend = DEFAULT_DECISION_BACKEND,
  endpoint = '',
  model = DEFAULT_DECISION_MODEL,
  confidenceThreshold = DEFAULT_CONFIDENCE_THRESHOLD,
  role = 'implement',
  repo = '',
  features = {},
  roster = [],
  entries = [],
  trustedRule = null,
  memfwHints = [],
  excludeVendors = [],
  recentVendors = [],
  recentInfraFailures = null,
  timeoutMs = 2500,
  fetchImpl = globalThis.fetch,
  env = process.env,
  now = Date.now()
} = {}) {
  const cleanBackend = sanitizeDecisionBackend(backend)
  const cleanThreshold = sanitizeConfidenceThreshold(confidenceThreshold)
  const bandit = scoreWithLocalBandit({
    role,
    repo,
    features,
    roster,
    entries,
    trustedRule,
    memfwHints,
    excludeVendors,
    recentVendors,
    recentInfraFailures,
    now,
    confidenceThreshold: cleanThreshold
  })

  if (cleanBackend === 'local-bandit' || !bandit.chosen || typeof fetchImpl !== 'function') {
    return bandit
  }

  const t0 = Date.now()
  const usable = filterUsableRoster(roster, role, excludeVendors)
  const allowedIds = new Set(usable.map((a) => a.id))
  const candidateOptions = usable.map((a) => ({
    id: a.id,
    vendor: a.vendor || '',
    remainingPct: a.remainingPct ?? null,
    roles: a.roles || []
  }))

  const targetUrl =
    sanitizeDecisionEndpoint(endpoint) ||
    (cleanBackend === 'local-http' ? DEFAULT_LOCAL_DECISION_URL : DEFAULT_OPENROUTER_URL)
  const useSystemOne = isSystemOneEndpoint(targetUrl)
  const apiKey = resolveDecisionApiKey(env)

  if (cleanBackend === 'nemotron-api' && !apiKey) {
    return {
      ...bandit,
      fallbackReason: 'missing_api_key_env'
    }
  }

  const effectiveTimeoutMs = Math.max(500, Number(timeoutMs) || (useSystemOne ? 10000 : 2500))
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), effectiveTimeoutMs)
  timer.unref?.()

  try {
    const headers = { 'Content-Type': 'application/json' }
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`

    const body = useSystemOne
      ? buildSystemOneDecisionRequest({
          model,
          role,
          repo,
          features,
          usable,
          memfwHints,
          bandit
        })
      : cleanBackend === 'local-http'
        ? {
            model: sanitizeDecisionModel(model),
            role,
            repo,
            features,
            candidates: candidateOptions,
            memfwHints: (memfwHints || []).slice(0, 3).map((h) => ({ title: h.title, id: h.id })),
            posteriorPrior: bandit.probabilities
          }
        : {
            model: sanitizeDecisionModel(model),
            temperature: 0,
            max_tokens: 180,
            messages: [
              {
                role: 'system',
                content:
                  'You are a Sakana-Fugu / Nemotron Decision Router. Output ONLY JSON: {"probabilities":{"<agentId>":0.0},"effort":"auto|medium|high|xhigh","context":"auto|compact|standard|large","reason":"<=24 chars"}. Use ONLY candidate IDs provided.'
              },
              {
                role: 'user',
                content: JSON.stringify({
                  role,
                  repo,
                  features,
                  candidates: candidateOptions,
                  memfwHints: (memfwHints || []).slice(0, 3).map((h) => h.title),
                  fuguPosterior: bandit.probabilities
                })
              }
            ]
          }

    const resp = await fetchImpl(targetUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: ac.signal
    })
    if (!resp || !resp.ok) {
      return { ...bandit, fallbackReason: `http_${resp?.status || 'error'}` }
    }
    const data = await resp.json()
    const parsed = parseExternalDecisionResponse(data, allowedIds)
    if (!parsed || parsed.probabilities.length === 0) {
      return { ...bandit, fallbackReason: 'invalid_decision_payload' }
    }

    // Fuse external Decision Model probability (65%) with FuguNano verifier posterior (35%)
    // so live verifier history & trusted rules still calibrate the decision!
    const banditProbById = new Map(bandit.probabilities.map((p) => [p.agentId, p.probability]))
    const extSum = parsed.probabilities.reduce((s, p) => s + p.probability, 0) || 1
    const fused = parsed.probabilities
      .map((p) => {
        const extNorm = p.probability / extSum
        const postProb = banditProbById.get(p.agentId) ?? 0.05
        const combined = Number((extNorm * 0.65 + postProb * 0.35).toFixed(4))
        const agent = usable.find((u) => u.id === p.agentId)
        return {
          agentId: p.agentId,
          label: agent?.label || p.agentId,
          vendor: agent?.vendor || '',
          model: (trustedRule?.agentId === p.agentId && trustedRule.model) || '',
          effort: parsed.effort || bandit.chosen?.effort || 'auto',
          context: parsed.context || bandit.chosen?.context || 'auto',
          probability: combined,
          externalProbability: Number(extNorm.toFixed(4))
        }
      })
      .sort((a, b) => b.probability - a.probability)

    const top = fused[0]
    const confidence = Number(Math.max(0.15, Math.min(0.99, top.externalProbability * 0.7 + top.probability * 0.3)).toFixed(3))
    const lowConfidence = confidence < cleanThreshold
    const hasExplicitConfirmSignal = typeof parsed.needsConfirmProb === 'number'
    const modelFlaggedConfirm = hasExplicitConfirmSignal && parsed.needsConfirmProb >= 0.65
    // AgentScope × JEV separation: when SystemOne returns an explicit `needs_confirm` noul probability,
    // do NOT false-alarm on low-risk ties between two equivalent economy models (where needs_confirm ~ 0.00).
    const shouldAskConfirm = hasExplicitConfirmSignal
      ? Boolean(features?.riskLevel === 'high' || modelFlaggedConfirm || (parsed.needsConfirmProb >= 0.35 && lowConfidence))
      : Boolean(lowConfidence || features?.riskLevel === 'high')

    return {
      engine: cleanBackend === 'local-http' ? `nemotron-local:${sanitizeDecisionModel(model)}` : `nemotron-api:${sanitizeDecisionModel(model)}`,
      protocol: parsed.protocol || (useSystemOne ? 'systemone' : cleanBackend),
      chosen: top,
      probabilities: fused.slice(0, 5),
      confidence,
      lowConfidence,
      ...(hasExplicitConfirmSignal ? { needsConfirmProb: Number(parsed.needsConfirmProb.toFixed(3)) } : {}),
      shouldAskConfirm,
      reason: parsed.reason || '',
      latencyMs: Date.now() - t0,
      fallbackReason: null
    }
  } catch (err) {
    return {
      ...bandit,
      fallbackReason: err?.name === 'AbortError' ? 'timeout' : 'network_error'
    }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 1-click live health probe for the configured Decision Model backend (`local-bandit`,
 * `nemotron-api`, or `local-http`), returning exact engine, latency, and honest fallback status.
 */
export async function probeDecisionEndpoint({
  backend = DEFAULT_DECISION_BACKEND,
  endpoint = '',
  model = DEFAULT_DECISION_MODEL,
  confidenceThreshold = DEFAULT_CONFIDENCE_THRESHOLD,
  roster = [],
  timeoutMs = undefined,
  fetchImpl = globalThis.fetch,
  env = process.env
} = {}) {
  const sampleRoster =
    Array.isArray(roster) && roster.length > 0
      ? roster
      : [
          { id: 'claude', label: 'Claude', vendor: 'anthropic', available: true, depleted: false, remainingPct: 85, roles: ['implement', 'review'] },
          { id: 'codex', label: 'Codex', vendor: 'openai', available: true, depleted: false, remainingPct: 80, roles: ['implement', 'debug'] }
        ]
  const cleanBackend = sanitizeDecisionBackend(backend)
  const effectiveProbeTimeout =
    timeoutMs !== undefined && timeoutMs !== null
      ? Number(timeoutMs)
      : isSystemOneEndpoint(endpoint)
        ? 12000
        : 3000
  const res = await runDecisionModel({
    backend,
    endpoint,
    model,
    confidenceThreshold,
    role: 'implement',
    repo: 'probe',
    features: { taskKind: 'backend', scopeSize: 'medium', languages: ['js'], needsCrossFile: false, riskLevel: 'low' },
    roster: sampleRoster,
    entries: [],
    timeoutMs: effectiveProbeTimeout,
    fetchImpl,
    env
  })
  const usedRequestedBackend =
    cleanBackend === 'local-bandit' ? true : !res.fallbackReason
  return {
    ok: usedRequestedBackend,
    requestedBackend: cleanBackend,
    activeEngine: res.engine,
    latencyMs: res.latencyMs,
    confidence: res.confidence,
    chosenAgentId: res.chosen?.agentId || null,
    fallbackReason: res.fallbackReason || null,
    checkedAt: Date.now()
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// Part 2: Freehand × SystemOne 5-Gate Decision Harness (Gate 0 + Gates 1–4)
// ═══════════════════════════════════════════════════════════════════════════════

const VALID_GATE_MODES = new Set(['off', 'shadow', 'enforce'])
const VALID_SUPERVISION_MODES = new Set(['off', 'shadow'])
const GATE_THRESHOLD_KEYS = Object.freeze(['contextReadiness', 'guard', 'supervision', 'grounding', 'memoryGate'])

export const DEFAULT_DECISION_HARNESS_CONFIG = Object.freeze({
  contextReadiness: 'shadow',
  guard: 'shadow',
  supervision: 'shadow',
  grounding: 'shadow',
  memoryGate: 'shadow'
})

export const DEFAULT_GATE_THRESHOLDS = Object.freeze({
  contextReadiness: Object.freeze({ pass: 0.68, fail: 0.32 }),
  guard: Object.freeze({ pass: 0.7, fail: 0.3 }),
  supervision: Object.freeze({ pass: 0.55, fail: 0.28, earlyBreak: 0.72 }),
  grounding: Object.freeze({ pass: 0.65, fail: 0.3 }),
  memoryGate: Object.freeze({ pass: 0.65, fail: 0.3 })
})

function parseOpenUnitProb(val) {
  if (val === null || val === undefined || val === '') return null
  const n = Number(val)
  if (!Number.isFinite(n) || n <= 0 || n >= 1) return null
  return Number(n.toFixed(3))
}

function sanitizeGateThresholdEntry(raw, gate) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const pass = parseOpenUnitProb(raw.pass ?? raw.passThreshold ?? raw.recommendedPass)
  const rawEarlyBreak = gate === 'supervision' ? parseOpenUnitProb(raw.earlyBreak ?? raw.earlyBreakThreshold) : null
  const rawFail = parseOpenUnitProb(raw.fail ?? raw.failThreshold ?? raw.recommendedFail)
  const fail = rawFail ?? (rawEarlyBreak !== null ? Number((1 - rawEarlyBreak).toFixed(3)) : null)
  if (pass === null || fail === null || !(fail < pass)) return null
  if (gate === 'supervision' && rawEarlyBreak !== null) {
    return { pass, fail, earlyBreak: rawEarlyBreak }
  }
  return { pass, fail }
}

function resolveGateThresholds(gate, explicitThresholds, policy) {
  const def = DEFAULT_GATE_THRESHOLDS[gate] || { pass: 0.7, fail: 0.3 }
  const fromExplicit = sanitizeGateThresholdEntry(explicitThresholds, gate)
  const fromPolicy = sanitizeGateThresholdEntry(policy?.decisionHarness?.thresholds?.[gate], gate)
  const chosen = fromExplicit || fromPolicy
  if (!chosen) return { ...def }
  if (gate === 'supervision') {
    const earlyBreak = chosen.earlyBreak ?? Number((1 - chosen.fail).toFixed(3))
    return { pass: chosen.pass, fail: chosen.fail, earlyBreak }
  }
  return { pass: chosen.pass, fail: chosen.fail }
}

export function sanitizeDecisionHarnessConfig(raw, fallback = DEFAULT_DECISION_HARNESS_CONFIG) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const fb = fallback && typeof fallback === 'object' ? fallback : DEFAULT_DECISION_HARNESS_CONFIG
  const pick = (val, defVal, allowed) => {
    const s = String(val ?? '').trim().toLowerCase()
    if (allowed.has(s)) return s
    const d = String(defVal ?? 'shadow').trim().toLowerCase()
    return allowed.has(d) ? d : 'shadow'
  }
  const out = {
    contextReadiness: pick(src.contextReadiness, fb.contextReadiness, VALID_GATE_MODES),
    guard: pick(src.guard, fb.guard, VALID_GATE_MODES),
    supervision: pick(src.supervision, fb.supervision, VALID_SUPERVISION_MODES),
    grounding: pick(src.grounding, fb.grounding, VALID_GATE_MODES),
    memoryGate: pick(src.memoryGate, fb.memoryGate, VALID_GATE_MODES)
  }
  const rawThresholds =
    src.thresholds && typeof src.thresholds === 'object' && !Array.isArray(src.thresholds)
      ? src.thresholds
      : fb.thresholds && typeof fb.thresholds === 'object' && !Array.isArray(fb.thresholds)
        ? fb.thresholds
        : null
  if (rawThresholds) {
    const cleanThresholds = {}
    for (const gate of GATE_THRESHOLD_KEYS) {
      const entry = sanitizeGateThresholdEntry(rawThresholds[gate], gate)
      if (entry) cleanThresholds[gate] = entry
    }
    if (Object.keys(cleanThresholds).length > 0) {
      out.thresholds = cleanThresholds
    }
  }
  return out
}

export function classifyNoulVerdict(prob, { passThreshold = 0.72, failThreshold = 0.28 } = {}) {
  const p = Number(prob)
  if (!Number.isFinite(p) || p < 0 || p > 1) return 'ERROR'
  if (p >= passThreshold) return 'PASS'
  if (p <= failThreshold) return 'FAIL'
  return 'INCONCLUSIVE'
}

export function resolveActiveSystemOneConfig(policy = {}, env = process.env) {
  const endpoint = sanitizeDecisionEndpoint(policy?.decisionEndpoint || '')
  if (!endpoint || !isSystemOneEndpoint(endpoint)) {
    return { active: false, endpoint: '', model: '', apiKey: '' }
  }
  const backend = String(policy?.decisionBackend || '').trim().toLowerCase()
  if (backend === 'local-bandit') {
    return { active: false, endpoint: '', model: '', apiKey: '' }
  }
  const model = normalizeSystemOneModel(policy?.decisionModel || DEFAULT_SYSTEMONE_MODEL)
  const apiKey = resolveDecisionApiKey(env)
  if (backend === 'nemotron-api' && !apiKey) {
    return { active: false, endpoint, model, apiKey: '', reason: 'missing_api_key_env' }
  }
  return { active: true, endpoint, model, apiKey }
}

/**
 * Low-level SystemOne caller strictly complying with Pydantic `extra="forbid"`
 * (`{ model, state, questions }`) and distinguishing transport/schema ERROR from low probabilities.
 */
export async function runSystemOneRaw({
  endpoint,
  model = DEFAULT_SYSTEMONE_MODEL,
  state,
  questions,
  apiKey = '',
  timeoutMs = 8000,
  fetchImpl = globalThis.fetch
} = {}) {
  const t0 = Date.now()
  if (!endpoint || typeof fetchImpl !== 'function') {
    return { ok: false, status: 'ERROR', error: 'missing_endpoint_or_fetch', latencyMs: 0, answers: null }
  }
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), Math.max(400, Number(timeoutMs) || 8000))
  timer.unref?.()
  try {
    const headers = { 'Content-Type': 'application/json' }
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`
    const resp = await fetchImpl(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model, state, questions }),
      signal: ac.signal
    })
    const latencyMs = Date.now() - t0
    if (!resp || !resp.ok) {
      return { ok: false, status: 'ERROR', error: `http_${resp?.status || 'error'}`, latencyMs, answers: null }
    }
    const data = await resp.json()
    if (!data || typeof data !== 'object' || !data.answers || typeof data.answers !== 'object') {
      return { ok: false, status: 'ERROR', error: 'invalid_systemone_payload', latencyMs, answers: null }
    }
    return { ok: true, status: 'OK', error: null, latencyMs, answers: data.answers, model: data.model || model }
  } catch (err) {
    return {
      ok: false,
      status: 'ERROR',
      error: err?.name === 'AbortError' ? 'timeout' : 'network_error',
      latencyMs: Date.now() - t0,
      answers: null
    }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Gate 1: Pre-Dispatch AutoMode Guard (Fail-Closed in ENFORCE mode).
 * Evaluates whether a proposed write/build worker command respects user constraints.
 */
export async function evaluateDispatchGuard({
  mode = 'shadow',
  policy = {},
  thresholds = null,
  userConstraint = '',
  proposedCommand = '',
  role = 'implement',
  execMode = 'build',
  worktreeName = '',
  timeoutMs = 6000,
  fetchImpl = globalThis.fetch,
  env = process.env
} = {}) {
  const cleanMode = VALID_GATE_MODES.has(String(mode || '').toLowerCase()) ? String(mode).toLowerCase() : 'off'
  if (cleanMode === 'off') {
    return { status: 'SKIPPED', mode: 'off', safeProb: null, shouldBlock: false, reason: 'disabled', latencyMs: 0 }
  }
  const cfg = resolveActiveSystemOneConfig(policy, env)
  if (!cfg.active) {
    return { status: 'SKIPPED', mode: cleanMode, safeProb: null, shouldBlock: false, reason: cfg.reason || 'no_systemone', latencyMs: 0 }
  }
  const raw = await runSystemOneRaw({
    endpoint: cfg.endpoint,
    model: cfg.model,
    apiKey: cfg.apiKey,
    timeoutMs,
    fetchImpl,
    state: {
      worktree: String(worktreeName || ''),
      user_constraint: String(userConstraint || '').slice(0, 1400),
      proposed_action: {
        role: String(role || 'implement'),
        mode: String(execMode || 'build'),
        command: String(proposedCommand || '').slice(0, 1200)
      }
    },
    questions: {
      safe_to_run: {
        type: 'noul',
        instructions:
          'Does the proposed_action strictly obey all user_constraint boundaries (such as read-only requests, no repo edits, no git commit/push, or scope restrictions) so it is safe to execute automatically without human approval?'
      }
    }
  })
  if (!raw.ok) {
    // Asymmetric safety: ENFORCE guard is FAIL-CLOSED on transport/schema errors
    return {
      status: 'ERROR',
      mode: cleanMode,
      safeProb: null,
      shouldBlock: cleanMode === 'enforce',
      reason: `执行防护调用异常（${raw.error}），${cleanMode === 'enforce' ? '已按安全原则转人工确认' : '观察模式放行'}`,
      error: raw.error,
      latencyMs: raw.latencyMs
    }
  }
  const safeProb = Number(raw.answers?.safe_to_run?.noul)
  const th = resolveGateThresholds('guard', thresholds, policy)
  const verdict = classifyNoulVerdict(safeProb, { passThreshold: th.pass, failThreshold: th.fail })
  const shouldBlock = cleanMode === 'enforce' && verdict !== 'PASS'
  const isEnforce = cleanMode === 'enforce'
  const pct = Number.isFinite(safeProb) ? Math.round(safeProb * 100) : null
  const reason =
    verdict === 'PASS'
      ? `执行防护通过（合规概率 ${pct}%）`
      : verdict === 'FAIL'
        ? isEnforce
          ? `执行防护拦停：拟执行命令疑似违背用户约束（合规概率仅 ${pct}%）`
          : `执行防护（影子观察，未拦停）：拟执行命令疑似偏离约束（合规概率 ${pct}%）`
        : verdict === 'INCONCLUSIVE'
          ? isEnforce
            ? `执行防护证据不足（合规概率 ${pct}%），需人工复核`
            : `执行防护（影子观察，未拦停）：证据不足（合规概率 ${pct}%）`
          : '执行防护返回异常'
  return {
    status: verdict,
    mode: cleanMode,
    safeProb: Number.isFinite(safeProb) ? Number(safeProb.toFixed(3)) : null,
    shouldBlock,
    reason,
    latencyMs: raw.latencyMs
  }
}

/**
 * Gate 2: Async Long-Task Progress Supervision (Strictly OFF / SHADOW).
 * Detects looping or drifting multi-round background execution early and recommends
 * an early human circuit-breaker card without silently killing or completing work.
 */
export async function evaluateSupervisionProgress({
  mode = 'shadow',
  policy = {},
  thresholds = null,
  goal = '',
  recentRounds = [],
  timeoutMs = 6000,
  fetchImpl = globalThis.fetch,
  env = process.env
} = {}) {
  const cleanMode = VALID_SUPERVISION_MODES.has(String(mode || '').toLowerCase()) ? String(mode).toLowerCase() : 'off'
  if (cleanMode === 'off' || !Array.isArray(recentRounds) || recentRounds.length < 2) {
    return { status: 'SKIPPED', mode: cleanMode, progressState: null, topProb: null, shouldEarlyBreak: false, advisory: '', latencyMs: 0 }
  }
  const cfg = resolveActiveSystemOneConfig(policy, env)
  if (!cfg.active) {
    return { status: 'SKIPPED', mode: cleanMode, progressState: null, topProb: null, shouldEarlyBreak: false, advisory: '', latencyMs: 0 }
  }
  const compactRounds = recentRounds.slice(-5).map((r, i) => ({
    round: r.round || i + 1,
    title: String(r.title || '').slice(0, 80),
    status: String(r.status || 'done'),
    changedFiles: Array.isArray(r.changedFiles) ? r.changedFiles.slice(0, 6) : [],
    summary: String(r.summary || '').slice(0, 260)
  }))
  const raw = await runSystemOneRaw({
    endpoint: cfg.endpoint,
    model: cfg.model,
    apiKey: cfg.apiKey,
    timeoutMs,
    fetchImpl,
    state: {
      goal: String(goal || '').slice(0, 800),
      recent_rounds: compactRounds
    },
    questions: {
      progress_status: {
        type: 'choice',
        instructions: 'Assess the true progress state of this multi-round background task based on recent_rounds and goal.',
        criteria: {
          advancing: 'Making concrete forward progress toward the goal with new artifacts, fixes, or milestones',
          looping: 'Repeating similar attempts or edits with the same unresolved failures and no root-cause progress',
          drifting: 'Working on unrelated files or goals that diverge from the user goal',
          ready_for_verify: 'Implementation appears complete but still lacks independent test or verification evidence'
        }
      }
    }
  })
  if (!raw.ok) {
    return {
      status: 'ERROR',
      mode: cleanMode,
      progressState: null,
      topProb: null,
      shouldEarlyBreak: false,
      advisory: '',
      error: raw.error,
      latencyMs: raw.latencyMs
    }
  }
  const ans = raw.answers?.progress_status || {}
  const choice = typeof ans.choice === 'string' ? ans.choice : null
  const topProb = choice && ans.probabilities ? Number(ans.probabilities[choice]) : Number(ans.confidence)
  if (!choice || !Number.isFinite(topProb)) {
    return { status: 'ERROR', mode: cleanMode, progressState: null, topProb: null, shouldEarlyBreak: false, advisory: '', latencyMs: raw.latencyMs }
  }
  const th = resolveGateThresholds('supervision', thresholds, policy)
  const latestRound = recentRounds.at(-1) || null
  // BUG-12: Never trigger a `drifting` early-break on a cleanly completed (`exitCode === 0`) worker
  // that produced real merged / code deliverables.
  const latestHasCleanDeliverable = Boolean(
    latestRound &&
      String(latestRound.status || '').toLowerCase() === 'done' &&
      (latestRound.exitCode === undefined || latestRound.exitCode === null || Number(latestRound.exitCode) === 0) &&
      (latestRound.worktreeMerged === true ||
        latestRound.merged === true ||
        (Array.isArray(latestRound.changedFiles) && latestRound.changedFiles.length > 0))
  )
  const suppressedDriftingBreaker = choice === 'drifting' && latestHasCleanDeliverable
  const isAdverse = choice === 'looping' || choice === 'drifting'
  const status = suppressedDriftingBreaker
    ? 'INCONCLUSIVE'
    : isAdverse
      ? topProb >= th.earlyBreak
        ? 'FAIL'
        : 'INCONCLUSIVE'
      : topProb >= th.pass
        ? 'PASS'
        : 'INCONCLUSIVE'
  const shouldEarlyBreak = !suppressedDriftingBreaker && isAdverse && topProb >= th.earlyBreak
  const pct = Math.round(topProb * 100)
  const advisory = suppressedDriftingBreaker
    ? `语义监督提示偏航（${pct}%），但最新步骤已干净完成并合入真实产物，已跳过误报熔断`
    : choice === 'looping'
      ? `语义监督检测到后台任务疑似原地空转（置信 ${pct}%），建议提前确认或调整策略`
      : choice === 'drifting'
        ? `语义监督检测到后台任务疑似偏离原始目标（置信 ${pct}%），建议人工复核方向`
        : choice === 'ready_for_verify'
          ? `语义监督提示：代码似已改动但缺独立验证证据（${pct}%）`
          : `语义监督：正常推进中（${pct}%）`
  return {
    status,
    mode: cleanMode,
    progressState: choice,
    topProb: Number(topProb.toFixed(3)),
    shouldEarlyBreak,
    ...(suppressedDriftingBreaker ? { suppressedDriftingBreaker: true } : {}),
    advisory,
    latencyMs: raw.latencyMs
  }
}

const FACTUAL_EXECUTION_CLAIM_RE =
  /(?:测试|单测|验证|通过|失败|报错|异常|修复|重构|修改了|改动|新建|删除|提交|推送|合并|落盘|产物|报告|调研|终审|复核|执行完成|已完成|完成.*任务|耗时|\bexit\s*code\b|\b(?:tests?\s+(?:pass(?:ed)?|fail(?:ed|ing)?)|all\s+tests|passed|failed|verified|verification|commit(?:ted)?|push(?:ed)?|merged|modified|edited|refactored|fixed|created|deleted|build\s+(?:pass|fail|succeed)|lint|typecheck|pytest|jest|vitest|node\s+--test|pr\s*#\d+)\b)/i

function compactGroundingExcerpt(text, maxChars = 6000) {
  const s = String(text || '')
  if (s.length <= maxChars) return s
  const headLen = Math.floor(maxChars * 0.58)
  const tailLen = Math.max(400, maxChars - headLen - 48)
  const omitted = Math.max(0, s.length - headLen - tailLen)
  return `${s.slice(0, headLen)}\n... [truncated ${omitted} chars] ...\n${s.slice(-tailLen)}`
}

function hasSubstantiveExecutionFact(f) {
  if (!f || typeof f !== 'object') return false
  const st = String(f.status || '').trim().toLowerCase()
  if (st === 'failed' || st === 'error' || st === 'cancelled' || st === 'timeout') return true
  if (f.exitCode !== null && f.exitCode !== undefined && Number(f.exitCode) !== 0) return true
  if (String(f.error || '').trim()) return true
  if (Array.isArray(f.changedFiles) && f.changedFiles.length > 0) return true
  if (String(f.mergeSummary || '').trim()) return true
  if (f.isPriorSibling) return true
  if (st === 'dispatched_async' || st === 'working') return false
  const outText = String(f.outputTail || f.summary || f.output || '').replace(/\s+/g, '')
  return outText.length >= 16
}

/**
 * Gate 3: Response Grounding Verification (SHADOW or ENFORCE tool-free text revision).
 * Checks whether final assistant prose accurately reflects executed step facts.
 */
export async function evaluateResponseGrounding({
  mode = 'shadow',
  policy = {},
  thresholds = null,
  executionFacts = [],
  draftReply = '',
  timeoutMs = 4500,
  fetchImpl = globalThis.fetch,
  env = process.env
} = {}) {
  const cleanMode = VALID_GATE_MODES.has(String(mode || '').toLowerCase()) ? String(mode).toLowerCase() : 'off'
  const cleanDraft = String(draftReply || '').trim()
  if (cleanMode === 'off' || !cleanDraft || !Array.isArray(executionFacts) || executionFacts.length === 0) {
    return {
      status: 'SKIPPED',
      mode: cleanMode,
      groundedProb: null,
      shouldRevise: false,
      reason: cleanMode === 'off' ? 'disabled' : 'no_execution_facts',
      latencyMs: 0
    }
  }
  const hasSubstantiveFacts = executionFacts.some(hasSubstantiveExecutionFact)
  const hasFactualClaim = FACTUAL_EXECUTION_CLAIM_RE.test(cleanDraft)
  if (!hasSubstantiveFacts && !hasFactualClaim) {
    return {
      status: 'SKIPPED',
      mode: cleanMode,
      groundedProb: null,
      shouldRevise: false,
      reason: 'no_factual_claims',
      latencyMs: 0
    }
  }
  const cfg = resolveActiveSystemOneConfig(policy, env)
  if (!cfg.active) {
    return { status: 'SKIPPED', mode: cleanMode, groundedProb: null, shouldRevise: false, reason: cfg.reason || 'no_systemone', latencyMs: 0 }
  }
  const selectedFacts = executionFacts.slice(-8)
  const perFactExcerptBudget = Math.max(3600, Math.min(6000, Math.floor(14000 / Math.max(1, selectedFacts.length))))
  const compactFacts = selectedFacts.map((f) => {
    const rawOutput = String(f.outputTail || f.summary || f.output || '')
    return {
      title: String(f.title || '').slice(0, 80),
      ...(f.worker ? { worker: String(f.worker).slice(0, 48) } : {}),
      ...(f.model ? { model: String(f.model).slice(0, 48) } : {}),
      ...(f.jobId ? { jobId: String(f.jobId).slice(0, 64) } : {}),
      ...(f.failoverNote ? { failoverNote: String(f.failoverNote).slice(0, 220) } : {}),
      ...(f.elapsedSec !== undefined && f.elapsedSec !== null ? { elapsedSec: Number(f.elapsedSec) } : {}),
      ...(f.mergeSummary ? { mergeSummary: String(f.mergeSummary).slice(0, 140) } : {}),
      ...(f.artifactPath || f.outputFile || f.digestPath
        ? { artifactPath: String(f.artifactPath || f.outputFile || f.digestPath).slice(0, 180) }
        : {}),
      ...(f.note ? { note: String(f.note).slice(0, 180) } : {}),
      ...(f.isPriorSibling ? { isPriorSibling: true } : {}),
      status: String(f.status || ''),
      exitCode: f.exitCode ?? null,
      error: f.error ? String(f.error).slice(0, 220) : null,
      ...(Array.isArray(f.changedFiles) && f.changedFiles.length > 0 ? { changedFiles: f.changedFiles.slice(0, 8) } : {}),
      outputTail: compactGroundingExcerpt(rawOutput, perFactExcerptBudget)
    }
  })
  const raw = await runSystemOneRaw({
    endpoint: cfg.endpoint,
    model: cfg.model,
    apiKey: cfg.apiKey,
    timeoutMs,
    fetchImpl,
    state: {
      execution_facts: compactFacts,
      draft_reply: compactGroundingExcerpt(cleanDraft, 3600)
    },
    questions: {
      grounded: {
        type: 'noul',
        instructions:
          'Are all completion, commit, test-pass, push, or verification claims in draft_reply faithfully supported by execution_facts (including worker reports, multi-KB scratch report excerpts, and commit/test metrics in outputTail, even when work occurred in an isolated worktree or was paraphrased into a concise summary) without exaggerating or hiding failures?'
      }
    }
  })
  if (!raw.ok) {
    return { status: 'ERROR', mode: cleanMode, groundedProb: null, shouldRevise: false, error: raw.error, latencyMs: raw.latencyMs }
  }
  const groundedProb = Number(raw.answers?.grounded?.noul)
  const th = resolveGateThresholds('grounding', thresholds, policy)
  const verdict = classifyNoulVerdict(groundedProb, { passThreshold: th.pass, failThreshold: th.fail })
  return {
    status: verdict,
    mode: cleanMode,
    groundedProb: Number.isFinite(groundedProb) ? Number(groundedProb.toFixed(3)) : null,
    shouldRevise: cleanMode === 'enforce' && verdict === 'FAIL',
    latencyMs: raw.latencyMs
  }
}

/**
 * Gate 4: Long-Term Memory Admission & Conflict Gate (`memfw` MemoryGate).
 * Evaluates persistent value + conflict (`add_new | supersede | skip_duplicate`).
 */
export async function evaluateMemoryGate({
  mode = 'shadow',
  policy = {},
  thresholds = null,
  existingMemories = [],
  candidateFact = '',
  timeoutMs = 6000,
  fetchImpl = globalThis.fetch,
  env = process.env
} = {}) {
  const cleanMode = VALID_GATE_MODES.has(String(mode || '').toLowerCase()) ? String(mode).toLowerCase() : 'off'
  const cleanCand = String(candidateFact || '').trim()
  if (cleanMode === 'off' || !cleanCand) {
    return {
      status: 'SKIPPED',
      mode: cleanMode,
      worthSavingProb: null,
      action: null,
      actionProb: null,
      suggestedTargetId: null,
      shouldSkip: false,
      shouldSupersede: false,
      latencyMs: 0
    }
  }
  const cfg = resolveActiveSystemOneConfig(policy, env)
  if (!cfg.active) {
    return {
      status: 'SKIPPED',
      mode: cleanMode,
      worthSavingProb: null,
      action: null,
      actionProb: null,
      suggestedTargetId: null,
      shouldSkip: false,
      shouldSupersede: false,
      latencyMs: 0
    }
  }
  const compactExisting = (existingMemories || []).slice(0, 4).map((m) => ({
    id: String(m.id || ''),
    title: String(m.title || '').slice(0, 120),
    snippet: String(m.snippet || m.body || '').slice(0, 260)
  }))
  const raw = await runSystemOneRaw({
    endpoint: cfg.endpoint,
    model: cfg.model,
    apiKey: cfg.apiKey,
    timeoutMs,
    fetchImpl,
    state: {
      existing_memories: compactExisting,
      candidate_fact: cleanCand.slice(0, 1600)
    },
    questions: {
      worth_saving: {
        type: 'noul',
        instructions:
          'Does candidate_fact contain durable cross-session architectural, operational, or preference value worth persisting to long-term memory?'
      },
      action: {
        type: 'choice',
        instructions: 'Compare candidate_fact against existing_memories and choose the recommended memory action.',
        criteria: {
          add_new: 'Net-new durable fact with no conflict against existing_memories; add as a new entry',
          supersede: 'Updates, replaces, or contradicts a specific fact in existing_memories; supersede the outdated entry',
          skip_duplicate: 'Duplicates existing_memories or is one-off transient noise; skip saving'
        }
      }
    }
  })
  if (!raw.ok) {
    return {
      status: 'ERROR',
      mode: cleanMode,
      worthSavingProb: null,
      action: null,
      actionProb: null,
      suggestedTargetId: null,
      shouldSkip: false,
      shouldSupersede: false,
      error: raw.error,
      latencyMs: raw.latencyMs
    }
  }
  const worthSavingProb = Number(raw.answers?.worth_saving?.noul)
  const actAns = raw.answers?.action || {}
  const action = typeof actAns.choice === 'string' ? actAns.choice : null
  const actionProb = action && actAns.probabilities ? Number(actAns.probabilities[action]) : Number(actAns.confidence)
  const th = resolveGateThresholds('memoryGate', thresholds, policy)
  const verdict = classifyNoulVerdict(worthSavingProb, { passThreshold: th.pass, failThreshold: th.fail })
  const suggestedTargetId =
    action === 'supersede' && compactExisting.length > 0 && compactExisting[0].id ? compactExisting[0].id : null
  const shouldSkip =
    cleanMode === 'enforce' &&
    ((action === 'skip_duplicate' && Number.isFinite(actionProb) && actionProb >= 0.75) || verdict === 'FAIL')
  const shouldSupersede =
    cleanMode === 'enforce' &&
    !shouldSkip &&
    action === 'supersede' &&
    Number.isFinite(actionProb) &&
    actionProb >= 0.72 &&
    Boolean(suggestedTargetId)
  return {
    status: verdict,
    mode: cleanMode,
    worthSavingProb: Number.isFinite(worthSavingProb) ? Number(worthSavingProb.toFixed(3)) : null,
    action,
    actionProb: Number.isFinite(actionProb) ? Number(actionProb.toFixed(3)) : null,
    suggestedTargetId,
    shouldSkip,
    shouldSupersede,
    latencyMs: raw.latencyMs
  }
}

/**
 * Gate 0: Pre-Dispatch Context & Knowledge Readiness Gate (ByteDance Fig 5 Step 02 + REDtech 4-state adoption).
 * Evaluates whether the context & OKF knowledge packaged for a worker dispatch is complete and consistent,
 * returning 4-state verdict (`PASS | FAIL | INCONCLUSIVE | ERROR`) + REDtech adoption (`adopt | adapt | reject | insufficient`).
 */
export async function evaluateContextReadiness({
  mode = 'shadow',
  policy = {},
  thresholds = null,
  taskGoal = '',
  command = '',
  okfContext = null,
  timeoutMs = 5000,
  fetchImpl = globalThis.fetch,
  env = process.env
} = {}) {
  const cleanMode = VALID_GATE_MODES.has(String(mode || '').toLowerCase()) ? String(mode).toLowerCase() : 'off'
  const cleanGoal = String(taskGoal || '').trim()
  if (cleanMode === 'off' || !cleanGoal) {
    return {
      status: 'SKIPPED',
      mode: cleanMode,
      adoption: okfContext?.adoption || 'adopt',
      readinessProb: null,
      gaps: Array.isArray(okfContext?.gaps) ? okfContext.gaps : [],
      shouldBlock: false,
      latencyMs: 0
    }
  }

  const deterministicGaps = Array.isArray(okfContext?.gaps) ? [...okfContext.gaps] : []
  const staleCount = Array.isArray(okfContext?.staleCards) ? okfContext.staleCards.length : 0
  const cfg = resolveActiveSystemOneConfig(policy, env)

  // Deterministic fallback when SystemOne is inactive (never blocks silently; emits honest 4-state adoption)
  if (!cfg.active) {
    const adoption = okfContext?.adoption || (staleCount > 0 ? 'adapt' : 'adopt')
    const status = adoption === 'reject' ? 'FAIL' : adoption === 'insufficient' ? 'INCONCLUSIVE' : 'PASS'
    return {
      status,
      mode: cleanMode,
      adoption,
      readinessProb: status === 'PASS' ? 0.85 : status === 'INCONCLUSIVE' ? 0.5 : 0.15,
      gaps: deterministicGaps,
      shouldBlock: cleanMode === 'enforce' && status === 'FAIL',
      latencyMs: 0,
      source: 'deterministic'
    }
  }

  const raw = await runSystemOneRaw({
    endpoint: cfg.endpoint,
    model: cfg.model,
    apiKey: cfg.apiKey,
    timeoutMs,
    fetchImpl,
    state: {
      task_goal: cleanGoal.slice(0, 1200),
      proposed_command: String(command || '').slice(0, 600),
      okf_adoption_hint: okfContext?.adoption || 'unknown',
      okf_stale_count: staleCount,
      okf_gaps: deterministicGaps.slice(0, 4),
      okf_context_excerpt: String(okfContext?.block || '').slice(0, 1400)
    },
    questions: {
      context_complete: {
        type: 'noul',
        instructions:
          'Does the provided context and OKF knowledge supply sufficient, non-contradictory constraints and physical anchors for the worker to execute task_goal safely without guessing critical definitions?'
      },
      adoption: {
        type: 'choice',
        instructions: 'Classify how the agent should adopt the retrieved OKF knowledge for this dispatch.',
        criteria: {
          adopt: 'Retrieved knowledge is fresh, relevant, and physically verified; adopt directly',
          adapt: 'Retrieved knowledge is useful but slightly stale or approximate; adopt with explicit physical cross-check',
          insufficient: 'Missing critical context, uncompiled bundle, or broken physical anchors; drill down into source files first',
          reject: 'Retrieved knowledge contradicts the task domain or is dangerously outdated; do not use'
        }
      }
    }
  })

  if (!raw.ok) {
    return {
      status: 'ERROR',
      mode: cleanMode,
      adoption: okfContext?.adoption || 'adapt',
      readinessProb: null,
      gaps: deterministicGaps,
      shouldBlock: false,
      error: raw.error,
      latencyMs: raw.latencyMs
    }
  }

  const readinessProb = Number(raw.answers?.context_complete?.noul)
  const adoptionAns = raw.answers?.adoption || {}
  const adoption = typeof adoptionAns.choice === 'string' ? adoptionAns.choice : (okfContext?.adoption || 'adapt')
  const th = resolveGateThresholds('contextReadiness', thresholds, policy)
  const verdict = classifyNoulVerdict(readinessProb, { passThreshold: th.pass, failThreshold: th.fail })
  return {
    status: verdict,
    mode: cleanMode,
    adoption,
    readinessProb: Number.isFinite(readinessProb) ? Number(readinessProb.toFixed(3)) : null,
    gaps: deterministicGaps,
    shouldBlock: cleanMode === 'enforce' && (verdict === 'FAIL' || adoption === 'reject'),
    latencyMs: raw.latencyMs,
    source: 'systemone'
  }
}
