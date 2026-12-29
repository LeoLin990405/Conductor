/**
 * Read-only HomeLab OS v3.0.0 MCP Client & Dual-Source Fleet Telemetry Merger.
 *
 * Security invariants:
 * - Strict read-only allowlist (`HOMELAB_READONLY_TOOLS`); write/exec/power tools are always refused.
 * - Credentials stay internal (`readHomelabToken`); never logged, returned, or embedded in error strings.
 * - Refuses symlinked `mcp.env` files via `fs.lstatSync`.
 * - Allows only loopback, RFC1918 LAN, and Tailscale (`100.64/10`, `*.ts.net`) HTTP(S) URLs with `redirect: 'error'`.
 * - Always strips `blockedHosts` (e.g. `m2`) from merged fleet results, even if HomeLab OS returns them.
 * - Fail-open fallback to `probeFleetHosts()` (`~/bin/homelab-status`) when HomeLab OS is unreachable.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { loadFleetConfig, probeFleetHosts } from './fleet-worktree.mjs'

const DEFAULT_HOMELAB_ENV_PATH = path.join(os.homedir(), '.config', 'homelab-os', 'mcp.env')

export const HOMELAB_READONLY_TOOLS = Object.freeze([
  'homelab_overview', 'homelab_fleet_status', 'homelab_fleet_node', 'homelab_fleet_alerts',
  'homelab_compute_capacity', 'homelab_energy_status', 'homelab_list_devices', 'homelab_get_device',
  'homelab_list_services', 'homelab_proxy_status', 'homelab_gateway_services', 'homelab_egress_audit',
  'homelab_topology_home', 'homelab_updates_status',
  'nas_status', 'nas_storage', 'nas_docker_ls', 'nas_apps', 'nas_files', 'nas_downloads',
  'ops_tri_layer_status', 'ops_ego_route', 'ops_ego_check',
  'thermal_status', 'thermal_diagnose', 'knowledge_stack_status',
  'machine_services', 'machine_memory_inspect', 'machine_storage_inspect', 'machine_os_inspect',
  'router_overview',
  'compute_k3s_overview', 'compute_k3s_pods', 'compute_k3s_events',
  'compute_longhorn_status', 'compute_velero_status', 'compute_workloads',
  'homelab_task_queue', 'homelab_jobs_get', 'homelab_power_mode_status', 'homelab_incidents_list',
  'homelab_models_status', 'homelab_aps_status', 'homelab_switches_status'
])

const READONLY_TOOL_SET = new Set(HOMELAB_READONLY_TOOLS)

export function isHomelabToolAllowed(toolName) {
  return typeof toolName === 'string' && READONLY_TOOL_SET.has(toolName.trim())
}

function isAllowedIpv4(host) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (!m) return false
  const octets = m.slice(1).map(Number)
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false
  const [a, b] = octets
  return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 100 && b >= 64 && b <= 127)
}

export function isAllowedHomelabUrl(rawUrl) {
  const text = String(rawUrl || '').trim()
  if (!text) return false
  let parsed
  try { parsed = new URL(text) } catch { return false }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
  if (parsed.username || parsed.password) return false
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (!host) return false
  if (host === 'localhost' || host.endsWith('.localhost')) return true
  if (host === '::1' || /^f[cd][0-9a-f]{2}:/.test(host)) return true
  if (host.endsWith('.ts.net') && host.length > 7) return true
  return isAllowedIpv4(host)
}

function sanitizeErrorText(raw, token = '') {
  let text = String(raw || '').replace(/\s+/g, ' ').trim()
  if (token && token.length >= 4) text = text.split(token).join('[REDACTED]')
  text = text.replace(/authorization\s*:\s*bearer\s+\S+/gi, 'Authorization: Bearer [REDACTED]')
  text = text.replace(/authorization\s*:\s*[^\r\n,;]+/gi, 'Authorization: [REDACTED]')
  text = text.replace(/bearer\s+\S+/gi, 'Bearer [REDACTED]')
  return text.slice(0, 260)
}

function stripQuotes(value) {
  const t = String(value || '').trim()
  if (t.length >= 2 && ((t[0] === '"' && t.at(-1) === '"') || (t[0] === "'" && t.at(-1) === "'"))) {
    return t.slice(1, -1)
  }
  return t
}

function parseEnvContent(content) {
  const out = {}
  for (const rawLine of String(content || '').split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const cleaned = line.startsWith('export ') ? line.slice(7).trim() : line
    const eqIdx = cleaned.indexOf('=')
    if (eqIdx <= 0) continue
    const key = cleaned.slice(0, eqIdx).trim()
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) out[key] = stripQuotes(cleaned.slice(eqIdx + 1))
  }
  return out
}

function readEnvFileNoSymlink(targetPath) {
  if (!targetPath) return {}
  let st
  try { st = fs.lstatSync(targetPath) } catch { return {} }
  if (st.isSymbolicLink() || !st.isFile()) return {}
  try { return parseEnvContent(fs.readFileSync(targetPath, 'utf8')) } catch { return {} }
}

function resolveCombinedEnv({ envPath, env } = {}) {
  const sourceEnv = env ?? process.env
  let filePath = ''
  if (envPath) {
    filePath = path.resolve(String(envPath))
  } else if (env === undefined) {
    const fromEnv = String(sourceEnv?.HOMELAB_MCP_ENV || '').trim()
    filePath = fromEnv ? path.resolve(fromEnv) : DEFAULT_HOMELAB_ENV_PATH
  } else if (String(sourceEnv?.HOMELAB_MCP_ENV || '').trim()) {
    filePath = path.resolve(String(sourceEnv.HOMELAB_MCP_ENV).trim())
  }
  const fileVars = filePath ? readEnvFileNoSymlink(filePath) : {}
  const pick = (key) => {
    const v = sourceEnv?.[key]
    return v !== undefined && v !== null && String(v).trim() !== '' ? String(v).trim() : String(fileVars[key] || '').trim()
  }
  return { pick }
}

function readHomelabToken(opts = {}) {
  const pick = opts?.pick || resolveCombinedEnv(opts).pick
  return pick('HOMELAB_API_TOKEN')
}

export function parseNasProbes(raw) {
  const entries = Array.isArray(raw) ? raw : String(raw || '').split(',').map((s) => s.trim()).filter(Boolean)
  const out = []
  for (const item of entries) {
    let host = '', name = '', url = ''
    if (item && typeof item === 'object') {
      host = String(item.host || '').trim().toLowerCase()
      name = String(item.name || '').trim()
      url = String(item.url || '').trim()
    } else if (typeof item === 'string') {
      const parts = item.split('|')
      if (parts.length < 3) continue
      host = parts[0].trim().toLowerCase(); name = parts[1].trim(); url = parts.slice(2).join('|').trim()
    }
    if (host && name && url && /^https?:\/\//i.test(url)) out.push({ host, name, url })
  }
  return out
}

export function loadHomelabEnv({ envPath, env } = {}) {
  const { pick } = resolveCombinedEnv({ envPath, env })
  return {
    url: pick('HOMELAB_MCP_URL'),
    hasToken: Boolean(pick('HOMELAB_API_TOKEN')),
    nasProbes: parseNasProbes(pick('HOMELAB_NAS_PROBES'))
  }
}

function parseSsePayloads(rawText) {
  const payloads = []
  for (const block of String(rawText || '').replace(/\r\n/g, '\n').split('\n\n')) {
    const dataLines = []
    for (const line of block.split('\n')) {
      if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart())
    }
    if (dataLines.length === 0) continue
    const joined = dataLines.join('\n').trim()
    if (!joined || joined === '[DONE]') continue
    try { payloads.push(JSON.parse(joined)) } catch { /* skip non-JSON heartbeats */ }
  }
  return payloads
}

function parseMcpRpcResponse(rawText, contentType = '', requestId = null) {
  const text = String(rawText || '').trim()
  if (!text) return null
  if (contentType.toLowerCase().includes('text/event-stream') || /^(event:|data:)/m.test(text)) {
    const items = parseSsePayloads(text)
    if (items.length === 0) return null
    if (requestId !== null) {
      const exact = items.find((i) => i && i.id === requestId && (i.result !== undefined || i.error !== undefined))
      if (exact) return exact
    }
    return items.findLast((i) => i && (i.result !== undefined || i.error !== undefined)) || items.at(-1)
  }
  try { return JSON.parse(text) } catch { return null }
}

function extractMcpResultData(result) {
  if (!result || typeof result !== 'object') return result ?? null
  const firstText = Array.isArray(result.content) ? result.content[0]?.text : undefined
  if (typeof firstText === 'string') {
    const trimmed = firstText.trim()
    if (!trimmed) return null
    try { return JSON.parse(trimmed) } catch { return { text: trimmed } }
  }
  return result.structuredContent !== undefined ? result.structuredContent : result
}

function classifyFetchError(err, token) {
  const name = String(err?.name || '')
  const msg = String(err?.cause?.message || err?.message || err)
  if (name === 'AbortError' || name === 'TimeoutError' || /aborted|timed?\s*out/i.test(msg)) {
    return { errorCode: 'TIMEOUT', error: sanitizeErrorText(msg || 'Request timed out', token) }
  }
  if (/redirect/i.test(msg)) {
    return { errorCode: 'REDIRECT_BLOCKED', error: sanitizeErrorText(msg, token) }
  }
  return { errorCode: 'NETWORK_ERROR', error: sanitizeErrorText(msg || 'Network error', token) }
}

let rpcSeq = 0

const VECTOR_PIPELINES = new Set(['lancedb', 'memfw', 'tunnel_reconnect'])
const VECTOR_SCOPES = new Set(['all', 'memory', 'knowledge'])

async function invokeHomelabMcpTool(
  cleanTool,
  args = {},
  { envPath, env, fetchFn = globalThis.fetch, timeoutMs = 8000 } = {}
) {
  const fail = (errorCode, error, latencyMs = 0) => ({ ok: false, tool: cleanTool, data: null, latencyMs, errorCode, error })
  const { pick } = resolveCombinedEnv({ envPath, env })
  const url = pick('HOMELAB_MCP_URL')
  if (!url) return fail('MISSING_URL', 'HOMELAB_MCP_URL is not configured')
  if (!isAllowedHomelabUrl(url)) {
    return fail('DISALLOWED_URL', 'HOMELAB_MCP_URL must be private, Tailscale, or loopback HTTP(S) without credentials')
  }

  const token = readHomelabToken({ pick })
  const requestId = ++rpcSeq
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), Math.max(200, Math.min(60_000, Number(timeoutMs) || 8000)))
  const startedAt = Date.now()
  try {
    const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(token ? { authorization: `Bearer ${token}` } : {}) }
    const res = await fetchFn(url, {
      method: 'POST', headers, redirect: 'error', signal: controller.signal,
      body: JSON.stringify({ jsonrpc: '2.0', id: requestId, method: 'tools/call', params: { name: cleanTool, arguments: args && typeof args === 'object' ? args : {} } })
    })
    const latencyMs = Math.max(0, Date.now() - startedAt)
    const rawBody = await res.text()
    if (!res.ok) return fail(`HTTP_${res.status}`, sanitizeErrorText(`MCP HTTP ${res.status}: ${rawBody.slice(0, 180)}`, token), latencyMs)
    const rpc = parseMcpRpcResponse(rawBody, res.headers?.get?.('content-type') || '', requestId)
    if (!rpc || typeof rpc !== 'object') return fail('INVALID_RESPONSE', 'Invalid JSON-RPC response from HomeLab OS MCP', latencyMs)
    if (rpc.error) return fail(String(rpc.error.code ?? 'RPC_ERROR'), sanitizeErrorText(rpc.error.message || JSON.stringify(rpc.error), token), latencyMs)
    if (rpc.result?.isError) return fail('TOOL_ERROR', sanitizeErrorText(rpc.result.content?.[0]?.text || 'MCP tool returned error', token), latencyMs)
    return { ok: true, tool: cleanTool, data: extractMcpResultData(rpc.result), latencyMs, errorCode: null, error: null }
  } catch (err) {
    const classified = classifyFetchError(err, token)
    return fail(classified.errorCode, classified.error, Math.max(0, Date.now() - startedAt))
  } finally {
    clearTimeout(timer)
  }
}

export async function callHomelabMcpTool(
  toolName,
  args = {},
  opts = {}
) {
  const cleanTool = typeof toolName === 'string' ? toolName.trim() : ''
  if (!isHomelabToolAllowed(cleanTool)) {
    return { ok: false, tool: cleanTool, data: null, latencyMs: 0, errorCode: 'TOOL_NOT_ALLOWLISTED', error: `Tool "${cleanTool}" is not in HOMELAB_READONLY_TOOLS` }
  }
  return invokeHomelabMcpTool(cleanTool, args, opts)
}

/**
 * Controlled write-path gateway for explicit L1 domain modules only.
 * Enforces an explicit caller-supplied `Set` allowlist and reuses `invokeHomelabMcpTool`
 * (URL allowlist, `redirect: 'error'`, timeout, and token scrubbing).
 */
export async function invokeAllowlistedHomelabWrite(
  toolName,
  args = {},
  allowedSet = null,
  opts = {}
) {
  const cleanTool = typeof toolName === 'string' ? toolName.trim() : ''
  if (!cleanTool || !(allowedSet instanceof Set) || !allowedSet.has(cleanTool)) {
    return {
      ok: false,
      tool: cleanTool,
      data: null,
      latencyMs: 0,
      errorCode: 'TOOL_NOT_ALLOWLISTED',
      error: `Tool "${cleanTool}" is not in the caller allowlist`
    }
  }
  return invokeHomelabMcpTool(cleanTool, args, opts)
}

/**
 * UI-only controlled L1 trigger for HomeLab OS `knowledge_vector_run` (tool #60).
 * Intentionally NOT added to `HOMELAB_READONLY_TOOLS` so autonomous Brain loops cannot invoke it.
 */
export async function triggerKnowledgeVectorRun(
  { pipeline, scope } = {},
  { envPath, env, fetchFn = globalThis.fetch, timeoutMs = 20_000 } = {}
) {
  const cleanPipeline = typeof pipeline === 'string' ? pipeline.trim().toLowerCase() : ''
  if (!VECTOR_PIPELINES.has(cleanPipeline)) {
    return {
      ok: false, pipeline: cleanPipeline, scope: null, skipped: false, reason: null,
      data: null, latencyMs: 0, errorCode: 'INVALID_PIPELINE',
      error: `Invalid pipeline "${cleanPipeline}" (expected lancedb | memfw | tunnel_reconnect)`
    }
  }
  const cleanScope = scope ? String(scope).trim().toLowerCase() : null
  if (cleanScope && !VECTOR_SCOPES.has(cleanScope)) {
    return {
      ok: false, pipeline: cleanPipeline, scope: cleanScope, skipped: false, reason: null,
      data: null, latencyMs: 0, errorCode: 'INVALID_SCOPE',
      error: `Invalid scope "${cleanScope}" (expected all | memory | knowledge)`
    }
  }
  const args = cleanPipeline === 'lancedb' && cleanScope ? { pipeline: cleanPipeline, scope: cleanScope } : { pipeline: cleanPipeline }
  const res = await invokeHomelabMcpTool('knowledge_vector_run', args, { envPath, env, fetchFn, timeoutMs })
  const rawHint = `${res?.error || ''} ${res?.data?.message || ''} ${res?.data?.status || ''}`
  const isBusy = /exit\s*=?\s*75|already\s+running|lock\s+busy|flock/i.test(rawHint) || res?.data?.exitCode === 75
  if (isBusy) {
    return {
      ok: true, pipeline: cleanPipeline, scope: cleanScope, skipped: true, reason: 'ALREADY_RUNNING',
      data: res.data || null, latencyMs: res.latencyMs || 0, errorCode: null, error: null
    }
  }
  return {
    ok: Boolean(res.ok), pipeline: cleanPipeline, scope: cleanScope, skipped: false, reason: null,
    data: res.data || null, latencyMs: res.latencyMs || 0, errorCode: res.errorCode || null, error: res.error || null
  }
}

export async function probeNasServices(nasProbes, { fetchFn = globalThis.fetch, timeoutMs = 4000 } = {}) {
  const probes = parseNasProbes(nasProbes)
  if (probes.length === 0) return []
  const boundedTimeout = Math.max(200, Math.min(20_000, Number(timeoutMs) || 4000))

  return Promise.all(probes.map(async (probe) => {
    if (!isAllowedHomelabUrl(probe.url)) {
      return { ...probe, ok: false, status: null, latencyMs: 0, details: null, error: 'DISALLOWED_URL: only private/Tailscale/loopback HTTP(S) allowed' }
    }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), boundedTimeout)
    const startedAt = Date.now()
    try {
      const res = await fetchFn(probe.url, { method: 'GET', headers: { accept: 'application/json, text/plain, */*' }, redirect: 'error', signal: controller.signal })
      const latencyMs = Math.max(0, Date.now() - startedAt)
      const text = (await res.text()).trim()
      let details = null
      if (text) { try { details = JSON.parse(text) } catch { details = { text: sanitizeErrorText(text.slice(0, 180)) } } }
      return { ...probe, ok: Boolean(res.ok), status: res.status, latencyMs, details, error: res.ok ? null : `HTTP_${res.status}` }
    } catch (err) {
      const classified = classifyFetchError(err)
      return { ...probe, ok: false, status: null, latencyMs: Math.max(0, Date.now() - startedAt), details: null, error: `${classified.errorCode}: ${classified.error}` }
    } finally {
      clearTimeout(timer)
    }
  }))
}

function extractAlertsArray(data) {
  if (Array.isArray(data)) return data
  if (Array.isArray(data?.alerts)) return data.alerts
  return Array.isArray(data?.items) ? data.items : []
}

function extractAlertCount(overviewData, alertsArray = null) {
  if (Array.isArray(alertsArray)) return alertsArray.length
  for (const val of [overviewData?.alert_count, overviewData?.alertCount, overviewData?.active_alerts]) {
    if (typeof val === 'number' && Number.isFinite(val)) return Math.max(0, val)
  }
  if (Array.isArray(overviewData?.alerts)) return overviewData.alerts.length
  return Array.isArray(overviewData?.fleet_alerts) ? overviewData.fleet_alerts.length : 0
}

export async function fetchHomelabSummary({ envPath, env, fetchFn = globalThis.fetch, timeoutMs = 8000, nasTimeoutMs = 4000 } = {}) {
  const { nasProbes } = loadHomelabEnv({ envPath, env })
  const [overviewRes, alertsRes, knowledgeRes, taskQueueRes, powerModeRes, nasServices] = await Promise.all([
    callHomelabMcpTool('homelab_overview', {}, { envPath, env, fetchFn, timeoutMs }),
    callHomelabMcpTool('homelab_fleet_alerts', {}, { envPath, env, fetchFn, timeoutMs }),
    callHomelabMcpTool('knowledge_stack_status', {}, { envPath, env, fetchFn, timeoutMs }),
    callHomelabMcpTool('homelab_task_queue', {}, { envPath, env, fetchFn, timeoutMs }),
    callHomelabMcpTool('homelab_power_mode_status', {}, { envPath, env, fetchFn, timeoutMs }),
    probeNasServices(nasProbes, { fetchFn, timeoutMs: nasTimeoutMs })
  ])
  const mcpOk = overviewRes.ok || alertsRes.ok || knowledgeRes.ok || taskQueueRes.ok || powerModeRes.ok
  const errors = []
  if (!overviewRes.ok && overviewRes.error) errors.push(`overview: ${overviewRes.error}`)
  if (!alertsRes.ok && alertsRes.error) errors.push(`alerts: ${alertsRes.error}`)
  return {
    ok: mcpOk || nasServices.some((s) => s.ok),
    source: mcpOk ? 'homelab-os' : nasServices.some((s) => s.ok) ? 'nas-only' : 'unavailable',
    overview: overviewRes.ok ? overviewRes.data : null,
    alerts: alertsRes.ok ? extractAlertsArray(alertsRes.data) : [],
    knowledgeStack: knowledgeRes.ok ? knowledgeRes.data : null,
    taskQueue: taskQueueRes.ok ? taskQueueRes.data : null,
    powerMode: powerModeRes.ok ? powerModeRes.data : null,
    nasServices,
    checkedAt: Date.now(),
    error: errors.length > 0 ? errors.join('; ') : null
  }
}

const toNum = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null)
const round2 = (n) => Math.round(n * 100) / 100

function extractFleetNodes(data) {
  if (Array.isArray(data)) return data
  for (const key of ['nodes', 'hosts', 'fleet', 'machines', 'items']) {
    if (Array.isArray(data?.[key])) return data[key]
  }
  return []
}

function getNodeKeys(node) {
  const keys = []
  for (const raw of [node?.id, node?.name, node?.hostname, node?.host, node?.slug, node?.node_id, node?.ip, node?.ssh]) {
    if (typeof raw !== 'string') continue
    const clean = raw.trim().toLowerCase()
    if (!clean) continue
    keys.push(clean)
    const afterAt = clean.includes('@') ? clean.slice(clean.indexOf('@') + 1) : clean
    if (afterAt && afterAt !== clean) keys.push(afterAt)
    if (afterAt.includes('.') && !/^\d{1,3}(\.\d{1,3}){3}$/.test(afterAt)) keys.push(afterAt.split('.')[0])
  }
  return keys
}

function extractNodeMetrics(node) {
  const memUsedMb = toNum(node?.mem_used_mb ?? node?.memory?.used_mb)
  const memTotalMb = toNum(node?.mem_total_mb ?? node?.memory?.total_mb)
  const rawWebUrl = String(node?.webUrl ?? node?.web_url ?? node?.url ?? '').trim()
  const rawGroup = node?.group ?? node?.role_group
  return {
    load1: toNum(node?.load1 ?? node?.load_1m ?? node?.load?.['1m'] ?? node?.load_avg?.[0] ?? node?.cpu?.load1),
    memUsedGb: toNum(node?.memUsedGb ?? node?.mem_used_gb ?? node?.memory?.used_gb) ?? (memUsedMb !== null ? round2(memUsedMb / 1024) : null),
    memTotalGb: toNum(node?.memTotalGb ?? node?.mem_total_gb ?? node?.memory?.total_gb) ?? (memTotalMb !== null ? round2(memTotalMb / 1024) : null),
    tempC: toNum(node?.tempC ?? node?.temp_c ?? node?.temperature_c ?? node?.thermal?.temp_c ?? node?.thermal?.current_c),
    maxTempC: toNum(node?.maxTempC ?? node?.max_temp_c ?? node?.thermal?.max_temp_c ?? node?.thermal?.max_c),
    group: typeof rawGroup === 'string' && rawGroup.trim() ? rawGroup.trim() : null,
    tags: Array.isArray(node?.tags) ? node.tags.map((t) => String(t).trim()).filter(Boolean) : [],
    uptimeSec: toNum(node?.uptimeSec ?? node?.uptime_sec ?? node?.uptime_s ?? node?.uptime),
    latencyMs: toNum(node?.latencyMs ?? node?.latency_ms ?? node?.ping_ms ?? node?.rtt_ms ?? node?.ms),
    webUrl: isAllowedHomelabUrl(rawWebUrl) ? rawWebUrl : null
  }
}

function isNodeOnline(node, fallback = null) {
  if (typeof node?.online === 'boolean') return node.online
  if (typeof node?.reachable === 'boolean') return node.reachable
  const status = String(node?.status || node?.state || '').trim().toLowerCase()
  if (['online', 'up', 'ok', 'healthy', 'running'].includes(status)) return true
  if (['offline', 'down', 'unreachable', 'error'].includes(status)) return false
  return fallback
}

function normalizeExtraHost(node) {
  const id = String(node?.id || node?.name || node?.hostname || node?.host || '').trim().toLowerCase()
  if (!id || /[\s/\\]/.test(id)) return null
  const metrics = extractNodeMetrics(node)
  const online = isNodeOnline(node, null)
  const osName = String(node?.os || node?.platform || 'linux').trim().toLowerCase()
  return {
    id, label: String(node?.label || node?.name || id).trim(),
    shortLabel: String(node?.shortLabel || node?.short_label || node?.name || id).trim(),
    os: osName, ssh: null, isLocal: false, supportsEgo: Boolean(node?.supportsEgo ?? node?.supports_ego),
    crossdeskId: node?.crossdeskId || node?.crossdesk_id ? String(node.crossdeskId || node.crossdesk_id).trim() : null,
    role: String(node?.role || '').trim(), online, ms: metrics.latencyMs,
    sshStatus: online === true ? 'ok' : online === false ? 'offline' : 'unknown',
    egoStatus: String(node?.ego || (node?.supports_ego || node?.supportsEgo ? 'unknown' : 'N/A')),
    source: 'homelab-os', ...metrics, group: metrics.group || osName
  }
}

export async function probeFleetWithHomelabOs({
  envPath, env, fetchFn = globalThis.fetch, timeoutMs = 8000, nasTimeoutMs = 4000,
  configPath, binPath, execRunner, localTimeoutMs = 15_000
} = {}) {
  const cfg = loadFleetConfig({ configPath })
  const { nasProbes } = loadHomelabEnv({ envPath, env })
  const [fleetRes, overviewRes, nasServices] = await Promise.all([
    callHomelabMcpTool('homelab_fleet_status', {}, { envPath, env, fetchFn, timeoutMs }),
    callHomelabMcpTool('homelab_overview', {}, { envPath, env, fetchFn, timeoutMs }),
    probeNasServices(nasProbes, { fetchFn, timeoutMs: nasTimeoutMs })
  ])

  const alertCount = extractAlertCount(overviewRes.ok ? overviewRes.data : null)
  const rawNodes = fleetRes.ok ? extractFleetNodes(fleetRes.data) : []

  if (fleetRes.ok && rawNodes.length > 0) {
    const allowedNodes = rawNodes.filter((n) => !getNodeKeys(n).some((k) => cfg.blockedSet.has(k)))
    const nodeByKey = new Map()
    for (const node of allowedNodes) {
      for (const k of getNodeKeys(node)) if (!nodeByKey.has(k)) nodeByKey.set(k, node)
    }
    const matchedNodes = new Set()
    const overviewData = overviewRes.ok ? overviewRes.data : null
    const ovHost = String(overviewData?.host || '').trim().toLowerCase()
    const merged = cfg.hosts.map((h) => {
      const hostKeys = [h.id]
      if (h.id.endsWith('-direct')) hostKeys.push(h.id.slice(0, -7))
      if (h.ssh) {
        const sshClean = h.ssh.toLowerCase()
        const afterAt = sshClean.includes('@') ? sshClean.slice(sshClean.indexOf('@') + 1) : sshClean
        hostKeys.push(sshClean, afterAt)
        if (afterAt.endsWith('-direct')) hostKeys.push(afterAt.slice(0, -7))
      }
      const match = hostKeys.map((k) => nodeByKey.get(k)).find(Boolean)
      if (!match) {
        const isGatewayMatch = Boolean(ovHost && overviewData && hostKeys.some((k) => ovHost === k || ovHost.endsWith(`-${k}`) || ovHost.includes(`router-${k}`)))
        if (isGatewayMatch) {
          return {
            ...h, online: overviewData.wanOnline !== false,
            ms: toNum(overviewData.wanLatencyMs), latencyMs: toNum(overviewData.wanLatencyMs),
            load1: toNum(overviewData.load1), memUsedGb: toNum(overviewData.memUsedGb), memTotalGb: toNum(overviewData.memTotalGb),
            tempC: toNum(overviewData.tempC), maxTempC: toNum(overviewData.maxTempC), uptimeSec: toNum(overviewData.uptimeSec),
            group: h.group || '路由与网络', tags: ['router', 'gateway'], webUrl: null,
            sshStatus: 'ok', egoStatus: h.supportsEgo ? 'unknown' : 'N/A'
          }
        }
        return {
          ...h, online: h.isLocal ? true : null, ms: h.isLocal ? 0 : null,
          sshStatus: h.isLocal ? 'local' : 'unknown', egoStatus: h.supportsEgo ? 'unknown' : 'N/A',
          load1: null, memUsedGb: null, memTotalGb: null, tempC: null, maxTempC: null,
          tags: [], uptimeSec: null, latencyMs: h.isLocal ? 0 : null, webUrl: null
        }
      }
      matchedNodes.add(match)
      const metrics = extractNodeMetrics(match)
      const online = isNodeOnline(match, h.isLocal ? true : null)
      return {
        ...h, ...metrics, group: metrics.group || h.group, online,
        ms: metrics.latencyMs ?? (h.isLocal ? 0 : null),
        sshStatus: h.isLocal ? 'local' : online === true ? 'ok' : online === false ? 'offline' : 'unknown',
        egoStatus: String(match?.ego || (h.supportsEgo ? 'unknown' : 'N/A'))
      }
    })
    const existingIds = new Set(merged.map((h) => h.id))
    for (const node of allowedNodes) {
      if (matchedNodes.has(node)) continue
      const extra = normalizeExtraHost(node)
      if (extra && !cfg.blockedSet.has(extra.id) && !existingIds.has(extra.id)) {
        existingIds.add(extra.id)
        merged.push(extra)
      }
    }
    return {
      ok: true, source: 'homelab-os', checkedAt: Date.now(), localHostId: cfg.localHostId,
      blockedHosts: [...cfg.blockedHosts], overview: overviewRes.ok ? overviewRes.data : null,
      nasServices, alertCount,
      hosts: merged.filter((h) => !cfg.blockedSet.has(String(h.id || '').toLowerCase()))
    }
  }

  const localRes = await probeFleetHosts({ binPath, execRunner, timeoutMs: localTimeoutMs, configPath })
  return {
    ...localRes, source: localRes.ok ? 'local-cli' : 'fallback',
    overview: overviewRes.ok ? overviewRes.data : null, nasServices, alertCount,
    ...(fleetRes.ok ? {} : { homelabError: fleetRes.error || null })
  }
}
