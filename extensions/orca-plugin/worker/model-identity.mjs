import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'

const MODEL_TOKEN_RE = /^[a-zA-Z0-9._:/@+=\[\],"-]{1,160}$/
const MAX_SESSION_LOG_BYTES = 32 * 1024 * 1024
const DSH_RUNTIME_CACHE = new Map()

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
  const root = path.join(dshHome || process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'sessions')
  const ids = sessionCandidates(sessionId)
  if (ids.length === 0 || !fs.existsSync(root)) return null
  const projectDirs = cwd ? [path.join(root, projectKey(cwd))] : fs.readdirSync(root, { withFileTypes: true })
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
