/**
 * worker/knowledge/ha500-lancedb-client.mjs
 *
 * Zero-dependency HTTP client for HA500 Unified LanceDB Service 0.1.0 (Node 20+ ESM).
 * Enforces private-host allowlist, no userinfo, redirect:'error', finite timeouts,
 * pre-flight secret redaction on text & metadata, and fail-open responses.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { redactSecretTokens } from './event-lesson-distiller.mjs'

export const DEFAULT_LANCEDB_URL = 'http://127.0.0.1:8765'
export const DEFAULT_HEALTH_TIMEOUT_MS = 4000
export const DEFAULT_OP_TIMEOUT_MS = 10000

const DEFAULT_HOMELAB_ENV_REL = path.join('.config', 'homelab-os', 'mcp.env')
const MAX_ENV_BYTES = 64 * 1024
const MAX_METADATA_DEPTH = 6
const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0
const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/
const TS_NET_HOST_RE = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.ts\.net$/
const SECRET_META_KEY_RE =
  /(?:api[_-]?key|secret|token|password|passwd|pwd|auth(?:orization)?|cookie|credential|private[_-]?key|access[_-]?key)/i

const stripHealth = (u) => String(u || '').trim().replace(/\/health\/?$/i, '').replace(/\/+$/, '')

function isPrivateIpv4(host) {
  const m = IPV4_RE.exec(host)
  if (!m) return false
  const [a, b, c, d] = m.slice(1).map(Number)
  if ([a, b, c, d].some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false
  return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 100 && b >= 64 && b <= 127)
}

export function isAllowedLanceDbUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false
  let parsed
  try { parsed = new URL(rawUrl.trim()) } catch { return false }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
  if (parsed.username || parsed.password) return false
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  return Boolean(host && (host === 'localhost' || host === '::1' || isPrivateIpv4(host) || TS_NET_HOST_RE.test(host)))
}

function parseLanceDbFromNasProbes(rawProbes) {
  const raw = String(rawProbes || '').trim()
  if (!raw) return ''
  if (raw.startsWith('[') || raw.startsWith('{')) {
    try {
      const parsed = JSON.parse(raw)
      if (Array.isArray(parsed)) {
        const hit = parsed.find((e) => e && typeof e === 'object' && (/lancedb/i.test(String(e.name || '')) || /:8765(?:\/|$)/.test(String(e.url || ''))))
        return hit?.url ? stripHealth(hit.url) : ''
      }
      if (parsed && typeof parsed === 'object') {
        const key = Object.keys(parsed).find((k) => /lancedb/i.test(k))
        if (key && typeof parsed[key] === 'string') return stripHealth(parsed[key])
        if (key && typeof parsed[key]?.url === 'string') return stripHealth(parsed[key].url)
        if (typeof parsed.url === 'string' && /lancedb|:8765/i.test(parsed.url)) return stripHealth(parsed.url)
      }
    } catch { return '' }
  }
  for (const part of raw.split(/[,;\n]+/)) {
    const seg = part.trim()
    if (!/lancedb/i.test(seg)) continue
    const m = seg.match(/https?:\/\/[^\s"'|,;]+/i)
    if (m) return stripHealth(m[0])
  }
  return ''
}

function readEnvFileNoSymlink(envPath) {
  if (!envPath || typeof envPath !== 'string') return {}
  let st
  try { st = fs.lstatSync(envPath) } catch { return {} }
  if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_ENV_BYTES) return {}
  let fd
  let content = ''
  try {
    fd = fs.openSync(envPath, fs.constants.O_RDONLY | O_NOFOLLOW)
    content = fs.readFileSync(fd, 'utf8')
  } catch { return {} } finally {
    if (fd !== undefined) { try { fs.closeSync(fd) } catch { /* ignore */ } }
  }
  const out = {}
  for (const line of content.split(/\r?\n/)) {
    const t = line.trim()
    if (!t || t.startsWith('#')) continue
    const s = t.startsWith('export ') ? t.slice(7).trim() : t
    const eq = s.indexOf('=')
    if (eq <= 0) continue
    let val = s.slice(eq + 1).trim()
    if (val.length >= 2 && ((val[0] === '"' && val.at(-1) === '"') || (val[0] === "'" && val.at(-1) === "'"))) {
      val = val.slice(1, -1)
    }
    out[s.slice(0, eq).trim()] = val
  }
  return out
}

export function resolveLanceDbUrl({ url, envPath, env } = {}) {
  if (typeof url === 'string' && url.trim()) return stripHealth(url)
  const effectiveEnv = env ?? process.env
  if (typeof effectiveEnv?.CONDUCTOR_LANCEDB_URL === 'string' && effectiveEnv.CONDUCTOR_LANCEDB_URL.trim()) {
    return stripHealth(effectiveEnv.CONDUCTOR_LANCEDB_URL)
  }
  const fromEnv = parseLanceDbFromNasProbes(effectiveEnv?.HOMELAB_NAS_PROBES)
  if (fromEnv) return fromEnv

  const target = envPath !== undefined ? envPath : env === undefined ? path.join(os.homedir(), DEFAULT_HOMELAB_ENV_REL) : ''
  if (target) {
    const fileEnv = readEnvFileNoSymlink(target)
    if (fileEnv.CONDUCTOR_LANCEDB_URL) return stripHealth(fileEnv.CONDUCTOR_LANCEDB_URL)
    const fromFile = parseLanceDbFromNasProbes(fileEnv.HOMELAB_NAS_PROBES)
    if (fromFile) return fromFile
  }
  return DEFAULT_LANCEDB_URL
}

const redactStr = (v) => (typeof v === 'string' ? redactSecretTokens(v) : v)

function redactMetadata(value, depth = 0) {
  if (depth > MAX_METADATA_DEPTH) return '[REDACTED_DEPTH]'
  if (typeof value === 'string') return redactSecretTokens(value)
  if (Array.isArray(value)) return value.map((item) => redactMetadata(item, depth + 1))
  if (value && typeof value === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(value)) {
      out[k] = SECRET_META_KEY_RE.test(k) && typeof v === 'string' ? '[REDACTED]' : redactMetadata(v, depth + 1)
    }
    return out
  }
  return value
}

async function requestLanceDb(method, endpoint, body, opts = {}) {
  const baseUrl = resolveLanceDbUrl(opts)
  const targetUrl = `${baseUrl}${endpoint}`
  if (!isAllowedLanceDbUrl(baseUrl) || !isAllowedLanceDbUrl(targetUrl)) {
    return { ok: false, errorCode: 'LANCEDB_URL_FORBIDDEN', error: `Refused disallowed LanceDB URL: ${redactSecretTokens(baseUrl)}`, url: baseUrl }
  }
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch
  if (typeof fetchImpl !== 'function') {
    return { ok: false, errorCode: 'LANCEDB_FETCH_UNAVAILABLE', error: 'No fetch implementation available' }
  }
  const defaultTimeout = endpoint === '/health' ? DEFAULT_HEALTH_TIMEOUT_MS : DEFAULT_OP_TIMEOUT_MS
  const timeoutMs = typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : defaultTimeout
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const startedAt = Date.now()
  try {
    const res = await fetchImpl(targetUrl, {
      method,
      redirect: 'error',
      signal: controller.signal,
      headers: { accept: 'application/json', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {})
    })
    const latencyMs = Date.now() - startedAt
    const rawText = await res.text()
    let data = null
    if (rawText) {
      try { data = JSON.parse(rawText) } catch { data = { raw: redactSecretTokens(rawText.slice(0, 1024)) } }
    }
    if (!res.ok) {
      return { ok: false, status: res.status, latencyMs, errorCode: 'LANCEDB_HTTP_ERROR', error: redactSecretTokens(data?.detail || data?.error || `HTTP ${res.status}`), data }
    }
    return { ok: true, status: res.status, latencyMs, data }
  } catch (err) {
    const latencyMs = Date.now() - startedAt
    const msg = String(err?.message || err || '')
    const name = String(err?.name || '')
    const errorCode = name === 'AbortError' || name === 'TimeoutError' ? 'LANCEDB_TIMEOUT' : /redirect/i.test(msg) ? 'LANCEDB_REDIRECT_REFUSED' : 'LANCEDB_NETWORK_ERROR'
    return { ok: false, latencyMs, errorCode, error: redactSecretTokens(msg.slice(0, 300)) }
  } finally {
    clearTimeout(timer)
  }
}

const cleanMeta = (m) => (m && typeof m === 'object' ? redactMetadata(m) : {})
const sanitizeSource = (s = {}) => ({
  source_id: String(s.source_id || ''),
  modality: String(s.modality || 'memory'),
  domain: String(s.domain || 'memory'),
  uri: String(s.uri || ''),
  sha256: String(s.sha256 || ''),
  title: redactStr(s.title ?? ''),
  mime_type: String(s.mime_type || 'text/plain'),
  size_bytes: Number.isFinite(Number(s.size_bytes)) ? Number(s.size_bytes) : 0,
  metadata: cleanMeta(s.metadata)
})
const sanitizeChunk = (c = {}) => ({
  chunk_id: String(c.chunk_id || ''),
  source_id: String(c.source_id || ''),
  domain: String(c.domain || 'memory'),
  modality: String(c.modality || 'memory'),
  locator: String(c.locator || ''),
  text: redactStr(c.text ?? ''),
  metadata: cleanMeta(c.metadata)
})
const sanitizeLink = (l = {}) => ({
  link_id: String(l.link_id || ''),
  from_id: String(l.from_id || ''),
  to_id: String(l.to_id || ''),
  relation: String(l.relation || 'related_to'),
  weight: Number.isFinite(Number(l.weight)) ? Number(l.weight) : 1,
  note: redactStr(l.note ?? '')
})

async function upsertOneOrMany(endpoint, input, sanitizer, opts) {
  if (!Array.isArray(input)) return requestLanceDb('POST', endpoint, sanitizer(input), opts)
  const results = []
  for (const item of input) results.push(await requestLanceDb('POST', endpoint, sanitizer(item), opts))
  const failed = results.find((r) => !r.ok)
  return { ok: !failed, count: results.length, results, ...(failed ? { errorCode: failed.errorCode, error: failed.error } : {}) }
}

export const checkLanceDbHealth = (opts = {}) => requestLanceDb('GET', '/health', undefined, opts)
export const upsertLanceDbSources = (sources, opts = {}) => upsertOneOrMany('/sources/upsert', sources, sanitizeSource, opts)
export const upsertLanceDbLinks = (links, opts = {}) => upsertOneOrMany('/links/upsert', links, sanitizeLink, opts)
export const deleteLanceDbSource = (idOrObj, opts = {}) =>
  requestLanceDb('POST', '/sources/delete', { source_id: typeof idOrObj === 'string' ? idOrObj : String(idOrObj?.source_id || '') }, opts)
export const rebuildLanceDbFts = (opts = {}) => requestLanceDb('POST', '/fts/rebuild', {}, opts)

export async function upsertLanceDbChunks(chunksInput, opts = {}) {
  const wrapped = chunksInput && !Array.isArray(chunksInput) && Array.isArray(chunksInput.chunks)
  const rawChunks = wrapped ? chunksInput.chunks : Array.isArray(chunksInput) ? chunksInput : []
  return requestLanceDb('POST', '/chunks/upsert', {
    chunks: rawChunks.map(sanitizeChunk),
    auto_embed: (wrapped ? chunksInput.auto_embed : undefined) ?? opts.autoEmbed ?? opts.auto_embed ?? true,
    rebuild_fts: (wrapped ? chunksInput.rebuild_fts : undefined) ?? opts.rebuildFts ?? opts.rebuild_fts ?? false
  }, opts)
}

export async function searchLanceDb(params = {}, opts = {}) {
  return requestLanceDb('POST', '/search', {
    query: redactStr(params.query ?? ''),
    mode: String(params.mode || 'hybrid'),
    limit: Number.isFinite(Number(params.limit)) ? Number(params.limit) : 10,
    ...(params.domain ? { domain: String(params.domain) } : {}),
    ...(params.modality ? { modality: String(params.modality) } : {}),
    ...(params.source_id ? { source_id: String(params.source_id) } : {}),
    include_source: params.include_source ?? params.includeSource ?? true,
    include_links: params.include_links ?? params.includeLinks ?? true
  }, opts)
}

export function createLanceDbClient(baseOpts = {}) {
  const merge = (o) => (o ? { ...baseOpts, ...o } : baseOpts)
  return {
    url: resolveLanceDbUrl(baseOpts),
    health: (o) => checkLanceDbHealth(merge(o)),
    checkHealth: (o) => checkLanceDbHealth(merge(o)),
    upsertSources: (s, o) => upsertLanceDbSources(s, merge(o)),
    upsertChunks: (c, o) => upsertLanceDbChunks(c, merge(o)),
    upsertLinks: (l, o) => upsertLanceDbLinks(l, merge(o)),
    search: (p, o) => searchLanceDb(p, merge(o)),
    deleteSource: (id, o) => deleteLanceDbSource(id, merge(o)),
    rebuildFts: (o) => rebuildLanceDbFts(merge(o))
  }
}
