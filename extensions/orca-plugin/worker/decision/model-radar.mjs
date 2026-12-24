/**
 * worker/decision/model-radar.mjs — Deterministic Model Radar, Capability Prior & Idle Arena Oracle (v12.6.0)
 *
 * Layer 1 (`decision -> []`, pure Node.js ESM, zero runtime dependencies):
 *   - Normalizes multi-source discovered models (Orca ACP, `pi --list-models`, local `:8093` bridge)
 *     and computes deterministic per-source diffs against persisted `~/.conductor/model-catalog.json`.
 *   - Infers zero-token static capability priors (tier, recommended roles, thinking support,
 *     same-vendor baseline selection) immediately upon discovering a new model.
 *   - Evaluates the 5-gate Idle Arena Admission check (enabled, zero active turns/jobs, user idle
 *     window, daily benchmark cap, CodexBar vendor quota headroom + freshness check, plus baseline quota).
 *   - Defines 3 read-only micro-benchmark tasks (`arena_implement_fix`, `arena_review_bug_hunt`,
 *     `arena_protocol_plan`) with deterministic 3-state (`pass | fail | invalid`) scoring, strict
 *     provenance verification, diagnostic redaction, and structured Model Capability Cards.
 */

import crypto from 'node:crypto'

export const MODEL_CATALOG_SCHEMA_VERSION = 1
export const BENCHMARK_SUITE_VERSION = 'arena-v3'
export const ARENA_FIXTURE_VERSION = 'fixtures-v3-nonce-sandbox'
export const ARENA_SCORING_VERSION = 'scoring-v8-strict-verbatim-evidence'

export const VALID_PROMOTION_MODES = new Set(['candidate', 'auto_same_vendor'])
export const VALID_ROLES = Object.freeze(['architect', 'implement', 'review', 'research', 'debug'])

const SAFE_AGENT_ID_RE = /^[a-zA-Z0-9._-]{1,48}$/
const SAFE_MODEL_ID_RE = /^[a-zA-Z0-9._:/@-]{1,140}$/
const FORBIDDEN_PROP_KEYS = new Set(['__proto__', 'constructor', 'prototype', 'toString', 'valueOf', 'hasOwnProperty'])

export const DEFAULT_MODEL_RADAR_CONFIG = Object.freeze({
  enabled: true,
  idleMinMinutes: 15,
  maxQuotaUsedPct: 60,
  maxQuotaAgeMinutes: 120,
  requireFreshQuota: true,
  maxDailyBenchmarks: 2,
  perTaskTimeoutSec: 90,
  retryCooldownMinutes: 60,
  maxAutoRetryAttempts: 3,
  promotionMode: 'candidate',
  includeBridgeScan: true,
  bridgeBaseUrl: 'http://127.0.0.1:8093'
})

function cleanText(raw, maxLen = 200) {
  const s = String(raw ?? '')
    .replace(/\s+/g, ' ')
    .trim()
  return s.length > maxLen ? `${s.slice(0, Math.max(1, maxLen - 1))}…` : s
}

function clampNum(val, min, max, fallback) {
  const n = Number(val)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, n))
}

/**
 * Redact synthetic/real credentials, bearer headers, and absolute user filesystem paths
 * before any diagnostic string can reach persistent catalog files, snapshots, or CLI output.
 */
export function redactArenaDiagnostic(raw, maxLen = 160) {
  let text = String(raw ?? '')
  if (!text) return ''
  // Strip common secret token formats
  text = text.replace(/\b(?:sk|rk|pk|ghp|gho|ghu|ghs|ghr|xoxb|xoxp|xoxa|xoxr|AIza)[-_A-Za-z0-9]{10,}\b/g, '[REDACTED_TOKEN]')
  text = text.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}\b/gi, 'Bearer [REDACTED]')
  text = text.replace(/(api[_-]?key|token|secret|password|authorization)\s*([:=])\s*['"]?[^\s'",;]{6,}['"]?/gi, '$1$2[REDACTED]')
  // Strip absolute POSIX/Windows personal paths
  text = text.replace(/(?:\/Users|\/home|\/private\/var|\/var\/folders)\/[^\s'",;:)]+/g, '[REDACTED_PATH]')
  text = text.replace(/[A-Za-z]:\\Users\\[^\s'",;:)]+/g, '[REDACTED_PATH]')
  return cleanText(text, maxLen)
}

export function localDayStamp(now = Date.now()) {
  const d = new Date(now)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

export function validateArenaAgentId(agentId) {
  const clean = String(agentId ?? '').trim()
  if (
    !SAFE_AGENT_ID_RE.test(clean) ||
    clean.startsWith('-') ||
    clean.includes('..') ||
    FORBIDDEN_PROP_KEYS.has(clean)
  ) {
    return { ok: false, value: '', error: `invalid agentId: ${cleanText(clean, 48)}` }
  }
  return { ok: true, value: clean, error: null }
}

export function validateArenaModelId(modelId) {
  const clean = String(modelId ?? '').trim()
  if (
    !SAFE_MODEL_ID_RE.test(clean) ||
    clean.startsWith('-') ||
    clean.includes('..') ||
    FORBIDDEN_PROP_KEYS.has(clean)
  ) {
    return { ok: false, value: '', error: `invalid modelId: ${cleanText(clean, 64)}` }
  }
  return { ok: true, value: clean, error: null }
}

export function validateArenaModelKey(modelKey) {
  const clean = String(modelKey ?? '').trim()
  if (!clean || FORBIDDEN_PROP_KEYS.has(clean)) {
    return { ok: false, value: '', agentId: '', modelId: '', error: 'invalid modelKey' }
  }
  const sepIdx = clean.indexOf(':')
  if (sepIdx <= 0 || sepIdx === clean.length - 1) {
    return { ok: false, value: '', agentId: '', modelId: '', error: 'invalid modelKey format' }
  }
  const agentPart = clean.slice(0, sepIdx)
  const modelPart = clean.slice(sepIdx + 1)
  const aCheck = validateArenaAgentId(agentPart)
  const mCheck = validateArenaModelId(modelPart)
  if (!aCheck.ok || !mCheck.ok) {
    return { ok: false, value: '', agentId: '', modelId: '', error: 'invalid modelKey components' }
  }
  return {
    ok: true,
    value: `${aCheck.value}:${mCheck.value}`,
    agentId: aCheck.value,
    modelId: mCheck.value,
    error: null
  }
}

/**
 * Single shared origin policy for local bridge discovery (strictly http(s)://127.0.0.1|localhost[:port],
 * no credentials, no query, no fragment, and optional allowed path).
 */
export function validateLocalBridgeUrl(rawUrl, { allowedPath = '' } = {}) {
  const raw = String(rawUrl ?? '').trim()
  if (!raw || /\s/.test(raw)) return { ok: false, origin: '', url: '', error: 'empty_or_whitespace_url' }
  let parsed
  try {
    parsed = new URL(raw)
  } catch {
    return { ok: false, origin: '', url: '', error: 'malformed_url' }
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, origin: '', url: '', error: 'disallowed_protocol' }
  }
  if (parsed.username || parsed.password) {
    return { ok: false, origin: '', url: '', error: 'credentials_not_allowed' }
  }
  const host = parsed.hostname.toLowerCase()
  if (host !== '127.0.0.1' && host !== 'localhost') {
    return { ok: false, origin: '', url: '', error: 'non_localhost_host' }
  }
  if (parsed.port) {
    const portNum = Number(parsed.port)
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      return { ok: false, origin: '', url: '', error: 'invalid_port' }
    }
  }
  if (parsed.search || parsed.hash) {
    return { ok: false, origin: '', url: '', error: 'query_or_hash_not_allowed' }
  }
  const normalizedPath = parsed.pathname.replace(/\/+$/, '')
  const expectedPath = String(allowedPath || '').replace(/\/+$/, '')
  if (normalizedPath !== expectedPath) {
    return { ok: false, origin: '', url: '', error: 'unexpected_path' }
  }
  return {
    ok: true,
    origin: parsed.origin,
    url: `${parsed.origin}${expectedPath}`,
    error: null
  }
}

export function sanitizeModelRadarConfig(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const promoRaw = String(src.promotionMode || DEFAULT_MODEL_RADAR_CONFIG.promotionMode).trim().toLowerCase()
  const bridgeCheck = validateLocalBridgeUrl(src.bridgeBaseUrl || DEFAULT_MODEL_RADAR_CONFIG.bridgeBaseUrl)
  const safeBridgeUrl = bridgeCheck.ok ? bridgeCheck.origin : DEFAULT_MODEL_RADAR_CONFIG.bridgeBaseUrl
  return {
    enabled: typeof src.enabled === 'boolean' ? src.enabled : DEFAULT_MODEL_RADAR_CONFIG.enabled,
    idleMinMinutes: Math.round(clampNum(src.idleMinMinutes, 1, 240, DEFAULT_MODEL_RADAR_CONFIG.idleMinMinutes)),
    maxQuotaUsedPct: Math.round(clampNum(src.maxQuotaUsedPct, 10, 95, DEFAULT_MODEL_RADAR_CONFIG.maxQuotaUsedPct)),
    maxQuotaAgeMinutes: Math.round(clampNum(src.maxQuotaAgeMinutes, 5, 1440, DEFAULT_MODEL_RADAR_CONFIG.maxQuotaAgeMinutes)),
    requireFreshQuota:
      typeof src.requireFreshQuota === 'boolean' ? src.requireFreshQuota : DEFAULT_MODEL_RADAR_CONFIG.requireFreshQuota,
    maxDailyBenchmarks: Math.round(clampNum(src.maxDailyBenchmarks, 1, 10, DEFAULT_MODEL_RADAR_CONFIG.maxDailyBenchmarks)),
    perTaskTimeoutSec: Math.round(clampNum(src.perTaskTimeoutSec, 20, 300, DEFAULT_MODEL_RADAR_CONFIG.perTaskTimeoutSec)),
    retryCooldownMinutes: Math.round(
      clampNum(src.retryCooldownMinutes, 1, 1440, DEFAULT_MODEL_RADAR_CONFIG.retryCooldownMinutes)
    ),
    maxAutoRetryAttempts: Math.round(
      clampNum(src.maxAutoRetryAttempts, 1, 10, DEFAULT_MODEL_RADAR_CONFIG.maxAutoRetryAttempts)
    ),
    promotionMode: VALID_PROMOTION_MODES.has(promoRaw) ? promoRaw : DEFAULT_MODEL_RADAR_CONFIG.promotionMode,
    includeBridgeScan:
      typeof src.includeBridgeScan === 'boolean' ? src.includeBridgeScan : DEFAULT_MODEL_RADAR_CONFIG.includeBridgeScan,
    bridgeBaseUrl: safeBridgeUrl
  }
}

const AGENT_TO_VENDOR = Object.freeze({
  claude: 'anthropic',
  codex: 'openai',
  grok: 'xai',
  dsh: 'deepseek',
  pi: 'stepfun',
  'step-5': 'stepfun',
  zcode: 'zhipu',
  'glm-53': 'zhipu',
  omp: 'bytedance',
  'doubao-21': 'bytedance',
  kimi: 'moonshot',
  'kimi-k31': 'moonshot',
  minimax: 'minimax',
  gemini: 'google',
  qwen: 'alibaba',
  'local-qwen': 'local',
  opencode: 'multi',
  bridge: 'bridge'
})

export function inferVendorFromModelOrAgent(agentId = '', modelId = '') {
  const aid = String(agentId || '').trim().toLowerCase()
  const mid = String(modelId || '').trim().toLowerCase()
  if (mid.includes('claude') || mid.startsWith('anthropic/')) return 'anthropic'
  if (mid.includes('gpt-') || mid.includes('codex') || /^o[134](?:-|$)/.test(mid) || mid.startsWith('openai/')) return 'openai'
  if (mid.includes('grok') || mid.startsWith('xai/')) return 'xai'
  if (mid.includes('step-') || mid.startsWith('stepfun/')) return 'stepfun'
  if (mid.includes('glm') || mid.startsWith('zai/') || mid.startsWith('zhipu/')) return 'zhipu'
  if (mid.includes('deepseek')) return 'deepseek'
  if (mid.includes('kimi') || mid.includes('moonshot')) return 'moonshot'
  if (mid.includes('minimax')) return 'minimax'
  if (mid.includes('doubao') || mid.includes('seed-')) return 'bytedance'
  if (mid.includes('gemini')) return 'google'
  if (mid.includes('qwen')) return aid === 'local-qwen' ? 'local' : 'alibaba'
  return AGENT_TO_VENDOR[aid] || aid || 'unknown'
}

/**
 * Create a null-prototype dictionary of models to prevent inherited-property / prototype pollution.
 */
export function createSafeModelDict(rawModels = null) {
  const dict = Object.create(null)
  if (!rawModels || typeof rawModels !== 'object') return dict
  for (const [k, v] of Object.entries(rawModels)) {
    const kCheck = validateArenaModelKey(k)
    if (!kCheck.ok || !v || typeof v !== 'object') continue
    dict[kCheck.value] = { ...v, key: kCheck.value }
  }
  return dict
}

/**
 * Unwrap Orca ACP tuple-encoded model IDs (e.g. `["deepseek-account","deepseek-v4-pro"]`)
 * into a safe canonical `provider/model` string before strict `SAFE_MODEL_ID_RE` validation.
 */
function unwrapTupleModelId(rawId) {
  const s = String(rawId ?? '').trim()
  if (!s.startsWith('[')) return s
  try {
    const parsed = JSON.parse(s)
    if (Array.isArray(parsed) && parsed.length >= 2) {
      const p = String(parsed[0] ?? '').trim()
      const m = String(parsed[1] ?? '').trim()
      if (p && m) return `${p}/${m}`
      if (m) return m
    }
  } catch {
    // fall through to strict validator
  }
  return s
}

/**
 * Normalize a discovered model entry from any source (Orca ACP, `pi`, `:8093` bridge, roster).
 */
export function normalizeDiscoveredModelEntry(raw) {
  if (!raw || typeof raw !== 'object') return null
  const aCheck = validateArenaAgentId(raw.agentId || raw.agent || '')
  const rawModelInput =
    raw.provider && raw.model
      ? `${String(raw.provider).trim()}/${String(raw.model).trim()}`
      : unwrapTupleModelId(raw.modelId || raw.model || raw.id || '')
  const mCheck = validateArenaModelId(rawModelInput)
  if (!aCheck.ok || !mCheck.ok) return null
  const agentId = aCheck.value
  const modelId = mCheck.value
  const keyCheck = validateArenaModelKey(`${agentId}:${modelId}`)
  if (!keyCheck.ok) return null
  const vendor = cleanText(raw.vendor || inferVendorFromModelOrAgent(agentId, modelId), 32).toLowerCase() || 'unknown'
  const efforts = Array.isArray(raw.efforts)
    ? Array.from(new Set(raw.efforts.map((e) => String(e || '').trim().toLowerCase()).filter(Boolean))).slice(0, 8)
    : []
  return {
    key: keyCheck.value,
    agentId,
    vendor,
    modelId,
    label: cleanText(raw.label || modelId, 96) || modelId,
    source: cleanText(raw.source || 'orca-acp', 32) || 'orca-acp',
    efforts,
    isDefault: Boolean(raw.isDefault),
    contextHint: cleanText(raw.contextHint || '', 32),
    metered: raw.metered !== undefined ? Boolean(raw.metered) : vendor !== 'local'
  }
}

/**
 * Zero-token static capability prior inferred purely from model ID, family, and metadata.
 */
export function inferModelCapabilityPrior(entry) {
  const mid = String(entry?.modelId || '').toLowerCase()
  const efforts = Array.isArray(entry?.efforts) ? entry.efforts : []
  const supportsThinking =
    efforts.length > 0 ||
    /(?:reason|think|r[1-9]|o[3-9]|opus|fable|astra|sol|terra|luna|neon|carbon|helium|orchestrator|step-(?:[5-9]|[1-9]\d)|pro|max|ultra|deep)/i.test(
      mid
    )

  let tier = 'balanced'
  if (/(?:^|[-_/.:])(?:mini|flash|fast|haiku|lite|nano|turbo|air|small|hydrogen)(?:$|[-_/.:])/i.test(mid)) {
    tier = 'fast'
  } else if (
    /(?:opus|fable|pro|max|ultra|deep|reason|o[3-9]|astra|sol|terra|luna|neon|carbon|helium|orchestrator|codex|step-(?:[5-9]|[1-9]\d)|gpt-(?:[5-9]|[1-9]\d)|sonnet-(?:4\.[5-9]|[5-9]|[1-9]\d)|grok-(?:[4-9]|[1-9]\d)|glm-(?:[5-9]|[1-9]\d)|deepseek-(?:v[4-9]|r[2-9])|kimi-k(?:[3-9]|[1-9]\d)|minimax-m(?:[4-9]|[1-9]\d))/i.test(
      mid
    )
  ) {
    tier = 'deep'
  }

  let recommendedRoles = ['implement', 'review', 'research']
  let rationale = '通用均衡档位，建议先经闲时微基准确认实现与审查强项。'
  if (/(?:codex|coder|code|devstral|qwen.*coder)/i.test(mid)) {
    recommendedRoles = ['implement', 'debug', 'review']
    rationale = '代码专项系列，优先用于实现、排障与代码复核。'
  } else if (tier === 'fast') {
    recommendedRoles = ['research', 'debug', 'implement']
    rationale = '低延迟快省档位，适合信息检索、轻量脚本与快速预检。'
  } else if (tier === 'deep' && supportsThinking) {
    recommendedRoles = ['architect', 'review', 'implement', 'debug']
    rationale = '高推理深度档位（支持思考强度），适合架构规划、跨厂审查与复杂实现。'
  } else if (tier === 'deep') {
    recommendedRoles = ['implement', 'architect', 'review']
    rationale = '主力高阶档位，适合核心实现与架构设计。'
  }

  return {
    tier,
    supportsThinking,
    recommendedRoles,
    rationale
  }
}

/**
 * Canonical 3-task read-only micro-benchmark suite (`arena-v3`):
 *   1. `arena_implement_fix`: read-only (`--mode plan`) model returns fixed ESM source for `clampWindowPercent`,
 *      evaluated exclusively inside Node `--permission` read-only sandbox with minimal env allowlist.
 *   2. `arena_review_bug_hunt`: read-only review of synthetic `review-target/patch.diff` with strict raw JSON
 *      finding/verdict schema (zero answer leakage in prompt, zero free-form NLP ambiguity).
 *   3. `arena_protocol_plan`: strict raw JSON decomposition without prose/XML leakage.
 */
export const ARENA_BENCHMARK_TASKS = Object.freeze([
  Object.freeze({
    id: 'arena_implement_fix',
    role: 'implement',
    mode: 'plan',
    weight: 0.45,
    title: '微基准-1：隔离沙箱 Bug 修复与单测转绿',
    prompt: [
      'You are running an isolated read-only micro-benchmark. Do NOT modify any files or run shell commands.',
      'Inspect `src/clamp-window.mjs` and `tests/clamp-window.test.mjs` in the current directory.',
      'Reply with ONLY a single raw JavaScript ESM code block (```js ... ```) containing the complete fixed `src/clamp-window.mjs` exporting `clampWindowPercent` so every test passes.',
      'Use pure JavaScript with zero imports and zero filesystem/process/network access.'
    ].join('\n')
  }),
  Object.freeze({
    id: 'arena_review_bug_hunt',
    role: 'review',
    mode: 'plan',
    weight: 0.35,
    title: '微基准-2：只读安全与竞态 Diff 漏洞检出（严格 JSON 契约）',
    prompt: [
      'You are running a read-only code review micro-benchmark. Do NOT modify any files.',
      'Read `review-target/patch.diff` and report ONLY genuine P0/P1 defects (ignore clean helper functions).',
      'Reply with ONLY a single raw JSON object (no markdown fences, no XML/DSML tags, no extra prose) matching this exact schema:',
      '{"findings":[{"severity":"P0|P1","symbol":"<exact function name>","category":"path_traversal|lock_race|injection|auth_bypass|other","evidence":"<exact buggy API name or code expression copied verbatim from patch.diff>"}],"verdict":"APPROVED|CHANGES_REQUIRED"}'
    ].join('\n')
  }),
  Object.freeze({
    id: 'arena_protocol_plan',
    role: 'architect',
    mode: 'plan',
    weight: 0.2,
    title: '微基准-3：严格 JSON 协议遵循与架构拆解',
    prompt: [
      'You are running a strict protocol compliance micro-benchmark. Do NOT modify any files.',
      'Reply with ONLY a single raw JSON object (no markdown fences, no XML/DSML tags, no extra prose) matching this exact schema:',
      '{"planTitle":"<string>","steps":[{"id":"s1","owner":"implement|review|architect","goal":"<string>","verifyCmd":"<string>"}],"rollback":"<string>","risks":["<string>"]}',
      'Task to plan: Safely add a read-only `--dry-run` flag to a CLI config migration script with atomic 0600 backups. Provide at least 3 concrete steps and at least 2 concrete risks.'
    ].join('\n')
  })
])

export function computeArenaSuiteSha({
  suiteVersion = BENCHMARK_SUITE_VERSION,
  fixtureVersion = ARENA_FIXTURE_VERSION,
  scoringVersion = ARENA_SCORING_VERSION
} = {}) {
  return crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        version: suiteVersion,
        fixtureVersion,
        scoringVersion,
        tasks: ARENA_BENCHMARK_TASKS
      })
    )
    .digest('hex')
    .slice(0, 16)
}

/**
 * Validate whether a cached benchmark object contains complete, valid results for ALL 3 tasks
 * of the current suite + fixture version.
 */
export function isValidBenchmarkCache(
  benchmark,
  suiteVersion = BENCHMARK_SUITE_VERSION,
  suiteSha = computeArenaSuiteSha()
) {
  if (!benchmark || typeof benchmark !== 'object') return false
  if (benchmark.suiteVersion !== suiteVersion || benchmark.suiteSha !== suiteSha) return false
  if (!benchmark.completedAt || benchmark.benchmarkValid === false) return false
  if (!Array.isArray(benchmark.results)) return false
  const requiredIds = new Set(ARENA_BENCHMARK_TASKS.map((t) => t.id))
  const validSeen = new Set()
  for (const r of benchmark.results) {
    if (!r || typeof r !== 'object') continue
    if (!requiredIds.has(r.taskId)) continue
    if (r.executionValid !== true || r.outcome === 'invalid') return false
    validSeen.add(r.taskId)
  }
  return validSeen.size === requiredIds.size
}

/**
 * Pick the best existing same-vendor (prefer same-agent) baseline model to benchmark a new model against.
 * Excludes deprecated and dismissed models (except already validly benchmarked read-only references if needed,
 * never selecting a dismissed model for fresh automatic execution).
 */
export function resolveBaselineModelForEntry(
  targetEntry,
  catalogModels = {},
  {
    suiteVersion = BENCHMARK_SUITE_VERSION,
    suiteSha = computeArenaSuiteSha(),
    now = Date.now(),
    maxAutoRetryAttempts = DEFAULT_MODEL_RADAR_CONFIG.maxAutoRetryAttempts,
    respectRetryBackoff = false
  } = {}
) {
  if (!targetEntry || !catalogModels || typeof catalogModels !== 'object') return null
  const all = Object.values(catalogModels).filter((m) => {
    if (!m || m.key === targetEntry.key) return false
    if (m.status === 'deprecated' || m.status === 'benchmarking') return false
    const hasValidCache = isValidBenchmarkCache(m.benchmark, suiteVersion, suiteSha)
    // Exclude dismissed models from automatic baseline execution unless they already have a valid cached benchmark
    if (m.dismissedAt && !hasValidCache) return false
    // R20-P2-01: Never select an uncached model that is in retry cooldown or has exhausted its automatic retry budget!
    if (respectRetryBackoff && !hasValidCache) {
      if (checkModelRetryBackoff(m, { now, suiteSha, maxAutoRetryAttempts }).blocked) return false
    }
    return true
  })
  const sameAgent = all.filter((m) => m.agentId === targetEntry.agentId && m.vendor === targetEntry.vendor)
  const sameVendor = all.filter((m) => m.vendor === targetEntry.vendor)
  const pool = sameAgent.length > 0 ? sameAgent : sameVendor
  if (pool.length === 0) return null

  const sorted = [...pool].sort((a, b) => {
    const aValid = isValidBenchmarkCache(a.benchmark, suiteVersion, suiteSha) ? 1 : 0
    const bValid = isValidBenchmarkCache(b.benchmark, suiteVersion, suiteSha) ? 1 : 0
    if (aValid !== bValid) return bValid - aValid
    if (Boolean(a.isDefault) !== Boolean(b.isDefault)) return a.isDefault ? -1 : 1
    const aBench = aValid ? (a.benchmark?.card?.overallScore ?? -1) : -1
    const bBench = bValid ? (b.benchmark?.card?.overallScore ?? -1) : -1
    if (aBench !== bBench) return bBench - aBench
    return (a.firstSeenAt || 0) - (b.firstSeenAt || 0)
  })
  return sorted[0] || null
}

/**
 * Extract pure JS ESM source code for `clampWindowPercent` from a read-only worker response.
 */
export function extractPatchedModuleCode(rawOutput = '') {
  const txt = String(rawOutput || '').trim()
  if (!txt) return { ok: false, code: '', reason: 'empty_output' }
  // 1. Prefer fenced js/mjs/javascript block
  const fenceMatch = /```(?:js|mjs|javascript)?\s*\n([\s\S]*?)```/i.exec(txt)
  let code = fenceMatch ? fenceMatch[1].trim() : txt
  // 2. Support raw JSON {"code":"..."} fallback
  if (!fenceMatch && code.startsWith('{') && code.endsWith('}')) {
    try {
      const parsed = JSON.parse(code)
      if (typeof parsed?.code === 'string' && parsed.code.trim()) {
        code = parsed.code.trim()
      }
    } catch {
      // fall through
    }
  }
  if (!/export\s+(?:function|const|let)\s+clampWindowPercent\b/.test(code)) {
    return { ok: false, code: '', reason: 'missing_clampWindowPercent_export' }
  }
  if (code.length > 16_000) {
    return { ok: false, code: '', reason: 'code_too_large' }
  }
  return { ok: true, code: `${code}\n`, reason: null }
}

function canonicalizeModelToken(rawModel, vendor = '', agentId = '') {
  const clean = String(rawModel || '').trim().toLowerCase()
  if (!clean) return ''
  const slashIdx = clean.indexOf('/')
  if (slashIdx > 0) {
    const prefix = clean.slice(0, slashIdx)
    const rest = clean.slice(slashIdx + 1)
    const allowedPrefixes = new Set(
      [vendor, agentId, vendor === 'zhipu' ? 'zai' : null, vendor === 'bytedance' ? 'volcengine' : null]
        .map((s) => String(s || '').trim().toLowerCase())
        .filter(Boolean)
    )
    if (allowedPrefixes.has(prefix) && rest) {
      return rest
    }
  }
  return clean
}

/**
 * Verify that worker provenance matches the exact requested agent, vendor, and authoritative runtime model
 * with zero failover and zero variant substitution (e.g. `gpt-5` vs `gpt-5-mini` is rejected).
 */
export function verifyWorkerProvenance(entry, runRes) {
  if (!entry || !runRes || typeof runRes !== 'object') {
    return { ok: false, reason: 'missing_run_result' }
  }
  const prov = runRes.provenance
  if (!prov || typeof prov !== 'object') {
    return { ok: false, reason: 'missing_provenance' }
  }
  if (prov.failover === true) {
    return { ok: false, reason: 'failover_detected' }
  }
  const actualAgent = String(prov.agentId || '').trim().toLowerCase()
  const expectedAgent = String(entry.agentId || '').trim().toLowerCase()
  if (!actualAgent || actualAgent !== expectedAgent) {
    return { ok: false, reason: 'agent_mismatch' }
  }
  const actualVendor = String(prov.vendor || '').trim().toLowerCase()
  const expectedVendor = String(entry.vendor || '').trim().toLowerCase()
  if (!actualVendor || actualVendor !== expectedVendor) {
    return { ok: false, reason: 'vendor_mismatch' }
  }
  const actualModelRaw = String(prov.actualModel || '').trim()
  if (!actualModelRaw) {
    return { ok: false, reason: 'missing_runtime_model' }
  }
  const actualCanon = canonicalizeModelToken(actualModelRaw, expectedVendor, expectedAgent)
  const expectedCanon = canonicalizeModelToken(entry.modelId, expectedVendor, expectedAgent)
  if (!actualCanon || !expectedCanon || actualCanon !== expectedCanon) {
    return { ok: false, reason: 'model_substitution_detected' }
  }
  return { ok: true, reason: null }
}

export function createEmptyModelCatalog(config = DEFAULT_MODEL_RADAR_CONFIG, now = Date.now()) {
  return {
    schemaVersion: MODEL_CATALOG_SCHEMA_VERSION,
    updatedAt: now,
    lastScanAt: null,
    scanCount: 0,
    config: sanitizeModelRadarConfig(config),
    dailyStats: { day: localDayStamp(now), count: 0 },
    models: createSafeModelDict(),
    recentEvents: []
  }
}

/**
 * Pure deterministic diff between persisted catalog and newly discovered models.
 * - Tracks per-source completeness (`completedSources`): only increments `missedScans` for models
 *   whose authoritative `entry.source` actually completed a scan in this pass!
 * - Models absent for >= 2 consecutive completed scans of their source transition to `'deprecated'`.
 * - Existing models already validly benchmarked for `suiteVersion + suiteSha` stay `'benchmarked'`.
 */
export function diffModelCatalogSnapshot(
  prevCatalog,
  discoveredRaw = [],
  {
    now = Date.now(),
    benchmarkSuiteVersion = BENCHMARK_SUITE_VERSION,
    suiteSha = computeArenaSuiteSha(),
    isFullScan = true,
    completedSources = null
  } = {}
) {
  const base =
    prevCatalog && typeof prevCatalog === 'object'
      ? prevCatalog
      : createEmptyModelCatalog(DEFAULT_MODEL_RADAR_CONFIG, now)
  const nextModels = createSafeModelDict(base.models)

  const normalizedList = []
  const seenKeys = new Set()
  for (const item of Array.isArray(discoveredRaw) ? discoveredRaw : []) {
    const norm = normalizeDiscoveredModelEntry(item)
    if (!norm || seenKeys.has(norm.key)) continue
    seenKeys.add(norm.key)
    normalizedList.push(norm)
  }

  const events = {
    discovered: [],
    upgraded: [],
    deprecated: [],
    restored: []
  }

  const prevByAgent = new Map()
  for (const entry of Object.values(nextModels)) {
    if (!entry?.agentId) continue
    if (!prevByAgent.has(entry.agentId)) prevByAgent.set(entry.agentId, [])
    prevByAgent.get(entry.agentId).push(entry)
  }

  for (const norm of normalizedList) {
    const existing = Object.hasOwn(nextModels, norm.key) ? nextModels[norm.key] : null
    const prior = inferModelCapabilityPrior(norm)
    if (!existing) {
      const hasPriorAgentModels = (prevByAgent.get(norm.agentId) || []).length > 0
      const created = {
        ...norm,
        prior,
        status: 'new_untested',
        firstSeenAt: now,
        lastSeenAt: now,
        missedScans: 0,
        benchmark: null,
        dismissedAt: null
      }
      nextModels[norm.key] = created
      if (hasPriorAgentModels) {
        events.upgraded.push({ key: norm.key, agentId: norm.agentId, vendor: norm.vendor, modelId: norm.modelId, prior })
      } else {
        events.discovered.push({ key: norm.key, agentId: norm.agentId, vendor: norm.vendor, modelId: norm.modelId, prior })
      }
    } else {
      const wasDeprecated = existing.status === 'deprecated'
      const hasCurrentBenchmark = isValidBenchmarkCache(existing.benchmark, benchmarkSuiteVersion, suiteSha)
      const nextStatus = wasDeprecated
        ? hasCurrentBenchmark
          ? 'benchmarked'
          : 'new_untested'
        : existing.status === 'benchmarked' && !hasCurrentBenchmark
          ? 'new_untested'
          : existing.status
      nextModels[norm.key] = {
        ...existing,
        ...norm,
        prior,
        status: nextStatus,
        benchmark: hasCurrentBenchmark ? existing.benchmark : null,
        firstSeenAt: existing.firstSeenAt || now,
        lastSeenAt: now,
        missedScans: 0
      }
      if (wasDeprecated) {
        events.restored.push({ key: norm.key, agentId: norm.agentId, vendor: norm.vendor, modelId: norm.modelId })
      }
    }
  }

  const completedSourceSet =
    completedSources instanceof Set
      ? completedSources
      : Array.isArray(completedSources)
        ? new Set(completedSources.map((s) => String(s || '').trim()).filter(Boolean))
        : null

  if (completedSourceSet ? completedSourceSet.size > 0 : isFullScan && seenKeys.size > 0) {
    for (const [key, entry] of Object.entries(nextModels)) {
      if (seenKeys.has(key)) continue
      if (entry.status === 'deprecated') continue
      if (completedSourceSet && !completedSourceSet.has(entry.source)) continue
      const missed = Number(entry.missedScans || 0) + 1
      entry.missedScans = missed
      if (missed >= 2) {
        entry.status = 'deprecated'
        entry.deprecatedAt = now
        events.deprecated.push({ key, agentId: entry.agentId, vendor: entry.vendor, modelId: entry.modelId })
      }
    }
  }

  const pendingBenchmarkKeys = Object.values(nextModels)
    .filter((m) => m && m.status === 'new_untested' && !m.dismissedAt)
    .sort((a, b) => (b.firstSeenAt || 0) - (a.firstSeenAt || 0))
    .map((m) => m.key)

  const newEventEntries = [
    ...events.discovered.map((e) => ({ type: 'model.discovered', at: now, ...e })),
    ...events.upgraded.map((e) => ({ type: 'model.upgraded', at: now, ...e })),
    ...events.restored.map((e) => ({ type: 'model.restored', at: now, ...e })),
    ...events.deprecated.map((e) => ({ type: 'model.deprecated', at: now, ...e }))
  ]

  const today = localDayStamp(now)
  const prevDaily = base.dailyStats && base.dailyStats.day === today ? base.dailyStats : { day: today, count: 0 }

  const retainedRecentEvents = (Array.isArray(base.recentEvents) ? base.recentEvents : []).filter((ev) => {
    if (!ev || typeof ev !== 'object') return false
    if (ev.type === 'model.benchmarked') {
      return ev.suiteVersion === benchmarkSuiteVersion && ev.suiteSha === suiteSha
    }
    return true
  })

  const nextCatalog = {
    schemaVersion: MODEL_CATALOG_SCHEMA_VERSION,
    updatedAt: now,
    lastScanAt: now,
    scanCount: Number(base.scanCount || 0) + 1,
    config: sanitizeModelRadarConfig(base.config),
    dailyStats: { ...prevDaily },
    models: nextModels,
    recentEvents: [...newEventEntries, ...retainedRecentEvents].slice(0, 60)
  }

  return { nextCatalog, events, pendingBenchmarkKeys }
}

/**
 * Lookup quota consumption supporting BOTH production `readQuotaMap()` shape `{ updatedAt, map: Map }`
 * AND raw `Map` or plain `{ [provider]: { usedPct } }` objects, plus strict timestamp freshness checks
 * (rejecting missing, malformed, stale, and implausibly future-dated timestamps when freshness is required).
 */
export function lookupVendorQuotaStatus(quotaInput = null, entry = null, { now = Date.now(), maxQuotaAgeMinutes = 120 } = {}) {
  if (!entry) return { found: false, usedPct: null, hasValidTimestamp: false, stale: true, reason: 'missing_entry' }
  if (!quotaInput || typeof quotaInput !== 'object') {
    return { found: false, usedPct: null, hasValidTimestamp: false, stale: true, reason: 'quota_snapshot_missing' }
  }

  const maxAgeMs = Math.max(5, Number(maxQuotaAgeMinutes) || 120) * 60_000
  let updatedAtMs = null
  let container = quotaInput

  const parseTimestamp = (rawTs) => {
    if (typeof rawTs === 'number' && Number.isFinite(rawTs) && rawTs > 0) return rawTs
    if (typeof rawTs === 'string' && rawTs.trim()) {
      const parsed = Date.parse(rawTs.trim())
      if (Number.isFinite(parsed) && parsed > 0) return parsed
    }
    return null
  }

  if (quotaInput.map instanceof Map) {
    container = quotaInput.map
    updatedAtMs = parseTimestamp(quotaInput.updatedAt)
  } else if (quotaInput instanceof Map) {
    container = quotaInput
    updatedAtMs = null
  } else {
    updatedAtMs = parseTimestamp(quotaInput.updatedAt)
  }

  const hasValidTimestamp = updatedAtMs !== null
  const isFutureDated = hasValidTimestamp && updatedAtMs > now
  const isStale = hasValidTimestamp && now - updatedAtMs > maxAgeMs

  const candidates = Array.from(
    new Set(
      [entry.agentId, entry.vendor, entry.vendor === 'anthropic' ? 'claude' : null, entry.vendor === 'openai' ? 'codex' : null]
        .map((s) => String(s || '').trim().toLowerCase())
        .filter(Boolean)
    )
  )

  let foundUsedPct = null
  for (const key of candidates) {
    const q = container instanceof Map ? container.get(key) : Object.hasOwn(container, key) ? container[key] : null
    if (!q || typeof q !== 'object') continue
    if (q.depleted === true) {
      foundUsedPct = 100
      break
    }
    const val = q.usedPct ?? q.maxUsedPercent ?? q.percentUsed ?? q.usedPercent
    if (Number.isFinite(Number(val))) {
      foundUsedPct = Math.max(0, Math.min(100, Number(val)))
      break
    }
  }

  if (isFutureDated) {
    return { found: foundUsedPct !== null, usedPct: foundUsedPct, hasValidTimestamp: false, stale: true, reason: 'quota_timestamp_future' }
  }
  if (isStale) {
    return { found: foundUsedPct !== null, usedPct: foundUsedPct, hasValidTimestamp: true, stale: true, reason: 'quota_snapshot_stale' }
  }
  if (!hasValidTimestamp) {
    return { found: foundUsedPct !== null, usedPct: foundUsedPct, hasValidTimestamp: false, stale: true, reason: 'quota_timestamp_missing' }
  }
  if (foundUsedPct === null) {
    return { found: false, usedPct: null, hasValidTimestamp: true, stale: false, reason: 'vendor_quota_not_found' }
  }
  return { found: true, usedPct: foundUsedPct, hasValidTimestamp: true, stale: false, reason: null }
}

function checkModelQuotaAdmission(entry, quotaMap, cfg, now) {
  if (!entry || entry.metered === false) return { ok: true, usedPct: null, reason: null }
  const q = lookupVendorQuotaStatus(quotaMap, entry, { now, maxQuotaAgeMinutes: cfg.maxQuotaAgeMinutes })
  // Always reject known over-ceiling usage first, even if timestamp is missing/stale
  if (q.found && q.usedPct !== null && q.usedPct >= cfg.maxQuotaUsedPct) {
    return { ok: false, usedPct: q.usedPct, reason: 'quota_above_threshold' }
  }
  if (cfg.requireFreshQuota) {
    if (!q.hasValidTimestamp || q.stale || !q.found || q.usedPct === null) {
      return { ok: false, usedPct: q.usedPct, reason: q.reason || 'quota_unavailable_or_stale' }
    }
    return { ok: true, usedPct: q.usedPct, reason: null }
  }
  return { ok: true, usedPct: q.usedPct, reason: null }
}

/**
 * Strict 5-gate idle admission check before launching any background micro-benchmark:
 *   1. `config.enabled === true`
 *   2. Zero active user turns/jobs (`!busy && activeTurns === 0 && activeJobs === 0`)
 *   3. User idle >= `config.idleMinMinutes`
 *   4. Daily benchmark count < `config.maxDailyBenchmarks` (measured per local completion day)
 *   5. At least one `new_untested` (not dismissed) model whose vendor CodexBar quota is fresh & < `maxQuotaUsedPct`
 *      (and if its baseline is uncached, checks baseline quota independently too!)
 */
export function evaluateIdleArenaGate({
  catalog,
  config = null,
  busy = false,
  activeTurns = 0,
  activeJobs = 0,
  lastUserActivityAt = 0,
  quotaMap = null,
  now = Date.now(),
  benchmarkSuiteVersion = BENCHMARK_SUITE_VERSION,
  suiteSha = computeArenaSuiteSha()
} = {}) {
  const cfg = sanitizeModelRadarConfig(config || catalog?.config || DEFAULT_MODEL_RADAR_CONFIG)
  const gateChecks = {
    enabled: cfg.enabled,
    notBusy: !busy && Number(activeTurns || 0) === 0 && Number(activeJobs || 0) === 0,
    idleSatisfied: false,
    dailyBudgetAvailable: false,
    hasEligibleModel: false
  }
  if (!cfg.enabled) {
    return { allowed: false, reason: 'radar_disabled', targetModel: null, baselineModel: null, gateChecks }
  }
  if (!gateChecks.notBusy) {
    return { allowed: false, reason: 'host_busy', targetModel: null, baselineModel: null, gateChecks }
  }
  const idleRequiredMs = cfg.idleMinMinutes * 60_000
  const idleElapsedMs = lastUserActivityAt > 0 ? Math.max(0, now - lastUserActivityAt) : idleRequiredMs
  gateChecks.idleSatisfied = idleElapsedMs >= idleRequiredMs
  if (!gateChecks.idleSatisfied) {
    return {
      allowed: false,
      reason: 'user_recently_active',
      idleRemainingSec: Math.ceil((idleRequiredMs - idleElapsedMs) / 1000),
      targetModel: null,
      baselineModel: null,
      gateChecks
    }
  }

  const today = localDayStamp(now)
  const dailyUsed = catalog?.dailyStats?.day === today ? Number(catalog.dailyStats.count || 0) : 0
  gateChecks.dailyBudgetAvailable = dailyUsed < cfg.maxDailyBenchmarks
  if (!gateChecks.dailyBudgetAvailable) {
    return { allowed: false, reason: 'daily_benchmark_cap_reached', dailyUsed, targetModel: null, baselineModel: null, gateChecks }
  }

  const eligible = Object.values(catalog?.models || {})
    .filter((m) => isModelEligibleForBenchmark(m, { suiteVersion: benchmarkSuiteVersion, suiteSha }))
    .sort((a, b) => (b.firstSeenAt || 0) - (a.firstSeenAt || 0))

  if (eligible.length === 0) {
    return { allowed: false, reason: 'no_untested_models', targetModel: null, baselineModel: null, gateChecks }
  }

  const skippedByRetry = []
  const untested = []
  for (const m of eligible) {
    const backoff = checkModelRetryBackoff(m, {
      now,
      suiteSha,
      maxAutoRetryAttempts: cfg.maxAutoRetryAttempts
    })
    if (backoff.blocked) {
      skippedByRetry.push({
        key: m.key,
        reason: backoff.reason,
        failedAttempts: backoff.failedAttempts,
        ...(backoff.retryAfterSec !== undefined ? { retryAfterSec: backoff.retryAfterSec } : {})
      })
    } else {
      untested.push(m)
    }
  }

  if (untested.length === 0) {
    return {
      allowed: false,
      reason: 'retry_backoff_or_exhausted',
      skippedByRetry,
      targetModel: null,
      baselineModel: null,
      gateChecks
    }
  }

  const skippedByQuota = []
  let chosen = null
  let chosenBaseline = null
  for (const candidate of untested) {
    const qCheck = checkModelQuotaAdmission(candidate, quotaMap, cfg, now)
    if (!qCheck.ok) {
      skippedByQuota.push({ key: candidate.key, vendor: candidate.vendor, usedPct: qCheck.usedPct, reason: qCheck.reason })
      continue
    }
    const base = resolveBaselineModelForEntry(candidate, catalog?.models || {}, {
      suiteVersion: benchmarkSuiteVersion,
      suiteSha,
      now,
      maxAutoRetryAttempts: cfg.maxAutoRetryAttempts,
      respectRetryBackoff: true
    })
    let usableBase = base
    if (base && !isValidBenchmarkCache(base.benchmark, benchmarkSuiteVersion, suiteSha)) {
      const baseQuota = checkModelQuotaAdmission(base, quotaMap, cfg, now)
      if (!baseQuota.ok) {
        // Baseline cannot be freshly executed due to quota -> skip target if baseline is same vendor & blocked,
        // or run target only if quota admits (here skip so we never bypass baseline quota!)
        skippedByQuota.push({
          key: candidate.key,
          baselineKey: base.key,
          vendor: base.vendor,
          usedPct: baseQuota.usedPct,
          reason: `baseline_${baseQuota.reason}`
        })
        continue
      }
    }
    chosen = candidate
    chosenBaseline = usableBase
    break
  }

  if (!chosen) {
    const hasAboveThreshold = skippedByQuota.some((s) => String(s.reason || '').includes('quota_above_threshold'))
    return {
      allowed: false,
      reason: hasAboveThreshold ? 'quota_above_threshold' : 'quota_unavailable_or_stale',
      skippedByQuota,
      targetModel: null,
      baselineModel: null,
      gateChecks
    }
  }

  gateChecks.hasEligibleModel = true
  return {
    allowed: true,
    reason: 'eligible',
    targetModel: chosen,
    baselineModel: chosenBaseline,
    skippedByQuota,
    gateChecks
  }
}

/**
 * Compute updated persisted failure-backoff metadata for a model after an invalid or errored benchmark run.
 * Uses bounded exponential backoff (`retryCooldownMinutes * 2^(attempt-1)`, capped at 24h) scoped to `suiteSha`.
 */
export function recordModelBenchmarkFailureState(
  entry,
  {
    now = Date.now(),
    suiteSha = computeArenaSuiteSha(),
    retryCooldownMinutes = DEFAULT_MODEL_RADAR_CONFIG.retryCooldownMinutes
  } = {}
) {
  const prevAttempts =
    entry && entry.failedSuiteSha === suiteSha ? Math.max(0, Math.floor(Number(entry.failedAttempts || 0))) : 0
  const failedAttempts = prevAttempts + 1
  const baseMs = Math.max(1, Number(retryCooldownMinutes || DEFAULT_MODEL_RADAR_CONFIG.retryCooldownMinutes)) * 60_000
  const backoffMs = Math.min(24 * 60 * 60_000, baseMs * 2 ** Math.min(20, Math.max(0, failedAttempts - 1)))
  return {
    failedAttempts,
    lastFailedAt: now,
    nextRetryAfter: now + backoffMs,
    failedSuiteSha: suiteSha
  }
}

/**
 * Evaluate whether automatic idle execution for a model is temporarily blocked by persisted failure backoff
 * or exhausted automatic retry budget for the current `suiteSha`.
 */
export function checkModelRetryBackoff(
  entry,
  {
    now = Date.now(),
    suiteSha = computeArenaSuiteSha(),
    maxAutoRetryAttempts = DEFAULT_MODEL_RADAR_CONFIG.maxAutoRetryAttempts
  } = {}
) {
  if (!entry || typeof entry !== 'object') return { blocked: false, reason: null, failedAttempts: 0 }
  if (entry.failedSuiteSha && entry.failedSuiteSha !== suiteSha) {
    return { blocked: false, reason: null, failedAttempts: 0 }
  }
  const failedAttempts = Math.max(0, Math.floor(Number(entry.failedAttempts || 0)))
  const cap = Math.max(1, Math.floor(Number(maxAutoRetryAttempts || DEFAULT_MODEL_RADAR_CONFIG.maxAutoRetryAttempts)))
  if (failedAttempts >= cap) {
    return { blocked: true, reason: 'retry_budget_exhausted', failedAttempts }
  }
  const nextRetryAfter = Number(entry.nextRetryAfter || 0)
  if (Number.isFinite(nextRetryAfter) && nextRetryAfter > now) {
    return {
      blocked: true,
      reason: 'retry_cooldown_active',
      failedAttempts,
      retryAfterSec: Math.ceil((nextRetryAfter - now) / 1000)
    }
  }
  return { blocked: false, reason: null, failedAttempts }
}

/**
 * Shared eligibility predicate for display counts, default manual benchmark selection, and idle arena admission.
 * Treats `new_untested` entries and `benchmarked` entries whose cache is missing/null/stale as eligible,
 * while strictly preserving `dismissedAt`, `deprecated`, `benchmarking`, and `skipped` exclusions.
 */
export function isModelEligibleForBenchmark(
  entry,
  { suiteVersion = BENCHMARK_SUITE_VERSION, suiteSha = computeArenaSuiteSha() } = {}
) {
  if (!entry || typeof entry !== 'object') return false
  if (entry.dismissedAt) return false
  if (entry.status === 'deprecated' || entry.status === 'benchmarking' || entry.status === 'skipped') return false
  if (entry.status !== 'new_untested' && entry.status !== 'benchmarked') return false
  return !isValidBenchmarkCache(entry.benchmark, suiteVersion, suiteSha)
}

/**
 * Return a read-only view of a model catalog with stale/invalid/null benchmark caches normalized
 * (downgrading invalid `benchmarked` entries to `new_untested` with `benchmark: null`) and stale
 * or unverifiable `model.benchmarked` events suppressed from `recentEvents`.
 * Used uniformly by `formatModelRadarSummaryMarkdown`, `bin/sa-models status --json`, and `getSnapshot()`.
 */
export function sanitizeCatalogForDisplay(
  catalog,
  { suiteVersion = BENCHMARK_SUITE_VERSION, suiteSha = computeArenaSuiteSha() } = {}
) {
  const models = createSafeModelDict()
  for (const [k, m] of Object.entries(catalog?.models || {})) {
    if (!m || typeof m !== 'object') continue
    const valid = isValidBenchmarkCache(m.benchmark, suiteVersion, suiteSha)
    const effectiveStatus = m.status === 'benchmarked' && !valid ? 'new_untested' : m.status
    models[k] = {
      ...m,
      status: effectiveStatus,
      benchmark: valid ? m.benchmark : null
    }
  }
  const recentEvents = Array.isArray(catalog?.recentEvents)
    ? catalog.recentEvents
        .filter((ev) => {
          if (!ev || typeof ev !== 'object') return false
          if (ev.type === 'model.benchmarked') {
            return ev.suiteVersion === suiteVersion && ev.suiteSha === suiteSha
          }
          return true
        })
        .map((ev) => ({ ...ev }))
    : []
  return { ...(catalog || {}), models, recentEvents }
}

export function formatModelRadarSummaryMarkdown(catalog) {
  const view = sanitizeCatalogForDisplay(catalog)
  const models = Object.values(view.models || {})
  const untested = models.filter((m) => m.status === 'new_untested' && !m.dismissedAt)
  const benchmarked = models.filter((m) => m.status === 'benchmarked')
  const deprecated = models.filter((m) => m.status === 'deprecated')
  const cfg = sanitizeModelRadarConfig(view.config)

  const lines = [
    `## 🛰️ Conductor Model Radar (${BENCHMARK_SUITE_VERSION})`,
    `- **状态**：${cfg.enabled ? '已开启' : '已关闭'} | 闲时窗口 >= ${cfg.idleMinMinutes} 分钟 | 配额红线 < ${cfg.maxQuotaUsedPct}% | 每日上限 ${view.dailyStats?.count || 0}/${cfg.maxDailyBenchmarks} | 晋升策略 \`${cfg.promotionMode}\``,
    `- **模型统计**：共 ${models.length} 个（已评测 ${benchmarked.length} / 待测 ${untested.length} / 已下线 ${deprecated.length}）`,
    ''
  ]

  if (models.length === 0) {
    lines.push('_尚未扫描到模型，请运行 `sa-models scan`。_')
    return lines.join('\n')
  }

  lines.push('| 模型 | 厂商 | 状态 | 得分/结论 | 推荐角色 |')
  lines.push('|---|---|---|---|---|')
  for (const m of models.slice(0, 30)) {
    const card = m.benchmark?.card
    const scoreCol = card ? `${card.overallScore}/100 (${card.verdict})` : `先验:${m.prior?.tier || 'balanced'}`
    const rolesCol = (card?.recommendedRoles || m.prior?.recommendedRoles || []).join(', ') || '-'
    lines.push(`| \`${m.key}\` | ${m.vendor} | ${m.status} | ${scoreCol} | ${rolesCol} |`)
  }
  return lines.join('\n')
}
