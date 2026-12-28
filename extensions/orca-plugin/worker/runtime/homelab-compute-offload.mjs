/**
 * Controlled HomeLab OS v3.0.0 Compute Offload Client (`worker/runtime/homelab-compute-offload.mjs`).
 *
 * Security & operational invariants:
 * - Strict `OFFLOAD_ALLOWED_TOOLS` allowlist routed exclusively via `invokeAllowlistedHomelabWrite`.
 * - `submitOffloadTask` defaults to `dryRun: true` so callers must explicitly opt in before sending work.
 * - Rejects empty commands, NUL bytes, commands > 1024 chars, and blocked hosts (case-insensitive, incl. FQDN prefix).
 * - `rankComputeNodes` filters offline, blocked, and tool-mismatched nodes; prefers non-spinning storage and idle slots.
 */

import { invokeAllowlistedHomelabWrite } from './homelab-os-client.mjs'

export const OFFLOAD_ALLOWED_TOOLS = new Set([
  'homelab_task_submit',
  'homelab_task_claim',
  'homelab_task_heartbeat',
  'homelab_task_complete'
])

const MAX_COMMAND_LENGTH = 1024
const DEFAULT_BLOCKED_HOSTS = ['m2']

const finiteNum = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null)
const round2 = (n) => Math.round(n * 100) / 100
const isFqdn = (s) => s.includes('.') && !/^\d{1,3}(\.\d{1,3}){3}$/.test(s)

function normalizeBlockedSet(blockedHosts = DEFAULT_BLOCKED_HOSTS) {
  const out = new Set()
  if (!Array.isArray(blockedHosts)) return out
  for (const item of blockedHosts) {
    const clean = String(item || '').trim().toLowerCase()
    if (!clean) continue
    out.add(clean)
    if (isFqdn(clean)) out.add(clean.split('.')[0])
  }
  return out
}

function isHostTokenBlocked(rawValue, blockedSet) {
  if (blockedSet.size === 0 || typeof rawValue !== 'string') return false
  const clean = rawValue.trim().toLowerCase()
  if (!clean) return false
  const afterAt = clean.includes('@') ? clean.slice(clean.indexOf('@') + 1) : clean
  if (blockedSet.has(clean) || blockedSet.has(afterAt)) return true
  return isFqdn(afterAt) && blockedSet.has(afterAt.split('.')[0])
}

function isNodeBlocked(node, blockedSet) {
  const keys = [node?.id, node?.nodeId, node?.node_id, node?.name, node?.hostname, node?.host, node?.slug, node?.ssh]
  return keys.some((k) => isHostTokenBlocked(k, blockedSet))
}

function isNodeOnline(node) {
  if (typeof node?.online === 'boolean') return node.online
  if (typeof node?.reachable === 'boolean') return node.reachable
  const status = String(node?.status ?? node?.state ?? '').trim().toLowerCase()
  if (['offline', 'down', 'unreachable', 'error', 'dead'].includes(status)) return false
  return true
}

function extractQueueNodes(taskQueue) {
  if (Array.isArray(taskQueue)) return taskQueue
  for (const key of ['nodes', 'candidates', 'fleet', 'machines', 'hosts', 'items']) {
    if (Array.isArray(taskQueue?.[key])) return taskQueue[key]
  }
  return []
}

function normalizeToolsList(raw) {
  if (!Array.isArray(raw)) return []
  const seen = new Set()
  const out = []
  for (const item of raw) {
    const clean = String(item || '').trim()
    if (!clean) continue
    const key = clean.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(clean)
  }
  return out
}

function failValidation(tool, errorCode, error) {
  return { ok: false, tool, data: null, latencyMs: 0, errorCode, error }
}

function validateTaskId(tool, rawTaskId) {
  if (typeof rawTaskId !== 'string') return failValidation(tool, 'INVALID_TASK_ID', 'taskId must be a non-empty string')
  if (rawTaskId.includes('\0')) return failValidation(tool, 'INVALID_TASK_ID', 'taskId must not contain NUL bytes')
  const clean = rawTaskId.trim()
  if (!clean) return failValidation(tool, 'INVALID_TASK_ID', 'taskId must not be empty')
  return { ok: true, taskId: clean }
}

/**
 * Rank candidate compute nodes from `homelab_task_queue` telemetry.
 * Filters offline hosts, `blockedHosts` (case-insensitive, incl. hostname prefix), and nodes missing `requiredTools`.
 */
export function rankComputeNodes(
  taskQueue,
  { avoidSpinningHdds = true, avoidSleepingHdds = true, blockedHosts = DEFAULT_BLOCKED_HOSTS, requiredTools = [] } = {}
) {
  const blockedSet = normalizeBlockedSet(blockedHosts)
  const reqTools = normalizeToolsList(requiredTools).map((t) => t.toLowerCase())
  const candidates = []

  for (const node of extractQueueNodes(taskQueue)) {
    if (!node || typeof node !== 'object') continue
    if (!isNodeOnline(node)) continue
    if (isNodeBlocked(node, blockedSet)) continue

    const tools = normalizeToolsList(node.tools ?? node.capabilities)
    if (reqTools.length > 0) {
      const toolSet = new Set(tools.map((t) => t.toLowerCase()))
      if (!reqTools.every((req) => toolSet.has(req))) continue
    }

    const id = String(node.id ?? node.nodeId ?? node.node_id ?? node.name ?? node.host ?? node.hostname ?? '').trim()
    if (!id) continue
    const maxSlots = finiteNum(node.maxSlots ?? node.max_slots ?? node.slots?.max) ?? 0
    const usedSlots = finiteNum(node.usedSlots ?? node.used_slots ?? node.activeSlots ?? node.active_slots ?? node.slots?.used) ?? 0
    const explicitFree = finiteNum(node.freeSlots ?? node.free_slots ?? node.slots?.free)
    const freeSlots = Math.max(0, explicitFree ?? (maxSlots - usedSlots))
    const idleScore = finiteNum(node.idleScore ?? node.idle_score) ?? 0
    const memAvailMb = finiteNum(node.memAvailMb ?? node.mem_avail_mb ?? node.memory?.avail_mb)
    const memAvailGb =
      finiteNum(node.memAvailGb ?? node.mem_avail_gb ?? node.memFreeGb ?? node.mem_free_gb ?? node.memory?.avail_gb ?? node.memory?.free_gb)
      ?? (memAvailMb !== null ? round2(memAvailMb / 1024) : null)
    const tempC = finiteNum(node.tempC ?? node.temp_c ?? node.temperature_c ?? node.thermal?.temp_c)
    const storageType = String(node.storageType ?? node.storage_type ?? '').trim().toLowerCase()
    const spinningHdds = Boolean(
      node.spinningHdds ?? node.spinning_hdds ?? node.hasSpinningHdd ?? node.has_spinning_hdd ?? (storageType === 'hdd')
    )
    const hddPowerState = String(node.hddPowerState ?? node.hdd_power_state ?? node.diskPowerState ?? '').trim().toLowerCase()
    const sleepingHdd = Boolean(
      node.hddSleeping ?? node.hdd_sleeping ?? node.sleepingHdd ?? node.sleeping_hdd ??
      node.standby ?? (spinningHdds && hddPowerState === 'standby')
    )
    if (avoidSleepingHdds && sleepingHdd) continue
    const osName = String(node.os ?? node.platform ?? '').trim().toLowerCase()
    const runner = String(node.runner ?? (osName.startsWith('win') ? 'powershell-tar' : 'rsync')).trim().toLowerCase()
    const load1 = finiteNum(node.load1 ?? node.load_1m ?? node.load?.['1m'])
    const cores = finiteNum(node.cores ?? node.cpuCores ?? node.cpu_cores)
    const loadRatio =
      finiteNum(node.loadRatio ?? node.load_ratio)
      ?? (load1 !== null && cores && cores > 0 ? round2(load1 / cores) : load1 ?? Number.POSITIVE_INFINITY)

    const reasons = [
      spinningHdds ? 'spinning-hdd' : 'all-flash',
      freeSlots > 0 ? `slots-free:${freeSlots}` : 'slots-full',
      `idle:${idleScore}`
    ]
    if (Number.isFinite(loadRatio)) reasons.push(`load:${loadRatio}`)
    if (memAvailGb !== null) reasons.push(`mem:${memAvailGb}G`)
    if (reqTools.length > 0) reasons.push('tools-matched')

    candidates.push({
      id, name: String(node.name ?? node.label ?? id).trim(), role: String(node.role ?? '').trim(),
      idleScore, freeSlots, memAvailGb, tempC, spinningHdds, sleepingHdd, os: osName || undefined, runner, tools, reasons, _loadRatio: loadRatio
    })
  }

  candidates.sort((a, b) => {
    if (avoidSpinningHdds && a.spinningHdds !== b.spinningHdds) return a.spinningHdds ? 1 : -1
    const slotDiff = (b.freeSlots > 0 ? 1 : 0) - (a.freeSlots > 0 ? 1 : 0)
    if (slotDiff !== 0) return slotDiff
    if (a.idleScore !== b.idleScore) return b.idleScore - a.idleScore
    if (a._loadRatio !== b._loadRatio) return a._loadRatio - b._loadRatio
    if (a.freeSlots !== b.freeSlots) return b.freeSlots - a.freeSlots
    if ((a.memAvailGb ?? -1) !== (b.memAvailGb ?? -1)) return (b.memAvailGb ?? -1) - (a.memAvailGb ?? -1)
    return a.id.localeCompare(b.id)
  })

  return candidates.map(({ _loadRatio, ...pub }) => pub)
}

/**
 * Validate and submit an offload task to HomeLab OS `homelab_task_submit`.
 * Defaults to `dryRun: true` and never calls fetch unless `dryRun: false` is explicitly set.
 */
export async function submitOffloadTask({
  command,
  cwd,
  host,
  label,
  requiredTools,
  estimatedMemGb,
  timeoutSec,
  autoClaim = true,
  dryRun = true,
  blockedHosts = DEFAULT_BLOCKED_HOSTS,
  envPath,
  env,
  fetchFn,
  timeoutMs
} = {}) {
  const tool = 'homelab_task_submit'
  if (typeof command !== 'string') return failValidation(tool, 'INVALID_COMMAND', 'command must be a non-empty string')
  if (command.includes('\0')) return failValidation(tool, 'INVALID_COMMAND', 'command must not contain NUL bytes')
  const cleanCommand = command.trim()
  if (!cleanCommand) return failValidation(tool, 'INVALID_COMMAND', 'command must not be empty')
  if (cleanCommand.length > MAX_COMMAND_LENGTH) {
    return failValidation(tool, 'COMMAND_TOO_LONG', `command exceeds ${MAX_COMMAND_LENGTH} characters`)
  }

  for (const [field, val] of [['cwd', cwd], ['host', host], ['label', label]]) {
    if (typeof val === 'string' && val.includes('\0')) {
      return failValidation(tool, 'INVALID_INPUT', `${field} must not contain NUL bytes`)
    }
  }

  const cleanHost = typeof host === 'string' ? host.trim() : ''
  if (cleanHost && isHostTokenBlocked(cleanHost, normalizeBlockedSet(blockedHosts))) {
    return failValidation(tool, 'BLOCKED_HOST', `host "${cleanHost}" is blocked by policy`)
  }

  const payload = { command: cleanCommand, autoClaim: Boolean(autoClaim) }
  if (typeof cwd === 'string' && cwd.trim()) payload.cwd = cwd.trim()
  if (cleanHost) payload.host = cleanHost
  if (typeof label === 'string' && label.trim()) payload.label = label.trim()
  const cleanTools = normalizeToolsList(requiredTools)
  if (cleanTools.length > 0) payload.requiredTools = cleanTools
  const mem = finiteNum(estimatedMemGb)
  if (mem !== null && mem > 0) payload.estimatedMemGb = mem
  const timeout = finiteNum(timeoutSec)
  if (timeout !== null && timeout > 0) payload.timeoutSec = Math.round(timeout)

  if (dryRun !== false) {
    return { ok: true, dryRun: true, tool, payload }
  }
  const res = await invokeAllowlistedHomelabWrite(tool, payload, OFFLOAD_ALLOWED_TOOLS, { envPath, env, fetchFn, timeoutMs })
  return { ...res, dryRun: false }
}

export async function claimOffloadTask({ taskId, host, workerId, leaseSec, blockedHosts = DEFAULT_BLOCKED_HOSTS } = {}, opts = {}) {
  const tool = 'homelab_task_claim'
  const check = validateTaskId(tool, taskId)
  if (!check.ok) return check
  const cleanHost = typeof host === 'string' ? host.trim() : ''
  if (cleanHost && isHostTokenBlocked(cleanHost, normalizeBlockedSet(blockedHosts))) {
    return failValidation(tool, 'BLOCKED_HOST', `host "${cleanHost}" is blocked by policy`)
  }
  const payload = { taskId: check.taskId }
  if (cleanHost) payload.host = cleanHost
  if (typeof workerId === 'string' && workerId.trim()) payload.workerId = workerId.trim()
  const lease = finiteNum(leaseSec)
  if (lease !== null && lease > 0) payload.leaseSec = Math.round(lease)
  return invokeAllowlistedHomelabWrite(tool, payload, OFFLOAD_ALLOWED_TOOLS, opts)
}

export async function heartbeatOffloadTask({ taskId, workerId, leaseSec, status } = {}, opts = {}) {
  const tool = 'homelab_task_heartbeat'
  const check = validateTaskId(tool, taskId)
  if (!check.ok) return check
  const payload = { taskId: check.taskId }
  if (typeof workerId === 'string' && workerId.trim()) payload.workerId = workerId.trim()
  const lease = finiteNum(leaseSec)
  if (lease !== null && lease > 0) payload.leaseSec = Math.round(lease)
  if (typeof status === 'string' && status.trim()) payload.status = status.trim()
  return invokeAllowlistedHomelabWrite(tool, payload, OFFLOAD_ALLOWED_TOOLS, opts)
}

export async function completeOffloadTask({ taskId, workerId, exitCode, status, summary } = {}, opts = {}) {
  const tool = 'homelab_task_complete'
  const check = validateTaskId(tool, taskId)
  if (!check.ok) return check
  const payload = { taskId: check.taskId }
  if (typeof workerId === 'string' && workerId.trim()) payload.workerId = workerId.trim()
  const code = finiteNum(exitCode)
  if (code !== null) payload.exitCode = Math.trunc(code)
  if (typeof status === 'string' && status.trim()) payload.status = status.trim()
  if (typeof summary === 'string' && summary.trim()) payload.summary = summary.trim().slice(0, 1024)
  return invokeAllowlistedHomelabWrite(tool, payload, OFFLOAD_ALLOWED_TOOLS, opts)
}
