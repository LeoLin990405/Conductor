/**
 * Model Identity Parsing & Local CLI Default-Model Prober (`worker/runtime/model-identity-prober.mjs`)
 *
 * Leaf module in `worker/runtime/` (`DAG -> []`, zero local imports):
 *   - ACP / Orca / DSH model identity parsing & formatting
 *   - DSH durable `request/context` session log model probing
 *   - Local CLI settings & catalog probing (`codex`, `claude`, `qwen`, `zcode`, `model-catalog.json`)
 *   - Effective model label resolution for UI badges, dispatch logs, and event store
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'

const MODEL_TOKEN_RE = /^[a-zA-Z0-9._:/@+=\[\],"-]{1,160}$/
const MAX_SESSION_LOG_BYTES = 32 * 1024 * 1024
const DSH_RUNTIME_CACHE = new Map()

const DEFAULT_CLAUDE_SETTINGS_PATH = path.join(os.homedir(), '.claude', 'settings.json')
const DEFAULT_QWEN_SETTINGS_PATH = path.join(os.homedir(), '.qwen', 'settings.json')
const DEFAULT_MODEL_CATALOG_PATH = path.join(os.homedir(), '.conductor', 'model-catalog.json')
const DEFAULT_ZCODE_CONFIG_DIR = path.join(os.homedir(), '.zcode', 'v2')

let _catalogCache = { path: '', mtimeMs: -1, size: -1, modelsByAgent: Object.create(null) }
let _zcodeProviderCache = { dir: '', mtimeKey: '', value: null }

/**
 * Static offline fallback model lists per `orcaAgent` (shared source of truth with
 * `CLI_CAPABILITIES` in `cli-command-builders.mjs` so `model-identity-prober.mjs` has zero local deps).
 */
export const FALLBACK_MODELS_BY_AGENT = Object.freeze({
  claude: Object.freeze([
    'claude-opus-5-6',
    'claude-sonnet-5-6',
    'claude-opus-5-5',
    'claude-fable-5-2',
    'claude-sonnet-5-5',
    'claude-haiku-5-5'
  ]),
  codex: Object.freeze(['gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.1-terra']),
  grok: Object.freeze(['grok-4.7', 'grok-4.7-build-fast', 'grok-4.6']),
  pi: Object.freeze(['stepfun/step-5', 'stepfun/step-ultracode', 'stepfun/step-3.7-flash']),
  zcode: Object.freeze(['zai/glm-5.4', 'zai/glm-5.3', 'zai/glm-5.1', 'zai/glm-4.7']),
  'minimax-code': Object.freeze(['minimax/MiniMax-M4', 'minimax/MiniMax-M3']),
  'mimo-code': Object.freeze(['xiaomi/mimo-v2-pro', 'xiaomi/mimo-v2-omni']),
  kimi: Object.freeze(['kimi-k3.1', 'kimi-k2.5']),
  'qwen-code': Object.freeze(['qwen3.8-max', 'qwen4-max', 'qwen3.7-plus', 'qwen3.6-plus', 'qwen3.5-plus']),
  omp: Object.freeze(['doubao-seed-evolving', 'doubao-seed-2-2-turbo', 'doubao-seed-2.2-turbo', 'doubao-seed-2.1-pro']),
  dsh: Object.freeze([]),
  antigravity: Object.freeze([]),
  opencode: Object.freeze([])
})

function cleanToken(value, maxLen = 160) {
  const text = String(value || '').trim()
  if (!text || text.length > maxLen || !MODEL_TOKEN_RE.test(text)) return ''
  return text
}

/**
 * Parse the model identities used by Orca/ACP without guessing at boundaries.
 *
 * Orca ACP agents (including DSH) expose JSON tuple IDs such as
 * `["deepseek-account","deepseek-flash"]`. Other CLIs use opaque IDs such as
 * `zai/glm-5.3`; a slash alone must never be treated as a provider separator.
 */
export function parseModelIdentity(value) {
  if (Array.isArray(value)) {
    const provider = cleanToken(value[0])
    const model = cleanToken(value[1])
    if (!provider || !model) return null
    return { provider, model, id: JSON.stringify([provider, model]) }
  }
  if (value && typeof value === 'object') {
    if (!value.model && !value.modelId && !value.modelID && value.id) return parseModelIdentity(value.id)
    const provider = cleanToken(value.provider || value.providerId || value.providerID)
    const model = cleanToken(value.model || value.modelId || value.modelID || value.id)
    if (!model) return null
    return { provider, model, id: cleanToken(value.id) || (provider ? JSON.stringify([provider, model]) : model) }
  }
  const raw = cleanToken(String(value || '').replace(/[·•\s]*默认$/u, '').trim())
  if (!raw) return null
  if (raw.startsWith('[')) {
    try {
      const parsed = JSON.parse(raw)
      return Array.isArray(parsed) ? parseModelIdentity(parsed) : null
    } catch {
      return null
    }
  }
  return { provider: '', model: raw, id: raw }
}

export function formatModelIdentity(identity) {
  const parsed = parseModelIdentity(identity)
  if (!parsed) return ''
  return parsed.provider ? `${parsed.provider}/${parsed.model}` : parsed.model
}

/**
 * Read the current model route from an ACP `config_option_update` frame.
 * DSH encodes the opaque `model.currentValue` as JSON `[provider, model]`;
 * catalog entries are ignored so a listed/default model is never mistaken for the active one.
 */
export function parseAcpConfigOptionsRuntimeModel(update) {
  if (!update || typeof update !== 'object') return null
  const configOptions = update.configOptions || (update.sessionUpdate === 'config_option_update' ? update.configOptions : null)
  if (!Array.isArray(configOptions)) return null
  const modelOption = configOptions.find((option) => option && typeof option === 'object' && (option.category === 'model' || option.id === 'model'))
  if (!modelOption || typeof modelOption.currentValue !== 'string') return null
  const identity = parseModelIdentity(modelOption.currentValue)
  if (!identity) return null
  return {
    provider: identity.provider,
    model: identity.model,
    source: 'acp-config-option'
  }
}

/** Parse DSH's durable `request/context` event, the authoritative record of the provider/model used. */
export function parseDshRuntimeModelEvent(event) {
  if (!event || typeof event !== 'object' || event.type !== 'request/context') return null
  const data = event.data && typeof event.data === 'object' ? event.data : {}
  const provider = cleanToken(data.provider)
  const model = cleanToken(data.model)
  if (!provider || !model) return null
  return {
    provider,
    model,
    source: 'dsh-session',
    ...(Number.isFinite(Number(event.time)) ? { observedAt: Number(event.time) } : {})
  }
}

/** Extract the latest authoritative provider/model record from a DSH JSONL session log. */
export function parseDshSessionRuntimeModel(rawText) {
  const lines = String(rawText || '').split(/\r?\n/)
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim()
    if (!line.startsWith('{')) continue
    try {
      const parsed = parseDshRuntimeModelEvent(JSON.parse(line))
      if (parsed) return parsed
    } catch {
      // Ignore malformed/truncated lines; only complete request/context records are authoritative.
    }
  }
  return null
}

function projectKey(cwd) {
  let readable = ''
  let separatorRun = false
  for (let i = 0; i < cwd.length; i += 1) {
    const code = cwd.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable += '-'
      separatorRun = true
    } else if (ch !== '~' && /^[a-zA-Z0-9._-]$/.test(ch)) {
      readable += ch
      separatorRun = false
    } else {
      readable += `~${code.toString(16).toUpperCase().padStart(4, '0')}`
      separatorRun = false
    }
  }
  return `--${(readable.replace(/^-+/, '') || 'root').slice(0, 251)}--`
}

function sessionCandidates(sessionId) {
  const raw = cleanToken(sessionId)
  if (!raw) return []
  const unwrapped = raw.startsWith('orca_session_id:') ? raw.slice('orca_session_id:'.length) : raw
  return Array.from(new Set([raw, unwrapped, unwrapped.startsWith('session-') ? unwrapped : `session-${unwrapped}`]))
}

function findSessionLog({ sessionId, cwd = '', dshHome = '' } = {}) {
  const ids = sessionCandidates(sessionId)
  if (ids.length === 0) return null
  const homeCandidates = Array.from(
    new Set(
      [
        dshHome,
        process.env.DSH_HOME,
        path.join(os.homedir(), '.conductor', 'cli-homes', 'dsh'),
        path.join(os.homedir(), '.dsh')
      ].filter(Boolean)
    )
  )
  for (const home of homeCandidates) {
    const root = path.join(home, 'sessions')
    if (!fs.existsSync(root)) continue
    const projectDirs = cwd
      ? [path.join(root, projectKey(cwd))]
      : fs.readdirSync(root, { withFileTypes: true })
          .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink())
          .map((entry) => path.join(root, entry.name))
    for (const projectDir of projectDirs) {
      for (const id of ids) {
        const dir = path.join(projectDir, id)
        for (const name of ['session.v4.jsonl.zstd', 'session.v4.jsonl']) {
          const file = path.join(dir, name)
          try {
            const stat = fs.lstatSync(file)
            if (!stat.isFile() || stat.isSymbolicLink() || stat.size <= 0 || stat.size > MAX_SESSION_LOG_BYTES) continue
            return file
          } catch {
            // Try the next supported artifact name/path.
          }
        }
      }
    }
  }
  return null
}

function readSessionLog(file) {
  const compressed = file.endsWith('.zstd')
  const buffer = fs.readFileSync(file)
  if (!compressed) return buffer.toString('utf8')
  if (typeof zlib.zstdDecompressSync !== 'function') return ''
  const decoded = zlib.zstdDecompressSync(buffer, { maxOutputLength: MAX_SESSION_LOG_BYTES })
  return decoded.toString('utf8')
}

/**
 * Best-effort read of the provider/model DSH actually used for a session.
 * Returns null when the session has not issued a model request or its log is unavailable;
 * callers must keep the model unknown rather than fabricate a default.
 */
export function readDshRuntimeModel({ sessionId, cwd = '', dshHome = '' } = {}) {
  try {
    const file = findSessionLog({ sessionId, cwd, dshHome })
    if (!file) return null
    const stat = fs.statSync(file)
    const cacheKey = `${file}|${cleanToken(sessionId)}`
    const cached = DSH_RUNTIME_CACHE.get(cacheKey)
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.value
    const runtime = parseDshSessionRuntimeModel(readSessionLog(file))
    const value = runtime ? { ...runtime, sessionId: cleanToken(sessionId) } : null
    DSH_RUNTIME_CACHE.set(cacheKey, { mtimeMs: stat.mtimeMs, size: stat.size, value })
    if (DSH_RUNTIME_CACHE.size > 128) DSH_RUNTIME_CACHE.delete(DSH_RUNTIME_CACHE.keys().next().value)
    return value
  } catch {
    return null
  }
}

function readCodexDefaultModel() {
  try {
    const cfgPath = path.join(os.homedir(), '.codex', 'config.toml')
    if (!fs.existsSync(cfgPath)) return ''
    const raw = fs.readFileSync(cfgPath, 'utf8')
    const m = raw.match(/^\s*model\s*=\s*["']([^"'\n]+)["']/m)
    return m?.[1]?.trim() || ''
  } catch {
    return ''
  }
}

export function readClaudeDefaultModel({ configPath = DEFAULT_CLAUDE_SETTINGS_PATH } = {}) {
  const cfgPath = String(configPath || '').trim()
  if (!cfgPath) return ''
  try {
    const st = fs.lstatSync(cfgPath)
    if (st.isSymbolicLink() || !st.isFile() || st.size > 512 * 1024) return ''
    const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'))
    return typeof parsed?.model === 'string' ? parsed.model.trim() : ''
  } catch {
    return ''
  }
}

/**
 * Resolve a requested Claude `--model` argument against `~/.claude/settings.json`.
 * If a generic tier alias (`opus`) is requested while the user's local Claude settings
 * explicitly pin a concrete Opus version (e.g. `claude-opus-5-6`), honor the user's
 * concrete Opus model instead of letting the CLI alias downgrade to an older default.
 */
export function resolveClaudeModelArg(model, { configPath = DEFAULT_CLAUDE_SETTINGS_PATH } = {}) {
  const raw = String(model || '').trim()
  if (!raw) return null
  if (raw.toLowerCase() === 'opus') {
    const localDefault = readClaudeDefaultModel({ configPath })
    if (localDefault && /^claude-opus-/i.test(localDefault)) {
      return localDefault
    }
  }
  return raw
}

/**
 * Read non-secret local Qwen Code default model (`model.name`) from `~/.qwen/settings.json`.
 * Refuses symlinks, caps file size at 512KB, and never reads API keys or envKey fields.
 */
export function readQwenDefaultModel({ configPath = DEFAULT_QWEN_SETTINGS_PATH } = {}) {
  const cfgPath = String(configPath || '').trim()
  if (!cfgPath) return ''
  try {
    const st = fs.lstatSync(cfgPath)
    if (st.isSymbolicLink() || !st.isFile() || st.size > 512 * 1024) return ''
    const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'))
    const raw =
      typeof parsed?.model === 'string'
        ? parsed.model
        : parsed?.model && typeof parsed.model === 'object'
          ? parsed.model.name || parsed.model.id || ''
          : ''
    const clean = String(raw || '').trim()
    return /^[a-zA-Z0-9._:/-]{2,80}$/.test(clean) ? clean : ''
  } catch {
    return ''
  }
}

/**
 * Parse numeric version tuple from a model ID (e.g. `claude-opus-5-6` -> [5, 6], `gpt-6.3-astra` -> [6, 3])
 * so auto-discovered models rank newest versions first without hardcoded model lists.
 */
export function compareModelVersionDescending(a, b) {
  const extract = (id) =>
    (String(id || '').match(/\d+/g) || [])
      .map((n) => Number(n))
      .filter((n) => Number.isFinite(n) && n < 20000000) // ignore YYYYMMDD date stamps when shorter semver exists
      .slice(0, 4)
  const va = extract(a)
  const vb = extract(b)
  const len = Math.max(va.length, vb.length)
  for (let i = 0; i < len; i += 1) {
    const diff = (vb[i] ?? -1) - (va[i] ?? -1)
    if (diff !== 0) return diff
  }
  return String(a || '').localeCompare(String(b || ''))
}

/**
 * Read the best active auto-discovered default model for `agentId` from `~/.conductor/model-catalog.json`.
 * Pure `worker/runtime` helper (zero cross-domain imports, symlink-refused, mtime+size cache).
 */
export function readCatalogDefaultModel(agentId, { catalogPath = DEFAULT_MODEL_CATALOG_PATH } = {}) {
  const aid = String(agentId || '').trim().toLowerCase()
  if (!aid || !catalogPath) return ''
  try {
    const st = fs.lstatSync(catalogPath)
    if (st.isSymbolicLink() || !st.isFile() || st.size > 2 * 1024 * 1024) return ''
    if (_catalogCache.path === catalogPath && _catalogCache.mtimeMs === st.mtimeMs && _catalogCache.size === st.size) {
      return _catalogCache.modelsByAgent[aid] || ''
    }
    const parsed = JSON.parse(fs.readFileSync(catalogPath, 'utf8'))
    const rawModels = parsed?.models && typeof parsed.models === 'object' ? parsed.models : {}
    const grouped = Object.create(null)
    for (const entry of Object.values(rawModels)) {
      if (!entry || typeof entry !== 'object') continue
      const entryAgent = String(entry.agentId || '').trim().toLowerCase()
      const modelId = String(entry.modelId || '').trim()
      if (!entryAgent || !modelId) continue
      const status = String(entry.status || '').toLowerCase()
      if (status === 'deprecated' || status === 'dismissed') continue
      if (!grouped[entryAgent]) grouped[entryAgent] = []
      grouped[entryAgent].push({ modelId, isDefault: Boolean(entry.isDefault) })
    }
    const bestByAgent = Object.create(null)
    for (const [agentKey, list] of Object.entries(grouped)) {
      list.sort((x, y) => {
        if (x.isDefault !== y.isDefault) return x.isDefault ? -1 : 1
        return compareModelVersionDescending(x.modelId, y.modelId)
      })
      bestByAgent[agentKey] = list[0]?.modelId || ''
    }
    _catalogCache = { path: catalogPath, mtimeMs: st.mtimeMs, size: st.size, modelsByAgent: bestByAgent }
    return bestByAgent[aid] || ''
  } catch {
    return ''
  }
}

/**
 * Read non-secret local ZCode provider selection (`bigmodel` vs `zai`) from `~/.zcode/v2/`
 * (`setting.json` + `provider_config.json` ONLY; never reads `credentials.json`).
 */
export function readZcodeConfiguredProvider({ configDir = DEFAULT_ZCODE_CONFIG_DIR } = {}) {
  const dir = String(configDir || '').trim()
  if (!dir) return { domain: '', providerId: '', modelId: '' }
  try {
    const settingPath = path.join(dir, 'setting.json')
    const providerPath = path.join(dir, 'provider_config.json')
    const safeStat = (p) => {
      try {
        const st = fs.lstatSync(p)
        if (st.isSymbolicLink() || !st.isFile() || st.size > 512 * 1024) return null
        return st
      } catch {
        return null
      }
    }
    const stSet = safeStat(settingPath)
    const stProv = safeStat(providerPath)
    const mtimeKey = `${stSet ? `${stSet.mtimeMs}:${stSet.size}` : '-'}|${stProv ? `${stProv.mtimeMs}:${stProv.size}` : '-'}`
    if (_zcodeProviderCache.dir === dir && _zcodeProviderCache.mtimeKey === mtimeKey && _zcodeProviderCache.value) {
      return _zcodeProviderCache.value
    }
    let domain = ''
    let providerId = ''
    let modelId = ''
    if (stSet) {
      const parsed = JSON.parse(fs.readFileSync(settingPath, 'utf8'))
      domain = String(parsed?.providerFamilyDomain || '').trim().toLowerCase()
    }
    if (stProv) {
      const parsed = JSON.parse(fs.readFileSync(providerPath, 'utf8'))
      const sel = parsed?.ModelSelection || parsed?.modelSelection || null
      if (sel && typeof sel === 'object') {
        providerId = String(sel.providerId || '').trim()
        modelId = String(sel.modelId || '').trim()
      }
    }
    const value = { domain, providerId, modelId }
    _zcodeProviderCache = { dir, mtimeKey, value }
    return value
  } catch {
    return { domain: '', providerId: '', modelId: '' }
  }
}

/**
 * Normalize a requested ZCode `--model` value against the user's authenticated ZCode provider
 * domain (`bigmodel` vs `zai`). Prevents `Error: Unknown model provider: zai` when ZCode is
 * signed into domestic BigModel (`account:bigmodel-*`) while Orca's catalog lists `zai/glm-*`.
 * Returns `null` when `--model` should be omitted so ZCode uses its native saved default.
 */
export function resolveZcodeModelArg(model, { configDir = DEFAULT_ZCODE_CONFIG_DIR } = {}) {
  const raw = String(model || '').trim()
  if (!raw) return null
  const cfg = readZcodeConfiguredProvider({ configDir })
  const isBigModel = cfg.domain === 'bigmodel' || /^account:bigmodel/i.test(cfg.providerId)
  if (!isBigModel) {
    return raw.includes('/') ? raw : `zai/${raw}`
  }
  const hasSlash = raw.includes('/')
  const isZaiPrefixed = /^zai\//i.test(raw)
  if (hasSlash && !isZaiPrefixed) {
    return raw
  }
  const bare = isZaiPrefixed ? raw.slice(4).trim() : raw
  if (!bare) return null
  if (!cfg.providerId || (cfg.modelId && bare.toLowerCase() === cfg.modelId.toLowerCase())) {
    return null
  }
  return `${cfg.providerId}/${bare}`
}

/**
 * Resolve the effective model name for UI badges, dispatch logs, and event store
 * even when `--model` was not passed explicitly (never returns inner parens).
 * Priority: explicit profile.model -> live agent.defaultModel -> local CLI settings ->
 * live auto-discovered model-catalog.json -> static offline fallbackModels[0].
 */
export function resolveEffectiveModelLabel(agent = null, profile = null, opts = null) {
  const explicit = String(profile?.model || '').trim()
  if (explicit) {
    const identity = parseModelIdentity(explicit)
    return identity
      ? { model: identity.model, provider: identity.provider, isDefault: false }
      : { model: explicit, provider: '', isDefault: false }
  }
  const orcaAgent = String(agent?.orcaAgent || agent?.id || '').trim().toLowerCase()
  const agentDefault = String(agent?.defaultModel || '').trim()
  let fallback = agentDefault
  if (!fallback && orcaAgent === 'codex') fallback = readCodexDefaultModel()
  if (!fallback && orcaAgent === 'claude') {
    fallback = readClaudeDefaultModel(
      opts?.claudeConfigPath !== undefined ? { configPath: opts.claudeConfigPath } : undefined
    )
  }
  if (!fallback && (orcaAgent === 'qwen-code' || orcaAgent === 'qwen')) {
    fallback = readQwenDefaultModel(
      opts?.qwenConfigPath !== undefined ? { configPath: opts.qwenConfigPath } : undefined
    )
  }
  if (!fallback && orcaAgent) {
    fallback = readCatalogDefaultModel(
      orcaAgent,
      opts?.catalogPath !== undefined ? { catalogPath: opts.catalogPath } : undefined
    )
  }
  if (!fallback) {
    const fallbackModels = FALLBACK_MODELS_BY_AGENT[orcaAgent]
    if (Array.isArray(fallbackModels) && fallbackModels.length > 0) {
      fallback = fallbackModels[0]
    }
  }
  return { model: fallback || '', isDefault: Boolean(fallback) }
}
