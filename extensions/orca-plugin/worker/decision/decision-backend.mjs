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

import { isLocalRepoResearchTask } from './budget-router.mjs'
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
export const SENSENOVA_SYSTEMONE_MODEL = 'SenseNova-Decision'
export const SENSENOVA_DECISION_MODEL = 'sensenova/SenseNova-Decision-4B'
export const DEFAULT_LOCAL_DECISION_URL = 'http://127.0.0.1:8094/v1/decide'
export const DEFAULT_LOCAL_SYSTEMONE_URL = 'http://127.0.0.1:8094/v1/systemone'
export const DEFAULT_OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions'
export const DEFAULT_CONFIDENCE_THRESHOLD = 0.72

export function isSystemOneEndpoint(url = '') {
  return /\/(?:systemone|decisions)(?:\/?$|\?)/i.test(String(url || '').trim())
}

export function isSenseNovaDecisionModel(rawModel = '') {
  const s = String(rawModel || '').trim().toLowerCase()
  return s === 'sensenova-decision' || s.startsWith('sensenova/') || s.startsWith('sensenova-decision')
}

export function resolveDecisionApiKey(env = process.env) {
  return (
    env?.DECISION_MODEL_API_KEY ||
    env?.NVIDIA_API_KEY ||
    env?.OPENROUTER_API_KEY ||
    ''
  )
}

export function normalizeSystemOneModel(rawModel) {
  const cleanModel = sanitizeDecisionModel(rawModel, DEFAULT_SYSTEMONE_MODEL)
  if (isSenseNovaDecisionModel(cleanModel)) {
    return SENSENOVA_SYSTEMONE_MODEL
  }
  return cleanModel.toLowerCase() === DEFAULT_DECISION_MODEL.toLowerCase()
    ? DEFAULT_SYSTEMONE_MODEL
    : cleanModel
}

function filterUsableRoster(roster, role, excludeVendors = [], { stepPrompt = '', repo = '' } = {}) {
  const cleanRole = String(role || '').trim().toLowerCase()
  const blockCloudOnly = cleanRole !== 'research' || isLocalRepoResearchTask(stepPrompt, { repo })
  const excludedSet = new Set(
    (excludeVendors || []).map((v) => String(v || '').trim().toLowerCase()).filter(Boolean)
  )
  const base = (roster || []).filter((a) => {
    if (!a || !a.id || !a.available || a.depleted) return false
    if (a.cloudOnly && blockCloudOnly) return false
    if (excludedSet.has(String(a.vendor || '').trim().toLowerCase())) return false
    return true
  })
  const paidOnly = base.filter((a) => !a.isFreeTier)
  return paidOnly.length > 0 ? paidOnly : base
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
  stepPrompt = '',
  features = {},
  roster = [],
  entries = [],
  trustedRule = null,
  memfwHints = [],
  excludeVendors = [],
  recentVendors = [],
  recentInfraFailures = null,
  budgetPreset = '',
  now = Date.now(),
  confidenceThreshold = DEFAULT_CONFIDENCE_THRESHOLD
} = {}) {
  const t0 = Date.now()
  const cleanRole = String(role || 'implement').trim().toLowerCase()
  const taskKind = String(features?.taskKind || 'general').toLowerCase()
  const scopeSize = String(features?.scopeSize || 'medium').toLowerCase()
  const riskLevel = String(features?.riskLevel || 'medium').toLowerCase()
  const effortHint = String(features?.effort || 'auto').toLowerCase()
  const effectiveBudgetPreset = String(budgetPreset || features?.budgetPreset || '').trim().toLowerCase()
  const usable = filterUsableRoster(roster, cleanRole, excludeVendors, { stepPrompt, repo })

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

    // Only downgrade Claude to sonnet when explicitly running in `economy` budget preset;
    // otherwise respect Claude CLI's native default (e.g. Opus 5.5+) or explicit rule/stat model.
    let pickedModel = (trustedRule?.agentId === a.id && trustedRule.model) || stat?.model || ''
    if (
      a.id === 'claude' &&
      effectiveBudgetPreset === 'economy' &&
      !isHighComplexity &&
      (!pickedModel || /opus|fable/i.test(pickedModel))
    ) {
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
  stepPrompt = '',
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
    stepPrompt,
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
  const usable = filterUsableRoster(roster, role, excludeVendors, { stepPrompt, repo })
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

    const cleanModelId = sanitizeDecisionModel(model)
    const isSenseNova = isSenseNovaDecisionModel(cleanModelId) || isSenseNovaDecisionModel(data?.model)
    const localEnginePrefix = isSenseNova ? 'sensenova-local' : 'nemotron-local'
    const apiEnginePrefix = isSenseNova ? 'sensenova-api' : 'nemotron-api'
    return {
      engine:
        cleanBackend === 'local-http'
          ? `${localEnginePrefix}:${isSenseNova ? SENSENOVA_SYSTEMONE_MODEL : cleanModelId}`
          : `${apiEnginePrefix}:${cleanModelId}`,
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

