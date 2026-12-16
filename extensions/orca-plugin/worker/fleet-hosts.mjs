/**
 * Fleet Machine Registry & Safe Remote Execution Helpers (v6.0).
 *
 * All machine topology (hostnames, SSH targets, CrossDesk device IDs, and isolated/blocked hosts)
 * is loaded from user-local `~/.conductor/fleet.json` (0600) — never hardcoded in source control.
 * Copy `fleet.example.json` to `~/.conductor/fleet.json` to configure remote machines.
 *
 * Security invariants:
 * - Strict allowlist of hosts declared in `~/.conductor/fleet.json` (defaults to `local` only).
 * - Hard block on any host listed in `blockedHosts` across CLI, RPC, persistence, and status probes.
 * - Windows SSH always uses PowerShell `-EncodedCommand` (UTF-16LE base64) to prevent quoting corruption.
 * - POSIX SSH uses strict single-quote escaping (`'...'` -> `'\''`) and `BatchMode=yes`.
 * - Browser automation on `supportsEgo: true` nodes routes through `~/bin/fleet-ego`.
 */

import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

const DEFAULT_PATH = `${path.join(os.homedir(), 'bin')}:${path.join(os.homedir(), '.local', 'bin')}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:${process.env.PATH || ''}`

export const DEFAULT_FLEET_CONFIG_PATH = path.join(os.homedir(), '.conductor', 'fleet.json')

function detectLocalOs() {
  if (process.platform === 'darwin') return 'macos'
  if (process.platform === 'win32') return 'windows'
  return 'linux'
}

export function buildDefaultLocalHost(id = 'local') {
  const localOs = detectLocalOs()
  return Object.freeze({
    id,
    label: '本机',
    shortLabel: '本机',
    os: localOs,
    group: 'Local',
    ssh: null,
    isLocal: true,
    supportsEgo: true,
    crossdeskId: 'local',
    role: '主控本机 · 日常交互 / 本地开发'
  })
}

function normalizeHostEntry(raw, localHostId) {
  if (!raw || typeof raw !== 'object') return null
  const id = String(raw.id || raw.name || '').trim().toLowerCase()
  if (!id || id === 'auto' || /[\s/\\]/.test(id)) return null
  const ssh = raw.ssh === null || raw.ssh === undefined || String(raw.ssh).trim() === ''
    ? null
    : String(raw.ssh).trim()
  const isLocal = Boolean(raw.isLocal || id === localHostId || !ssh)
  const osName = String(raw.os || (isLocal ? detectLocalOs() : 'linux')).trim().toLowerCase()
  return Object.freeze({
    id,
    label: String(raw.label || id).trim(),
    shortLabel: String(raw.shortLabel || raw.label || id).trim(),
    os: osName,
    group: String(raw.group || (isLocal ? 'Local' : osName)).trim(),
    ssh: isLocal ? null : ssh,
    isLocal,
    supportsEgo: Boolean(raw.supportsEgo),
    crossdeskId: raw.crossdeskId ? String(raw.crossdeskId).trim() : null,
    role: String(raw.role || '').trim()
  })
}

let cachedPath = null
let cachedMtimeMs = -1
let cachedConfig = null

export function resolveFleetConfigPath(configPath) {
  if (configPath) return path.resolve(String(configPath))
  const envPath = String(process.env.CONDUCTOR_FLEET_CONFIG || '').trim()
  if (envPath) return path.resolve(envPath)
  return DEFAULT_FLEET_CONFIG_PATH
}

/**
 * Load fleet config from `~/.conductor/fleet.json` (or `CONDUCTOR_FLEET_CONFIG`).
 * Fails open to a single local workstation when absent or unreadable.
 */
export function loadFleetConfig({ configPath, forceReload = false } = {}) {
  const targetPath = resolveFleetConfigPath(configPath)
  let mtimeMs = -2
  try {
    if (fs.existsSync(targetPath)) {
      mtimeMs = fs.statSync(targetPath).mtimeMs
    }
  } catch {
    mtimeMs = -2
  }

  if (!forceReload && cachedConfig && cachedPath === targetPath && cachedMtimeMs === mtimeMs) {
    return cachedConfig
  }

  let parsed = null
  if (mtimeMs >= 0) {
    try {
      parsed = JSON.parse(fs.readFileSync(targetPath, 'utf8'))
    } catch {
      parsed = null
    }
  }

  const blockedSet = new Set(
    (Array.isArray(parsed?.blockedHosts) ? parsed.blockedHosts : [])
      .map((item) => String(item || '').trim().toLowerCase())
      .filter(Boolean)
  )

  const declaredLocalId = String(parsed?.localHostId || '').trim().toLowerCase()
  const rawHosts = Array.isArray(parsed?.hosts) ? parsed.hosts : []
  const seen = new Set()
  const hosts = []
  for (const item of rawHosts) {
    const normalized = normalizeHostEntry(item, declaredLocalId)
    if (!normalized) continue
    if (blockedSet.has(normalized.id)) continue
    if (seen.has(normalized.id)) continue
    seen.add(normalized.id)
    hosts.push(normalized)
  }

  if (hosts.length === 0) {
    hosts.push(buildDefaultLocalHost(declaredLocalId && !blockedSet.has(declaredLocalId) ? declaredLocalId : 'local'))
  }

  const localHost = hosts.find((h) => h.id === declaredLocalId) || hosts.find((h) => h.isLocal) || hosts[0]
  const localHostId = localHost.id
  const reviewHostRaw = String(parsed?.reviewHost || '').trim().toLowerCase()
  const reviewHost = reviewHostRaw && !blockedSet.has(reviewHostRaw) ? reviewHostRaw : ''

  const config = Object.freeze({
    configPath: targetPath,
    configured: mtimeMs >= 0 && rawHosts.length > 0,
    localHostId,
    reviewHost,
    blockedHosts: Object.freeze([...blockedSet]),
    blockedSet,
    hosts: Object.freeze(hosts),
    hostById: new Map(hosts.map((h) => [h.id, h]))
  })

  cachedPath = targetPath
  cachedMtimeMs = mtimeMs
  cachedConfig = config
  return config
}

export function getFleetHosts(opts) {
  return loadFleetConfig(opts).hosts
}

export function getLocalHostId(opts) {
  return loadFleetConfig(opts).localHostId
}

export function getBlockedFleetHosts(opts) {
  return loadFleetConfig(opts).blockedHosts
}

export function getReviewHost(opts) {
  return loadFleetConfig(opts).reviewHost
}

export function isLocalFleetHost(hostId, opts) {
  const cfg = loadFleetConfig(opts)
  const clean = String(hostId || '').trim().toLowerCase()
  if (!clean) return true
  if (clean === 'local' || clean === cfg.localHostId) return true
  const host = cfg.hostById.get(clean)
  return Boolean(host?.isLocal || (host && !host.ssh))
}

/**
 * Snapshot of currently loaded fleet hosts (prefer `getFleetHosts()` for live reloads).
 */
export const FLEET_HOSTS = getFleetHosts()

export function validateFleetHostId(hostId, { allowAuto = false, configPath } = {}) {
  const cfg = loadFleetConfig({ configPath })
  const clean = String(hostId || '').trim().toLowerCase()
  if (!clean) return cfg.localHostId
  if (cfg.blockedSet.has(clean)) {
    throw new Error(`安全红线：禁止连接或派发任务给已隔离主机 ${clean}`)
  }
  if (allowAuto && clean === 'auto') return 'auto'
  if (clean === 'local' && !cfg.hostById.has('local')) return cfg.localHostId
  if (!cfg.hostById.has(clean)) {
    throw new Error(`未知或未授权的机队主机: ${clean}`)
  }
  return clean
}

export function getFleetHost(hostId, opts) {
  const cfg = loadFleetConfig(opts)
  const id = validateFleetHostId(hostId, { allowAuto: false, configPath: opts?.configPath })
  return cfg.hostById.get(id)
}

export function posixSingleQuote(str) {
  return `'${String(str || '').replace(/'/g, "'\\''")}'`
}

export function encodePowerShellCommand(script) {
  return Buffer.from(String(script || ''), 'utf16le').toString('base64')
}

/**
 * Build safe non-interactive execution spec `{ cmd, args }` for a given authorized fleet host.
 * - local host (`isLocal` / `ssh: null`): `/bin/sh -c <command>`
 * - `windows`: `ssh ... powershell -NoProfile -NonInteractive -EncodedCommand <utf16le-b64>`
 * - `macos` / `linux` / `fnos` / `router`: `ssh ... sh -c <single-quoted>` (or `sh -lc` for non-router)
 */
export function buildFleetExecSpec(hostId, command, { connectTimeoutSec = 8, configPath } = {}) {
  const host = getFleetHost(hostId, { configPath })
  const text = String(command || '').trim()
  if (!text) throw new Error('远程命令不能为空')

  if (host.isLocal || !host.ssh) {
    return { host, cmd: '/bin/sh', args: ['-c', text] }
  }

  const sshBase = [
    '-o', 'BatchMode=yes',
    '-o', `ConnectTimeout=${Math.max(3, Math.min(30, Number(connectTimeoutSec) || 8))}`,
    '-o', 'StrictHostKeyChecking=accept-new',
    host.ssh
  ]

  if (host.os === 'windows') {
    const encoded = encodePowerShellCommand(text)
    return {
      host,
      cmd: 'ssh',
      args: [...sshBase, 'powershell', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded]
    }
  }

  // OpenWrt BusyBox sh may not support `-l`; macOS/Ubuntu/NAS benefit from login PATH via `-lc`
  const shFlag = host.os === 'router' ? '-c' : '-lc'
  return {
    host,
    cmd: 'ssh',
    args: [...sshBase, `sh ${shFlag} ${posixSingleQuote(text)}`]
  }
}

/**
 * Build execution spec for Ego-lite browser automation via `~/bin/fleet-ego run <node> -e <code>`.
 */
export function buildFleetEgoSpec(hostId, jsCode, { fleetEgoBin = path.join(os.homedir(), 'bin', 'fleet-ego'), configPath } = {}) {
  const cfg = loadFleetConfig({ configPath })
  const host = getFleetHost(hostId, { configPath })
  if (!host.supportsEgo) {
    const egoIds = cfg.hosts.filter((h) => h.supportsEgo).map((h) => h.id).join(' / ') || cfg.localHostId
    throw new Error(`主机 ${host.id} (${host.os}) 不支持 Ego-lite 浏览器（仅 ${egoIds} 支持）`)
  }
  const code = String(jsCode || '').trim()
  if (!code) throw new Error('Ego-lite 脚本不能为空')
  return {
    host,
    cmd: fleetEgoBin,
    args: ['run', host.id, '-e', code]
  }
}

/**
 * Probe live fleet status via `~/bin/homelab-status --json` (strictly excluding `blockedHosts`).
 * Fail-open: returns configured host catalog with `online: null` if probe script is absent or fails.
 */
export async function probeFleetHosts({
  binPath = path.join(os.homedir(), 'bin', 'homelab-status'),
  execRunner = execFileAsync,
  timeoutMs = 15_000,
  configPath
} = {}) {
  const cfg = loadFleetConfig({ configPath })
  const fallbackList = () =>
    cfg.hosts.map((h) => ({
      ...h,
      online: h.isLocal ? true : null,
      ms: h.isLocal ? 0 : null,
      sshStatus: h.isLocal ? 'local' : 'unknown',
      egoStatus: h.supportsEgo ? 'unknown' : 'N/A'
    }))

  if (execRunner === execFileAsync && !fs.existsSync(binPath)) {
    return {
      ok: false,
      checkedAt: Date.now(),
      localHostId: cfg.localHostId,
      blockedHosts: [...cfg.blockedHosts],
      error: `未找到 ${binPath}`,
      hosts: fallbackList()
    }
  }

  try {
    const { stdout } = await execRunner(binPath, ['--json'], {
      env: { ...process.env, PATH: DEFAULT_PATH },
      timeout: timeoutMs,
      maxBuffer: 2 * 1024 * 1024
    })
    const parsed = JSON.parse(String(stdout || '{}'))
    const byName = new Map(
      (Array.isArray(parsed?.hosts) ? parsed.hosts : [])
        .filter((r) => !cfg.blockedSet.has(String(r?.name || '').toLowerCase()))
        .map((r) => [String(r.name).toLowerCase(), r])
    )
    const hosts = cfg.hosts.map((h) => {
      const r = byName.get(h.id)
      if (!r) {
        return {
          ...h,
          online: h.isLocal ? true : null,
          ms: h.isLocal ? 0 : null,
          sshStatus: h.isLocal ? 'local' : 'unknown',
          egoStatus: h.supportsEgo ? 'unknown' : 'N/A'
        }
      }
      const sshStr = String(r.ssh || '')
      const sshOk = sshStr === 'local' || /^ok\b/i.test(sshStr)
      return {
        ...h,
        online: sshOk,
        ms: typeof r.ms === 'number' ? r.ms : null,
        sshStatus: sshStr || 'unknown',
        egoStatus: String(r.ego || (h.supportsEgo ? 'unknown' : 'N/A'))
      }
    })
    return {
      ok: true,
      checkedAt: Date.now(),
      localHostId: cfg.localHostId,
      blockedHosts: [...cfg.blockedHosts],
      elapsedSec: typeof parsed?.elapsed_s === 'number' ? parsed.elapsed_s : null,
      hosts
    }
  } catch (err) {
    return {
      ok: false,
      checkedAt: Date.now(),
      localHostId: cfg.localHostId,
      blockedHosts: [...cfg.blockedHosts],
      error: String(err?.stderr || err?.message || err).trim().slice(0, 220),
      hosts: fallbackList()
    }
  }
}
