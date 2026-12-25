/**
 * worker/decision/budget-router.mjs — Jev-Inspired Cost-to-Outcome Budget Router (Conductor v10.4)
 *
 * Implements the 4 core Mind Lab Jev / Cost-to-Outcome Frontier mechanisms without external training:
 *   1. Joint `model@effort` Action Arms: evaluates `(agentId, model, effort)` jointly so the router
 *      balances model capability difference AND marginal thinking-budget return per CLI's real effort set.
 *   2. 4D Utility Weights `w = (quality, cost, latency, stability)` + Dynamic Candidate Masking:
 *      switching presets (`economy` / `balanced` / `quality`) or custom weights takes effect at inference
 *      time with zero retraining; unhealthy/rate-limited/cooldown nodes are masked BEFORE softmax so
 *      conditional probabilities re-normalize cleanly across surviving healthy arms.
 *   3. Session-Level Sticky Routing (`stickyRoutes`): locks the chosen `model@effort` per thread & phase
 *      to preserve prompt cache & tool-protocol stability across multi-turn / async_wakeup loops,
 *      yielding automatically on explicit user override, cross-vendor review, parallel fan-out, or
 *      upstream severe failure (failover break).
 *   4. Low-Confidence Flagship Escalation & Zero-Training `memfw` Flywheel Drafts:
 *      when confidence < threshold on non-trivial work, escalates effort or tier + marks verification
 *      required; when an escalated/flagship run passes `sa-verify` or review, emits a structured
 *      zero-secret experience draft for the real-time `memfw` Memory Confirmation Card.
 */

import { FUGUNANO_ROLE_PRIORS, summarizeComboStats } from './fugunano-learner.mjs'
import { resolveCalibrationTemperature, scaleConfidenceByTemperature } from './router-calibration.mjs'

export const BUDGET_UTILITY_PRESETS = Object.freeze({
  economy: Object.freeze({ quality: 0.27, cost: 0.47, stability: 0.16, latency: 0.10 }),
  balanced: Object.freeze({ quality: 0.48, cost: 0.22, stability: 0.16, latency: 0.14 }),
  quality: Object.freeze({ quality: 0.72, cost: 0.04, stability: 0.20, latency: 0.04 })
})

export const DEFAULT_UTILITY_PRESET = 'balanced'

// Per-agent valid reasoning efforts (honoring real CLI constraints such as zcode low|high only)
const AGENT_EFFORT_SPACE = Object.freeze({
  claude: ['low', 'medium', 'high'],
  codex: ['low', 'medium', 'high'],
  'glm-53': ['low', 'high'], // zcode CLI does not support `medium`
  'step-5': ['low', 'medium', 'high'],
  'minimax-m3': ['low', 'medium', 'high'],
  'kimi-k31': ['low', 'medium', 'high'],
  'doubao-21': ['low', 'medium', 'high'],
  'qwen-code': ['low', 'medium', 'high'],
  'mimo-code': ['low', 'medium', 'high'],
  dsh: ['low', 'medium', 'high'],
  grok: ['low', 'medium', 'high'],
  cursor: ['low', 'medium', 'high'],
  antigravity: ['low', 'medium', 'high'],
  'local-qwen': ['low', 'medium', 'high']
})

const AGENT_BASE_COSTS = Object.freeze({
  'local-qwen': { tier: 'free', unitCost: 0.05, speedScore: 0.88, baseQuality: 0.46 },
  'glm-53': { tier: 'economy', unitCost: 1.0, speedScore: 0.82, baseQuality: 0.60 },
  'minimax-m3': { tier: 'economy', unitCost: 1.0, speedScore: 0.84, baseQuality: 0.59 },
  'mimo-code': { tier: 'economy', unitCost: 1.0, speedScore: 0.85, baseQuality: 0.55 },
  'doubao-21': { tier: 'economy', unitCost: 1.2, speedScore: 0.83, baseQuality: 0.58 },
  'qwen-code': { tier: 'economy', unitCost: 1.2, speedScore: 0.82, baseQuality: 0.57 },
  dsh: { tier: 'economy', unitCost: 1.5, speedScore: 0.78, baseQuality: 0.63 },
  'kimi-k31': { tier: 'economy', unitCost: 1.8, speedScore: 0.76, baseQuality: 0.61 },
  'step-5': { tier: 'economy', unitCost: 2.0, speedScore: 0.75, baseQuality: 0.66 },
  grok: { tier: 'standard', unitCost: 3.0, speedScore: 0.80, baseQuality: 0.66 },
  antigravity: { tier: 'standard', unitCost: 3.0, speedScore: 0.74, baseQuality: 0.68 },
  cursor: { tier: 'standard', unitCost: 3.5, speedScore: 0.72, baseQuality: 0.69 },
  codex: { tier: 'standard', unitCost: 4.0, speedScore: 0.72, baseQuality: 0.75 },
  claude: { tier: 'flagship', unitCost: 6.0, speedScore: 0.66, baseQuality: 0.79 }
})

const EFFORT_COST_MULTIPLIER = Object.freeze({
  low: 0.55,
  medium: 1.0,
  high: 1.85,
  xhigh: 2.45,
  max: 2.8
})

const EFFORT_LATENCY_PENALTY = Object.freeze({
  low: 0.0,
  medium: 0.14,
  high: 0.32,
  xhigh: 0.45,
  max: 0.52
})

const TASK_KIND_QUALITY_BONUS = Object.freeze({
  ui: { claude: 0.07, codex: 0.04, cursor: 0.04, 'step-5': 0.04, 'glm-53': 0.03 },
  backend: { codex: 0.06, claude: 0.06, dsh: 0.05, 'step-5': 0.04, 'glm-53': 0.03 },
  refactor: { claude: 0.08, codex: 0.06, 'step-5': 0.04, 'glm-53': 0.03 },
  test: { codex: 0.07, 'glm-53': 0.05, 'minimax-m3': 0.04, dsh: 0.04, claude: 0.04 },
  debug: { codex: 0.08, claude: 0.06, dsh: 0.05, 'glm-53': 0.03 },
  docs: { 'glm-53': 0.05, 'minimax-m3': 0.05, 'doubao-21': 0.05, 'kimi-k31': 0.04, grok: 0.03 },
  ops: { 'glm-53': 0.05, 'minimax-m3': 0.05, dsh: 0.05, codex: 0.05 },
  research: { grok: 0.08, 'doubao-21': 0.05, 'step-5': 0.05, claude: 0.04 },
  general: { 'glm-53': 0.03, 'minimax-m3': 0.03, 'step-5': 0.03, codex: 0.02 }
})

/**
 * Normalize a 4D utility configuration (preset name string or `{ preset, weights, stickySession, autoEscalateLowConfidence }`).
 * Guarantees weights are positive finite numbers summing to 1.0.
 */
export function normalizeBudgetUtilityConfig(raw) {
  let preset = DEFAULT_UTILITY_PRESET
  let custom = null
  let stickySession = true
  let autoEscalateLowConfidence = true
  let confidenceEscalationThreshold = 0.68

  if (typeof raw === 'string') {
    const p = raw.trim().toLowerCase()
    if (BUDGET_UTILITY_PRESETS[p]) preset = p
  } else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const p = String(raw.preset || '').trim().toLowerCase()
    if (BUDGET_UTILITY_PRESETS[p]) preset = p
    if (raw.weights && typeof raw.weights === 'object') {
      custom = raw.weights
    } else if (
      raw.quality !== undefined ||
      raw.cost !== undefined ||
      raw.latency !== undefined ||
      raw.stability !== undefined
    ) {
      custom = raw
    }
    if (typeof raw.stickySession === 'boolean') stickySession = raw.stickySession
    if (typeof raw.autoEscalateLowConfidence === 'boolean') {
      autoEscalateLowConfidence = raw.autoEscalateLowConfidence
    }
    if (raw.confidenceEscalationThreshold !== undefined) {
      const t = Number(raw.confidenceEscalationThreshold)
      if (Number.isFinite(t)) {
        confidenceEscalationThreshold = Math.max(0.4, Math.min(0.92, Number(t.toFixed(2))))
      }
    }
  }

  const base = BUDGET_UTILITY_PRESETS[preset] || BUDGET_UTILITY_PRESETS.balanced
  const rawW = {
    quality: Math.max(0, Number(custom?.quality ?? base.quality)),
    cost: Math.max(0, Number(custom?.cost ?? base.cost)),
    stability: Math.max(0, Number(custom?.stability ?? base.stability)),
    latency: Math.max(0, Number(custom?.latency ?? base.latency))
  }
  const sum = rawW.quality + rawW.cost + rawW.stability + rawW.latency
  const weights =
    sum > 0
      ? {
          quality: Number((rawW.quality / sum).toFixed(4)),
          cost: Number((rawW.cost / sum).toFixed(4)),
          stability: Number((rawW.stability / sum).toFixed(4)),
          latency: Number((rawW.latency / sum).toFixed(4))
        }
      : { ...BUDGET_UTILITY_PRESETS.balanced }

  return {
    preset: custom ? `${preset}-custom` : preset,
    weights,
    stickySession,
    autoEscalateLowConfidence,
    confidenceEscalationThreshold
  }
}

/**
 * Assess semantic task difficulty (`low` | `medium` | `high`) independent of raw text length.
 * Mirrors Jev's core finding: long boilerplate around trivial arithmetic/chores is `low`,
 * while terse security/concurrency/architecture/combinatorial prompts are `high`.
 */
export function assessSemanticDifficulty({ features = {}, role = 'implement', stepPrompt = '' } = {}) {
  const cleanRole = String(role || 'implement').trim().toLowerCase()
  const taskKind = String(features?.taskKind || 'general').toLowerCase()
  const scopeSize = String(features?.scopeSize || 'medium').toLowerCase()
  const riskLevel = String(features?.riskLevel || 'medium').toLowerCase()
  const effortHint = String(features?.effort || 'auto').toLowerCase()
  const txt = String(stepPrompt || '').toLowerCase()

  const semanticHardRe =
    /(?:并发|竞态|死锁|内存泄漏|安全漏洞|权限绕过|密码学|分布式|事务一致性|状态机|回滚|原子发布|验证工程|架构重构|根因|sigbus|race\s+condition|deadlock|consensus|combinatorial|proof|invariant|atomic|migration|zero-downtime|cryptograph)/i
  const semanticTrivialRe =
    /(?:改个文案|改一下文案|拼写|typo|重命名|移动文件|清理残留|加一行注释|格式对齐|bump\s+version|7\s*\+\s*5)/i

  if (semanticTrivialRe.test(txt) && !semanticHardRe.test(txt) && riskLevel !== 'high') {
    return 'low'
  }
  if (
    semanticHardRe.test(txt) ||
    cleanRole === 'architect' ||
    riskLevel === 'high' ||
    ['high', 'xhigh', 'max', 'ultra'].includes(effortHint) ||
    (scopeSize === 'large' && features?.needsCrossFile)
  ) {
    return 'high'
  }
  if (
    effortHint === 'low' ||
    scopeSize === 'small' ||
    (riskLevel === 'low' && ['docs', 'ops', 'general'].includes(taskKind) && cleanRole !== 'review')
  ) {
    return 'low'
  }
  return 'medium'
}

const LOCAL_REPO_RESEARCH_RE = new RegExp(
  [
    '(?:^|[\\s(\'"`:/])(?:\\/Users\\/|\\/home\\/|\\/opt\\/|\\/var\\/|\\/srv\\/|~\\/|C:\\\\)[\\w./-]+',
    '(?:本地仓库|当前仓库|本仓库|基线分支|当前\\s*HEAD|worktree|git\\s+(?:diff|log|status|show|blame|branch|rev-parse))',
    '\\b(?:commit|HEAD)\\s*(?:@|[:=])?\\s*[0-9a-f]{7,40}\\b',
    '(?:^|[\\s(\'"`])(?:src|tests?|lib|worker|extensions|packages|apps|bin|docs|scripts)\\/[a-zA-Z0-9._/-]+(?:\\.[a-zA-Z0-9]{1,8})?',
    '仓库\\s+\\/[\\w./-]+'
  ].join('|'),
  'i'
)

/**
 * Detect whether a `research` task inspects a local repository / worktree / source files
 * on disk (where `cloudOnly` web-research agents like `manus-research` have zero local
 * filesystem access and must be masked out before routing).
 */
export function isLocalRepoResearchTask(stepPrompt = '', { repo = '', cwd = '' } = {}) {
  const txt = String(stepPrompt || '').trim()
  if (!txt) return false
  if (LOCAL_REPO_RESEARCH_RE.test(txt)) return true
  const cleanRepo = String(repo || '').trim()
  if (cleanRepo && (txt.includes(`/${cleanRepo}`) || new RegExp(`(?:仓库|repo|分支|branch|代码|源码)[^\\n]{0,24}${cleanRepo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'i').test(txt))) {
    return true
  }
  const cleanCwd = String(cwd || '').trim()
  if (cleanCwd && txt.includes(cleanCwd)) return true
  return false
}

/**
 * Expand healthy candidate agents into valid joint `(agentId, model, effort)` arms.
 */
export function buildModelEffortArms({
  roster = [],
  role = 'implement',
  repo = '',
  stepPrompt = '',
  excludeVendors = [],
  recentInfraFailures = null,
  entries = [],
  now = Date.now(),
  forcedEffort = '',
  budgetPreset = 'balanced'
} = {}) {
  const cleanRole = String(role || 'implement').trim().toLowerCase()
  const blockCloudOnly = cleanRole !== 'research' || isLocalRepoResearchTask(stepPrompt, { repo })
  const excludedSet = new Set(
    (excludeVendors || []).map((v) => String(v || '').trim().toLowerCase()).filter(Boolean)
  )

  const INFRA_COOLDOWN_MS = 10 * 60 * 1000
  const infraFailCountByAgent = new Map()
  for (const e of entries || []) {
    if (!e || e.ok !== false || e.failureKind !== 'infra_error') continue
    const ts = Number(e.ts || 0)
    if (ts > 0 && now - ts <= INFRA_COOLDOWN_MS) {
      const aid = String(e.agentId || '').trim().toLowerCase()
      if (aid) infraFailCountByAgent.set(aid, (infraFailCountByAgent.get(aid) || 0) + 1)
    }
  }
  if (recentInfraFailures && typeof recentInfraFailures === 'object') {
    const iter =
      recentInfraFailures instanceof Map ? recentInfraFailures.entries() : Object.entries(recentInfraFailures)
    for (const [k, v] of iter) {
      const aid = String(k || '').trim().toLowerCase()
      const cnt = typeof v === 'number' ? v : Number(v?.count || 0)
      if (aid && cnt > 0) infraFailCountByAgent.set(aid, (infraFailCountByAgent.get(aid) || 0) + cnt)
    }
  }

  const maskedUnhealthyAgents = []
  const eligibleAgents = []
  const freeTierBackups = []
  for (const a of roster || []) {
    if (!a || !a.id) continue
    const aid = String(a.id).trim().toLowerCase()
    const vendor = String(a.vendor || '').trim().toLowerCase()
    if (!a.available || a.depleted) {
      maskedUnhealthyAgents.push({ agentId: a.id, reason: a.depleted ? 'depleted' : 'unavailable' })
      continue
    }
    if (a.cloudOnly && blockCloudOnly) {
      maskedUnhealthyAgents.push({
        agentId: a.id,
        reason: cleanRole === 'research' ? 'cloud_only_local_repo' : 'cloud_only_role_mismatch'
      })
      continue
    }
    if (excludedSet.has(vendor)) {
      maskedUnhealthyAgents.push({ agentId: a.id, reason: 'vendor_excluded' })
      continue
    }
    const infraHits = infraFailCountByAgent.get(aid) || 0
    if (infraHits >= 2) {
      // Mask out severely failing upstream nodes BEFORE softmax (Jev dynamic candidate masking)
      maskedUnhealthyAgents.push({ agentId: a.id, reason: `infra_cooldown(${infraHits})` })
      continue
    }
    if (a.isFreeTier) {
      freeTierBackups.push({ agent: a, infraHits })
      continue
    }
    eligibleAgents.push({ agent: a, infraHits })
  }

  // Demote free-tier plans to lowest-priority fallback: mask them out whenever any healthy
  // paid/primary agent survives, and fall back to them only if no paid agent is available.
  if (eligibleAgents.length > 0 && freeTierBackups.length > 0) {
    for (const { agent } of freeTierBackups) {
      maskedUnhealthyAgents.push({ agentId: agent.id, reason: 'free_tier_demoted' })
    }
  }
  const survivingPrimary = eligibleAgents.length > 0 ? eligibleAgents : freeTierBackups

  // Graceful fallback: if masking removed EVERY agent, keep available non-excluded agents with stability penalty
  const pool =
    survivingPrimary.length > 0
      ? survivingPrimary
      : (roster || [])
          .filter(
            (a) =>
              a &&
              a.id &&
              a.available &&
              !a.depleted &&
              (!a.cloudOnly || !blockCloudOnly) &&
              !excludedSet.has(String(a.vendor || '').trim().toLowerCase())
          )
          .map((agent) => ({ agent, infraHits: infraFailCountByAgent.get(String(agent.id).toLowerCase()) || 1 }))

  const cleanForcedEffort = String(forcedEffort || '').trim().toLowerCase()
  const arms = []
  for (const { agent, infraHits } of pool) {
    const aid = String(agent.id)
    const allowedEfforts = AGENT_EFFORT_SPACE[aid] || ['low', 'medium', 'high']
    const efforts =
      cleanForcedEffort && cleanForcedEffort !== 'auto'
        ? [allowedEfforts.includes(cleanForcedEffort) ? cleanForcedEffort : allowedEfforts.at(-1)]
        : allowedEfforts

    for (const effort of efforts) {
      // Follow native default model for Claude unless explicitly in `economy` budget preset
      let model = String(agent.defaultModel || '').trim()
      if (aid === 'claude') {
        const isEconomyPreset = String(budgetPreset || '').trim().toLowerCase() === 'economy'
        if (isEconomyPreset) {
          model = effort === 'high' ? 'opus' : 'sonnet'
        }
      }
      arms.push({
        armKey: `${aid}@${effort}`,
        agentId: aid,
        label: agent.label || aid,
        vendor: agent.vendor || '',
        model,
        effort,
        isFreeTier: Boolean(agent.isFreeTier),
        remainingPct: agent.remainingPct !== null && agent.remainingPct !== undefined ? Number(agent.remainingPct) : 65,
        infraHits
      })
    }
  }

  return { arms, maskedUnhealthyAgents }
}

function softmaxArms(items, temperature = 0.09) {
  if (!items.length) return []
  const maxU = Math.max(...items.map((x) => x.utility))
  const exps = items.map((x) => Math.exp((x.utility - maxU) / Math.max(0.01, temperature)))
  const sum = exps.reduce((a, b) => a + b, 0) || 1
  return items.map((x, idx) => ({
    ...x,
    probability: Number((exps[idx] / sum).toFixed(4))
  }))
}

/**
 * Score all `(agentId, model, effort)` arms under the 4D utility vector `w = (quality, cost, latency, stability)`
 * and apply low-confidence flagship/effort escalation when configured.
 */
export function routeWithBudgetUtility({
  role = 'implement',
  repo = '',
  features = {},
  stepPrompt = '',
  roster = [],
  entries = [],
  trustedRule = null,
  memfwHints = [],
  excludeVendors = [],
  recentVendors = [],
  recentInfraFailures = null,
  budgetUtility = null,
  calibrationTemperatures = null,
  forcedEffort = '',
  now = Date.now()
} = {}) {
  const t0 = Date.now()
  const cfg = normalizeBudgetUtilityConfig(budgetUtility)
  const cleanRole = String(role || 'implement').trim().toLowerCase()
  const taskKind = String(features?.taskKind || 'general').toLowerCase()
  const difficulty = assessSemanticDifficulty({ features, role: cleanRole, stepPrompt })

  const { arms, maskedUnhealthyAgents } = buildModelEffortArms({
    roster,
    role: cleanRole,
    repo,
    stepPrompt,
    excludeVendors,
    recentInfraFailures,
    entries,
    now,
    forcedEffort,
    budgetPreset: cfg.preset
  })

  if (arms.length === 0) {
    return {
      engine: 'jev-budget-router',
      difficulty,
      utilityPreset: cfg.preset,
      utilityWeights: cfg.weights,
      chosen: null,
      topArms: [],
      maskedUnhealthyAgents,
      confidence: 0,
      lowConfidence: true,
      escalated: false,
      escalationReason: null,
      requiresVerification: true,
      latencyMs: Date.now() - t0
    }
  }

  // Gather decayed verifier posteriors from FuguNano ledger (both agent-level and arm-level `agent@effort`)
  const agentStats = summarizeComboStats(entries, { role: cleanRole, repo, taskKind, now })
  const statByAgent = new Map()
  for (const s of agentStats) {
    if (!statByAgent.has(s.agentId)) statByAgent.set(s.agentId, s)
  }

  const armWinStats = new Map()
  for (const e of entries || []) {
    if (!e || e.failureKind === 'infra_error') continue
    if (String(e.role || '').toLowerCase() !== cleanRole) continue
    const eff = String(e.effort || '').trim().toLowerCase()
    if (!eff || eff === 'auto') continue
    const key = `${e.agentId}@${eff}`
    const prev = armWinStats.get(key) || { wins: 0, total: 0, elapsedSum: 0, elapsedCount: 0 }
    prev.total += 1
    if (e.ok) prev.wins += 1
    if (Number(e.elapsedMs) > 0) {
      prev.elapsedSum += Number(e.elapsedMs)
      prev.elapsedCount += 1
    }
    armWinStats.set(key, prev)
  }

  const cleanRepoLower = String(repo || '').trim().toLowerCase()
  const memfwBoostAgents = new Set()
  for (const h of memfwHints || []) {
    const title = String(h?.title || '').trim()
    const m = title.match(/\[FuguNano\s*编排规则\]\s*([^/\s:]+)\/([a-z]+)\s*[:：]\s*([a-zA-Z0-9._-]+)/i)
    if (!m) continue
    if (m[2].trim().toLowerCase() !== cleanRole) continue
    const scope = m[1].trim().toLowerCase()
    if (scope === 'global' || scope === '*' || (cleanRepoLower && scope === cleanRepoLower)) {
      memfwBoostAgents.add(m[3].trim().toLowerCase())
    }
  }

  const recentWindow = Array.isArray(recentVendors) ? recentVendors.slice(-6) : []
  const vendorHits = (vendor) => {
    const v = String(vendor || '').trim().toLowerCase()
    if (!v) return 0
    return recentWindow.filter((x) => String(x || '').trim().toLowerCase() === v).length
  }

  // Marginal quality gain of effort depends sharply on semantic difficulty (Pareto curve!)
  const effortQualityCurve =
    difficulty === 'low'
      ? { low: 0.02, medium: 0.03, high: 0.035 } // near-zero marginal gain on trivial tasks
      : difficulty === 'high'
        ? { low: -0.14, medium: 0.0, high: 0.10 } // high effort pays off strongly on hard tasks
        : { low: -0.04, medium: 0.03, high: 0.055 } // medium effort sits at the Pareto knee

  const scored = arms.map((arm) => {
    const meta = AGENT_BASE_COSTS[arm.agentId] || { tier: 'standard', unitCost: 3.0, speedScore: 0.75, baseQuality: 0.75 }
    const rolePrior = (FUGUNANO_ROLE_PRIORS[cleanRole]?.[arm.agentId] || 0) / 70 // 0..0.10
    const kindBonus = TASK_KIND_QUALITY_BONUS[taskKind]?.[arm.agentId] || 0
    const agentStat = statByAgent.get(arm.agentId)
    const armStat = armWinStats.get(arm.armKey)

    // 1. Quality dimension (0..1) — uncalibrated ceiling kept below 1.0 so `high` effort
    //    never saturates against `medium` on hard tasks (preserving true Pareto slope).
    let modelQuality = meta.baseQuality
    // Claude sonnet vs opus distinction
    if (arm.agentId === 'claude' && arm.model === 'sonnet') {
      modelQuality = 0.72
    }
    const effortDelta = effortQualityCurve[arm.effort] ?? 0
    let qualityScore = modelQuality + rolePrior * 0.6 + kindBonus * 0.75 + effortDelta
    if (agentStat && agentStat.runs > 0) {
      qualityScore = qualityScore * 0.65 + agentStat.posterior * 0.35
    }
    if (armStat && armStat.total >= 2) {
      const armRate = (armStat.wins + 1) / (armStat.total + 2)
      qualityScore = qualityScore * 0.7 + armRate * 0.3
    }
    if (trustedRule && trustedRule.agentId === arm.agentId) {
      qualityScore += 0.08
    }
    if (memfwBoostAgents.has(arm.agentId.toLowerCase())) {
      qualityScore += 0.05
    }
    // High-difficulty floor penalty for weak economy@low arms
    if (difficulty === 'high' && meta.tier === 'economy' && arm.effort === 'low') {
      qualityScore -= 0.08
    }
    qualityScore = Math.max(0.05, Math.min(1.0, qualityScore))

    // 2. Cost dimension (0..1, higher = cheaper)
    let baseUnit = meta.unitCost
    if (arm.agentId === 'claude' && arm.model === 'sonnet') baseUnit = 3.2
    const effectiveCost = baseUnit * (EFFORT_COST_MULTIPLIER[arm.effort] || 1.0)
    // Log-compressed cost score across [0.05 .. 16.0]
    const costScore = Math.max(0.02, Math.min(1.0, 1 - Math.log1p(effectiveCost) / Math.log1p(14)))

    // 3. Latency dimension (0..1, higher = faster)
    let latencyScore = meta.speedScore - (EFFORT_LATENCY_PENALTY[arm.effort] || 0.14)
    if (armStat && armStat.elapsedCount >= 2) {
      const avgSec = armStat.elapsedSum / armStat.elapsedCount / 1000
      const obsSpeed = Math.max(0.1, Math.min(1.0, 1 - avgSec / 300))
      latencyScore = latencyScore * 0.6 + obsSpeed * 0.4
    }
    latencyScore = Math.max(0.05, Math.min(1.0, latencyScore))

    // 4. Stability dimension (0..1, higher = more reliable)
    const quotaNorm = Math.max(0, Math.min(100, arm.remainingPct)) / 100
    const infraPen = arm.infraHits > 0 ? Math.min(0.45, arm.infraHits * 0.25) : 0
    const streak = vendorHits(arm.vendor)
    const streakPen = streak >= 3 ? 0.14 : streak >= 2 ? 0.07 : 0
    const freeTierPen = arm.isFreeTier ? 0.25 : 0
    const stabilityScore = Math.max(0.05, Math.min(1.0, 0.35 + quotaNorm * 0.65 - infraPen - streakPen - freeTierPen))

    // 4D Linear Utility Function: U = w_q * Q + w_c * C + w_l * L + w_s * S
    const utility =
      cfg.weights.quality * qualityScore +
      cfg.weights.cost * costScore +
      cfg.weights.latency * latencyScore +
      cfg.weights.stability * stabilityScore

    return {
      ...arm,
      costTier: meta.tier,
      effectiveCost: Number(effectiveCost.toFixed(2)),
      scores: {
        quality: Number(qualityScore.toFixed(4)),
        cost: Number(costScore.toFixed(4)),
        latency: Number(latencyScore.toFixed(4)),
        stability: Number(stabilityScore.toFixed(4))
      },
      utility: Number(utility.toFixed(4)),
      verifiedRuns: agentStat?.verifiedRuns || 0
    }
  })

  const ranked = softmaxArms(scored, 0.06).sort(
    (a, b) => b.utility - a.utility || b.probability - a.probability
  )
  let chosen = ranked[0]
  const runnerUp = ranked.find((x) => x.agentId !== chosen.agentId) || ranked[1] || null
  const topUtilityMargin = runnerUp ? Math.max(0, chosen.utility - runnerUp.utility) : 0.25
  // Arm-count-invariant normalized entropy certainty: 1 - H(p) / ln(K)
  const k = Math.max(2, ranked.length)
  const entropy = ranked.reduce((acc, item) => (item.probability > 0 ? acc - item.probability * Math.log(item.probability) : acc), 0)
  const certainty = Math.max(0, Math.min(1, 1 - entropy / Math.log(k)))
  const evidenceBonus = Math.min(0.24, (chosen.verifiedRuns || 0) * 0.07 + (trustedRule?.agentId === chosen.agentId ? 0.18 : 0))
  const rawConfidence = Math.max(0.2, Math.min(0.98, 0.50 + certainty * 0.28 + topUtilityMargin * 2.4 + evidenceBonus))
  const baselineConfidence = Number(rawConfidence.toFixed(3))
  const chosenTemperature =
    calibrationTemperatures && typeof calibrationTemperatures === 'object'
      ? resolveCalibrationTemperature(calibrationTemperatures, chosen)
      : 1
  // Apply ONLY binary logit temperature calibration matching router-calibration.mjs (`p_T = sigmoid(logit(p) / T)`),
  // without double-scaling arm softmax probabilities. Keep T === 1.0 / null bit-for-bit identical to baseline.
  const confidence =
    chosenTemperature !== 1
      ? Number(scaleConfidenceByTemperature(baselineConfidence, chosenTemperature).toFixed(6))
      : baselineConfidence
  const lowConfidence = confidence < cfg.confidenceEscalationThreshold

  // Pillar 4: Low-confidence automatic escalation on non-trivial work (never waste flagship on trivial low-difficulty chores)
  let escalated = false
  let escalationReason = null
  let requiresVerification = difficulty === 'high' || lowConfidence

  if (cfg.autoEscalateLowConfidence && lowConfidence && difficulty !== 'low') {
    const flagshipOrHigh = ranked.find(
      (a) =>
        (a.costTier === 'flagship' || a.costTier === 'standard') &&
        a.effort === 'high' &&
        a.scores.stability >= 0.55
    )
    if (flagshipOrHigh && flagshipOrHigh.armKey !== chosen.armKey) {
      chosen = { ...flagshipOrHigh }
      escalated = true
      escalationReason = 'low_confidence_flagship_guard'
      requiresVerification = true
    } else if (chosen.effort !== 'high') {
      const sameAgentHigh = ranked.find((a) => a.agentId === chosen.agentId && a.effort === 'high')
      if (sameAgentHigh) {
        chosen = { ...sameAgentHigh }
        escalated = true
        escalationReason = 'low_confidence_effort_bump'
        requiresVerification = true
      }
    }
  }

  return {
    engine: 'jev-budget-router',
    difficulty,
    utilityPreset: cfg.preset,
    utilityWeights: cfg.weights,
    chosen,
    topArms: ranked.slice(0, 6).map((a) => ({
      armKey: a.armKey,
      agentId: a.agentId,
      model: a.model,
      effort: a.effort,
      costTier: a.costTier,
      effectiveCost: a.effectiveCost,
      utility: a.utility,
      probability: a.probability,
      scores: a.scores
    })),
    maskedUnhealthyAgents,
    confidence,
    rawConfidence: baselineConfidence,
    calibrationTemperature: chosenTemperature,
    lowConfidence,
    escalated,
    escalationReason,
    requiresVerification,
    latencyMs: Date.now() - t0
  }
}

/**
 * Pillar 3: Resolve Session-Level Sticky Route (`thread.stickyRoutes[role]`).
 *
 * Preserves the locked `agentId + model + effort` across multi-turn / async_wakeup loops
 * of the same phase so prompt cache & tool conventions stay intact. Yields cleanly on:
 *   - `review` role (must stay cross-vendor paired, never sticky to implementer)
 *   - parallel fan-out (`isParallelFanOut === true`)
 *   - sticky disabled in config
 *   - upstream severe failure (depleted / unavailable / excluded / active infraCooldown)
 */
export function resolveStickySessionRoute({
  thread = null,
  role = 'implement',
  roster = [],
  excludeVendors = [],
  recentInfraFailures = null,
  isParallelFanOut = false,
  stickyEnabled = true,
  budgetPreset = ''
} = {}) {
  const cleanRole = String(role || 'implement').trim().toLowerCase()
  if (!stickyEnabled || !thread || typeof thread !== 'object') {
    return { hit: false, lock: null, breakReason: null }
  }
  if (cleanRole === 'review' || isParallelFanOut) {
    return { hit: false, lock: null, breakReason: cleanRole === 'review' ? 'cross_vendor_review' : 'parallel_fanout' }
  }
  const lock = thread.stickyRoutes?.[cleanRole] || null
  if (!lock || !lock.agentId) {
    return { hit: false, lock: null, breakReason: null }
  }

  const excludedSet = new Set(
    (excludeVendors || []).map((v) => String(v || '').trim().toLowerCase()).filter(Boolean)
  )
  // Expire legacy pre-v13.0 persisted `claude + sonnet` sticky locks unless explicitly in `economy` mode
  const effectivePreset = String(budgetPreset || lock.utilityPreset || DEFAULT_UTILITY_PRESET).trim().toLowerCase()
  if (
    String(lock.agentId || '').trim().toLowerCase() === 'claude' &&
    /^sonnet$/i.test(String(lock.model || '').trim()) &&
    effectivePreset !== 'economy'
  ) {
    return { hit: false, lock, breakReason: 'stale_claude_sonnet_downgrade' }
  }
  const agent = (roster || []).find((a) => a && a.id === lock.agentId) || null
  if (!agent || !agent.available || agent.depleted) {
    return { hit: false, lock, breakReason: 'upstream_unhealthy' }
  }
  if (excludedSet.has(String(agent.vendor || '').trim().toLowerCase())) {
    return { hit: false, lock, breakReason: 'vendor_excluded' }
  }
  if (recentInfraFailures && typeof recentInfraFailures === 'object') {
    const rawFail =
      recentInfraFailures instanceof Map
        ? recentInfraFailures.get(lock.agentId)
        : recentInfraFailures[lock.agentId]
    const failCount = typeof rawFail === 'number' ? rawFail : Number(rawFail?.count || 0)
    if (failCount >= 1) {
      return { hit: false, lock, breakReason: 'upstream_infra_cooldown' }
    }
  }

  return {
    hit: true,
    lock: {
      agentId: lock.agentId,
      model: lock.model || null,
      effort: lock.effort || null,
      armKey: lock.armKey || `${lock.agentId}@${lock.effort || 'auto'}`,
      lockedAt: lock.lockedAt || null,
      turnsReused: Number(lock.turnsReused || 0)
    },
    breakReason: null
  }
}

/**
 * Lock or refresh a thread's sticky route for a phase after routing resolves.
 */
export function recordStickySessionRoute(thread, { role = 'implement', agentId = '', model = '', effort = '', utilityPreset = '' } = {}) {
  const cleanRole = String(role || 'implement').trim().toLowerCase()
  if (!thread || typeof thread !== 'object' || !agentId || cleanRole === 'review') return null
  if (!thread.stickyRoutes || typeof thread.stickyRoutes !== 'object') {
    thread.stickyRoutes = {}
  }
  const prev = thread.stickyRoutes[cleanRole]
  const sameArm = prev && prev.agentId === agentId && (prev.effort || '') === (effort || '')
  const next = {
    agentId,
    model: model || '',
    effort: effort || 'auto',
    armKey: `${agentId}@${effort || 'auto'}`,
    utilityPreset: utilityPreset || prev?.utilityPreset || DEFAULT_UTILITY_PRESET,
    lockedAt: sameArm && prev.lockedAt ? prev.lockedAt : Date.now(),
    updatedAt: Date.now(),
    turnsReused: sameArm ? Number(prev.turnsReused || 0) + 1 : 0
  }
  thread.stickyRoutes[cleanRole] = next
  return next
}

/**
 * Pillar 4b: Zero-Training `memfw` Flywheel Draft Builder.
 *
 * When a high-difficulty / flagship / escalated run completes AND passes independent verification
 * (`sa-verify` receipt PASS or cross-vendor `reviewVerdict === 'approved'`), distills a zero-secret
 * reusable experience candidate ready for Conductor's real-time `memfw` Memory Confirmation Card.
 * Future similar tasks can then be solved by a lower-cost economy arm with this experience recalled.
 */
export function buildFlywheelExperienceDraft({
  domain = '',
  taskKind = 'general',
  difficulty = 'medium',
  armKey = '',
  costTier = 'standard',
  escalated = false,
  verificationReceipt = null,
  reviewVerdict = '',
  patternSummary = ''
} = {}) {
  const receiptPassed = verificationReceipt?.verdict === 'PASS'
  const reviewPassed = String(reviewVerdict || '').trim().toLowerCase() === 'approved'
  if (!receiptPassed && !reviewPassed) {
    return { eligible: false, reason: 'unverified_outcome', draft: null }
  }
  if (!escalated && costTier !== 'flagship' && difficulty !== 'high') {
    return { eligible: false, reason: 'routine_not_flywheel_worthy', draft: null }
  }

  const cleanDomain = String(domain || 'global').trim().slice(0, 64) || 'global'
  const cleanKind = String(taskKind || 'general').trim().toLowerCase().slice(0, 32)
  const cleanPattern = String(patternSummary || '').trim().replace(/\s+/g, ' ').slice(0, 400)
  if (!cleanPattern) {
    return { eligible: false, reason: 'missing_pattern_summary', draft: null }
  }

  const receiptHash = verificationReceipt?.receiptSha256
    ? String(verificationReceipt.receiptSha256).slice(0, 16)
    : ''

  return {
    eligible: true,
    reason: escalated ? 'escalated_verified_pass' : 'flagship_verified_pass',
    draft: {
      kind: 'flywheel_experience',
      title: `[Flywheel 经验] ${cleanDomain}/${cleanKind}: ${armKey || 'verified'} 解法沉淀`,
      domain: cleanDomain,
      taskKind: cleanKind,
      difficulty,
      verifiedArm: armKey || '',
      costTier,
      escalated: Boolean(escalated),
      verificationReceiptSha256: receiptHash,
      reviewVerdict: reviewPassed ? 'approved' : '',
      summary: cleanPattern,
      targetNextTier: 'economy',
      requiresUserConfirm: true
    }
  }
}
