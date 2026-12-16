/**
 * decision-model.mjs — Pluggable Sakana-Fugu / NVIDIA Nemotron 3.5 Decision Adapter (v5.4.0)
 *
 * Online routing decision layer decoupled from local Qwen text generation:
 * - `local-bandit` (default, <2ms CPU): Deterministic Contextual Bandit fusing
 *   FuguNano training-free priors, task-feature affinity, 14d-decayed verifier posterior,
 *   memfw recalled routing hints, and CodexBar quota margin into calibrated probabilities.
 * - `nemotron-api`: Calls NVIDIA Nemotron 3.5 Decision via OpenRouter / NVIDIA NIM /
 *   OpenAI-compatible Decision API, fusing returned option probabilities with FuguNano
 *   verifier posterior & CodexBar hard-stop filtering.
 * - `local-http`: Calls a local self-hosted Nemotron 3.5 Decision / custom decision service
 *   (e.g. `http://127.0.0.1:8094/v1/decide` on M5 MPS or Homelab CUDA GPU node).
 *
 * Security & Honesty invariants:
 * - API keys are read ONLY from environment variables (`DECISION_MODEL_API_KEY`,
 *   `NVIDIA_API_KEY`, `OPENROUTER_API_KEY`) — never stored in policy files or logged.
 * - Strict fail-open: unreachable/slow/malformed external decision endpoints fall back
 *   transparently to `local-bandit` with an explicit `fallbackReason`.
 * - Never selects a depleted, unavailable, or hallucinated agent ID.
 */

import {
  FUGUNANO_ROLE_PRIORS,
  summarizeComboStats
} from './routing-learner.mjs'

export const VALID_DECISION_BACKENDS = Object.freeze(['local-bandit', 'nemotron-api', 'local-http'])
export const DEFAULT_DECISION_BACKEND = 'local-bandit'
export const DEFAULT_DECISION_MODEL = 'nvidia/nemotron-3.5-decision-8b'
export const DEFAULT_LOCAL_DECISION_URL = 'http://127.0.0.1:8094/v1/decide'
export const DEFAULT_OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions'
export const DEFAULT_CONFIDENCE_THRESHOLD = 0.72

/**
 * Training-free task-feature affinity table (Sakana-Fugu style lightweight prior):
 * biases each agent slightly toward task kinds where its native toolchain excels.
 */
const TASK_KIND_AFFINITY = Object.freeze({
  ui: { claude: 4, codex: 3, cursor: 3, 'step-5': 2 },
  backend: { codex: 4, claude: 4, dsh: 3, 'step-5': 2 },
  refactor: { claude: 5, codex: 4, 'step-5': 4 },
  test: { codex: 5, claude: 3, dsh: 2 },
  debug: { codex: 5, dsh: 4, claude: 3 },
  docs: { claude: 3, grok: 3, 'kimi-k31': 3, 'doubao-21': 2 },
  ops: { codex: 4, claude: 3, dsh: 3 },
  research: { grok: 5, claude: 4, 'step-5': 4, 'doubao-21': 3 },
  general: { codex: 2, claude: 2 }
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
  now = Date.now(),
  confidenceThreshold = DEFAULT_CONFIDENCE_THRESHOLD
} = {}) {
  const t0 = Date.now()
  const cleanRole = String(role || 'implement').trim().toLowerCase()
  const taskKind = String(features?.taskKind || 'general').toLowerCase()
  const scopeSize = String(features?.scopeSize || 'medium').toLowerCase()
  const excludedSet = new Set((excludeVendors || []).map((v) => String(v || '').trim().toLowerCase()).filter(Boolean))

  const usable = (roster || []).filter((a) => {
    if (!a || !a.id || !a.available || a.depleted) return false
    if (a.cloudOnly && cleanRole !== 'research') return false
    if (excludedSet.has(String(a.vendor || '').trim().toLowerCase())) return false
    return true
  })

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

  const scored = usable.map((a) => {
    const rolePrior = FUGUNANO_ROLE_PRIORS[cleanRole]?.[a.id] || 0
    const kindAffinity = TASK_KIND_AFFINITY[taskKind]?.[a.id] || 0
    const stat = bestStatByAgent.get(a.id) || null
    const posteriorScore = stat ? stat.posterior * 36 : 14 // neutral beta prior for unseen agents
    const verifiedBonus = stat ? Math.min(12, stat.verifiedRuns * 4) : 0
    const taskMatchBonus = stat && stat.taskKindMatches > 0 ? 5 : 0
    const trustedBoost = trustedRule && trustedRule.agentId === a.id ? 14 : 0
    const memfwBoost = memfwRuleBoostByAgent.get(a.id.toLowerCase()) || 0
    const quotaPct = a.remainingPct !== null && a.remainingPct !== undefined ? Number(a.remainingPct) : 65
    const quotaMargin = (Math.max(0, Math.min(100, quotaPct)) / 100) * 6
    // Bounded UCB exploration bonus: mild boost for untested agents when we have history
    const agentRuns = stat ? stat.runs : 0
    const ucbBonus = totalRoleRuns >= 3 ? Math.min(4.5, 2.2 * Math.sqrt(Math.log(totalRoleRuns + 1) / (agentRuns + 1))) : 0
    // Prefer high-context models slightly for large multi-file tasks
    const largeScopeBonus =
      scopeSize === 'large' && ['claude', 'step-5', 'codex'].includes(a.id) ? 3 : 0

    const rawScore =
      rolePrior +
      kindAffinity +
      posteriorScore +
      verifiedBonus +
      taskMatchBonus +
      trustedBoost +
      memfwBoost +
      quotaMargin +
      ucbBonus +
      largeScopeBonus

    return {
      agentId: a.id,
      label: a.label || a.id,
      vendor: a.vendor || '',
      model: (trustedRule?.agentId === a.id && trustedRule.model) || stat?.model || '',
      effort:
        (trustedRule?.agentId === a.id && trustedRule.effort && trustedRule.effort !== 'auto'
          ? trustedRule.effort
          : stat?.effort && stat.effort !== 'auto'
            ? stat.effort
            : scopeSize === 'large'
              ? 'high'
              : 'auto'),
      context:
        (trustedRule?.agentId === a.id && trustedRule.context && trustedRule.context !== 'auto'
          ? trustedRule.context
          : stat?.context && stat.context !== 'auto'
            ? stat.context
            : scopeSize === 'large'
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

function parseExternalDecisionResponse(data, allowedIds) {
  if (!data || typeof data !== 'object') return null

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
    now,
    confidenceThreshold: cleanThreshold
  })

  if (cleanBackend === 'local-bandit' || !bandit.chosen || typeof fetchImpl !== 'function') {
    return bandit
  }

  const t0 = Date.now()
  const usable = (roster || []).filter((a) => {
    if (!a || !a.id || !a.available || a.depleted) return false
    if (a.cloudOnly && String(role || '').toLowerCase() !== 'research') return false
    return true
  })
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
  const apiKey =
    env?.DECISION_MODEL_API_KEY ||
    env?.NVIDIA_API_KEY ||
    env?.OPENROUTER_API_KEY ||
    ''

  if (cleanBackend === 'nemotron-api' && !apiKey) {
    return {
      ...bandit,
      fallbackReason: 'missing_api_key_env'
    }
  }

  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), Math.max(500, Number(timeoutMs) || 2500))
  timer.unref?.()

  try {
    const headers = { 'Content-Type': 'application/json' }
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`

    const body =
      cleanBackend === 'local-http'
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

    return {
      engine: cleanBackend === 'local-http' ? `nemotron-local:${sanitizeDecisionModel(model)}` : `nemotron-api:${sanitizeDecisionModel(model)}`,
      chosen: top,
      probabilities: fused.slice(0, 5),
      confidence,
      lowConfidence,
      shouldAskConfirm: Boolean(lowConfidence || features?.riskLevel === 'high'),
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
  timeoutMs = 3000,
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
    timeoutMs,
    fetchImpl,
    env
  })
  const cleanBackend = sanitizeDecisionBackend(backend)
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
