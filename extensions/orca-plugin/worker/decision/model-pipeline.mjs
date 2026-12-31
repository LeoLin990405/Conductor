/**
 * worker/decision/model-pipeline.mjs — Unified 3-Tier Model Pipeline (v20.1.0)
 *
 * Single source of truth for the tiered inference ladder shared across Conductor,
 * Homelab OS, and memfw (all consumers can read `~/.conductor/model-pipeline.json`):
 *
 *   Tier 0 (Deterministic)   : regex / schema / allowlist / hash guardrails (0ms, fail-closed)
 *   Tier 1 (Decision Model)  : Local SystemOne (`SenseNova-Decision-4B @ 127.0.0.1:8095/v1/systemone`)
 *   Tier 2 (Local Flagship)  : Local Ollama (`127.0.0.1:11434/api/chat`) OR future OpenAI-compatible
 *                              native MLX / oMLX / vllm-mlx endpoint (`protocol: 'openai'`),
 *                              defaulting to flagship models `['gemma4:26b', 'qwen4:35b-a3b']`
 *                              (NO 9B model, NO dead :8091 port)
 *   Tier 3 (Cloud Assist)    : DeepSeek Cloud (`deepseek-chat`) — strictly AFTER caller-supplied
 *                              secret redaction, disabled when `localOnly: true` or `cloudAssist: false`,
 *                              reads key purely in memory from env var or `keyFilePath`
 *                              (default `~/.config/deepseek/env`)
 *   Tier 4 (Offline Net)     : Deterministic structured fallback (honest `engine: 'deterministic'`)
 *
 * Pure Node.js 20/22+ ESM, zero runtime deps, zero cross-domain deps (`decision -> []`).
 * NEVER stores, logs, or serializes API keys.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const MODEL_PIPELINE_SCHEMA = 'model-pipeline/v1'
export const DEFAULT_MODEL_PIPELINE_PATH = path.join(os.homedir(), '.conductor', 'model-pipeline.json')

export const DEFAULT_PIPELINE_DECISION_ENDPOINT = 'http://127.0.0.1:8095/v1/systemone'
export const DEFAULT_PIPELINE_DECISION_MODEL = 'sensenova/SenseNova-Decision-4B'
export const DEFAULT_PIPELINE_LOCAL_PROTOCOL = 'ollama'
export const DEFAULT_PIPELINE_LOCAL_BASE_URL = 'http://127.0.0.1:11434'
export const DEFAULT_PIPELINE_LOCAL_MODELS = Object.freeze(['gemma4:26b', 'qwen4:35b-a3b'])
export const DEFAULT_PIPELINE_OPT_IN_LOCAL_MODELS = Object.freeze(['muse-glimmer-1.5:latest'])
export const DEFAULT_PIPELINE_CLOUD_BASE_URL = 'https://api.deepseek.com'
export const DEFAULT_PIPELINE_CLOUD_MODEL = 'deepseek-chat'
export const DEFAULT_PIPELINE_CLOUD_KEY_ENV = 'DEEPSEEK_API_KEY'
export const DEFAULT_PIPELINE_CLOUD_KEY_FILE = path.join(os.homedir(), '.config', 'deepseek', 'env')

export const VALID_PIPELINE_MODES = Object.freeze([
  'local_only',
  'local_with_cloud_fallback',
  'local_then_cloud_review'
])
export const VALID_CLOUD_REVIEW_VERDICTS = Object.freeze(['APPROVE', 'REVISE', 'REJECT'])
const BLOCKING_REVIEW_STATUSES = new Set(['rejected', 'revise_required', 'pending_review'])

const MAX_CONFIG_BYTES = 64 * 1024
const SAFE_ENV_NAME_RE = /^[A-Z][A-Z0-9_]{1,63}$/
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1'])

function expandHome(rawPath) {
  const s = String(rawPath || '').trim()
  if (!s) return ''
  if (s === '~') return os.homedir()
  if (s.startsWith('~/')) return path.join(os.homedir(), s.slice(2))
  return s
}

function isSafeHttpUrl(rawUrl, { loopbackOnly = false } = {}) {
  try {
    const u = new URL(String(rawUrl || '').trim())
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false
    if (u.username || u.password) return false
    if (loopbackOnly && !LOCAL_HOSTS.has(u.hostname.toLowerCase())) return false
    return true
  } catch {
    return false
  }
}

function trimTrailingSlash(url) {
  return String(url || '').trim().replace(/\/+$/, '')
}

/**
 * Read a named secret variable from a dotenv-style file purely in memory.
 * Refuses symlinks and oversized files; never logs or returns file contents.
 */
export function readSecretFromEnvFile(filePath, varName = DEFAULT_PIPELINE_CLOUD_KEY_ENV) {
  const safeVar = String(varName || '').trim()
  if (!SAFE_ENV_NAME_RE.test(safeVar)) return ''
  const resolved = expandHome(filePath)
  if (!resolved) return ''
  try {
    const st = fs.lstatSync(resolved)
    if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_CONFIG_BYTES) return ''
    const raw = fs.readFileSync(resolved, 'utf8')
    const re = new RegExp(`^(?:export\\s+)?${safeVar}\\s*=\\s*(.+)$`)
    for (const line of raw.split(/\r?\n/)) {
      const t = line.trim()
      if (!t || t.startsWith('#')) continue
      const m = t.match(re)
      if (!m) continue
      let val = m[1].trim()
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1)
      }
      if (val) return val
    }
  } catch {
    // unreadable or missing env file is treated as key absent
  }
  return ''
}

export function buildDefaultModelPipelineConfig() {
  return {
    schema: MODEL_PIPELINE_SCHEMA,
    decision: {
      enabled: true,
      endpoint: DEFAULT_PIPELINE_DECISION_ENDPOINT,
      model: DEFAULT_PIPELINE_DECISION_MODEL,
      timeoutMs: 5000,
      minProb: 0.65
    },
    local: {
      enabled: true,
      protocol: DEFAULT_PIPELINE_LOCAL_PROTOCOL,
      baseUrl: DEFAULT_PIPELINE_LOCAL_BASE_URL,
      models: [...DEFAULT_PIPELINE_LOCAL_MODELS],
      optInModels: [...DEFAULT_PIPELINE_OPT_IN_LOCAL_MODELS],
      think: false,
      keepAlive: '5m',
      timeoutMs: 120000
    },
    cloud: {
      enabled: true,
      provider: 'deepseek',
      baseUrl: DEFAULT_PIPELINE_CLOUD_BASE_URL,
      model: DEFAULT_PIPELINE_CLOUD_MODEL,
      keyEnv: DEFAULT_PIPELINE_CLOUD_KEY_ENV,
      keyFilePath: DEFAULT_PIPELINE_CLOUD_KEY_FILE,
      timeoutMs: 25000,
      requireRedaction: true
    },
    review: {
      enabled: true,
      defaultMode: 'local_with_cloud_fallback',
      highImpactMode: 'local_then_cloud_review',
      failClosedOnUnavailable: true,
      uncertainBand: { low: 0.45, high: 0.85 },
      timeoutMs: 25000
    }
  }
}

function readJsonFileNoSymlink(filePath) {
  const resolved = expandHome(filePath)
  if (!resolved) return { ok: false, reason: 'empty_path' }
  try {
    const st = fs.lstatSync(resolved)
    if (st.isSymbolicLink()) return { ok: false, reason: 'symlink_refused' }
    if (!st.isFile() || st.size > MAX_CONFIG_BYTES) return { ok: false, reason: 'invalid_file' }
    const parsed = JSON.parse(fs.readFileSync(resolved, 'utf8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, reason: 'invalid_json_object' }
    }
    return { ok: true, data: parsed, path: resolved }
  } catch (err) {
    if (err?.code === 'ENOENT') return { ok: false, reason: 'not_found' }
    return { ok: false, reason: 'read_error' }
  }
}

function clampTimeout(raw, fallback, min = 500, max = 300_000) {
  const n = Number(raw)
  return Number.isFinite(n) && n >= min && n <= max ? Math.round(n) : fallback
}

function cleanModelList(raw, fallback) {
  if (!Array.isArray(raw)) return [...fallback]
  const out = []
  for (const item of raw) {
    const m = String(item || '').trim()
    if (m && m.length <= 120 && !out.includes(m)) out.push(m)
  }
  return out.length > 0 ? out : [...fallback]
}

export function resolveModelPipeline({
  configPath = process.env.SA_MODEL_PIPELINE_CONFIG || DEFAULT_MODEL_PIPELINE_PATH,
  env = process.env,
  overrides = null
} = {}) {
  const defaults = buildDefaultModelPipelineConfig()
  const loaded = readJsonFileNoSymlink(configPath)
  const fileCfg = loaded.ok ? loaded.data : {}
  const ov = overrides && typeof overrides === 'object' ? overrides : {}

  const dRaw = { ...defaults.decision, ...(fileCfg.decision || {}), ...(ov.decision || {}) }
  const lRaw = { ...defaults.local, ...(fileCfg.local || {}), ...(ov.local || {}) }
  const cRaw = { ...defaults.cloud, ...(fileCfg.cloud || {}), ...(ov.cloud || {}) }
  const rRaw = { ...defaults.review, ...(fileCfg.review || {}), ...(ov.review || {}) }
  const pickMode = (val, fb) => {
    const s = String(val || '').trim()
    return VALID_PIPELINE_MODES.includes(s) ? s : fb
  }
  const lowRaw = Number(rRaw.uncertainBand?.low ?? defaults.review.uncertainBand.low)
  const highRaw = Number(rRaw.uncertainBand?.high ?? defaults.review.uncertainBand.high)
  const bandValid = Number.isFinite(lowRaw) && Number.isFinite(highRaw) && lowRaw > 0 && lowRaw < highRaw && highRaw < 1
  const uncertainBand = bandValid ? { low: lowRaw, high: highRaw } : { ...defaults.review.uncertainBand }

  const decisionEndpoint = isSafeHttpUrl(dRaw.endpoint, { loopbackOnly: true })
    ? String(dRaw.endpoint).trim()
    : defaults.decision.endpoint

  const localProtocol = String(lRaw.protocol || '').trim().toLowerCase() === 'openai' ? 'openai' : 'ollama'
  const envLocalUrl = env?.SA_LOCAL_LLM_URL || env?.SA_OLLAMA_URL || ''
  const rawLocalBase = ov.local?.baseUrl || envLocalUrl || lRaw.baseUrl
  const localBaseUrl = isSafeHttpUrl(rawLocalBase, { loopbackOnly: true })
    ? trimTrailingSlash(rawLocalBase)
    : defaults.local.baseUrl

  const rawCloudBase = ov.cloud?.baseUrl || env?.DEEPSEEK_BASE_URL || cRaw.baseUrl
  const cloudBaseUrl = isSafeHttpUrl(rawCloudBase, { loopbackOnly: false })
    ? trimTrailingSlash(rawCloudBase)
    : defaults.cloud.baseUrl

  const keyEnv = SAFE_ENV_NAME_RE.test(String(cRaw.keyEnv || '').trim())
    ? String(cRaw.keyEnv).trim()
    : defaults.cloud.keyEnv
  const keyFilePath = expandHome(ov.cloud?.keyFilePath || env?.DEEPSEEK_ENV_FILE || cRaw.keyFilePath || defaults.cloud.keyFilePath)

  const minProbNum = Number(dRaw.minProb)
  const minProb = Number.isFinite(minProbNum) && minProbNum > 0 && minProbNum < 1 ? minProbNum : defaults.decision.minProb

  return {
    schema: MODEL_PIPELINE_SCHEMA,
    source: loaded.ok ? 'file' : 'defaults',
    configPath: expandHome(configPath),
    configLoadIssue: loaded.ok || loaded.reason === 'not_found' ? null : loaded.reason,
    decision: {
      enabled: dRaw.enabled !== false,
      endpoint: decisionEndpoint,
      model: String(dRaw.model || defaults.decision.model).trim(),
      timeoutMs: clampTimeout(dRaw.timeoutMs, defaults.decision.timeoutMs, 500, 60_000),
      minProb
    },
    local: {
      enabled: lRaw.enabled !== false,
      protocol: localProtocol,
      baseUrl: localBaseUrl,
      chatUrl: localProtocol === 'openai'
        ? (localBaseUrl.endsWith('/v1') ? `${localBaseUrl}/chat/completions` : `${localBaseUrl}/v1/chat/completions`)
        : (localBaseUrl.endsWith('/api/chat') ? localBaseUrl : `${localBaseUrl}/api/chat`),
      healthUrl: localProtocol === 'openai'
        ? (localBaseUrl.endsWith('/v1') ? `${localBaseUrl}/models` : `${localBaseUrl}/v1/models`)
        : `${localBaseUrl.replace(/\/api\/chat$/, '')}/api/tags`,
      models: cleanModelList(lRaw.models, defaults.local.models),
      optInModels: Array.isArray(lRaw.optInModels) ? lRaw.optInModels.map((x) => String(x || '').trim()).filter(Boolean) : [...defaults.local.optInModels],
      think: Boolean(lRaw.think === true),
      keepAlive: String(lRaw.keepAlive || defaults.local.keepAlive).trim(),
      timeoutMs: clampTimeout(lRaw.timeoutMs, defaults.local.timeoutMs, 1000, 300_000)
    },
    cloud: {
      enabled: cRaw.enabled !== false,
      provider: String(cRaw.provider || defaults.cloud.provider).trim(),
      baseUrl: cloudBaseUrl,
      chatUrl: cloudBaseUrl.endsWith('/v1') ? `${cloudBaseUrl}/chat/completions` : `${cloudBaseUrl}/chat/completions`,
      model: String(cRaw.model || defaults.cloud.model).trim(),
      keyEnv,
      keyFilePath,
      timeoutMs: clampTimeout(cRaw.timeoutMs, defaults.cloud.timeoutMs, 1000, 120_000),
      requireRedaction: cRaw.requireRedaction !== false
    },
    review: {
      enabled: rRaw.enabled !== false,
      defaultMode: pickMode(rRaw.defaultMode, defaults.review.defaultMode),
      highImpactMode: pickMode(rRaw.highImpactMode, defaults.review.highImpactMode),
      failClosedOnUnavailable: rRaw.failClosedOnUnavailable !== false,
      uncertainBand,
      timeoutMs: clampTimeout(rRaw.timeoutMs, defaults.review.timeoutMs, 1000, 120_000)
    }
  }
}

/**
 * Resolve the cloud API key purely in memory (explicit > env var > dotenv file).
 * Never log or return the value in snapshots.
 */
export function resolvePipelineCloudKey(pipeline, { explicitKey = '', env = process.env } = {}) {
  const direct = String(explicitKey || '').trim()
  if (direct) return { key: direct, source: 'explicit' }
  const keyEnv = pipeline?.cloud?.keyEnv || DEFAULT_PIPELINE_CLOUD_KEY_ENV
  const fromEnv = String(env?.[keyEnv] || '').trim()
  if (fromEnv) return { key: fromEnv, source: `env:${keyEnv}` }
  const keyFilePath = pipeline?.cloud?.keyFilePath || DEFAULT_PIPELINE_CLOUD_KEY_FILE
  const fromFile = readSecretFromEnvFile(keyFilePath, keyEnv)
  if (fromFile) return { key: fromFile, source: 'env_file' }
  return { key: '', source: 'missing' }
}

/**
 * Secret-free summary safe for UI, RPC, Homelab OS, and memfw diagnostics.
 */
export function describeModelPipeline(pipeline = resolveModelPipeline(), { env = process.env } = {}) {
  const keyInfo = resolvePipelineCloudKey(pipeline, { env })
  return {
    schema: pipeline.schema,
    source: pipeline.source,
    configLoadIssue: pipeline.configLoadIssue,
    decision: {
      enabled: pipeline.decision.enabled,
      endpoint: pipeline.decision.endpoint,
      model: pipeline.decision.model,
      timeoutMs: pipeline.decision.timeoutMs,
      minProb: pipeline.decision.minProb
    },
    local: {
      enabled: pipeline.local.enabled,
      protocol: pipeline.local.protocol,
      baseUrl: pipeline.local.baseUrl,
      models: [...pipeline.local.models],
      optInModels: [...pipeline.local.optInModels],
      think: pipeline.local.think,
      keepAlive: pipeline.local.keepAlive,
      timeoutMs: pipeline.local.timeoutMs
    },
    cloud: {
      enabled: pipeline.cloud.enabled,
      provider: pipeline.cloud.provider,
      baseUrl: pipeline.cloud.baseUrl,
      model: pipeline.cloud.model,
      keyEnv: pipeline.cloud.keyEnv,
      keyAvailable: Boolean(keyInfo.key),
      keySource: keyInfo.source,
      requireRedaction: pipeline.cloud.requireRedaction
    },
    review: pipeline.review
      ? {
          enabled: pipeline.review.enabled,
          defaultMode: pipeline.review.defaultMode,
          highImpactMode: pipeline.review.highImpactMode,
          failClosedOnUnavailable: pipeline.review.failClosedOnUnavailable,
          uncertainBand: { ...pipeline.review.uncertainBand },
          timeoutMs: pipeline.review.timeoutMs
        }
      : null
  }
}

export function parsePipelineJsonLoose(raw) {
  const text = String(raw || '').trim()
  if (!text) return null
  try {
    const obj = JSON.parse(text)
    return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : null
  } catch {
    const m = text.match(/\{[\s\S]*\}/)
    if (!m) return null
    try {
      const obj = JSON.parse(m[0])
      return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : null
    } catch {
      return null
    }
  }
}

async function fetchJsonWithTimeout(url, options, timeoutMs, fetchImpl) {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), timeoutMs)
  timer.unref?.()
  try {
    const res = await fetchImpl(url, { ...options, signal: ac.signal })
    if (!res?.ok) return { ok: false, error: `http_${res?.status || 'err'}` }
    const data = await res.json()
    return { ok: true, data }
  } catch (err) {
    return { ok: false, error: String(err?.name === 'AbortError' ? 'timeout' : err?.message || err).slice(0, 120) }
  } finally {
    clearTimeout(timer)
  }
}

function sanitizeMessages(messages, redactFn) {
  if (typeof redactFn !== 'function') return messages
  return messages.map((m) => ({
    role: m.role,
    content: redactFn(String(m.content || ''))
  }))
}

/**
 * Unified Tier 2 (Local Flagship Ollama/OpenAI-MLX) -> Tier 3 (Cloud Assist, redacted) JSON runner.
 * Returns `{ ok, parsed, engine, tier, redacted, attempts, latencyMs }`.
 */
export async function runPipelineTextJson({
  messages = [],
  pipeline = resolveModelPipeline(),
  localModels = null,
  localOnly = false,
  cloudAssist = true,
  explicitCloudKey = '',
  env = process.env,
  redactFn = null,
  temperature = 0.1,
  maxTokens = 520,
  localTimeoutMs = null,
  cloudTimeoutMs = null,
  fetchImpl = globalThis.fetch
} = {}) {
  const startedAt = Date.now()
  const attempts = []
  if (typeof fetchImpl !== 'function') {
    return { ok: false, parsed: null, engine: 'deterministic', tier: 'fallback', redacted: false, attempts: ['no_fetch'], latencyMs: 0 }
  }
  const safeMessages = sanitizeMessages(Array.isArray(messages) ? messages : [], redactFn)
  const redacted = typeof redactFn === 'function'

  // Tier 2: Local flagship models (supports both Ollama `/api/chat` and OpenAI-compatible MLX/oMLX/vllm-mlx)
  if (pipeline.local?.enabled !== false) {
    const models = Array.isArray(localModels) && localModels.length > 0 ? localModels : pipeline.local.models
    const timeout = clampTimeout(localTimeoutMs, pipeline.local.timeoutMs, 1000, 300_000)
    const isOpenAi = pipeline.local.protocol === 'openai'
    for (const model of models) {
      const body = isOpenAi
        ? {
            model,
            temperature,
            max_tokens: maxTokens,
            response_format: { type: 'json_object' },
            chat_template_kwargs: { enable_thinking: Boolean(pipeline.local.think) },
            messages: safeMessages
          }
        : {
            model,
            stream: false,
            think: Boolean(pipeline.local.think),
            format: 'json',
            keep_alive: pipeline.local.keepAlive || '5m',
            options: { temperature, num_predict: maxTokens },
            messages: safeMessages
          }
      const r = await fetchJsonWithTimeout(
        pipeline.local.chatUrl,
        { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) },
        timeout,
        fetchImpl
      )
      if (!r.ok) {
        attempts.push(`local:${model}:${r.error}`)
        continue
      }
      const text = isOpenAi
        ? (r.data?.choices?.[0]?.message?.content || r.data?.message?.content)
        : (r.data?.message?.content || r.data?.choices?.[0]?.message?.content)
      const parsed = parsePipelineJsonLoose(text)
      if (parsed) {
        return {
          ok: true,
          parsed,
          engine: `${isOpenAi ? 'local-openai' : 'ollama'}:${model}`,
          tier: 'local',
          redacted,
          attempts,
          latencyMs: Date.now() - startedAt
        }
      }
      attempts.push(`local:${model}:invalid_json`)
    }
  }

  // Tier 3: Cloud assist (blocked on `localOnly`, requires redaction when policy enforces it)
  const allowCloud = !localOnly && cloudAssist !== false && pipeline.cloud?.enabled !== false
  if (allowCloud) {
    if (pipeline.cloud.requireRedaction && !redacted) {
      attempts.push('cloud:redaction_required')
    } else {
      const keyInfo = resolvePipelineCloudKey(pipeline, { explicitKey: explicitCloudKey, env })
      if (!keyInfo.key) {
        attempts.push('cloud:key_missing')
      } else {
        const timeout = clampTimeout(cloudTimeoutMs, pipeline.cloud.timeoutMs, 1000, 120_000)
        const r = await fetchJsonWithTimeout(
          pipeline.cloud.chatUrl,
          {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${keyInfo.key}`
            },
            body: JSON.stringify({
              model: pipeline.cloud.model,
              temperature,
              max_tokens: maxTokens,
              response_format: { type: 'json_object' },
              messages: safeMessages
            })
          },
          timeout,
          fetchImpl
        )
        if (!r.ok) {
          attempts.push(`cloud:${pipeline.cloud.provider}:${r.error}`)
        } else {
          const parsed = parsePipelineJsonLoose(r.data?.choices?.[0]?.message?.content || '')
          if (parsed) {
            return {
              ok: true,
              parsed,
              engine: `${pipeline.cloud.provider}:${pipeline.cloud.model}`,
              tier: 'cloud',
              redacted,
              attempts,
              latencyMs: Date.now() - startedAt
            }
          }
          attempts.push(`cloud:${pipeline.cloud.provider}:invalid_json`)
        }
      }
    }
  }

  return {
    ok: false,
    parsed: null,
    engine: 'deterministic',
    tier: 'fallback',
    redacted,
    attempts,
    latencyMs: Date.now() - startedAt
  }
}

/**
 * Lightweight, secret-free health probe across all 3 tiers.
 */
export async function probeModelPipeline({
  pipeline = resolveModelPipeline(),
  env = process.env,
  timeoutMs = 2500,
  fetchImpl = globalThis.fetch
} = {}) {
  const keyInfo = resolvePipelineCloudKey(pipeline, { env })
  const decisionUrl = `${new URL(pipeline.decision.endpoint).origin}/health`
  const [decisionRes, localRes] = await Promise.all([
    pipeline.decision.enabled
      ? fetchJsonWithTimeout(decisionUrl, { method: 'GET' }, timeoutMs, fetchImpl)
      : Promise.resolve({ ok: false, error: 'disabled' }),
    pipeline.local.enabled
      ? fetchJsonWithTimeout(pipeline.local.healthUrl, { method: 'GET' }, timeoutMs, fetchImpl)
      : Promise.resolve({ ok: false, error: 'disabled' })
  ])

  const localAvailableModels = localRes.ok
    ? (Array.isArray(localRes.data?.models)
        ? localRes.data.models.map((m) => m?.name).filter(Boolean)
        : Array.isArray(localRes.data?.data)
          ? localRes.data.data.map((m) => m?.id).filter(Boolean)
          : [])
    : []

  return {
    schema: pipeline.schema,
    decision: {
      ok: Boolean(decisionRes.ok),
      endpoint: pipeline.decision.endpoint,
      model: pipeline.decision.model,
      error: decisionRes.ok ? null : decisionRes.error
    },
    local: {
      ok: Boolean(localRes.ok),
      protocol: pipeline.local.protocol,
      baseUrl: pipeline.local.baseUrl,
      configuredModels: [...pipeline.local.models],
      installedMatch: pipeline.local.models.filter((m) => localAvailableModels.includes(m)),
      error: localRes.ok ? null : localRes.error
    },
    cloud: {
      configured: Boolean(pipeline.cloud.enabled && keyInfo.key),
      provider: pipeline.cloud.provider,
      model: pipeline.cloud.model,
      keySource: keyInfo.source
    }
  }
}

/**
 * Decide whether a local model result should escalate to Tier 3 Cloud Final Review.
 */
export function shouldTriggerCloudReview({
  mode = 'local_with_cloud_fallback',
  highImpact = false,
  localConfidence = null,
  anomalies = 0,
  pipeline = resolveModelPipeline()
} = {}) {
  const cleanMode = VALID_PIPELINE_MODES.includes(mode) ? mode : (pipeline.review?.defaultMode || 'local_with_cloud_fallback')
  if (cleanMode === 'local_only') return { trigger: false, reason: 'local_only' }
  if (cleanMode === 'local_with_cloud_fallback') return { trigger: false, reason: 'fallback_mode' }
  if (pipeline.review?.enabled === false) return { trigger: false, reason: 'review_disabled' }
  if (Number(anomalies) > 0) return { trigger: true, reason: 'grounding_anomaly' }
  if (highImpact) return { trigger: true, reason: 'high_impact' }
  const low = pipeline.review?.uncertainBand?.low ?? 0.45
  const high = pipeline.review?.uncertainBand?.high ?? 0.85
  const conf = Number(localConfidence)
  if (localConfidence !== null && localConfidence !== undefined && Number.isFinite(conf)) {
    if (conf < low) return { trigger: true, reason: 'low_confidence' }
    if (conf < high) return { trigger: true, reason: 'uncertain_confidence' }
  }
  return { trigger: false, reason: 'high_confidence_low_impact' }
}

/**
 * Hard admission check for persistent writes (e.g. memfw long-term memory, trusted rules).
 */
export function canAutoPromoteAfterReview(cloudReview) {
  if (!cloudReview || typeof cloudReview !== 'object') return true
  return !BLOCKING_REVIEW_STATUSES.has(String(cloudReview.status || '').trim())
}

function redactPayloadValue(val, redactFn, maxStr = 1600) {
  if (typeof val === 'string') {
    const cleaned = redactFn(val)
    return cleaned.length > maxStr ? `${cleaned.slice(0, maxStr)}…` : cleaned
  }
  if (Array.isArray(val)) return val.slice(0, 12).map((item) => redactPayloadValue(item, redactFn, maxStr))
  if (val && typeof val === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(val).slice(0, 20)) {
      out[k] = redactPayloadValue(v, redactFn, maxStr)
    }
    return out
  }
  return val
}

/**
 * Mode C Cloud Verifier: reviews a strictly redacted `{ draft, evidence, localChecks }`
 * bundle and returns a calibrated `APPROVE | REVISE | REJECT` decision.
 * Fails closed (`status: 'pending_review'`) when unavailable and policy demands review.
 */
export async function runCloudReview({
  taskKind = 'general',
  draft = null,
  evidence = '',
  localChecks = null,
  triggerReason = 'high_impact',
  pipeline = resolveModelPipeline(),
  explicitCloudKey = '',
  env = process.env,
  redactFn = null,
  timeoutMs = null,
  fetchImpl = globalThis.fetch
} = {}) {
  const startedAt = Date.now()
  const failClosed = pipeline.review?.failClosedOnUnavailable !== false
  const unavailableStatus = failClosed ? 'pending_review' : 'skipped'

  if (pipeline.cloud?.enabled === false) {
    return { ok: false, status: unavailableStatus, verdict: null, reason: 'cloud_disabled', triggerReason, issues: [], suggestedFixes: [], confidence: null, summary: '', reviewedBy: null, redacted: false, latencyMs: 0 }
  }
  if (pipeline.cloud.requireRedaction !== false && typeof redactFn !== 'function') {
    return { ok: false, status: 'pending_review', verdict: null, reason: 'redaction_required', triggerReason, issues: [], suggestedFixes: [], confidence: null, summary: '', reviewedBy: null, redacted: false, latencyMs: 0 }
  }
  if (typeof fetchImpl !== 'function') {
    return { ok: false, status: unavailableStatus, verdict: null, reason: 'no_fetch', triggerReason, issues: [], suggestedFixes: [], confidence: null, summary: '', reviewedBy: null, redacted: typeof redactFn === 'function', latencyMs: 0 }
  }
  const keyInfo = resolvePipelineCloudKey(pipeline, { explicitKey: explicitCloudKey, env })
  if (!keyInfo.key) {
    return { ok: false, status: unavailableStatus, verdict: null, reason: 'key_missing', triggerReason, issues: [], suggestedFixes: [], confidence: null, summary: '', reviewedBy: null, redacted: typeof redactFn === 'function', latencyMs: 0 }
  }

  const safeRedact = typeof redactFn === 'function' ? redactFn : (s) => s
  const payload = {
    taskKind: String(taskKind || 'general').slice(0, 64),
    draft: redactPayloadValue(draft, safeRedact, 1200),
    evidence: redactPayloadValue(evidence, safeRedact, 2400),
    localChecks: redactPayloadValue(localChecks || {}, safeRedact, 600)
  }

  const messages = [
    {
      role: 'system',
      content: [
        '你是严格的独立终审复查器（Verifier）。根据提供的脱敏草稿（draft）、原文证据（evidence）和本地校验结果（localChecks）做独立核查。',
        '严禁当橡皮图章：如果草稿存在与证据矛盾、虚构文件路径/命令/报错、遗漏关键风险，必须判定 REVISE 或 REJECT。',
        '只返回一个合法 JSON 对象：',
        '{"verdict":"APPROVE|REVISE|REJECT","confidence":0.0,"summary":"一句话复查结论(<=60字)","issues":["发现的问题"],"suggestedFixes":["修正建议"]}'
      ].join('\n')
    },
    { role: 'user', content: JSON.stringify(payload) }
  ]

  const timeout = clampTimeout(timeoutMs, pipeline.review?.timeoutMs ?? pipeline.cloud.timeoutMs, 1000, 120_000)
  const r = await fetchJsonWithTimeout(
    pipeline.cloud.chatUrl,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${keyInfo.key}`
      },
      body: JSON.stringify({
        model: pipeline.cloud.model,
        temperature: 0,
        max_tokens: 420,
        response_format: { type: 'json_object' },
        messages
      })
    },
    timeout,
    fetchImpl
  )

  if (!r.ok) {
    return { ok: false, status: unavailableStatus, verdict: null, reason: r.error, triggerReason, issues: [], suggestedFixes: [], confidence: null, summary: '', reviewedBy: null, redacted: true, latencyMs: Date.now() - startedAt }
  }
  const parsed = parsePipelineJsonLoose(r.data?.choices?.[0]?.message?.content || '')
  const verdict = String(parsed?.verdict || '').trim().toUpperCase()
  if (!parsed || !VALID_CLOUD_REVIEW_VERDICTS.includes(verdict)) {
    return { ok: false, status: unavailableStatus, verdict: null, reason: 'invalid_review_json', triggerReason, issues: [], suggestedFixes: [], confidence: null, summary: '', reviewedBy: null, redacted: true, latencyMs: Date.now() - startedAt }
  }

  const confNum = Number(parsed.confidence)
  const status = verdict === 'APPROVE' ? 'approved' : verdict === 'REVISE' ? 'revise_required' : 'rejected'
  return {
    ok: true,
    status,
    verdict,
    reason: triggerReason,
    triggerReason,
    confidence: Number.isFinite(confNum) && confNum >= 0 && confNum <= 1 ? Number(confNum.toFixed(3)) : null,
    summary: String(parsed.summary || '').trim().slice(0, 160),
    issues: Array.isArray(parsed.issues) ? parsed.issues.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 8) : [],
    suggestedFixes: Array.isArray(parsed.suggestedFixes) ? parsed.suggestedFixes.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 8) : [],
    reviewedBy: `${pipeline.cloud.provider}:${pipeline.cloud.model}`,
    redacted: true,
    latencyMs: Date.now() - startedAt
  }
}

/**
 * Evaluate live HomelabOS `homelab_models_status` (`ModelFleetSnapshot`) before running
 * heavy local LLM jobs so co-resident GPU overload (e.g. 44 GB dual-load), critical memory
 * pressure, or thermal throttling can steer the pipeline cleanly.
 */
export function assessLocalModelPressure(
  modelsSnapshot,
  {
    targetNodeId = 'm5',
    targetModel = '',
    maxResidentVramGb = 32,
    minFreeMemoryPct = 12
  } = {}
) {
  const nodes = Array.isArray(modelsSnapshot?.nodes) ? modelsSnapshot.nodes : []
  if (!modelsSnapshot || nodes.length === 0) {
    return {
      verdict: 'unknown',
      reason: 'no_telemetry',
      recommendedAction: 'proceed_cautiously',
      nodeId: null,
      totalVramGb: 0,
      loadedModels: [],
      targetWarm: false,
      memoryFreePct: null,
      memoryPressure: null,
      thermalState: null,
      anomalies: []
    }
  }

  const needle = String(targetNodeId || '').trim().toLowerCase()
  const node = nodes.find((n) => String(n?.nodeId || '').toLowerCase() === needle)
    || nodes.find((n) => String(n?.hostName || '').toLowerCase().includes(needle))
    || nodes[0]

  const loaded = Array.isArray(node?.loadedModels) ? node.loadedModels : []
  const totalVramGb = Number(
    loaded.reduce((sum, m) => sum + (Number.isFinite(Number(m?.vramGb)) ? Number(m.vramGb) : 0), 0).toFixed(1)
  )
  const modelNames = loaded.map((m) => String(m?.name || '').trim()).filter(Boolean)
  const targetClean = String(targetModel || '').trim().toLowerCase()
  const targetWarm = Boolean(targetClean && modelNames.some((n) => n.toLowerCase() === targetClean))
  const anomalies = Array.isArray(node?.anomalies) ? node.anomalies : []
  const memPressure = String(node?.memoryPressure || 'normal').trim().toLowerCase()
  const thermal = String(node?.thermalState || 'nominal').trim().toLowerCase()
  const freePct = Number.isFinite(Number(node?.memoryFreePct)) ? Number(node.memoryFreePct) : null
  const base = {
    nodeId: String(node?.nodeId || ''),
    totalVramGb,
    loadedModels: modelNames,
    targetWarm,
    memoryFreePct: freePct,
    memoryPressure: memPressure,
    thermalState: thermal,
    anomalies: anomalies.map((a) => ({ code: a?.code || '', severity: a?.severity || '', title: a?.title || '' }))
  }

  if (node?.stale) {
    return { verdict: 'unknown', reason: 'stale_telemetry', recommendedAction: 'proceed_cautiously', ...base }
  }
  if (memPressure === 'critical' || thermal === 'critical' || anomalies.some((a) => a?.code === 'thermal_throttle' && a?.severity === 'critical')) {
    return { verdict: 'avoid_local', reason: memPressure === 'critical' ? 'memory_pressure_critical' : 'thermal_critical', recommendedAction: 'prefer_cloud', ...base }
  }
  if (freePct !== null && freePct < minFreeMemoryPct) {
    return { verdict: 'avoid_local', reason: 'memory_free_low', recommendedAction: 'prefer_cloud', ...base }
  }
  if (totalVramGb > maxResidentVramGb || (loaded.length >= 2 && !targetWarm) || (loaded.length >= 2 && totalVramGb >= maxResidentVramGb * 0.9)) {
    return { verdict: 'crowded', reason: 'co_resident_vram_high', recommendedAction: 'unload_idle_first', ...base }
  }
  if (memPressure === 'warn' || thermal === 'serious') {
    return { verdict: 'crowded', reason: memPressure === 'warn' ? 'memory_pressure_warn' : 'thermal_serious', recommendedAction: 'proceed_cautiously', ...base }
  }
  return { verdict: 'ok', reason: targetWarm ? 'target_warm_ready' : 'headroom_ok', recommendedAction: 'run_local', ...base }
}
